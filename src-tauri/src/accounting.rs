use crate::{db, models::*};
use chrono::{Datelike, NaiveDate, Utc};
use rusqlite::{params, OptionalExtension};
use serde_json::json;
use tauri::AppHandle;
use uuid::Uuid;

const DEFAULT_ACCOUNTS: &[(&str, &str, &str, &str, i64, i64)] = &[
    ("1002", "银行存款", "asset", "debit", 1, 0),
    ("1122", "应收账款", "asset", "debit", 0, 0),
    ("1221", "其他应收款", "asset", "debit", 0, 0),
    ("1601", "固定资产", "asset", "debit", 0, 0),
    ("2202", "应付账款", "liability", "credit", 0, 0),
    ("2221", "应交税费", "liability", "credit", 0, 1),
    ("3001", "经营者投入", "equity", "credit", 0, 0),
    ("5001", "主营业务收入", "income", "credit", 0, 0),
    ("5401", "主营业务成本", "expense", "debit", 0, 0),
    ("5601", "销售费用", "expense", "debit", 0, 0),
    ("5602", "管理费用", "expense", "debit", 0, 0),
    ("5603", "财务费用", "expense", "debit", 0, 0),
];

#[tauri::command]
pub fn ensure_default_accounts(app: AppHandle) -> Result<Vec<AccountRow>, String> {
    let conn = db::connect(&app)?;
    for (code, name, category, normal_balance, is_cash, is_tax) in DEFAULT_ACCOUNTS {
        conn.execute(
            "INSERT OR IGNORE INTO chart_accounts(id,code,name,category,normal_balance,is_cash,is_tax,is_active,created_at,updated_at) \
             VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,1,datetime('now'),datetime('now'))",
            params![code, name, category, normal_balance, is_cash, is_tax],
        ).map_err(|e| e.to_string())?;
    }
    ensure_default_rules(&conn)?;
    list_accounts_from_conn(&conn)
}

#[tauri::command]
pub fn list_accounts(app: AppHandle) -> Result<Vec<AccountRow>, String> {
    let conn = db::connect(&app)?;
    ensure_default_accounts(app.clone())?;
    list_accounts_from_conn(&conn)
}

fn list_accounts_from_conn(conn: &rusqlite::Connection) -> Result<Vec<AccountRow>, String> {
    let mut stmt = conn.prepare(
        "SELECT id,code,name,category,normal_balance,is_cash,is_tax,is_active FROM chart_accounts ORDER BY code"
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(AccountRow {
            id: r.get(0)?, code: r.get(1)?, name: r.get(2)?, category: r.get(3)?, normal_balance: r.get(4)?,
            is_cash: r.get::<_, i64>(5)? != 0, is_tax: r.get::<_, i64>(6)? != 0, is_active: r.get::<_, i64>(7)? != 0,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn ensure_default_rules(conn: &rusqlite::Connection) -> Result<(), String> {
    let rules = [
        ("收入流水转凭证", "transaction", "income", "", "1002", "5001", "收到{counterparty}款项：{summary}", 10),
        ("支出流水转凭证", "transaction", "expense", "", "5602", "1002", "支付{counterparty}款项：{summary}", 20),
        ("服务成本支出", "transaction", "expense", "云|服务器|软件|服务|采购", "5401", "1002", "支付服务成本：{summary}", 5),
        ("银行手续费", "transaction", "expense", "手续费|结算费|账户管理", "5603", "1002", "支付银行费用：{summary}", 4),
        ("销项发票入账", "invoice", "sales", "", "1122", "5001", "开具销项发票：{summary}", 10),
        ("进项/成本发票入账", "invoice", "purchase", "", "5401", "2202", "收到成本费用发票：{summary}", 10),
    ];
    for (name, source_type, direction, keyword, debit, credit, summary, priority) in rules {
        conn.execute(
            "INSERT OR IGNORE INTO voucher_rules(id,name,source_type,direction,category_keyword,debit_account_code,credit_account_code,summary_template,priority,enabled,created_at,updated_at) \
             VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7,?8,1,datetime('now'),datetime('now'))",
            params![name, source_type, direction, keyword, debit, credit, summary, priority]
        ).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn generate_vouchers_from_sources(app: AppHandle, period: Option<String>) -> Result<Vec<VoucherRow>, String> {
    let conn = db::connect(&app)?;
    ensure_default_accounts(app.clone())?;
    let target_period = period.unwrap_or_else(|| Utc::now().format("%Y-%m").to_string());
    ensure_period(&conn, &target_period)?;
    generate_transaction_vouchers(&conn, &target_period)?;
    generate_invoice_vouchers(&conn, &target_period)?;
    list_vouchers_for_period(&conn, &target_period)
}

#[tauri::command]
pub fn list_vouchers(app: AppHandle, period: Option<String>) -> Result<Vec<VoucherRow>, String> {
    let conn = db::connect(&app)?;
    if let Some(p) = period { list_vouchers_for_period(&conn, &p) } else { list_recent_vouchers(&conn) }
}

#[tauri::command]
pub fn post_voucher(app: AppHandle, id: String) -> Result<bool, String> {
    let conn = db::connect(&app)?;
    let (debit, credit): (f64, f64) = conn.query_row(
        "SELECT COALESCE(SUM(debit),0),COALESCE(SUM(credit),0) FROM voucher_lines WHERE voucher_id=?1",
        params![id.clone()], |r| Ok((r.get(0)?, r.get(1)?))
    ).map_err(|e| e.to_string())?;
    if (debit - credit).abs() > 0.005 { return Err("借贷不平，不能过账。".to_string()); }
    conn.execute(
        "UPDATE vouchers SET status='posted',total_debit=?1,total_credit=?2,updated_at=datetime('now') WHERE id=?3",
        params![debit, credit, id]
    ).map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn run_month_end_checks(app: AppHandle, period: String) -> Result<Vec<MonthEndCheckRow>, String> {
    let conn = db::connect(&app)?;
    conn.execute("DELETE FROM month_end_checks WHERE period=?1", params![period.clone()]).map_err(|e| e.to_string())?;
    let mut checks = Vec::new();
    let unposted: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period=?1 AND status <> 'posted'", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    push_check(&conn, &mut checks, &period, "凭证", if unposted>0 {"high"} else {"info"}, "未过账凭证", if unposted>0 {"open"} else {"passed"}, format!("本期还有 {unposted} 张凭证未过账。"), "进入凭证页，核对后点击过账。")?;
    let unbalanced: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period=?1 AND ABS(total_debit-total_credit)>0.005", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    push_check(&conn, &mut checks, &period, "凭证", if unbalanced>0 {"high"} else {"info"}, "借贷平衡检查", if unbalanced>0 {"open"} else {"passed"}, format!("发现 {unbalanced} 张借贷不平凭证。"), "调整凭证分录，确保借贷金额一致。")?;
    let unmatched: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE substr(txn_date,1,7)=?1 AND COALESCE(match_status,'unmatched') <> 'matched'", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    push_check(&conn, &mut checks, &period, "对账", if unmatched>0 {"medium"} else {"info"}, "流水匹配检查", if unmatched>0 {"open"} else {"passed"}, format!("本期还有 {unmatched} 条流水未匹配合同/发票。"), "运行自动匹配，低置信度建议人工确认。")?;
    let pending_ocr: i64 = conn.query_row("SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')", [], |r| r.get(0)).unwrap_or(0);
    push_check(&conn, &mut checks, &period, "发票", if pending_ocr>0 {"medium"} else {"info"}, "发票草稿检查", if pending_ocr>0 {"open"} else {"passed"}, format!("还有 {pending_ocr} 张 OCR 草稿未确认。"), "进入附件/OCR页确认字段后入账。")?;
    let income: f64 = conn.query_row("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND substr(txn_date,1,7)=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let sales: f64 = conn.query_row("SELECT COALESCE(SUM(total_amount),0) FROM invoices WHERE direction='sales' AND substr(invoice_date,1,7)=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let diff = (income - sales).abs();
    push_check(&conn, &mut checks, &period, "税务", if diff>1000.0 {"medium"} else {"info"}, "收入与销项票差异", if diff>1000.0 {"open"} else {"passed"}, format!("收入流水 {income:.2}，销项发票 {sales:.2}，差异 {diff:.2}。"), "区分未开票收入、预收款、漏导票据，再生成申报包。")?;
    Ok(checks)
}

#[tauri::command]
pub fn close_period(app: AppHandle, period: String) -> Result<bool, String> {
    let checks = run_month_end_checks(app.clone(), period.clone())?;
    let blocker = checks.iter().any(|c| c.status == "open" && c.severity == "high");
    if blocker { return Err("存在高风险未处理事项，暂不建议结账。".to_string()); }
    let conn = db::connect(&app)?;
    ensure_period(&conn, &period)?;
    conn.execute(
        "UPDATE fiscal_periods SET status='closed',closed_at=datetime('now'),updated_at=datetime('now') WHERE period=?1",
        params![period]
    ).map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn generate_financial_report(app: AppHandle, period: String) -> Result<FinancialReport, String> {
    let conn = db::connect(&app)?;
    let revenue: f64 = conn.query_row(
        "SELECT COALESCE(SUM(credit-debit),0) FROM voucher_lines vl JOIN vouchers v ON v.id=vl.voucher_id WHERE v.period=?1 AND v.status='posted' AND vl.account_code LIKE '5%' AND vl.account_code='5001'",
        params![period.clone()], |r| r.get(0)
    ).unwrap_or(0.0);
    let expense: f64 = conn.query_row(
        "SELECT COALESCE(SUM(debit-credit),0) FROM voucher_lines vl JOIN vouchers v ON v.id=vl.voucher_id WHERE v.period=?1 AND v.status='posted' AND (vl.account_code LIKE '54%' OR vl.account_code LIKE '56%')",
        params![period.clone()], |r| r.get(0)
    ).unwrap_or(0.0);
    let cash_in: f64 = conn.query_row("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND substr(txn_date,1,7)=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let cash_out: f64 = conn.query_row("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='expense' AND substr(txn_date,1,7)=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let voucher_count: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    let unposted_voucher_count: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period=?1 AND status <> 'posted'", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    let receivable: f64 = conn.query_row("SELECT COALESCE(SUM(amount),0) FROM contracts WHERE status NOT IN ('paid','closed')", [], |r| r.get(0)).unwrap_or(0.0);
    let payable: f64 = conn.query_row("SELECT COALESCE(SUM(total_amount),0) FROM invoices WHERE direction='purchase' AND status NOT IN ('reimbursed','voided','red')", [], |r| r.get(0)).unwrap_or(0.0);
    let tax_reserve = if cash_in <= 100000.0 { 0.0 } else { (cash_in * 0.01 * 100.0).round()/100.0 };
    let mut warnings = Vec::new();
    if unposted_voucher_count > 0 { warnings.push(format!("还有 {unposted_voucher_count} 张未过账凭证，报表为暂估结果。")); }
    if voucher_count == 0 { warnings.push("本期尚未生成凭证，请先从流水/发票生成凭证。".to_string()); }
    let payload = json!({"period": period.clone(), "revenue": revenue, "expense": expense, "profit": revenue-expense, "cashIn": cash_in, "cashOut": cash_out, "taxReserve": tax_reserve, "warnings": warnings.clone()});
    let report = FinancialReport { period: period.clone(), revenue, expense, profit: revenue-expense, cash_in, cash_out, cash_balance: cash_in-cash_out, receivable, payable, tax_reserve, voucher_count, unposted_voucher_count, warnings, payload_json: payload.to_string(), generated_at: Utc::now().to_rfc3339() };
    conn.execute(
        "INSERT INTO report_snapshots(id,period,report_type,payload_json,created_at) VALUES(?1,?2,'financial_monthly',?3,datetime('now'))",
        params![Uuid::new_v4().to_string(), &period, &report.payload_json]
    ).ok();
    Ok(report)
}

#[tauri::command]
pub fn generate_reconciliation_summary(app: AppHandle, period: String) -> Result<ReconciliationSummary, String> {
    let conn = db::connect(&app)?;
    let bank_statement_total: f64 = conn.query_row("SELECT COALESCE(SUM(CASE WHEN type='income' THEN amount WHEN type='expense' THEN -amount ELSE 0 END),0) FROM transactions WHERE substr(txn_date,1,7)=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let ledger_cash_total: f64 = conn.query_row("SELECT COALESCE(SUM(debit-credit),0) FROM voucher_lines vl JOIN vouchers v ON v.id=vl.voucher_id WHERE v.period=?1 AND v.status='posted' AND vl.account_code='1002'", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let unmatched_transactions: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE substr(txn_date,1,7)=?1 AND COALESCE(match_status,'unmatched') <> 'matched'", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    let unlinked_invoices: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE substr(invoice_date,1,7)=?1 AND contract_id IS NULL", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    let unposted_vouchers: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period=?1 AND status <> 'posted'", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    let difference = bank_statement_total - ledger_cash_total;
    let mut recommendations = Vec::new();
    if unmatched_transactions > 0 { recommendations.push("先处理未匹配流水，再生成或调整凭证。".to_string()); }
    if unlinked_invoices > 0 { recommendations.push("把发票关联合同或对应成本支出，避免账票脱节。".to_string()); }
    if unposted_vouchers > 0 { recommendations.push("过账所有已核对凭证后再结账。".to_string()); }
    if difference.abs() > 0.01 { recommendations.push("银行净流入与银行存款科目发生额不一致，请核对是否有漏凭证或重复记账。".to_string()); }
    if recommendations.is_empty() { recommendations.push("本期银行流水、凭证和票据未发现明显差异，可进入结账检查。".to_string()); }
    let status = if difference.abs() < 0.01 && unmatched_transactions == 0 && unposted_vouchers == 0 { "balanced" } else { "needs_review" }.to_string();
    Ok(ReconciliationSummary { period, bank_statement_total, ledger_cash_total, difference, unmatched_transactions, unlinked_invoices, unposted_vouchers, status, recommendations })
}

fn generate_transaction_vouchers(conn: &rusqlite::Connection, period: &str) -> Result<(), String> {
    let mut stmt = conn.prepare(
        "SELECT id,txn_date,type,category,amount,counterparty,description FROM transactions WHERE substr(txn_date,1,7)=?1 AND id NOT IN (SELECT source_id FROM vouchers WHERE source_type='transaction')"
    ).map_err(|e| e.to_string())?;
    let txns = stmt.query_map(params![period], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, f64>(4)?, r.get::<_, Option<String>>(5)?, r.get::<_, Option<String>>(6)?)))
        .map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    for (id, date, direction, category, amount, counterparty, description) in txns {
        let (debit, credit, template) = rule_for(conn, "transaction", &direction, &category)?;
        let summary = render_summary(&template, counterparty.as_deref().unwrap_or(""), description.as_deref().unwrap_or(&category));
        create_two_line_voucher(conn, period, &date, "transaction", &id, &summary, &debit, &credit, amount, counterparty.as_deref())?;
    }
    Ok(())
}

fn generate_invoice_vouchers(conn: &rusqlite::Connection, period: &str) -> Result<(), String> {
    let mut stmt = conn.prepare(
        "SELECT id,invoice_date,direction,total_amount,buyer_name,seller_name,invoice_no FROM invoices WHERE substr(invoice_date,1,7)=?1 AND status NOT IN ('voided','red') AND id NOT IN (SELECT source_id FROM vouchers WHERE source_type='invoice')"
    ).map_err(|e| e.to_string())?;
    let invoices = stmt.query_map(params![period], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, f64>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, Option<String>>(5)?, r.get::<_, String>(6)?)))
        .map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    for (id, date, direction, amount, buyer, seller, invoice_no) in invoices {
        let (debit, credit, template) = rule_for(conn, "invoice", &direction, "")?;
        let party = if direction == "sales" { buyer } else { seller };
        let summary = render_summary(&template, party.as_deref().unwrap_or(""), &format!("发票号 {invoice_no}"));
        create_two_line_voucher(conn, period, &date, "invoice", &id, &summary, &debit, &credit, amount, party.as_deref())?;
    }
    Ok(())
}

fn rule_for(conn: &rusqlite::Connection, source_type: &str, direction: &str, category: &str) -> Result<(String,String,String), String> {
    let mut stmt = conn.prepare(
        "SELECT debit_account_code,credit_account_code,summary_template,COALESCE(category_keyword,'') FROM voucher_rules WHERE enabled=1 AND source_type=?1 AND direction=?2 ORDER BY priority ASC"
    ).map_err(|e| e.to_string())?;
    let rules = stmt.query_map(params![source_type, direction], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)))
        .map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    for (d,c,t,k) in rules.iter() {
        if k.trim().is_empty() || k.split('|').any(|x| !x.is_empty() && category.contains(x)) { return Ok((d.clone(), c.clone(), t.clone())); }
    }
    if direction == "income" || direction == "sales" { Ok(("1002".to_string(), "5001".to_string(), "收到款项：{summary}".to_string())) } else { Ok(("5602".to_string(), "1002".to_string(), "支付款项：{summary}".to_string())) }
}

fn render_summary(template: &str, counterparty: &str, summary: &str) -> String {
    template.replace("{counterparty}", counterparty).replace("{summary}", summary)
}

fn account_name(conn: &rusqlite::Connection, code: &str) -> Result<String, String> {
    conn.query_row("SELECT name FROM chart_accounts WHERE code=?1", params![code], |r| r.get(0)).optional().map_err(|e| e.to_string())?.ok_or_else(|| format!("科目 {code} 不存在"))
}

fn account_id(conn: &rusqlite::Connection, code: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT id FROM chart_accounts WHERE code=?1", params![code], |r| r.get(0)).optional().map_err(|e| e.to_string())
}

fn create_two_line_voucher(conn: &rusqlite::Connection, period: &str, voucher_date: &str, source_type: &str, source_id: &str, summary: &str, debit_code: &str, credit_code: &str, amount: f64, aux: Option<&str>) -> Result<(), String> {
    let id = Uuid::new_v4().to_string();
    let voucher_no = next_voucher_no(conn, period)?;
    conn.execute(
        "INSERT OR IGNORE INTO vouchers(id,voucher_no,voucher_date,period,source_type,source_id,summary,status,total_debit,total_credit,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,'draft',?8,?8,datetime('now'),datetime('now'))",
        params![id, voucher_no, voucher_date, period, source_type, source_id, summary, amount]
    ).map_err(|e| e.to_string())?;
    if conn.changes() == 0 { return Ok(()); }
    let debit_name = account_name(conn, debit_code)?;
    let credit_name = account_name(conn, credit_code)?;
    let debit_id = account_id(conn, debit_code)?;
    let credit_id = account_id(conn, credit_code)?;
    conn.execute(
        "INSERT INTO voucher_lines(id,voucher_id,line_no,account_id,account_code,account_name,description,debit,credit,aux_type,aux_id) VALUES(?1,?2,1,?3,?4,?5,?6,?7,0,'counterparty',?8)",
        params![Uuid::new_v4().to_string(), id, debit_id, debit_code, debit_name, summary, amount, aux]
    ).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO voucher_lines(id,voucher_id,line_no,account_id,account_code,account_name,description,debit,credit,aux_type,aux_id) VALUES(?1,?2,2,?3,?4,?5,?6,0,?7,'counterparty',?8)",
        params![Uuid::new_v4().to_string(), id, credit_id, credit_code, credit_name, summary, amount, aux]
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn next_voucher_no(conn: &rusqlite::Connection, period: &str) -> Result<String, String> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period=?1", params![period], |r| r.get(0)).unwrap_or(0);
    Ok(format!("记-{}-{:04}", period.replace('-', ""), count + 1))
}

fn list_recent_vouchers(conn: &rusqlite::Connection) -> Result<Vec<VoucherRow>, String> {
    let mut stmt = conn.prepare("SELECT DISTINCT period FROM vouchers ORDER BY period DESC LIMIT 3").map_err(|e| e.to_string())?;
    let periods = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for p in periods { out.extend(list_vouchers_for_period(conn, &p)?); }
    Ok(out)
}

fn list_vouchers_for_period(conn: &rusqlite::Connection, period: &str) -> Result<Vec<VoucherRow>, String> {
    let mut stmt = conn.prepare(
        "SELECT id,voucher_no,voucher_date,period,source_type,source_id,summary,status,total_debit,total_credit FROM vouchers WHERE period=?1 ORDER BY voucher_date DESC, voucher_no DESC LIMIT 200"
    ).map_err(|e| e.to_string())?;
    let heads = stmt.query_map(params![period], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, Option<String>>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, f64>(8)?, r.get::<_, f64>(9)?)))
        .map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let mut vouchers = Vec::new();
    for (id, no, date, period, source_type, source_id, summary, status, debit, credit) in heads {
        vouchers.push(VoucherRow { lines: list_lines(conn, &id)?, id, voucher_no: no, voucher_date: date, period, source_type, source_id, summary, status, total_debit: debit, total_credit: credit });
    }
    Ok(vouchers)
}

fn list_lines(conn: &rusqlite::Connection, voucher_id: &str) -> Result<Vec<VoucherLineRow>, String> {
    let mut stmt = conn.prepare("SELECT id,voucher_id,line_no,account_code,account_name,description,debit,credit,aux_type,aux_id FROM voucher_lines WHERE voucher_id=?1 ORDER BY line_no").map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![voucher_id], |r| Ok(VoucherLineRow { id:r.get(0)?, voucher_id:r.get(1)?, line_no:r.get(2)?, account_code:r.get(3)?, account_name:r.get(4)?, description:r.get(5)?, debit:r.get(6)?, credit:r.get(7)?, aux_type:r.get(8)?, aux_id:r.get(9)? }))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn ensure_period(conn: &rusqlite::Connection, period: &str) -> Result<(), String> {
    let start = format!("{period}-01");
    let d = NaiveDate::parse_from_str(&start, "%Y-%m-%d").map_err(|_| "期间格式应为 YYYY-MM".to_string())?;
    let next = if d.month() == 12 { NaiveDate::from_ymd_opt(d.year()+1, 1, 1).unwrap() } else { NaiveDate::from_ymd_opt(d.year(), d.month()+1, 1).unwrap() };
    conn.execute("INSERT OR IGNORE INTO fiscal_periods(period,start_date,end_date,status,created_at,updated_at) VALUES(?1,?2,?3,'open',datetime('now'),datetime('now'))", params![period, start, next.format("%Y-%m-%d").to_string()]).map_err(|e| e.to_string())?;
    Ok(())
}

fn push_check(conn: &rusqlite::Connection, list: &mut Vec<MonthEndCheckRow>, period: &str, module: &str, severity: &str, title: &str, status: &str, detail: String, action_hint: &str) -> Result<(), String> {
    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO month_end_checks(id,period,module,severity,title,status,detail,action_hint,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,datetime('now'))",
        params![id, period, module, severity, title, status, detail, action_hint]
    ).map_err(|e| e.to_string())?;
    list.push(MonthEndCheckRow { id, period: period.to_string(), module: module.to_string(), severity: severity.to_string(), title: title.to_string(), status: status.to_string(), detail: Some(detail), action_hint: Some(action_hint.to_string()) });
    Ok(())
}
