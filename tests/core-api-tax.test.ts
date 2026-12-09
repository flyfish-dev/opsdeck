import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createEmptyState, applyAction, calculateTax, calculateAnnualPit, deriveReport, validateState } from '../src/core/index';
import type { PlatformState, PlatformAction, ApiTaxRecord } from '../src/core/types';
import { encodeBackup, decodeBackup, toBase64 } from '../src/platform/backup';
import { createTaxGateway } from '../server/gateway.mjs';
import { createJob, transitionJob, validateTaxStoreState } from '../server/workflow.mjs';
const AT = '2026-12-09T03:00:00.000Z';
const DECLARATION = new TextEncoder().encode('{"fixture":"NOT REAL TAX EVIDENCE","declaration":"succeeded"}');
const PAYMENT = new TextEncoder().encode('{"fixture":"NOT REAL TAX EVIDENCE","payment":"paid"}');
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function act(state: PlatformState, action: PlatformAction) { return applyAction(state, action, { at: AT }); }
function post(state: PlatformState, period = '2026-09') {
  state = act(state, { type: 'generate_vouchers', period });
  for (const voucher of state.vouchers.filter(v => v.status === 'draft')) { state = act(state, { type: 'review_voucher', id: voucher.id }); state = act(state, { type: 'post_voucher', id: voucher.id }); }
  return state;
}
function fixture() {
  let state = act(createEmptyState({ at: AT }), { type: 'save_profile', profile: { name: 'API回执闭环测试主体', creditCode: '000000000000000000', operatorName: '测试', accountingStart: '2026-01', registrationDate: '2026-01-01', taxPeriod: 'monthly', collectionMethod: 'accounting', taxIdentityConfirmed: true, taxAdjustmentYear: 2026, ownerDeductionElection: 'comprehensive', deductionsConfirmed: true } });
  state = act(state, { type: 'save_invoice', invoice: { number: 'TEST-API-001', date: '2026-09-05', direction: 'sales', counterparty: '测试客户', netMinor: 10_000_000, taxMinor: 100_000, grossMinor: 10_100_000, taxTreatment: 'standard_1' } });
  state = act(state, { type: 'confirm_invoice', id: state.invoices[0].id }); state = post(state);
  if (calculateTax(state, '2026-09').adjustmentRequired) { state = act(state, { type: 'generate_tax_adjustment', period: '2026-09' }); state = post(state); }
  state = act(state, { type: 'generate_filing', period: '2026-09' }); state = act(state, { type: 'review_filing', id: state.filings[0].id });
  for (const [id, bytes] of [['test-api-declaration', DECLARATION], ['test-api-payment', PAYMENT]] as const) state = act(state, { type: 'add_attachment', attachment: { id, name: `${id}.json`, size: bytes.byteLength, mime: 'application/json', sha256: digest(bytes), storageKey: digest(bytes), createdAt: AT } });
  return state;
}
function record(state: PlatformState, overrides: Partial<ApiTaxRecord> = {}): Omit<ApiTaxRecord, 'syncedAt'> {
  const filing = state.filings[0];
  return { jobId: 'TEST-JOB-PIT-1', environment: 'production', taxpayerId: state.profile.creditCode, taxKind: 'pit_business_a', period: filing.period, sourceBookId: state.id, sourceFilingId: filing.id, sourceFinancialRevision: filing.sourceRevision, status: 'paid', paymentStatus: 'paid', externalReference: 'TEST-DECLARATION-1', paidMinor: filing.calculation.pitDueMinor, paymentReference: 'TEST-PAYMENT-1', receiptAttachmentIds: ['test-api-declaration'], paymentAttachmentIds: ['test-api-payment'], ...overrides };
}
function sync(state: PlatformState, overrides: Partial<ApiTaxRecord> = {}) { return act(state, { type: 'record_api_tax_result', record: record(state, overrides) }); }
function legacyPaid(state: PlatformState) {
  const id = state.filings[0].id;
  state = act(state, { type: 'export_filing', id });
  state = act(state, { type: 'submit_filing', id, externalReference: 'TEST-DECLARATION-1', receiptAttachmentIds: ['test-api-declaration'] });
  return act(state, { type: 'pay_filing', id, paidMinor: state.filings[0].calculation.totalDueMinor, paymentReference: 'TEST-MANUAL-PAYMENT', paymentAttachmentIds: ['test-api-payment'] });
}
function apiBank(state: PlatformState, bankReference = 'TEST-BANK-PIT') {
  return act(state, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: state.apiTaxRecords![0].paidMinor!, counterparty: '测试税库账户', apiJobId: state.apiTaxRecords![0].jobId, bankReference, reconciled: true, attachmentIds: ['test-api-payment'] } });
}

test('API result sync preserves aggregate filing and does not create any bank transaction or voucher', () => {
  const original = fixture(); const state = sync(original);
  assert.equal(state.filings[0].status, 'reviewed'); assert.deepEqual(state.filings, original.filings);
  assert.equal(state.transactions.length, 0); assert.equal(state.vouchers.length, original.vouchers.length);
  assert.equal(state.apiTaxRecords?.length, 1);
  const again = sync(state); assert.equal(again.apiTaxRecords?.length, 1); assert.equal(again.financialRevision, state.financialRevision);
  assert.equal(again.apiTaxRecords?.[0].paidMinor, original.filings[0].calculation.pitDueMinor);
});

test('API sync rejects sandbox, demo, another taxpayer, another book and missing real feedback attachments', () => {
  const state = fixture();
  for (const overrides of [{ environment: 'sandbox' }, { taxpayerId: '111111111111111111' }, { sourceBookId: 'wrong-book' }, { period: '2026-08' }, { sourceFinancialRevision: 999 }, { receiptAttachmentIds: [] }, { paymentAttachmentIds: [] }, { taxKind: 'pit_business_b' }]) assert.throws(() => sync(state, overrides as Partial<ApiTaxRecord>));
  const demo = { ...state, demo: true }; assert.throws(() => sync(demo), /沙箱|演示/);
  assert.throws(() => act(state, { type: 'record_api_tax_result', record: record(state, { status: 'succeeded', paymentStatus: 'unknown', paidMinor: 100 }) }), /尚未确认/);
});

test('synced API evidence is protected from deletion, amount regression and scope replacement', () => {
  const state = sync(fixture());
  assert.throws(() => act(state, { type: 'remove_attachment', id: 'test-api-payment' }), /不能删除/);
  assert.throws(() => sync(state, { paymentStatus: 'due', status: 'payment_due', paidMinor: null }), /不可/);
  assert.throws(() => sync(state, { paidMinor: state.apiTaxRecords![0].paidMinor! + 1 }), /本金|不可/);
  assert.throws(() => sync(state, { jobId: 'SECOND-JOB-SAME-PERIOD' }), /已有API申报回执/);
  assert.throws(() => act(state, { type: 'save_profile', profile: { creditCode: '111111111111111111' } }), /不符/);
});

test('real API PIT payment feeds cumulative prepayment checks once, without counting current-period or VAT payments', () => {
  let state = sync(fixture()); const paid = state.apiTaxRecords![0].paidMinor!;
  assert(paid > 0);
  assert.equal(calculateTax(state, '2026-09').knownPitPaidMinor, 0);
  let next = calculateTax(state, '2026-10'); assert.equal(next.knownPitPaidMinor, paid); assert(next.blockers.some(item => item.code === 'PIT_PREPAYMENT_MISMATCH'));
  state = sync(state); assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, paid);
  state = act(state, { type: 'save_profile', profile: { pitPrepaidMinor: paid } }); next = calculateTax(state, '2026-10'); assert(!next.blockers.some(item => item.code === 'PIT_PREPAYMENT_MISMATCH'));
  state = sync(state, { jobId: 'TEST-JOB-VAT-1', taxKind: 'vat_small', externalReference: 'TEST-VAT-REF', paidMinor: state.filings[0].calculation.vatMinor + state.filings[0].calculation.surchargeMinor });
  assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, paid);
  assert.equal(calculateAnnualPit(state, '2026').knownPitPaidMinor, paid);
});

test('API and manual records of the same underlying PIT payment share a single prepayment deduction', () => {
  const manual = legacyPaid(fixture()); const expected = manual.filings[0].calculation.pitDueMinor;
  assert.equal(calculateTax(manual, '2026-10').knownPitPaidMinor, expected);
  const both = sync(manual); assert.equal(calculateTax(both, '2026-10').knownPitPaidMinor, expected);
  assert.equal(calculateAnnualPit(both, '2026').knownPitPaidMinor, expected);
});

test('a provider paid status with unknown amount blocks later filing instead of treating it as zero', () => {
  const unknown = sync(fixture(), { paidMinor: null });
  assert(calculateTax(unknown, '2026-10').blockers.some(item => item.code === 'API_PIT_PAYMENT_AMOUNT_UNCONFIRMED'));
  assert(calculateAnnualPit(unknown, '2026').blockers.some(item => item.code === 'API_PIT_PAYMENT_AMOUNT_UNCONFIRMED'));
  assert.throws(() => apiBank(unknown), /金额|缴款/);
  const confirmed = sync(unknown); assert(!calculateTax(confirmed, '2026-10').blockers.some(item => item.code === 'API_PIT_PAYMENT_AMOUNT_UNCONFIRMED'));
});

test('API payment links require the exact amount, bank evidence, reconciliation and one exclusive tax link', () => {
  const state = sync(fixture()); const base = { date: '2026-10-12', kind: 'tax_payment' as const, amountMinor: state.apiTaxRecords![0].paidMinor!, counterparty: '测试税库', apiJobId: 'TEST-JOB-PIT-1', bankReference: 'TEST-BANK-1', reconciled: true };
  for (const overrides of [{ amountMinor: base.amountMinor - 1 }, { bankReference: '' }, { reconciled: false }, { filingId: state.filings[0].id }, { kind: 'business_expense' }, { apiJobId: 'MISSING-JOB' }]) assert.throws(() => act(state, { type: 'save_transaction', transaction: { ...base, ...overrides } as typeof base }));
  const linked = apiBank(state); assert.throws(() => apiBank(linked, 'SECOND-BANK-REF'), /已关联/);
});

test('bank reconciliation posts API tax payments exactly once as liability discharge, not another expense', () => {
  let state = sync(fixture()); const paid = state.apiTaxRecords![0].paidMinor!;
  const before = deriveReport(state, '2026'); state = apiBank(state); state = post(state, '2026-10');
  const after = deriveReport(state, '2026'); assert.equal(after.cashBalanceMinor, before.cashBalanceMinor - paid); assert.equal(after.expenseMinor, before.expenseMinor); assert.equal(after.liabilitiesMinor, before.liabilitiesMinor - paid);
  const count = state.vouchers.length; state = post(state, '2026-10'); assert.equal(state.vouchers.length, count);
  assert.equal(state.vouchers.filter(v => v.sourceType === 'transaction' && v.sourceId === state.transactions[0].id).length, 1);
});

test('an aggregate manual payment and its individual API tax component cannot both reduce bank and liability', () => {
  const combined = sync(legacyPaid(fixture()));
  const manualBank = act(combined, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: combined.filings[0].paidMinor, counterparty: '测试税库', filingId: combined.filings[0].id, bankReference: 'TEST-BANK-ALL', reconciled: true } });
  assert.throws(() => apiBank(manualBank), /整份人工申报/);
  const perTax = apiBank(combined);
  assert.throws(() => act(perTax, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: combined.filings[0].paidMinor, counterparty: '测试税库', filingId: combined.filings[0].id, bankReference: 'TEST-BANK-ALL', reconciled: true } }), /合计缴款/);
});

test('older v9 backups remain valid and new backups retain API receipts, attachments and bank linkage', async () => {
  const old = fixture(); delete old.apiTaxRecords; assert.doesNotThrow(() => validateState(old));
  const state = apiBank(sync(old));
  const blobs = [DECLARATION, PAYMENT].map(bytes => ({ hash: digest(bytes), content: toBase64(bytes) }));
  const payload = { schema: 'indiebiz.backup.v9' as const, createdAt: AT, state, blobs };
  const restored = await decodeBackup(await encodeBackup(payload)); assert.deepEqual(restored, payload);
  validateState(restored.state); assert.equal(restored.state.transactions[0].apiJobId, 'TEST-JOB-PIT-1');
  const damaged = structuredClone(state); damaged.apiTaxRecords![0].paymentAttachmentIds = []; assert.throws(() => validateState(damaged), /缴款/);
});

test('manual official evidence is labelled separately and mixed principal or penalty amounts cannot enter PIT prepayment', () => {
  const state = fixture();
  const manual = sync(state, { resultSource: 'official_manual' });
  assert.equal(manual.apiTaxRecords![0].resultSource, 'official_manual'); assert.match(manual.auditLog.at(-1)!.detail, /人工核验/);
  assert.throws(() => sync(state, { resultSource: 'official_manual', paidMinor: state.filings[0].calculation.pitDueMinor + 100 }), /本金/);
  assert.throws(() => sync(state, { taxKind: 'vat_small', paidMinor: state.filings[0].calculation.totalDueMinor }), /本金/);
});

function refund(state: PlatformState, refundedMinor: number, overrides: Partial<Extract<PlatformAction, { type: 'record_api_tax_refund' }>> = {}) {
  return act(state, { type: 'record_api_tax_refund', jobId: 'TEST-JOB-PIT-1', refundedMinor, reference: 'TEST-OFFICIAL-REFUND', attachmentIds: ['test-api-payment'], reason: '已核对正式退税凭证与退回本金', ...overrides });
}

test('actual partial and full refunds reduce net PIT prepayment without deleting original payment or posting cash', () => {
  let state = apiBank(sync(fixture())); const paid = state.apiTaxRecords![0].paidMinor!;
  const previousRevision = state.financialRevision, bankCount = state.transactions.length, voucherCount = state.vouchers.length;
  state = refund(state, 100);
  assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, paid - 100);
  assert.equal(calculateAnnualPit(state, '2026').knownPitPaidMinor, paid - 100);
  assert.equal(state.financialRevision, previousRevision + 1); assert.equal(state.apiTaxRecords![0].paidMinor, paid);
  assert.equal(state.transactions.length, bankCount); assert.equal(state.vouchers.length, voucherCount);
  state = act(state, { type: 'save_profile', profile: { pitPrepaidMinor: paid - 100 } });
  assert(!calculateTax(state, '2026-10').blockers.some(item => item.code === 'PIT_PREPAYMENT_MISMATCH'));
  state = refund(state, paid); assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, 0);
  assert.equal(state.apiTaxRecords![0].paymentStatus, 'paid'); assert.equal(state.apiTaxRecords![0].refundedMinor, paid);
  assert.equal(state.transactions[0].amountMinor, paid);
});

test('refund facts require existing exact principal and official evidence, and cumulative refunds cannot decrease or overflow', () => {
  const state = sync(fixture()), paid = state.apiTaxRecords![0].paidMinor!;
  for (const value of [-1, paid + 1, 0.5, NaN]) assert.throws(() => refund(state, value));
  for (const override of [{ attachmentIds: [] }, { reference: '' }, { reason: '' }, { jobId: 'MISSING' }]) assert.throws(() => refund(state, 100, override));
  assert.throws(() => refund(sync(fixture(), { paidMinor: null }), 1), /明确实缴/);
  const partial = refund(state, 100); assert.throws(() => refund(partial, 99), /不能减少/);
  assert.throws(() => sync(state, { refundedMinor: 100, refundReference: 'FAKE-REF', refundAttachmentIds: ['test-api-payment'] }), /独立退款/);
  const corrupted = structuredClone(partial); corrupted.apiTaxRecords![0].refundAttachmentIds = []; assert.throws(() => validateState(corrupted), /退款凭证/);
});

test('provider resync retains refund evidence and legacy aggregate payment cannot resurrect refunded PIT credit', async () => {
  let state = sync(legacyPaid(fixture())); const paid = state.apiTaxRecords![0].paidMinor!;
  state = refund(state, paid); const financeRevision = state.financialRevision;
  state = sync(state); assert.equal(state.apiTaxRecords![0].refundedMinor, paid); assert.equal(state.financialRevision, financeRevision);
  assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, 0); assert.equal(calculateAnnualPit(state, '2026').knownPitPaidMinor, 0);
  assert.throws(() => act(state, { type: 'remove_attachment', id: 'test-api-payment' }), /不能删除/);
  const payload = { schema: 'indiebiz.backup.v9' as const, createdAt: AT, state, blobs: [DECLARATION, PAYMENT].map(bytes => ({ hash: digest(bytes), content: toBase64(bytes) })) };
  const restored = await decodeBackup(await encodeBackup(payload)); assert.equal(restored.state.apiTaxRecords![0].refundedMinor, paid); validateState(restored.state);
});

test('a refund reference cannot be counted against both PIT and VAT payment records', () => {
  let state = sync(fixture());
  state = sync(state, { jobId: 'TEST-JOB-VAT-1', taxKind: 'vat_small', externalReference: 'TEST-VAT-REF', paidMinor: state.filings[0].calculation.vatMinor + state.filings[0].calculation.surchargeMinor });
  state = refund(state, 100);
  assert.throws(() => refund(state, 100, { jobId: 'TEST-JOB-VAT-1' }), /已用于其他申报/);
});

test('earlier refund references remain reserved after later installments and survive provider resync', () => {
  let state = sync(fixture());
  state = sync(state, { jobId: 'TEST-JOB-VAT-1', taxKind: 'vat_small', externalReference: 'TEST-VAT-REF', paidMinor: state.filings[0].calculation.vatMinor + state.filings[0].calculation.surchargeMinor });
  state = refund(state, 100, { reference: 'FIRST-REFUND-REFERENCE' });
  state = refund(state, 200, { reference: 'SECOND-REFUND-REFERENCE' });
  state = sync(state);
  const pit = state.apiTaxRecords!.find(r => r.jobId === 'TEST-JOB-PIT-1')!;
  assert.deepEqual(pit.refunds!.map(item => item.incrementMinor), [100, 100]);
  assert.deepEqual(pit.refunds!.map(item => item.reference), ['FIRST-REFUND-REFERENCE', 'SECOND-REFUND-REFERENCE']);
  assert.throws(() => refund(state, 100, { jobId: 'TEST-JOB-VAT-1', reference: 'FIRST-REFUND-REFERENCE' }), /已用于其他申报/);
});

function cancelApi(state: PlatformState, overrides: Partial<Extract<PlatformAction, { type: 'record_api_tax_cancellation' }>> = {}) {
  return act(state, { type: 'record_api_tax_cancellation', jobId: 'TEST-JOB-PIT-1', reference: 'TEST-OFFICIAL-CANCELLATION', attachmentIds: ['test-api-declaration'], reason: '已核验税务机关正式作废凭证', ...overrides });
}

test('only an independently evidenced official cancellation releases the period for a replacement job', () => {
  let state = sync(fixture()); const paid = state.apiTaxRecords![0].paidMinor!, transactionCount = state.transactions.length;
  for (const overrides of [{ attachmentIds: [] }, { reference: '' }, { reason: '' }, { jobId: 'MISSING' }]) assert.throws(() => cancelApi(state, overrides));
  assert.throws(() => sync(state, { jobId: 'REPLACEMENT-JOB', externalReference: 'REPLACEMENT-REF' }), /已有API/);
  assert.throws(() => sync(state, { cancelledAt: AT, cancellationReference: 'FAKE', cancellationAttachmentIds: ['test-api-declaration'] }), /独立动作/);
  state = cancelApi(state); assert.equal(state.apiTaxRecords![0].paidMinor, paid); assert.equal(state.apiTaxRecords![0].paymentStatus, 'paid'); assert.equal(state.transactions.length, transactionCount);
  assert(calculateTax(state, '2026-10').blockers.some(item => item.code === 'API_CANCELLED_PIT_BALANCE_UNRESOLVED'));
  state = refund(state, paid); state = sync(state, { jobId: 'REPLACEMENT-JOB', externalReference: 'REPLACEMENT-REF' });
  assert.equal(state.apiTaxRecords?.length, 2); assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, paid);
  assert(!calculateTax(state, '2026-10').blockers.some(item => item.code === 'API_CANCELLED_PIT_BALANCE_UNRESOLVED'));
  assert.throws(() => sync(state, { jobId: 'THIRD-ACTIVE-JOB', externalReference: 'THIRD-REF' }), /已有API/);
});

test('cancelled PIT payments remain auditable and block unresolved funds until full actual refund is documented', () => {
  let state = cancelApi(sync(fixture())); const paid = state.apiTaxRecords![0].paidMinor!;
  assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, 0);
  assert(calculateTax(state, '2026-09').blockers.some(item => item.code === 'API_CANCELLED_PIT_BALANCE_UNRESOLVED'));
  assert(calculateAnnualPit(state, '2026').blockers.some(item => item.code === 'API_CANCELLED_PIT_BALANCE_UNRESOLVED'));
  state = refund(state, 100); assert(calculateTax(state, '2026-10').blockers.some(item => item.code === 'API_CANCELLED_PIT_BALANCE_UNRESOLVED'));
  state = refund(state, paid); assert(!calculateAnnualPit(state, '2026').blockers.some(item => item.code === 'API_CANCELLED_PIT_BALANCE_UNRESOLVED'));
  assert.equal(state.apiTaxRecords![0].paidMinor, paid); assert.equal(state.apiTaxRecords![0].refundedMinor, paid);
  // The original actual cash outflow remains a valid business fact even after the return is void.
  assert.doesNotThrow(() => apiBank(state));
});

test('resync cannot erase cancellation or revive old manual PIT credit when a replacement uses the same source filing', () => {
  let state = cancelApi(sync(legacyPaid(fixture()))); const paid = state.apiTaxRecords![0].paidMinor!;
  state = refund(state, paid); state = sync(state, { jobId: 'NEW-ACTIVE-JOB', externalReference: 'NEW-ACTIVE-OFFICIAL-REF' });
  state = sync(state);
  assert(state.apiTaxRecords!.find(r => r.jobId === 'TEST-JOB-PIT-1')!.cancelledAt);
  assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, paid); assert.equal(calculateAnnualPit(state, '2026').knownPitPaidMinor, paid);
  assert.doesNotThrow(() => validateState(state));
  const broken = structuredClone(state); broken.apiTaxRecords!.find(r => r.jobId === 'TEST-JOB-PIT-1')!.cancellationAttachmentIds = [];
  assert.throws(() => validateState(broken), /正式作废/);
});

test('dedicated cancellation attachments cannot be deleted or replaced by changing the official cancellation identifier', () => {
  let state = sync(fixture()); const bytes = new TextEncoder().encode('OFFICIAL-CANCELLATION-TEST-ONLY');
  state = act(state, { type: 'add_attachment', attachment: { id: 'test-cancellation-only', name: 'test-cancellation.txt', size: bytes.byteLength, mime: 'text/plain', sha256: digest(bytes), createdAt: AT } });
  state = cancelApi(state, { attachmentIds: ['test-cancellation-only'] });
  assert.throws(() => act(state, { type: 'remove_attachment', id: 'test-cancellation-only' }), /不能删除/);
  assert.throws(() => cancelApi(state, { reference: 'CHANGED-CANCELLATION' }), /不能直接替换/);
  const same = cancelApi(state); assert.equal(same.financialRevision, state.financialRevision);
});

// These four integration regressions stop before every provider call. They bind
// trusted gateway payment history to client-supplied bookkeeping/refund data.
function historyJob(book: PlatformState, options: { period?: string; id?: string; reference?: string; sourceFilingId?: string; expectedMinor?: number; acceptedOnly?: boolean } = {}) {
  const source = book.filings[0], period = options.period ?? source.period;
  const endDate = period === '2026-08' ? '2026-08-31' : '2026-09-30';
  let job = createJob({ environment: 'production', tenantId: 'TEST-HISTORY-ORG', taxpayerId: book.profile.creditCode, taxpayerName: book.profile.name,
    taxKind: 'pit_business_a', period, sourceBookId: book.id, sourceFilingId: options.sourceFilingId ?? source.id, financialRevision: source.sourceRevision,
    expectedTaxMinor: options.expectedMinor ?? source.calculation.pitDueMinor, snapshot: { calculation: { endDate } }, payload: { fixture: 'HISTORY-ONLY-NO-PROVIDER-CALL' } }, { now: AT, id: options.id ?? 'TEST-JOB-PIT-1' });
  job = transitionJob(job, { type: 'review', financialRevision: job.financialRevision, formHash: job.formHash, acknowledged: true }, { now: AT });
  job = transitionJob(job, { type: 'begin_submit', financialRevision: job.financialRevision, formHash: job.formHash, confirmation: job.taxpayerId }, { now: AT });
  job = transitionJob(job, { type: 'accepted', taskId: `TEST-TASK-${period}` }, { now: AT });
  if (options.acceptedOnly) return job;
  return transitionJob(job, { type: 'feedback', feedback: { source: 'provider', outcome: 'paid', taskId: job.providerTaskId, reference: options.reference ?? 'TEST-DECLARATION-1', message: '历史付款测试', receivedAt: AT,
    dueMinor: job.expectedTaxMinor, paidMinor: job.expectedTaxMinor, paymentReference: 'TEST-PAYMENT-1', raw: { fixture: 'HISTORICAL-PAYMENT-ONLY' } } }, { now: AT });
}
function historyEvidence(bytes: Uint8Array = PAYMENT) { return { name: 'history-test.txt', mime: 'text/plain', sha256: digest(bytes), base64: toBase64(bytes) }; }
function nextReviewedBook(book: PlatformState) {
  assert.equal(calculateTax(book, '2026-10').eligible, true);
  book = act(book, { type: 'generate_filing', period: '2026-10' });
  book = act(book, { type: 'review_filing', id: book.filings.at(-1)!.id }); validateState(book);
  return book;
}
async function assertHistoryRejection(book: PlatformState, jobs: any[], code: string) {
  const state = { schemaVersion: 1, revision: 1, createdAt: AT, updatedAt: AT, jobs };
  validateTaxStoreState(state); let providerCalls = 0;
  const gateway = await createTaxGateway({ config: { environment: 'production', baseUrl: 'https://api.qixiangyun.com', appKey: 'TEST-NEVER-SENT', appSecret: 'TEST-NEVER-SENT', tenantId: 'TEST-HISTORY-ORG',
    accountId: 'TEST-ACCOUNT', orgId: 'TEST-ORG', taxpayerId: book.profile.creditCode, taxpayerName: book.profile.name, enabledTaxKinds: ['pit_business_a'],
    authorizationReference: 'TEST-AUTH', authorizationExpiresAt: '2027-12-31', submissionEnabled: true, port: 4173, pitTemplateFile: '', pitDeductionElection: 'comprehensive', pitDeductionCode: '2' },
    store: { async read() { return structuredClone(state); }, async transact() { throw new Error('Unexpected history write'); } },
    provider: { async request() { providerCalls++; throw Object.assign(new Error('Unexpected provider call'), { code: 'UNEXPECTED_PROVIDER_CALLED' }); } }, now: () => new Date(AT) });
  try { await assert.rejects(gateway.service.prepare({ book, filingId: book.filings.at(-1)!.id, taxKind: 'pit_business_a' }), { code }); assert.equal(providerCalls, 0); }
  finally { await gateway.close(); }
}

test('gateway cannot subtract a forged refund above its own trusted payment even when the client book is internally consistent', async () => {
  let book = sync(fixture()), job = historyJob(book);
  const actualPaid = job.payment.paidMinor;
  job = transitionJob(job, { type: 'follow_up', kind: 'refund', note: '测试真实退款办理资料' }, { now: AT });
  job = transitionJob(job, { type: 'follow_up', kind: 'refund', followUpId: job.followUps[0].id, note: '测试已办结退款资料', externalReference: 'TEST-OFFICIAL-REFUND', evidence: historyEvidence() }, { now: AT });
  // Simulates a re-authored local backup: matching local math does not establish
  // the original provider payment or authorize an oversized refund deduction.
  book.apiTaxRecords![0].paidMinor = actualPaid + 100;
  book.filings[0].calculation.pitDueMinor = actualPaid + 100;
  book = refund(book, actualPaid + 100); book = nextReviewedBook(book);
  await assertHistoryRejection(book, [job], 'REFUND_AMOUNT_INVALID');
});

test('gateway refuses different historical filing periods sharing an official reference instead of silently overwriting one payment', async () => {
  const book = nextReviewedBook(fixture());
  const first = historyJob(book, { period: '2026-08', id: 'HISTORY-AUGUST', sourceFilingId: 'OLDER-AUGUST-FILING', reference: 'COLLIDING-OFFICIAL-REFERENCE' });
  const second = historyJob(book, { period: '2026-09', id: 'HISTORY-SEPTEMBER', reference: 'COLLIDING-OFFICIAL-REFERENCE' });
  await assertHistoryRejection(book, [first, second], 'PRIOR_REFERENCE_CONFLICT');
});

test('gateway cannot skip a paid but officially cancelled job merely because the client has not synced its unresolved refund', async () => {
  const book = nextReviewedBook(fixture()); let job = historyJob(book);
  job = transitionJob(job, { type: 'manual_resolution', resolution: { outcome: 'cancelled', externalReference: 'TEST-CANCELLATION', dueMinor: 0,
    confirmation: job.taxpayerId, reason: '测试已核对正式作废凭证', declarationEvidence: historyEvidence(DECLARATION) } }, { now: AT });
  assert.equal(job.status, 'cancelled'); assert.equal(job.followUps[0].kind, 'refund');
  await assertHistoryRejection(book, [job], 'CANCELLED_REFUND_UNRESOLVED');
});

test('gateway stops a mixed principal and penalty payment before treating the entire manually verified amount as PIT prepayment', async () => {
  const book = nextReviewedBook(fixture()); let job = historyJob(book, { acceptedOnly: true });
  job = transitionJob(job, { type: 'manual_resolution', resolution: { outcome: 'paid', externalReference: 'TEST-MIXED-PAYMENT-DECL', dueMinor: job.expectedTaxMinor + 100, paidMinor: job.expectedTaxMinor + 100,
    paymentReference: 'TEST-MIXED-PAYMENT', paymentEvidence: historyEvidence(), confirmation: job.taxpayerId, reason: '测试官方缴款含本金差额需拆分', declarationEvidence: historyEvidence(DECLARATION) } }, { now: AT });
  await assertHistoryRejection(book, [job], 'PRIOR_PRINCIPAL_UNRESOLVED');
});
