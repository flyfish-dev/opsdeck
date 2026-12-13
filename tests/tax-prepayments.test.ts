import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertKnownPitPrepayments } from '../server/prepayments.mjs';

const CONFIG = { environment: 'production', tenantId: 'NEW-ACCOUNT', taxpayerId: 'TEST-TAXPAYER' };
const PAID = 12500;
const REFUND_SHA = 'a'.repeat(64);

// These are the already-validated payment/ledger projections consumed by the
// pure check. No gateway, network connection or real taxpayer data is used.
function context(prepaid = 0): any {
  return { taxKind: 'pit_business_a', filing: { period: '2026-11' },
    calculation: { endDate: '2026-11-30', pitPrepaidMinor: prepaid },
    book: { id: 'BOOK-ONE', apiTaxRecords: [], attachments: [] } };
}
function paidJob(overrides: Record<string, unknown> = {}): any {
  return { id: 'OLD-JOB', environment: 'production', tenantId: 'OLD-ACCOUNT', taxpayerId: 'TEST-TAXPAYER',
    taxKind: 'pit_business_a', period: '2026-09', status: 'paid', expectedTaxMinor: PAID,
    sourceBookId: 'BOOK-ONE', sourceFilingId: 'OLD-FILING', financialRevision: 4,
    snapshot: { calculation: { endDate: '2026-09-30' } }, payment: { status: 'paid', paidMinor: PAID },
    externalReference: 'OFFICIAL-DECLARATION-ONE', submissionScopeKey: 'ORIGINAL-V1-SCOPE', feedback: { outcome: 'paid' },
    receipts: [{ kind: 'declaration', reference: 'OFFICIAL-DECLARATION-ONE' }], followUps: [], ...overrides };
}
function mirror(ctx: any, job: any, refundedMinor = 0) {
  const record = { jobId: job.id, environment: job.environment, taxpayerId: job.taxpayerId, taxKind: job.taxKind,
    period: job.period, sourceBookId: job.sourceBookId, sourceFilingId: job.sourceFilingId, sourceFinancialRevision: job.financialRevision,
    externalReference: job.receipts.at(-1).reference, paidMinor: job.payment.paidMinor, refundedMinor,
    refundReference: 'OFFICIAL-REFUND-ONE', refundAttachmentIds: ['REFUND-ORIGINAL'] };
  ctx.book.apiTaxRecords.push(record);
  return record;
}
function refundFixture(cancelled = false, refunded = PAID) {
  const ctx = context(PAID - refunded), job = paidJob();
  if (cancelled) { job.status = 'cancelled'; job.feedback.outcome = 'cancelled'; job.externalReference = 'OFFICIAL-CANCELLATION-ONE'; }
  mirror(ctx, job, refunded);
  ctx.book.attachments.push({ id: 'REFUND-ORIGINAL', sha256: REFUND_SHA });
  job.followUps.push({ kind: 'refund', status: 'completed', externalReference: 'OFFICIAL-REFUND-ONE', evidence: { sha256: REFUND_SHA } });
  return { ctx, job };
}
function freezeDeep(value: any): any {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeDeep); Object.freeze(value); }
  return value;
}

test('known PIT payment lower bound survives a provider-account change and taxpayer case/whitespace differences', () => {
  const job = paidJob({ taxpayerId: ' test-taxpayer ' });
  assert.notEqual(job.tenantId, CONFIG.tenantId);
  assert.throws(() => assertKnownPitPrepayments(context(), [job], CONFIG), { code: 'PREPAYMENT_BELOW_KNOWN_API' });
  assert.doesNotThrow(() => assertKnownPitPrepayments(context(PAID), [job], CONFIG));
});

test('production payment facts never enter a sandbox or another current tax kind', () => {
  const jobs = [paidJob()];
  assert.doesNotThrow(() => assertKnownPitPrepayments(context(), jobs, { ...CONFIG, environment: 'sandbox' }));
  for (const taxKind of ['vat_small', 'pit_business_b', 'stamp', undefined]) {
    assert.doesNotThrow(() => assertKnownPitPrepayments({ ...context(), taxKind }, jobs, CONFIG));
  }
});

test('history for other taxpayers, tax kinds, years and sandbox environments does not affect this PIT calculation', () => {
  for (const overrides of [{ taxpayerId: 'OTHER-TAXPAYER' }, { environment: 'sandbox' }, { taxKind: 'vat_small' },
    { taxKind: 'pit_business_b' }, { period: '2025-09' }, { period: '2027-09' }]) {
    const job = paidJob({ ...overrides, snapshot: {} });
    assert.doesNotThrow(() => assertKnownPitPrepayments(context(), [job], CONFIG));
  }
});

test('earlier paid tasks require a complete consistent original period, without blocking current or later labels', () => {
  for (const snapshot of [{}, { calculation: {} }, { calculation: { endDate: '2026-02-30' } }, { calculation: { endDate: '2026-12-31' } }]) {
    assert.throws(() => assertKnownPitPrepayments(context(PAID), [paidJob({ period: '2026-Q3', snapshot })], CONFIG),
      { code: 'PRIOR_PAYMENT_PERIOD_UNVERIFIED' });
  }
  for (const period of ['2026-11', '2026-12', '2026-Q4', '2026']) {
    assert.doesNotThrow(() => assertKnownPitPrepayments(context(), [paidJob({ period, snapshot: {} })], CONFIG));
  }
  assert.doesNotThrow(() => assertKnownPitPrepayments(context(PAID), [paidJob({ period: '2026-Q3' })], CONFIG));
});

test('rechecking a fresh transaction snapshot sees a payment that was unresolved at preflight', () => {
  const ctx = context(), pending = paidJob({ status: 'processing', payment: { status: 'unknown', paidMinor: null } });
  assert.doesNotThrow(() => assertKnownPitPrepayments(ctx, [pending], CONFIG));
  assert.throws(() => assertKnownPitPrepayments(ctx, [paidJob()], CONFIG), { code: 'PREPAYMENT_BELOW_KNOWN_API' });
});

test('unknown actual payment amounts and unreconciled principal differences are retained as blockers', () => {
  assert.throws(() => assertKnownPitPrepayments(context(PAID), [paidJob({ payment: { status: 'paid', paidMinor: null } })], CONFIG),
    { code: 'PRIOR_PAYMENT_UNKNOWN' });
  assert.throws(() => assertKnownPitPrepayments(context(PAID), [paidJob({ expectedTaxMinor: PAID - 1 })], CONFIG),
    { code: 'PRIOR_PRINCIPAL_UNRESOLVED' });
});

test('mirrored payments must still match the original task, ledger, reference and paid principal', () => {
  for (const mismatch of [{ taxpayerId: 'OTHER-TAXPAYER' }, { sourceBookId: 'ANOTHER-BOOK' }, { sourceFinancialRevision: 9 },
    { externalReference: 'UNRELATED-DECLARATION' }, { paidMinor: PAID + 1 }]) {
    const ctx = context(PAID), job = paidJob();
    Object.assign(mirror(ctx, job), mismatch);
    assert.throws(() => assertKnownPitPrepayments(ctx, [job], CONFIG), { code: 'PRIOR_RECORD_MISMATCH' });
  }
});

test('only linked, completed official refund evidence can reduce the known payment balance', () => {
  const { ctx, job } = refundFixture(false, 5000);
  assert.doesNotThrow(() => assertKnownPitPrepayments(ctx, [job], CONFIG));
  assert.throws(() => assertKnownPitPrepayments({ ...ctx, calculation: { ...ctx.calculation, pitPrepaidMinor: PAID - 5001 } }, [job], CONFIG),
    { code: 'PREPAYMENT_BELOW_KNOWN_API' });
  for (const breakEvidence of [
    (c: any, _j: any) => { c.book.attachments = []; },
    (c: any, _j: any) => { c.book.attachments[0].sha256 = 'b'.repeat(64); },
    (c: any, _j: any) => { c.book.apiTaxRecords[0].refundReference = 'DIFFERENT-REFUND'; },
    (_c: any, j: any) => { j.followUps[0].status = 'open'; },
  ]) {
    const broken = refundFixture(false, 5000); breakEvidence(broken.ctx, broken.job);
    assert.throws(() => assertKnownPitPrepayments(broken.ctx, [broken.job], CONFIG), { code: 'REFUND_EVIDENCE_NOT_LINKED' });
  }
});

test('cancelled paid filings retain their original declaration and require full verified principal refunds', () => {
  const complete = refundFixture(true);
  assert.doesNotThrow(() => assertKnownPitPrepayments(complete.ctx, [complete.job], CONFIG));
  assert.notEqual(complete.job.externalReference, complete.ctx.book.apiTaxRecords[0].externalReference);
  const partial = refundFixture(true, PAID - 1);
  assert.throws(() => assertKnownPitPrepayments(partial.ctx, [partial.job], CONFIG), { code: 'CANCELLED_REFUND_UNRESOLVED' });
  const missing = paidJob({ status: 'cancelled', feedback: { outcome: 'cancelled' } });
  assert.throws(() => assertKnownPitPrepayments(context(PAID), [missing], CONFIG), { code: 'CANCELLED_REFUND_UNRESOLVED' });
});

test('same-period cancelled payments require settled refunds before refiling, including quarter/month aliases and archives', () => {
  for (const period of ['2026-09', '2026-Q3']) {
    for (const status of ['cancelled', 'archived']) {
      for (const refunded of [0, PAID - 1, PAID]) {
        const { ctx, job } = refundFixture(true, refunded);
        ctx.filing.period = period;
        ctx.calculation.endDate = '2026-09-30';
        job.status = status;
        const check = () => assertKnownPitPrepayments(ctx, [job], CONFIG);
        if (refunded === PAID) assert.doesNotThrow(check);
        else assert.throws(check, { code: 'CANCELLED_REFUND_UNRESOLVED' });
      }
    }
  }
  const missing = refundFixture(true);
  missing.ctx.filing.period = '2026-Q3'; missing.ctx.calculation.endDate = '2026-09-30';
  missing.job.snapshot = {};
  assert.throws(() => assertKnownPitPrepayments(missing.ctx, [missing.job], CONFIG), { code: 'PRIOR_PAYMENT_PERIOD_UNVERIFIED' });
});

test('refund totals cannot be negative, fractional or greater than the verified payment', () => {
  for (const refunded of [-1, 0.5, PAID + 1]) {
    const ctx = context(PAID), job = paidJob(); mirror(ctx, job, refunded);
    assert.throws(() => assertKnownPitPrepayments(ctx, [job], CONFIG), { code: 'REFUND_AMOUNT_INVALID' });
  }
});

test('reference deduplication retains v1 scope conflicts instead of hiding cross-account history', () => {
  const original = paidJob(), duplicate = paidJob({ id: 'MIRRORED-JOB' });
  assert.doesNotThrow(() => assertKnownPitPrepayments(context(PAID), [original, duplicate], CONFIG));
  for (const conflicting of [paidJob({ id: 'OTHER-JOB', tenantId: 'NEW-ACCOUNT', submissionScopeKey: 'ANOTHER-V1-SCOPE' }),
    paidJob({ id: 'OTHER-JOB', expectedTaxMinor: PAID + 1, payment: { status: 'paid', paidMinor: PAID + 1 } })]) {
    assert.throws(() => assertKnownPitPrepayments(context(PAID * 2), [original, conflicting], CONFIG), { code: 'PRIOR_REFERENCE_CONFLICT' });
  }
  const separate = paidJob({ id: 'OTHER-PAID-JOB', externalReference: 'OFFICIAL-DECLARATION-TWO', submissionScopeKey: 'OTHER-V1-SCOPE' });
  assert.throws(() => assertKnownPitPrepayments(context(PAID * 2 - 1), [original, separate], CONFIG), { code: 'PREPAYMENT_BELOW_KNOWN_API' });
  assert.doesNotThrow(() => assertKnownPitPrepayments(context(PAID * 2), [original, separate], CONFIG));
});

test('successful and rejected checks never change the supplied context, jobs or configuration', () => {
  const successful = refundFixture(true);
  const fixtures = [
    { context: successful.ctx, jobs: [successful.job], config: { ...CONFIG } },
    { context: context(), jobs: [paidJob()], config: { ...CONFIG } },
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const before = structuredClone(fixture); freezeDeep(fixture);
    const run = () => assertKnownPitPrepayments(fixture.context, fixture.jobs, fixture.config);
    if (index === 0) assert.doesNotThrow(run);
    else assert.throws(run, { code: 'PREPAYMENT_BELOW_KNOWN_API' });
    assert.deepEqual(fixture, before);
  }
});
