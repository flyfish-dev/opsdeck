import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createJob, transitionJob, computeIdempotencyKey, assertNoDuplicateSubmission, recoverInterruptedJobs, validateJob, validateTaxStoreState, canonicalJson } from '../server/workflow.mjs';
import { openTaxStore } from '../server/store.mjs';

const AT = '2026-12-09T03:00:00.000Z';
const LATER = '2026-12-09T03:01:00.000Z';
function draft(overrides: Record<string, unknown> = {}) {
  return createJob({ environment: 'production', tenantId: 'TEST-ORG', taxpayerId: 'TEST-TAXPAYER-ONLY', taxpayerName: '纯测试主体', taxKind: 'pit_business_a', period: '2026-11', sourceBookId: 'TEST-BOOK', sourceFilingId: 'TEST-FILING', financialRevision: 7, snapshot: { revenueMinor: 50000 }, payload: { orgId: 'TEST-ORG', fields: { a: '500.00', b: '10.00' } }, expectedTaxMinor: 1000, ...overrides }, { now: AT });
}
function reviewed(job = draft()) { return transitionJob(job, { type: 'review', financialRevision: job.financialRevision, formHash: job.formHash, acknowledged: true }, { now: AT }); }
function submitting(job = reviewed()) { return transitionJob(job, { type: 'begin_submit', financialRevision: job.financialRevision, formHash: job.formHash, confirmation: job.taxpayerId }, { now: AT }); }
function accepted(job = submitting()) { return transitionJob(job, { type: 'accepted', taskId: 'TASK-TEST-1' }, { now: AT }); }
function feedback(job = accepted(), overrides: Record<string, unknown> = {}) {
  return transitionJob(job, { type: 'feedback', feedback: { source: 'provider', taskId: job.providerTaskId, outcome: 'succeeded', message: '申报结果测试夹具', reference: 'TEST-REFERENCE', raw: { sbztbj: '5', sbzt: '申报成功,无需缴款' }, noPaymentRequired: true, receivedAt: AT, ...overrides } }, { now: AT });
}
async function temporary(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'opsdeck-tax-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('tax workflow binds idempotency to form, revision, taxpayer, period and environment', () => {
  const job = draft();
  const reordered = draft({ payload: { fields: { b: '10.00', a: '500.00' }, orgId: 'TEST-ORG' } });
  assert.equal(job.formHash, reordered.formHash);
  assert.equal(job.idempotencyKey, reordered.idempotencyKey);
  for (const overrides of [{ environment: 'sandbox' }, { period: '2026-10' }, { financialRevision: 8 }, { taxpayerId: 'ANOTHER-TAXPAYER' }, { payload: { amount: '0.00' } }]) assert.notEqual(job.idempotencyKey, draft(overrides).idempotencyKey);
  assert.equal(job.idempotencyKey, computeIdempotencyKey(job));
});

test('tax workflow rejects non-JSON forms and enterprise tax in PIT-only sandbox', () => {
  for (const payload of [{ value: NaN }, { value: undefined }, { value: new Date() }, { value: [1, , 2] }]) assert.throws(() => draft({ payload }));
  assert.throws(() => draft({ taxKind: 'vat_small', environment: 'sandbox' }), /个税/);
  assert.throws(() => draft({ payload: {} }), /不能为空/);
  assert.throws(() => draft({ expectedTaxMinor: 0.2 }), /整数分/);
});

test('review and submission require exact saved snapshot and explicit taxpayer confirmation', () => {
  const job = draft();
  assert.throws(() => transitionJob(job, { type: 'review', financialRevision: 8, formHash: job.formHash, acknowledged: true }), /重新生成/);
  assert.throws(() => transitionJob(job, { type: 'review', financialRevision: 7, formHash: job.formHash }), /核对/);
  const ready = reviewed(job);
  assert.throws(() => transitionJob(ready, { type: 'begin_submit', financialRevision: 7, formHash: job.formHash, confirmation: 'WRONG' }), /纳税人/);
  const sent = submitting(ready);
  assert.equal(sent.status, 'submitting'); assert.equal(sent.attempts, 1); assert.equal(job.status, 'draft');
  assert.throws(() => submitting(sent), /重复提交/);
});

test('changed payload or another ledger cannot bypass the same taxpayer and period submission lock', () => {
  const pending = submitting();
  const replacement = draft({ sourceBookId: 'SECOND-BOOK', financialRevision: 99, payload: { changed: true } });
  assert.notEqual(pending.idempotencyKey, replacement.idempotencyKey);
  assert.equal(pending.submissionScopeKey, replacement.submissionScopeKey);
  assert.throws(() => assertNoDuplicateSubmission([pending], replacement), /已有申报任务/);
  assert.doesNotThrow(() => assertNoDuplicateSubmission([pending], pending));
  assert.doesNotThrow(() => assertNoDuplicateSubmission([pending], draft({ environment: 'sandbox' })));
});

test('transport uncertainty cannot become retryable; known task stays available for polling', () => {
  const unknown = transitionJob(submitting(), { type: 'transport_unknown', message: '请求超时' }, { now: LATER });
  assert.equal(unknown.status, 'unknown'); assert.throws(() => reviewed(unknown)); assert.throws(() => submitting(unknown));
  assert.throws(() => assertNoDuplicateSubmission([unknown], draft()), /查询原任务/);
  const known = transitionJob(accepted(), { type: 'transport_unknown', message: '查询超时' });
  assert.equal(known.status, 'processing'); assert.equal(known.providerTaskId, 'TASK-TEST-1');
});

test('crash recovery converts unacknowledged send intents to unknown, never automatically resends', () => {
  const original = submitting();
  const recovered = recoverInterruptedJobs([original], { now: LATER })[0];
  assert.equal(original.status, 'submitting'); assert.equal(recovered.status, 'unknown'); assert.equal(recovered.attempts, 1);
  assert.equal(recovered.events.at(-1).actor, '系统恢复');
  assert.equal(recoverInterruptedJobs([recovered], { now: LATER })[0].events.length, recovered.events.length);
});

test('provider acknowledgement alone is processing and cannot be archived', () => {
  const job = accepted(); assert.equal(job.status, 'processing'); assert.equal(job.payment.status, 'unknown'); assert.equal(job.receipts.length, 0);
  assert.throws(() => transitionJob(job, { type: 'archive' }), /真实/);
  assert.throws(() => transitionJob(job, { type: 'accepted', taskId: 'DIFFERENT-TASK' }), /不可替换/);
  assert.throws(() => feedback(job, { taskId: 'WRONG' }), /不符/);
  assert.throws(() => feedback(job, { source: 'user' }), /真实反馈/);
});

test('zero tax amount is insufficient evidence of no payment, and paid status needs provider evidence', () => {
  const unknownPayment = feedback(accepted(), { noPaymentRequired: false, dueMinor: 0 });
  assert.equal(unknownPayment.status, 'succeeded'); assert.equal(unknownPayment.payment.status, 'unknown');
  assert.throws(() => transitionJob(unknownPayment, { type: 'archive' }), /缴款/);
  const dueZero = feedback(accepted(), { outcome: 'payment_due', dueMinor: 0, noPaymentRequired: false });
  assert.equal(dueZero.payment.status, 'due'); assert.throws(() => transitionJob(dueZero, { type: 'archive' }), /缴款/);
  assert.throws(() => feedback(accepted(), { dueMinor: 100, noPaymentRequired: true }), /冲突/);
});

test('explicit no-payment success can archive with immutable evidence and audit chain', () => {
  const succeeded = feedback(); assert.equal(succeeded.payment.status, 'not_required'); assert.equal(succeeded.receipts.length, 1);
  const archived = transitionJob(succeeded, { type: 'archive' }, { now: LATER });
  assert.equal(archived.status, 'archived'); assert.equal(archived.archivedAt, LATER);
  assert.equal(archived.receipts[0].data.sbztbj, '5'); assert.doesNotThrow(() => validateJob(archived));
  assert.throws(() => assertNoDuplicateSubmission([archived], draft()), /已有申报任务/);
});

test('separate tax-bureau payment facts complete the payment lifecycle without creating a bank entry', () => {
  let job = feedback(accepted(), { outcome: 'payment_due', noPaymentRequired: false, dueMinor: 1000, raw: { sbztbj: '6' } });
  assert.equal(job.status, 'payment_due'); assert.equal(job.payment.paidMinor, null);
  job = feedback(job, { outcome: 'paid', noPaymentRequired: false, dueMinor: 1000, paidMinor: 1000, paymentReference: 'TEST-PAYMENT-REFERENCE', raw: { sbztbj: '7' }, receivedAt: LATER });
  assert.equal(job.status, 'paid'); assert.equal(job.payment.reference, 'TEST-PAYMENT-REFERENCE'); assert.equal(job.receipts.filter(r => r.kind === 'payment').length, 1);
  assert.equal(transitionJob(job, { type: 'archive' }).status, 'archived');
  const ignored = feedback(job, { outcome: 'payment_due', receivedAt: LATER }); assert.equal(ignored.status, 'paid'); assert.match(ignored.lastError, /冲突/); assert.equal(ignored.events.at(-1).details.ignoredFeedback.outcome, 'payment_due');
});

test('stale or contradictory feedback cannot regress observed success or payment', () => {
  const succeeded = feedback(accepted(), { receivedAt: LATER });
  const stale = feedback(succeeded, { receivedAt: AT }); assert.equal(stale.status, 'succeeded'); assert.equal(stale.events.at(-1).details.reason, 'stale');
  for (const outcome of ['processing', 'unknown', 'rejected']) { const unchanged = feedback(succeeded, { outcome, receivedAt: LATER }); assert.equal(unchanged.status, 'succeeded'); assert.match(unchanged.lastError, /冲突/); assert.equal(unchanged.events.at(-1).details.ignoredFeedback.outcome, outcome); }
  const failed = transitionJob(submitting(), { type: 'provider_rejected', message: '明确未受理' });
  assert.equal(failed.status, 'failed'); assert.doesNotThrow(() => assertNoDuplicateSubmission([failed], draft()));
  assert.throws(() => transitionJob(accepted(), { type: 'provider_rejected', message: '查询错误' }), /明确拒绝/);
});

test('manual follow-up cannot masquerade as API correction or payment; completion requires hashed evidence', () => {
  const good = feedback();
  let job = transitionJob(good, { type: 'follow_up', kind: 'correction', note: '已向主管税务机关申请核对' });
  assert.equal(job.status, 'succeeded'); assert.throws(() => transitionJob(job, { type: 'archive' }), /未完成/);
  const followUpId = job.followUps[0].id;
  assert.throws(() => transitionJob(job, { type: 'follow_up', kind: 'correction', followUpId, note: '已完成', externalReference: 'TEST' }), /凭证/);
  const bytes = Buffer.from('OFFICIAL-EVIDENCE-TEST-FIXTURE');
  const evidence = { name: 'test.txt', mime: 'text/plain', sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
  assert.throws(() => transitionJob(job, { type: 'follow_up', kind: 'correction', followUpId, note: '完成', externalReference: 'TEST', evidence: { ...evidence, sha256: 'wrong' } }), /摘要/);
  job = transitionJob(job, { type: 'follow_up', kind: 'correction', followUpId, note: '税局确认已办结', externalReference: 'TEST-OFFICIAL-REF', evidence });
  assert.equal(job.followUps[0].status, 'completed'); assert.equal(job.status, 'succeeded'); assert.equal(job.externalReference, good.externalReference);
  assert.equal(transitionJob(job, { type: 'archive' }).status, 'archived');
});

test('workflow snapshots and evidence are detached copies and corrupted state chains fail closed', () => {
  const input = { nested: { amount: '10.00' } }; const job = draft({ payload: input }); input.nested.amount = '90.00';
  assert.equal(job.payload.nested.amount, '10.00');
  const mutated = structuredClone(job); mutated.payload.nested.amount = '0.00'; assert.throws(() => validateJob(mutated), /摘要/);
  const badAudit = structuredClone(job); badAudit.events[0].from = 'paid'; assert.throws(() => validateJob(badAudit), /状态链/);
  assert.throws(() => validateTaxStoreState({ schemaVersion: 1, revision: 0, createdAt: AT, updatedAt: AT, jobs: [job, job] }), /编号重复/);
});

test('store serializes transactions, enforces revision leases, permissions and single process ownership', async t => {
  const directory = await temporary(t); const store = await openTaxStore({ directory });
  t.after(() => store.close());
  await assert.rejects(openTaxStore({ directory }), /另一个网关/);
  const jobs = [draft({ period: '2026-09' }), draft({ period: '2026-10' }), draft({ period: '2026-11' })];
  await Promise.all(jobs.map(job => store.transact(state => { state.jobs.push(job); })));
  const state = await store.read(); assert.equal(state.revision, 3); assert.equal(state.jobs.length, 3);
  await assert.rejects(store.transact(() => {}, 0), /已更新/);
  assert.equal((await store.read()).revision, 3);
  if (process.platform !== 'win32') { assert.equal((await stat(directory)).mode & 0o777, 0o700); assert.equal((await stat(path.join(directory, 'tax-jobs.json'))).mode & 0o777, 0o600); }
});

test('durable send intent survives restart and recovery persists unknown before serving callers', async t => {
  const directory = await temporary(t); let store = await openTaxStore({ directory });
  const sent = submitting(); await store.transact(state => { state.jobs.push(sent); }); await store.close();
  store = await openTaxStore({ directory }); t.after(() => store.close());
  const reopened = await store.read(); assert.equal(reopened.jobs[0].status, 'unknown'); assert.equal(reopened.revision, 2);
  const disk = JSON.parse(await readFile(path.join(directory, 'tax-jobs.json'), 'utf8'));
  assert.equal(disk.state.jobs[0].status, 'unknown');
});

test('corrupt task store is retained and never silently replaced with an empty ledger', async t => {
  const directory = await temporary(t); const store = await openTaxStore({ directory }); await store.close();
  const file = path.join(directory, 'tax-jobs.json'); const corrupt = '{"broken":'; await writeFile(file, corrupt);
  await assert.rejects(openTaxStore({ directory }), /不会清空/);
  assert.equal(await readFile(file, 'utf8'), corrupt);
});

test('task store rejects checksum tampering and recovers a dead process lock safely', async t => {
  const directory = await temporary(t); let store = await openTaxStore({ directory }); await store.close();
  const file = path.join(directory, 'tax-jobs.json');
  await writeFile(`${file}.lock`, JSON.stringify({ pid: 2147483647, host: hostname(), token: 'dead-process-test', createdAt: AT }));
  store = await openTaxStore({ directory }); await store.close();
  const disk = JSON.parse(await readFile(file, 'utf8')); disk.state.revision = 999; await writeFile(file, canonicalJson(disk));
  await assert.rejects(openTaxStore({ directory }), /摘要/);
});

test('failed transaction leaves durable state unchanged and does not poison later valid work', async t => {
  const directory = await temporary(t); const store = await openTaxStore({ directory }); t.after(() => store.close());
  await assert.rejects(store.transact(state => { state.jobs.push(draft()); throw new Error('test interruption'); }), /test interruption/);
  assert.equal((await store.read()).jobs.length, 0);
  await store.transact(state => { state.jobs.push(draft()); }); assert.equal((await store.read()).jobs.length, 1);
  await assert.rejects(store.transact(state => { state.jobs[0].payload.changed = true; }), /摘要/);
  assert.equal((await store.read()).revision, 1);
});

test('store refuses a symlink for its financial task data', async t => {
  if (process.platform === 'win32') return;
  const directory = await temporary(t); const victim = path.join(directory, 'other.txt'); await writeFile(victim, 'do not overwrite');
  await symlink(victim, path.join(directory, 'tax-jobs.json'));
  await assert.rejects(openTaxStore({ directory })); assert.equal(await readFile(victim, 'utf8'), 'do not overwrite');
});

function officialEvidence(text = 'OFFICIAL-DOCUMENT-TEST-FIXTURE') {
  const bytes = Buffer.from(text);
  return { name: 'test-official-receipt.txt', mime: 'text/plain', base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
}
function manual(job, overrides = {}) {
  return transitionJob(job, { type: 'manual_resolution', resolution: { outcome: 'succeeded', externalReference: 'TEST-OFFICIAL-DECL-REF', dueMinor: 0, noPaymentRequired: true, reason: '已逐项核验测试官方凭证', confirmation: job.taxpayerId, declarationEvidence: officialEvidence(), ...overrides } }, { now: LATER });
}

test('manual official resolution completes an unknown task without inventing a provider task ID', () => {
  const unknown = transitionJob(submitting(), { type: 'transport_unknown', message: '测试断连' });
  const resolved = manual(unknown);
  assert.equal(resolved.providerTaskId, ''); assert.equal(resolved.feedback.taskId, '');
  assert.equal(resolved.feedback.source, 'official_manual'); assert.equal(resolved.receipts[0].source, 'official_manual');
  assert.equal(resolved.status, 'succeeded'); assert.equal(resolved.payment.status, 'not_required');
  assert.equal(transitionJob(resolved, { type: 'archive' }).status, 'archived');
  assert.equal(resolved.payload.fields.a, unknown.payload.fields.a); assert.equal(resolved.expectedTaxMinor, unknown.expectedTaxMinor);
  assert.throws(() => feedback(accepted(), { source: 'official_manual' }), /服务商真实反馈/);
});

test('manual resolution requires explicit taxpayer identity, official reference and nonempty integrity-checked files', () => {
  const job = accepted();
  for (const override of [{ confirmation: 'WRONG' }, { externalReference: '' }, { reason: '' }, { declarationEvidence: undefined }, { declarationEvidence: { ...officialEvidence(), base64: '' } }, { declarationEvidence: { ...officialEvidence(), sha256: 'incorrect' } }]) assert.throws(() => manual(job, override));
  assert.throws(() => manual(draft()), /已提交/);
  assert.throws(() => manual(job, { dueMinor: 1 }), /无需缴款/);
});

test('manual success with zero amount still needs explicit no-payment confirmation before archival', () => {
  const resolved = manual(accepted(), { noPaymentRequired: false });
  assert.equal(resolved.payment.status, 'unknown'); assert.throws(() => transitionJob(resolved, { type: 'archive' }), /缴款/);
  const due = manual(accepted(), { outcome: 'payment_due', dueMinor: 1000, noPaymentRequired: false });
  assert.equal(due.status, 'payment_due'); assert.throws(() => transitionJob(due, { type: 'archive' }), /缴款/);
});

test('manual paid resolution requires separate payment evidence and exact actual amount, retaining original estimate', () => {
  const job = accepted();
  const paidInput = { outcome: 'paid', dueMinor: 1200, paidMinor: 1200, paymentReference: 'TEST-OFFICIAL-PAYMENT', paymentEvidence: officialEvidence('PAYMENT-TEST'), noPaymentRequired: false };
  assert.throws(() => manual(job, { ...paidInput, paymentEvidence: undefined }), /凭证/);
  assert.throws(() => manual(job, { ...paidInput, paidMinor: 1000 }), /一致/);
  assert.throws(() => manual(job, { ...paidInput, paymentReference: '' }), /凭证号/);
  const resolved = manual(job, paidInput); assert.equal(resolved.status, 'paid'); assert.equal(resolved.payment.paidMinor, 1200); assert.equal(resolved.expectedTaxMinor, 1000);
  assert.match(resolved.lastError, /本金/); assert(resolved.receipts.some(r => r.kind === 'payment' && r.source === 'official_manual'));
  assert.equal(transitionJob(resolved, { type: 'archive' }).status, 'archived');
  assert.throws(() => manual(resolved, { ...paidInput, dueMinor: 1300, paidMinor: 1300 }), /历史实缴/);
});

test('independent official cancellation releases filing scope while preserving prior request and evidence', () => {
  const original = accepted();
  const cancelled = manual(original, { outcome: 'cancelled', declarationEvidence: officialEvidence('OFFICIAL-CANCELLATION-TEST'), dueMinor: 0 });
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.attempts, 1); assert.equal(cancelled.providerTaskId, original.providerTaskId);
  assert(cancelled.receipts.some(r => r.kind === 'cancellation' && r.source === 'official_manual'));
  assert.doesNotThrow(() => assertNoDuplicateSubmission([cancelled], draft()));
  const archived = transitionJob(cancelled, { type: 'archive' }); assert.equal(archived.feedback.outcome, 'cancelled');
  assert.doesNotThrow(() => assertNoDuplicateSubmission([archived], draft()));
  const replacement = submitting();
  assert.doesNotThrow(() => validateTaxStoreState({ schemaVersion: 1, revision: 2, createdAt: AT, updatedAt: LATER, jobs: [archived, replacement] }));
});

test('cancelling a paid declaration retains payment facts and requires refund follow-up before archival', () => {
  const paid = feedback(accepted(), { outcome: 'paid', noPaymentRequired: false, dueMinor: 1000, paidMinor: 1000, paymentReference: 'TEST-PAYMENT', raw: { fixture: 'paid' } });
  let cancelled = manual(paid, { outcome: 'cancelled', dueMinor: 0 });
  assert.equal(cancelled.payment.status, 'paid'); assert.equal(cancelled.payment.paidMinor, 1000); assert.equal(cancelled.followUps[0].kind, 'refund');
  assert.throws(() => transitionJob(cancelled, { type: 'archive' }), /未完成/);
  cancelled = transitionJob(cancelled, { type: 'follow_up', kind: 'refund', followUpId: cancelled.followUps[0].id, note: '已核实正式退税办理结果', externalReference: 'TEST-REFUND-REF', evidence: officialEvidence('REFUND-TEST') });
  const archived = transitionJob(cancelled, { type: 'archive' }); assert.equal(archived.status, 'archived'); assert.equal(archived.payment.paidMinor, 1000);
});
