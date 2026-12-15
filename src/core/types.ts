/** All monetary values are signed integer CNY fen (minor units), never floating-point yuan. */
export type Minor = number;
export type TaxTreatment = 'standard_1' | 'standard_3' | 'exempt' | 'special_case';
export interface BusinessProfile {
  name: string; creditCode: string; operatorName: string; phone: string; address: string;
  registrationDate: string; taxOffice: string; bankName: string; bankAccount: string;
  entityType: 'individual_business' | 'company' | 'natural_person';
  taxpayerType: 'small_scale' | 'general'; collectionMethod: 'accounting'|'assessment'|'fixed_quota'|'unconfirmed'; taxPeriod: 'monthly' | 'quarterly';
  taxIdentityConfirmed: boolean; cityTaxRate: 0.07 | 0.05 | 0.01;
  ownerDeductionElection: 'unconfirmed' | 'comprehensive' | 'business';
  deductionsConfirmed: boolean; taxAdjustmentYear: number; annualOwnerDeductionMinor: Minor|null; annualOwnerDeductionNote: string; pitAdjustmentMinor: Minor; pitOtherDeductionMinor: Minor;
  pitOtherReliefMinor: Minor; pitPrepaidMinor: Minor;
  accountingStart: string;
}
export interface Contract {
  id: string; number: string; title: string; customer: string; amountMinor: Minor;
  status: 'draft' | 'signed' | 'active' | 'accepted' | 'closed' | 'cancelled';
  signedDate: string; startDate: string; endDate: string; dueDate: string;
  description: string; acceptanceCriteria: string; attachmentIds: string[];
  stampCategory: 'unconfirmed'|'technical'|'sale'|'not_listed'|'other'; stampBaseMinor: Minor; stampBasisNote: string;
  createdAt: string; updatedAt: string;
}
export interface Invoice {
  id: string; number: string; code: string; date: string; recognitionDate: string;
  direction: 'sales' | 'purchase'; kind: 'normal' | 'special'; counterparty: string; taxNo: string;
  netMinor: Minor; taxMinor: Minor; grossMinor: Minor; taxTreatment: TaxTreatment;
  exemptionReason: string; status: 'draft' | 'confirmed' | 'void';
  verification: 'pending' | 'verified' | 'rejected'; verificationNote: string;
  contractId: string; redOf: string; replacesUnbilledTransactionId: string; attachmentIds: string[]; notes: string;
  recognizeRevenue: boolean; purchaseAccountCode: string; createdAt: string; updatedAt: string;
  /** Local recycle-bin marker. A deleted record retains its original fields and attachments. */
  deletedAt?: string; deletionReason?: string;
}
export type TransactionKind = 'unclassified' | 'business_income' | 'business_expense' | 'bank_interest' | 'customer_advance' | 'owner_contribution' | 'owner_draw' | 'loan_received' | 'loan_repaid' | 'tax_payment' | 'customer_refund' | 'supplier_refund';
export interface Transaction {
  id: string; date: string; kind: TransactionKind; amountMinor: Minor; counterparty: string;
  description: string; category: string; bankReference: string; invoiceId: string;
  contractId: string; filingId: string; apiJobId?: string; filingEvidenceId?: string; taxTreatment: TaxTreatment; exemptionReason: string;
  attachmentIds: string[]; reconciled: boolean; createdAt: string; updatedAt: string;
}
export interface Account { code: string; name: string; category: 'asset'|'liability'|'equity'|'income'|'expense'; normalBalance: 'debit'|'credit'; }
export interface VoucherLine { accountCode: string; debitMinor: Minor; creditMinor: Minor; description: string; }
export interface Voucher {
  id: string; number: string; date: string; period: string; summary: string;
  status: 'draft'|'reviewed'|'posted'; sourceType: 'invoice'|'transaction'|'manual'|'reversal'|'closing'|'tax_adjustment'|'settlement_adjustment';
  sourceId: string; lines: VoucherLine[]; attachmentIds: string[]; reversalOf: string;
  reviewedAt: string; postedAt: string; createdAt: string; updatedAt: string;
  /** A non-cash correction that takes effect together with posting this voucher. */
  settlementInvoiceId?: string; settlementOriginalVoucherId?: string; settlementPreviousInvoiceId?: string;
}
export interface Attachment { id: string; name: string; size: number; mime: string; sha256: string; storageKey?: string; createdAt: string; }
export interface AuditEntry { id: string; at: string; actor: string; action: string; entityId: string; detail: string; }
export interface Period { period: string; status: 'open'|'closed'; closedAt: string; closedBy: string; note: string; }
export interface CheckItem { code: string; severity: 'error'|'warning'|'info'; title: string; detail: string; entityId?: string; module?: string; }
export interface TaxLine { code: string; label: string; valueMinor: Minor; source: string; }
export interface PolicySource { id: string; title: string; url: string; effectiveFrom: string; effectiveTo?: string; }
export interface TaxCalculation {
  period: string; startDate: string; endDate: string; dueDate: string|null; dueDateNote: string;
  eligible: boolean; blockers: CheckItem[]; warnings: CheckItem[]; sourceRevision: number;
  salesMinor: Minor; ordinarySalesMinor: Minor; specialSalesMinor: Minor; exemptSalesMinor: Minor;
  vatThresholdMinor: Minor; belowThreshold: boolean; vatMinor: Minor;
  vatReliefAdjustmentMinor: Minor; adjustmentRequired: boolean; adjustmentLines: VoucherLine[];
  cityTaxMinor: Minor; educationMinor: Minor; localEducationMinor: Minor; surchargeMinor: Minor;
  ytdRevenueMinor: Minor; ytdExpenseMinor: Minor; ownerDeductionMinor: Minor;
  /** Optional only for older v9 filing snapshots. Fresh calculations keep book and PIT presentation separate. */
  ytdBankInterestMinor?: Minor; pitRevenueMinor?: Minor; pitExpenseMinor?: Minor;
  taxableIncomeMinor: Minor; pitBeforeReliefMinor: Minor; pitReliefMinor: Minor; pitMinor: Minor;
  pitPrepaidMinor: Minor; knownPitPaidMinor: Minor; pitDueMinor: Minor; pitOverpaidMinor: Minor; stampMinor: Minor; totalDueMinor: Minor; lines: TaxLine[]; sources: PolicySource[];
}
export type FilingStatus = 'draft'|'reviewed'|'exported'|'submitted'|'paid'|'archived';
export type FilingOfficialEvidenceTaxKind = 'vat_small'|'pit_business_a'|'pit_business_b'|'pit_business_c'|'stamp'|'financial_statements';
export type FilingOfficialEvidenceDocumentType = 'declaration_receipt'|'declaration_form'|'declaration_query'|'tax_payment'|'tax_certificate_table'|'tax_certificate_document'|'tax_record'|'other_official';
export type FilingOfficialEvidenceReferenceType = 'declaration_number'|'query_reference'|'payment_number'|'certificate_number'|'tax_record_number'|'other_official_number'|'none';
export type FilingEvidenceDocumentType = FilingOfficialEvidenceDocumentType;
export type FilingEvidenceReferenceType = FilingOfficialEvidenceReferenceType;
export interface FilingOfficialEvidenceBase {
  id: string; recordedAt: string; taxpayerId: string; period: string; taxKind: FilingOfficialEvidenceTaxKind;
  documentType: FilingOfficialEvidenceDocumentType; referenceType: FilingOfficialEvidenceReferenceType;
  reference: string; noReferenceReason: string; attachmentIds: string[]; occurredOn: string;
  /** True only after checking the original for this one taxpayer, tax kind and filing period. */
  scopeConfirmed: boolean; officialDueMinor: Minor|null; note: string;
  replacesEvidenceId?: string; correctionReason?: string;
}
export interface FilingDeclarationEvidence extends FilingOfficialEvidenceBase { kind: 'declaration'; noPaymentRequired: boolean; }
export interface FilingPaymentEvidence extends FilingOfficialEvidenceBase { kind: 'payment'; paidMinor: Minor; principalMinor: Minor|null; }
export type FilingOfficialEvidence = FilingDeclarationEvidence|FilingPaymentEvidence;
export type FilingOfficialEvidenceInput = Omit<FilingDeclarationEvidence,'id'|'recordedAt'|'taxpayerId'|'period'>|Omit<FilingPaymentEvidence,'id'|'recordedAt'|'taxpayerId'|'period'>;
export interface Filing {
  id: string; period: string; kind: 'periodic'|'annual_pit'; status: FilingStatus; calculation: TaxCalculation; sourceRevision: number;
  externalReference: string; receiptAttachmentIds: string[]; paymentReference: string;
  paymentAttachmentIds: string[]; paidMinor: Minor; notes: string;
  createdAt: string; reviewedAt: string; exportedAt: string; submittedAt: string; paidAt: string; archivedAt: string;
  /** Independent official facts; their presence never implies that this aggregate filing was submitted or paid. */
  officialEvidence?: FilingOfficialEvidence[];
}
/** A production provider result, recorded per tax kind without changing an aggregate manual filing. */
export interface ApiTaxRecord {
  jobId: string; environment: 'production'; taxpayerId: string; resultSource?: 'provider'|'official_manual';
  taxKind: 'vat_small'|'pit_business_a'|'pit_business_b'|'pit_business_c'|'stamp'|'financial_statements';
  period: string; sourceBookId: string; sourceFilingId: string; sourceFinancialRevision: number;
  status: 'succeeded'|'payment_due'|'paid'|'archived'; paymentStatus: 'unknown'|'not_required'|'due'|'paid';
  externalReference: string; paidMinor: Minor|null; paymentReference: string;
  receiptAttachmentIds: string[]; paymentAttachmentIds: string[]; syncedAt: string;
  refundedMinor?: Minor; refundReference?: string; refundAttachmentIds?: string[];
  cancelledAt?: string; cancellationReference?: string; cancellationAttachmentIds?: string[];
  refunds?: { reference: string; cumulativeMinor: Minor; incrementMinor: Minor; attachmentIds: string[]; reason: string; at: string }[];
}
export interface PlatformState {
  schemaVersion: 9; id: string; revision: number; financialRevision: number;
  createdAt: string; updatedAt: string; profile: BusinessProfile; contracts: Contract[];
  invoices: Invoice[]; transactions: Transaction[]; vouchers: Voucher[]; filings: Filing[];
  periods: Period[]; annualReports: AnnualBusinessReport[]; attachments: Attachment[]; auditLog: AuditEntry[]; demo: boolean;
  apiTaxRecords?: ApiTaxRecord[];
  legacyMigration?: { at: string; warnings: string[]; reviewedAt?: string };
}
export interface ActionContext { at?: string; actor?: string; }
export type PlatformAction =
 | {type:'save_profile'; profile: Partial<BusinessProfile>}
 | {type:'record_api_tax_result'; record: Omit<ApiTaxRecord,'syncedAt'>}
 | {type:'record_api_tax_refund'; jobId: string; refundedMinor: Minor; reference: string; attachmentIds: string[]; reason: string}
 | {type:'record_api_tax_cancellation'; jobId: string; reference: string; attachmentIds: string[]; reason: string}
 | {type:'acknowledge_migration'}
 | {type:'generate_annual_report'; year: number}
 | {type:'prepare_annual_report'; id: string; employees?: number; websites?: string[]; notes?: string}
 | {type:'submit_annual_report'; id: string; reference: string; receiptAttachmentIds: string[]}
 | {type:'archive_annual_report'; id: string}
 | {type:'import_transactions'; transactions: (Partial<Transaction> & Pick<Transaction,'date'|'kind'|'amountMinor'|'counterparty'>)[]}
 | {type:'generate_tax_adjustment'; period: string; kind?: 'periodic'|'annual_pit'}
 | {type:'save_contract'; contract: Partial<Contract> & Pick<Contract,'title'|'customer'|'amountMinor'>}
 | {type:'set_contract_status'; id: string; status: Contract['status']}
 | {type:'save_invoice'; invoice: Partial<Invoice> & Pick<Invoice,'number'|'date'|'direction'|'counterparty'|'netMinor'|'taxMinor'|'grossMinor'>}
 | {type:'correct_invoice_date'; id: string; date: string; recognitionDate: string; reason: string}
 | {type:'confirm_invoice'; id: string}
 | {type:'void_invoice'; id: string; reason: string}
 | {type:'delete_invoice'; id: string; reason: string}
 | {type:'restore_invoice'; id: string}
 | {type:'verify_invoice'; id: string; verification: Invoice['verification']; note: string}
 | {type:'save_transaction'; transaction: Partial<Transaction> & Pick<Transaction,'date'|'kind'|'amountMinor'|'counterparty'>}
 | {type:'delete_transaction'; id: string}
 | {type:'reconcile_transaction'; id: string; reconciled: boolean}
 | {type:'link_transaction_invoice'; id: string; invoiceId: string; date: string; reason: string}
 | {type:'generate_vouchers'; period: string}
 | {type:'save_voucher'; voucher: Partial<Voucher> & Pick<Voucher,'date'|'summary'|'lines'>}
 | {type:'delete_voucher'; id: string}
 | {type:'review_voucher'; id: string}
 | {type:'unreview_voucher'; id: string; reason: string}
 | {type:'post_voucher'; id: string}
 | {type:'reverse_voucher'; id: string; date: string; reason: string}
 | {type:'generate_filing'; period: string; kind?: 'periodic'|'annual_pit'}
 | {type:'record_filing_evidence'; id: string; evidence: FilingOfficialEvidenceInput}
 | {type:'review_filing'; id: string}
 | {type:'export_filing'; id: string}
 | {type:'submit_filing'; id: string; externalReference: string; receiptAttachmentIds: string[]; submittedAt?: string}
 | {type:'pay_filing'; id: string; paymentReference: string; paymentAttachmentIds: string[]; paidMinor: Minor}
 | {type:'archive_filing'; id: string}
 | {type:'close_period'; period: string}
 | {type:'reopen_period'; period: string; reason: string}
 | {type:'add_attachment'; attachment: Attachment}
 | {type:'remove_attachment'; id: string};
export interface TrialBalanceLine { code: string; name: string; category: Account['category']; openingDebitMinor: Minor; openingCreditMinor: Minor; debitMinor: Minor; creditMinor: Minor; closingDebitMinor: Minor; closingCreditMinor: Minor; }
export interface LedgerEntry { voucherId: string; voucherNo: string; date: string; summary: string; accountCode: string; accountName: string; debitMinor: Minor; creditMinor: Minor; balanceMinor: Minor; }
export interface FinancialReport {
  period: string; startDate: string; endDate: string; revenueMinor: Minor; expenseMinor: Minor; profitMinor: Minor;
  cashInMinor: Minor; cashOutMinor: Minor; cashBalanceMinor: Minor; receivableMinor: Minor; payableMinor: Minor;
  assetsMinor: Minor; liabilitiesMinor: Minor; equityMinor: Minor; balanceDifferenceMinor: Minor;
  cashFlows: Record<'operating'|'investing'|'financing'|'unclassified', {inMinor:Minor;outMinor:Minor;netMinor:Minor}>;
  trialBalance: TrialBalanceLine[]; ledger: LedgerEntry[]; warnings: CheckItem[]; postedCount: number;
}
export interface DashboardData {
  period: string; incomeMinor: Minor; expenseMinor: Minor; profitMinor: Minor; cashMinor: Minor;
  receivableMinor: Minor; payableMinor: Minor; draftVouchers: number; pendingInvoices: number;
  openContracts: number; dueContracts: number; checks: CheckItem[]; monthly: {period: string; revenueMinor: Minor; expenseMinor: Minor}[];
}

export interface AnnualBusinessReport {
 id:string;year:number;status:'draft'|'prepared'|'submitted'|'archived';sourceRevision:number;
 snapshot:{profile:Pick<BusinessProfile,'name'|'creditCode'|'operatorName'|'phone'|'address'>;revenueMinor:Minor;expenseMinor:Minor;profitMinor:Minor;assetsMinor:Minor;liabilitiesMinor:Minor;taxPaidMinor:Minor};
 reference:string;receiptAttachmentIds:string[];employees:number;websites:string[];notes:string;createdAt:string;preparedAt:string;submittedAt:string;archivedAt:string;dueDate:string;
}
