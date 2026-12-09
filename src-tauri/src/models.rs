use serde::{Deserialize, Serialize};


#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BusinessProfile {
    pub id:String,
    pub name:Option<String>,
    pub credit_code:Option<String>,
    pub operator_name:Option<String>,
    pub phone:Option<String>,
    pub address:Option<String>,
    pub register_date:Option<String>,
    pub taxpayer_type:Option<String>,
    pub tax_period:Option<String>,
    pub tax_office:Option<String>,
    pub bank_name:Option<String>,
    pub bank_account_no:Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BusinessProfileDraft {
    pub name:Option<String>,
    pub credit_code:Option<String>,
    pub operator_name:Option<String>,
    pub phone:Option<String>,
    pub address:Option<String>,
    pub register_date:Option<String>,
    pub taxpayer_type:Option<String>,
    pub tax_period:Option<String>,
    pub tax_office:Option<String>,
    pub bank_name:Option<String>,
    pub bank_account_no:Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task { pub id:String, pub title:String, pub module:String, pub due_date:Option<String>, pub status:String, pub priority:String, pub notes:Option<String>, pub legal_basis:Option<String>, pub source_url:Option<String> }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardSummary { pub due_tasks:Vec<Task>, pub todo_count:i64, pub monthly_income:f64, pub monthly_expense:f64, pub open_contracts:i64, pub pending_invoices:i64, pub unmatched_transactions:i64, pub pending_ocr_drafts:i64 }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionDraft { pub txn_date:String, pub r#type:String, pub category:String, pub amount:f64, pub account_id:Option<String>, pub counterparty:Option<String>, pub contract_id:Option<String>, pub invoice_id:Option<String>, pub description:Option<String>, pub attachment_id:Option<String>, pub match_status:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TransactionRow { pub id:String, pub txn_date:String, pub r#type:String, pub category:String, pub amount:f64, pub account_id:Option<String>, pub counterparty:Option<String>, pub contract_id:Option<String>, pub invoice_id:Option<String>, pub description:Option<String>, pub attachment_id:Option<String>, pub match_status:Option<String> }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractDraft { pub customer_name:String, pub title:String, pub contract_no:Option<String>, pub amount:f64, pub status:String, pub sign_date:Option<String>, pub receivable_due_date:Option<String>, pub notes:Option<String>, pub file_id:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ContractRow { pub id:String, pub customer_name:String, pub title:String, pub contract_no:Option<String>, pub amount:f64, pub status:String, pub sign_date:Option<String>, pub receivable_due_date:Option<String>, pub notes:Option<String>, pub file_id:Option<String> }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvoiceDraft { pub direction:String, pub invoice_type:String, pub invoice_no:String, pub invoice_code:Option<String>, pub invoice_date:String, pub buyer_name:Option<String>, pub buyer_tax_no:Option<String>, pub seller_name:Option<String>, pub seller_tax_no:Option<String>, pub amount_excl_tax:Option<f64>, pub total_amount:f64, pub tax_amount:Option<f64>, pub status:String, pub verify_status:String, pub contract_id:Option<String>, pub file_id:Option<String>, pub ocr_text:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct InvoiceRow { pub id:String, pub direction:String, pub invoice_type:String, pub invoice_no:String, pub invoice_code:Option<String>, pub invoice_date:String, pub buyer_name:Option<String>, pub buyer_tax_no:Option<String>, pub seller_name:Option<String>, pub seller_tax_no:Option<String>, pub amount_excl_tax:Option<f64>, pub total_amount:f64, pub tax_amount:Option<f64>, pub status:String, pub verify_status:String, pub contract_id:Option<String>, pub file_id:Option<String>, pub ocr_text:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileAttachment { pub id:String, pub original_name:String, pub mime_type:Option<String>, pub size_bytes:Option<i64>, pub storage_path:String, pub document_type:String, pub extension:Option<String>, pub linked_entity_type:Option<String>, pub linked_entity_id:Option<String>, pub status:Option<String>, pub created_at:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct InvoiceOcrDraft { pub id:String, pub file_id:String, pub original_name:Option<String>, pub status:String, pub invoice_type:Option<String>, pub invoice_no:Option<String>, pub invoice_code:Option<String>, pub invoice_date:Option<String>, pub buyer_name:Option<String>, pub buyer_tax_no:Option<String>, pub seller_name:Option<String>, pub seller_tax_no:Option<String>, pub amount_excl_tax:Option<f64>, pub tax_amount:Option<f64>, pub total_amount:Option<f64>, pub confidence:f64, pub raw_text:Option<String>, pub created_at:Option<String> }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadAttachmentResult { pub file:FileAttachment, pub ocr_draft:Option<InvoiceOcrDraft> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BankImportRow { pub id:String, pub row_no:i64, pub txn_date:Option<String>, pub r#type:Option<String>, pub amount:Option<f64>, pub counterparty:Option<String>, pub description:Option<String>, pub balance:Option<f64>, pub selected:bool, pub status:Option<String> }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankImportPreview { pub import_id:String, pub source_name:Option<String>, pub total_rows:i64, pub rows:Vec<BankImportRow> }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankImportCommitRequest { pub import_id:String, pub selected_row_ids:Vec<String> }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankImportCommitResult { pub imported_count:i64, pub match_count:i64 }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchSuggestionRow { pub id:String, pub match_type:String, pub transaction_id:Option<String>, pub invoice_id:Option<String>, pub contract_id:Option<String>, pub score:f64, pub reason:Option<String>, pub applied:bool }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuarterlyTaxPackage { pub year:i32, pub quarter:i32, pub period:String, pub income_total:f64, pub expense_total:f64, pub sales_invoice_total:f64, pub purchase_invoice_total:f64, pub estimated_vat:f64, pub estimated_surcharge:f64, pub estimated_operating_income:f64, pub warnings:Vec<String>, pub payload_json:String, pub generated_at:String }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnualReportDraft { pub year:i32, pub revenue:f64, pub expense:f64, pub net_income:f64, pub tax_paid:f64, pub production_info:String, pub websites:Vec<String>, pub licenses:Vec<String>, pub employees:i64, pub pending_items:Vec<String>, pub generated_at:String }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderItem { pub id:String, pub title:String, pub module:String, pub due_date:Option<String>, pub priority:String, pub notes:Option<String>, pub days_left:Option<i64> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AccountRow { pub id:String, pub code:String, pub name:String, pub category:String, pub normal_balance:String, pub is_cash:bool, pub is_tax:bool, pub is_active:bool }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VoucherLineRow { pub id:String, pub voucher_id:String, pub line_no:i64, pub account_code:String, pub account_name:String, pub description:Option<String>, pub debit:f64, pub credit:f64, pub aux_type:Option<String>, pub aux_id:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VoucherRow { pub id:String, pub voucher_no:String, pub voucher_date:String, pub period:String, pub source_type:Option<String>, pub source_id:Option<String>, pub summary:String, pub status:String, pub total_debit:f64, pub total_credit:f64, pub lines:Vec<VoucherLineRow> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MonthEndCheckRow { pub id:String, pub period:String, pub module:String, pub severity:String, pub title:String, pub status:String, pub detail:Option<String>, pub action_hint:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaxCalendarItem { pub id:String, pub title:String, pub period:String, pub due_date:String, pub status:String, pub source:String, pub notes:Option<String>, pub days_left:Option<i64> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FinancialReport { pub period:String, pub revenue:f64, pub expense:f64, pub profit:f64, pub cash_in:f64, pub cash_out:f64, pub cash_balance:f64, pub receivable:f64, pub payable:f64, pub tax_reserve:f64, pub voucher_count:i64, pub unposted_voucher_count:i64, pub warnings:Vec<String>, pub payload_json:String, pub generated_at:String }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaxRiskCheckRow { pub id:String, pub period:String, pub risk_code:String, pub severity:String, pub title:String, pub status:String, pub detail:Option<String>, pub action_hint:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationSummary { pub period:String, pub bank_statement_total:f64, pub ledger_cash_total:f64, pub difference:f64, pub unmatched_transactions:i64, pub unlinked_invoices:i64, pub unposted_vouchers:i64, pub status:String, pub recommendations:Vec<String> }


#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProfessionalChecklistItem { pub code:String, pub title:String, pub module:String, pub status:String, pub severity:String, pub detail:Option<String>, pub action_hint:Option<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProfessionalHealthSummary { pub score:i64, pub grade:String, pub stage:String, pub urgent_count:i64, pub warning_count:i64, pub checklist:Vec<ProfessionalChecklistItem>, pub recommendations:Vec<String> }

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaxIntegrationOptionRow {
    pub id:String,
    pub name:String,
    pub status:String,
    pub fit_score:i64,
    pub one_click_level:String,
    pub coverage:Vec<String>,
    pub requirements:Vec<String>,
    pub risks:Vec<String>,
    pub recommended_action:String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaxIntegrationReadinessItemRow {
    pub code:String,
    pub title:String,
    pub status:String,
    pub severity:String,
    pub detail:String,
    pub action_hint:String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaxIntegrationReadinessRow {
    pub recommended_mode:String,
    pub recommended_mode_name:String,
    pub score:i64,
    pub summary:String,
    pub checklist:Vec<TaxIntegrationReadinessItemRow>,
    pub options:Vec<TaxIntegrationOptionRow>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaxSubmissionFormLineRow {
    pub code:String,
    pub label:String,
    pub value:serde_json::Value,
    pub source:String,
    pub verify_status:String,
    pub note:Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaxSubmissionBundleRow {
    pub id:String,
    pub period:String,
    pub tax_types:Vec<String>,
    pub mode:String,
    pub ready_to_submit:bool,
    pub blocking_issues:Vec<String>,
    pub warnings:Vec<String>,
    pub form_lines:Vec<TaxSubmissionFormLineRow>,
    pub payload_json:String,
    pub generated_at:String,
}
