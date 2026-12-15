import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyAction, bankInterestIncomeMinor, calculateAnnualPit, calculateTax, createEmptyState, deriveReport, validateState, voucherBusinessPurpose } from '../src/core';
import type { PlatformAction, PlatformState, Transaction } from '../src/core/types';
import { decodeBackup, encodeBackup } from '../src/platform/backup';
import { financialReportCsv } from '../src/platform/exports';
import { transactionRows } from '../src/platform/imports';
import { profitReportRows } from '../src/platform/report-presentation';
import { Transactions } from '../src/workspace/Transactions';
import { Accounting } from '../src/workspace/Accounting';
import type { PageProps } from '../src/workspace/types';
import { bookContext, fillPitTemplate, validatePitPayload } from '../server/forms.mjs';

const AT = '2026-12-15T03:00:00.000Z';
const act = (state: PlatformState, action: PlatformAction) => applyAction(state, action, { at: AT, actor: '银行结息回归测试' });
function fixture() {
  return act(createEmptyState({ at: AT }), { type: 'save_profile', profile: { name: '虚构银行结息测试主体', creditCode: '000000000000000000',
    operatorName: '测试人员', accountingStart: '2026-01', registrationDate: '2026-01-01', taxPeriod: 'monthly', collectionMethod: 'accounting',
    taxIdentityConfirmed: true, taxAdjustmentYear: 2026, ownerDeductionElection: 'comprehensive', deductionsConfirmed: true } });
}
function interest(state = fixture(), transaction: Partial<Transaction> = {}) {
  return act(state, { type: 'save_transaction', transaction: { date: '2026-11-05', kind: 'bank_interest', amountMinor: 93,
    counterparty: '虚构测试银行', description: '经营账户普通存款结息', bankReference: 'TEST-INTEREST-001', reconciled: true, ...transaction } });
}
function post(state: PlatformState, period = '2026-11') {
  state = act(state, { type: 'generate_vouchers', period });
  for (const voucher of state.vouchers.filter(item => item.status === 'draft')) {
    state = act(state, { type: 'review_voucher', id: voucher.id }); state = act(state, { type: 'post_voucher', id: voucher.id });
  }
  return state;
}
function settle(state: PlatformState, period = '2026-11') {
  if (calculateTax(state, period).adjustmentRequired) state = post(act(state, { type: 'generate_tax_adjustment', period }), period);
  return state;
}

test('0.93 deposit interest is recognized only after posting, credits financial expense, and never enters VAT sales', () => {
  let state = interest();
  assert.equal(calculateTax(state, '2026-11').pitRevenueMinor, 0);
  assert(calculateTax(state, '2026-11').blockers.some(item => item.code === 'YTD_TRANSACTION_MISSING'));
  state = post(state);
  const voucher = state.vouchers.find(item => item.sourceType === 'transaction')!;
  assert.deepEqual(voucher.lines.map(({ accountCode, debitMinor, creditMinor }) => ({ accountCode, debitMinor, creditMinor })), [
    { accountCode: '1002', debitMinor: 93, creditMinor: 0 }, { accountCode: '5603', debitMinor: 0, creditMinor: 93 },
  ]);
  const report = deriveReport(state, '2026-11'), tax = calculateTax(state, '2026-11');
  assert.equal(report.cashBalanceMinor, 93); assert.equal(report.revenueMinor, 0); assert.equal(report.expenseMinor, -93);
  assert.equal(report.profitMinor, 93); assert.equal(report.balanceDifferenceMinor, 0); assert.equal(report.cashFlows.operating.inMinor, 93);
  assert.equal(tax.salesMinor, 0); assert.equal(tax.vatMinor, 0); assert.equal(tax.exemptSalesMinor, 0);
  assert.equal(tax.ytdBankInterestMinor, 93); assert.equal(tax.ytdRevenueMinor, 0); assert.equal(tax.ytdExpenseMinor, -93);
  assert.equal(tax.pitRevenueMinor, 93); assert.equal(tax.pitExpenseMinor, 0); assert.equal(tax.taxableIncomeMinor, 93);
  assert.equal(tax.pitBeforeReliefMinor, 5); assert.equal(tax.pitReliefMinor, 3); assert.equal(tax.pitMinor, 2);
  const values = new Map(profitReportRows(state, report).map(row => [row.label.trim(), row.value]));
  assert.equal(values.get('营业收入'), 0); assert.equal(values.get('财务费用'), -93); assert.equal(values.get('三、本期利润'), 93);
  const csv = financialReportCsv(state, 'profit', '2026-11');
  assert(csv.includes("\"　财务费用\",\"'-0.93\"")); assert(csv.includes('"　营业收入","0.00"')); assert(csv.includes('"三、本期利润","0.93"'));
});

test('generated deposit-interest vouchers show an incoming interest explanation in the list and shared detail helper', () => {
  const state = act(interest(), { type: 'generate_vouchers', period: '2026-11' });
  const voucher = state.vouchers.find(item => item.sourceType === 'transaction')!;
  const props = { state, services: {}, onAction: async () => {}, busy: false, notify: () => {}, period: '2026-11',
    setPeriod: () => {}, navigate: () => {} } as unknown as PageProps;
  const html = renderToStaticMarkup(createElement(Accounting, props));
  assert(html.includes('银行存款结息，冲减财务费用'));
  assert(!html.includes('付款并确认成本费用'));
  assert.equal(voucherBusinessPurpose(state, voucher), '银行存款结息，冲减财务费用');
});

test('PIT presentation restores gross finance costs without adding interest to net income twice', () => {
  let state = interest();
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-11-04', kind: 'business_expense', amountMinor: 100,
    counterparty: '虚构测试银行', category: '财务费用', description: '账户手续费', reconciled: true } });
  state = post(state);
  const tax = calculateTax(state, '2026-11');
  assert.equal(tax.ytdExpenseMinor, 7); assert.equal(tax.pitRevenueMinor, 93); assert.equal(tax.pitExpenseMinor, 100);
  assert.equal(tax.taxableIncomeMinor, 0); assert.equal(deriveReport(state, '2026-11').profitMinor, -7);
  assert.equal(calculateAnnualPit(state, '2026').pitRevenueMinor, 93); assert.equal(calculateAnnualPit(state, '2026').pitExpenseMinor, 100);
});

test('other credits to financial expenses are not automatically reclassified as deposit interest', () => {
  let state = interest();
  state = act(state, { type: 'save_voucher', voucher: { date: '2026-11-06', summary: '测试其他财务费用更正，并非存款结息', lines: [
    { accountCode: '1002', debitMinor: 50, creditMinor: 0, description: '测试其他资金调整' },
    { accountCode: '5603', debitMinor: 0, creditMinor: 50, description: '测试非结息费用更正' },
  ] } });
  state = post(state); const tax = calculateTax(state, '2026-11');
  assert.equal(tax.ytdExpenseMinor, -143); assert.equal(bankInterestIncomeMinor(state, '2026'), 93);
  assert.equal(tax.ytdBankInterestMinor, 93); assert.equal(tax.pitRevenueMinor, 93); assert.equal(tax.pitExpenseMinor, -50);
});

test('bank deposit interest does not move an almost-threshold business into VAT taxation', () => {
  let state = interest();
  state = act(state, { type: 'save_invoice', invoice: { number: 'TEST-THRESHOLD', date: '2026-11-01', direction: 'sales',
    counterparty: '虚构客户', netMinor: 9_999_999, taxMinor: 100_000, grossMinor: 10_099_999 } });
  state = act(state, { type: 'confirm_invoice', id: state.invoices[0].id }); state = post(state);
  const tax = calculateTax(state, '2026-11');
  assert.equal(tax.salesMinor, 9_999_999); assert.equal(tax.belowThreshold, true); assert.equal(tax.vatMinor, 0);
  assert.equal(tax.ytdBankInterestMinor, 93);
});

test('bank interest is excluded from invoice, contract and tax links on save and backup validation', () => {
  for (const bad of [{ invoiceId: 'missing' }, { contractId: 'missing' }, { filingId: 'missing' }, { apiJobId: 'missing' }, { filingEvidenceId: 'missing' }]) {
    assert.throws(() => interest(fixture(), bad), { code: 'BANK_INTEREST_LINK' });
    const restored = interest(); Object.assign(restored.transactions[0], bad); assert.throws(() => validateState(restored));
  }
  const state = interest(), snapshot = structuredClone(state);
  assert.throws(() => interest(state), { code: 'DUPLICATE_BANK_REFERENCE' }); assert.deepEqual(state, snapshot);
  for (const taxTreatment of ['standard_1', 'standard_3', 'exempt', 'special_case'] as const) {
    const tax = calculateTax(post(interest(fixture(), { taxTreatment })), '2026-11');
    assert.equal(tax.salesMinor, 0); assert.equal(tax.vatMinor, 0); assert.equal(tax.taxableIncomeMinor, 93);
  }
});

test('dated reversals and reversal corrections restore both PIT columns and keep prior-month reports intact', () => {
  let state = post(interest()); const original = state.vouchers[0], immutable = structuredClone(original);
  state = act(state, { type: 'reverse_voucher', id: original.id, date: '2026-12-05', reason: '测试结息冲销' });
  assert.equal(bankInterestIncomeMinor(state, '2026'), 93, 'a draft reversal has no accounting effect');
  const reversal = state.vouchers.at(-1)!; state = post(state, '2026-12');
  assert.equal(bankInterestIncomeMinor(state, '2026-11'), 93); assert.equal(bankInterestIncomeMinor(state, '2026-12'), -93);
  assert.equal(bankInterestIncomeMinor(state, '2026'), 0);
  for (const tax of [calculateTax(state, '2026-12'), calculateAnnualPit(state, '2026')]) {
    assert.equal(tax.ytdBankInterestMinor, 0); assert.equal(tax.pitRevenueMinor, 0); assert.equal(tax.pitExpenseMinor, 0); assert.equal(tax.taxableIncomeMinor, 0);
  }
  assert.equal(deriveReport(state, '2026-11').profitMinor, 93); assert.equal(deriveReport(state, '2026-12').profitMinor, -93);
  state = act(state, { type: 'reverse_voucher', id: reversal.id, date: '2026-12-06', reason: '测试恢复正确结息' }); state = post(state, '2026-12');
  assert.equal(bankInterestIncomeMinor(state, '2026'), 93); assert.equal(calculateTax(state, '2026-12').taxableIncomeMinor, 93);
  assert.deepEqual(state.vouchers.find(item => item.id === original.id), immutable);
});

test('closing and reopening do not reclassify bank interest twice or change original vouchers', () => {
  let state = settle(post(interest())); const original = structuredClone(state.vouchers[0]);
  for (const phase of ['open', 'closed', 'reopened']) {
    if (phase === 'closed') state = act(state, { type: 'close_period', period: '2026-11' });
    if (phase === 'reopened') state = act(state, { type: 'reopen_period', period: '2026-11', reason: '测试结息报表稳定性' });
    const tax = calculateTax(state, '2026-11');
    assert.equal(tax.ytdBankInterestMinor, 93); assert.equal(tax.pitRevenueMinor, 93); assert.equal(tax.pitExpenseMinor, 0);
    assert.equal(deriveReport(state, '2026-11').profitMinor, 93); assert.deepEqual(state.vouchers[0], original);
  }
});

test('imports accept explicit operating-account deposit interest, but never infer it from generic interest or a memo', () => {
  const headers = ['日期', '业务类型', '金额', '交易对象', '摘要', '流水号'];
  for (const type of ['银行存款利息收入', '银行存款结息', '经营账户存款结息', 'bank_interest']) {
    const preview = transactionRows([headers, ['2026-11-05', type, '0.93', '虚构测试银行', '', `TEST-${type}`]], 'TEST-HASH');
    assert.equal(preview.rows[0].kind, 'bank_interest'); assert.equal(preview.rows[0].amountMinor, 93);
    assert(preview.warnings.some(item => item.includes('经营账户')));
    let state = act(fixture(), { type: 'import_transactions', transactions: preview.rows });
    state = act(state, { type: 'reconcile_transaction', id: state.transactions[0].id, reconciled: true });
    assert.equal(calculateTax(post(state), '2026-11').taxableIncomeMinor, 93);
  }
  for (const type of ['利息', '利息收入', '存款利息', '银行利息', '结息', '结息收入', '理财收益', '个人储蓄利息', '收入', '']) {
    const preview = transactionRows([headers, ['2026-11-05', type, '0.93', '虚构测试银行', '银行存款结息', 'TEST-AMBIGUOUS']], 'TEST-HASH');
    assert.equal(preview.rows[0].kind, 'unclassified');
    assert.throws(() => post(act(fixture(), { type: 'import_transactions', transactions: preview.rows })), { code: 'UNCLASSIFIED_TRANSACTION' });
  }
  assert.throws(() => transactionRows([headers, ['2026-11-05', '银行存款利息收入', '-0.93', '虚构测试银行', '', 'TEST-OUT']], 'TEST-HASH'), /方向/);
});

test('a four-fen cumulative surplus remains exact in monthly, quarterly and annual calculations without reducing other taxes', () => {
  let state = settle(post(interest())); const liability = calculateTax(state, '2026-11').pitMinor;
  state = act(state, { type: 'save_profile', profile: { pitPrepaidMinor: liability + 4 } });
  const snapshot = structuredClone(state);
  for (const tax of [calculateTax(state, '2026-11'), calculateTax(state, '2026-12'), calculateAnnualPit(state, '2026'),
    calculateTax({ ...state, profile: { ...state.profile, taxPeriod: 'quarterly' } }, '2026-Q4')]) {
    assert.equal(tax.pitDueMinor, 0); assert.equal(tax.pitOverpaidMinor, 4);
    assert.equal(tax.lines.find(item => item.code === 'PIT-TOTAL')?.valueMinor, liability);
    assert.equal(tax.lines.find(item => item.code === 'PIT-PREPAID')?.valueMinor, liability + 4);
    assert.equal(tax.lines.find(item => item.code === 'PIT-OVERPAID')?.valueMinor, 4);
    assert.equal(tax.totalDueMinor, tax.vatMinor + tax.surchargeMinor + tax.stampMinor);
    assert(tax.warnings.some(item => item.code === 'PIT_OVERPAID'));
  }
  assert.deepEqual(state, snapshot, 'calculations do not invent a refund, alter a receipt or mutate the bank');
  assert.equal(calculateTax(state, '2027-01').pitPrepaidMinor, 0, 'another tax year never inherits the confirmed amount');
});

test('v9 backup preserves interest and restores older snapshots without the optional PIT presentation fields', async () => {
  let state = settle(post(interest())); state = act(state, { type: 'generate_filing', period: '2026-11' });
  const restored = await decodeBackup(await encodeBackup({ schema: 'indiebiz.backup.v9', createdAt: AT, state, blobs: [] }));
  validateState(restored.state); assert.equal(restored.state.transactions[0].kind, 'bank_interest');
  assert.equal(restored.state.filings[0].calculation.ytdBankInterestMinor, 93);
  let old = act(fixture(), { type: 'generate_filing', period: '2026-11' });
  delete old.filings[0].calculation.ytdBankInterestMinor; delete old.filings[0].calculation.pitRevenueMinor; delete old.filings[0].calculation.pitExpenseMinor;
  old = (await decodeBackup(await encodeBackup({ schema: 'indiebiz.backup.v9', createdAt: AT, state: old, blobs: [] }))).state;
  validateState(old); assert.equal(old.filings[0].calculation.pitRevenueMinor, undefined);
  assert.equal(calculateTax(old, '2026-11').pitRevenueMinor, 0);
});

test('transaction form exposes deposit interest as an inflow and hides VAT sales and invoice fields for that type', () => {
  const state = interest(); const props = { state, services: {}, onAction: async () => {}, busy: false, notify: () => {}, period: '2026-11',
    setPeriod: () => {}, navigate: () => {}, transactionEntry: { draft: { kind: 'bank_interest', amountMinor: 93 }, notice: '' } } as unknown as PageProps;
  const html = renderToStaticMarkup(createElement(Transactions, props));
  assert(html.includes('银行存款利息收入')); assert(html.includes('经营账户普通存款结息') || html.includes('普通存款结息'));
  assert(html.includes('+')); assert(html.includes('0.93')); assert(html.includes('不计入增值税销售额'));
  assert(!html.includes('name="taxTreatment"')); assert(!html.includes('name="invoiceId"')); assert(!html.includes('name="contractId"'));
});

function pitForm(state: PlatformState) {
  state = settle(state); state = act(state, { type: 'generate_filing', period: '2026-11' });
  state = act(state, { type: 'review_filing', id: state.filings.at(-1)!.id });
  const config = { taxpayerId: state.profile.creditCode, taxpayerName: state.profile.name, tenantId: 'TEST-ORG', accountId: 'TEST-ACCOUNT',
    pitDeductionElection: 'comprehensive', pitDeductionCode: '2' };
  const context = bookContext({ book: state, filingId: state.filings.at(-1)!.id, taxKind: 'pit_business_a' }, config, new Date(AT));
  const person = { xm: state.profile.operatorName, zzlx: '居民身份证', zzhm: 'SYNTHETIC-TEST-ONLY' };
  const identity = { zsfs: '查账征收', kyrq: '20260101', tzzxxlb: [person] };
  // Synthetic approved-shape fixture; not a real provider initialization or live submission.
  const template = { yjns: { yjnssb: { zsfs: '1', mbyqndks: 0, tzzxxlb: [{ ...person, fpbl: '1', sfjcfy: '2' }] } } };
  const payload = fillPitTemplate(context, template, identity, config);
  return { context, template, identity, config, payload };
}

test('PIT A-form maps bank interest to gross income and restored costs, not a negative finance-cost shortcut', () => {
  const form = pitForm(post(interest()));
  assert.equal(form.payload.yjns.yjnssb.srze, 0.93); assert.equal(form.payload.yjns.yjnssb.cbfy, 0);
  assert.doesNotThrow(() => validatePitPayload(form.payload, form.context, form.identity, form.config));
  const incorrect = structuredClone(form.payload); incorrect.yjns.yjnssb.srze = 0; incorrect.yjns.yjnssb.cbfy = -0.93;
  assert.throws(() => validatePitPayload(incorrect, form.context, form.identity, form.config), { code: 'FORM_MISMATCH' });
  let reversed = post(interest()); reversed = act(reversed, { type: 'reverse_voucher', id: reversed.vouchers[0].id, date: '2026-11-06', reason: '同月测试冲销' });
  const zero = pitForm(post(reversed));
  assert.equal(zero.payload.yjns.yjnssb.srze, 0); assert.equal(zero.payload.yjns.yjnssb.cbfy, 0);
  assert.doesNotThrow(() => validatePitPayload(zero.payload, zero.context, zero.identity, zero.config));
});

test('PIT form compatibility falls back for old v9 calculations and still requires official review for a four-fen refund', () => {
  const legacy = pitForm(fixture());
  delete legacy.context.calculation.pitRevenueMinor; delete legacy.context.calculation.pitExpenseMinor; delete legacy.context.calculation.ytdBankInterestMinor;
  const filled = fillPitTemplate(legacy.context, legacy.template, legacy.identity, legacy.config);
  assert.doesNotThrow(() => validatePitPayload(filled, legacy.context, legacy.identity, legacy.config));
  let overpaid = settle(post(interest()));
  overpaid = act(overpaid, { type: 'save_profile', profile: { pitPrepaidMinor: calculateTax(overpaid, '2026-11').pitMinor + 4 } });
  const form = pitForm(overpaid); form.payload.yjns.yjnssb.tzzxxlb[0].ybtse = -0.04;
  assert.throws(() => validatePitPayload(form.payload, form.context, form.identity, form.config), { code: 'REFUND_REQUIRES_REVIEW' });
  assert.equal(form.context.calculation.pitOverpaidMinor, 4);
});
