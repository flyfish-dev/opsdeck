import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyAction, calculateAnnualPit, calculateTax, checkPeriod, createEmptyState, deriveReport, validateState } from '../src/core';
import { activeFilingEvidence, resolveFilingEvidence } from '../src/core/filing-evidence';
import type { ApiTaxRecord, FilingOfficialEvidenceInput, PlatformAction, PlatformState, Transaction } from '../src/core/types';
import { activeBankPaymentEvidence } from '../src/core/tax-payment-links';
import { decodeBackup, encodeBackup, toBase64 } from '../src/platform/backup';
import { Transactions } from '../src/workspace/Transactions';
import type { PageProps } from '../src/workspace/types';

const AT = '2026-12-15T03:00:00.000Z';
const act = (state: PlatformState, action: PlatformAction) => applyAction(state, action, { at: AT, actor: '虚构缴款核对测试' });
const bytes = (id: string) => new TextEncoder().encode(`SYNTHETIC ONLY, NOT REAL TAX EVIDENCE: ${id}`);
const hash = (id: string) => createHash('sha256').update(bytes(id)).digest('hex');
function post(state: PlatformState, period = '2026-09') {
  state = act(state, { type: 'generate_vouchers', period });
  for (const voucher of state.vouchers.filter(item => item.status === 'draft')) {
    state = act(state, { type: 'review_voucher', id: voucher.id }); state = act(state, { type: 'post_voucher', id: voucher.id });
  }
  return state;
}
function fixture() {
  let state = act(createEmptyState({ at: AT }), { type: 'save_profile', profile: { name: '虚构预缴证明测试主体', creditCode: '000000000000000000',
    operatorName: '测试人员', accountingStart: '2026-01', registrationDate: '2026-01-01', taxPeriod: 'monthly', collectionMethod: 'accounting',
    taxIdentityConfirmed: true, taxAdjustmentYear: 2026, ownerDeductionElection: 'comprehensive', deductionsConfirmed: true } });
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-09-05', kind: 'business_income', amountMinor: 400_000,
    counterparty: '虚构测试客户', description: '用于隔离预缴核对测试的经营收款', reconciled: true } });
  state = post(state); state = post(act(state, { type: 'generate_tax_adjustment', period: '2026-09' }));
  assert.equal(calculateTax(state, '2026-09').pitMinor, 10_000);
  state = act(state, { type: 'generate_filing', period: '2026-09' }); state = act(state, { type: 'review_filing', id: state.filings[0].id });
  for (const id of ['payment', 'declaration', 'second', 'supplement', 'refund']) {
    state = act(state, { type: 'add_attachment', attachment: { id, name: `${id}.txt`, mime: 'text/plain', size: bytes(id).length,
      sha256: hash(id), storageKey: hash(id), createdAt: AT } });
  }
  return state;
}
type PaymentInput = Extract<FilingOfficialEvidenceInput, { kind: 'payment' }>;
function payment(overrides: Partial<PaymentInput> = {}): PaymentInput {
  return { kind: 'payment', taxKind: 'pit_business_a', documentType: 'tax_payment', referenceType: 'payment_number', reference: 'TEST-PAYMENT-1',
    noReferenceReason: '', attachmentIds: ['payment'], occurredOn: '2026-10-12', scopeConfirmed: true, officialDueMinor: 10_000,
    paidMinor: 10_004, principalMinor: 10_004, note: '仅供回归测试；已核对单税种、单期间及税款本金，不含滞纳金。', ...overrides };
}
function proof(state: PlatformState, input = payment(), id = state.filings[0].id) {
  return act(state, { type: 'record_filing_evidence', id, evidence: input });
}
function bank(state: PlatformState, overrides: Partial<Transaction> = {}) {
  const record = activeFilingEvidence(state.filings[0]).find(item => item.kind === 'payment')!;
  return act(state, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: record.kind === 'payment' ? record.paidMinor : 0,
    filingEvidenceId: record.id, counterparty: '虚构税库账户', bankReference: 'TEST-BANK-1', reconciled: true, ...overrides } });
}
function apiRecord(state: PlatformState, overrides: Partial<ApiTaxRecord> = {}): Omit<ApiTaxRecord, 'syncedAt'> {
  const filing = state.filings[0];
  return { jobId: 'TEST-API-PIT', environment: 'production', taxpayerId: state.profile.creditCode, taxKind: 'pit_business_a', period: filing.period,
    sourceBookId: state.id, sourceFilingId: filing.id, sourceFinancialRevision: filing.sourceRevision, status: 'paid', paymentStatus: 'paid',
    externalReference: 'TEST-DECLARATION-1', paidMinor: filing.calculation.pitDueMinor, paymentReference: 'TEST-PAYMENT-1',
    receiptAttachmentIds: ['declaration'], paymentAttachmentIds: ['payment'], ...overrides };
}
function sync(state: PlatformState, overrides: Partial<ApiTaxRecord> = {}) {
  return act(state, { type: 'record_api_tax_result', record: apiRecord(state, overrides) });
}
function legacyPaid(state: PlatformState) {
  const id = state.filings[0].id;
  state = act(state, { type: 'export_filing', id });
  state = act(state, { type: 'submit_filing', id, externalReference: 'TEST-DECLARATION-1', receiptAttachmentIds: ['declaration'] });
  return act(state, { type: 'pay_filing', id, paidMinor: state.filings[0].calculation.totalDueMinor,
    paymentReference: 'TEST-PAYMENT-1', paymentAttachmentIds: ['payment'] });
}

test('verified actual principal, including four extra fen, enters later-period checks once and never auto-confirms settings or a refund', () => {
  const before = fixture(), state = proof(before), original = structuredClone(state);
  assert.equal(state.profile.pitPrepaidMinor, 0); assert.deepEqual(state.transactions, before.transactions); assert.deepEqual(state.vouchers, before.vouchers);
  assert.equal(state.filings[0].status, 'reviewed'); assert.equal(state.filings[0].paidMinor, 0);
  assert.equal(calculateTax(state, '2026-09').knownPitPaidMinor, 0);
  for (const calculation of [calculateTax(state, '2026-10'), calculateTax(state, '2026-11'), calculateAnnualPit(state, '2026')]) {
    assert.equal(calculation.knownPitPaidMinor, 10_004); assert(calculation.blockers.some(item => item.code === 'PIT_PREPAYMENT_MISMATCH'));
  }
  const confirmed = act(state, { type: 'save_profile', profile: { pitPrepaidMinor: 10_004 } });
  for (const calculation of [calculateTax(confirmed, '2026-10'), calculateTax(confirmed, '2026-11'), calculateTax(confirmed, '2026-12'),
    calculateTax({ ...confirmed, profile: { ...confirmed.profile, taxPeriod: 'quarterly' } }, '2026-Q4'), calculateAnnualPit(confirmed, '2026')]) {
    assert.equal(calculation.pitMinor, 10_000); assert.equal(calculation.pitDueMinor, 0); assert.equal(calculation.pitOverpaidMinor, 4);
    assert.equal(calculation.lines.find(line => line.code === 'PIT-OVERPAID')?.valueMinor, 4);
  }
  assert.equal(calculateTax(confirmed, '2027-01').knownPitPaidMinor, 0);
  assert.deepEqual(state, original); assert.equal(state.apiTaxRecords?.length, 0);
});

test('unknown scope or principal blocks later PIT rather than silently using zero or a late-charge total', () => {
  for (const input of [payment({ principalMinor: null }), payment({ scopeConfirmed: false, principalMinor: null, officialDueMinor: null })]) {
    const state = proof(fixture(), input);
    for (const calculation of [calculateTax(state, '2026-10'), calculateAnnualPit(state, '2026')]) {
      assert.equal(calculation.knownPitPaidMinor, 0); assert(calculation.blockers.some(item => item.code === 'PIT_PAYMENT_PRINCIPAL_UNCONFIRMED'));
    }
    assert.deepEqual(activeBankPaymentEvidence(state), []); assert.throws(() => bank(state), { code: 'FILING_PAYMENT_PRINCIPAL_UNCONFIRMED' });
  }
  const mixed = proof(fixture(), payment({ paidMinor: 10_104, principalMinor: 10_004 }));
  assert.equal(calculateTax(mixed, '2026-10').knownPitPaidMinor, 10_004);
  assert.throws(() => bank(mixed), { code: 'FILING_PAYMENT_PRINCIPAL_UNCONFIRMED' });
  const vat = proof(fixture(), payment({ taxKind: 'vat_small' })); assert.equal(calculateTax(vat, '2026-10').knownPitPaidMinor, 0);
});

test('same API original is counted once and a second proof cannot erase verified partial refunds', () => {
  let state = sync(fixture());
  state = act(state, { type: 'record_api_tax_refund', jobId: 'TEST-API-PIT', refundedMinor: 100, reference: 'TEST-REFUND-1',
    attachmentIds: ['refund'], reason: '测试已经核实的税款本金退款' });
  state = proof(state, payment({ paidMinor: 10_000, principalMinor: 10_000 }));
  for (const calculation of [calculateTax(state, '2026-10'), calculateAnnualPit(state, '2026')]) {
    assert.equal(calculation.knownPitPaidMinor, 9_900); assert(!calculation.blockers.some(item => item.code === 'PIT_PAYMENT_CONFLICT'));
  }
  const conflicting = proof(sync(fixture()), payment());
  assert.equal(calculateTax(conflicting, '2026-10').knownPitPaidMinor, 10_000);
  assert(calculateTax(conflicting, '2026-10').blockers.some(item => item.code === 'PIT_PAYMENT_CONFLICT'));
});

test('old aggregate payment plus an official proof stays one payment; matching only an amount is insufficient', () => {
  const old = legacyPaid(fixture());
  const same = proof(old, payment({ paidMinor: 10_000, principalMinor: 10_000 }));
  assert.equal(calculateTax(same, '2026-10').knownPitPaidMinor, 10_000);
  assert(!calculateTax(same, '2026-10').blockers.some(item => item.code === 'PIT_PAYMENT_CONFLICT'));
  const uncertain = proof(old, payment({ reference: 'TEST-DIFFERENT-NUMBER', attachmentIds: ['second'], paidMinor: 10_000, principalMinor: 10_000 }));
  assert.equal(calculateTax(uncertain, '2026-10').knownPitPaidMinor, 10_000);
  assert(calculateTax(uncertain, '2026-10').blockers.some(item => item.code === 'PIT_PAYMENT_CONFLICT'));
});

test('a proof sharing a VAT payment original cannot be relabeled as extra PIT prepayment', () => {
  let state = act(fixture(), { type: 'save_invoice', invoice: { number: 'TEST-SPECIAL-VAT', date: '2026-09-06', direction: 'sales',
    kind: 'special', counterparty: '虚构测试客户', netMinor: 10_000, taxMinor: 100, grossMinor: 10_100 } });
  state = act(state, { type: 'confirm_invoice', id: state.invoices[0].id }); state = post(state);
  state = post(act(state, { type: 'generate_tax_adjustment', period: '2026-09' }));
  state = act(state, { type: 'generate_filing', period: '2026-09' }); state = act(state, { type: 'review_filing', id: state.filings.at(-1)!.id });
  const filing = state.filings.at(-1)!, vat = filing.calculation.vatMinor + filing.calculation.surchargeMinor;
  assert(vat > 0); state = sync(state, { taxKind: 'vat_small', paidMinor: vat, externalReference: 'TEST-VAT-DECLARATION', sourceFilingId: filing.id, sourceFinancialRevision: filing.sourceRevision });
  state = proof(state, payment({ paidMinor: vat, principalMinor: vat }), filing.id);
  assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, 0);
  assert(calculateTax(state, '2026-10').blockers.some(item => item.code === 'PIT_PAYMENT_CONFLICT'));
});

test('distinct numbered installments accumulate, while multiple certificates require payment-level reconciliation', () => {
  let installments = proof(fixture(), payment({ paidMinor: 6_000, principalMinor: 6_000 }));
  installments = proof(installments, payment({ reference: 'TEST-PAYMENT-2', attachmentIds: ['second'], paidMinor: 4_004, principalMinor: 4_004 }));
  assert.equal(calculateTax(installments, '2026-10').knownPitPaidMinor, 10_004);
  installments = bank(installments);
  const second = activeFilingEvidence(installments.filings[0]).find(item => item.reference === 'TEST-PAYMENT-2')!;
  installments = bank(installments, { filingEvidenceId: second.id, amountMinor: 4_004, bankReference: 'TEST-BANK-2' });
  assert.equal(installments.transactions.filter(item => item.kind === 'tax_payment').length, 2);
  let certificates = proof(fixture(), payment({ documentType: 'tax_certificate_table', referenceType: 'certificate_number', paidMinor: 6_000, principalMinor: 6_000 }));
  certificates = proof(certificates, payment({ documentType: 'tax_record', referenceType: 'tax_record_number', reference: 'TEST-RECORD-2', attachmentIds: ['second'], paidMinor: 4_004, principalMinor: 4_004 }));
  const calculation = calculateTax(certificates, '2026-10'); assert.equal(calculation.knownPitPaidMinor, 6_000);
  assert(calculation.blockers.some(item => item.code === 'PIT_PAYMENT_CONFLICT'));
});

test('one verified proof can fund one actual bank entry, and all four overpaid fen remain a tax receivable balance', () => {
  const before = proof(fixture());
  assert(checkPeriod(before, '2026-10').some(item => item.code === 'FILING_EVIDENCE_PAYMENT_NOT_BOOKED'));
  let state = bank(before);
  assert(!checkPeriod(state, '2026-10').some(item => item.code === 'FILING_EVIDENCE_PAYMENT_NOT_BOOKED'));
  assert.throws(() => bank(state, { bankReference: 'TEST-DUPLICATE-BANK' }), { code: 'DUPLICATE_FILING_EVIDENCE_PAYMENT' });
  for (const invalid of [{ amountMinor: 10_000 }, { bankReference: '' }, { reconciled: false }, { filingEvidenceId: 'missing' },
    { kind: 'business_expense' as const }, { filingId: state.filings[0].id }, { apiJobId: 'anything' }]) assert.throws(() => bank(before, invalid));
  state = post(state, '2026-10');
  const transaction = state.transactions.find(item => item.kind === 'tax_payment')!, voucher = state.vouchers.find(item => item.sourceType === 'transaction' && item.sourceId === transaction.id)!;
  assert.deepEqual(voucher.lines.map(item => [item.accountCode, item.debitMinor, item.creditMinor]), [['2221', 10_004, 0], ['1002', 0, 10_004]]);
  assert(voucher.attachmentIds.includes('payment'));
  const report = deriveReport(state, '2026-10'), payable = report.trialBalance.find(item => item.code === '2221')!;
  assert.equal(payable.closingDebitMinor, 4); assert.equal(payable.closingCreditMinor, 0);
  assert.equal(report.cashBalanceMinor, 389_996); assert.equal(report.revenueMinor, 0); assert.equal(report.expenseMinor, 0);
  assert.throws(() => act(state, { type: 'save_transaction', transaction: { ...transaction, amountMinor: 10_000 } }), { code: 'SOURCE_LOCKED' });
});

test('proof supplements preserve an already posted bank link and lock economic changes and duplicate ancestor links', () => {
  let state = post(bank(proof(fixture())), '2026-10');
  const original = activeFilingEvidence(state.filings[0])[0], transaction = state.transactions.find(item => item.kind === 'tax_payment')!;
  state = proof(state, payment({ replacesEvidenceId: original.id, correctionReason: '补充同笔银行付款原件', attachmentIds: ['payment', 'supplement'] }));
  assert.notEqual(resolveFilingEvidence(state, original.id)?.evidence.id, original.id);
  assert.equal(state.transactions.find(item => item.id === transaction.id)?.filingEvidenceId, original.id); validateState(state);
  const current = activeFilingEvidence(state.filings[0])[0];
  assert.throws(() => proof(state, payment({ replacesEvidenceId: current.id, correctionReason: '测试不得改动已记账金额', paidMinor: 10_005, principalMinor: 10_005 })), /已关联|流水|经济事实|本金/);
  assert.throws(() => bank(state, { filingEvidenceId: original.id, bankReference: 'TEST-DUPLICATE-ANCESTOR' }), { code: 'DUPLICATE_FILING_EVIDENCE_PAYMENT' });
  assert.equal(calculateTax(state, '2026-10').knownPitPaidMinor, 10_004);
});

test('API and legacy bank records cannot also book their independent proof in either direction', () => {
  let api = proof(sync(fixture()), payment({ paidMinor: 10_000, principalMinor: 10_000 }));
  api = act(api, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: 10_000,
    apiJobId: 'TEST-API-PIT', counterparty: '虚构税库', bankReference: 'TEST-API-BANK', reconciled: true } });
  assert.throws(() => bank(api), /已经关联|已有|重复/);
  let proofFirst = bank(proof(sync(fixture()), payment({ paidMinor: 10_000, principalMinor: 10_000 })));
  assert.throws(() => act(proofFirst, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: 10_000,
    apiJobId: 'TEST-API-PIT', counterparty: '虚构税库', bankReference: 'TEST-API-BANK', reconciled: true } }), /已有|重复/);
  let legacy = proof(legacyPaid(fixture()), payment({ paidMinor: 10_000, principalMinor: 10_000 }));
  legacy = act(legacy, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: 10_000,
    filingId: legacy.filings[0].id, counterparty: '虚构税库', bankReference: 'TEST-OLD-BANK', reconciled: true } });
  assert.throws(() => bank(legacy), /已经关联|已有|重复/);
  proofFirst = bank(proof(legacyPaid(fixture()), payment({ paidMinor: 10_000, principalMinor: 10_000 })));
  assert.throws(() => act(proofFirst, { type: 'save_transaction', transaction: { date: '2026-10-12', kind: 'tax_payment', amountMinor: 10_000,
    filingId: proofFirst.filings[0].id, counterparty: '虚构税库', bankReference: 'TEST-OLD-BANK', reconciled: true } }), /已有|重复/);
});

test('proof bank links and originals survive v9 backup and are discoverable in the transaction entry selector', async () => {
  const state = bank(proof(fixture()));
  const restored = (await decodeBackup(await encodeBackup({ schema: 'indiebiz.backup.v9', createdAt: AT, state,
    blobs: state.attachments.map(item => ({ hash: item.sha256, content: toBase64(bytes(item.id)) })) }))).state;
  validateState(restored); assert.equal(restored.transactions.find(item => item.kind === 'tax_payment')?.filingEvidenceId, activeFilingEvidence(restored.filings[0])[0].id);
  const available = proof(fixture()), props = { state: available, services: {}, onAction: async () => {}, busy: false, notify: () => {}, period: '2026-10',
    setPeriod: () => {}, navigate: () => {}, transactionEntry: { draft: { kind: 'tax_payment' } } } as unknown as PageProps;
  const html = renderToStaticMarkup(createElement(Transactions, props));
  assert(html.includes('已核实的独立官方缴款证明')); assert(html.includes('TEST-PAYMENT-1')); assert(html.includes('100.04'));
  const tampered = structuredClone(restored); tampered.transactions.find(item => item.kind === 'tax_payment')!.amountMinor = 10_000;
  assert.throws(() => validateState(tampered), { code: 'FILING_PAYMENT_AMOUNT' });
});
