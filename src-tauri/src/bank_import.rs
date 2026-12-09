use crate::{attachments, db, matching, models::*};
use calamine::{open_workbook_auto, Reader};
use encoding_rs::{GBK, UTF_8};
use rusqlite::params;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use uuid::Uuid;

#[tauri::command]
pub fn import_bank_statement(app: AppHandle, source_path: String) -> Result<BankImportPreview, String> {
    let source = PathBuf::from(&source_path);
    if !source.exists() || !source.is_file() {
        return Err("银行流水文件不存在。".to_string());
    }
    let mut rows = parse_bank_file(&source)?;
    if rows.is_empty() {
        return Err("未从银行流水中识别到可导入行。请确认文件包含日期、金额、摘要/对方等列。".to_string());
    }
    if rows.len() > 5000 {
        rows.truncate(5000);
    }
    let attachment = attachments::upload_attachment(app.clone(), source_path.clone(), "bank_statement".to_string(), None, None)?.file;
    let import_id = Uuid::new_v4().to_string();
    let conn = db::connect(&app)?;
    conn.execute(
        "INSERT INTO bank_imports(id,source_file_id,source_name,status,total_rows,imported_at) VALUES(?1,?2,?3,'preview',?4,datetime('now'))",
        params![import_id, attachment.id, attachment.original_name, rows.len() as i64],
    )
    .map_err(|e| e.to_string())?;

    for row in rows.iter_mut() {
        row.id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO bank_import_rows(id,import_id,row_no,txn_date,type,amount,counterparty,description,balance,selected,status,raw_json,created_at) \
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'preview',?11,datetime('now'))",
            params![
                row.id,
                import_id,
                row.row_no,
                row.txn_date,
                row.r#type,
                row.amount,
                row.counterparty,
                row.description,
                row.balance,
                if row.selected { 1 } else { 0 },
                json!({"source":"bank_import"}).to_string()
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(BankImportPreview { import_id, source_name: Some(attachment.original_name), total_rows: rows.len() as i64, rows })
}

#[tauri::command]
pub fn commit_bank_import(app: AppHandle, request: BankImportCommitRequest) -> Result<BankImportCommitResult, String> {
    let conn = db::connect(&app)?;
    let mut imported_count = 0;
    for row_id in request.selected_row_ids.iter() {
        let row = conn
            .query_row(
                "SELECT id,row_no,txn_date,type,amount,counterparty,description,balance,selected,status FROM bank_import_rows WHERE id=?1 AND import_id=?2",
                params![row_id, request.import_id],
                row_to_bank_import,
            )
            .map_err(|e| e.to_string())?;
        let Some(txn_date) = row.txn_date.clone() else { continue; };
        let Some(amount) = row.amount else { continue; };
        let txn_type = row.r#type.clone().unwrap_or_else(|| if amount >= 0.0 { "income".to_string() } else { "expense".to_string() });
        let category = match txn_type.as_str() {
            "income" => "技术服务费",
            "expense" => "经营支出",
            _ => "转账",
        };
        let transaction_id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO transactions(id,txn_date,type,category,amount,counterparty,description,source_import_id,source_row_id,match_status,created_at,updated_at) \
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'unmatched',datetime('now'),datetime('now'))",
            params![
                transaction_id,
                txn_date,
                txn_type,
                category,
                amount.abs(),
                row.counterparty,
                row.description,
                request.import_id,
                row.id
            ],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE bank_import_rows SET status='committed', transaction_id=?1 WHERE id=?2",
            params![transaction_id, row_id],
        )
        .map_err(|e| e.to_string())?;
        imported_count += 1;
    }
    conn.execute(
        "UPDATE bank_imports SET status='committed', committed_at=datetime('now') WHERE id=?1",
        params![request.import_id],
    )
    .map_err(|e| e.to_string())?;
    let suggestions = matching::run_auto_match_internal(&app)?;
    let match_count = suggestions.iter().filter(|x| x.applied).count() as i64;
    Ok(BankImportCommitResult { imported_count, match_count })
}

#[tauri::command]
pub fn list_bank_import_rows(app: AppHandle, import_id: String) -> Result<Vec<BankImportRow>, String> {
    let conn = db::connect(&app)?;
    let mut stmt = conn
        .prepare("SELECT id,row_no,txn_date,type,amount,counterparty,description,balance,selected,status FROM bank_import_rows WHERE import_id=?1 ORDER BY row_no")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![import_id], row_to_bank_import)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn parse_bank_file(path: &Path) -> Result<Vec<BankImportRow>, String> {
    let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
    if ext == "csv" {
        parse_csv(path)
    } else if ext == "xls" || ext == "xlsx" {
        parse_excel(path)
    } else {
        Err("银行流水仅支持 CSV、XLS、XLSX。".to_string())
    }
}

fn parse_csv(path: &Path) -> Result<Vec<BankImportRow>, String> {
    let text = decode_text_file(path)?;
    let mut reader = csv::ReaderBuilder::new().flexible(true).trim(csv::Trim::All).from_reader(text.as_bytes());
    let headers = reader.headers().map_err(|e| e.to_string())?.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut rows = Vec::new();
    for (idx, rec) in reader.records().enumerate() {
        let rec = rec.map_err(|e| e.to_string())?;
        let cells = rec.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        if let Some(row) = row_from_cells(idx as i64 + 1, &headers, &cells) {
            rows.push(row);
        }
    }
    Ok(rows)
}

fn parse_excel(path: &Path) -> Result<Vec<BankImportRow>, String> {
    let mut workbook = open_workbook_auto(path).map_err(|e| format!("读取 Excel 失败：{e}"))?;
    let range = workbook
        .worksheet_range_at(0)
        .ok_or_else(|| "Excel 没有工作表。".to_string())?
        .map_err(|e| e.to_string())?;
    let table: Vec<Vec<String>> = range.rows().map(|r| r.iter().map(|c| c.to_string()).collect()).collect();
    if table.is_empty() { return Ok(Vec::new()); }
    let headers = table[0].clone();
    let mut rows = Vec::new();
    for (idx, cells) in table.iter().enumerate().skip(1) {
        if let Some(row) = row_from_cells(idx as i64, &headers, cells) {
            rows.push(row);
        }
    }
    Ok(rows)
}

fn row_from_cells(row_no: i64, headers: &[String], cells: &[String]) -> Option<BankImportRow> {
    let get = |aliases: &[&str]| -> Option<String> {
        for alias in aliases {
            if let Some(idx) = headers.iter().position(|h| h.replace(' ', "").contains(alias)) {
                let v = cells.get(idx).map(|s| s.trim().to_string()).unwrap_or_default();
                if !v.is_empty() { return Some(v); }
            }
        }
        None
    };
    let date = get(&["交易日期", "记账日期", "入账日期", "日期", "交易时间"]).or_else(|| cells.get(0).map(|s| normalize_date(s)).filter(|s| !s.is_empty()));
    let description = get(&["摘要", "用途", "备注", "附言", "说明", "交易类型"]).or_else(|| cells.get(1).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
    let counterparty = get(&["对方户名", "对方名称", "交易对手", "收付款人", "客户名称", "户名"]).or_else(|| cells.get(2).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
    let income = get(&["收入金额", "贷方发生额", "贷方", "收入", "收款"]).and_then(|s| parse_amount(&s));
    let expense = get(&["支出金额", "借方发生额", "借方", "支出", "付款"]).and_then(|s| parse_amount(&s));
    let amount_col = get(&["交易金额", "发生额", "金额"]).and_then(|s| parse_amount(&s));
    let balance = get(&["账户余额", "余额"]).and_then(|s| parse_amount(&s));
    let (txn_type, amount) = if let Some(v) = income.filter(|x| *x != 0.0) {
        (Some("income".to_string()), Some(v.abs()))
    } else if let Some(v) = expense.filter(|x| *x != 0.0) {
        (Some("expense".to_string()), Some(v.abs()))
    } else if let Some(v) = amount_col {
        if v >= 0.0 { (Some("income".to_string()), Some(v.abs())) } else { (Some("expense".to_string()), Some(v.abs())) }
    } else {
        (None, None)
    };
    if date.is_none() && amount.is_none() && description.is_none() { return None; }
    Some(BankImportRow {
        id: String::new(),
        row_no,
        txn_date: date.map(|s| normalize_date(&s)),
        r#type: txn_type,
        amount,
        counterparty,
        description,
        balance,
        selected: true,
        status: Some("preview".to_string()),
    })
}

fn row_to_bank_import(r: &rusqlite::Row<'_>) -> rusqlite::Result<BankImportRow> {
    let selected: i64 = r.get(8)?;
    Ok(BankImportRow {
        id: r.get(0)?,
        row_no: r.get(1)?,
        txn_date: r.get(2)?,
        r#type: r.get(3)?,
        amount: r.get(4)?,
        counterparty: r.get(5)?,
        description: r.get(6)?,
        balance: r.get(7)?,
        selected: selected != 0,
        status: r.get(9)?,
    })
}

fn decode_text_file(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let (utf, _, had_errors) = UTF_8.decode(&bytes);
    if !had_errors { return Ok(utf.to_string()); }
    let (gbk, _, _) = GBK.decode(&bytes);
    Ok(gbk.to_string())
}

fn parse_amount(s: &str) -> Option<f64> {
    let cleaned = s.replace(',', "").replace('￥', "").replace('¥', "").replace(' ', "");
    if cleaned.is_empty() { return None; }
    if cleaned.starts_with('(') && cleaned.ends_with(')') {
        cleaned.trim_matches(&['(', ')'][..]).parse::<f64>().ok().map(|v| -v)
    } else {
        cleaned.parse::<f64>().ok()
    }
}

fn normalize_date(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.is_empty() { return String::new(); }
    let no_time = trimmed.split_whitespace().next().unwrap_or(trimmed);
    let parts = no_time
        .replace('年', "-")
        .replace('月', "-")
        .replace('日', "")
        .replace('/', "-")
        .replace('.', "-");
    let p: Vec<_> = parts.split('-').filter(|x| !x.is_empty()).collect();
    if p.len() >= 3 {
        let y = p[0].parse::<i32>().unwrap_or(1970);
        let m = p[1].parse::<u32>().unwrap_or(1);
        let d = p[2].parse::<u32>().unwrap_or(1);
        format!("{y:04}-{m:02}-{d:02}")
    } else {
        trimmed.to_string()
    }
}
