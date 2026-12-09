CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY DEFAULT 'main',
  name TEXT,
  credit_code TEXT,
  operator_name TEXT,
  phone TEXT,
  address TEXT,
  register_date TEXT,
  taxpayer_type TEXT DEFAULT 'small_scale',
  tax_period TEXT DEFAULT 'quarterly',
  tax_office TEXT,
  bank_name TEXT,
  bank_account_no TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  module TEXT NOT NULL,
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT 'medium',
  legal_basis TEXT,
  notes TEXT,
  source_url TEXT,
  repeat_rule TEXT,
  reminder_days_before INTEGER DEFAULT 3,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tax_no TEXT,
  contact_name TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  bank_name TEXT,
  bank_account_no TEXT,
  notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  storage_path TEXT NOT NULL,
  document_type TEXT DEFAULT 'general',
  extension TEXT,
  linked_entity_type TEXT,
  linked_entity_id TEXT,
  parsed_text TEXT,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(sha256)
);

CREATE TABLE IF NOT EXISTS contracts (
  id TEXT PRIMARY KEY,
  customer_id TEXT,
  customer_name TEXT NOT NULL,
  title TEXT NOT NULL,
  contract_no TEXT,
  amount REAL NOT NULL DEFAULT 0,
  tax_rate REAL,
  status TEXT NOT NULL DEFAULT 'draft',
  sign_date TEXT,
  start_date TEXT,
  end_date TEXT,
  receivable_due_date TEXT,
  file_id TEXT,
  notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(customer_id) REFERENCES customers(id),
  FOREIGN KEY(file_id) REFERENCES files(id)
);

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL, -- sales/purchase
  invoice_type TEXT NOT NULL,
  invoice_no TEXT NOT NULL,
  invoice_code TEXT,
  invoice_date TEXT NOT NULL,
  buyer_name TEXT,
  buyer_tax_no TEXT,
  seller_name TEXT,
  seller_tax_no TEXT,
  amount_excl_tax REAL,
  tax_amount REAL,
  total_amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  verify_status TEXT NOT NULL DEFAULT 'unverified',
  contract_id TEXT,
  file_id TEXT,
  source TEXT,
  ocr_text TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(direction, invoice_no, invoice_code),
  FOREIGN KEY(contract_id) REFERENCES contracts(id),
  FOREIGN KEY(file_id) REFERENCES files(id)
);

CREATE TABLE IF NOT EXISTS invoice_ocr_drafts (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review',
  parsed_json TEXT NOT NULL,
  raw_text TEXT,
  confidence REAL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(file_id) REFERENCES files(id)
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'bank',
  bank_name TEXT,
  account_no TEXT,
  currency TEXT DEFAULT 'CNY',
  balance_initial REAL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  txn_date TEXT NOT NULL,
  type TEXT NOT NULL,
  category TEXT NOT NULL,
  amount REAL NOT NULL,
  account_id TEXT,
  counterparty TEXT,
  contract_id TEXT,
  invoice_id TEXT,
  payment_method TEXT,
  description TEXT,
  attachment_id TEXT,
  source_import_id TEXT,
  source_row_id TEXT,
  match_status TEXT DEFAULT 'unmatched',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(account_id) REFERENCES accounts(id),
  FOREIGN KEY(contract_id) REFERENCES contracts(id),
  FOREIGN KEY(invoice_id) REFERENCES invoices(id),
  FOREIGN KEY(attachment_id) REFERENCES files(id)
);

CREATE TABLE IF NOT EXISTS bank_imports (
  id TEXT PRIMARY KEY,
  source_file_id TEXT,
  source_name TEXT,
  status TEXT NOT NULL DEFAULT 'preview',
  total_rows INTEGER DEFAULT 0,
  imported_at TEXT DEFAULT CURRENT_TIMESTAMP,
  committed_at TEXT,
  FOREIGN KEY(source_file_id) REFERENCES files(id)
);

CREATE TABLE IF NOT EXISTS bank_import_rows (
  id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL,
  row_no INTEGER NOT NULL,
  txn_date TEXT,
  type TEXT,
  amount REAL,
  counterparty TEXT,
  description TEXT,
  balance REAL,
  selected INTEGER DEFAULT 1,
  status TEXT DEFAULT 'preview',
  raw_json TEXT,
  transaction_id TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(import_id) REFERENCES bank_imports(id),
  FOREIGN KEY(transaction_id) REFERENCES transactions(id)
);

CREATE TABLE IF NOT EXISTS auto_match_suggestions (
  id TEXT PRIMARY KEY,
  match_type TEXT NOT NULL,
  transaction_id TEXT,
  invoice_id TEXT,
  contract_id TEXT,
  score REAL NOT NULL,
  reason TEXT,
  applied INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(transaction_id) REFERENCES transactions(id),
  FOREIGN KEY(invoice_id) REFERENCES invoices(id),
  FOREIGN KEY(contract_id) REFERENCES contracts(id)
);

CREATE TABLE IF NOT EXISTS tax_reports (
  id TEXT PRIMARY KEY,
  period TEXT NOT NULL,
  tax_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  payload_json TEXT NOT NULL,
  generated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  submitted_at TEXT
);

CREATE TABLE IF NOT EXISTS annual_reports (
  id TEXT PRIMARY KEY,
  year INTEGER NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft',
  revenue REAL DEFAULT 0,
  expense REAL DEFAULT 0,
  tax_paid REAL DEFAULT 0,
  contact_phone TEXT,
  employees INTEGER DEFAULT 0,
  websites_json TEXT DEFAULT '[]',
  licenses_json TEXT DEFAULT '[]',
  generated_json TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS reminder_settings (
  id TEXT PRIMARY KEY DEFAULT 'main',
  enabled INTEGER DEFAULT 1,
  days_before INTEGER DEFAULT 7,
  check_interval_minutes INTEGER DEFAULT 30,
  notify_overdue INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  detail_json TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO reminder_settings(id) VALUES('main');

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, due_date);
CREATE INDEX IF NOT EXISTS idx_files_type ON files(document_type, created_at);
CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(txn_date);
CREATE INDEX IF NOT EXISTS idx_transactions_match ON transactions(match_status, invoice_id, contract_id);
CREATE INDEX IF NOT EXISTS idx_contracts_status ON contracts(status);
CREATE INDEX IF NOT EXISTS idx_invoices_date ON invoices(invoice_date);
CREATE INDEX IF NOT EXISTS idx_invoices_no ON invoices(invoice_no, invoice_code);
CREATE INDEX IF NOT EXISTS idx_bank_import_rows_import ON bank_import_rows(import_id, status);
CREATE INDEX IF NOT EXISTS idx_auto_match_transaction ON auto_match_suggestions(transaction_id, applied);


-- v0.3 professional bookkeeping core: source document -> voucher -> ledger -> reconciliation -> closing.
CREATE TABLE IF NOT EXISTS chart_accounts (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  normal_balance TEXT NOT NULL,
  is_cash INTEGER DEFAULT 0,
  is_tax INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS voucher_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  direction TEXT,
  category_keyword TEXT,
  debit_account_code TEXT NOT NULL,
  credit_account_code TEXT NOT NULL,
  summary_template TEXT NOT NULL,
  priority INTEGER DEFAULT 100,
  enabled INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vouchers (
  id TEXT PRIMARY KEY,
  voucher_no TEXT NOT NULL UNIQUE,
  voucher_date TEXT NOT NULL,
  period TEXT NOT NULL,
  source_type TEXT,
  source_id TEXT,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  total_debit REAL NOT NULL DEFAULT 0,
  total_credit REAL NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source_type, source_id)
);

CREATE TABLE IF NOT EXISTS voucher_lines (
  id TEXT PRIMARY KEY,
  voucher_id TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  account_id TEXT,
  account_code TEXT NOT NULL,
  account_name TEXT NOT NULL,
  description TEXT,
  debit REAL NOT NULL DEFAULT 0,
  credit REAL NOT NULL DEFAULT 0,
  aux_type TEXT,
  aux_id TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(voucher_id) REFERENCES vouchers(id) ON DELETE CASCADE,
  FOREIGN KEY(account_id) REFERENCES chart_accounts(id)
);

CREATE TABLE IF NOT EXISTS fiscal_periods (
  period TEXT PRIMARY KEY,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  closed_at TEXT,
  locked_by TEXT,
  notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id TEXT PRIMARY KEY,
  period TEXT NOT NULL,
  account_id TEXT,
  account_name TEXT,
  statement_balance REAL DEFAULT 0,
  book_balance REAL DEFAULT 0,
  difference REAL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  unchecked_count INTEGER DEFAULT 0,
  generated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  notes TEXT,
  FOREIGN KEY(account_id) REFERENCES accounts(id)
);

CREATE TABLE IF NOT EXISTS month_end_checks (
  id TEXT PRIMARY KEY,
  period TEXT NOT NULL,
  module TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  action_hint TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tax_calendar_items (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  period TEXT NOT NULL,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo',
  source TEXT DEFAULT 'local_rule',
  notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(title, period)
);

CREATE TABLE IF NOT EXISTS tax_risk_checks (
  id TEXT PRIMARY KEY,
  period TEXT NOT NULL,
  risk_code TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  detail TEXT,
  action_hint TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS report_snapshots (
  id TEXT PRIMARY KEY,
  period TEXT NOT NULL,
  report_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_chart_accounts_code ON chart_accounts(code);
CREATE INDEX IF NOT EXISTS idx_vouchers_period ON vouchers(period, status, voucher_date);
CREATE INDEX IF NOT EXISTS idx_voucher_lines_account ON voucher_lines(account_code, voucher_id);
CREATE INDEX IF NOT EXISTS idx_fiscal_periods_status ON fiscal_periods(status, period);
CREATE INDEX IF NOT EXISTS idx_month_end_checks_period ON month_end_checks(period, severity, status);
CREATE INDEX IF NOT EXISTS idx_tax_calendar_due ON tax_calendar_items(status, due_date);
CREATE INDEX IF NOT EXISTS idx_tax_risk_period ON tax_risk_checks(period, severity, status);
