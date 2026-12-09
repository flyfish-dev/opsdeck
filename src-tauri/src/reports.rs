use crate::{db, models::{AnnualReportDraft, QuarterlyTaxPackage}};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::json;
use tauri::AppHandle;
use uuid::Uuid;

#[tauri::command]
pub fn generate_quarterly_tax_package(app: AppHandle, year: i32, quarter: i32) -> Result<QuarterlyTaxPackage, String> {
    if !(1..=4).contains(&quarter) {
        return Err("季度必须是 1 到 4。".to_string());
    }
    let conn = db::connect(&app)?;
    let (start, end) = quarter_range(year, quarter);
    let income_total = sum_transactions(&conn, "income", &start, &end)?;
    let expense_total = sum_transactions(&conn, "expense", &start, &end)?;
    let sales_invoice_total = sum_invoices(&conn, "sales", &start, &end)?;
    let purchase_invoice_total = sum_invoices(&conn, "purchase", &start, &end)?;
    let pending_ocr: i64 = conn.query_row(
        "SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')",
        [],
        |r| r.get(0),
    ).unwrap_or(0);
    let unmatched: i64 = conn.query_row(
        "SELECT COUNT(*) FROM transactions WHERE txn_date>=?1 AND txn_date<?2 AND COALESCE(match_status,'unmatched') <> 'matched'",
        params![start, end],
        |r| r.get(0),
    ).unwrap_or(0);
    let unverified_invoice: i64 = conn.query_row(
        "SELECT COUNT(*) FROM invoices WHERE invoice_date>=?1 AND invoice_date<?2 AND verify_status <> 'verified'",
        params![start, end],
        |r| r.get(0),
    ).unwrap_or(0);

    let estimated_vat = if income_total <= 300_000.0 { 0.0 } else { (income_total * 0.01 * 100.0).round() / 100.0 };
    let estimated_surcharge = (estimated_vat * 0.12 * 100.0).round() / 100.0;
    let estimated_operating_income = income_total - expense_total;
    let mut warnings = Vec::new();
    if pending_ocr > 0 { warnings.push(format!("还有 {pending_ocr} 张发票 OCR 草稿未确认。")); }
    if unmatched > 0 { warnings.push(format!("本季度还有 {unmatched} 条流水未匹配合同/发票。")); }
    if unverified_invoice > 0 { warnings.push(format!("本季度还有 {unverified_invoice} 张发票未验真或未标记验真。")); }
    if (income_total - sales_invoice_total).abs() > 1_000.0 {
        warnings.push("收入流水与销项发票金额差异较大，请核对是否未开票、预收款或导入遗漏。".to_string());
    }
    if income_total <= 300_000.0 {
        warnings.push("增值税为小规模季度 30 万以内免征场景的本地参考估算；最终以电子税务局申报表为准。".to_string());
    } else {
        warnings.push("增值税按 1% 征收率做本地参考估算；专票、差额、免税项目需人工核对。".to_string());
    }

    let period = format!("{year} 年第 {quarter} 季度");
    let payload = json!({
        "type": "quarterly_small_scale_local_draft",
        "year": year,
        "quarter": quarter,
        "startDate": start,
        "endDateExclusive": end,
        "incomeTotal": income_total,
        "expenseTotal": expense_total,
        "salesInvoiceTotal": sales_invoice_total,
        "purchaseInvoiceTotal": purchase_invoice_total,
        "estimatedVat": estimated_vat,
        "estimatedSurcharge": estimated_surcharge,
        "estimatedOperatingIncome": estimated_operating_income,
        "warnings": warnings,
        "complianceNote": "本地生成核对包，不代替电子税务局正式申报，也不模拟登录。"
    });
    let generated_at = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO tax_reports(id,period,tax_type,status,payload_json,generated_at) VALUES(?1,?2,'quarterly_small_scale','draft',?3,?4)",
        params![Uuid::new_v4().to_string(), format!("{year}-Q{quarter}"), payload.to_string(), generated_at],
    ).map_err(|e| e.to_string())?;

    Ok(QuarterlyTaxPackage {
        year,
        quarter,
        period,
        income_total,
        expense_total,
        sales_invoice_total,
        purchase_invoice_total,
        estimated_vat,
        estimated_surcharge,
        estimated_operating_income,
        warnings: payload.get("warnings").and_then(|v| v.as_array()).map(|arr| arr.iter().filter_map(|x| x.as_str().map(ToString::to_string)).collect()).unwrap_or_default(),
        payload_json: serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string()),
        generated_at,
    })
}

#[tauri::command]
pub fn generate_annual_report(app: AppHandle, year: i32) -> Result<AnnualReportDraft, String> {
    let conn = db::connect(&app)?;
    let start = format!("{year:04}-01-01");
    let end = format!("{:04}-01-01", year + 1);
    let revenue = sum_transactions(&conn, "income", &start, &end)?;
    let expense = sum_transactions(&conn, "expense", &start, &end)?;
    let tax_paid: f64 = conn.query_row(
        "SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='expense' AND txn_date>=?1 AND txn_date<?2 AND (category LIKE '%税%' OR description LIKE '%税%')",
        params![start, end],
        |r| r.get(0),
    ).unwrap_or(0.0);
    let net_income = revenue - expense;
    let employees = existing_i64(&conn, "SELECT employees FROM annual_reports WHERE year=?1", year).unwrap_or(1);
    let websites = existing_json_vec(&conn, "SELECT websites_json FROM annual_reports WHERE year=?1", year).unwrap_or_default();
    let licenses = existing_json_vec(&conn, "SELECT licenses_json FROM annual_reports WHERE year=?1", year).unwrap_or_default();
    let production_info = existing_profile_text(&conn).unwrap_or_else(|| "软件开发；技术服务、技术咨询；信息技术咨询服务。".to_string());

    let mut pending_items = Vec::new();
    let pending_ocr: i64 = conn.query_row("SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')", [], |r| r.get(0)).unwrap_or(0);
    let unmatched: i64 = conn.query_row(
        "SELECT COUNT(*) FROM transactions WHERE txn_date>=?1 AND txn_date<?2 AND COALESCE(match_status,'unmatched') <> 'matched'",
        params![start, end],
        |r| r.get(0),
    ).unwrap_or(0);
    let missing_contract_files: i64 = conn.query_row(
        "SELECT COUNT(*) FROM contracts WHERE substr(COALESCE(sign_date,created_at),1,4)=?1 AND file_id IS NULL",
        params![year.to_string()],
        |r| r.get(0),
    ).unwrap_or(0);
    if pending_ocr > 0 { pending_items.push(format!("确认 {pending_ocr} 张发票 OCR 草稿。")); }
    if unmatched > 0 { pending_items.push(format!("处理 {unmatched} 条年度未匹配流水。")); }
    if missing_contract_files > 0 { pending_items.push(format!("补充 {missing_contract_files} 份合同附件或验收材料。")); }
    if revenue == 0.0 { pending_items.push("本年收入为 0，请确认是否真实无经营或流水未导入。".to_string()); }

    let generated_at = Utc::now().to_rfc3339();
    let generated = json!({
        "type": "annual_report_local_draft",
        "year": year,
        "revenue": revenue,
        "expense": expense,
        "netIncome": net_income,
        "taxPaid": tax_paid,
        "productionInfo": production_info,
        "websites": websites.clone(),
        "licenses": licenses.clone(),
        "employees": employees,
        "pendingItems": pending_items,
        "complianceNote": "本地年报草稿用于核对，最终应登录国家企业信用信息公示系统提交。"
    });
    conn.execute(
        "INSERT INTO annual_reports(id,year,status,revenue,expense,tax_paid,employees,websites_json,licenses_json,generated_json,created_at,updated_at) \
         VALUES(?1,?2,'draft',?3,?4,?5,?6,?7,?8,?9,datetime('now'),datetime('now')) \
         ON CONFLICT(year) DO UPDATE SET revenue=excluded.revenue,expense=excluded.expense,tax_paid=excluded.tax_paid,employees=excluded.employees,websites_json=excluded.websites_json,licenses_json=excluded.licenses_json,generated_json=excluded.generated_json,updated_at=datetime('now')",
        params![
            Uuid::new_v4().to_string(),
            year,
            revenue,
            expense,
            tax_paid,
            employees,
            serde_json::to_string(&websites).unwrap_or_else(|_| "[]".to_string()),
            serde_json::to_string(&licenses).unwrap_or_else(|_| "[]".to_string()),
            serde_json::to_string_pretty(&generated).unwrap_or_else(|_| generated.to_string())
        ],
    ).map_err(|e| e.to_string())?;

    Ok(AnnualReportDraft {
        year,
        revenue,
        expense,
        net_income,
        tax_paid,
        production_info,
        websites,
        licenses,
        employees,
        pending_items: generated.get("pendingItems").and_then(|v| v.as_array()).map(|arr| arr.iter().filter_map(|x| x.as_str().map(ToString::to_string)).collect()).unwrap_or_default(),
        generated_at,
    })
}

fn quarter_range(year: i32, quarter: i32) -> (String, String) {
    let start_month = (quarter - 1) * 3 + 1;
    let end_month = start_month + 3;
    let start = format!("{year:04}-{start_month:02}-01");
    let end = if end_month > 12 { format!("{:04}-01-01", year + 1) } else { format!("{year:04}-{end_month:02}-01") };
    (start, end)
}

fn sum_transactions(conn: &rusqlite::Connection, txn_type: &str, start: &str, end: &str) -> Result<f64, String> {
    conn.query_row(
        "SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type=?1 AND txn_date>=?2 AND txn_date<?3",
        params![txn_type, start, end],
        |r| r.get(0),
    ).map_err(|e| e.to_string())
}

fn sum_invoices(conn: &rusqlite::Connection, direction: &str, start: &str, end: &str) -> Result<f64, String> {
    conn.query_row(
        "SELECT COALESCE(SUM(total_amount),0) FROM invoices WHERE direction=?1 AND invoice_date>=?2 AND invoice_date<?3 AND status NOT IN ('voided','red')",
        params![direction, start, end],
        |r| r.get(0),
    ).map_err(|e| e.to_string())
}

fn existing_i64(conn: &rusqlite::Connection, sql: &str, year: i32) -> Option<i64> {
    conn.query_row(sql, params![year], |r| r.get(0)).optional().ok().flatten()
}

fn existing_json_vec(conn: &rusqlite::Connection, sql: &str, year: i32) -> Option<Vec<String>> {
    let raw: Option<String> = conn.query_row(sql, params![year], |r| r.get(0)).optional().ok().flatten();
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
}

fn existing_profile_text(conn: &rusqlite::Connection) -> Option<String> {
    let name: Option<String> = conn.query_row("SELECT name FROM profiles WHERE id='main'", [], |r| r.get(0)).optional().ok().flatten();
    name.map(|n| format!("{n}：软件开发、技术服务、信息技术咨询服务等。"))
}
