import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, calculateTax, checkPeriod, contractReceived, createEmptyState, deriveReport, validateState } from '../src/core';
import type { PlatformAction, PlatformState } from '../src/core/types';
import { encodeBackup, sha256, toBase64 } from '../src/platform/backup';
import { financialReportCsv } from '../src/platform/exports';
import { restoreWorkspaceBackup } from '../src/platform/recovery';
import { invoicePaymentKind, invoiceUnsettledMinor, prepareTransactionEntry } from '../src/workspace/transaction-entry';

const AT = '2026-12-11T03:00:00.000Z';
const apply = (state: PlatformState, action: PlatformAction) => applyAction(state, action, { at: AT, actor: '隔离验收测试 · 无真实申报' });
function fixture() {
  return apply(createEmptyState({ at: AT }), { type: 'save_profile', profile: {
    name: '完整流程验收测试主体', creditCode: '000000000000000000', operatorName: '测试经营者',
    accountingStart: '2026-01', registrationDate: '2026-01-01', collectionMethod: 'accounting',
    taxPeriod: 'monthly', taxIdentityConfirmed: true, ownerDeductionElection: 'comprehensive', deductionsConfirmed: true,
  } });
}
function postMonth(state: PlatformState, period: string) {
  state = apply(state, { type: 'generate_vouchers', period });
  for (const voucher of state.vouchers.filter(item => item.period === period && item.status === 'draft')) {
    state = apply(state, { type: 'review_voucher', id: voucher.id });
    state = apply(state, { type: 'post_voucher', id: voucher.id });
  }
  return state;
}

test('complete isolated business journey retains invoice, bank, posting, tax evidence and original backup bytes', async () => {
  let state = fixture();
  const originals = new Map<string, Uint8Array>();
  for (const name of ['合同', '销售发票', '采购发票', '银行回单', '申报回执', '缴款凭证']) {
    const bytes = new TextEncoder().encode(`${name} · 自动化测试虚构原件，不能用于真实业务或申报。`);
    const hash = await sha256(bytes); originals.set(hash, bytes);
    state = apply(state, { type: 'add_attachment', attachment: { id: name, name: `${name}-TEST.txt`, mime: 'text/plain', size: bytes.length, sha256: hash, storageKey: hash, createdAt: AT } });
  }
  state = apply(state, { type: 'save_contract', contract: {
    number: 'TEST-CONTRACT-1', title: '测试技术服务', customer: '测试客户', amountMinor: 1_010_000,
    signedDate: '2026-11-01', stampCategory: 'technical', stampBaseMinor: 1_000_000,
    stampBasisNote: '测试独立列明税额', attachmentIds: ['合同'],
  } });
  const contractId = state.contracts[0].id;
  for (const status of ['signed', 'active', 'accepted'] as const) state = apply(state, { type: 'set_contract_status', id: contractId, status });
  state = apply(state, { type: 'save_invoice', invoice: {
    number: 'TEST-SALES-1', date: '2026-11-05', direction: 'sales', counterparty: '测试客户',
    netMinor: 1_000_000, taxMinor: 10_000, grossMinor: 1_010_000, contractId, attachmentIds: ['销售发票'],
  } });
  const invoiceId = state.invoices[0].id;
  assert.throws(() => prepareTransactionEntry(state, { type: 'invoice', id: invoiceId }), /确认发票/);
  state = apply(state, { type: 'verify_invoice', id: invoiceId, verification: 'verified', note: '隔离测试查验记录，不代表真实官方查验' });
  state = apply(state, { type: 'confirm_invoice', id: invoiceId });
  const first = prepareTransactionEntry(state, { type: 'contract', id: contractId });
  assert.equal(first.draft.invoiceId, invoiceId, 'the only outstanding invoice is carried into the bank entry');
  assert.equal(first.draft.amountMinor, 1_010_000);
  assert.equal(state.transactions.length, 0, 'opening a shortcut does not create a financial fact');
  state = apply(state, { type: 'save_transaction', transaction: {
    ...first.draft, date: '2026-11-06', kind: 'business_income', counterparty: '测试客户', amountMinor: 400_000,
    bankReference: 'TEST-BANK-PART-1', attachmentIds: ['银行回单'], reconciled: true,
  } });
  assert.throws(() => apply(state, { type: 'set_contract_status', id: contractId, status: 'closed' }), /未收款/);
  const second = prepareTransactionEntry(state, { type: 'invoice', id: invoiceId });
  assert.equal(second.draft.amountMinor, 610_000, 'partial payment leaves only the actual unpaid portion');
  state = apply(state, { type: 'save_transaction', transaction: {
    ...second.draft, date: '2026-11-09', kind: 'business_income', counterparty: '测试客户', amountMinor: 610_000,
    bankReference: 'TEST-BANK-PART-2', attachmentIds: ['银行回单'], reconciled: true,
  } });
  assert.equal(contractReceived(state, contractId), 1_010_000);
  assert.throws(() => prepareTransactionEntry(state, { type: 'invoice', id: invoiceId }), /结清/);
  state = apply(state, { type: 'set_contract_status', id: contractId, status: 'closed' });
  assert.throws(() => prepareTransactionEntry(state, { type: 'contract', id: contractId }), /已关闭/);

  state = apply(state, { type: 'save_invoice', invoice: {
    number: 'TEST-PURCHASE-1', date: '2026-11-10', direction: 'purchase', counterparty: '测试供应商',
    netMinor: 200_000, taxMinor: 26_000, grossMinor: 226_000, purchaseAccountCode: '5401',
    taxTreatment: 'special_case', attachmentIds: ['采购发票'],
  } });
  const purchaseId = state.invoices.at(-1)!.id;
  state = apply(state, { type: 'confirm_invoice', id: purchaseId });
  const purchase = prepareTransactionEntry(state, { type: 'invoice', id: purchaseId });
  assert.equal(purchase.draft.kind, 'business_expense');
  state = apply(state, { type: 'save_transaction', transaction: {
    ...purchase.draft, date: '2026-11-10', kind: 'business_expense', counterparty: '测试供应商', amountMinor: 226_000,
    bankReference: 'TEST-PURCHASE-BANK', attachmentIds: ['银行回单'], reconciled: true,
  } });
  assert.equal(deriveReport(state, '2026-11').revenueMinor, 0, 'unposted documents never silently enter reports');
  state = postMonth(state, '2026-11');
  const initial = deriveReport(state, '2026-11');
  assert.equal(initial.revenueMinor, 1_000_000);
  assert.equal(initial.expenseMinor, 226_000);
  assert.equal(initial.cashBalanceMinor, 784_000);
  assert.equal(initial.receivableMinor, 0); assert.equal(Math.abs(initial.payableMinor), 0); assert.equal(initial.balanceDifferenceMinor, 0);
  const count = state.vouchers.length;
  state = apply(state, { type: 'generate_vouchers', period: '2026-11' });
  assert.equal(state.vouchers.length, count, 'repeated preparation cannot double-post invoices or payments');
  if (calculateTax(state, '2026-11').adjustmentRequired) {
    state = apply(state, { type: 'generate_tax_adjustment', period: '2026-11' });
    state = postMonth(state, '2026-11');
  }
  const calculation = calculateTax(state, '2026-11');
  assert.equal(calculation.eligible, true, JSON.stringify(calculation.blockers));
  assert.equal(calculation.adjustmentRequired, false);
  assert.equal(calculation.salesMinor, 1_000_000, 'invoice collections never create a second VAT sales event');
  assert.equal(calculation.totalDueMinor, calculation.pitDueMinor + calculation.stampMinor);
  assert.match(financialReportCsv(state, 'cash', '2026-11'), /7840\.00/);
  state = apply(state, { type: 'generate_filing', period: '2026-11' });
  const filingId = state.filings[0].id;
  assert.throws(() => apply(state, { type: 'submit_filing', id: filingId, externalReference: 'TEST-DECLARATION', receiptAttachmentIds: ['申报回执'] }), /复核并导出/);
  state = apply(state, { type: 'review_filing', id: filingId });
  state = apply(state, { type: 'export_filing', id: filingId });
  state = apply(state, { type: 'submit_filing', id: filingId, externalReference: 'TEST-DECLARATION', receiptAttachmentIds: ['申报回执'] });
  const filedSnapshot = structuredClone(state.filings[0].calculation);
  state = apply(state, { type: 'pay_filing', id: filingId, paidMinor: calculation.totalDueMinor, paymentReference: 'TEST-PAYMENT', paymentAttachmentIds: ['缴款凭证'] });
  assert(checkPeriod(state, '2026-12').some(item => item.code === 'TAX_PAYMENT_NOT_BOOKED'));
  state = apply(state, { type: 'archive_filing', id: filingId });
  state = apply(state, { type: 'close_period', period: '2026-11' });
  assert.throws(() => apply(state, { type: 'save_transaction', transaction: { date: '2026-11-12', kind: 'business_expense', counterparty: '测试', amountMinor: 100 } }), /已结账/);
  state = apply(state, { type: 'save_transaction', transaction: {
    date: '2026-12-11', kind: 'tax_payment', counterparty: '测试税务机关', amountMinor: calculation.totalDueMinor,
    filingId, bankReference: 'TEST-TAX-BANK', reconciled: true, attachmentIds: ['缴款凭证', '银行回单'],
  } });
  state = postMonth(state, '2026-12');
  assert.equal(checkPeriod(state, '2026-12').filter(item => item.severity === 'error').length, 0);
  assert.equal(deriveReport(state, '2026').liabilitiesMinor, 0);
  assert.equal(deriveReport(state, '2026').cashBalanceMinor, 784_000 - calculation.totalDueMinor);
  assert.deepEqual(state.filings[0].calculation, filedSnapshot, 'later bookkeeping retains the actual filed snapshot');
  assert.equal(state.filings[0].status, 'archived');
  assert.throws(() => apply(state, { type: 'remove_attachment', id: '缴款凭证' }), /不能删除/);
  validateState(state);

  const backup = await encodeBackup({ schema: 'indiebiz.backup.v9', createdAt: AT, state,
    blobs: [...originals].map(([hash, bytes]) => ({ hash, content: toBase64(bytes) })),
  }, 'isolated-test-password');
  const restoredBlobs = new Map<string, Uint8Array>();
  let committed: PlatformState | undefined;
  const restored = await restoreWorkspaceBackup({ key: 'main', bytes: backup, password: 'isolated-test-password', expectedRevision: 8 }, {
    async recoveryRevision() { throw new Error('The reviewed revision must not be replaced'); },
    async putBlob(hash, bytes) { assert.equal(await sha256(bytes), hash); restoredBlobs.set(hash, bytes); },
    async saveState(key, next, expected, recovery) {
      assert.equal(key, 'main'); assert.equal(expected, 8); assert.equal(recovery, true);
      assert.equal(restoredBlobs.size, originals.size, 'every original must exist before the final document commit');
      committed = next;
    },
  });
  assert.equal(restored, committed);
  assert.equal(restored.revision, 9);
  for (const [hash, bytes] of originals) assert.deepEqual(restoredBlobs.get(hash), bytes);
  for (const key of ['contracts', 'invoices', 'transactions', 'vouchers', 'filings', 'attachments', 'periods'] as const) assert.deepEqual(restored[key], state[key]);
  assert.deepEqual(deriveReport(restored, '2026'), deriveReport(state, '2026'));
});

test('entry shortcuts resolve sales, purchases, red refunds and net settlement without assuming bank facts', () => {
  for (const direction of ['sales', 'purchase'] as const) {
    let state = fixture();
    state = apply(state, { type: 'save_invoice', invoice: { number: `TEST-${direction}`, date: '2026-11-01', direction,
      counterparty: '测试往来方', netMinor: 10_000, taxMinor: 100, grossMinor: 10_100, purchaseAccountCode: direction === 'purchase' ? '5401' : '' } });
    const originalId = state.invoices[0].id;
    state = apply(state, { type: 'confirm_invoice', id: originalId });
    const kind = direction === 'sales' ? 'business_income' : 'business_expense';
    assert.equal(prepareTransactionEntry(state, { type: 'invoice', id: originalId }).draft.kind, kind);
    state = apply(state, { type: 'save_invoice', invoice: { number: `TEST-RED-${direction}`, date: '2026-11-02', direction,
      counterparty: '测试往来方', netMinor: 4_000, taxMinor: 40, grossMinor: 4_040, redOf: originalId,
      purchaseAccountCode: direction === 'purchase' ? '5401' : '' } });
    const redId = state.invoices.at(-1)!.id;
    state = apply(state, { type: 'confirm_invoice', id: redId });
    assert.equal(invoiceUnsettledMinor(state, state.invoices[0]), 6_060, 'a credit note reduces what remains collectible or payable');
    assert.throws(() => prepareTransactionEntry(state, { type: 'invoice', id: redId }), /没有尚待退回/);
    state = apply(state, { type: 'save_transaction', transaction: { date: '2026-11-03', kind, counterparty: '测试往来方', amountMinor: 10_100, invoiceId: originalId } });
    const refund = prepareTransactionEntry(state, { type: 'invoice', id: redId });
    assert.equal(refund.draft.kind, direction === 'sales' ? 'customer_refund' : 'supplier_refund');
    assert.equal(refund.draft.amountMinor, 4_040);
    assert.equal('reconciled' in refund.draft, false); assert.equal('attachmentIds' in refund.draft, false);
    state = apply(state, { type: 'save_transaction', transaction: { ...refund.draft, date: '2026-11-04', kind: invoicePaymentKind(state.invoices[1]), counterparty: '测试往来方', amountMinor: 4_040 } });
    assert.equal(invoiceUnsettledMinor(state, state.invoices[0]), 0);
    assert.equal(invoiceUnsettledMinor(state, state.invoices[1]), 0);
    assert.equal(invoiceUnsettledMinor(state, state.invoices[1], state.transactions[1].id), 4_040, 'editing the original refund excludes its own amount');
  }
});

test('contract shortcuts leave ambiguous invoice allocation for the user and reject missing or settled sources', () => {
  let state = fixture();
  state = apply(state, { type: 'save_contract', contract: { title: '分期合同', customer: '测试客户', amountMinor: 20_200 } });
  const contractId = state.contracts[0].id;
  for (const number of ['ONE', 'TWO']) {
    state = apply(state, { type: 'save_invoice', invoice: { number, date: '2026-11-01', direction: 'sales', counterparty: '测试客户', netMinor: 10_000, taxMinor: 100, grossMinor: 10_100, contractId } });
    state = apply(state, { type: 'confirm_invoice', id: state.invoices.at(-1)!.id });
  }
  const before = structuredClone(state), entry = prepareTransactionEntry(state, { type: 'contract', id: contractId });
  assert.equal(entry.draft.contractId, contractId); assert.equal(entry.draft.counterparty, '测试客户');
  assert.equal(entry.draft.invoiceId, undefined); assert.equal(entry.draft.amountMinor, undefined);
  assert.match(entry.notice, /多张/); assert.deepEqual(state, before);
  assert.throws(() => prepareTransactionEntry(state, { type: 'contract', id: 'missing' }), /不存在/);
  assert.throws(() => prepareTransactionEntry(state, { type: 'invoice', id: 'missing' }), /确认发票/);
  assert.deepEqual(prepareTransactionEntry(state, { type: 'new' }), { draft: {}, notice: '' });
});
