export interface BusinessProfile {
  id: string;
  name?: string | null;
  creditCode?: string | null;
  operatorName?: string | null;
  phone?: string | null;
  address?: string | null;
  registerDate?: string | null;
  taxpayerType?: string | null;
  taxPeriod?: string | null;
  taxOffice?: string | null;
  bankName?: string | null;
  bankAccountNo?: string | null;
}

export type TaskStatus = 'todo' | 'doing' | 'done' | 'blocked';
export type Priority = 'low' | 'medium' | 'high';

export interface Task {
  id: string;
  title: string;
  module: string;
  dueDate?: string | null;
  status: TaskStatus;
  priority: Priority;
  notes?: string | null;
  legalBasis?: string | null;
  sourceUrl?: string | null;
}

export interface DashboardSummary {
  dueTasks: Task[];
  todoCount: number;
  monthlyIncome: number;
  monthlyExpense: number;
  openContracts: number;
  pendingInvoices: number;
  unmatchedTransactions: number;
  pendingOcrDrafts: number;
}

export interface Transaction {
  id: string;
  txnDate: string;
  type: 'income' | 'expense' | 'transfer';
  category: string;
  amount: number;
  accountId?: string | null;
  counterparty?: string | null;
  contractId?: string | null;
  invoiceId?: string | null;
  description?: string | null;
  attachmentId?: string | null;
  matchStatus?: string | null;
}

export interface Contract {
  id: string;
  customerName: string;
  title: string;
  contractNo?: string | null;
  amount: number;
  status: 'draft' | 'signed' | 'in_progress' | 'accepted' | 'paid' | 'closed';
  signDate?: string | null;
  receivableDueDate?: string | null;
  notes?: string | null;
  fileId?: string | null;
}

export interface Invoice {
  id: string;
  direction: 'sales' | 'purchase';
  invoiceType: string;
  invoiceNo: string;
  invoiceCode?: string | null;
  invoiceDate: string;
  buyerName?: string | null;
  buyerTaxNo?: string | null;
  sellerName?: string | null;
  sellerTaxNo?: string | null;
  amountExclTax?: number | null;
  totalAmount: number;
  taxAmount?: number | null;
  status: 'draft' | 'issued' | 'received' | 'reimbursed' | 'voided' | 'red';
  verifyStatus: 'unverified' | 'verified' | 'failed';
  contractId?: string | null;
  fileId?: string | null;
  ocrText?: string | null;
}

export interface FileAttachment {
  id: string;
  originalName: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
  storagePath: string;
  documentType: string;
  extension?: string | null;
  linkedEntityType?: string | null;
  linkedEntityId?: string | null;
  status?: string | null;
  createdAt?: string | null;
}

export interface InvoiceOcrDraft {
  id: string;
  fileId: string;
  originalName?: string | null;
  status: string;
  invoiceType?: string | null;
  invoiceNo?: string | null;
  invoiceCode?: string | null;
  invoiceDate?: string | null;
  buyerName?: string | null;
  buyerTaxNo?: string | null;
  sellerName?: string | null;
  sellerTaxNo?: string | null;
  amountExclTax?: number | null;
  taxAmount?: number | null;
  totalAmount?: number | null;
  confidence: number;
  rawText?: string | null;
  createdAt?: string | null;
}

export interface UploadAttachmentResult {
  file: FileAttachment;
  ocrDraft?: InvoiceOcrDraft | null;
}

export interface BankImportRow {
  id: string;
  rowNo: number;
  txnDate?: string | null;
  type?: 'income' | 'expense' | 'transfer' | string | null;
  amount?: number | null;
  counterparty?: string | null;
  description?: string | null;
  balance?: number | null;
  selected: boolean;
  status?: string | null;
}

export interface BankImportPreview {
  importId: string;
  sourceName?: string | null;
  totalRows: number;
  rows: BankImportRow[];
}

export interface BankImportCommitResult {
  importedCount: number;
  matchCount: number;
}

export interface MatchSuggestion {
  id: string;
  matchType: string;
  transactionId?: string | null;
  invoiceId?: string | null;
  contractId?: string | null;
  score: number;
  reason?: string | null;
  applied: boolean;
}

export interface QuarterlyTaxPackage {
  year: number;
  quarter: number;
  period: string;
  incomeTotal: number;
  expenseTotal: number;
  salesInvoiceTotal: number;
  purchaseInvoiceTotal: number;
  estimatedVat: number;
  estimatedSurcharge: number;
  estimatedOperatingIncome: number;
  warnings: string[];
  payloadJson: string;
  generatedAt: string;
}

export interface AnnualReportDraft {
  year: number;
  revenue: number;
  expense: number;
  netIncome: number;
  taxPaid: number;
  productionInfo: string;
  websites: string[];
  licenses: string[];
  employees: number;
  pendingItems: string[];
  generatedAt: string;
}

export interface ReminderItem {
  id: string;
  title: string;
  module: string;
  dueDate?: string | null;
  priority: Priority | string;
  notes?: string | null;
  daysLeft?: number | null;
}

export interface Account {
  id: string;
  code: string;
  name: string;
  category: 'asset' | 'liability' | 'equity' | 'income' | 'expense' | string;
  normalBalance: 'debit' | 'credit' | string;
  isCash: boolean;
  isTax: boolean;
  isActive: boolean;
}

export interface VoucherLine {
  id: string;
  voucherId: string;
  lineNo: number;
  accountCode: string;
  accountName: string;
  description?: string | null;
  debit: number;
  credit: number;
  auxType?: string | null;
  auxId?: string | null;
}

export interface Voucher {
  id: string;
  voucherNo: string;
  voucherDate: string;
  period: string;
  sourceType?: string | null;
  sourceId?: string | null;
  summary: string;
  status: 'draft' | 'posted' | 'reversed' | string;
  totalDebit: number;
  totalCredit: number;
  lines: VoucherLine[];
}

export interface MonthEndCheck {
  id: string;
  period: string;
  module: string;
  severity: 'info' | 'medium' | 'high' | string;
  title: string;
  status: 'passed' | 'open' | string;
  detail?: string | null;
  actionHint?: string | null;
}

export interface TaxCalendarItem {
  id: string;
  title: string;
  period: string;
  dueDate: string;
  status: string;
  source: string;
  notes?: string | null;
  daysLeft?: number | null;
}

export interface FinancialReport {
  period: string;
  revenue: number;
  expense: number;
  profit: number;
  cashIn: number;
  cashOut: number;
  cashBalance: number;
  receivable: number;
  payable: number;
  taxReserve: number;
  voucherCount: number;
  unpostedVoucherCount: number;
  warnings: string[];
  payloadJson: string;
  generatedAt: string;
}

export interface TaxRiskCheck {
  id: string;
  period: string;
  riskCode: string;
  severity: 'info' | 'medium' | 'high' | string;
  title: string;
  status: 'passed' | 'open' | string;
  detail?: string | null;
  actionHint?: string | null;
}

export interface ReconciliationSummary {
  period: string;
  bankStatementTotal: number;
  ledgerCashTotal: number;
  difference: number;
  unmatchedTransactions: number;
  unlinkedInvoices: number;
  unpostedVouchers: number;
  status: 'balanced' | 'needs_review' | string;
  recommendations: string[];
}


export interface ProfessionalChecklistItem {
  code: string;
  title: string;
  module: string;
  status: 'passed' | 'open' | string;
  severity: 'info' | 'medium' | 'high' | string;
  detail?: string | null;
  actionHint?: string | null;
}

export interface ProfessionalHealthSummary {
  score: number;
  grade: string;
  stage: string;
  urgentCount: number;
  warningCount: number;
  checklist: ProfessionalChecklistItem[];
  recommendations: string[];
}

export type TaxIntegrationMode = 'official_assisted' | 'leqi_direct' | 'third_party_api' | 'tax_agent' | 'disabled';
export type TaxIntegrationStatus = 'available' | 'needs_setup' | 'not_suitable' | 'manual_only';

export interface TaxIntegrationOption {
  id: TaxIntegrationMode;
  name: string;
  status: TaxIntegrationStatus;
  fitScore: number;
  oneClickLevel: string;
  coverage: string[];
  requirements: string[];
  risks: string[];
  recommendedAction: string;
}

export interface TaxIntegrationReadinessItem {
  code: string;
  title: string;
  status: 'passed' | 'open' | 'blocked' | string;
  severity: 'info' | 'medium' | 'high' | string;
  detail: string;
  actionHint: string;
}

export interface TaxIntegrationReadiness {
  recommendedMode: TaxIntegrationMode;
  recommendedModeName: string;
  score: number;
  summary: string;
  checklist: TaxIntegrationReadinessItem[];
  options: TaxIntegrationOption[];
}

export interface TaxSubmissionFormLine {
  code: string;
  label: string;
  value: number | string;
  source: string;
  verifyStatus: 'ok' | 'warn' | 'blocked' | string;
  note?: string | null;
}

export interface TaxSubmissionBundle {
  id: string;
  period: string;
  taxTypes: string[];
  mode: TaxIntegrationMode;
  readyToSubmit: boolean;
  blockingIssues: string[];
  warnings: string[];
  formLines: TaxSubmissionFormLine[];
  payloadJson: string;
  generatedAt: string;
}
