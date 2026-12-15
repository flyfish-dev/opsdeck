import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { applyAction, calculateTax, createEmptyState, validateState } from '../src/core';
import type { PlatformAction, PlatformState } from '../src/core/types';
import { decodeBackup, encodeBackup, fromBase64, toBase64 } from '../src/platform/backup';
import { restoreWorkspaceBackup } from '../src/platform/recovery';
import type { WorkspaceKey } from '../src/platform/storage';
import { syncTaxJobToBook } from '../src/tax/book-sync';
import type { TaxJob } from '../src/tax/types';
import { createJob, hashJson, transitionJob } from '../server/workflow.mjs';

const AT = '2026-12-10T03:00:00.000Z';
const PDF = new TextEncoder().encode('%PDF-1.7\n% TEST FIXTURE ONLY, NOT AN OFFICIAL CERTIFICATE\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const INVESTOR = { xm: '纯测试经营者', zzlx: '居民身份证', zzhm: 'TEST-IDENTITY-NOT-REAL' };
const act = (book: PlatformState, action: PlatformAction) => applyAction(book, action, { at: AT });
function fixture() {
  let book = act(createEmptyState({ at: AT }), { type: 'save_profile', profile: {
    name: '完税原件同步测试主体', creditCode: '000000000000000000', operatorName: '测试', accountingStart: '2026-01', registrationDate: '2026-01-01',
    taxPeriod: 'monthly', collectionMethod: 'accounting', taxIdentityConfirmed: true, taxAdjustmentYear: 2026, ownerDeductionElection: 'comprehensive', deductionsConfirmed: true,
  } });
  book = act(book, { type: 'save_invoice', invoice: { number: 'TEST-CERT-SYNC-001', date: '2026-09-05', direction: 'sales', counterparty: '测试客户', netMinor: 10_000_000, taxMinor: 100_000, grossMinor: 10_100_000, taxTreatment: 'standard_1' } });
  book = act(book, { type: 'confirm_invoice', id: book.invoices[0].id });
  function post() {
    book = act(book, { type: 'generate_vouchers', period: '2026-09' });
    for (const voucher of book.vouchers.filter(item => item.status === 'draft')) {
      book = act(book, { type: 'review_voucher', id: voucher.id }); book = act(book, { type: 'post_voucher', id: voucher.id });
    }
  }
  post();
  if (calculateTax(book, '2026-09').adjustmentRequired) { book = act(book, { type: 'generate_tax_adjustment', period: '2026-09' }); post(); }
  book = act(book, { type: 'generate_filing', period: '2026-09' }); book = act(book, { type: 'review_filing', id: book.filings[0].id });
  const filing = book.filings[0];
  let job = createJob({ environment: 'production', tenantId: 'TEST-ORG', taxpayerId: book.profile.creditCode, taxpayerName: book.profile.name,
    taxKind: 'pit_business_a', period: filing.period, sourceBookId: book.id, sourceFilingId: filing.id, financialRevision: filing.sourceRevision,
    expectedTaxMinor: filing.calculation.pitDueMinor, snapshot: { fixture: 'NO LIVE PROVIDER CALL' },
    payload: { skssqq: '20260101', skssqz: '20260930', yjns: { yjnssb: { tzzxxlb: [INVESTOR] } } },
  }, { now: AT, id: 'TEST-CERT-SYNC-JOB' });
  job = transitionJob(job, { type: 'review', financialRevision: job.financialRevision, formHash: job.formHash, acknowledged: true }, { now: AT });
  job = transitionJob(job, { type: 'begin_submit', financialRevision: job.financialRevision, formHash: job.formHash, confirmation: job.taxpayerId }, { now: AT });
  job = transitionJob(job, { type: 'accepted', taskId: 'TEST-CERT-SYNC-TASK' }, { now: AT });
  job = transitionJob(job, { type: 'feedback', feedback: { source: 'provider', outcome: 'paid', taskId: job.providerTaskId,
    reference: 'TEST-ORIGINAL-DECLARATION', paymentReference: 'TEST-ORIGINAL-PAYMENT', message: '测试已缴反馈', receivedAt: AT,
    dueMinor: job.expectedTaxMinor, paidMinor: job.expectedTaxMinor, raw: { fixture: 'TEST PAYMENT ONLY' },
  } }, { now: AT });
  job = transitionJob(job, { type: 'tax_certificate', raw: { code: '2000', success: true, reqId: 'TEST-CERTIFICATE-QUERY-NOT-DECLARATION',
    data: { yjns: [{ ...INVESTOR, jkzt: '0', jksbyy: '成功', wszmlb: [toBase64(PDF)] }],
      ndhj: [{ ...INVESTOR, jkzt: '1', jksbyy: '请先进行申报缴款，才能开具完税证明', wszmlb: [] }] },
  } }, { now: AT });
  return { book, job: job as TaxJob };
}

function harness(book: PlatformState, job: TaxJob) {
  const state = { book, job, key: 'main' as WorkspaceKey, diskRevision: book.revision, blobs: new Map<string, Uint8Array>(), writes: [] as string[], commits: 0,
    beforeWrite: undefined as ((hash: string) => void | Promise<void>) | undefined,
    beforeCommit: undefined as (() => void | Promise<void>) | undefined };
  const dependencies = {
    currentWorkspace: () => ({ key: state.key, document: state.book }),
    async getJob() { return structuredClone(state.job); },
    async putBlob(hash: string, bytes: Uint8Array) {
      await state.beforeWrite?.(hash); assert.equal(digest(bytes), hash);
      state.blobs.set(hash, bytes.slice()); state.writes.push(hash);
    },
    async persist(next: PlatformState, expected: number) {
      await state.beforeCommit?.();
      if (state.diskRevision !== expected) throw new Error('另一个窗口已更新账套，本次未覆盖。');
      assert.equal(next.revision, expected + 1);
      for (const attachment of next.attachments) {
        const original = state.blobs.get(attachment.sha256);
        assert(original, 'every attachment original must exist before the document commits');
        assert.equal(original.length, attachment.size); assert.equal(digest(original), attachment.sha256);
      }
      validateState(next); state.commits++; state.diskRevision = next.revision; state.book = next;
    },
  };
  return { state, dependencies, sync: () => syncTaxJobToBook(state.job.id, dependencies) };
}

function withOfficialProof(job: TaxJob, changes: Record<string, unknown> = {}): TaxJob {
  const bytes = new TextEncoder().encode('TEST FIXTURE ONLY: additional independent official document');
  return transitionJob(job, { type: 'manual_evidence', evidence: {
    kind: 'payment', taxpayerId: job.taxpayerId, taxKind: job.taxKind, period: job.period,
    documentType: 'tax_certificate_table', referenceType: 'certificate_number', reference: 'TEST-ADDITIONAL-CERTIFICATE', noReferenceReason: '',
    occurredOn: '2026-10-15', scopeConfirmed: true, paidMinor: job.payment.paidMinor, principalMinor: job.payment.paidMinor,
    officialDueMinor: null, confirmation: job.taxpayerId, note: '测试：独立原件补充，不修改原办理结果或银行流水。',
    evidence: { name: 'fixture-extra.json', mime: 'application/json', base64: toBase64(bytes), sha256: digest(bytes) }, ...changes,
  } }, { now: AT }) as TaxJob;
}

test('independent differences or unknown tax principal block book sync before any writes', async () => {
  const { book, job } = fixture();
  for (const changes of [
    { paidMinor: job.payment.paidMinor! + 4, principalMinor: job.payment.paidMinor! + 4 },
    { principalMinor: null },
    { scopeConfirmed: false, principalMinor: null },
  ]) {
    const updated = withOfficialProof(job, changes), h = harness(book, updated);
    await assert.rejects(h.sync, /新增官方证明仍需核实/);
    assert.equal(h.state.writes.length, 0); assert.equal(h.state.commits, 0); assert.equal(h.state.book, book);
    assert.equal(updated.status, job.status); assert.deepEqual(updated.payment, job.payment); assert.deepEqual(updated.feedback, job.feedback);
  }
});

test('matching corrections permit re-sync while the original book and provider paid facts remain unchanged', async () => {
  const { book, job } = fixture(), h = harness(book, job);
  await h.sync(); const before = h.state.book, paid = before.apiTaxRecords![0].paidMinor;
  h.state.job = withOfficialProof(job, { paidMinor: job.payment.paidMinor! + 4, principalMinor: null });
  h.state.writes.length = 0;
  await assert.rejects(h.sync, /新增官方证明仍需核实/);
  assert.equal(h.state.writes.length, 0); assert.equal(h.state.book, before); assert.equal(h.state.book.apiTaxRecords![0].paidMinor, paid);
  const disputed = h.state.job.receipts.at(-1)!;
  h.state.job = withOfficialProof(h.state.job, { replacesReceiptId: disputed.id, correctionReason: '测试按完整原件核对，修正誊写并确认税款本金与原结果一致。' });
  await h.sync();
  assert.equal(h.state.book.apiTaxRecords![0].paidMinor, paid); assert.equal(h.state.book.financialRevision, before.financialRevision);
  assert.deepEqual(h.state.book.transactions, before.transactions); assert.deepEqual(h.state.book.vouchers, before.vouchers);
  assert.equal(h.state.job.receipts.find(item => item.id === disputed.id)!.data.paidMinor, job.payment.paidMinor! + 4);
  assert.deepEqual(h.state.job.payment, job.payment);
});

test('independent proof hashes and correction links are checked before re-syncing older success', async t => {
  const cases: Record<string, (job: TaxJob) => void> = {
    'outer hash': job => { job.receipts.at(-1)!.sha256 = '0'.repeat(64); },
    'original bytes': job => { (job.receipts.at(-1)!.data.evidence as { base64: string }).base64 = toBase64(new TextEncoder().encode('DAMAGED FIXTURE')); },
    'noncanonical original': job => { (job.receipts.at(-1)!.data.evidence as { base64: string }).base64 += '\n'; },
    'self-replacing proof': job => { job.receipts.at(-1)!.data.replacesReceiptId = job.receipts.at(-1)!.id; },
    'different taxpayer': job => { job.receipts.at(-1)!.data.taxpayerId = 'OTHER-TEST-TAXPAYER'; },
  };
  for (const [name, damage] of Object.entries(cases)) await t.test(name, async () => {
    const { book, job } = fixture(), updated = withOfficialProof(job); damage(updated);
    if (name !== 'outer hash') updated.receipts.at(-1)!.sha256 = hashJson(updated.receipts.at(-1)!.data);
    const h = harness(book, updated); await assert.rejects(h.sync, /校验失败|更正链|主体/);
    assert.equal(h.state.writes.length, 0); assert.equal(h.state.commits, 0); assert.equal(h.state.book, book);
  });
});

test('sync appends the actual certificate and request provenance without changing paid facts or financial revision', async () => {
  const { book, job } = fixture(), h = harness(book, { ...job, receipts: job.receipts.filter(item => item.kind !== 'tax_certificate') });
  await h.sync(); const before = structuredClone(h.state.book); h.state.job = job;
  await h.sync(); const after = h.state.book, record = after.apiTaxRecords![0];
  const file = after.attachments.find(item => item.sha256 === digest(PDF))!;
  assert(file); assert.equal(file.mime, 'application/pdf'); assert.deepEqual(h.state.blobs.get(file.sha256), PDF);
  assert(record.paymentAttachmentIds.includes(file.id)); assert(!record.receiptAttachmentIds.includes(file.id));
  assert.equal(record.externalReference, 'TEST-ORIGINAL-DECLARATION'); assert.equal(record.paymentReference, 'TEST-ORIGINAL-PAYMENT');
  assert.equal(record.status, before.apiTaxRecords![0].status); assert.equal(record.paymentStatus, before.apiTaxRecords![0].paymentStatus);
  assert.equal(record.paidMinor, before.apiTaxRecords![0].paidMinor); assert.equal(after.financialRevision, before.financialRevision);
  assert.deepEqual(after.transactions, before.transactions); assert.deepEqual(after.vouchers, before.vouchers); assert.deepEqual(after.filings, before.filings);
  const receipt = job.receipts.find(item => item.kind === 'tax_certificate')!;
  const provenance = after.attachments.find(item => item.sha256 === receipt.sha256)!;
  assert(record.paymentAttachmentIds.includes(provenance.id));
  const saved = JSON.parse(new TextDecoder().decode(h.state.blobs.get(provenance.sha256)));
  assert.equal(saved.requestId, 'TEST-CERTIFICATE-QUERY-NOT-DECLARATION'); assert.equal(saved.jobId, job.id);
  assert.deepEqual(saved.requestedPeriod, { startDate: '2026-01-01', endDate: '2026-09-30' });
  assert.equal(saved.periodVerification, 'request_context_only'); assert.equal(saved.sourceEndpoint, '/v2/scjy/payment/getWithheldVoucher');
  assert.throws(() => act(after, { type: 'remove_attachment', id: file.id }), /不能删除/);
});

test('the complete backup and actual restore flow retain PDF bytes, request provenance and tax links', async () => {
  const { book, job } = fixture(), h = harness(book, job); await h.sync();
  const backup = await encodeBackup({ schema: 'indiebiz.backup.v9', createdAt: AT, state: h.state.book,
    blobs: [...new Set(h.state.book.attachments.map(item => item.sha256))].map(hash => ({ hash, content: toBase64(h.state.blobs.get(hash)!) })),
  });
  const decoded = await decodeBackup(backup); assert.deepEqual(fromBase64(decoded.blobs.find(item => item.hash === digest(PDF))!.content), PDF);
  const restored = new Map<string, Uint8Array>(); let commits = 0;
  const document = await restoreWorkspaceBackup({ key: 'main', bytes: backup, expectedRevision: 0 }, {
    async recoveryRevision() { throw new Error('unexpected revision lookup'); },
    async putBlob(hash, bytes) { restored.set(hash, bytes.slice()); },
    async saveState(key, next, expected, recovery) {
      assert.equal(key, 'main'); assert.equal(expected, 0); assert.equal(recovery, true);
      for (const attachment of next.attachments) assert.equal(digest(restored.get(attachment.sha256)!), attachment.sha256);
      commits++;
    },
  });
  assert.equal(commits, 1); assert.deepEqual(restored.get(digest(PDF)), PDF);
  assert.deepEqual(document.apiTaxRecords, h.state.book.apiTaxRecords); validateState(document);
});

test('re-sync deduplicates originals and repairs a missing blob without another payment', async () => {
  const { book, job } = fixture(), h = harness(book, job); await h.sync();
  const before = structuredClone(h.state.book); h.state.blobs.delete(digest(PDF));
  await h.sync();
  assert.deepEqual(h.state.book.attachments, before.attachments);
  assert.deepEqual(h.state.book.apiTaxRecords![0].paymentAttachmentIds, before.apiTaxRecords![0].paymentAttachmentIds);
  assert.deepEqual(h.state.blobs.get(digest(PDF)), PDF); assert.equal(h.state.book.financialRevision, before.financialRevision);
  assert.equal(h.state.book.apiTaxRecords!.length, 1); assert.equal(h.state.book.transactions.length, 0);
});

test('all receipt hashes and inner PDF bindings are validated before writing any attachment', async t => {
  const cases: Record<string, (job: TaxJob) => void> = {
    'outer hash': job => { job.receipts.at(-1)!.sha256 = '0'.repeat(64); },
    'inner PDF hash': job => { job.receipts.at(-1)!.data.sha256 = '0'.repeat(64); },
    'inner PDF length': job => { job.receipts.at(-1)!.data.byteLength = PDF.length - 1; },
    'noncanonical base64': job => { job.receipts.at(-1)!.data.base64 = `${toBase64(PDF)}\n`; },
    'different task': job => { job.receipts.at(-1)!.data.jobId = 'DIFFERENT-TASK'; },
    'different request': job => { job.receipts.at(-1)!.data.requestId = 'DIFFERENT-REQUEST'; },
    'different period': job => { job.receipts.at(-1)!.data.requestedPeriod = { startDate: '2026-01-01', endDate: '2026-10-31' }; },
    'payment slip endpoint': job => { job.receipts.at(-1)!.data.sourceEndpoint = '/v2/scjy/payment/withholdingVoucher'; },
    'annual certificate': job => { job.taxKind = 'pit_business_b'; },
    'no original payment receipt': job => { job.receipts = job.receipts.filter(item => item.kind !== 'payment'); },
    'foreign source': job => { job.receipts.at(-1)!.source = 'official_manual'; },
  };
  for (const [name, corrupt] of Object.entries(cases)) await t.test(name, async () => {
    const { book, job } = fixture(); corrupt(job);
    if (name !== 'outer hash') job.receipts.at(-1)!.sha256 = hashJson(job.receipts.at(-1)!.data);
    const h = harness(book, job); await assert.rejects(h.sync, /校验失败/);
    assert.equal(h.state.writes.length, 0); assert.equal(h.state.commits, 0); assert.equal(h.state.book, book);
  });
});

test('a delayed gateway read cannot write into a switched book, demo slot or changed revision', async t => {
  for (const change of ['book', 'slot', 'revision']) await t.test(change, async () => {
    const { book, job } = fixture(), h = harness(book, job);
    let resolve!: (job: TaxJob) => void;
    h.dependencies.getJob = () => new Promise<TaxJob>(done => { resolve = done; });
    const pending = h.sync();
    if (change === 'book') h.state.book = { ...book, id: 'RESTORED-DIFFERENT-BOOK' };
    if (change === 'slot') { h.state.key = 'demo'; h.state.book = { ...book, demo: true }; }
    if (change === 'revision') h.state.book = { ...book, revision: book.revision + 1 };
    resolve(job); await assert.rejects(pending, /账套身份或版本已变化/);
    assert.equal(h.state.writes.length, 0); assert.equal(h.state.commits, 0);
  });
});

test('workspace changes during blob persistence stop before publishing attachment metadata', async () => {
  const { book, job } = fixture(), h = harness(book, job);
  h.state.beforeWrite = () => { h.state.book = { ...book, revision: book.revision + 1 }; };
  await assert.rejects(h.sync, /账套身份或版本已变化/);
  assert.equal(h.state.commits, 0); assert.equal(h.state.book.attachments.length, 0); assert.equal(h.state.book.apiTaxRecords!.length, 0);
});

test('a failed original write leaves no archived links and a retry saves one complete tax record', async () => {
  const { book, job } = fixture(), h = harness(book, job);
  h.state.beforeWrite = hash => { if (hash === digest(PDF)) throw new Error('TEST-QUOTA-FAILURE'); };
  await assert.rejects(h.sync, /原件保存失败.*重试/); assert.equal(h.state.book, book); assert.equal(h.state.commits, 0);
  h.state.beforeWrite = undefined; await h.sync();
  assert.equal(h.state.commits, 1); assert.equal(h.state.book.apiTaxRecords!.length, 1);
  assert.equal(h.state.book.attachments.filter(item => item.sha256 === digest(PDF)).length, 1);
});

test('the final cross-window CAS conflict preserves the other document and allows an explicit retry', async () => {
  const { book, job } = fixture(), h = harness(book, job);
  h.state.beforeCommit = () => { h.state.diskRevision = book.revision + 1; };
  await assert.rejects(h.sync, /另一个窗口.*刷新账套后重试/);
  assert.equal(h.state.book, book); assert.equal(h.state.commits, 0); assert(h.state.blobs.has(digest(PDF)));
  h.state.beforeCommit = undefined; h.state.book = { ...book, revision: h.state.diskRevision };
  await h.sync(); assert.equal(h.state.commits, 1); assert.equal(h.state.book.apiTaxRecords!.length, 1);
});

test('a previously obtained certificate survives later cancellation without replacing original payment identifiers', async () => {
  const { book, job } = fixture(), h = harness(book, { ...job, receipts: job.receipts.filter(item => item.kind !== 'tax_certificate') });
  await h.sync(); const paid = h.state.book.apiTaxRecords![0].paidMinor;
  h.state.job = transitionJob(job, { type: 'manual_resolution', resolution: { outcome: 'cancelled', externalReference: 'TEST-OFFICIAL-CANCELLATION', dueMinor: 0,
    confirmation: job.taxpayerId, reason: '已核对正式作废凭证测试', declarationEvidence: { name: 'test-cancellation.pdf', mime: 'application/pdf', sha256: digest(PDF), base64: toBase64(PDF) },
  } }, { now: AT });
  await h.sync(); const record = h.state.book.apiTaxRecords![0], pdf = h.state.book.attachments.find(item => item.sha256 === digest(PDF))!;
  assert.equal(record.externalReference, 'TEST-ORIGINAL-DECLARATION'); assert.equal(record.paymentReference, 'TEST-ORIGINAL-PAYMENT');
  assert.equal(record.cancellationReference, 'TEST-OFFICIAL-CANCELLATION'); assert.equal(record.paymentStatus, 'paid'); assert.equal(record.paidMinor, paid);
  assert(record.paymentAttachmentIds.includes(pdf.id)); assert(record.cancelledAt);
  const revision = h.state.book.financialRevision; await h.sync(); assert.equal(h.state.book.financialRevision, revision);
  const writes = h.state.writes.length, commits = h.state.commits;
  h.state.job = { ...h.state.job, period: '2026-10' };
  await assert.rejects(h.sync, /主体、期间或来源版本不一致/);
  assert.equal(h.state.writes.length, writes); assert.equal(h.state.commits, commits);
});

test('a query requestId and a PDF alone can never stand in for the original declaration or payment', async () => {
  const { book, job } = fixture(); job.receipts = job.receipts.filter(item => item.kind === 'tax_certificate');
  const h = harness(book, job); await assert.rejects(h.sync, /校验失败/);
  assert.equal(h.state.writes.length, 0); assert.equal(h.state.commits, 0); assert.equal(h.state.book.apiTaxRecords!.length, 0);
});
