use crate::{db, models::{ProfessionalChecklistItem, ProfessionalHealthSummary}};
use tauri::AppHandle;

#[tauri::command]
pub fn get_professional_health(app: AppHandle) -> Result<ProfessionalHealthSummary, String> {
    let conn = db::connect(&app)?;

    let profile_count: i64 = count(&conn, "SELECT COUNT(*) FROM profiles WHERE id='main' AND COALESCE(name,'')<>'' AND COALESCE(credit_code,'')<>''")?;
    let bank_account_count: i64 = count(&conn, "SELECT COUNT(*) FROM profiles WHERE id='main' AND COALESCE(bank_account_no,'')<>''")?;
    let contract_count: i64 = count(&conn, "SELECT COUNT(*) FROM contracts")?;
    let file_count: i64 = count(&conn, "SELECT COUNT(*) FROM files")?;
    let invoice_count: i64 = count(&conn, "SELECT COUNT(*) FROM invoices")?;
    let transaction_count: i64 = count(&conn, "SELECT COUNT(*) FROM transactions")?;
    let pending_ocr: i64 = count(&conn, "SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')")?;
    let unmatched_txn: i64 = count(&conn, "SELECT COUNT(*) FROM transactions WHERE COALESCE(match_status,'unmatched') <> 'matched'")?;
    let unverified_invoice: i64 = count(&conn, "SELECT COUNT(*) FROM invoices WHERE verify_status <> 'verified'")?;
    let unposted_voucher: i64 = count(&conn, "SELECT COUNT(*) FROM vouchers WHERE status <> 'posted'")?;
    let unlinked_invoice: i64 = count(&conn, "SELECT COUNT(*) FROM invoices WHERE contract_id IS NULL")?;
    let duplicate_invoice: i64 = count(&conn, "SELECT COUNT(*) FROM (SELECT direction,invoice_no,COALESCE(invoice_code,'') c,COUNT(*) n FROM invoices GROUP BY direction,invoice_no,c HAVING n>1)")?;
    let stale_backup_hint: i64 = count(&conn, "SELECT COUNT(*) FROM audit_log WHERE action LIKE 'backup.%' AND created_at >= datetime('now','-30 day')")?;
    let contract_missing_file: i64 = count(&conn, "SELECT COUNT(*) FROM contracts WHERE file_id IS NULL OR file_id=''")?;
    let invoice_missing_file: i64 = count(&conn, "SELECT COUNT(*) FROM invoices WHERE file_id IS NULL OR file_id=''")?;
    let transaction_missing_evidence: i64 = count(&conn, "SELECT COUNT(*) FROM transactions WHERE attachment_id IS NULL AND source_import_id IS NULL")?;
    let open_tax_risks: i64 = count(&conn, "SELECT COUNT(*) FROM tax_risk_checks WHERE status IN ('open','todo','failed')")?;
    let open_old_periods: i64 = count(&conn, "SELECT COUNT(*) FROM fiscal_periods WHERE status='open' AND period < strftime('%Y-%m','now')")?;
    let recent_report_snapshot: i64 = count(&conn, "SELECT COUNT(*) FROM report_snapshots WHERE created_at >= datetime('now','-45 day')")?;
    let overdue_tax_items: i64 = count(&conn, "SELECT COUNT(*) FROM tax_calendar_items WHERE status <> 'done' AND due_date < date('now')")?;

    let mut items = Vec::new();
    push(&mut items, "BASE-001", "主体档案完整", "初始化", if profile_count > 0 { "passed" } else { "open" }, if profile_count > 0 { "info" } else { "high" }, "名称、统一社会信用代码、经营者、税务周期是后续合同/发票/报表的基础。", "设置页补齐个体户主体档案。")?;
    push(&mut items, "BASE-002", "银行账户已登记", "银行", if bank_account_count > 0 { "passed" } else { "open" }, if bank_account_count > 0 { "info" } else { "medium" }, "走账必须让合同主体、开票主体、收款账户一致。", "开户后在设置页登记户名、开户行、账号，并在电子税务局报告账号。")?;
    push(&mut items, "DOC-001", "资料池已启用", "附件", if file_count > 0 { "passed" } else { "open" }, if file_count > 0 { "info" } else { "medium" }, "合同、发票、回单、验收记录统一归档，后续才能自动匹配和追溯。", "上传第一批合同 PDF、发票 PDF/OFD/XML、银行回单。")?;
    let missing_evidence = contract_missing_file + invoice_missing_file + transaction_missing_evidence;
    let evidence_total = contract_count + invoice_count + transaction_count;
    push(&mut items, "DOC-002", "原始凭证附件完整", "附件", if evidence_total == 0 || missing_evidence == 0 { "passed" } else { "open" }, if missing_evidence == 0 { "info" } else { "medium" }, &format!("缺附件合同 {contract_missing_file} 份，缺附件发票 {invoice_missing_file} 张，缺回单/导入来源流水 {transaction_missing_evidence} 条。"), "补齐合同 PDF、发票原件、银行回单或导入来源，确保每笔账能追溯。")?;
    push(&mut items, "CON-001", "合同台账已建立", "合同", if contract_count > 0 { "passed" } else { "open" }, if contract_count > 0 { "info" } else { "medium" }, "收入最好先有合同，再有验收、开票、收款。", "录入或上传第一份合同，并设置回款日。")?;
    push(&mut items, "INV-001", "发票草稿已确认", "发票", if pending_ocr == 0 { "passed" } else { "open" }, if pending_ocr == 0 { "info" } else { "high" }, &format!("当前还有 {pending_ocr} 张 OCR 草稿未确认。"), "进入附件/OCR页确认字段，确认后再入发票台账。")?;
    push(&mut items, "INV-002", "发票验真与查重", "发票", if unverified_invoice == 0 && duplicate_invoice == 0 { "passed" } else { "open" }, if unverified_invoice == 0 && duplicate_invoice == 0 { "info" } else { "high" }, &format!("未验真发票 {unverified_invoice} 张，疑似重复发票 {duplicate_invoice} 组。"), "通过官方查验平台或合规接口验真，并处理重复发票。")?;
    push(&mut items, "BANK-001", "银行流水已导入", "收支", if transaction_count > 0 { "passed" } else { "open" }, if transaction_count > 0 { "info" } else { "high" }, "流水是做账、对账、报税资料包的现金依据。", "导入 CSV/XLS/XLSX 银行流水。")?;
    push(&mut items, "MATCH-001", "票合同流水匹配", "对账", if unmatched_txn == 0 && unlinked_invoice == 0 { "passed" } else { "open" }, if unmatched_txn == 0 && unlinked_invoice == 0 { "info" } else { "medium" }, &format!("未匹配流水 {unmatched_txn} 条，未关联合同发票 {unlinked_invoice} 张。"), "运行自动匹配，低置信度建议人工确认。")?;
    push(&mut items, "ACC-001", "凭证已过账", "账簿", if invoice_count + transaction_count == 0 || unposted_voucher == 0 { "passed" } else { "open" }, if unposted_voucher == 0 { "info" } else { "high" }, &format!("当前还有 {unposted_voucher} 张凭证未过账。"), "生成凭证后核对分录并过账，再生成报表。")?;
    push(&mut items, "TAX-001", "税务日历无逾期", "税务", if overdue_tax_items == 0 { "passed" } else { "open" }, if overdue_tax_items == 0 { "info" } else { "high" }, &format!("当前逾期未处理税务事项 {overdue_tax_items} 项。"), "进入税务中心处理逾期申报/回执归档，处理后再继续结账。")?;
    push(&mut items, "TAX-002", "税务风险已清理", "税务", if open_tax_risks == 0 { "passed" } else { "open" }, if open_tax_risks == 0 { "info" } else { "high" }, &format!("当前开放税务风险检查项 {open_tax_risks} 项。"), "运行税务风险预检，处理票账差异、未验真发票和重复发票。")?;
    push(&mut items, "CLOSE-001", "历史期间已关账", "结账", if open_old_periods == 0 { "passed" } else { "open" }, if open_old_periods == 0 { "info" } else { "medium" }, &format!("仍有 {open_old_periods} 个历史会计期间处于打开状态。"), "按月运行月末检查，确认无高风险项后锁定历史期间。")?;
    push(&mut items, "RPT-001", "近期有报表快照", "报表", if transaction_count == 0 || recent_report_snapshot > 0 { "passed" } else { "open" }, if transaction_count == 0 || recent_report_snapshot > 0 { "info" } else { "medium" }, "专业软件会在申报、结账、年报前保留报表快照，便于日后追溯。", "在经营分析或季度申报后保存报表快照。")?;
    push(&mut items, "SAFE-001", "30 天内有备份记录", "备份", if stale_backup_hint > 0 { "passed" } else { "open" }, if stale_backup_hint > 0 { "info" } else { "medium" }, "本地软件最怕硬盘损坏、换电脑忘记迁移，必须定期备份。", "设置页导出加密备份并妥善保存密码。")?;

    let mut score = 100_i64;
    for item in &items {
        if item.status == "open" {
            score -= match item.severity.as_str() { "high" => 14, "medium" => 8, _ => 3 };
        }
    }
    score = score.clamp(0, 100);
    let urgent_count = items.iter().filter(|x| x.status == "open" && x.severity == "high").count() as i64;
    let warning_count = items.iter().filter(|x| x.status == "open" && x.severity != "high").count() as i64;
    let grade = if score >= 90 { "A" } else if score >= 75 { "B" } else if score >= 60 { "C" } else { "D" }.to_string();
    let stage = if transaction_count == 0 { "开办/建档" } else if unposted_voucher > 0 || unmatched_txn > 0 { "日常做账" } else if urgent_count > 0 { "申报前整改" } else { "可申报/可结账" }.to_string();
    let recommendations = items.iter()
        .filter(|x| x.status == "open")
        .take(5)
        .map(|x| format!("{}：{}", x.title, x.action_hint.as_deref().unwrap_or("请核对")))
        .collect::<Vec<_>>();

    Ok(ProfessionalHealthSummary { score, grade, stage, urgent_count, warning_count, checklist: items, recommendations })
}

fn count(conn: &rusqlite::Connection, sql: &str) -> Result<i64, String> {
    conn.query_row(sql, [], |r| r.get(0)).map_err(|e| e.to_string())
}

fn push(out: &mut Vec<ProfessionalChecklistItem>, code: &str, title: &str, module: &str, status: &str, severity: &str, detail: &str, action_hint: &str) -> Result<(), String> {
    out.push(ProfessionalChecklistItem {
        code: code.to_string(),
        title: title.to_string(),
        module: module.to_string(),
        status: status.to_string(),
        severity: severity.to_string(),
        detail: Some(detail.to_string()),
        action_hint: Some(action_hint.to_string()),
    });
    Ok(())
}
