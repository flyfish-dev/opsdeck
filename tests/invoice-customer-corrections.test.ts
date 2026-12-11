import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, calculateTax, createEmptyState, deriveReport, invoiceRemovalBlockReason, matchingUnlinkedInvoices, validateState, voucherBusinessPurpose } from '../src/core';
import type { Invoice, PlatformAction, PlatformState } from '../src/core/types';

const AT = '2026-12-11T10:00:00.000Z';
const act = (state: PlatformState, action: PlatformAction) => applyAction(state, action, { at: AT, actor: '合成场景验证' });
function fixture(): PlatformState {
  return act(createEmptyState({ at: AT }), { type: 'save_profile', profile: {
    name: '虚构教程工作室', creditCode: '000000000000000000', operatorName: '示例经营者', accountingStart: '2026-01',
    registrationDate: '2026-01-01', collectionMethod: 'accounting', taxpayerType: 'small_scale', taxPeriod: 'monthly',
    taxIdentityConfirmed: true, deductionsConfirmed: true, ownerDeductionElection: 'comprehensive',
  } });
}
function invoice(state: PlatformState, values: Partial<Invoice> = {}): PlatformState {
  state = act(state, { type: 'save_invoice', invoice: {
    number: `DEMO-INV-${state.invoices.length + 1}`, date: '2026-12-01', recognitionDate: '2026-12-01',
    direction: 'sales', counterparty: '虚构客户甲', netMinor: 396040, taxMinor: 3960, grossMinor: 400000,
    taxTreatment: 'standard_1', ...values,
  } });
  return act(state, { type: 'confirm_invoice', id: state.invoices.at(-1)!.id });
}
function postAll(state: PlatformState): PlatformState {
  state = act(state, { type: 'generate_vouchers', period: '2026-12' });
  for (const voucher of state.vouchers.filter(item => item.status === 'draft')) {
    state = act(state, { type: 'review_voucher', id: voucher.id });
    state = act(state, { type: 'post_voucher', id: voucher.id });
  }
  return state;
}
function duplicateRevenueFixture(): PlatformState {
  let state = invoice(fixture());
  state = invoice(state, { counterparty: '虚构客户乙', netMinor: 494950, taxMinor: 4950, grossMinor: 499900 });
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-12-02', kind: 'business_income', amountMinor: 400000, counterparty: '虚构客户甲', reconciled: true } });
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-12-02', kind: 'business_income', amountMinor: 499900, counterparty: '虚构客户乙', invoiceId: state.invoices[1].id, reconciled: true } });
  return postAll(state);
}
function correction(state: PlatformState, extra: Partial<Extract<PlatformAction, { type: 'link_transaction_invoice' }>> = {}): PlatformState {
  return act(state, { type: 'link_transaction_invoice', id: state.transactions[0].id, invoiceId: state.invoices[0].id, date: '2026-12-03', reason: '核实为同一笔已开票收款，补充遗漏关联', ...extra });
}

test('confirmed mistaken red then blue records move to a recoverable local recycle bin', () => {
  let state = invoice(fixture()); const blueId = state.invoices[0].id;
  state = invoice(state, { number: 'DEMO-RED', redOf: blueId }); const redId = state.invoices[1].id;
  state = act(state, { type: 'generate_vouchers', period: '2026-12' });
  assert.throws(() => act(state, { type: 'delete_invoice', id: blueId, reason: '进项误录为销项' }), { code: 'INVALID_RED_INVOICE' });
  assert.match(invoiceRemovalBlockReason(state, state.invoices[0]), /红字/);
  state = act(state, { type: 'delete_invoice', id: redId, reason: '误将本地录入纠错当成真实红字票' });
  state = act(state, { type: 'delete_invoice', id: blueId, reason: '进项误录为销项' });
  assert.equal(state.vouchers.length, 0); assert.equal(state.invoices.length, 2);
  assert(state.invoices.every(item => item.deletedAt && item.status === 'void'));
  assert.equal(calculateTax(state, '2026-12').salesMinor, 0);
  assert.throws(() => act(state, { type: 'restore_invoice', id: redId }), { code: 'INVALID_RED_INVOICE' });
  state = act(state, { type: 'restore_invoice', id: blueId });
  assert.equal(state.invoices[0].status, 'draft'); assert.equal(state.invoices[0].verification, 'pending');
  assert.equal(state.invoices[0].deletedAt, undefined); assert.equal(state.invoices[0].number, 'DEMO-INV-1');
  state = act(state, { type: 'confirm_invoice', id: blueId });
  state = act(state, { type: 'restore_invoice', id: redId });
  assert.equal(state.invoices[1].status, 'draft');
  assert.equal(state.auditLog.filter(item => item.action === 'delete_invoice').length, 2);
  assert.doesNotThrow(() => validateState(JSON.parse(JSON.stringify(state))), 'v9 backup preserves reversible deletion metadata');
});

test('cross-direction duplicate prevention leaves existing legacy duplicates loadable and correctable', () => {
  let state = invoice(fixture()); const wrong = structuredClone(state.invoices[0]);
  assert.throws(() => invoice(state, { number: wrong.number, direction: 'purchase', purchaseAccountCode: '5602' }), { code: 'DUPLICATE_INVOICE' });
  state.invoices.push({ ...wrong, id: 'legacy-correct-purchase', direction: 'purchase', purchaseAccountCode: '5602' });
  assert.doesNotThrow(() => validateState(state), 'a formerly allowed duplicate cannot make the customer book unreadable');
  state = act(state, { type: 'delete_invoice', id: wrong.id, reason: '旧版本同票误录了销项方向' });
  assert.doesNotThrow(() => validateState(state));
  assert.throws(() => act(state, { type: 'restore_invoice', id: wrong.id }), { code: 'DUPLICATE_INVOICE' });
  assert.equal(state.invoices.find(item => item.id === 'legacy-correct-purchase')!.status, 'confirmed');
});

test('local deletion protects reviewed, posted, closed, paid-linked and filed records atomically', () => {
  const base = invoice(fixture()), id = base.invoices[0].id;
  assert.throws(() => act(base, { type: 'delete_invoice', id, reason: '' }), { code: 'REASON_REQUIRED' });
  let state = act(base, { type: 'generate_vouchers', period: '2026-12' });
  state = act(state, { type: 'review_voucher', id: state.vouchers[0].id });
  assert.throws(() => act(state, { type: 'delete_invoice', id, reason: '误录本地资料' }), { code: 'SOURCE_LOCKED' });
  state = act(state, { type: 'post_voucher', id: state.vouchers[0].id }); const posted = structuredClone(state);
  assert.throws(() => act(state, { type: 'delete_invoice', id, reason: '误录本地资料' }), { code: 'SOURCE_LOCKED' }); assert.deepEqual(state, posted);
  const closed = structuredClone(base); closed.periods.push({ period: '2026-12', status: 'closed', closedAt: AT, closedBy: '测试', note: '' });
  assert.throws(() => act(closed, { type: 'delete_invoice', id, reason: '误录本地资料' }), { code: 'PERIOD_CLOSED' });
  const linked = act(base, { type: 'save_transaction', transaction: { date: '2026-12-02', kind: 'business_income', amountMinor: 1000, counterparty: '虚构客户甲', invoiceId: id } });
  assert.throws(() => act(linked, { type: 'delete_invoice', id, reason: '误录本地资料' }), { code: 'INVOICE_HAS_PAYMENTS' });
  const filed = act(base, { type: 'generate_filing', period: '2026-12' }); filed.filings[0].status = 'submitted';
  assert.throws(() => act(filed, { type: 'delete_invoice', id, reason: '误录本地资料' }), { code: 'FILED_HISTORY_LOCKED' });
});

test('deleting a local mistake preserves originals and permits re-entry under the correct direction', () => {
  let state = fixture();
  state = act(state, { type: 'add_attachment', attachment: { id: 'demo-original', name: '虚构发票.txt', size: 4, mime: 'text/plain', sha256: 'a'.repeat(64), createdAt: AT } });
  state = invoice(state, { attachmentIds: ['demo-original'] }); const id = state.invoices[0].id;
  state = act(state, { type: 'delete_invoice', id, reason: '采购发票误录成了销项' });
  state = invoice(state, { number: state.invoices[0].number, direction: 'purchase', purchaseAccountCode: '5602', attachmentIds: ['demo-original'] });
  assert.equal(state.attachments.length, 1); assert.deepEqual(state.invoices[0].attachmentIds, ['demo-original']);
  assert.equal(state.invoices[1].direction, 'purchase'); assert.equal(state.invoices[1].status, 'confirmed');
  assert.throws(() => act(state, { type: 'remove_attachment', id: 'demo-original' }), /关联/);
});

test('later cumulative business-income filings protect earlier same-year local records', () => {
  const state = invoice(fixture(), { date: '2026-02-01', recognitionDate: '2026-02-01' });
  const filed = act(state, { type: 'generate_filing', period: '2026-Q3' }); filed.filings[0].status = 'submitted';
  assert.throws(() => act(filed, { type: 'delete_invoice', id: state.invoices[0].id, reason: '早期本地误录尝试删除' }), { code: 'FILED_HISTORY_LOCKED' });
  const later = invoice(fixture(), { date: '2026-12-01', recognitionDate: '2026-12-01' });
  const earlierFiling = act(later, { type: 'generate_filing', period: '2026-Q3' }); earlierFiling.filings[0].status = 'submitted';
  assert.equal(invoiceRemovalBlockReason(earlierFiling, earlierFiling.invoices[0]), '', 'a later business period is not retroactively covered by an earlier cumulative filing');
});

test('reproduces unlinked 4000 plus linked 4999 and corrects only duplicate revenue after review and posting', () => {
  let state = duplicateRevenueFixture(); const original = structuredClone(state.vouchers), before = deriveReport(state, '2026-12');
  assert.equal(state.vouchers.find(v => v.sourceType === 'transaction' && v.sourceId === state.transactions[0].id)!.lines.length, 3);
  assert.equal(state.vouchers.find(v => v.sourceType === 'transaction' && v.sourceId === state.transactions[1].id)!.lines.length, 2);
  assert.equal(before.trialBalance.reduce((sum, line) => sum + line.debitMinor, 0), 1799800);
  assert.equal(before.revenueMinor, 1287030); assert.equal(before.cashBalanceMinor, 899900);
  assert.deepEqual(matchingUnlinkedInvoices(state, state.transactions[0]).map(item => item.id), [state.invoices[0].id]);
  state = correction(state); const adjustment = state.vouchers.at(-1)!;
  assert.equal(adjustment.sourceType, 'settlement_adjustment'); assert(!adjustment.lines.some(line => line.accountCode === '1002'));
  assert.equal(state.transactions[0].invoiceId, '', 'preparation does not rewrite an established link');
  assert.equal(deriveReport(state, '2026-12').revenueMinor, before.revenueMinor, 'draft is excluded from real accounts');
  state = act(state, { type: 'review_voucher', id: adjustment.id });
  assert.equal(state.transactions[0].invoiceId, '');
  state = act(state, { type: 'post_voucher', id: adjustment.id });
  const after = deriveReport(state, '2026-12');
  assert.equal(after.revenueMinor, 890990); assert.equal(after.receivableMinor, 0); assert.equal(after.cashBalanceMinor, before.cashBalanceMinor);
  assert.equal(after.balanceDifferenceMinor, 0); assert.equal(calculateTax(state, '2026-12').salesMinor, 890990);
  assert.equal(state.transactions[0].invoiceId, state.invoices[0].id);
  assert.deepEqual(state.vouchers.slice(0, 4), original, 'all original posted vouchers remain byte-for-byte unchanged');
  assert.throws(() => correction(state), { code: 'SETTLEMENT_EXISTS' });
  const regenerated = act(state, { type: 'generate_vouchers', period: '2026-12' }); assert.equal(regenerated.vouchers.length, 5);
  assert.match(voucherBusinessPurpose(state, adjustment), /不动银行余额/);
  assert.doesNotThrow(() => validateState(JSON.parse(JSON.stringify(state))));
});

test('already correctly linked invoice and collection produce one revenue with two distinct vouchers', () => {
  let state = invoice(fixture());
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-12-02', kind: 'business_income', amountMinor: 400000, counterparty: '虚构客户甲', invoiceId: state.invoices[0].id, reconciled: true } });
  state = postAll(state);
  assert.equal(deriveReport(state, '2026-12').revenueMinor, 396040); assert.equal(deriveReport(state, '2026-12').cashBalanceMinor, 400000);
  assert.equal(state.vouchers.length, 2);
  assert.throws(() => correction(state), { code: 'SETTLEMENT_SOURCE_CHANGED' });
});

test('unposted collection linking withdraws its old draft before regeneration', () => {
  let state = invoice(fixture());
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-12-02', kind: 'business_income', amountMinor: 400000, counterparty: '虚构客户甲' } });
  state = act(state, { type: 'generate_vouchers', period: '2026-12' });
  assert.equal(state.vouchers.find(v => v.sourceType === 'transaction')!.lines.length, 3);
  state = act(state, { type: 'generate_filing', period: '2026-12' }); const originalRevision = state.financialRevision;
  state = correction(state); assert(!state.vouchers.some(v => v.sourceType === 'transaction'));
  assert.equal(state.financialRevision, originalRevision + 1, 'linking is a financial change even when its implementation reuses save_transaction');
  assert(state.filings[0].sourceRevision < state.financialRevision, 'existing draft calculation must become stale');
  assert.throws(() => act(state, { type: 'review_filing', id: state.filings[0].id }), { code: 'STALE_FILING' });
  state = postAll(state); assert.equal(state.vouchers.find(v => v.sourceType === 'transaction')!.lines.length, 2);
  assert.equal(deriveReport(state, '2026-12').revenueMinor, 396040);
});

test('legacy linked transaction with old unlinked posted lines is detected and corrected without rewriting history', () => {
  let state = duplicateRevenueFixture(); state.transactions[0].invoiceId = state.invoices[0].id;
  assert.doesNotThrow(() => validateState(state), 'historical mismatch remains loadable for correction');
  const original = structuredClone(state.vouchers);
  state = correction(state); const correctionId = state.vouchers.at(-1)!.id;
  state = act(state, { type: 'review_voucher', id: correctionId }); state = act(state, { type: 'post_voucher', id: correctionId });
  assert.equal(deriveReport(state, '2026-12').revenueMinor, 890990);
  assert.equal(deriveReport(state, '2026-12').cashBalanceMinor, 899900);
  assert.equal(calculateTax(state, '2026-12').salesMinor, 890990);
  assert.deepEqual(state.vouchers.slice(0, 4), original);
});

test('purchase duplication is corrected to payable settlement without a second bank payment', () => {
  let state = invoice(fixture(), { direction: 'purchase', purchaseAccountCode: '5401', netMinor: 200000, taxMinor: 26000, grossMinor: 226000 });
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-12-02', kind: 'business_expense', amountMinor: 226000, counterparty: '虚构客户甲', reconciled: true } });
  state = postAll(state); assert.equal(deriveReport(state, '2026-12').expenseMinor, 452000);
  state = correction(state); const correctionId = state.vouchers.at(-1)!.id;
  state = act(state, { type: 'review_voucher', id: correctionId }); state = act(state, { type: 'post_voucher', id: correctionId });
  const report = deriveReport(state, '2026-12'); assert.equal(report.expenseMinor, 226000); assert.equal(report.payableMinor, 0); assert.equal(report.cashBalanceMinor, -226000);
});

test('same-period reversal retains history and restores the former link atomically', () => {
  let state = correction(duplicateRevenueFixture()); const correctionId = state.vouchers.at(-1)!.id;
  state = act(state, { type: 'review_voucher', id: correctionId }); state = act(state, { type: 'post_voucher', id: correctionId });
  const originalTransactionVoucher = state.vouchers.find(v => v.sourceType === 'transaction' && v.sourceId === state.transactions[0].id)!;
  assert.throws(() => act(state, { type: 'reverse_voucher', id: originalTransactionVoucher.id, date: '2026-12-04', reason: '测试原凭证保护' }), { code: 'SETTLEMENT_EXISTS' });
  state = act(state, { type: 'reverse_voucher', id: correctionId, date: '2026-12-04', reason: '选择错误，保留记录后重新关联' });
  const reversalId = state.vouchers.at(-1)!.id; state = act(state, { type: 'review_voucher', id: reversalId }); state = act(state, { type: 'post_voucher', id: reversalId });
  assert.equal(state.transactions[0].invoiceId, ''); assert.equal(deriveReport(state, '2026-12').revenueMinor, 1287030); assert.equal(deriveReport(state, '2026-12').cashBalanceMinor, 899900);
  state = correction(state, { date: '2026-12-05' }); assert.equal(state.vouchers.at(-1)!.sourceType, 'settlement_adjustment');
  assert.doesNotThrow(() => validateState(state));
});

test('correction fails safely for closed/cross-period/filed/changed allocation or tampered voucher', () => {
  const state = duplicateRevenueFixture(), before = structuredClone(state);
  assert.throws(() => correction(state, { date: '2027-01-01' }), { code: 'SETTLEMENT_PERIOD' });
  assert.throws(() => correction(state, { date: '2026-12-01' }), { code: 'SETTLEMENT_PERIOD' });
  const closed = structuredClone(state); closed.periods.push({ period: '2026-12', status: 'closed', closedAt: AT, closedBy: '测试', note: '' });
  assert.throws(() => correction(closed), { code: 'PERIOD_CLOSED' });
  const filed = act(state, { type: 'generate_filing', period: '2026-12' }); filed.filings[0].status = 'archived';
  assert.throws(() => correction(filed), { code: 'FILED_HISTORY_LOCKED' });
  let pending = correction(state); const correctionId = pending.vouchers.at(-1)!.id;
  pending = act(pending, { type: 'save_transaction', transaction: { date: '2026-12-03', kind: 'business_income', amountMinor: 1000, counterparty: '另一笔测试资金', invoiceId: state.invoices[0].id } });
  assert.throws(() => act(pending, { type: 'review_voucher', id: correctionId }), { code: 'OVER_ALLOCATION' });
  const tampered = correction(state); tampered.vouchers.at(-1)!.lines[0].accountCode = '1002';
  assert.throws(() => validateState(tampered), { code: 'INVALID_SETTLEMENT' });
  assert.deepEqual(state, before);
});

test('withdrawing review unlocks an unposted mistaken invoice while preserving review evidence', () => {
  let state = invoice(fixture()); const invoiceId = state.invoices[0].id;
  state = act(state, { type: 'generate_vouchers', period: '2026-12' }); const voucherId = state.vouchers[0].id;
  state = act(state, { type: 'review_voucher', id: voucherId }); const reviewed = structuredClone(state.vouchers[0]);
  assert.throws(() => act(state, { type: 'delete_invoice', id: invoiceId, reason: '采购误录成销项待更正' }), { code: 'SOURCE_LOCKED' });
  state = act(state, { type: 'generate_filing', period: '2026-12' }); const revision = state.financialRevision;
  state = act(state, { type: 'unreview_voucher', id: voucherId, reason: '发票录入方向有误，退回后重新核对' });
  const draft = state.vouchers[0];
  assert.equal(draft.status, 'draft'); assert.equal(draft.reviewedAt, ''); assert.equal(draft.postedAt, '');
  assert.deepEqual(draft.lines, reviewed.lines); assert.deepEqual(draft.attachmentIds, reviewed.attachmentIds);
  assert.equal(draft.sourceId, reviewed.sourceId); assert.equal(draft.number, reviewed.number);
  assert.equal(state.financialRevision, revision + 1); assert(state.filings[0].sourceRevision < state.financialRevision);
  assert.equal(state.auditLog.filter(item => item.action === 'review_voucher' && item.entityId === voucherId).length, 1);
  assert.equal(state.auditLog.at(-1)?.action, 'unreview_voucher'); assert.match(state.auditLog.at(-1)?.detail ?? '', /发票录入方向有误/);
  assert(state.auditLog.at(-1)?.detail.includes(reviewed.reviewedAt));
  state = act(state, { type: 'delete_invoice', id: invoiceId, reason: '已对照原件确认采购方向误录' });
  assert.equal(state.vouchers.length, 0); assert(state.invoices[0].deletedAt);
});

test('review withdrawal refuses posted, draft, closed and formally reported cases without mutation', () => {
  let state = invoice(fixture()); state = act(state, { type: 'generate_vouchers', period: '2026-12' }); const id = state.vouchers[0].id;
  assert.throws(() => act(state, { type: 'unreview_voucher', id, reason: '测试撤回审核' }), { code: 'VOUCHER_TRANSITION' });
  state = act(state, { type: 'review_voucher', id }); const reviewed = structuredClone(state);
  assert.throws(() => act(state, { type: 'unreview_voucher', id, reason: ' ' }), { code: 'REASON_REQUIRED' }); assert.deepEqual(state, reviewed);
  const closed = structuredClone(state); closed.periods.push({ period: '2026-12', status: 'closed', closedAt: AT, closedBy: '测试', note: '' });
  assert.throws(() => act(closed, { type: 'unreview_voucher', id, reason: '测试撤回审核' }), { code: 'PERIOD_CLOSED' });
  const filed = act(state, { type: 'generate_filing', period: '2026-12' }); filed.filings[0].status = 'submitted';
  assert.throws(() => act(filed, { type: 'unreview_voucher', id, reason: '测试撤回审核' }), { code: 'FILED_HISTORY_LOCKED' });
  const posted = act(state, { type: 'post_voucher', id }); const snapshot = structuredClone(posted);
  assert.throws(() => act(posted, { type: 'unreview_voucher', id, reason: '已过账不得撤回' }), { code: 'VOUCHER_TRANSITION' }); assert.deepEqual(posted, snapshot);
});

test('a reviewed settlement blocked by changed allocation can withdraw and remove its draft without changing bank facts', () => {
  let state = correction(duplicateRevenueFixture()); const correctionId = state.vouchers.at(-1)!.id;
  const originals = structuredClone(state.vouchers.slice(0, 4)), beforeReport = deriveReport(state, '2026-12');
  state = act(state, { type: 'review_voucher', id: correctionId });
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-12-03', kind: 'business_income', amountMinor: 1000, counterparty: '另一笔示例资金', invoiceId: state.invoices[0].id } });
  assert.throws(() => act(state, { type: 'post_voucher', id: correctionId }), { code: 'OVER_ALLOCATION' });
  state = act(state, { type: 'unreview_voucher', id: correctionId, reason: '核销分配已变化，撤回后重新核对' });
  state = act(state, { type: 'delete_voucher', id: correctionId });
  assert.deepEqual(state.vouchers, originals); assert.equal(state.transactions[0].invoiceId, '');
  assert.equal(deriveReport(state, '2026-12').revenueMinor, beforeReport.revenueMinor);
  assert.equal(deriveReport(state, '2026-12').cashBalanceMinor, beforeReport.cashBalanceMinor);
  assert.doesNotThrow(() => validateState(state));
});
