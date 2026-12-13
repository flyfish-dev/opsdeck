import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createJob, transitionJob, validateJob } from '../server/workflow.mjs';
import { manualResolutionMode } from '../src/tax/manual-resolution';
import { ManualResolution } from '../src/workspace/TaxApi';

const AT = '2026-12-13T09:00:00.000Z';
function evidence(label: string) {
  const data = Buffer.from(JSON.stringify({ fixture: label, synthetic: true }));
  return { name: 'synthetic-evidence.json', mime: 'application/json', base64: data.toString('base64'),
    sha256: createHash('sha256').update(data).digest('hex') };
}
function submitted(environment = 'production') {
  let job = createJob({ environment, tenantId: 'TEST-ACCOUNT', taxpayerId: 'TEST-TAXPAYER', taxpayerName: '虚构核验主体',
    taxKind: 'pit_business_a', period: '2026-11', sourceBookId: 'TEST-BOOK', sourceFilingId: 'TEST-FILING',
    financialRevision: 1, payload: { fixture: 'no-network' }, snapshot: {}, expectedTaxMinor: 1000 }, { now: AT });
  job = transitionJob(job, { type: 'review', financialRevision: 1, formHash: job.formHash, acknowledged: true }, { now: AT });
  job = transitionJob(job, { type: 'begin_submit', financialRevision: 1, formHash: job.formHash, confirmation: job.taxpayerId }, { now: AT });
  return transitionJob(job, { type: 'accepted', taskId: 'TEST-TASK' }, { now: AT });
}
function paidJob(environment = 'production') {
  const job = submitted(environment);
  return transitionJob(job, { type: 'manual_resolution', resolution: { outcome: 'paid', confirmation: job.taxpayerId,
    externalReference: 'TEST-DECLARATION', reason: '核对独立测试夹具', dueMinor: 1000, paidMinor: 1000,
    declarationEvidence: evidence('declaration'), paymentReference: 'TEST-PAYMENT', paymentEvidence: evidence('payment') } }, { now: AT });
}
function cancellation(job: ReturnType<typeof paidJob>) {
  return { type: 'manual_resolution', resolution: { outcome: 'cancelled', confirmation: job.taxpayerId,
    externalReference: 'TEST-CANCELLATION', reason: '核对独立作废测试夹具', dueMinor: 0, declarationEvidence: evidence('cancellation') } };
}

test('paid and archived-paid tasks expose only independently evidenced cancellation, preserving payment and refund follow-up', () => {
  const paid = paidJob();
  for (const original of [paid, transitionJob(paid, { type: 'archive' }, { now: AT })]) {
    assert.equal(manualResolutionMode(original), 'cancellation');
    const resolved = transitionJob(original, cancellation(original), { now: AT });
    validateJob(resolved);
    assert.equal(resolved.status, 'cancelled');
    assert.deepEqual(resolved.payment, original.payment);
    assert.equal(resolved.followUps.find(item => item.kind === 'refund')?.status, 'open');
    assert(resolved.receipts.some(item => item.kind === 'cancellation' && item.source === 'official_manual'));
    assert.throws(() => transitionJob(original, { ...cancellation(original), resolution: { ...cancellation(original).resolution, declarationEvidence: undefined } }), /凭证/);
  }
});

test('cancelled archived tasks, unpaid archives, sandbox and unsubmitted tasks do not acquire the paid-cancellation entry', () => {
  const paid = paidJob(), cancelled = transitionJob(paid, cancellation(paid), { now: AT });
  const refunded = transitionJob(cancelled, { type: 'follow_up', kind: 'refund', followUpId: cancelled.followUps[0].id,
    note: '核对独立退款测试夹具', externalReference: 'TEST-REFUND', evidence: evidence('refund') }, { now: AT });
  const unpaid = submitted();
  const noPayment = transitionJob(unpaid, { type: 'manual_resolution', resolution: { ...cancellation(unpaid).resolution,
    outcome: 'succeeded', noPaymentRequired: true, declarationEvidence: evidence('no-payment') } }, { now: AT });
  for (const job of [cancelled, transitionJob(refunded, { type: 'archive' }, { now: AT }),
    transitionJob(noPayment, { type: 'archive' }, { now: AT }), paidJob('sandbox'),
    { ...paid, attempts: 0 }, { ...paid, status: 'draft' }, { ...paid, status: 'reviewed' }]) {
    assert.equal(manualResolutionMode(job), null);
  }
  assert.equal(manualResolutionMode(submitted()), 'result');
});

test('the actual paid-cancellation form has one fixed result, blank new reference, evidence and identity requirements', () => {
  const paid = paidJob();
  for (const job of [paid, transitionJob(paid, { type: 'archive' }, { now: AT })]) {
    let operations = 0;
    const html = renderToStaticMarkup(createElement(ManualResolution, { job, working: false,
      run: async (_label: string, operation: () => Promise<unknown>) => { operations++; return operation(); }, onUpdated: () => { operations++; } }));
    assert.equal(operations, 0);
    const select = html.match(/<select[^>]*>[\s\S]*?<\/select>/)?.[0] ?? '';
    assert.match(select, /disabled=""/);
    assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map(match => match[1]), ['cancelled']);
    assert.match(select, /value="cancelled" selected=""/);
    assert.match(html, /官方作废办理编号/);
    assert.doesNotMatch(html, /value="TEST-DECLARATION"/);
    assert.match(html, /type="file"/);
    assert.match(html, /输入本次纳税人识别号确认/);
    assert.match(html, /原缴款金额和凭证继续保留/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>[\s\S]*?保存人工核验结果/);
    assert.doesNotMatch(html, /实际已缴金额（元）|尚有税款待缴/);
  }
});

test('unresolved-task manual result selection keeps the existing result choices and initial binding', () => {
  const html = renderToStaticMarkup(createElement(ManualResolution, { job: submitted(), working: false,
    run: async (_label: string, operation: () => Promise<unknown>) => operation(), onUpdated: () => {} }));
  const select = html.match(/<select[^>]*>[\s\S]*?<\/select>/)?.[0] ?? '';
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map(match => match[1]), ['succeeded', 'payment_due', 'paid', 'cancelled']);
  assert.match(select, /value="payment_due" selected=""/);
  assert.doesNotMatch(select, /disabled=""/);
});
