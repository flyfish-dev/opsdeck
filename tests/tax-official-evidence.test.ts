import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyAction, createEmptyState, validateState } from '../src/core';
import {
  activeFilingEvidence, filingEvidenceScope, filingEvidenceSummary, resolveFilingEvidence, verifiedFilingPayments,
} from '../src/core/filing-evidence';
import type { FilingOfficialEvidenceInput, PlatformAction, PlatformState } from '../src/core/types';
import { decodeBackup, encodeBackup, fromBase64, toBase64 } from '../src/platform/backup';
import { restoreWorkspaceBackup } from '../src/platform/recovery';
import { attachmentRelations } from '../src/workspace/attachment-relations';
import { FilingOfficialEvidenceForm } from '../src/workspace/FilingEvidence';

const AT = '2026-12-15T10:00:00.000Z';
const act = (state: PlatformState, action: PlatformAction) => applyAction(state, action, { at: AT, actor: '独立官方证明测试 · 虚构材料' });
function fixture() {
  let state = createEmptyState({ at: AT });
  state = act(state, { type: 'save_profile', profile: { name: '虚构证明测试主体', creditCode: '000000000000000000',
    operatorName: '测试人员', accountingStart: '2026-01', registrationDate: '2026-01-01', taxPeriod: 'monthly',
    collectionMethod: 'accounting', taxIdentityConfirmed: true, ownerDeductionElection: 'comprehensive', deductionsConfirmed: true } });
  state = act(state, { type: 'generate_filing', period: '2026-11' });
  // A fixed synthetic estimate isolates proof handling from tax-rate tests.
  state.filings[0].calculation.pitDueMinor = 10000;
  state.filings[0].calculation.totalDueMinor = 10000;
  const blobs = new Map<string, Uint8Array>();
  for (const id of ['certificate', 'declaration', 'installment-1', 'installment-2', 'supplement']) {
    const bytes = new TextEncoder().encode(`SYNTHETIC TEST EVIDENCE ONLY: ${id}`);
    const hash = createHash('sha256').update(bytes).digest('hex'); blobs.set(hash, bytes);
    state = act(state, { type: 'add_attachment', attachment: { id, name: `${id}.txt`, mime: 'text/plain', size: bytes.length, sha256: hash, storageKey: hash, createdAt: AT } });
  }
  return { state, blobs };
}
function payment(overrides: Partial<Extract<FilingOfficialEvidenceInput, { kind: 'payment' }>> = {}): FilingOfficialEvidenceInput {
  return { kind: 'payment', taxKind: 'pit_business_a', documentType: 'tax_certificate_table', referenceType: 'certificate_number',
    reference: 'TEST-CERTIFICATE-001', noReferenceReason: '', attachmentIds: ['certificate'], occurredOn: '2026-12-10',
    scopeConfirmed: true, officialDueMinor: 10000, paidMinor: 10000, principalMinor: 10000, note: '虚构测试材料，已核对单一范围。', ...overrides };
}
function declaration(overrides: Partial<Extract<FilingOfficialEvidenceInput, { kind: 'declaration' }>> = {}): FilingOfficialEvidenceInput {
  return { kind: 'declaration', taxKind: 'pit_business_a', documentType: 'declaration_query', referenceType: 'query_reference',
    reference: 'TEST-QUERY-001', noReferenceReason: '', attachmentIds: ['declaration'], occurredOn: '2026-12-09',
    scopeConfirmed: true, officialDueMinor: 10000, noPaymentRequired: false, note: '虚构已申报结果查询。', ...overrides };
}
function save(state: PlatformState, evidence: FilingOfficialEvidenceInput, id = state.filings[0].id) {
  return act(state, { type: 'record_filing_evidence', id, evidence });
}

test('a payment certificate saves before export, keeps declaration unknown and does not invent accounting or another tax result', () => {
  const { state: before } = fixture(), snapshot = structuredClone(before.filings[0].calculation);
  const state = save(before, payment()), filing = state.filings[0];
  validateState(state);
  assert.equal(filing.status, 'draft'); assert.equal(filing.externalReference, ''); assert.equal(filing.submittedAt, '');
  assert.equal(filing.paidMinor, 0); assert.equal(filing.paymentReference, ''); assert.equal(filing.archivedAt, '');
  assert.deepEqual(filing.calculation, snapshot);
  assert.deepEqual(state.transactions, before.transactions); assert.deepEqual(state.vouchers, before.vouchers);
  assert.deepEqual(state.apiTaxRecords, before.apiTaxRecords);
  assert.equal(filing.officialEvidence?.length, 1);
  assert.equal(filing.officialEvidence?.[0].referenceType, 'certificate_number');
  const [summary] = filingEvidenceSummary(filing);
  assert.equal(summary.taxKind, 'pit_business_a'); assert.equal(summary.declarationConfirmed, false); assert.equal(summary.complete, false);
  assert.equal(filingEvidenceSummary(filing).length, 1, 'VAT and stamp are not marked complete');
  assert.equal(state.financialRevision, before.financialRevision + 1, 'new prepayment facts invalidate later draft calculations');
  assert.throws(() => act(state, { type: 'archive_filing', id: filing.id }), /缴款|未完成|回执|完成/);
});

test('historical proofs remain recordable after the book revision changes and without exporting a new filing', () => {
  let { state } = fixture();
  state = act(state, { type: 'save_profile', profile: { phone: 'TEST-UPDATED-PROFILE' } });
  assert.notEqual(state.filings[0].sourceRevision, state.financialRevision);
  state = save(state, payment()); state = save(state, declaration());
  assert.equal(activeFilingEvidence(state.filings[0]).length, 2);
  assert.equal(filingEvidenceSummary(state.filings[0])[0].complete, true);
  assert.equal(state.filings[0].status, 'draft');
  assert.equal(state.filings[0].externalReference, '', 'individual proof references never become an aggregate declaration number');
});

test('an official original without a separate number needs an explanation and keeps the official reference blank', () => {
  const { state: before } = fixture();
  const input = payment({ referenceType: 'none', reference: '', noReferenceReason: '原件显示主体、税种、属期和金额，没有独立编号。' });
  const state = save(before, input), record = state.filings[0].officialEvidence![0];
  assert.equal(record.reference, ''); assert(record.id); assert.notEqual(record.id, record.reference);
  assert.throws(() => save(before, payment({ referenceType: 'none', reference: '', noReferenceReason: '' })), /说明/);
  assert.throws(() => save(before, payment({ referenceType: 'none', reference: 'MADE-UP', noReferenceReason: '原件没有独立编号。' })), /留空|编造/);
});

test('unconfirmed or multi-scope material is retained without treating its full amount as current-period principal', () => {
  const { state: before } = fixture();
  const state = save(before, payment({ scopeConfirmed: false, officialDueMinor: null, principalMinor: null }));
  assert.equal(filingEvidenceSummary(state.filings[0])[0].paidMinor, 0);
  assert.equal(filingEvidenceSummary(state.filings[0])[0].unverifiedCount, 1);
  assert.deepEqual(verifiedFilingPayments(state), []);
  assert.throws(() => save(before, payment({ scopeConfirmed: false, officialDueMinor: null })), /本金|范围/);
  assert.throws(() => save(before, payment({ scopeConfirmed: false, principalMinor: null })), /范围|应缴/);
});

test('zero tax estimates do not prove filing or no payment; actual declared-zero evidence can be retained independently', () => {
  const { state: before } = fixture(); before.filings[0].calculation.totalDueMinor = 0; before.filings[0].calculation.pitDueMinor = 0;
  assert.deepEqual(filingEvidenceSummary(before.filings[0]), []);
  const declared = save(before, declaration({ officialDueMinor: 0 }));
  assert.equal(filingEvidenceSummary(declared.filings[0])[0].complete, false);
  const noPayment = save(before, declaration({ officialDueMinor: 0, noPaymentRequired: true }));
  assert.equal(filingEvidenceSummary(noPayment.filings[0])[0].complete, true);
  assert.equal(noPayment.filings[0].status, 'draft');
  assert.throws(() => save(before, declaration({ officialDueMinor: 100, noPaymentRequired: true })), /无需缴款/);
  assert.throws(() => save(before, payment({ paidMinor: 0, principalMinor: 0 })), /正数|零申报/);
});

test('declared but unpaid tax remains separate from payment completion', () => {
  const state = save(fixture().state, declaration());
  const [summary] = filingEvidenceSummary(state.filings[0]);
  assert.equal(summary.declarationConfirmed, true); assert.equal(summary.paidMinor, 0);
  assert.equal(summary.remainingMinor, 10000); assert.equal(summary.complete, false);
  assert.equal(state.transactions.length, 0);
});

test('distinct payment slips preserve partial payments, and later declaration proof does not count the payments twice', () => {
  let { state } = fixture();
  state = save(state, payment({ documentType: 'tax_payment', referenceType: 'payment_number', reference: 'TEST-PAY-1', attachmentIds: ['installment-1'], paidMinor: 6000, principalMinor: 6000 }));
  assert.equal(filingEvidenceSummary(state.filings[0])[0].remainingMinor, 4000);
  state = save(state, payment({ documentType: 'tax_payment', referenceType: 'payment_number', reference: 'TEST-PAY-2', attachmentIds: ['installment-2'], paidMinor: 4000, principalMinor: 4000, occurredOn: '2026-12-11' }));
  let summary = filingEvidenceSummary(state.filings[0])[0];
  assert.equal(summary.paidMinor, 10000); assert.equal(summary.remainingMinor, 0); assert.equal(summary.complete, false);
  state = save(state, declaration()); summary = filingEvidenceSummary(state.filings[0])[0];
  assert.equal(summary.paidMinor, 10000); assert.equal(summary.complete, true);
  assert.equal(activeFilingEvidence(state.filings[0]).length, 3);
});

test('four fen of real excess and unknown mixed principal are preserved without rounding or rewriting the estimate', () => {
  const { state: before } = fixture();
  let state = save(before, payment({ paidMinor: 10004, principalMinor: 10004 }));
  const [summary] = filingEvidenceSummary(state.filings[0]);
  assert.equal(summary.paidMinor, 10004); assert.equal(summary.overpaidMinor, 4); assert.equal(summary.estimateDifferenceMinor, 4);
  assert.equal(summary.complete, false); assert.equal(state.filings[0].calculation.pitDueMinor, 10000);
  state = save(before, payment({ paidMinor: 10004, principalMinor: null }));
  assert.deepEqual(verifiedFilingPayments(state), []);
  assert.equal(filingEvidenceSummary(state.filings[0])[0].unknownPrincipalCount, 1);
  assert.throws(() => save(before, payment({ paidMinor: 10000.04 })), /整数分/);
  assert.throws(() => save(before, payment({ principalMinor: 10001 })), /不能超过/);
});

test('a different print of the same payment is not silently summed as another installment', () => {
  let { state } = fixture(); state = save(state, payment());
  state = save(state, payment({ documentType: 'tax_payment', referenceType: 'payment_number', reference: 'TEST-PAY-SAME-FACT', attachmentIds: ['supplement'] }));
  const [summary] = filingEvidenceSummary(state.filings[0]);
  assert.equal(summary.paymentConflict, true); assert.equal(summary.complete, false);
  assert.equal(summary.remainingMinor, null); assert.equal(summary.overpaidMinor, null); assert.equal(summary.estimateDifferenceMinor, null);
});

test('identical saves are idempotent while duplicate official references and originals with conflicting facts reject atomically', () => {
  const input = payment(); let state = save(fixture().state, input);
  const before = structuredClone(state);
  state = save(state, input); assert.equal(state.filings[0].officialEvidence?.length, 1);
  assert.equal(verifiedFilingPayments(state).length, 1);
  assert.throws(() => save(state, payment({ paidMinor: 9999, principalMinor: 9999 })), /补充|更正/);
  assert.throws(() => save(state, payment({ reference: 'TEST-NEW-NUMBER-SAME-ORIGINAL' })), /补充|更正/);
  assert.deepEqual(before.filings, state.filings);
});

test('an explicit correction retains prior originals and audit, and cannot branch an already corrected record', () => {
  let { state } = fixture(); state = save(state, payment()); const original = state.filings[0].officialEvidence![0];
  state = save(state, payment({ replacesEvidenceId: original.id, correctionReason: '核对原件后将实际金额更正为一百元零四分。',
    paidMinor: 10004, principalMinor: 10004, attachmentIds: ['supplement'] }));
  assert.equal(state.filings[0].officialEvidence?.length, 2);
  assert.deepEqual(state.filings[0].officialEvidence?.[0], original);
  assert.equal(activeFilingEvidence(state.filings[0]).length, 1);
  assert.equal(verifiedFilingPayments(state)[0].principalMinor, 10004);
  assert.equal(resolveFilingEvidence(state, original.id)?.evidence.paidMinor, 10004);
  assert.throws(() => act(state, { type: 'remove_attachment', id: 'certificate' }), /不能删除/);
  assert(attachmentRelations(state, 'certificate').some(value => /缴款|官方证明/.test(value)));
  assert.throws(() => save(state, payment({ replacesEvidenceId: original.id, correctionReason: '并行更正旧记录。' })), /已有更新|最新证明/);
  assert(state.auditLog.some(entry => entry.action === 'record_filing_evidence' && /更正|补充/.test(entry.detail)));
});

test('the same original cannot confirm its full value under another tax, period or duplicate filing', () => {
  let { state } = fixture(); state = save(state, payment());
  assert.throws(() => save(state, payment({ taxKind: 'vat_small' })), /另一税种|汇总全额|重复计入/);
  state = act(state, { type: 'generate_filing', period: '2026-12' });
  assert.throws(() => save(state, payment(), state.filings[1].id), /另一税种或所属期|汇总全额/);
  const unconfirmed = save(state, payment({ scopeConfirmed: false, officialDueMinor: null, principalMinor: null }), state.filings[1].id);
  assert.equal(unconfirmed.filings[1].officialEvidence?.length, 1);
  state = act(state, { type: 'generate_filing', period: '2026-11' });
  assert.throws(() => save(state, payment(), state.filings[2].id), /另一份底稿/);
  assert.equal(filingEvidenceScope({ taxpayerId: 'TEST', taxKind: 'pit_business_a', period: '2026-03' }), filingEvidenceScope({ taxpayerId: 'TEST', taxKind: 'pit_business_a', period: '2026-Q1' }));
});

test('a linked bank payment can acquire more originals without changing its evidence ID or economic facts', () => {
  let { state } = fixture(); state = save(state, payment({ officialDueMinor: null }));
  const original = state.filings[0].officialEvidence![0];
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-12-10', kind: 'tax_payment', amountMinor: 10000,
    counterparty: '虚构税务机关', bankReference: 'TEST-BANK-DEBIT-001', reconciled: true, filingEvidenceId: original.id } });
  state = act(state, { type: 'generate_vouchers', period: '2026-12' });
  for (const voucher of state.vouchers.filter(item => item.status === 'draft')) {
    state = act(state, { type: 'review_voucher', id: voucher.id });
    state = act(state, { type: 'post_voucher', id: voucher.id });
  }
  const transactions = structuredClone(state.transactions), vouchers = structuredClone(state.vouchers);
  state = save(state, payment({ replacesEvidenceId: original.id, correctionReason: '补充同一笔税款的官方明细原件。', attachmentIds: ['certificate', 'supplement'] }));
  validateState(state);
  assert.deepEqual(state.transactions, transactions); assert.deepEqual(state.vouchers, vouchers);
  assert.equal(state.transactions[0].filingEvidenceId, original.id);
  const current = resolveFilingEvidence(state, original.id)!.evidence;
  assert.notEqual(current.id, original.id); assert.deepEqual(current.attachmentIds, ['certificate', 'supplement']);
  assert.equal(original.officialDueMinor, null); assert.equal(current.officialDueMinor, 10000, 'later official assessment does not change the actual bank debit');
  state = save(state, declaration()); validateState(state);
  assert.deepEqual(state.transactions, transactions); assert.deepEqual(state.vouchers, vouchers);
  assert.equal(filingEvidenceSummary(state.filings[0])[0].complete, true);
  assert.throws(() => save(state, payment({ replacesEvidenceId: current.id, correctionReason: '试图更改已经入账的实际金额。', paidMinor: 9999, principalMinor: 9999 })), /已关联银行流水/);
  assert.throws(() => save(state, payment({ replacesEvidenceId: current.id, correctionReason: '试图更改已经入账的实际日期。', occurredOn: '2026-12-11' })), /已关联银行流水/);
  const damaged = structuredClone(state); damaged.filings[0].officialEvidence!.find(record => record.id === current.id)!.occurredOn = '2026-12-11';
  assert.throws(() => validateState(damaged), /原付款事实|关联/);
});

test('confirmed official facts protect affected historical documents while allowing a missing bank interest fact to be recorded', () => {
  let { state } = fixture();
  state = act(state, { type: 'save_invoice', invoice: { number: 'TEST-HISTORY-INVOICE', date: '2026-11-05', direction: 'sales',
    counterparty: '虚构客户', netMinor: 10000, taxMinor: 100, grossMinor: 10100 } });
  const invoiceId = state.invoices[0].id, snapshot = structuredClone(state.filings[0].calculation);
  state = save(state, declaration());
  assert.equal(state.filings[0].status, 'draft');
  assert.throws(() => act(state, { type: 'delete_invoice', id: invoiceId, reason: '已办理申报后尝试删除历史资料。' }), /正式申报|缴款回执/);
  state = act(state, { type: 'save_transaction', transaction: { date: '2026-11-30', kind: 'bank_interest', amountMinor: 4,
    counterparty: '虚构经营账户银行', bankReference: 'TEST-LATE-INTEREST', reconciled: true } });
  assert.equal(state.transactions[0].amountMinor, 4); assert.deepEqual(state.filings[0].calculation, snapshot);
  assert.equal(state.filings[0].officialEvidence?.length, 1);
  assert.throws(() => act(state, { type: 'submit_filing', id: state.filings[0].id, externalReference: 'TEST-AGGREGATE', receiptAttachmentIds: ['declaration'] }), /分税种|整期/);
  assert.throws(() => act(state, { type: 'pay_filing', id: state.filings[0].id, paymentReference: 'TEST-AGGREGATE-PAY', paymentAttachmentIds: ['certificate'], paidMinor: 10000 }), /独立官方证明|重复登记/);
});

test('payment evidence cannot masquerade as declaration proof and financial statements cannot acquire a payment', () => {
  const { state } = fixture();
  assert.throws(() => save(state, declaration({ documentType: 'tax_certificate_table', referenceType: 'certificate_number' })), /完税证明用于缴款/);
  assert.throws(() => save(state, payment({ taxKind: 'financial_statements' })), /不是缴款税种/);
  assert.throws(() => save(state, payment({ taxKind: 'pit_business_b' })), /税种或所属期/);
  assert.throws(() => save(state, payment({ attachmentIds: [] })), /官方原件/);
  assert.throws(() => save(state, payment({ attachmentIds: ['not-present'] })), /不存在|为空/);
});

test('restore validates evidence scope, money, nonempty originals and correction chains before writes', () => {
  const state = save(fixture().state, payment());
  for (const corrupt of [
    (s: PlatformState) => { s.filings[0].officialEvidence![0].taxpayerId = 'OTHER'; },
    (s: PlatformState) => { s.filings[0].officialEvidence![0].period = '2026-10'; },
    (s: PlatformState) => { s.filings[0].officialEvidence![0].attachmentIds = []; },
    (s: PlatformState) => { const record = s.filings[0].officialEvidence![0]; if (record.kind === 'payment') record.principalMinor = 20000; },
    (s: PlatformState) => { s.filings[0].officialEvidence![0].replacesEvidenceId = 'MISSING'; s.filings[0].officialEvidence![0].correctionReason = '虚构不完整更正链。'; },
  ]) { const copy = structuredClone(state); corrupt(copy); assert.throws(() => validateState(copy)); }
});

test('old v9 remains readable and full backup restore keeps proof identities, four-fen differences and every original byte', async () => {
  const { state: before, blobs } = fixture(); validateState(before); assert.equal(before.filings[0].officialEvidence, undefined);
  const state = save(before, payment({ paidMinor: 10004, principalMinor: 10004 }));
  const bytes = await encodeBackup({ schema: 'indiebiz.backup.v9', createdAt: AT, state, blobs: [...blobs].map(([hash, value]) => ({ hash, content: toBase64(value) })) });
  const payload = await decodeBackup(bytes); assert.deepEqual(payload.state, state);
  for (const blob of payload.blobs) assert.deepEqual(fromBase64(blob.content), blobs.get(blob.hash));
  const savedBlobs = new Map<string, Uint8Array>(); let published: PlatformState | undefined;
  const restored = await restoreWorkspaceBackup({ key: 'main', bytes, expectedRevision: 7 }, {
    recoveryRevision: async () => 7, putBlob: async (hash, value) => { savedBlobs.set(hash, value); },
    saveState: async (_key, document, expectedRevision, recovery) => { assert.equal(expectedRevision, 7); assert.equal(recovery, true); published = document; },
  });
  assert.equal(restored.revision, 8); assert.equal(published, restored);
  assert.deepEqual(restored.filings, state.filings); assert.equal(filingEvidenceSummary(restored.filings[0])[0].overpaidMinor, 4);
  for (const [hash, value] of blobs) assert.deepEqual(savedBlobs.get(hash), value);
});

test('the actual certificate form has a payment identity and optional later declaration rather than a required declaration number', () => {
  const { state } = fixture(); let called = 0;
  const services = { uploadAttachment: async () => { throw new Error('no upload in render'); }, openAttachment: async () => {},
    exportBackup: async () => {}, importBackup: async () => {}, exportReport: async () => {}, exportFiling: async () => {}, loadDemo: async () => {}, resetDemo: async () => {} };
  const html = renderToStaticMarkup(createElement(FilingOfficialEvidenceForm, { state, filing: state.filings[0], services, busy: false,
    kind: 'payment', onAction: async () => { called++; }, notify: () => { called++; }, onClose: () => {} }));
  assert.equal(called, 0); assert.match(html, /只有完税证明也可以先保存/);
  assert.match(html, /完税证明号码/); assert.match(html, /原件无独立编号/); assert.match(html, /其中已核实税款本金/);
  assert.match(html, /尚未取得可留空/); assert.match(html, /跨税种、跨属期汇总/);
  assert.doesNotMatch(html, /官方申报编号/); assert.doesNotMatch(html, /官方申报回执（必填）/);
  assert.match(html, /保存缴款证明/);
});
