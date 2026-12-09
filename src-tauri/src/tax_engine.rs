use crate::{db, models::{TaxCalendarItem, TaxRiskCheckRow}};
use chrono::{NaiveDate, Utc};
use rusqlite::params;
use tauri::AppHandle;
use uuid::Uuid;

#[tauri::command]
pub fn build_tax_calendar(app: AppHandle, year: i32) -> Result<Vec<TaxCalendarItem>, String> {
    let conn = db::connect(&app)?;
    let items = local_calendar_items(year);
    for (title, period, due_date, notes) in items {
        conn.execute(
            "INSERT OR IGNORE INTO tax_calendar_items(id,title,period,due_date,status,source,notes,created_at,updated_at) VALUES(?1,?2,?3,?4,'todo','local_rule',?5,datetime('now'),datetime('now'))",
            params![Uuid::new_v4().to_string(), title, period, due_date, notes]
        ).map_err(|e| e.to_string())?;
    }
    list_tax_calendar(app, Some(year))
}

#[tauri::command]
pub fn list_tax_calendar(app: AppHandle, year: Option<i32>) -> Result<Vec<TaxCalendarItem>, String> {
    let conn = db::connect(&app)?;
    let today = Utc::now().date_naive();
    let sql = if year.is_some() {
        "SELECT id,title,period,due_date,status,source,notes FROM tax_calendar_items WHERE substr(period,1,4)=?1 ORDER BY due_date"
    } else {
        "SELECT id,title,period,due_date,status,source,notes FROM tax_calendar_items ORDER BY due_date LIMIT 80"
    };
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let mapper = |r: &rusqlite::Row<'_>| {
        let due: String = r.get(3)?;
        let days_left = NaiveDate::parse_from_str(&due, "%Y-%m-%d").ok().map(|d| (d - today).num_days());
        Ok(TaxCalendarItem { id:r.get(0)?, title:r.get(1)?, period:r.get(2)?, due_date:due, status:r.get(4)?, source:r.get(5)?, notes:r.get(6)?, days_left })
    };
    let rows = if let Some(y) = year {
        stmt.query_map(params![y.to_string()], mapper)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else {
        stmt.query_map([], mapper)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    Ok(rows)
}

#[tauri::command]
pub fn run_tax_risk_checks(app: AppHandle, period: String) -> Result<Vec<TaxRiskCheckRow>, String> {
    let conn = db::connect(&app)?;
    conn.execute("DELETE FROM tax_risk_checks WHERE period=?1", params![period.clone()]).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let income: f64 = conn.query_row("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND substr(txn_date,1,7)=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let sales: f64 = conn.query_row("SELECT COALESCE(SUM(total_amount),0) FROM invoices WHERE direction='sales' AND substr(invoice_date,1,7)=?1 AND status NOT IN ('voided','red')", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let purchase: f64 = conn.query_row("SELECT COALESCE(SUM(total_amount),0) FROM invoices WHERE direction='purchase' AND substr(invoice_date,1,7)=?1 AND status NOT IN ('voided','red')", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let expense: f64 = conn.query_row("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='expense' AND substr(txn_date,1,7)=?1", params![period.clone()], |r| r.get(0)).unwrap_or(0.0);
    let unverified: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE substr(invoice_date,1,7)=?1 AND verify_status <> 'verified'", params![period.clone()], |r| r.get(0)).unwrap_or(0);
    let duplicate_rows: i64 = conn.query_row("SELECT COUNT(*) FROM (SELECT direction,invoice_no,COALESCE(invoice_code,'') c,COUNT(*) n FROM invoices GROUP BY direction,invoice_no,c HAVING n>1)", [], |r| r.get(0)).unwrap_or(0);
    let diff = (income - sales).abs();
    push_risk(&conn, &mut out, &period, "TAX-001", if diff>1000.0 {"medium"} else {"info"}, "收入流水与销项发票差异", if diff>1000.0 {"open"} else {"passed"}, format!("收入流水 {income:.2}，销项发票 {sales:.2}，差异 {diff:.2}。"), "区分未开票收入、预收款、漏导发票，申报前必须标注原因。")?;
    let cost_diff = (expense - purchase).abs();
    push_risk(&conn, &mut out, &period, "TAX-002", if cost_diff>1000.0 {"medium"} else {"info"}, "支出流水与成本发票差异", if cost_diff>1000.0 {"open"} else {"passed"}, format!("支出流水 {expense:.2}，成本/进项发票 {purchase:.2}，差异 {cost_diff:.2}。"), "补充成本票、银行回单或业务说明，不能凭空列支。")?;
    push_risk(&conn, &mut out, &period, "TAX-003", if unverified>0 {"high"} else {"info"}, "发票验真状态", if unverified>0 {"open"} else {"passed"}, format!("本期有 {unverified} 张发票未验真或未标记验真。"), "使用官方查验平台/合规接口查验后保存证据。")?;
    push_risk(&conn, &mut out, &period, "TAX-004", if duplicate_rows>0 {"high"} else {"info"}, "发票重复入账", if duplicate_rows>0 {"open"} else {"passed"}, format!("系统发现 {duplicate_rows} 组疑似重复发票。"), "保留一条有效记录，其他标记为重复或作废。")?;
    Ok(out)
}

fn local_calendar_items(year: i32) -> Vec<(String,String,String,String)> {
    let mut out = Vec::new();
    for q in 1..=4 {
        let end_month = q * 3;
        let period = format!("{}-Q{}", year, q);
        let due_month = if q == 4 { 1 } else { end_month + 1 };
        let due_year = if q == 4 { year + 1 } else { year };
        let due_date = NaiveDate::from_ymd_opt(due_year, due_month as u32, 15).unwrap();
        out.push(("增值税及附加申报核对".to_string(), period.clone(), due_date.format("%Y-%m-%d").to_string(), "本地提醒按常见季报节奏生成，遇节假日顺延以电子税务局为准。".to_string()));
        out.push(("经营所得个人所得税预缴核对".to_string(), period.clone(), due_date.format("%Y-%m-%d").to_string(), "汇总收入、成本、费用、税费及未匹配事项。".to_string()));
    }
    out.push(("个体工商户年度报告".to_string(), format!("{}-annual", year - 1), format!("{}-06-30", year), "每年 1 月 1 日至 6 月 30 日报送上一年度年报。".to_string()));
    out
}

fn push_risk(conn: &rusqlite::Connection, out: &mut Vec<TaxRiskCheckRow>, period: &str, code: &str, severity: &str, title: &str, status: &str, detail: String, action_hint: &str) -> Result<(), String> {
    let id = Uuid::new_v4().to_string();
    conn.execute("INSERT INTO tax_risk_checks(id,period,risk_code,severity,title,status,detail,action_hint,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,datetime('now'))", params![id, period, code, severity, title, status, detail, action_hint]).map_err(|e| e.to_string())?;
    out.push(TaxRiskCheckRow { id, period:period.to_string(), risk_code:code.to_string(), severity:severity.to_string(), title:title.to_string(), status:status.to_string(), detail:Some(detail), action_hint:Some(action_hint.to_string()) });
    Ok(())
}
