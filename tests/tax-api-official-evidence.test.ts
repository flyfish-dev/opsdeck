import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createJob, transitionJob, validateJob, validateTaxStoreState, hashJson, assertNoDuplicateSubmission } from '../server/workflow.mjs';
import { activeOfficialReceipts } from '../server/official-evidence.mjs';
import { taxOfficialEvidenceIssues } from '../src/tax/evidence-consistency';

const AT = '2026-12-15T09:00:00.000Z';
function draft(overrides = {}) {
  return createJob({ environment: 'production', tenantId: 'FIXTURE-ORG', taxpayerId: 'FIXTURE-TAXPAYER', taxpayerName: '仅用于测试的虚构主体', taxKind: 'pit_business_a', period: '2026-Q3', sourceBookId: 'FIXTURE-BOOK', sourceFilingId: 'FIXTURE-FILING', financialRevision: 7, snapshot: { fixtureOnly: true }, payload: { fixtureOnly: true }, expectedTaxMinor: 10000, ...overrides }, { now: AT });
}
function file(label = 'certificate-one') {
  const bytes = Buffer.from(JSON.stringify({ fixtureOnly: true, notAnOfficialDocument: true, label }));
  return { name: `${label}.json`, mime: 'application/json', base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
}
function evidence(job, overrides = {}) {
  return { kind: 'payment', taxKind: job.taxKind, period: job.period, taxpayerId: job.taxpayerId,
    documentType: 'tax_certificate_table', referenceType: 'certificate_number', reference: 'FIXTURE-CERT-ONE', noReferenceReason: '',
    occurredOn: '2026-10-15', officialDueMinor: null, paidMinor: 10004, principalMinor: null, scopeConfirmed: true,
    note: '测试夹具：仅有完税证明，实际已缴比原测算多四分钱，仍待核对本金。', confirmation: job.taxpayerId, evidence: file(), ...overrides };
}
function record(job, overrides = {}) { return transitionJob(job, { type: 'manual_evidence', evidence: evidence(job, overrides) }, { now: AT }); }
function submitted(job = draft()) {
  const reviewed = transitionJob(job, { type: 'review', financialRevision: job.financialRevision, formHash: job.formHash, acknowledged: true }, { now: AT });
  return transitionJob(reviewed, { type: 'begin_submit', financialRevision: job.financialRevision, formHash: job.formHash, confirmation: job.taxpayerId }, { now: AT });
}
function paidJob() {
  const unknown = transitionJob(submitted(), { type: 'transport_unknown', message: '仅测试未知结果后的人工核实' }, { now: AT });
  return transitionJob(unknown, { type: 'manual_resolution', resolution: { outcome: 'paid',
    externalReference: 'FIXTURE-DECLARATION-ORIGINAL', paymentReference: 'FIXTURE-PAYMENT-ORIGINAL', dueMinor: 10000, paidMinor: 10000,
    confirmation: unknown.taxpayerId, reason: '仅测试原先已经真实核验的申报与缴款事实', declarationEvidence: file('original-declaration'), paymentEvidence: file('original-payment'),
  } }, { now: AT });
}

test('only a tax certificate can be retained without a declaration number or invented success', () => {
  const original = transitionJob(submitted(), { type: 'transport_unknown', message: '测试发送结果未知' }, { now: AT });
  const result = record(original);
  assert.equal(result.status, 'unknown'); assert.equal(result.externalReference, original.externalReference);
  assert.deepEqual(result.payment, original.payment); assert.deepEqual(result.feedback, original.feedback);
  assert.equal(result.receipts.filter(item => item.kind === 'declaration' || item.kind === 'payment').length, 0);
  assert.equal(result.receipts[0].kind, 'official_evidence');
  assert.equal(result.receipts[0].data.paidMinor, 10004); assert.equal(result.expectedTaxMinor, 10000);
  assert.equal(result.receipts[0].data.principalMinor, null); assert.equal(result.events.at(-1).details.factsOnly, true);
  assert.throws(() => transitionJob(result, { type: 'archive' }), /真实申报/);
});

test('certificate with no printed number retains the blank and the verification explanation', () => {
  const result = record(draft(), { referenceType: 'none', reference: '', noReferenceReason: '测试截图原件未显示独立编号，已核对税号及所属期。' });
  assert.equal(result.receipts[0].reference, ''); assert.equal(result.externalReference, '');
  assert.throws(() => record(draft(), { referenceType: 'none', reference: '', noReferenceReason: '' }), /无编号|核对|无效/);
  assert.throws(() => record(draft(), { referenceType: 'none', reference: 'fake', noReferenceReason: '测试有效说明' }), /代造/);
});

test('a four-cent excess survives exact JSON export and independent persisted-store validation', () => {
  const result = record(draft(), { principalMinor: 10004 });
  const restored = JSON.parse(JSON.stringify(result));
  assert.doesNotThrow(() => validateJob(restored));
  assert.equal(restored.receipts[0].data.paidMinor - restored.expectedTaxMinor, 4);
  assert.equal(restored.receipts[0].data.principalMinor, 10004);
  assert.deepEqual(restored.payment, draft().payment);
});

test('split payments retain independent amounts, files and dates without claiming settlement', () => {
  const first = record(draft(), { reference: 'FIXTURE-INSTALLMENT-1', paidMinor: 6000, principalMinor: 6000 });
  const second = record(first, { reference: 'FIXTURE-INSTALLMENT-2', paidMinor: 4004, principalMinor: 4004, occurredOn: '2026-10-16', evidence: file('certificate-two') });
  assert.equal(activeOfficialReceipts(second).reduce((sum, item) => sum + item.data.paidMinor, 0), 10004);
  assert.equal(second.status, 'draft'); assert.equal(second.payment.status, 'unknown');
  assert.equal(second.receipts[0].data.occurredOn, '2026-10-15'); assert.equal(second.receipts[1].data.occurredOn, '2026-10-16');
});

test('retrying the same document is idempotent; changed amounts require an explicit correction', () => {
  const first = record(draft());
  const repeat = record(first);
  assert.equal(repeat.receipts.length, 1); assert.equal(repeat.receipts[0].id, first.receipts[0].id);
  assert.throws(() => record(first, { paidMinor: 10005 }), /已有记录/);
  assert.throws(() => record(first, { reference: 'ANOTHER-REFERENCE' }), /已有记录/);
  const corrected = record(first, { paidMinor: 10005, principalMinor: 10005, replacesReceiptId: first.receipts[0].id, correctionReason: '核对新取得的完整原件，修正誊写金额。' });
  assert.equal(corrected.receipts.length, 2); assert.equal(corrected.receipts[0].data.paidMinor, 10004);
  assert.equal(activeOfficialReceipts(corrected).length, 1); assert.equal(activeOfficialReceipts(corrected)[0].data.paidMinor, 10005);
  assert.throws(() => record(corrected, { replacesReceiptId: first.receipts[0].id, correctionReason: '不能再次更正旧节点。' }), /历史记录/);
});

test('unallocated aggregate certificates can be retained but cannot claim tax-specific principal', () => {
  const result = record(draft(), { scopeConfirmed: false, paidMinor: 30004 });
  assert.equal(result.receipts[0].data.scopeConfirmed, false); assert.equal(result.receipts[0].data.principalMinor, null);
  assert.throws(() => record(draft(), { scopeConfirmed: false, principalMinor: 10000 }), /核对税种/);
  assert.throws(() => record(draft(), { principalMinor: 10005 }), /本金不能大于/);
});

test('proof content cannot change taxpayer, period, tax kind or fractional cents', () => {
  for (const changes of [{ period: '2026-Q4' }, { taxKind: 'stamp' }, { taxpayerId: 'OTHER' }, { confirmation: 'OTHER' }]) assert.throws(() => record(draft(), changes), /纳税人/);
  for (const paidMinor of [NaN, Infinity, -1, 0, 0.93, 10000.04]) assert.throws(() => record(draft(), { paidMinor }), /整数分|大于零/);
  for (const occurredOn of ['2026-02-30', '2026-13-01', '2026-12-15T00:00:00Z']) assert.throws(() => record(draft(), { occurredOn }), /日期/);
  assert.throws(() => record(draft({ environment: 'sandbox' })), /正式环境/);
  assert.throws(() => record(draft({ taxKind: 'financial_statements' })), /不是缴税事项/);
});

test('payment proofs cannot masquerade as declaration references or declaration success', () => {
  assert.throws(() => record(draft(), { referenceType: 'declaration_number' }), /申报流水号/);
  assert.throws(() => record(draft(), { documentType: 'declaration_receipt' }), /证明类型/);
  const job = draft();
  const declared = transitionJob(job, { type: 'manual_evidence', evidence: { ...evidence(job), kind: 'declaration', documentType: 'declaration_query', referenceType: 'query_reference', noPaymentRequired: false, paidMinor: undefined, principalMinor: undefined } });
  assert.equal(declared.status, 'draft'); assert.equal(declared.externalReference, '');
  assert.throws(() => transitionJob(job, { type: 'manual_evidence', evidence: { ...evidence(job), kind: 'declaration', documentType: 'declaration_query', referenceType: 'query_reference', noPaymentRequired: true, paidMinor: undefined, principalMinor: undefined } }), /零应缴/);
});

test('evidence integrity is checked both at entry and after backup deserialization', () => {
  assert.throws(() => record(draft(), { evidence: { ...file(), sha256: '0'.repeat(64) } }), /摘要/);
  const result = record(draft());
  const changed = structuredClone(result); changed.receipts[0].data.evidence.base64 = Buffer.from('tampered').toString('base64');
  changed.receipts[0].sha256 = hashJson(changed.receipts[0].data);
  assert.throws(() => validateJob(changed), /摘要/);
  const wrongChain = structuredClone(result); wrongChain.receipts[0].data.replacesReceiptId = 'MISSING'; wrongChain.receipts[0].data.correctionReason = '测试缺失原始记录'; wrongChain.receipts[0].sha256 = hashJson(wrongChain.receipts[0].data);
  assert.throws(() => validateJob(wrongChain), /更正链/);
});

test('the same proof cannot be allocated again to another tax or period after restore', () => {
  const first = record(draft());
  const second = record(draft({ taxKind: 'stamp', sourceFilingId: 'FIXTURE-SECOND' }));
  const store = { schemaVersion: 1, revision: 1, createdAt: AT, updatedAt: AT, jobs: [first, second] };
  assert.throws(() => validateTaxStoreState(store), /另一任务/);
  store.jobs[1] = record(draft({ taxKind: 'stamp', sourceFilingId: 'FIXTURE-SECOND' }), { scopeConfirmed: false });
  assert.doesNotThrow(() => validateTaxStoreState(store));
});

test('retained proof blocks repeat API submission even when the local task still says draft', () => {
  const original = record(draft());
  const reviewed = transitionJob(original, { type: 'review', financialRevision: original.financialRevision, formHash: original.formHash, acknowledged: true }, { now: AT });
  assert.throws(() => transitionJob(reviewed, { type: 'begin_submit', financialRevision: reviewed.financialRevision, formHash: reviewed.formHash, confirmation: reviewed.taxpayerId }), /已有官方证明/);
  assert.throws(() => assertNoDuplicateSubmission([original], draft({ tenantId: 'SECOND-ORG' })), /已有官方证明/);
  assert.throws(() => assertNoDuplicateSubmission([original], draft({ period: '2026-Q4' })), /累计预缴/);
  assert.doesNotThrow(() => assertNoDuplicateSubmission([original], draft({ taxpayerId: 'OTHER-TAXPAYER' })));
});

test('new four-cent difference, unknown principal or unconfirmed scope preserve paid facts but block final archive', () => {
  const original = paidJob();
  assert.deepEqual(taxOfficialEvidenceIssues(original), []);
  for (const changes of [
    { paidMinor: 10004, principalMinor: 10004 },
    { paidMinor: 10000, principalMinor: null },
    { paidMinor: 10000, principalMinor: null, scopeConfirmed: false },
    { paidMinor: 10000, principalMinor: 9996 },
    { paidMinor: 10000, principalMinor: 10000, officialDueMinor: 10004 },
  ]) {
    const result = record(original, changes);
    assert.equal(result.status, 'paid'); assert.deepEqual(result.payment, original.payment); assert.deepEqual(result.feedback, original.feedback);
    assert(taxOfficialEvidenceIssues(result).length > 0);
    assert.throws(() => transitionJob(result, { type: 'archive' }, { now: AT }), error => error.code === 'OFFICIAL_EVIDENCE_UNRESOLVED');
    assert.equal(result.receipts.at(-1).data.paidMinor, changes.paidMinor);
  }
});

test('a documented correction that matches original paid facts restores archive without overwriting older originals', () => {
  const original = paidJob(), disputed = record(original);
  const previous = disputed.receipts.at(-1);
  const corrected = record(disputed, { paidMinor: 10000, principalMinor: 10000, officialDueMinor: 10000,
    replacesReceiptId: previous.id, correctionReason: '按完整原件核对，本金与原缴款结果一致，修正誊写差额。', evidence: file('corrected-full-original') });
  assert.deepEqual(taxOfficialEvidenceIssues(corrected), []);
  const archived = transitionJob(corrected, { type: 'archive' }, { now: AT });
  assert.equal(archived.status, 'archived'); assert.deepEqual(archived.payment, original.payment); assert.deepEqual(archived.feedback, original.feedback);
  assert.equal(archived.receipts.find(item => item.id === previous.id).data.paidMinor, 10004);
  assert.equal(archived.receipts.find(item => item.id === previous.id).data.evidence.sha256, previous.data.evidence.sha256);
  assert.equal(activeOfficialReceipts(archived).length, 1); assert.doesNotThrow(() => validateJob(JSON.parse(JSON.stringify(archived))));
});

test('certificates may use an actually printed per-payment number and distinct installments reconcile exactly', () => {
  let result = record(paidJob(), { referenceType: 'payment_number', reference: 'FIXTURE-INSTALLMENT-1', paidMinor: 6000, principalMinor: 6000 });
  assert(taxOfficialEvidenceIssues(result).length > 0, 'the remaining installment is not yet evidenced');
  result = record(result, { referenceType: 'payment_number', reference: 'FIXTURE-INSTALLMENT-2', paidMinor: 4000, principalMinor: 4000,
    occurredOn: '2026-10-16', evidence: file('second-real-installment') });
  assert.deepEqual(taxOfficialEvidenceIssues(result), []);
  assert.equal(transitionJob(result, { type: 'archive' }, { now: AT }).status, 'archived');
});

test('another print of the same payment does not become additional paid tax at finalization', () => {
  const first = record(paidJob(), { paidMinor: 10000, principalMinor: 10000 });
  assert.deepEqual(taxOfficialEvidenceIssues(first), []);
  const repeated = record(first, { documentType: 'tax_payment', referenceType: 'payment_number', reference: 'FIXTURE-PAYMENT-ORIGINAL',
    paidMinor: 10000, principalMinor: 10000, evidence: file('payment-slip-another-print') });
  assert.match(taxOfficialEvidenceIssues(repeated).join(' '), /同一笔付款/);
  assert.throws(() => transitionJob(repeated, { type: 'archive' }, { now: AT }), /同一笔付款/);
});

test('declaration supplements must agree with original identifier and explicit no-payment result', () => {
  const declaration = { kind: 'declaration', documentType: 'declaration_receipt', referenceType: 'declaration_number',
    reference: 'FIXTURE-DECLARATION-ORIGINAL', officialDueMinor: 10000, noPaymentRequired: false, paidMinor: undefined, principalMinor: undefined,
    evidence: file('additional-declaration') };
  assert.deepEqual(taxOfficialEvidenceIssues(record(paidJob(), declaration)), []);
  assert.match(taxOfficialEvidenceIssues(record(paidJob(), { ...declaration, reference: 'FIXTURE-DIFFERENT-DECLARATION' })).join(' '), /申报编号不一致/);
  assert.match(taxOfficialEvidenceIssues(record(paidJob(), { ...declaration, officialDueMinor: 0, noPaymentRequired: true })).join(' '), /无需缴款/);
  const unknown = transitionJob(submitted(draft({ expectedTaxMinor: 0 })), { type: 'transport_unknown', message: '测试零应缴核对' }, { now: AT });
  const zero = transitionJob(unknown, { type: 'manual_resolution', resolution: { outcome: 'succeeded', dueMinor: 0,
    externalReference: declaration.reference, confirmation: unknown.taxpayerId, noPaymentRequired: true,
    reason: '测试已核对官方结果明确无需缴款', declarationEvidence: file('zero-declaration'),
  } }, { now: AT });
  const result = record(zero, { ...declaration, officialDueMinor: 0, noPaymentRequired: true });
  assert.deepEqual(taxOfficialEvidenceIssues(result), []);
  assert.equal(transitionJob(result, { type: 'archive' }, { now: AT }).status, 'archived');
});
