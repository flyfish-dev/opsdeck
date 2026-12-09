use crate::{db, models::{TaxIntegrationOptionRow, TaxIntegrationReadinessItemRow, TaxIntegrationReadinessRow, TaxSubmissionBundleRow, TaxSubmissionFormLineRow}};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use tauri::AppHandle;
use uuid::Uuid;

#[tauri::command]
pub fn list_tax_integration_options() -> Result<Vec<TaxIntegrationOptionRow>, String> {
    Ok(default_options())
}

#[tauri::command]
pub fn evaluate_tax_integration_readiness(app: AppHandle) -> Result<TaxIntegrationReadinessRow, String> {
    let conn = db::connect(&app)?;
    let name: Option<String> = conn.query_row("SELECT name FROM profiles WHERE id='main'", [], |r| r.get(0)).optional().ok().flatten();
    let credit_code: Option<String> = conn.query_row("SELECT credit_code FROM profiles WHERE id='main'", [], |r| r.get(0)).optional().ok().flatten();
    let bank_name: Option<String> = conn.query_row("SELECT bank_name FROM profiles WHERE id='main'", [], |r| r.get(0)).optional().ok().flatten();
    let bank_no: Option<String> = conn.query_row("SELECT bank_account_no FROM profiles WHERE id='main'", [], |r| r.get(0)).optional().ok().flatten();
    let attachments: i64 = conn.query_row("SELECT COUNT(*) FROM attachments", [], |r| r.get(0)).unwrap_or(0);
    let invoices: i64 = conn.query_row("SELECT COUNT(*) FROM invoices", [], |r| r.get(0)).unwrap_or(0);
    let pending_ocr: i64 = conn.query_row("SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')", [], |r| r.get(0)).unwrap_or(0);
    let txns: i64 = conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0)).unwrap_or(0);
    let unmatched: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE COALESCE(match_status,'unmatched') <> 'matched'", [], |r| r.get(0)).unwrap_or(0);
    let unposted: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE status <> 'posted'", [], |r| r.get(0)).unwrap_or(0);
    let open_tax_risks: i64 = conn.query_row("SELECT COUNT(*) FROM tax_risk_checks WHERE status <> 'passed'", [], |r| r.get(0)).unwrap_or(0);

    let mut checklist = Vec::new();
    checklist.push(item("BASE-001", "主体档案完整", present(&name) && present(&credit_code), "high", if present(&name) && present(&credit_code) { "个体工商户名称和统一社会信用代码已保存。" } else { "申报与授权前必须补齐主体名称和统一社会信用代码。" }, "在设置页补齐主体档案。"));
    checklist.push(item("BANK-001", "银行账户已登记", present(&bank_name) && present(&bank_no), "medium", if present(&bank_name) && present(&bank_no) { "银行账户信息已保存。" } else { "缴税、扣款或对公走账前建议保存开户行和账号。" }, "开户后在设置页登记账户，并在电子税务局报送存款账户账号。"));
    checklist.push(item("DOC-001", "申报底稿资料齐全", attachments > 0, "medium", &format!("当前附件数量：{attachments}。"), "上传合同、发票、银行回单、验收单和税务回执。"));
    checklist.push(item("INV-001", "发票已确认", invoices > 0 && pending_ocr == 0, "high", &format!("已入账发票 {invoices} 张，待确认 OCR 草稿 {pending_ocr} 张。"), "先确认 OCR 草稿，再生成申报包。"));
    checklist.push(item("BANK-002", "银行流水已导入", txns > 0, "high", &format!("当前流水数量：{txns}。"), "从银行导出 CSV/XLSX 后导入收支/流水。"));
    checklist.push(item("MATCH-001", "合同发票流水已匹配", txns > 0 && unmatched == 0, "high", &format!("未匹配流水：{unmatched} 条。"), "运行自动匹配并人工确认低置信度建议。"));
    checklist.push(item("ACC-001", "凭证已过账", unposted == 0, "medium", &format!("未过账凭证：{unposted} 张。"), "申报前过账并运行月末检查。"));
    checklist.push(item("RISK-001", "税务风险已清理", open_tax_risks == 0, "high", &format!("未关闭税务风险：{open_tax_risks} 项。"), "在对账/风控和税务中心处理风险项。"));

    let open_count = checklist.iter().filter(|x| x.status != "passed").count() as i64;
    let high_count = checklist.iter().filter(|x| x.status != "passed" && x.severity == "high").count() as i64;
    let score = (100 - high_count * 14 - (open_count - high_count) * 8).max(0);
    let recommended_mode = "official_assisted".to_string();
    let recommended_mode_name = "官方入口辅助申报".to_string();
    let summary = if high_count > 0 {
        format!("当前不建议直接提交申报：还有 {high_count} 个高优先级阻断项。先用本地核对包整理数据，再到官方系统确认。")
    } else {
        "申报底稿基础数据较完整，可生成申报包并通过官方入口或授权服务商提交。".to_string()
    };

    Ok(TaxIntegrationReadinessRow { recommended_mode, recommended_mode_name, score, summary, checklist, options: default_options() })
}

#[tauri::command]
pub fn build_tax_submission_bundle(app: AppHandle, year: i32, quarter: i32, mode: String) -> Result<TaxSubmissionBundleRow, String> {
    if !(1..=4).contains(&quarter) {
        return Err("季度必须是 1 到 4。".to_string());
    }
    let conn = db::connect(&app)?;
    let (start, end) = quarter_range(year, quarter);
    let income_total = sum_transactions(&conn, "income", &start, &end)?;
    let expense_total = sum_transactions(&conn, "expense", &start, &end)?;
    let sales_invoice_total = sum_invoices(&conn, "sales", &start, &end)?;
    let purchase_invoice_total = sum_invoices(&conn, "purchase", &start, &end)?;
    let pending_ocr: i64 = conn.query_row("SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')", [], |r| r.get(0)).unwrap_or(0);
    let unmatched: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE txn_date>=?1 AND txn_date<?2 AND COALESCE(match_status,'unmatched') <> 'matched'", params![start, end], |r| r.get(0)).unwrap_or(0);
    let unverified: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE invoice_date>=?1 AND invoice_date<?2 AND verify_status <> 'verified'", params![start, end], |r| r.get(0)).unwrap_or(0);
    let unposted: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period>=?1 AND period<?2 AND status <> 'posted'", params![start.get(0..7).unwrap_or(""), end.get(0..7).unwrap_or("")], |r| r.get(0)).unwrap_or(0);

    let vat_exemption_threshold = 300_000.0;
    let estimated_vat = if income_total <= vat_exemption_threshold { 0.0 } else { round2(income_total * 0.01) };
    let estimated_surcharge = round2(estimated_vat * 0.12);
    let operating_income = round2(income_total - expense_total);

    let mut blocking = Vec::new();
    let mut warnings = Vec::new();
    if pending_ocr > 0 { blocking.push(format!("还有 {pending_ocr} 张发票 OCR 草稿未确认。")); }
    if unmatched > 0 { blocking.push(format!("本季度还有 {unmatched} 条流水未匹配。")); }
    if unverified > 0 { warnings.push(format!("本季度还有 {unverified} 张发票未验真或未标记验真。")); }
    if unposted > 0 { warnings.push(format!("本季度还有 {unposted} 张凭证未过账。")); }
    if (income_total - sales_invoice_total).abs() > 1000.0 { warnings.push("收入流水与销项发票金额差异超过 1000 元，请核对未开票收入、预收款或漏导发票。".to_string()); }
    if mode == "leqi_direct" { blocking.push("乐企直连需要通过主管税务机关接入确认和能力开通；本地软件不能跳过接入准入。".to_string()); }
    if mode == "third_party_api" { warnings.push("第三方 API 提交必须在服务商后台完成授权、签约、API 密钥和回执校验。".to_string()); }

    let lines = vec![
        line("VAT-SALES", "小规模销售额/收入流水", income_total, "银行流水 + 合同/发票匹配", if income_total > 0.0 { "ok" } else { "warn" }, Some("最终填报口径以电子税务局申报表为准。")),
        line("VAT-INVOICE-SALES", "销项发票合计", sales_invoice_total, "发票台账", if (income_total - sales_invoice_total).abs() <= 1000.0 { "ok" } else { "warn" }, None),
        line("COST-EXPENSE", "成本费用支出", expense_total, "银行流水 + 成本发票", if expense_total >= 0.0 { "ok" } else { "warn" }, None),
        line("PURCHASE-INVOICE", "进项/成本发票合计", purchase_invoice_total, "发票台账", "ok", None),
        line("VAT-EST", "增值税本地估算", estimated_vat, "本地规则：季度 30 万内免征，否则按 1% 参考", "warn", Some("专票、免税、差额征税等场景需要人工复核。")),
        line("SURCHARGE-EST", "附加税费本地估算", estimated_surcharge, "按增值税估算额参考计算", "warn", None),
        line("OPERATING-INCOME", "经营所得参考", operating_income, "收入 - 成本费用", "warn", Some("经营所得个税预缴/汇算口径以自然人电子税务局为准。")),
    ];
    let ready = blocking.is_empty();
    let period = format!("{year}-Q{quarter}");
    let payload = json!({
        "schema": "indiebiz.tax.submission_bundle.v1",
        "period": period,
        "mode": mode,
        "taxTypes": ["增值税及附加", "经营所得个人所得税"],
        "range": { "startDate": start, "endDateExclusive": end },
        "readyToSubmit": ready,
        "blockingIssues": blocking,
        "warnings": warnings,
        "formLines": lines,
        "submitPolicy": {
            "officialAssisted": "生成底稿后由经营者登录电子税务局/自然人电子税务局确认提交。",
            "thirdPartyApi": "仅在签约授权服务商并配置 API 后才可提交；回执必须回写本地。",
            "leqiDirect": "仅在税务机关确认接入和能力开通后启用。"
        }
    });
    let generated_at = Utc::now().to_rfc3339();
    let result = TaxSubmissionBundleRow {
        id: Uuid::new_v4().to_string(),
        period,
        tax_types: vec!["增值税及附加".to_string(), "经营所得个人所得税".to_string()],
        mode,
        ready_to_submit: ready,
        blocking_issues: payload.get("blockingIssues").and_then(|v| v.as_array()).map(strings_from_values).unwrap_or_default(),
        warnings: payload.get("warnings").and_then(|v| v.as_array()).map(strings_from_values).unwrap_or_default(),
        form_lines: serde_json::from_value(payload.get("formLines").cloned().unwrap_or(Value::Array(vec![]))).unwrap_or_default(),
        payload_json: serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string()),
        generated_at,
    };
    Ok(result)
}

fn default_options() -> Vec<TaxIntegrationOptionRow> {
    vec![
        TaxIntegrationOptionRow {
            id: "official_assisted".to_string(),
            name: "官方入口辅助申报".to_string(),
            status: "available".to_string(),
            fit_score: 92,
            one_click_level: "本地一键生成底稿 + 打开官方入口 + 回执归档".to_string(),
            coverage: vec!["增值税及附加核对包".to_string(), "经营所得个税底稿".to_string(), "发票/流水/合同风险预检".to_string(), "申报回执归档".to_string()],
            requirements: vec!["经营者本人登录官方系统".to_string(), "申报前人工确认".to_string(), "保存缴款和申报回执".to_string()],
            risks: vec!["不能跳过验证码、签名、实名确认".to_string(), "官方表单口径变动需人工核对".to_string()],
            recommended_action: "作为个体工商户默认启用。".to_string(),
        },
        TaxIntegrationOptionRow {
            id: "leqi_direct".to_string(),
            name: "乐企直连".to_string(),
            status: "not_suitable".to_string(),
            fit_score: 35,
            one_click_level: "税企直连后可做发票/申报能力订阅与系统级直连".to_string(),
            coverage: vec!["数电票开具".to_string(), "发票归集/查验/入账".to_string(), "部分地区/能力规划中的税费申报".to_string()],
            requirements: vec!["主管税务机关确认接入".to_string(), "固定 IP、等保、安全方案、软著/使用权".to_string(), "通常要求较高营收、票量、纳税信用条件".to_string()],
            risks: vec!["个体户小规模通常不满足准入".to_string(), "建设和运维成本高".to_string()],
            recommended_action: "作为未来企业规模化选项保留，不作为当前默认方案。".to_string(),
        },
        TaxIntegrationOptionRow {
            id: "third_party_api".to_string(),
            name: "授权第三方申报 API".to_string(),
            status: "needs_setup".to_string(),
            fit_score: 74,
            one_click_level: "服务商授权后可由 API 提交并回写回执".to_string(),
            coverage: vec!["增值税/附加税".to_string(), "印花税等小税种".to_string(), "部分个税/经营所得接口".to_string(), "发票查验/归集".to_string()],
            requirements: vec!["选择合规服务商".to_string(), "签署服务协议和数据授权".to_string(), "配置 API Key、证书或回调地址".to_string(), "回执和扣款状态双向校验".to_string()],
            risks: vec!["各地覆盖能力不一".to_string(), "价格、稳定性和数据安全需尽调".to_string()],
            recommended_action: "本软件做标准适配器；等选定服务商后接入。".to_string(),
        },
        TaxIntegrationOptionRow {
            id: "tax_agent".to_string(),
            name: "代理记账/涉税服务协同".to_string(),
            status: "needs_setup".to_string(),
            fit_score: 82,
            one_click_level: "一键导出申报包给代理 + 回执回传".to_string(),
            coverage: vec!["账务资料包".to_string(), "申报底稿".to_string(), "发票/流水/合同附件".to_string(), "回执归档".to_string()],
            requirements: vec!["选择有资质或合规备案的服务机构".to_string(), "签署委托协议".to_string(), "明确资料交付、复核和责任边界".to_string()],
            risks: vec!["不是完全自动".to_string(), "需要人工复核和沟通".to_string()],
            recommended_action: "业务量上来后优先考虑，适合低风险省心。".to_string(),
        },
    ]
}

fn item(code: &str, title: &str, passed: bool, severity: &str, detail: &str, action_hint: &str) -> TaxIntegrationReadinessItemRow {
    TaxIntegrationReadinessItemRow { code: code.to_string(), title: title.to_string(), status: if passed { "passed" } else { "open" }.to_string(), severity: if passed { "info" } else { severity }.to_string(), detail: detail.to_string(), action_hint: action_hint.to_string() }
}

fn line(code: &str, label: &str, value: f64, source: &str, status: &str, note: Option<&str>) -> TaxSubmissionFormLineRow {
    TaxSubmissionFormLineRow { code: code.to_string(), label: label.to_string(), value: json!(round2(value)), source: source.to_string(), verify_status: status.to_string(), note: note.map(|s| s.to_string()) }
}

fn present(value: &Option<String>) -> bool { value.as_ref().map(|s| !s.trim().is_empty()).unwrap_or(false) }

fn quarter_range(year: i32, quarter: i32) -> (String, String) {
    let start_month = (quarter - 1) * 3 + 1;
    let end_month = start_month + 3;
    let start = format!("{year:04}-{start_month:02}-01");
    let end = if end_month > 12 { format!("{:04}-01-01", year + 1) } else { format!("{year:04}-{end_month:02}-01") };
    (start, end)
}

fn sum_transactions(conn: &rusqlite::Connection, txn_type: &str, start: &str, end: &str) -> Result<f64, String> {
    conn.query_row("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type=?1 AND txn_date>=?2 AND txn_date<?3", params![txn_type, start, end], |r| r.get(0)).map_err(|e| e.to_string())
}

fn sum_invoices(conn: &rusqlite::Connection, direction: &str, start: &str, end: &str) -> Result<f64, String> {
    conn.query_row("SELECT COALESCE(SUM(total_amount),0) FROM invoices WHERE direction=?1 AND invoice_date>=?2 AND invoice_date<?3 AND status NOT IN ('voided','red')", params![direction, start, end], |r| r.get(0)).map_err(|e| e.to_string())
}

fn round2(v: f64) -> f64 { (v * 100.0).round() / 100.0 }
fn strings_from_values(values: &Vec<Value>) -> Vec<String> { values.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect() }
