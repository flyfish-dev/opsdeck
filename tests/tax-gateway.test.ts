import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTaxGateway } from '../server/gateway.mjs';
import { openTaxStore } from '../server/store.mjs';
import { createJob, transitionJob } from '../server/workflow.mjs';
import { ProviderError } from '../server/qixiangyun.mjs';
import { createEmptyState, applyAction, calculateTax, validateState } from '../src/core/index';
import type { PlatformState, PlatformAction } from '../src/core/types';

// Provider calls are injected fixtures. HTTP integration only binds 127.0.0.1
// on an OS-assigned port; no tax gateway or payment service is contacted.
const AT = '2026-12-09T03:00:00.000Z';
const PERIOD = '2026-11';
const TAXPAYER_ID = '000000000000000000';
const NAME = '本机网关测试主体';
const PERSON = { xm: '测试经营者', zzlx: '居民身份证', zzhm: 'TEST-OPERATOR-ONLY' };
const TASK_ID = '1000000000000001304';
const CONFIG = {
  environment: 'production', baseUrl: 'https://api.qixiangyun.com', port: 4173,
  appKey: 'TEST-APP-ONLY', appSecret: 'TEST-SECRET-NEVER-SENT', tenantId: 'TEST-ORG', orgId: 'TEST-ORG-ID', accountId: 'TEST-ACCOUNT',
  taxpayerId: TAXPAYER_ID, taxpayerName: NAME, authorizationReference: 'TEST-AUTH-REFERENCE', authorizationExpiresAt: '2027-12-31',
  submissionEnabled: true, enabledTaxKinds: ['pit_business_a'], pitTemplateFile: '', pitDeductionElection: 'comprehensive', pitDeductionCode: '2',
};
type Context = { after: (fn: () => Promise<void>) => void };
const money = (minor: number) => (minor / 100).toFixed(2);
function act(book: PlatformState, action: PlatformAction) { return applyAction(book, action, { at: AT, actor: '测试操作员' }); }
function postAll(book: PlatformState) {
  book = act(book, { type: 'generate_vouchers', period: PERIOD });
  for (const voucher of book.vouchers.filter(v => v.status === 'draft')) {
    book = act(book, { type: 'review_voucher', id: voucher.id });
    book = act(book, { type: 'post_voucher', id: voucher.id });
  }
  return book;
}
function reviewedBook(revenueMinor = 0) {
  let book = act(createEmptyState({ at: AT }), { type: 'save_profile', profile: {
    name: NAME, creditCode: TAXPAYER_ID, operatorName: PERSON.xm, registrationDate: '2025-01-01', accountingStart: '2026-01',
    taxPeriod: 'monthly', collectionMethod: 'accounting', taxIdentityConfirmed: true,
    ownerDeductionElection: 'comprehensive', deductionsConfirmed: true, taxAdjustmentYear: 2026,
  } });
  if (revenueMinor) {
    const taxMinor = revenueMinor / 100;
    assert.ok(Number.isInteger(taxMinor));
    book = act(book, { type: 'save_invoice', invoice: { number: 'TEST-INVOICE-1', date: '2026-11-05', direction: 'sales', counterparty: '测试客户',
      netMinor: revenueMinor, taxMinor, grossMinor: revenueMinor + taxMinor, verification: 'verified' } });
    book = act(book, { type: 'confirm_invoice', id: book.invoices[0].id });
    book = postAll(book);
    if (calculateTax(book, PERIOD).adjustmentRequired) {
      book = act(book, { type: 'generate_tax_adjustment', period: PERIOD });
      book = postAll(book);
    }
  }
  const calculation = calculateTax(book, PERIOD);
  assert.equal(calculation.eligible, true); assert.equal(calculation.adjustmentRequired, false);
  book = act(book, { type: 'generate_filing', period: PERIOD });
  book = act(book, { type: 'review_filing', id: book.filings.at(-1)!.id });
  validateState(book);
  return book;
}
function payloadFor(book: PlatformState) {
  const c = calculateTax(book, PERIOD);
  return { aggOrgId: CONFIG.tenantId, accountId: CONFIG.accountId, skssqq: '20260101', skssqz: '20261130',
    yjns: { sfrysb: '0', rylb: [], yjnssb: { zsfs: '1', srze: money(c.ytdRevenueMinor), cbfy: money(c.ytdExpenseMinor), mbyqndks: '0.00',
      tzzxxlb: [{ ...PERSON, fpbl: '1', sfjcfy: '2', tzzjcfy: '0.00', ynssde: money(c.taxableIncomeMinor), ybtse: money(c.pitDueMinor) }] } } };
}
function preparation(book: PlatformState) { return { book, filingId: book.filings.at(-1)!.id, taxKind: 'pit_business_a', providerPayload: payloadFor(book) }; }
function confirmation(job: { formHash: string }, book: PlatformState) { return { book, formHash: job.formHash, confirmation: TAXPAYER_ID }; }
function mockProvider() {
  const calls: { operation: string; payload: any }[] = [];
  const control = { prepaidMinor: 0, feedback: 'processing', payment: 'unpaid', submitError: null as Error | null,
    authenticationError: null as Error | null, queryError: null as Error | null,
    enterpriseData: { nsxxDto: { nsrsbh: TAXPAYER_ID, nsrmc: NAME } } as any,
    versionData: { businessStatus: 3, code: '2000', serviceCode: 'vat-version-upgrade', aggOrgId: CONFIG.tenantId, taskId: 'TEST-VERSION-TASK', result: { isNewVat: 'Y', upgradeDate: '2026-09' } } as any,
    certificateData: { yjns: [{ ...PERSON, jkzt: '0', jksbyy: '成功', wszmlb: [Buffer.from('%PDF-1.7\n% SYNTHETIC INTEGRATION FIXTURE\n%%EOF\n').toString('base64')] }], ndhj: [] } as any,
    declarationData: { yjnslb: [], ndhjlb: [] } as any,
    submitted: null as any, submissionResponse: undefined as any, onSubmit: null as (() => Promise<void>) | null };
  const accepted = (data: unknown) => ({ code: '2000', success: true, reqId: 'TEST-PROVIDER-REQ', data });
  return { calls, control, count: (operation: string) => calls.filter(call => call.operation === operation).length,
    provider: { async authenticate() {
      calls.push({ operation: 'oauth', payload: {} });
      if (control.authenticationError) throw control.authenticationError;
      return { authenticated: true, expiresAt: '2026-12-09T05:00:00.000Z', requestId: 'TEST-OAUTH-REQUEST' };
    }, async request(operation: string, payload: any) {
      calls.push({ operation, payload: structuredClone(payload) });
      assert.equal(payload.aggOrgId, CONFIG.tenantId);
      if (operation === 'orgQuery') { assert.deepEqual(payload, { aggOrgId: CONFIG.tenantId }); return accepted(control.enterpriseData); }
      if (operation === 'vatVersionStart') { assert.deepEqual(payload, { aggOrgId: CONFIG.tenantId }); return accepted({ aggOrgId: CONFIG.tenantId, taskId: 'TEST-VERSION-TASK' }); }
      if (operation === 'vatVersionGet') { assert.deepEqual(payload, { aggOrgId: CONFIG.tenantId, taskId: 'TEST-VERSION-TASK' }); return accepted(control.versionData); }
      assert.equal(payload.accountId, CONFIG.accountId);
      if (operation === 'pitIdentity') return accepted({ zsfs: '查账征收', kyrq: '20250101', nsqx: '月', tzzxxlb: [{ ...PERSON }] });
      if (operation === 'pitPrepayment') {
        assert.equal(payload.bbmc, '1');
        return accepted({ tzzxxlb: [{ ...PERSON, yjse: money(control.prepaidMinor), tzzjcfy: '可使用' }] });
      }
      if (operation === 'pitDeclarationStatus') {
        assert.equal(payload.skssqq, '20260101'); assert.equal(payload.skssqz, '20261231');
        return accepted(control.declarationData);
      }
      if (operation === 'pitSubmit') {
        if (control.onSubmit) await control.onSubmit();
        if (control.submitError) throw control.submitError;
        control.submitted = structuredClone(payload);
        return control.submissionResponse === undefined ? accepted({ taskId: TASK_ID }) : control.submissionResponse;
      }
      if (operation === 'pitFeedback') {
        if (control.queryError) throw control.queryError;
        assert.equal(payload.taskId, TASK_ID);
        if (control.feedback === 'processing') return accepted({ result: { taskId: TASK_ID, taskStatus: '1', code: '2000', sbqklb: [] } });
        const noPayment = control.feedback === 'no_payment', claimedPaid = control.feedback === 'paid';
        return accepted({ result: { taskId: TASK_ID, taskStatus: '3', code: '2000', bbmc: '1', taskTypeCode: 'gs-scjy-sbsjbs',
          sbqklb: [{ ...PERSON, sbztbj: noPayment ? '5' : claimedPaid ? '7' : '6', fkztbj: noPayment ? '1' : claimedPaid ? '5' : '2',
            ybtse: control.submitted.yjns.yjnssb.tzzxxlb[0].ybtse,
            fknr: JSON.stringify({ sblsh: 'TEST-DECLARATION-REF', sbxh: 'TEST-DECLARATION-ID', clzt: 'Y' }) }] } });
      }
      if (operation === 'pitPaymentStatus') {
        assert.equal(payload.skssqq, '20260101'); assert.equal(payload.skssqz, '20261130'); assert.equal(payload.bbmc, '1');
        return accepted([{ ...PERSON, sbzt: control.payment === 'paid' ? '7' : '6', jkzt: 0,
          kkfhlb: control.payment === 'paid' ? [{ kkfhDm: '000', sjse: control.submitted.yjns.yjnssb.tzzxxlb[0].ybtse }] : [] }]);
      }
      if (operation === 'pitTaxCertificate') {
        assert.deepEqual(payload, { aggOrgId: CONFIG.tenantId, accountId: CONFIG.accountId, skssqq: '20260101', skssqz: '20261130' });
        return accepted(control.certificateData);
      }
      assert.fail(`unexpected or unsafe provider operation: ${operation}`);
    } } };
}
async function harness(t: Context, options: { config?: Record<string, unknown>; book?: PlatformState; http?: boolean } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'opsdeck-gateway-test-'));
  let durable = await openTaxStore({ directory });
  const clock = { value: new Date(AT) }, fault = { state: '', remaining: 0 };
  const store = { read: () => durable.read(), async transact(mutator: (draft: any) => unknown, revision?: number) {
    return durable.transact(async (draft: any) => {
      const result = await mutator(draft), next = result ?? draft;
      if (fault.remaining > 0 && next.jobs.some((job: any) => job.status === fault.state)) {
        fault.remaining--;
        throw Object.assign(new Error('test fixture: transaction could not be committed'), { code: 'TEST_STORE_WRITE_FAILED' });
      }
      return result;
    }, revision);
  } };
  const wire = mockProvider(), book = options.book ?? reviewedBook();
  let gateway: any, server: ReturnType<typeof createServer> | undefined;
  t.after(async () => {
    if (server?.listening) await new Promise<void>((resolve, reject) => { server!.close(error => error ? reject(error) : resolve()); server!.closeAllConnections(); });
    if (gateway) await gateway.close();
    await durable.close(); await rm(directory, { recursive: true, force: true });
  });
  let port = 4173;
  if (options.http) {
    server = createServer(async (req, res) => {
      try { if (!await gateway.handle(req, res)) { res.writeHead(404); res.end('not found'); } }
      catch (error) { res.writeHead(500); res.end(String(error)); }
    });
    await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', () => { server!.off('error', reject); resolve(); }); });
    const address = server.address(); assert.ok(address && typeof address !== 'string'); port = address.port;
  }
  const config = { ...CONFIG, dataDirectory: directory, ...options.config, port };
  gateway = await createTaxGateway({ config, provider: wire.provider, store, now: () => new Date(clock.value) });
  return { ...wire, get gateway() { return gateway; }, get service() { return gateway.service; }, config, book,
    get durable() { return durable; }, store, fault, clock, directory, port,
    async restart() {
      await gateway.close(); await durable.close();
      durable = await openTaxStore({ directory });
      gateway = await createTaxGateway({ config, provider: wire.provider, store, now: () => new Date(clock.value) });
    } };
}
async function ready(h: Awaited<ReturnType<typeof harness>>, book = h.book) {
  const prepared = await h.service.prepare(preparation(book));
  const reviewed = await h.service.review(prepared.id, { book, formHash: prepared.formHash, acknowledged: true });
  assert.equal(reviewed.status, 'reviewed'); return reviewed;
}
async function http(h: { port: number }, route: string, options: { method?: string; body?: unknown; rawBody?: string; csrf?: string; headers?: Record<string, string | undefined> } = {}) {
  const method = options.method || 'GET';
  const headers = { 'x-opsdeck-client': '1', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    ...(options.csrf ? { 'x-opsdeck-csrf': options.csrf } : {}), ...options.headers };
  return new Promise<{ status: number; headers: any; body: any }>((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: h.port, path: route, method,
      headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)) }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk))); res.on('error', reject);
      res.on('end', () => { try { resolve({ status: res.statusCode!, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
    });
    req.on('error', reject);
    const content = options.rawBody ?? (options.body === undefined ? (method === 'POST' ? '{}' : undefined) : JSON.stringify(options.body));
    if (content !== undefined) req.write(content);
    req.end();
  });
}

test('an unimplemented provider is rejected before opening the store, reading credentials or invoking transport', async () => {
  const accesses: string[] = [];
  const untouched = (label: string) => new Proxy({}, { get(_target, key) {
    accesses.push(`${label}.${String(key)}`); throw new Error('unsupported providers must stop before using configuration or transport');
  } });
  for (const providerId of ['shanxi_official', 'unknown', '__proto__', 'constructor', '', null]) {
    await assert.rejects(createTaxGateway({ providerId, config: untouched('config'), provider: untouched('transport') }),
      { code: 'UNSUPPORTED_PROVIDER', statusCode: 409 });
  }
  assert.deepEqual(accesses, []);
});

test('gateway prepares a reviewed real-core ledger with cumulative period and fresh live identity/prepayment evidence', async t => {
  const h = await harness(t);
  const first = await h.service.prepare(preparation(h.book));
  assert.equal(first.status, 'draft'); assert.equal(first.environment, 'production'); assert.equal(first.expectedTaxMinor, 0);
  assert.equal(first.payload.skssqq, '20260101'); assert.equal(first.payload.skssqz, '20261130');
  assert.equal(first.snapshot.evidence.identity.kyrq, '20250101'); assert.equal(first.snapshot.evidence.prepaymentRaw.data.tzzxxlb[0].yjse, '0.00');
  assert.equal(h.count('pitIdentity'), 1); assert.equal(h.count('pitPrepayment'), 1); assert.equal(h.count('pitSubmit'), 0);
  const again = await h.service.prepare(preparation(h.book));
  assert.equal(again.id, first.id); assert.equal((await h.durable.read()).jobs.length, 1);
});

test('gateway can fill an approved local template without inventing an investor or levy method', async t => {
  const h = await harness(t, { book: reviewedBook(100000) });
  const template = payloadFor(h.book);
  template.yjns.yjnssb.srze = '99999.00'; template.yjns.yjnssb.cbfy = '111.00';
  const templateFile = path.join(h.directory, 'approved-fixture-template.json');
  await writeFile(templateFile, JSON.stringify(template)); h.config.pitTemplateFile = templateFile;
  const input = preparation(h.book); delete input.providerPayload;
  const prepared = await h.service.prepare(input);
  assert.equal(prepared.payload.yjns.yjnssb.srze, 1010); assert.equal(prepared.payload.yjns.yjnssb.cbfy, 0);
  assert.equal(prepared.payload.yjns.yjnssb.tzzxxlb[0].zzhm, PERSON.zzhm);
  assert.equal(prepared.expectedTaxMinor, 2525); assert.equal(h.count('pitSubmit'), 0);
});

test('concurrent prepare and repeated review preserve one immutable prepared job', async t => {
  const h = await harness(t);
  const [a, b] = await Promise.all([h.service.prepare(preparation(h.book)), h.service.prepare(preparation(h.book))]);
  assert.equal(a.id, b.id); assert.equal(h.count('pitIdentity'), 1); assert.equal((await h.durable.read()).jobs.length, 1);
  await assert.rejects(h.service.review(a.id, { book: h.book, formHash: a.formHash, acknowledged: false }), { code: 'REVIEW_REQUIRED' });
  await assert.rejects(h.service.review(a.id, { book: h.book, formHash: 'tampered', acknowledged: true }), { code: 'STALE_SNAPSHOT' });
  const reviewed = await h.service.review(a.id, { book: h.book, formHash: a.formHash, acknowledged: true });
  assert.equal(reviewed.formHash, a.formHash); assert.equal(reviewed.status, 'reviewed');
});

test('zero PIT completes submit, refresh and archive with one provider write and durable receipts', async t => {
  const h = await harness(t), job = await ready(h);
  h.control.feedback = 'no_payment';
  h.control.onSubmit = async () => {
    const committed = (await h.durable.read()).jobs[0];
    assert.equal(committed.status, 'submitting'); assert.equal(committed.attempts, 1); assert.ok(committed.submittedAt);
  };
  const submitted = await h.service.submit(job.id, confirmation(job, h.book));
  assert.equal(submitted.status, 'succeeded'); assert.equal(submitted.payment.status, 'not_required');
  assert.equal(submitted.externalReference, 'TEST-DECLARATION-REF'); assert.equal(submitted.receipts.length, 1);
  const duplicate = await h.service.submit(job.id, confirmation(job, h.book));
  assert.equal(duplicate.status, 'succeeded'); assert.equal(h.count('pitSubmit'), 1); assert.equal(h.count('pitPaymentStatus'), 0);
  const archived = await h.service.archive(job.id);
  assert.equal(archived.status, 'archived'); assert.equal((await h.durable.read()).jobs[0].status, 'archived');
  const evidence = await h.service.evidence(job.id);
  assert.equal(evidence.format, 'opsdeck-tax-evidence-v1'); assert.equal(evidence.job.receipts[0].source, 'provider');
});

test('an officially cancelled and archived task permits a fresh reviewed submission without reviving the old task', async t => {
  const h = await harness(t), job = await ready(h);
  await h.service.submit(job.id, confirmation(job, h.book));
  const bytes = Buffer.from('OFFICIAL-CANCELLATION-TEST-FIXTURE');
  await h.service.recordManualResolution(job.id, { outcome: 'cancelled', dueMinor: 0, confirmation: TAXPAYER_ID,
    externalReference: 'TEST-OFFICIAL-CANCELLATION', reason: '已核验独立的正式作废办理凭证',
    declarationEvidence: { name: 'cancellation-fixture.txt', mime: 'text/plain', base64: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex') } });
  const archived = await h.service.archive(job.id);
  assert.equal(archived.status, 'archived'); assert.equal(archived.feedback.outcome, 'cancelled');
  const replacement = await h.service.prepare(preparation(h.book));
  assert.notEqual(replacement.id, job.id); assert.equal(replacement.status, 'draft');
  assert.equal(replacement.formHash, job.formHash); assert.equal(replacement.attempts, 0);
  assert.equal(h.count('pitSubmit'), 1, 'preparing a replacement must not submit it');
  await assert.rejects(h.service.submit(replacement.id, confirmation(replacement, h.book)), { code: 'INVALID_TRANSITION' });
  const reviewed = await h.service.review(replacement.id, { book: h.book, formHash: replacement.formHash, acknowledged: true });
  const submitted = await h.service.submit(reviewed.id, confirmation(reviewed, h.book));
  assert.equal(submitted.status, 'processing'); assert.equal(h.count('pitSubmit'), 2);
  assert.equal((await h.service.getJob(job.id)).status, 'archived');
  assert.ok((await h.service.getJob(job.id)).receipts.some((r: any) => r.kind === 'cancellation' && r.source === 'official_manual'));
  assert.equal((await h.durable.read()).jobs.length, 2);
});

test('positive PIT progresses through processing, due and independently verified paid without issuing a payment', async t => {
  const h = await harness(t, { book: reviewedBook(100000) }), job = await ready(h);
  const beforeBook = JSON.stringify(h.book);
  const sent = await h.service.submit(job.id, confirmation(job, h.book));
  assert.equal(sent.status, 'processing'); assert.equal(sent.expectedTaxMinor, 2525);
  h.control.feedback = 'due';
  const due = await h.service.refresh(job.id);
  assert.equal(due.status, 'payment_due'); assert.equal(due.payment.dueMinor, 2525); assert.equal(due.payment.paidMinor, null);
  await assert.rejects(h.service.archive(job.id), { code: 'ARCHIVE_BLOCKED' });
  h.control.payment = 'paid';
  const paid = await h.service.refresh(job.id);
  assert.equal(paid.status, 'paid'); assert.equal(paid.payment.paidMinor, 2525);
  assert.equal(paid.payment.reference, 'QXY-QUERY:TEST-PROVIDER-REQ'); assert.ok(paid.receipts.some((r: any) => r.kind === 'payment'));
  assert.equal((await h.service.archive(job.id)).status, 'archived');
  assert.equal(h.count('pitSubmit'), 1); assert.equal(h.count('pitPaymentStatus'), 2);
  assert.equal(JSON.stringify(h.book), beforeBook, 'gateway does not create a bank transaction or silently mutate the ledger');
  assert.ok(h.calls.every(c => !/thirdAgreement|payTask/i.test(c.operation)));
});

test('concurrent submits of the same job share one send; different ledgers cannot duplicate taxpayer and period', async t => {
  const h = await harness(t), first = await ready(h);
  const otherBook = reviewedBook(), second = await ready(h, otherBook);
  assert.notEqual(first.id, second.id);
  h.control.feedback = 'no_payment';
  const sameJob = await Promise.all([h.service.submit(first.id, confirmation(first, h.book)), h.service.submit(first.id, confirmation(first, h.book))]);
  assert.equal(sameJob[0].id, sameJob[1].id); assert.equal(h.count('pitSubmit'), 1);
  await assert.rejects(h.service.submit(second.id, confirmation(second, otherBook)), { code: 'DUPLICATE_SUBMISSION' });
  assert.equal(h.count('pitSubmit'), 1); assert.equal((await h.service.getJob(second.id)).status, 'reviewed');
});

test('concurrent different jobs serialize their submission intents so exactly one reaches the provider', async t => {
  const h = await harness(t), first = await ready(h), otherBook = reviewedBook(), second = await ready(h, otherBook);
  const results = await Promise.allSettled([h.service.submit(first.id, confirmation(first, h.book)), h.service.submit(second.id, confirmation(second, otherBook))]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.code, 'DUPLICATE_SUBMISSION'); assert.equal(h.count('pitSubmit'), 1);
});

test('expired initialization and changed accounting cannot submit a previously reviewed payload', async t => {
  const h = await harness(t), job = await ready(h);
  h.clock.value = new Date(new Date(AT).getTime() + 31 * 60000);
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'INITIALIZATION_EXPIRED' });
  h.clock.value = new Date(AT);
  const changed = act(h.book, { type: 'save_transaction', transaction: { date: '2026-11-20', kind: 'owner_contribution', amountMinor: 100, counterparty: '测试经营者', reconciled: true } });
  await assert.rejects(h.service.submit(job.id, confirmation(job, changed)), { code: 'STALE_FINANCIALS' });
  assert.equal(h.count('pitSubmit'), 0); assert.equal((await h.service.getJob(job.id)).attempts, 0);
});

test('the live prepayment check runs again immediately before submit and stops a newly discovered difference', async t => {
  const h = await harness(t), job = await ready(h);
  h.control.prepaidMinor = 1;
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'PREPAYMENT_MISMATCH' });
  assert.equal(h.count('pitPrepayment'), 2); assert.equal(h.count('pitSubmit'), 0);
  const preserved = await h.service.getJob(job.id);
  assert.equal(preserved.status, 'reviewed'); assert.equal(preserved.attempts, 0);
});

test('external current-period PIT returns block a duplicate even when their tax amount is zero', async t => {
  const h = await harness(t), job = await ready(h);
  h.control.declarationData = { ndhjlb: [], yjnslb: [{ ...PERSON, skssqq: '2026-01-01', skssqz: '2026-11-30',
    sbrq: '2026-12-01', sblx: '正常申报', sbqd: '客户端', ybtse: 0 }] };
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'PIT_ALREADY_FILED' });
  assert.equal(h.count('pitDeclarationStatus'), 1); assert.equal(h.count('pitSubmit'), 0);
  const preserved = await h.service.getJob(job.id);
  assert.equal(preserved.status, 'reviewed'); assert.equal(preserved.attempts, 0);
});

test('same-year annual PIT settlement blocks A-table submission even before the requested calendar year-end', async t => {
  const h = await harness(t), job = await ready(h);
  h.control.declarationData = { yjnslb: [], ndhjlb: [{ ...PERSON, skssqq: '2026-01-01', skssqz: '2026-12-31',
    sbrq: '2026-12-01', sblx: '正常申报', sbqd: '客户端', ybtse: 0 }] };
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'PIT_ANNUAL_ALREADY_FILED' });
  assert.equal(h.count('pitSubmit'), 0); assert.equal((await h.service.getJob(job.id)).attempts, 0);
});

test('missing declaration schemas, masked identities or invalid periods never count as evidence of no prior filing', async t => {
  const h = await harness(t), job = await ready(h);
  const row = { ...PERSON, skssqq: '2026-01-01', skssqz: '2026-11-30', sblx: '正常申报' };
  for (const data of [undefined, null, {}, { yjnslb: [] }, { ndhjlb: [] }, { yjnslb: 'none', ndhjlb: [] },
    { yjnslb: [{}], ndhjlb: [] }, { yjnslb: [], ndhjlb: [{}] },
    { yjnslb: [{ ...row, zzhm: '********' }], ndhjlb: [] },
    { yjnslb: [{ ...row, xm: '同证件但姓名冲突' }], ndhjlb: [] },
    { yjnslb: [{ ...row, skssqz: '2026-11-31' }], ndhjlb: [] },
    { yjnslb: [{ ...row, skssqq: '2026-11-01' }], ndhjlb: [] },
    { yjnslb: [{ ...row, skssqq: '2025-01-01' }], ndhjlb: [] },
  ]) {
    h.control.declarationData = data;
    await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'PIT_DECLARATION_STATUS_UNKNOWN' });
  }
  assert.equal(h.count('pitSubmit'), 0); assert.equal((await h.service.getJob(job.id)).attempts, 0);
});

test('earlier A returns and prior-year annual records do not falsely block a new current-period filing', async t => {
  const h = await harness(t), job = await ready(h);
  h.control.declarationData = {
    yjnslb: [{ ...PERSON, skssqq: '2026-01-01', skssqz: '2026-10-31', sblx: '正常申报', ybtse: 0 },
      { ...PERSON, xm: '已完整识别的其他经营者', zzhm: 'TEST-OTHER-OPERATOR', skssqq: '2026-01-01', skssqz: '2026-11-30', ybtse: 0 }],
    ndhjlb: [{ ...PERSON, skssqq: '2025-01-01', skssqz: '2025-12-31', sblx: '正常申报', ybtse: 0 }],
  };
  const sent = await h.service.submit(job.id, confirmation(job, h.book));
  assert.equal(sent.status, 'processing'); assert.equal(h.count('pitSubmit'), 1);
});

test('a later cumulative A return requires official correction rather than an earlier duplicate remote filing', async t => {
  const h = await harness(t), job = await ready(h);
  h.control.declarationData = { ndhjlb: [], yjnslb: [{ ...PERSON, skssqq: '2026-01-01', skssqz: '2026-12-31', sblx: '正常申报', ybtse: 0 }] };
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'PIT_LATER_PERIOD_ALREADY_FILED' });
  assert.equal(h.count('pitSubmit'), 0);
});

test('failure to commit the send intent prevents any provider write and leaves the reviewed job intact', async t => {
  const h = await harness(t), job = await ready(h);
  h.fault.state = 'submitting'; h.fault.remaining = 1;
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'TEST_STORE_WRITE_FAILED' });
  const preserved = (await h.durable.read()).jobs[0];
  assert.equal(preserved.status, 'reviewed'); assert.equal(preserved.attempts, 0); assert.equal(preserved.providerTaskId, '');
  assert.equal(h.count('pitSubmit'), 0);
});

test('acceptance persistence failure retains unknown outcome and cannot reissue the provider write', async t => {
  const h = await harness(t), job = await ready(h);
  h.fault.state = 'processing'; h.fault.remaining = 1;
  const uncertain = await h.service.submit(job.id, confirmation(job, h.book));
  assert.equal(uncertain.status, 'unknown'); assert.equal(uncertain.attempts, 1);
  assert.equal(uncertain.snapshot.submissionResponse.data.taskId, TASK_ID);
  assert.equal(uncertain.receipts.length, 0); assert.equal(h.count('pitFeedback'), 0);
  await h.service.submit(job.id, confirmation(job, h.book));
  const refreshed = await h.service.refresh(job.id);
  assert.equal(refreshed.status, 'unknown'); assert.equal(h.count('pitSubmit'), 1);
  assert.equal((await h.durable.read()).jobs[0].status, 'unknown');
});

test('an unrecognized acceptance retains the original response and one send intent without retrying the declaration', async t => {
  const h = await harness(t), job = await ready(h);
  const raw = { code: '2000', success: true, reqId: 'TEST-UNRECOGNIZED-ACCEPTANCE', data: { acknowledgement: 'TEST-UNSUPPORTED-SHAPE' } };
  h.control.submissionResponse = raw;
  const result = await h.service.submit(job.id, confirmation(job, h.book));
  assert.equal(result.status, 'unknown'); assert.equal(result.attempts, 1); assert.equal(result.providerTaskId, '');
  assert.equal(result.snapshot.lastProviderError.code, 'ACCEPTANCE_SCHEMA_UNKNOWN');
  assert.deepEqual(result.snapshot.submissionResponse, raw);
  assert.equal(result.receipts.length, 0);
  await h.service.submit(job.id, confirmation(job, h.book));
  const refreshed = await h.service.refresh(job.id);
  assert.equal(refreshed.status, 'unknown'); assert.deepEqual(refreshed.snapshot.submissionResponse, raw);
  assert.equal(h.count('pitSubmit'), 1); assert.equal(h.count('pitFeedback'), 0);
  assert.deepEqual((await h.durable.read()).jobs[0].snapshot.submissionResponse, raw);
});

test('provider timeout preserves one durable intent and refresh cannot invent an acceptance ID', async t => {
  const h = await harness(t), job = await ready(h);
  h.control.submitError = new ProviderError('fixture timeout after send', { code: 'TRANSPORT_UNKNOWN', outcome: 'unknown' });
  const result = await h.service.submit(job.id, confirmation(job, h.book));
  assert.equal(result.status, 'unknown'); assert.equal(result.providerTaskId, '');
  await h.service.submit(job.id, confirmation(job, h.book)); await h.service.refresh(job.id);
  assert.equal(h.count('pitSubmit'), 1); assert.equal(h.count('pitFeedback'), 0);
  await assert.rejects(h.service.cancelDraft(job.id, '取消重试'), { code: 'INVALID_TRANSITION' });
});

test('manual follow-up input cannot override the workflow event or forge provider payment evidence', async t => {
  const h = await harness(t), job = await ready(h); h.control.feedback = 'no_payment';
  await h.service.submit(job.id, confirmation(job, h.book));
  const attemptedArchive = await h.service.recordFollowUp(job.id, { type: 'archive', kind: 'support', note: '测试需要人工核验的事项' });
  assert.equal(attemptedArchive.status, 'succeeded'); assert.equal(attemptedArchive.followUps.length, 1);
  assert.equal(attemptedArchive.events.at(-1).type, 'follow_up');
  const attemptedPayment = await h.service.recordFollowUp(job.id, { type: 'feedback', kind: 'payment', note: '测试只能登记跟进事项',
    feedback: { source: 'provider', taskId: TASK_ID, outcome: 'paid', paidMinor: 0, raw: { spoofed: true } } });
  assert.equal(attemptedPayment.status, 'succeeded'); assert.equal(attemptedPayment.payment.status, 'not_required');
  assert.equal(attemptedPayment.receipts.some((r: any) => r.kind === 'payment'), false);
  assert.equal(attemptedPayment.followUps.length, 2); assert.equal(h.count('pitSubmit'), 1);
});

test('missing configuration, disabled submissions, demo ledgers and changed environment fail before a provider write', async t => {
  const unconfigured = await harness(t, { config: { appSecret: '' } });
  assert.equal(unconfigured.service.status().credentialsConfigured, false);
  await assert.rejects(unconfigured.service.prepare(preparation(unconfigured.book)), { code: 'NOT_CONFIGURED' });
  assert.equal(unconfigured.calls.length, 0);
  const h = await harness(t), demo = structuredClone(h.book); demo.demo = true;
  await assert.rejects(h.service.prepare(preparation(demo)), { code: 'DEMO_FORBIDDEN' });
  assert.equal(h.calls.length, 0);
  const job = await ready(h); h.config.submissionEnabled = false;
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'SUBMISSION_DISABLED' });
  h.config.submissionEnabled = true; h.config.authorizationExpiresAt = '2026-12-08';
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'SUBMISSION_DISABLED' });
  h.config.authorizationExpiresAt = CONFIG.authorizationExpiresAt; h.config.environment = 'sandbox';
  await assert.rejects(h.service.refresh(job.id), { code: 'JOB_BINDING_CHANGED' });
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'JOB_BINDING_CHANGED' });
  assert.equal(h.count('pitSubmit'), 0); assert.equal((await h.service.listJobs()).length, 1, 'history remains readable');
});

test('configuration diagnostics work without credentials and never invoke a provider or create a task', async t => {
  const h = await harness(t, { config: { appKey: '', appSecret: '', accountId: '', authorizationReference: '', submissionEnabled: false } });
  const report = await h.service.diagnose({ mode: 'configuration' });
  assert.equal(report.mode, 'configuration'); assert.equal(report.readOnly, true); assert.equal(report.ready, false);
  for (const id of ['credentials', 'authorization', 'account_pit_business_a', 'submission_switch']) assert.equal(report.checks.find((c: any) => c.id === id).status, 'blocked');
  assert.equal(h.calls.length, 0); assert.deepEqual(await h.service.listJobs(), []);
  assert.equal(h.service.status().authorizationValid, false);
  assert.equal(h.service.status().capabilities.find((c: any) => c.taxKind === 'pit_business_a').submit, false);
  const connection = await h.service.diagnose({ mode: 'connection' });
  assert.equal(connection.checks.find((c: any) => c.id === 'oauth').status, 'not_checked');
  assert.equal(h.calls.length, 0);
});

test('the closed submission switch still permits supported preparation and review, but never sends a declaration', async t => {
  const h = await harness(t, { config: { submissionEnabled: false } });
  assert.equal(h.service.status().capabilities.find((c: any) => c.taxKind === 'pit_business_a').submit, true);
  assert.equal(h.service.status().submissionEnabled, false);
  const job = await ready(h);
  assert.equal(job.status, 'reviewed');
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'SUBMISSION_DISABLED' });
  assert.equal(h.count('pitSubmit'), 0);
});

test('connection-only diagnostics authenticate the application without implying subject authorization', async t => {
  const h = await harness(t, { config: { authorizationReference: '', submissionEnabled: false } });
  const report = await h.service.diagnose({ mode: 'connection' });
  assert.equal(report.ready, true); assert.equal(report.readOnly, true);
  assert.deepEqual(h.calls.map(c => c.operation), ['oauth']);
  assert.equal(h.service.status().connectionStatus, 'verified'); assert.equal(h.service.status().subjectStatus, 'not_checked');
  assert.equal(h.service.status().diagnosticsCurrent, true);
  assert.equal(h.service.status().submissionEnabled, false);
  for (const sensitive of [CONFIG.appKey, CONFIG.appSecret, CONFIG.authorizationReference]) assert.ok(!JSON.stringify(report).includes(sensitive));
  h.clock.value = new Date(+h.clock.value + 5 * 60_000 + 1);
  assert.equal(h.service.status().connectionStatus, 'not_checked', 'old connectivity must not stay green indefinitely');
  assert.equal(h.service.status().diagnosticsCurrent, false);
});

test('subject diagnostics enforce authorization, ledger binding and supported sandbox product before any remote call', async t => {
  const h = await harness(t, { config: { authorizationExpiresAt: '2026-12-08' } });
  const input = { mode: 'subject', taxKind: 'pit_business_a', book: h.book, filingId: h.book.filings.at(-1)!.id };
  const expired = await h.service.diagnose(input);
  assert.equal(expired.ready, false); assert.equal(expired.checks.at(-1).code, 'AUTHORIZATION_INVALID'); assert.equal(h.calls.length, 0);
  await assert.rejects(h.service.prepare(preparation(h.book)), { code: 'AUTHORIZATION_INVALID' });
  h.config.authorizationExpiresAt = CONFIG.authorizationExpiresAt;
  const mismatch = structuredClone(h.book); mismatch.profile.creditCode = '111111111111111111';
  const denied = await h.service.diagnose({ ...input, book: mismatch });
  assert.equal(denied.checks.at(-1).id, 'book_binding'); assert.equal(denied.checks.at(-1).status, 'blocked'); assert.equal(h.calls.length, 0);
  const sandbox = await harness(t, { config: { environment: 'sandbox', baseUrl: 'https://sandbox-api.qixiangyun.com' } });
  const vat = await sandbox.service.diagnose({ ...input, taxKind: 'vat_small', book: sandbox.book });
  assert.equal(vat.ready, false); assert.equal(sandbox.calls.length, 0);
});

test('PIT diagnostics verify investor and prepayments but never claim a remotely verified enterprise tax number', async t => {
  const h = await harness(t, { config: { environment: 'sandbox', baseUrl: 'https://sandbox-api.qixiangyun.com', submissionEnabled: false } });
  const report = await h.service.diagnose({ mode: 'subject', taxKind: 'pit_business_a', book: h.book, filingId: h.book.filings.at(-1)!.id });
  assert.deepEqual(h.calls.map(c => c.operation), ['oauth', 'pitIdentity', 'pitPrepayment']);
  assert.equal(report.environment, 'sandbox'); assert.equal(report.ready, false);
  assert.equal(report.checks.find((c: any) => c.id === 'investor').status, 'passed');
  assert.equal(report.checks.find((c: any) => c.id === 'taxpayer_remote').status, 'not_checked');
  assert.equal(h.service.status().subjectStatus, 'partial'); assert.equal(h.service.status().submissionEnabled, false);
  assert.deepEqual(await h.service.listJobs(), []);
  assert.ok(!JSON.stringify(report).includes(PERSON.zzhm), 'diagnostic summaries must not echo identity document numbers');
});

test('enterprise subject diagnostics match exact collected taxpayer fields and do not accept a generic success envelope', async t => {
  const h = await harness(t, { config: { enabledTaxKinds: ['vat_small'] } });
  const input = { mode: 'subject', taxKind: 'vat_small', book: h.book, filingId: h.book.filings.at(-1)!.id };
  const verified = await h.service.diagnose(input);
  assert.equal(verified.checks.find((c: any) => c.id === 'taxpayer_remote').status, 'passed');
  assert.deepEqual(h.calls.map(c => c.operation), ['oauth', 'orgQuery', 'vatVersionStart', 'vatVersionGet']);
  assert.equal(verified.checks.find((c: any) => c.id === 'vat_form_version').code, 'VAT_NEW_FORM_UNSUPPORTED');
  assert.equal(verified.ready, false); assert.equal(h.service.status().capabilities.find((c: any) => c.taxKind === 'vat_small').submit, false);
  for (const data of [{}, { nsxxDto: { nsrsbh: 'DIFFERENT', nsrmc: NAME } }, { nsxxDto: { nsrsbh: TAXPAYER_ID, nsrmc: '另一主体' } }]) {
    h.control.enterpriseData = data;
    const report = await h.service.diagnose(input);
    assert.equal(report.ready, false); assert.equal(report.checks.at(-1).status, 'failed');
  }
  assert.deepEqual(await h.service.listJobs(), []); assert.equal(h.count('vatSubmit'), 0);
});

test('VAT version checks retain the same read-only task and block upgraded or unknown forms before initialization', async t => {
  const h = await harness(t, { config: { enabledTaxKinds: ['vat_small'] } });
  const input = { mode: 'subject', taxKind: 'vat_small', book: h.book, filingId: h.book.filings.at(-1)!.id };
  h.control.versionData.businessStatus = 1;
  assert.equal((await h.service.diagnose(input)).checks.at(-1).code, 'VAT_VERSION_PENDING');
  h.control.versionData.businessStatus = 3;
  assert.equal((await h.service.diagnose(input)).checks.at(-1).code, 'VAT_NEW_FORM_UNSUPPORTED');
  assert.equal(h.count('vatVersionStart'), 1); assert.equal(h.count('vatVersionGet'), 2);
  await assert.rejects(h.service.prepare({ ...preparation(h.book), taxKind: 'vat_small', providerPayload: {} }), { code: 'VAT_NEW_FORM_UNSUPPORTED' });
  h.control.versionData.result.isNewVat = 'N';
  await assert.rejects(h.service.prepare({ ...preparation(h.book), taxKind: 'vat_small', providerPayload: {} }), { code: 'VAT_VERSION_UNKNOWN' });
  h.control.versionData.taskId = 'DIFFERENT';
  assert.equal((await h.service.diagnose(input)).checks.at(-1).code, 'VAT_VERSION_BINDING');
  assert.equal(h.count('vatSubmit'), 0); assert.equal(h.count('vatInitStart'), 0); assert.deepEqual(await h.service.listJobs(), []);
});

test('task provider access binds application and product account while permitting a secret rotation', async t => {
  const h = await harness(t), job = await ready(h);
  assert.match(job.snapshot.connectionBinding, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(job).includes(CONFIG.appKey));
  for (const key of ['appKey', 'accountId'] as const) {
    h.config[key] = `${CONFIG[key]}-OTHER`;
    await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'JOB_BINDING_CHANGED' });
    assert.equal(h.count('pitSubmit'), 0);
    h.config[key] = CONFIG[key];
  }
  h.config.appSecret = 'ROTATED-TEST-SECRET';
  const sent = await h.service.submit(job.id, confirmation(job, h.book)); assert.equal(sent.status, 'processing');
  const queries = h.count('pitFeedback'); h.config.appKey = 'OTHER-TEST-APPLICATION';
  await assert.rejects(h.service.refresh(job.id), { code: 'JOB_BINDING_CHANGED' }); assert.equal(h.count('pitFeedback'), queries);
  assert.equal((await h.service.evidence(job.id)).job.id, job.id, 'history and evidence remain accessible');
  await assert.rejects(h.service.prepare(preparation(h.book)), { code: 'DUPLICATE_SUBMISSION' }, 'changing application cannot release the tax-period lock');
});

test('legacy unbound tasks remain readable but cannot reuse current credentials for provider requests', async t => {
  const h = await harness(t), job = await ready(h);
  await h.service.submit(job.id, confirmation(job, h.book));
  await h.store.transact((state: any) => { delete state.jobs[0].snapshot.connectionBinding; });
  const queries = h.count('pitFeedback');
  await assert.rejects(h.service.refresh(job.id), { code: 'JOB_CONNECTION_UNVERIFIED' });
  assert.equal(h.count('pitFeedback'), queries); assert.equal((await h.service.evidence(job.id)).job.id, job.id);
});

test('query errors preserve state and structured redacted code/request evidence; unknown writes stay non-retryable', async t => {
  const h = await harness(t), job = await ready(h);
  await h.service.submit(job.id, confirmation(job, h.book));
  h.control.queryError = new ProviderError(`暂时不可用 ${CONFIG.appSecret}`, { code: 'QXY_505070', requestId: 'TEST-ERROR-REQUEST' });
  const result = await h.service.refresh(job.id);
  assert.equal(result.status, 'processing'); assert.equal(result.snapshot.lastProviderError.code, 'QXY_505070');
  assert.equal(result.snapshot.lastProviderError.category, 'product_access'); assert.equal(result.snapshot.lastProviderError.requestId, 'TEST-ERROR-REQUEST');
  assert.equal(result.events.at(-1).details.providerError.code, 'QXY_505070'); assert.ok(!JSON.stringify(result).includes(CONFIG.appSecret));
  const uncertain = await harness(t), pending = await ready(uncertain);
  uncertain.control.submitError = new ProviderError('timeout', { code: 'QXY_504001', requestId: 'TEST-TIMEOUT-REQUEST', outcome: 'unknown' });
  const unknown = await uncertain.service.submit(pending.id, confirmation(pending, uncertain.book));
  assert.equal(unknown.status, 'unknown'); assert.equal(unknown.snapshot.lastProviderError.retryable, false);
  assert.equal(unknown.events.at(-1).requestId, 'TEST-TIMEOUT-REQUEST'); assert.equal(uncertain.count('pitSubmit'), 1);
  await uncertain.service.submit(pending.id, confirmation(pending, uncertain.book)); assert.equal(uncertain.count('pitSubmit'), 1);
});

test('HTTP diagnostics require the existing same-origin and session protections even without credentials', async t => {
  const h = await harness(t, { http: true, config: { appSecret: '' } });
  const absent = await http(h, '/api/tax/diagnostics', { method: 'POST', body: { mode: 'configuration' } });
  assert.equal(absent.body.error.code, 'SESSION_EXPIRED');
  const session = await http(h, '/api/tax/session');
  const checked = await http(h, '/api/tax/diagnostics', { method: 'POST', csrf: session.body.csrfToken, body: { mode: 'configuration' } });
  assert.equal(checked.status, 200); assert.equal(checked.body.ready, false); assert.equal(checked.body.readOnly, true);
  const foreign = await http(h, '/api/tax/diagnostics', { method: 'POST', csrf: session.body.csrfToken, body: { mode: 'connection' }, headers: { origin: 'https://other.invalid' } });
  assert.equal(foreign.body.error.code, 'CROSS_ORIGIN'); assert.equal(h.calls.length, 0);
});

test('verified positive PIT payment can retrieve, deduplicate, archive and download provider PDFs without changing tax facts', async t => {
  const h = await harness(t, { book: reviewedBook(30_000_000), http: true }), job = await ready(h);
  h.control.certificateData.ndhj = [{ ...PERSON, jkzt: '1', jksbyy: '请先进行申报缴款，才能开具完税证明', wszmlb: [] }];
  await h.service.submit(job.id, confirmation(job, h.book));
  h.control.feedback = 'paid'; h.control.payment = 'paid';
  const paid = await h.service.refresh(job.id); assert.equal(paid.status, 'paid'); assert.ok(paid.payment.paidMinor > 0);
  const session = await http(h, '/api/tax/session');
  const fetched = await http(h, `/api/tax/jobs/${job.id}/tax-certificates`, { method: 'POST', csrf: session.body.csrfToken });
  assert.equal(fetched.status, 200); assert.equal(fetched.body.status, 'paid');
  assert.deepEqual(fetched.body.payment, paid.payment); assert.deepEqual(fetched.body.feedback, paid.feedback);
  assert.equal(fetched.body.events.at(-1).details.ignoredResults[0].code, 'ANNUAL_UNPAID_NO_CERTIFICATE');
  const certificate = fetched.body.receipts.find((r: any) => r.kind === 'tax_certificate');
  assert.equal(certificate.source, 'provider'); assert.equal(certificate.data.periodVerification, 'request_context_only');
  assert.deepEqual(certificate.data.requestedPeriod, { startDate: '2026-01-01', endDate: '2026-11-30' });
  const retrieved = await http(h, `/api/tax/jobs/${job.id}/tax-certificates/${certificate.id}`);
  assert.equal(retrieved.status, 200); assert.equal(retrieved.body.base64, h.control.certificateData.yjns[0].wszmlb[0]);
  assert.equal(createHash('sha256').update(Buffer.from(retrieved.body.base64, 'base64')).digest('hex'), retrieved.body.sha256);
  const repeated = await h.service.fetchTaxCertificates(job.id);
  assert.equal(repeated.receipts.filter((r: any) => r.kind === 'tax_certificate').length, 1);
  await h.service.archive(job.id);
  assert.equal((await h.service.fetchTaxCertificates(job.id)).status, 'archived');
  assert.equal(h.count('pitSubmit'), 1); assert.equal(h.count('pitTaxCertificate'), 3);
  assert.equal(h.calls.some(c => ['pitPayment', 'vatPayment', 'thirdAgreementPayment', 'withholdingVoucher', 'pitCorrect', 'pitAbandoned'].includes(c.operation)), false);
  await assert.rejects(h.service.taxCertificateFile(job.id, 'unrelated-file'), { code: 'CERTIFICATE_NOT_FOUND' });
});

test('certificates reject unpaid, sandbox, wrong-investor and unbound access without manufacturing a receipt', async t => {
  const h = await harness(t, { book: reviewedBook(30_000_000) }), job = await ready(h);
  await h.service.submit(job.id, confirmation(job, h.book));
  await assert.rejects(h.service.fetchTaxCertificates(job.id), { code: 'CERTIFICATE_NOT_PAID' }); assert.equal(h.count('pitTaxCertificate'), 0);
  h.control.feedback = 'paid'; h.control.payment = 'paid'; await h.service.refresh(job.id);
  h.control.certificateData.yjns[0].zzhm = 'ANOTHER-INVESTOR';
  await assert.rejects(h.service.fetchTaxCertificates(job.id), { code: 'CERTIFICATE_INVESTOR_MISMATCH' });
  assert.equal((await h.service.getJob(job.id)).receipts.some((r: any) => r.kind === 'tax_certificate'), false);
  const count = h.count('pitTaxCertificate'); h.config.accountId = 'ANOTHER-ACCOUNT';
  await assert.rejects(h.service.fetchTaxCertificates(job.id), { code: 'JOB_BINDING_CHANGED' }); assert.equal(h.count('pitTaxCertificate'), count);
  const sandbox = await harness(t, { book: reviewedBook(30_000_000), config: { environment: 'sandbox', baseUrl: 'https://sandbox-api.qixiangyun.com' } }), testJob = await ready(sandbox);
  await sandbox.service.submit(testJob.id, confirmation(testJob, sandbox.book)); sandbox.control.feedback = 'paid'; sandbox.control.payment = 'paid'; await sandbox.service.refresh(testJob.id);
  await assert.rejects(sandbox.service.fetchTaxCertificates(testJob.id), { code: 'CERTIFICATE_SCOPE' }); assert.equal(sandbox.count('pitTaxCertificate'), 0);
});

test('loopback HTTP completes prepare/review/submit/refresh/archive using a fresh CSRF session', async t => {
  const h = await harness(t, { http: true });
  const session = await http(h, '/api/tax/session');
  assert.equal(session.status, 200); assert.match(session.body.csrfToken, /^[a-f0-9]{64}$/);
  const csrf = session.body.csrfToken;
  const prepared = await http(h, '/api/tax/jobs/prepare', { method: 'POST', csrf, body: preparation(h.book) });
  assert.equal(prepared.status, 200); assert.equal(prepared.body.status, 'draft');
  const id = prepared.body.id, formHash = prepared.body.formHash;
  const reviewed = await http(h, `/api/tax/jobs/${id}/review`, { method: 'POST', csrf, body: { book: h.book, formHash, acknowledged: true } });
  assert.equal(reviewed.status, 200); assert.equal(reviewed.body.status, 'reviewed');
  const submitted = await http(h, `/api/tax/jobs/${id}/submit`, { method: 'POST', csrf, body: confirmation(prepared.body, h.book) });
  assert.equal(submitted.status, 200); assert.equal(submitted.body.status, 'processing');
  h.control.feedback = 'no_payment';
  const refreshed = await http(h, `/api/tax/jobs/${id}/refresh`, { method: 'POST', csrf });
  assert.equal(refreshed.status, 200); assert.equal(refreshed.body.status, 'succeeded');
  const archived = await http(h, `/api/tax/jobs/${id}/archive`, { method: 'POST', csrf });
  assert.equal(archived.status, 200); assert.equal(archived.body.status, 'archived');
  const evidence = await http(h, `/api/tax/jobs/${id}/evidence`);
  assert.equal(evidence.status, 200); assert.equal(evidence.body.job.externalReference, 'TEST-DECLARATION-REF');
  const listed = await http(h, `/api/tax/jobs?bookId=${h.book.id}`);
  assert.equal(listed.body.length, 1); assert.equal(h.count('pitSubmit'), 1);
});

test('loopback HTTP blocks forged Host, cross-origin, cross-site and missing client headers without disclosing data', async t => {
  const h = await harness(t, { http: true });
  for (const [headers, expected] of [
    [{ host: `attacker.invalid:${h.port}` }, 'INVALID_HOST'],
    [{ origin: 'https://attacker.invalid' }, 'CROSS_ORIGIN'],
    [{ 'sec-fetch-site': 'cross-site' }, 'CROSS_SITE'],
    [{ 'x-opsdeck-client': undefined }, 'CLIENT_HEADER_REQUIRED'],
  ] as const) {
    const result = await http(h, '/api/tax/session', { headers });
    assert.equal(result.status, 409); assert.equal(result.body.error.code, expected); assert.equal(result.body.csrfToken, undefined);
  }
  const status = await http(h, '/api/tax/status', { headers: { host: `localhost:${h.port}`, origin: `http://localhost:${h.port}`, 'sec-fetch-site': 'same-origin' } });
  assert.equal(status.status, 200); assert.equal(status.headers['cache-control'], 'no-store');
  assert.equal(status.headers['cross-origin-resource-policy'], 'same-origin'); assert.equal(status.headers['access-control-allow-origin'], undefined);
  assert.equal(status.headers['x-content-type-options'], 'nosniff');
  assert.ok(!JSON.stringify(status.body).includes(CONFIG.appSecret)); assert.equal(status.body.appKey, undefined);
  assert.equal(h.calls.length, 0);
});

test('loopback writes require the current CSRF token and valid JSON before touching the workflow', async t => {
  const h = await harness(t, { http: true });
  for (const csrf of [undefined, 'wrong-session']) {
    const denied = await http(h, '/api/tax/jobs/prepare', { method: 'POST', csrf, body: preparation(h.book) });
    assert.equal(denied.status, 409); assert.equal(denied.body.error.code, 'SESSION_EXPIRED');
  }
  const csrf = (await http(h, '/api/tax/session')).body.csrfToken;
  const type = await http(h, '/api/tax/jobs/prepare', { method: 'POST', csrf, headers: { 'content-type': 'text/plain' }, body: preparation(h.book) });
  assert.equal(type.body.error.code, 'CONTENT_TYPE');
  const invalid = await http(h, '/api/tax/jobs/prepare', { method: 'POST', csrf, rawBody: '{broken' });
  assert.equal(invalid.body.error.code, 'INVALID_JSON');
  const array = await http(h, '/api/tax/jobs/prepare', { method: 'POST', csrf, body: [] });
  assert.equal(array.body.error.code, 'INVALID_BODY');
  const unsupported = await http(h, '/api/tax/status', { method: 'PUT' });
  assert.equal(unsupported.status, 405); assert.equal(unsupported.body.error.code, 'METHOD_NOT_ALLOWED');
  assert.equal((await h.durable.read()).jobs.length, 0); assert.equal(h.calls.length, 0);
});

async function seededOfficialEvidence(h: Awaited<ReturnType<typeof harness>>) {
  let job = createJob({ environment: 'production', tenantId: CONFIG.tenantId, taxpayerId: TAXPAYER_ID, taxpayerName: NAME,
    taxKind: 'pit_business_a', period: PERIOD, sourceBookId: h.book.id, sourceFilingId: h.book.filings.at(-1)!.id,
    financialRevision: h.book.financialRevision, snapshot: { fixtureOnly: true }, payload: { fixtureOnly: true }, expectedTaxMinor: 10000 }, { now: AT });
  job = transitionJob(job, { type: 'review', financialRevision: job.financialRevision, formHash: job.formHash, acknowledged: true }, { now: AT });
  job = transitionJob(job, { type: 'begin_submit', financialRevision: job.financialRevision, formHash: job.formHash, confirmation: TAXPAYER_ID }, { now: AT });
  job = transitionJob(job, { type: 'transport_unknown', message: '仅测试夹具：未知任务，未实际发送服务商请求' }, { now: AT });
  await h.durable.transact(state => { state.jobs.push(job); });
  const bytes = Buffer.from(JSON.stringify({ fixtureOnly: true, notAnOfficialDocument: true, label: 'HTTP tax certificate fixture' }));
  const evidence = { kind: 'payment', taxKind: job.taxKind, period: job.period, taxpayerId: job.taxpayerId,
    documentType: 'tax_certificate_table', referenceType: 'certificate_number', reference: 'TEST-HTTP-CERTIFICATE', noReferenceReason: '',
    occurredOn: '2026-12-08', officialDueMinor: null, paidMinor: 10004, principalMinor: null, scopeConfirmed: true,
    note: '虚构完税证明测试：保留实际金额，本金和申报结果仍待核实，不提供或编造申报编号。', confirmation: job.taxpayerId,
    evidence: { name: 'synthetic-http-certificate.json', mime: 'application/json', base64: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex') } };
  return { job, evidence };
}

test('loopback HTTP retains a certificate with unknown principal, leaves filing/payment untouched, and recovers it after restart', async t => {
  const h = await harness(t, { http: true }), { job, evidence } = await seededOfficialEvidence(h);
  const csrf = (await http(h, '/api/tax/session')).body.csrfToken;
  const saved = await http(h, `/api/tax/jobs/${job.id}/official-evidence`, { method: 'POST', csrf, body: evidence });
  assert.equal(saved.status, 200); assert.equal(saved.body.status, job.status); assert.equal(saved.body.externalReference, '');
  assert.deepEqual(saved.body.payment, job.payment); assert.deepEqual(saved.body.feedback, job.feedback);
  assert.equal(saved.body.receipts.length, 1); assert.equal(saved.body.receipts[0].kind, 'official_evidence');
  assert.equal(saved.body.receipts[0].data.paidMinor, 10004); assert.equal(saved.body.receipts[0].data.principalMinor, null);
  assert.equal(saved.body.receipts[0].data.referenceType, 'certificate_number');
  assert.deepEqual(saved.body.receipts[0].data.evidence, evidence.evidence);
  assert.equal(saved.body.expectedTaxMinor, 10000); assert.equal(saved.body.events.at(-1).details.factsOnly, true);
  const stored = await h.durable.read(); assert.deepEqual(stored.jobs[0], saved.body);
  assert.deepEqual(h.calls, [], 'saving documentary facts must not authenticate, submit, query or pay through the provider');

  await h.restart();
  const restored = await http(h, `/api/tax/jobs/${job.id}/evidence`);
  assert.equal(restored.status, 200); assert.deepEqual(restored.body.job, saved.body);
  assert.deepEqual(await h.durable.read(), stored, 'reopening the durable store recovers the original bytes and unchanged tax facts');
  const nextCsrf = (await http(h, '/api/tax/session')).body.csrfToken; assert.notEqual(nextCsrf, csrf);
  const expired = await http(h, `/api/tax/jobs/${job.id}/official-evidence`, { method: 'POST', csrf, body: evidence });
  assert.equal(expired.status, 409); assert.equal(expired.body.error.code, 'SESSION_EXPIRED');
  assert.deepEqual(await h.durable.read(), stored); assert.deepEqual(h.calls, []);
});

test('loopback official evidence rejects missing CSRF, cross-origin, another taxpayer and a corrupt original atomically', async t => {
  const h = await harness(t, { http: true }), { job, evidence } = await seededOfficialEvidence(h);
  const csrf = (await http(h, '/api/tax/session')).body.csrfToken, before = await h.durable.read();
  const attempts = [
    { options: { body: evidence }, code: 'SESSION_EXPIRED' },
    { options: { csrf: 'expired-session', body: evidence }, code: 'SESSION_EXPIRED' },
    { options: { csrf, body: evidence, headers: { origin: 'https://other.invalid' } }, code: 'CROSS_ORIGIN' },
    { options: { csrf, body: { ...evidence, taxpayerId: '111111111111111111', confirmation: '111111111111111111' } }, code: 'OFFICIAL_EVIDENCE_SCOPE' },
    { options: { csrf, body: { ...evidence, evidence: { ...evidence.evidence, sha256: '0'.repeat(64) } } }, code: 'INVALID_EVIDENCE' },
  ];
  for (const { options, code } of attempts) {
    const denied = await http(h, `/api/tax/jobs/${job.id}/official-evidence`, { method: 'POST', ...options });
    assert.equal(denied.status, 409); assert.equal(denied.body.error.code, code);
    assert.deepEqual(await h.durable.read(), before, `${code} must not change jobs, receipts, audit history or the store revision`);
  }
  assert.deepEqual(h.calls, []);
});

function previousAccountPitTask() {
  let job = createJob({ environment: 'production', tenantId: 'TEST-OLD-ACCOUNT', taxpayerId: TAXPAYER_ID, taxpayerName: NAME,
    taxKind: 'pit_business_a', period: '2026-10', sourceBookId: 'TEST-OLD-BOOK', sourceFilingId: 'TEST-OLD-FILING', financialRevision: 1,
    snapshot: { calculation: { endDate: '2026-10-31' } }, payload: { fixture: 'previous-account-return' }, expectedTaxMinor: 1000 }, { now: AT });
  job = transitionJob(job, { type: 'review', financialRevision: job.financialRevision, formHash: job.formHash, acknowledged: true }, { now: AT });
  job = transitionJob(job, { type: 'begin_submit', financialRevision: job.financialRevision, formHash: job.formHash, confirmation: TAXPAYER_ID }, { now: AT });
  return transitionJob(job, { type: 'accepted', taskId: 'TEST-OLD-TASK' }, { now: AT });
}
function previousAccountPaid(job: any) {
  return transitionJob(job, { type: 'feedback', feedback: { source: 'provider', taskId: job.providerTaskId, outcome: 'paid',
    reference: 'TEST-OLD-DECLARATION', paymentReference: 'TEST-OLD-PAYMENT', dueMinor: 1000, paidMinor: 1000,
    message: '纯测试夹具：前期独立缴款已核实', raw: { fixture: 'verified-prior-payment' }, receivedAt: AT } }, { now: AT });
}

test('preparation retains verified PIT payments from another account before any provider request', async t => {
  const h = await harness(t);
  await h.durable.transact(state => { state.jobs.push(previousAccountPaid(previousAccountPitTask())); });
  await assert.rejects(h.service.prepare(preparation(h.book)), { code: 'PREPAYMENT_BELOW_KNOWN_API' });
  assert.equal(h.calls.length, 0); assert.equal((await h.durable.read()).jobs.length, 1);
});

test('transaction rejects a new cumulative PIT send while another account still has an unresolved period', async t => {
  const h = await harness(t), job = await ready(h);
  await h.durable.transact(state => { state.jobs.push(previousAccountPitTask()); });
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'PIT_YEAR_UNRESOLVED' });
  assert.equal(h.count('pitSubmit'), 0);
  assert.equal((await h.durable.read()).jobs.find(item => item.id === job.id).status, 'reviewed');
});

test('transaction rechecks a prior payment that becomes verified during asynchronous submit preflight', async t => {
  const h = await harness(t), job = await ready(h), prior = previousAccountPitTask();
  await h.durable.transact(state => { state.jobs.push(prior); });
  const originalRequest = h.provider.request;
  h.provider.request = async (operation: string, payload: any) => {
    const raw = await originalRequest(operation, payload);
    if (operation === 'pitDeclarationStatus') {
      await h.durable.transact(state => {
        const index = state.jobs.findIndex(item => item.id === prior.id);
        state.jobs[index] = previousAccountPaid(state.jobs[index]);
      });
    }
    return raw;
  };
  await assert.rejects(h.service.submit(job.id, confirmation(job, h.book)), { code: 'PREPAYMENT_BELOW_KNOWN_API' });
  assert.equal(h.count('pitDeclarationStatus'), 1); assert.equal(h.count('pitSubmit'), 0);
  const state = await h.durable.read();
  assert.equal(state.jobs.find(item => item.id === prior.id).status, 'paid');
  assert.equal(state.jobs.find(item => item.id === job.id).status, 'reviewed');
});
