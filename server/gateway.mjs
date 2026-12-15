import { randomBytes } from 'node:crypto';
import { readTaxConfig, DOCS_DATE } from './config.mjs';
import { createTaxProvider } from './providers/index.mjs';
import { openTaxStore } from './store.mjs';
import { createJob, transitionJob, assertNoDuplicateSubmission, hashJson } from './workflow.mjs';
import { gate, bookContext, assertCurrentBook } from './forms.mjs';
import { assertKnownPitPrepayments } from './prepayments.mjs';

const finished = new Set(['succeeded', 'payment_due', 'paid', 'archived']);
const object = x => x && typeof x === 'object' && !Array.isArray(x);
/** Single-user loopback gateway. No browser-controlled provider URL or authentication material. */
export async function createTaxGateway({ config = readTaxConfig(), provider, providerId = 'qixiangyun', store: suppliedStore, now = () => new Date() } = {}) {
  const taxProvider = createTaxProvider(config, { providerId, transport: provider, now });
  const store = suppliedStore || await openTaxStore({ directory: config.dataDirectory });
  const sessionToken = randomBytes(32).toString('hex');
  let lastDiagnostics = null, lastDiagnosticsBinding = '';
  const flights = new Map();
  async function single(key, fn) {
    if (flights.has(key)) return flights.get(key);
    const task = Promise.resolve().then(fn); flights.set(key, task);
    try { return await task; } finally { flights.delete(key); }
  }
  function inConfig(job) { return job.environment === config.environment && job.tenantId === config.tenantId && job.taxpayerId === config.taxpayerId; }
  function assertConnection(job) {
    gate(job.snapshot.connectionBinding, 'JOB_CONNECTION_UNVERIFIED', '历史任务没有保存应用与产品账户绑定，不能使用当前凭证继续发送或查询。请保留原任务，由服务商核实并登记官方结果；未提交草稿可关闭后重新准备。');
    gate(job.snapshot.connectionBinding === taxProvider.connectionBinding(job.taxKind), 'JOB_BINDING_CHANGED', '应用 AppKey 或该税种的账户绑定已改变。请恢复原应用、accountId / orgId 后继续查询；换密钥不允许跨应用复用任务号。');
  }
  const failure = taxProvider.failure;
  async function getJob(id, requireBinding = true) {
    const job = (await store.read()).jobs.find(x => x.id === id);
    gate(job, 'JOB_NOT_FOUND', '申报任务不存在。');
    if (requireBinding) gate(inConfig(job), 'JOB_BINDING_CHANGED', '网关环境或绑定主体已改变，此历史任务仅供查阅。请恢复原绑定后查询。');
    return job;
  }
  async function change(id, event, extra) {
    const updated = await store.transact(state => {
      const index = state.jobs.findIndex(j => j.id === id); gate(index >= 0, 'JOB_NOT_FOUND', '申报任务不存在。');
      state.jobs[index] = transitionJob(state.jobs[index], event, { now: now().toISOString() });
      if (extra) extra(state.jobs[index]);
    });
    return updated.jobs.find(j => j.id === id);
  }
  async function assertKnownPrepayments(context) {
    assertKnownPitPrepayments(context, (await store.read()).jobs, config);
  }
  async function diagnose(input = {}) {
    gate(object(input), 'INVALID_DIAGNOSTIC_INPUT', '诊断参数必须是对象。');
    gate(Object.keys(input).every(key => ['mode', 'taxKind', 'book', 'filingId'].includes(key)), 'INVALID_DIAGNOSTIC_INPUT', '诊断不接收自定义接口、凭据或申报报文。');
    gate(input.taxKind === undefined || ['pit_business_a', 'vat_small'].includes(input.taxKind), 'UNSUPPORTED_TAX_KIND', '诊断只支持已实现的经营所得 A 表或小规模增值税。');
    const mode = input.mode || 'configuration';
    gate(['configuration', 'connection', 'subject'].includes(mode), 'INVALID_DIAGNOSTIC_MODE', '请选择配置检查、应用连接或主体检查。');
    return single(`diagnostics:${hashJson(input)}`, async () => {
      const all = taxProvider.configurationChecks(now());
      const ids = mode === 'connection' ? ['environment', 'credentials'] : mode === 'subject'
        ? ['environment', 'credentials', 'taxpayer', 'authorization', 'products', `account_${input.taxKind}`] : all.map(check => check.id);
      const checks = all.filter(check => ids.includes(check.id));
      const report = { checkedAt: now().toISOString(), mode, environment: config.environment, readOnly: true, ready: false,
        ...(input.taxKind ? { taxKind: input.taxKind } : {}), checks, limitations: [...taxProvider.diagnosticLimitations] };
      const finish = () => {
        report.ready = checks.length > 0 && checks.every(check => check.status === 'passed');
        lastDiagnostics = report;
        lastDiagnosticsBinding = taxProvider.diagnosticBinding();
        return structuredClone(report);
      };
      if (mode === 'configuration') return finish();
      if (mode === 'subject') {
        try {
          gate(['pit_business_a', 'vat_small'].includes(input.taxKind), 'UNSUPPORTED_TAX_KIND', '主体检查只支持已实现的经营所得 A 表或小规模增值税。');
          taxProvider.assertConfigured(input.taxKind, { authorization: true, now: now() });
        } catch (error) { checks.push({ id: 'product_access', status: 'blocked', ...failure(error, 'diagnose') }); return finish(); }
      }
      if (checks.some(check => check.status === 'blocked')) {
        checks.push({ id: 'oauth', status: 'not_checked', message: '本地必要配置未通过，未向服务商发送请求。' }); return finish();
      }
      let context;
      if (mode === 'subject') {
        try { context = bookContext(input, config, now()); checks.push({ id: 'book_binding', status: 'passed', message: '当前已复核底稿的主体、期间与网关绑定一致。' }); }
        catch (error) { checks.push({ id: 'book_binding', status: 'blocked', ...failure(error, 'diagnose') }); return finish(); }
      }
      try {
        const result = await taxProvider.authenticate();
        gate(result?.authenticated === true, 'AUTH_DIAGNOSTIC_UNVERIFIED', '未取得明确的应用认证结果。');
        checks.push({ id: 'oauth', status: 'passed', message: '应用令牌已取得或仍在有效缓存期内；这不替代企业办税授权。', requestId: failure({ requestId: result.requestId }, 'diagnose').requestId });
      } catch (error) { checks.push({ id: 'oauth', status: 'failed', ...failure(error, 'diagnose') }); return finish(); }
      if (mode === 'connection') return finish();
      try {
        const subject = await taxProvider.diagnoseSubject(context, input.taxKind);
        checks.push(...subject.checks); report.limitations.push(...subject.limitations);
      } catch (error) { checks.push({ id: 'subject_query', status: 'failed', ...failure(error, 'diagnose') }); }
      return finish();
    });
  }
  async function listJobs(bookId) { return (await store.read()).jobs.filter(j => !bookId || j.sourceBookId === bookId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  async function discover(input) {
    taxProvider.assertConfigured(undefined, { authorization: true, now: now() });
    return taxProvider.discover(bookContext(input, config, now()));
  }
  async function prepare(input) {
    taxProvider.assertConfigured(input.taxKind, { authorization: true, now: now() });
    const context = bookContext(input, config, now()); await assertKnownPrepayments(context);
    return single(`prepare:${context.book.id}:${context.filing.id}:${input.taxKind}`, async () => {
      const { payload, evidence } = await taxProvider.prepare(context, input.providerPayload);
      const job = createJob({ environment: config.environment, tenantId: config.tenantId, taxpayerId: config.taxpayerId, taxpayerName: config.taxpayerName,
        taxKind: input.taxKind, period: context.filing.period, sourceBookId: context.book.id, sourceFilingId: context.filing.id, financialRevision: context.book.financialRevision,
        payload, expectedTaxMinor: context.expectedTaxMinor,
        snapshot: { financialHash: context.financialHash, connectionBinding: taxProvider.connectionBinding(input.taxKind), calculation: context.calculation, preparedAt: now().toISOString(), evidence, policyCheckedAt: DOCS_DATE } }, { now: now().toISOString() });
      let selected = job;
      await store.transact(state => {
        assertKnownPitPrepayments(context, state.jobs, config);
        const same = state.jobs.find(j => j.idempotencyKey === job.idempotencyKey && j.snapshot.connectionBinding === job.snapshot.connectionBinding && !['cancelled', 'failed'].includes(j.status)
          && !(j.status === 'archived' && j.feedback?.outcome === 'cancelled'));
        if (same) { selected = same; return; }
        assertNoDuplicateSubmission(state.jobs, job);
        gate(state.jobs.length < 5000, 'STORE_LIMIT', '申报任务已达本机容量限制，请先备份并联系维护人员。');
        state.jobs.push(job);
      });
      return selected;
    });
  }
  async function review(id, input) {
    const job = await getJob(id); taxProvider.assertConfigured(job.taxKind, { authorization: true, now: now() }); assertConnection(job);
    const context = assertCurrentBook(job, input.book, config, now()); await assertKnownPrepayments(context);
    return change(id, { type: 'review', financialRevision: input.book.financialRevision, formHash: input.formHash, acknowledged: input.acknowledged });
  }
  async function refresh(id) {
    return single(`refresh:${id}`, async () => {
      let job = await getJob(id); taxProvider.assertConfigured(job.taxKind);
      if (['draft', 'reviewed', 'cancelled', 'archived', 'paid'].includes(job.status)) return job;
      taxProvider.assertConfigured(job.taxKind, { authorization: true, now: now() }); assertConnection(job);
      if (!job.providerTaskId) return change(id, { type: 'query_error', message: '未取得可核验的服务商任务号，请凭审计请求信息联系服务商核实；结果未明时不能重报。' });
      try {
        job = await change(id, { type: 'feedback', feedback: await taxProvider.declarationFeedback(job) });
        if (taxProvider.canQueryPayment(job) && finished.has(job.status) && job.payment.status !== 'not_required' && job.payment.status !== 'paid') {
          const { raw, feedback: payment } = await taxProvider.paymentFeedback(job);
          if (payment.outcome === 'paid') job = await change(id, { type: 'feedback', feedback: payment });
          else job = await change(id, { type: 'query_error', message: payment.message }, next => { next.snapshot.lastPaymentQuery = raw; });
        }
        return job;
      } catch (error) {
        const detail = failure(error);
        return change(id, { type: 'query_error', message: detail.message, requestId: detail.requestId, providerError: detail }, next => { next.snapshot.lastProviderError = detail; });
      }
    });
  }
  async function submit(id, input) {
    return single(`submit:${id}`, async () => {
      let job = await getJob(id); taxProvider.assertConfigured(job.taxKind, { submission: true, now: now() });
      gate(input.confirmation === config.taxpayerId, 'CONFIRMATION_REQUIRED', '请确认当前环境和申报内容，输入本次纳税人识别号。');
      if (['submitting', 'processing', 'unknown', 'succeeded', 'payment_due', 'paid', 'archived'].includes(job.status)) return job;
      assertConnection(job);
      const context = assertCurrentBook(job, input.book, config, now()); await assertKnownPrepayments(context);
      gate(now().getTime() - Date.parse(job.snapshot.preparedAt) <= 30 * 60000, 'INITIALIZATION_EXPIRED', '初始化信息超过 30 分钟，请关闭未提交任务并重新准备、复核。');
      // Fresh read-only checks occur BEFORE persisting the one-time submission intent.
      await taxProvider.validateSubmission(job, context);
      const committed = await store.transact(state => {
        const index = state.jobs.findIndex(j => j.id === id); gate(index >= 0, 'JOB_NOT_FOUND', '任务不存在。');
        // A previous return may become paid while the remote preflight awaits.
        // Reconcile against this transaction's latest state before the send intent.
        assertKnownPitPrepayments(context, state.jobs, config);
        assertNoDuplicateSubmission(state.jobs, state.jobs[index]);
        state.jobs[index] = transitionJob(state.jobs[index], { type: 'begin_submit', financialRevision: input.book.financialRevision, formHash: input.formHash, confirmation: input.confirmation }, { now: now().toISOString() });
      });
      job = committed.jobs.find(j => j.id === id);
      let response;
      try {
        response = await taxProvider.submitDeclaration(job);
        const { taskId, requestId } = taxProvider.parseAcceptance(response);
        job = await change(id, { type: 'accepted', taskId, requestId, message: '服务商已受理请求，等待税局最终反馈。' }, next => { next.snapshot.submissionResponse = response; });
      } catch (error) {
        const detail = failure(error, 'submit');
        const event = { type: error.outcome === 'rejected' ? 'provider_rejected' : 'transport_unknown', message: detail.message, code: detail.code, requestId: detail.requestId, providerError: detail };
        return change(id, event, next => { next.snapshot.lastProviderError = detail; if (response) next.snapshot.submissionResponse = response; });
      }
      return refresh(id);
    });
  }
  async function archive(id) { await getJob(id); return change(id, { type: 'archive' }); }
  async function fetchTaxCertificates(id) {
    return single(`certificate:${id}`, async () => {
      const job = await getJob(id);
      taxProvider.assertConfigured(job.taxKind, { authorization: true, now: now() }); assertConnection(job);
      const { raw, requestId } = await taxProvider.fetchTaxCertificates(job);
      return change(id, { type: 'tax_certificate', raw, requestId: failure({ requestId }, 'certificate').requestId });
    });
  }
  async function taxCertificateFile(id, receiptId) {
    const job = await getJob(id, false), receipt = job.receipts.find(item => item.id === receiptId && item.kind === 'tax_certificate' && item.source === 'provider');
    gate(receipt, 'CERTIFICATE_NOT_FOUND', '该任务没有对应的完税证明原件。');
    return structuredClone(receipt.data);
  }
  async function cancelDraft(id, reason) { await getJob(id, false); return change(id, { type: 'cancel_draft', reason }); }
  async function recordManualResolution(id, resolution) { await getJob(id); return change(id, { type: 'manual_resolution', resolution }); }
  async function recordManualEvidence(id, evidence) { await getJob(id, false); return change(id, { type: 'manual_evidence', evidence }); }
  async function recordFollowUp(id, input) { await getJob(id, false); return change(id, { type: 'follow_up', kind: input.kind, note: input.note,
    externalReference: input.externalReference, evidence: input.evidence, followUpId: input.followUpId }); }
  async function evidence(id) {
    return { format: 'opsdeck-tax-evidence-v1', exportedAt: now().toISOString(), note: '原始服务商反馈与本机审计，不是伪造的税局 PDF。银行流水须单独保存。', job: await getJob(id, false) };
  }

  const status = () => {
    const recent = lastDiagnostics && lastDiagnosticsBinding === taxProvider.diagnosticBinding() && now().getTime() - Date.parse(lastDiagnostics.checkedAt) <= 5 * 60000 ? lastDiagnostics : null;
    const oauth = recent?.checks.find(check => check.id === 'oauth');
    const subject = recent?.checks.find(check => check.id === 'taxpayer_remote');
    return { ...taxProvider.status(now()), configurationChecks: taxProvider.configurationChecks(now()),
      connectionStatus: oauth?.status === 'passed' ? 'verified' : oauth?.status === 'failed' ? 'failed' : 'not_checked',
      subjectStatus: subject?.status === 'passed' ? 'verified' : subject?.status === 'not_checked' ? 'partial' : recent?.checks.some(check => check.id === 'subject_query' && check.status === 'failed') ? 'failed' : 'not_checked',
      diagnosticsCurrent: Boolean(recent),
      lastDiagnostics: lastDiagnostics ? structuredClone(lastDiagnostics) : null };
  };
  const service = { status, diagnose, listJobs, discover, prepare, review, submit, refresh, archive, fetchTaxCertificates, taxCertificateFile, cancelDraft, recordFollowUp, recordManualResolution, recordManualEvidence, evidence, getJob };
  function authorizeRequest(req, write) {
    const host = req.headers.host || '';
    gate(host === `127.0.0.1:${config.port}` || host === `localhost:${config.port}`, 'INVALID_HOST', '本机报税网关仅允许 localhost 同源访问。');
    gate(!req.headers.origin || req.headers.origin === `http://${host}`, 'CROSS_ORIGIN', '拒绝跨站报税请求。');
    gate(!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site']), 'CROSS_SITE', '拒绝跨站读取报税信息。');
    gate(req.headers['x-opsdeck-client'] === '1', 'CLIENT_HEADER_REQUIRED', '缺少本机客户端标识。');
    if (write) gate(req.headers['x-opsdeck-csrf'] === sessionToken, 'SESSION_EXPIRED', '本机网关会话已更新，请刷新页面后重试。');
  }
  async function body(req) {
    gate((req.headers['content-type'] || '').split(';')[0].trim() === 'application/json', 'CONTENT_TYPE', '请求必须使用 application/json。');
    let length = 0; const chunks = [];
    for await (const chunk of req) { length += chunk.length; gate(length <= 18 * 1024 * 1024, 'BODY_TOO_LARGE', '请求超过 18 MB。'); chunks.push(chunk); }
    let parsed; try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { gate(false, 'INVALID_JSON', '请求 JSON 格式无效。'); }
    gate(object(parsed), 'INVALID_BODY', '请求内容必须为对象。'); return parsed;
  }
  async function handle(req, res) {
    const url = new URL(req.url || '/', `http://127.0.0.1:${config.port}`);
    if (!url.pathname.startsWith('/api/tax/')) return false;
    const respond = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' }); res.end(JSON.stringify(data)); };
    try {
      const write = req.method === 'POST'; authorizeRequest(req, write);
      if (!['GET', 'POST'].includes(req.method)) { respond(405, { error: { code: 'METHOD_NOT_ALLOWED', message: '此操作不支持该请求方法。' } }); return true; }
      const route = url.pathname.slice('/api/tax/'.length);
      if (req.method === 'GET') {
        if (route === 'session') respond(200, { csrfToken: sessionToken });
        else if (route === 'status') respond(200, service.status());
        else if (route === 'jobs') respond(200, await listJobs(url.searchParams.get('bookId') || undefined));
        else {
          const file = /^jobs\/([a-zA-Z0-9-]+)\/tax-certificates\/([a-zA-Z0-9-]+)$/.exec(route);
          if (file) { respond(200, await taxCertificateFile(file[1], file[2])); return true; }
          const match = /^jobs\/([a-zA-Z0-9-]+)(\/evidence)?$/.exec(route);
          if (!match) respond(404, { error: { code: 'NOT_FOUND', message: '接口不存在。' } });
          else respond(200, match[2] ? await evidence(match[1]) : await getJob(match[1], false));
        }
      } else {
        const input = await body(req);
        if (route === 'diagnostics') respond(200, await diagnose(input));
        else if (route === 'discover') respond(200, await discover(input));
        else if (route === 'jobs/prepare') respond(200, await prepare(input));
        else {
          const match = /^jobs\/([a-zA-Z0-9-]+)\/(review|submit|refresh|archive|cancel|follow-up|resolve|official-evidence|tax-certificates)$/.exec(route);
          if (!match) respond(404, { error: { code: 'NOT_FOUND', message: '接口不存在。' } });
          else {
            const [ , id, action ] = match;
            const result = action === 'review' ? await review(id, input) : action === 'submit' ? await submit(id, input) : action === 'refresh' ? await refresh(id)
              : action === 'archive' ? await archive(id) : action === 'tax-certificates' ? await fetchTaxCertificates(id) : action === 'cancel' ? await cancelDraft(id, input.reason) : action === 'resolve' ? await recordManualResolution(id, input) : action === 'official-evidence' ? await recordManualEvidence(id, input) : await recordFollowUp(id, input);
            respond(200, result);
          }
        }
      }
    } catch (error) {
      respond(error.statusCode || 400, { error: failure(error, 'gateway') });
    }
    return true;
  }
  return { handle, service, config, async close() { if (!suppliedStore) await store.close(); } };
}
