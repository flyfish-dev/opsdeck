import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { open, save } from '@tauri-apps/plugin-dialog';
import { defaultTasks } from '../data/defaultTasks';
import type {
  Account,
  AnnualReportDraft,
  BusinessProfile,
  BankImportCommitResult,
  BankImportPreview,
  FinancialReport,
  Contract,
  DashboardSummary,
  FileAttachment,
  Invoice,
  InvoiceOcrDraft,
  MatchSuggestion,
  MonthEndCheck,
  QuarterlyTaxPackage,
  ReconciliationSummary,
  ProfessionalHealthSummary,
  ReminderItem,
  Task,
  TaxCalendarItem,
  TaxRiskCheck,
  TaxIntegrationOption,
  TaxIntegrationReadiness,
  TaxSubmissionBundle,
  TaxIntegrationMode,
  Transaction,
  Voucher,
  UploadAttachmentResult,
} from './types';

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const mock = {
  profile: { id: 'main', name: '', creditCode: '', operatorName: '', phone: '', address: '', registerDate: '', taxpayerType: 'small_scale', taxPeriod: 'quarterly', taxOffice: '', bankName: '', bankAccountNo: '' } as BusinessProfile,
  tasks: [...defaultTasks],
  txns: [] as Transaction[],
  contracts: [] as Contract[],
  invoices: [] as Invoice[],
  files: [] as FileAttachment[],
  ocrDrafts: [] as InvoiceOcrDraft[],
  matches: [] as MatchSuggestion[],
  accounts: [
    { id: '1002', code: '1002', name: '银行存款', category: 'asset', normalBalance: 'debit', isCash: true, isTax: false, isActive: true },
    { id: '1122', code: '1122', name: '应收账款', category: 'asset', normalBalance: 'debit', isCash: false, isTax: false, isActive: true },
    { id: '2221', code: '2221', name: '应交税费', category: 'liability', normalBalance: 'credit', isCash: false, isTax: true, isActive: true },
    { id: '5001', code: '5001', name: '主营业务收入', category: 'income', normalBalance: 'credit', isCash: false, isTax: false, isActive: true },
    { id: '5401', code: '5401', name: '主营业务成本', category: 'expense', normalBalance: 'debit', isCash: false, isTax: false, isActive: true },
    { id: '5602', code: '5602', name: '管理费用', category: 'expense', normalBalance: 'debit', isCash: false, isTax: false, isActive: true },
  ] as Account[],
  vouchers: [] as Voucher[],
};


function taxIntegrationOptions(): TaxIntegrationOption[] {
  return [
    { id: 'official_assisted', name: '官方入口辅助申报', status: 'available', fitScore: 92, oneClickLevel: '本地一键生成底稿 + 打开官方入口 + 回执归档', coverage: ['增值税及附加核对包', '经营所得个税底稿', '风险预检', '回执归档'], requirements: ['经营者本人登录官方系统', '申报前人工确认', '保存缴款和申报回执'], risks: ['不能跳过验证码、签名、实名确认', '官方表单口径变动需人工核对'], recommendedAction: '个体工商户默认启用。' },
    { id: 'leqi_direct', name: '乐企直连', status: 'not_suitable', fitScore: 35, oneClickLevel: '税企直连后可做系统级能力订阅', coverage: ['数电票开具', '发票归集/查验/入账', '部分税费申报能力'], requirements: ['主管税务机关确认接入', '固定 IP、等保、安全方案、软著/使用权', '通常要求较高营收、票量、纳税信用'], risks: ['小规模个体户通常不满足准入', '建设和运维成本高'], recommendedAction: '保留为未来规模化选项。' },
    { id: 'third_party_api', name: '授权第三方申报 API', status: 'needs_setup', fitScore: 74, oneClickLevel: '服务商授权后可由 API 提交并回写回执', coverage: ['增值税/附加税', '印花税等小税种', '部分个税/经营所得接口', '发票查验/归集'], requirements: ['选择合规服务商', '签署服务协议和数据授权', '配置 API Key、证书或回调地址', '回执和扣款状态双向校验'], risks: ['各地覆盖能力不一', '价格、稳定性和数据安全需尽调'], recommendedAction: '本软件预留标准适配器。' },
    { id: 'tax_agent', name: '代理记账/涉税服务协同', status: 'needs_setup', fitScore: 82, oneClickLevel: '一键导出申报包给代理 + 回执回传', coverage: ['账务资料包', '申报底稿', '附件包', '回执归档'], requirements: ['选择合规服务机构', '签署委托协议', '明确资料交付、复核和责任边界'], risks: ['不是完全自动', '需要人工复核'], recommendedAction: '业务量上来后优先考虑。' },
  ];
}

export async function api<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri()) return invoke<T>(command, args);
  await new Promise((r) => setTimeout(r, 120));
  switch (command) {
    case 'get_profile': return mock.profile as T;
    case 'save_profile': {
      const { id: _ignored, ...draft } = (args?.draft as BusinessProfile);
      mock.profile = { ...draft, id: 'main' };
      return true as T;
    }
    case 'get_dashboard':
      return {
        dueTasks: mock.tasks.filter((t) => t.status !== 'done').slice(0, 5),
        todoCount: mock.tasks.filter((t) => t.status !== 'done').length,
        monthlyIncome: mock.txns.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0),
        monthlyExpense: mock.txns.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0),
        openContracts: mock.contracts.filter((c) => c.status !== 'closed' && c.status !== 'paid').length,
        pendingInvoices: mock.invoices.filter((i) => i.verifyStatus === 'unverified').length,
        unmatchedTransactions: mock.txns.filter((t) => t.matchStatus !== 'matched').length,
        pendingOcrDrafts: mock.ocrDrafts.length,
      } as T;
    case 'list_tasks': return mock.tasks as T;
    case 'complete_task':
      mock.tasks = mock.tasks.map((t) => t.id === args?.id ? { ...t, status: 'done' } : t);
      return true as T;
    case 'list_transactions': return mock.txns as T;
    case 'add_transaction':
      mock.txns.unshift({ ...(args?.draft as Transaction), id: crypto.randomUUID(), matchStatus: 'unmatched' });
      return true as T;
    case 'list_contracts': return mock.contracts as T;
    case 'save_contract':
      mock.contracts.unshift({ ...(args?.draft as Contract), id: crypto.randomUUID() });
      return true as T;
    case 'list_invoices': return mock.invoices as T;
    case 'save_invoice':
      mock.invoices.unshift({ ...(args?.draft as Invoice), id: crypto.randomUUID() });
      return true as T;
    case 'list_attachments': return mock.files as T;
    case 'upload_attachment': {
      const file: FileAttachment = { id: crypto.randomUUID(), originalName: String(args?.sourcePath ?? 'demo.pdf').split(/[\\/]/).pop() ?? 'demo.pdf', storagePath: 'preview/demo.pdf', documentType: String(args?.documentType ?? 'general') };
      mock.files.unshift(file);
      const ocrDraft: InvoiceOcrDraft | null = file.documentType.includes('invoice') ? { id: crypto.randomUUID(), fileId: file.id, originalName: file.originalName, status: 'pending_review', invoiceType: '数电普通发票', invoiceNo: 'PREVIEW001', invoiceDate: new Date().toISOString().slice(0, 10), totalAmount: 1000, taxAmount: 9.9, confidence: 0.62 } : null;
      if (ocrDraft) mock.ocrDrafts.unshift(ocrDraft);
      return { file, ocrDraft } as T;
    }
    case 'list_invoice_ocr_drafts': return mock.ocrDrafts as T;
    case 'confirm_invoice_ocr_draft':
      mock.invoices.unshift({ ...(args?.invoice as Invoice), id: crypto.randomUUID() });
      mock.ocrDrafts = mock.ocrDrafts.filter((d) => d.id !== args?.ocrDraftId);
      return true as T;
    case 'import_bank_statement': {
      const preview: BankImportPreview = { importId: crypto.randomUUID(), sourceName: 'browser-preview.csv', totalRows: 2, rows: [
        { id: crypto.randomUUID(), rowNo: 1, txnDate: new Date().toISOString().slice(0, 10), type: 'income', amount: 3000, counterparty: '某学校', description: '技术服务费', selected: true, status: 'preview' },
        { id: crypto.randomUUID(), rowNo: 2, txnDate: new Date().toISOString().slice(0, 10), type: 'expense', amount: 88, counterparty: '云服务商', description: '服务器费用', selected: true, status: 'preview' },
      ]};
      return preview as T;
    }
    case 'commit_bank_import': return { importedCount: 2, matchCount: 0 } as T;
    case 'run_auto_match': return mock.matches as T;
    case 'list_match_suggestions': return mock.matches as T;
    case 'generate_quarterly_tax_package': {
      const year = Number(args?.year ?? new Date().getFullYear());
      const quarter = Number(args?.quarter ?? 1);
      const income = mock.txns.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
      const expense = mock.txns.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
      return { year, quarter, period: `${year} 年第 ${quarter} 季度`, incomeTotal: income, expenseTotal: expense, salesInvoiceTotal: 0, purchaseInvoiceTotal: 0, estimatedVat: 0, estimatedSurcharge: 0, estimatedOperatingIncome: income - expense, warnings: ['浏览器预览为模拟数据。'], payloadJson: '{}', generatedAt: new Date().toISOString() } as T;
    }
    case 'generate_annual_report': {
      const year = Number(args?.year ?? new Date().getFullYear() - 1);
      const revenue = mock.txns.filter((t) => t.type === 'income' && t.txnDate.startsWith(String(year))).reduce((s, t) => s + t.amount, 0);
      const expense = mock.txns.filter((t) => t.type === 'expense' && t.txnDate.startsWith(String(year))).reduce((s, t) => s + t.amount, 0);
      return { year, revenue, expense, netIncome: revenue - expense, taxPaid: 0, productionInfo: '软件开发、技术服务、信息技术咨询等。', websites: [], licenses: [], employees: 0, pendingItems: [], generatedAt: new Date().toISOString() } as T;
    }
    case 'list_due_reminders': return mock.tasks.filter((t) => t.status !== 'done').slice(0, 5).map((t) => ({ id: t.id, title: t.title, module: t.module, dueDate: t.dueDate, priority: t.priority, notes: t.notes, daysLeft: null })) as T;
    case 'add_reminder_task': return true as T;

    case 'ensure_default_accounts': return mock.accounts as T;
    case 'list_accounts': return mock.accounts as T;
    case 'generate_vouchers_from_sources': {
      const period = String(args?.period ?? new Date().toISOString().slice(0, 7));
      const existing = new Set(mock.vouchers.map((v) => `${v.sourceType}:${v.sourceId}`));
      const fresh: Voucher[] = [];
      for (const txn of mock.txns.filter((t) => t.txnDate.startsWith(period))) {
        if (existing.has(`transaction:${txn.id}`)) continue;
        const debit = txn.type === 'income' ? '银行存款' : (txn.category.includes('云') || txn.category.includes('服务器') ? '主营业务成本' : '管理费用');
        const credit = txn.type === 'income' ? '主营业务收入' : '银行存款';
        const v: Voucher = {
          id: crypto.randomUUID(), voucherNo: `记-${period.replace('-', '')}-${String(mock.vouchers.length + fresh.length + 1).padStart(4, '0')}`,
          voucherDate: txn.txnDate, period, sourceType: 'transaction', sourceId: txn.id,
          summary: `${txn.type === 'income' ? '收到' : '支付'}${txn.counterparty || ''}${txn.description || txn.category}`,
          status: 'draft', totalDebit: txn.amount, totalCredit: txn.amount,
          lines: [
            { id: crypto.randomUUID(), voucherId: '', lineNo: 1, accountCode: txn.type === 'income' ? '1002' : debit === '主营业务成本' ? '5401' : '5602', accountName: debit, debit: txn.amount, credit: 0, description: txn.description },
            { id: crypto.randomUUID(), voucherId: '', lineNo: 2, accountCode: txn.type === 'income' ? '5001' : '1002', accountName: credit, debit: 0, credit: txn.amount, description: txn.description },
          ],
        };
        v.lines = v.lines.map((line) => ({ ...line, voucherId: v.id }));
        fresh.push(v);
      }
      mock.vouchers.unshift(...fresh);
      return mock.vouchers.filter((v) => v.period === period) as T;
    }
    case 'list_vouchers': return mock.vouchers.filter((v) => !args?.period || v.period === args.period) as T;
    case 'post_voucher':
      mock.vouchers = mock.vouchers.map((v) => v.id === args?.id ? { ...v, status: 'posted' } : v);
      return true as T;
    case 'run_month_end_checks': {
      const period = String(args?.period ?? new Date().toISOString().slice(0, 7));
      const unposted = mock.vouchers.filter((v) => v.period === period && v.status !== 'posted').length;
      const unmatched = mock.txns.filter((t) => t.txnDate.startsWith(period) && t.matchStatus !== 'matched').length;
      return [
        { id: crypto.randomUUID(), period, module: '凭证', severity: unposted ? 'high' : 'info', title: '未过账凭证', status: unposted ? 'open' : 'passed', detail: `还有 ${unposted} 张凭证未过账。`, actionHint: '核对后过账。' },
        { id: crypto.randomUUID(), period, module: '对账', severity: unmatched ? 'medium' : 'info', title: '流水匹配检查', status: unmatched ? 'open' : 'passed', detail: `还有 ${unmatched} 条流水未匹配。`, actionHint: '运行自动匹配。' },
      ] as T;
    }
    case 'close_period': return true as T;
    case 'generate_financial_report': {
      const period = String(args?.period ?? new Date().toISOString().slice(0, 7));
      const income = mock.txns.filter((t) => t.type === 'income' && t.txnDate.startsWith(period)).reduce((s, t) => s + t.amount, 0);
      const expense = mock.txns.filter((t) => t.type === 'expense' && t.txnDate.startsWith(period)).reduce((s, t) => s + t.amount, 0);
      const unposted = mock.vouchers.filter((v) => v.period === period && v.status !== 'posted').length;
      return { period, revenue: income, expense, profit: income - expense, cashIn: income, cashOut: expense, cashBalance: income - expense, receivable: mock.contracts.filter((c) => c.status !== 'paid' && c.status !== 'closed').reduce((s, c) => s + c.amount, 0), payable: mock.invoices.filter((i) => i.direction === 'purchase').reduce((s, i) => s + i.totalAmount, 0), taxReserve: income > 100000 ? income * 0.01 : 0, voucherCount: mock.vouchers.length, unpostedVoucherCount: unposted, warnings: unposted ? [`还有 ${unposted} 张未过账凭证。`] : [], payloadJson: '{}', generatedAt: new Date().toISOString() } as T;
    }
    case 'generate_reconciliation_summary': {
      const period = String(args?.period ?? new Date().toISOString().slice(0, 7));
      const net = mock.txns.filter((t) => t.txnDate.startsWith(period)).reduce((s, t) => s + (t.type === 'income' ? t.amount : t.type === 'expense' ? -t.amount : 0), 0);
      return { period, bankStatementTotal: net, ledgerCashTotal: net, difference: 0, unmatchedTransactions: mock.txns.filter((t) => t.txnDate.startsWith(period) && t.matchStatus !== 'matched').length, unlinkedInvoices: mock.invoices.filter((i) => i.invoiceDate.startsWith(period) && !i.contractId).length, unpostedVouchers: mock.vouchers.filter((v) => v.period === period && v.status !== 'posted').length, status: 'needs_review', recommendations: ['浏览器预览为模拟数据；Tauri 客户端会使用 SQLite 实际计算。'] } as T;
    }
    case 'build_tax_calendar':
    case 'list_tax_calendar': {
      const year = Number(args?.year ?? new Date().getFullYear());
      return [1,2,3,4].map((q) => ({ id: crypto.randomUUID(), title: '季度申报核对', period: `${year}-Q${q}`, dueDate: `${year}-${String(q * 3 + 1).padStart(2,'0')}-15`, status: 'todo', source: 'local_rule', notes: '以电子税务局最终期限为准。', daysLeft: null })) as T;
    }
    case 'run_tax_risk_checks': {
      const period = String(args?.period ?? new Date().toISOString().slice(0, 7));
      return [
        { id: crypto.randomUUID(), period, riskCode: 'TAX-001', severity: 'medium', title: '收入流水与销项发票差异', status: 'open', detail: '浏览器预览为模拟检查。', actionHint: '核对未开票收入、预收款、漏导票据。' },
      ] as T;
    }
    case 'list_tax_integration_options':
      return taxIntegrationOptions() as T;
    case 'evaluate_tax_integration_readiness': {
      const options = taxIntegrationOptions();
      const hasProfile = Boolean(mock.profile.name && mock.profile.creditCode);
      const hasBank = Boolean(mock.profile.bankName && mock.profile.bankAccountNo);
      const pendingOcr = mock.ocrDrafts.length;
      const unmatched = mock.txns.filter((t) => t.matchStatus !== 'matched').length;
      const checklist = [
        { code: 'BASE-001', title: '主体档案完整', status: hasProfile ? 'passed' : 'open', severity: hasProfile ? 'info' : 'high', detail: hasProfile ? '已保存主体信息。' : '缺少个体工商户名称或统一社会信用代码。', actionHint: '在设置页补齐主体档案。' },
        { code: 'BANK-001', title: '银行账户已登记', status: hasBank ? 'passed' : 'open', severity: hasBank ? 'info' : 'medium', detail: hasBank ? '已登记开户信息。' : '缺少开户行或账号。', actionHint: '开户后登记银行账户。' },
        { code: 'INV-001', title: '发票已确认', status: pendingOcr ? 'open' : 'passed', severity: pendingOcr ? 'high' : 'info', detail: `OCR 草稿 ${pendingOcr} 张。`, actionHint: '确认发票 OCR 草稿。' },
        { code: 'BANK-002', title: '银行流水已导入', status: mock.txns.length ? 'passed' : 'open', severity: mock.txns.length ? 'info' : 'high', detail: `流水 ${mock.txns.length} 条。`, actionHint: '导入银行流水。' },
        { code: 'MATCH-001', title: '合同发票流水已匹配', status: unmatched ? 'open' : 'passed', severity: unmatched ? 'high' : 'info', detail: `未匹配流水 ${unmatched} 条。`, actionHint: '运行自动匹配。' },
      ];
      const open = checklist.filter((x) => x.status !== 'passed');
      const high = open.filter((x) => x.severity === 'high').length;
      return { recommendedMode: 'official_assisted', recommendedModeName: '官方入口辅助申报', score: Math.max(0, 100 - high * 14 - (open.length - high) * 8), summary: high ? `还有 ${high} 个高优先级阻断项。` : '可生成申报包并在官方入口核对提交。', checklist, options } as T;
    }
    case 'build_tax_submission_bundle': {
      const year = Number(args?.year ?? new Date().getFullYear());
      const quarter = Number(args?.quarter ?? Math.floor(new Date().getMonth() / 3) + 1);
      const mode = String(args?.mode ?? 'official_assisted') as TaxIntegrationMode;
      const income = mock.txns.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
      const expense = mock.txns.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
      const sales = mock.invoices.filter((i) => i.direction === 'sales').reduce((s, i) => s + i.totalAmount, 0);
      const purchase = mock.invoices.filter((i) => i.direction === 'purchase').reduce((s, i) => s + i.totalAmount, 0);
      const blockingIssues = mock.ocrDrafts.length ? [`还有 ${mock.ocrDrafts.length} 张发票 OCR 草稿未确认。`] : [];
      const warnings = Math.abs(income - sales) > 1000 ? ['收入流水与销项发票金额差异超过 1000 元。'] : [];
      const formLines = [
        { code: 'VAT-SALES', label: '小规模销售额/收入流水', value: income, source: '银行流水', verifyStatus: income ? 'ok' : 'warn', note: '最终填报口径以电子税务局申报表为准。' },
        { code: 'VAT-INVOICE-SALES', label: '销项发票合计', value: sales, source: '发票台账', verifyStatus: 'ok' },
        { code: 'COST-EXPENSE', label: '成本费用支出', value: expense, source: '银行流水 + 成本发票', verifyStatus: 'ok' },
        { code: 'PURCHASE-INVOICE', label: '进项/成本发票合计', value: purchase, source: '发票台账', verifyStatus: 'ok' },
        { code: 'VAT-EST', label: '增值税本地估算', value: income <= 300000 ? 0 : income * 0.01, source: '本地规则', verifyStatus: 'warn', note: '专票、免税、差额征税等场景需人工复核。' },
        { code: 'OPERATING-INCOME', label: '经营所得参考', value: income - expense, source: '收入 - 成本费用', verifyStatus: 'warn' },
      ];
      const payload = { schema: 'indiebiz.tax.submission_bundle.v1.preview', period: `${year}-Q${quarter}`, mode, taxTypes: ['增值税及附加', '经营所得个人所得税'], readyToSubmit: blockingIssues.length === 0, blockingIssues, warnings, formLines };
      return { id: crypto.randomUUID(), period: `${year}-Q${quarter}`, taxTypes: payload.taxTypes, mode, readyToSubmit: payload.readyToSubmit, blockingIssues, warnings, formLines, payloadJson: JSON.stringify(payload, null, 2), generatedAt: new Date().toISOString() } as T;
    }
    case 'get_professional_health': {
      const pendingOcr = mock.ocrDrafts.length;
      const unposted = mock.vouchers.filter((v) => v.status !== 'posted').length;
      const unmatched = mock.txns.filter((t) => t.matchStatus !== 'matched').length;
      const hasProfile = Boolean(mock.profile.name && mock.profile.creditCode);
      const hasBank = Boolean(mock.profile.bankName && mock.profile.bankAccountNo);
      const checklist = [
        { code: 'BASE-001', title: '主体档案完整', module: '初始化', status: hasProfile ? 'passed' : 'open', severity: hasProfile ? 'info' : 'high', detail: hasProfile ? '主体档案已保存。' : '请补齐个体户名称和统一社会信用代码。', actionHint: '在设置页补齐主体档案。' },
        { code: 'BASE-002', title: '银行账户已登记', module: '银行', status: hasBank ? 'passed' : 'open', severity: hasBank ? 'info' : 'medium', detail: hasBank ? '银行账户已保存。' : '走账前建议登记开户行和账号。', actionHint: '开户后在设置页登记银行账户。' },
        { code: 'DOC-001', title: '资料池已启用', module: '附件', status: mock.files.length ? 'passed' : 'open', severity: 'medium', detail: `附件 ${mock.files.length} 个。`, actionHint: '上传合同、发票、回单。' },
        { code: 'INV-001', title: '发票草稿已确认', module: '发票', status: pendingOcr ? 'open' : 'passed', severity: pendingOcr ? 'high' : 'info', detail: `OCR 草稿 ${pendingOcr} 张。`, actionHint: '确认 OCR 字段。' },
        { code: 'BANK-001', title: '银行流水已导入', module: '收支', status: mock.txns.length ? 'passed' : 'open', severity: 'high', detail: `流水 ${mock.txns.length} 条。`, actionHint: '导入银行流水。' },
        { code: 'MATCH-001', title: '票合同流水匹配', module: '对账', status: unmatched ? 'open' : 'passed', severity: unmatched ? 'medium' : 'info', detail: `未匹配流水 ${unmatched} 条。`, actionHint: '运行自动匹配。' },
        { code: 'ACC-001', title: '凭证已过账', module: '账簿', status: unposted ? 'open' : 'passed', severity: unposted ? 'high' : 'info', detail: `未过账凭证 ${unposted} 张。`, actionHint: '核对并过账。' },
      ];
      const openItems = checklist.filter((x) => x.status === 'open');
      const score = Math.max(0, 100 - openItems.reduce((s, x) => s + (x.severity === 'high' ? 14 : x.severity === 'medium' ? 8 : 3), 0));
      return { score, grade: score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'D', stage: mock.txns.length ? '日常做账' : '开办/建档', urgentCount: openItems.filter((x) => x.severity === 'high').length, warningCount: openItems.filter((x) => x.severity !== 'high').length, checklist, recommendations: openItems.slice(0, 5).map((x) => `${x.title}：${x.actionHint}`) } as T;
    }
    case 'export_backup':
    case 'export_encrypted_backup': return String(args?.targetPath ?? 'preview.ibizbak') as T;
    case 'import_backup':
    case 'import_encrypted_backup': return true as T;
    default: throw new Error(`未实现的本地预览命令：${command}`);
  }
}

export async function pickFile(filters?: { name: string; extensions: string[] }[]): Promise<string | null> {
  if (isTauri()) {
    const result = await open({ multiple: false, directory: false, filters });
    return typeof result === 'string' ? result : null;
  }
  return window.prompt('浏览器预览无法打开系统文件选择器，请输入文件路径：');
}

export async function pickSavePath(defaultPath: string): Promise<string | null> {
  if (isTauri()) {
    const result = await save({ defaultPath });
    return typeof result === 'string' ? result : null;
  }
  return window.prompt('请输入保存路径：', defaultPath);
}

export const Api = {
  profile: () => api<BusinessProfile>('get_profile'),
  saveProfile: (draft: Omit<BusinessProfile, 'id'>) => api<boolean>('save_profile', { draft }),
  dashboard: () => api<DashboardSummary>('get_dashboard'),
  tasks: () => api<Task[]>('list_tasks'),
  completeTask: (id: string) => api<boolean>('complete_task', { id }),
  transactions: () => api<Transaction[]>('list_transactions'),
  addTransaction: (draft: Omit<Transaction, 'id'>) => api<boolean>('add_transaction', { draft }),
  contracts: () => api<Contract[]>('list_contracts'),
  saveContract: (draft: Omit<Contract, 'id'>) => api<boolean>('save_contract', { draft }),
  invoices: () => api<Invoice[]>('list_invoices'),
  saveInvoice: (draft: Omit<Invoice, 'id'>) => api<boolean>('save_invoice', { draft }),
  attachments: (documentType?: string) => api<FileAttachment[]>('list_attachments', { documentType }),
  uploadAttachment: (sourcePath: string, documentType: string, linkedEntityType?: string | null, linkedEntityId?: string | null) => api<UploadAttachmentResult>('upload_attachment', { sourcePath, documentType, linkedEntityType, linkedEntityId }),
  ocrDrafts: () => api<InvoiceOcrDraft[]>('list_invoice_ocr_drafts'),
  confirmOcrDraft: (ocrDraftId: string, invoice: Omit<Invoice, 'id'>) => api<boolean>('confirm_invoice_ocr_draft', { ocrDraftId, invoice }),
  importBankStatement: (sourcePath: string) => api<BankImportPreview>('import_bank_statement', { sourcePath }),
  commitBankImport: (importId: string, selectedRowIds: string[]) => api<BankImportCommitResult>('commit_bank_import', { request: { importId, selectedRowIds } }),
  runAutoMatch: () => api<MatchSuggestion[]>('run_auto_match'),
  matchSuggestions: () => api<MatchSuggestion[]>('list_match_suggestions'),
  quarterlyTaxPackage: (year: number, quarter: number) => api<QuarterlyTaxPackage>('generate_quarterly_tax_package', { year, quarter }),
  annualReport: (year: number) => api<AnnualReportDraft>('generate_annual_report', { year }),
  reminders: (daysBefore = 7) => api<ReminderItem[]>('list_due_reminders', { daysBefore }),
  addReminderTask: (title: string, module: string, dueDate: string, priority: string, notes?: string | null) => api<boolean>('add_reminder_task', { title, module, dueDate, priority, notes }),
  exportBackup: (targetPath: string) => api<string>('export_backup', { targetPath }),
  importBackup: (sourcePath: string) => api<boolean>('import_backup', { sourcePath }),
  exportEncryptedBackup: (targetPath: string, password: string) => api<string>('export_encrypted_backup', { targetPath, password }),
  importEncryptedBackup: (sourcePath: string, password: string) => api<boolean>('import_encrypted_backup', { sourcePath, password }),

  ensureDefaultAccounts: () => api<Account[]>('ensure_default_accounts'),
  accounts: () => api<Account[]>('list_accounts'),
  generateVouchers: (period?: string) => api<Voucher[]>('generate_vouchers_from_sources', { period }),
  vouchers: (period?: string) => api<Voucher[]>('list_vouchers', { period }),
  postVoucher: (id: string) => api<boolean>('post_voucher', { id }),
  monthEndChecks: (period: string) => api<MonthEndCheck[]>('run_month_end_checks', { period }),
  closePeriod: (period: string) => api<boolean>('close_period', { period }),
  financialReport: (period: string) => api<FinancialReport>('generate_financial_report', { period }),
  reconciliationSummary: (period: string) => api<ReconciliationSummary>('generate_reconciliation_summary', { period }),
  buildTaxCalendar: (year: number) => api<TaxCalendarItem[]>('build_tax_calendar', { year }),
  taxCalendar: (year?: number) => api<TaxCalendarItem[]>('list_tax_calendar', { year }),
  taxRiskChecks: (period: string) => api<TaxRiskCheck[]>('run_tax_risk_checks', { period }),
  professionalHealth: () => api<ProfessionalHealthSummary>('get_professional_health'),
  taxIntegrationOptions: () => api<TaxIntegrationOption[]>('list_tax_integration_options'),
  taxIntegrationReadiness: () => api<TaxIntegrationReadiness>('evaluate_tax_integration_readiness'),
  taxSubmissionBundle: (year: number, quarter: number, mode: TaxIntegrationMode) => api<TaxSubmissionBundle>('build_tax_submission_bundle', { year, quarter, mode }),
  openOfficial: async (url: string) => {
    if (isTauri()) return openUrl(url);
    window.open(url, '_blank', 'noopener,noreferrer');
  },
};
