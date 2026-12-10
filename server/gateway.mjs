import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { readTaxConfig, publicStatus, configurationChecks, assertConfigured, TAX_KINDS, DOCS_DATE } from './config.mjs';
import { createQixiangyunClient } from './qixiangyun.mjs';
import { openTaxStore } from './store.mjs';
import { createJob, transitionJob, assertNoDuplicateSubmission, hashJson, taxCertificateContext } from './workflow.mjs';
import { gate, bookContext, assertCurrentBook, validatePitIdentity, validatePitPayload, fillPitTemplate, validateVatPayload, pitRange, amount, chinaDate } from './forms.mjs';
import { parsePitFeedback, parsePitPayment, parseVatFeedback, taskIdFromAcceptance } from './feedback.mjs';
import { connectionBinding, safeGatewayError, DIAGNOSTIC_LIMITATIONS } from './diagnostics.mjs';
import { parseVatVersion } from './vat-version.mjs';

const LABELS = { vat_small: '增值税及附加（小规模）', pit_business_a: '经营所得 A 表预缴', pit_business_b: '经营所得 B 表年度汇算', pit_business_c: '经营所得 C 表多处经营汇总', stamp: '印花税', financial_statements: '财务报表报送' };
const finished = new Set(['succeeded', 'payment_due', 'paid', 'archived']);
const object = x => x && typeof x === 'object' && !Array.isArray(x);
function parseDocument(value) {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return null; } }
  return object(value) ? value : null;
}

/** Single-user loopback gateway. No browser-controlled provider URL or authentication material. */
export async function createTaxGateway({ config = readTaxConfig(), provider = createQixiangyunClient(config), store: suppliedStore, now = () => new Date() } = {}) {
  const store = suppliedStore || await openTaxStore({ directory: config.dataDirectory });
  const sessionToken = randomBytes(32).toString('hex');
  let lastDiagnostics = null, lastDiagnosticsBinding = '';
  const diagnosticBinding = () => hashJson({ environment: config.environment, baseUrl: config.baseUrl, appKey: config.appKey, appSecret: config.appSecret,
    tenantId: config.tenantId, accountId: config.accountId, orgId: config.orgId, taxpayerId: config.taxpayerId, taxpayerName: config.taxpayerName,
    authorizationReference: config.authorizationReference, authorizationExpiresAt: config.authorizationExpiresAt, enabledTaxKinds: config.enabledTaxKinds });
  const flights = new Map(), initializations = new Map(), taxLists = new Map(), vatVersions = new Map();
  async function single(key, fn) {
    if (flights.has(key)) return flights.get(key);
    const task = Promise.resolve().then(fn); flights.set(key, task);
    try { return await task; } finally { flights.delete(key); }
  }
  function inConfig(job) { return job.environment === config.environment && job.tenantId === config.tenantId && job.taxpayerId === config.taxpayerId; }
  function assertConnection(job) {
    gate(job.snapshot.connectionBinding, 'JOB_CONNECTION_UNVERIFIED', '历史任务没有保存应用与产品账户绑定，不能使用当前凭证继续发送或查询。请保留原任务，由服务商核实并登记官方结果；未提交草稿可关闭后重新准备。');
    gate(job.snapshot.connectionBinding === connectionBinding(config, job.taxKind), 'JOB_BINDING_CHANGED', '应用 AppKey 或该税种的账户绑定已改变。请恢复原应用、accountId / orgId 后继续查询；换密钥不允许跨应用复用任务号。');
  }
  const failure = (error, operation = 'query') => safeGatewayError(error, config, { operation, at: now().toISOString() });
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
  function filingMonth() { const date = chinaDate(now()); return { year: Number(date.slice(0, 4)), period: Number(date.slice(5, 7)) }; }
  const providerIdentity = context => ({ aggOrgId: config.tenantId, accountId: config.accountId, ...pitRange(context) });
  async function enterpriseIdentity() {
    const raw = await provider.request('orgQuery', { aggOrgId: config.tenantId });
    const identity = raw.data?.nsxxDto;
    gate(typeof identity?.nsrsbh === 'string' && typeof identity?.nsrmc === 'string', 'SUBJECT_IDENTITY_MISSING', '服务商最近采集的企业资料缺少完整税号或名称；先由服务商核实本主体底档。');
    gate(identity.nsrsbh.trim().toUpperCase() === config.taxpayerId && identity.nsrmc.trim() === config.taxpayerName,
      'SUBJECT_IDENTITY_MISMATCH', '服务商返回企业的税号或名称与本机绑定不一致，停止访问该主体申报。');
    return raw;
  }
  async function vatVersion() {
    const key = connectionBinding(config, 'vat_small');
    return single(`vat-version:${key}`, async () => {
      let cached = vatVersions.get(key);
      if (!cached || now().getTime() - cached.at > 15 * 60_000) {
        const started = await provider.request('vatVersionStart', { aggOrgId: config.tenantId });
        const taskId = taskIdFromAcceptance(started);
        gate(String(started.data?.aggOrgId) === config.tenantId, 'VAT_VERSION_BINDING', '表版查询受理主体与本机绑定不一致。');
        cached = { taskId, at: now().getTime() }; vatVersions.set(key, cached);
      }
      const raw = await provider.request('vatVersionGet', { aggOrgId: config.tenantId, taskId: cached.taskId });
      return parseVatVersion(raw, { tenantId: config.tenantId, taskId: cached.taskId });
    });
  }
  async function livePit(context) {
    const parameters = providerIdentity(context);
    const identityRaw = await provider.request('pitIdentity', parameters);
    const person = validatePitIdentity(identityRaw.data, context);
    const prepaymentRaw = await provider.request('pitPrepayment', { ...parameters, bbmc: '1' });
    const list = prepaymentRaw.data?.tzzxxlb;
    gate(Array.isArray(list) && list.length === 1, 'PREPAYMENT_UNKNOWN', '未取得唯一经营者的税局累计预缴信息。');
    const row = list[0];
    gate(row.xm === person.xm && row.zzlx === person.zzlx && String(row.zzhm) === String(person.zzhm), 'PREPAYMENT_INVESTOR_MISMATCH', '累计预缴查询的经营者与当前申报不一致。');
    gate(amount(row.yjse, '税局累计预缴') === context.calculation.pitPrepaidMinor, 'PREPAYMENT_MISMATCH', '税局已预缴金额与账本不一致。请先在账套设置核实累计预缴，重新生成并复核底稿。');
    if (context.calculation.ownerDeductionMinor > 0) gate(row.tzzjcfy === '可使用', 'DEDUCTION_UNAVAILABLE', '税局未确认本经营者可使用投资者费用扣除，请检查综合所得与经营所得扣除归属。');
    return { identity: identityRaw.data, identityRaw, prepaymentRaw };
  }
  async function assertPitNotAlreadyFiled(context, identity) {
    const person = validatePitIdentity(identity, context), range = pitRange(context), year = range.skssqz.slice(0, 4);
    // checkStatus lists successful returns in the queried range; it has no documented
    // per-row status enum. Query the whole year so a December annual return is not
    // hidden by a prepayment period ending earlier in the year.
    // https://s.apifox.cn/apidoc/docs-site/2393904/api-286566705
    const raw = await provider.request('pitDeclarationStatus', { aggOrgId: config.tenantId, accountId: config.accountId,
      skssqq: `${year}0101`, skssqz: `${year}1231` });
    const data = raw?.data;
    gate(raw?.success === true && String(raw.code) === '2000' && object(data) && Array.isArray(data.yjnslb) && Array.isArray(data.ndhjlb),
      'PIT_DECLARATION_STATUS_UNKNOWN', '未取得完整的经营所得预缴及年度申报记录，不能确认外部申报状态，请稍后查询或在官方系统核实。');
    const dateValue = value => {
      if (typeof value !== 'string') return null;
      const normalized = /^\d{8}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}` : value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return null;
      const date = new Date(`${normalized}T00:00:00Z`);
      return Number.isFinite(+date) && date.toISOString().slice(0, 10) === normalized ? normalized.replaceAll('-', '') : null;
    };
    for (const [annual, rows] of [[true, data.ndhjlb], [false, data.yjnslb]]) {
      for (const row of rows) {
        gate(object(row) && ['xm', 'zzlx', 'zzhm'].every(key => typeof row[key] === 'string' && row[key].trim() && !/[＊*]/.test(row[key])),
          'PIT_DECLARATION_STATUS_UNKNOWN', '申报记录缺少可核验的完整经营者身份，不能将脱敏或缺失记录当作未申报。');
        const start = dateValue(row.skssqq), end = dateValue(row.skssqz);
        gate(start && end && start <= end, 'PIT_DECLARATION_STATUS_UNKNOWN', '申报记录的税款所属期缺失或无效，请先在官方系统核实。');
        if (row.zzhm !== String(person.zzhm)) continue;
        gate(row.xm === person.xm && row.zzlx === person.zzlx, 'PIT_DECLARATION_STATUS_UNKNOWN', '同一证件号码的申报记录存在姓名或证件类型差异，请核实身份，不能当作其他人的记录忽略。');
        if (end.slice(0, 4) !== year) continue;
        gate(start.slice(0, 4) === year, 'PIT_DECLARATION_STATUS_UNKNOWN', '该经营者本年申报记录的累计起期跨年，需核对原申报，不能直接重报。');
        gate(!annual, 'PIT_ANNUAL_ALREADY_FILED', '该经营者本年度已有经营所得汇算申报记录，不能继续以预缴 A 表报送。请核实年度 B 表及相应更正办理。');
        if (end === range.skssqz) {
          gate(start === range.skssqq, 'PIT_DECLARATION_STATUS_UNKNOWN', '税局已有相同截止期但起期不同的经营所得记录，需核实原表，不能作为首次申报重报。');
          gate(false, 'PIT_ALREADY_FILED', '税局已有该经营者本期经营所得申报记录，已阻止重复报送。请查询原回执，必要时办理正式更正或作废。');
        }
        gate(end < range.skssqz, 'PIT_LATER_PERIOD_ALREADY_FILED', '该经营者已有本年度后续属期申报，不能直接补报此前 A 表。请在官方系统核实累计申报及更正顺序。');
      }
    }
    // Empty lists can reflect tax-bureau synchronization lag. They never release
    // the durable local taxpayer/tax-kind/period submission lock or allow a retry.
  }
  async function assertKnownPrepayments(context) {
    const seen = new Map();
    for (const job of (await store.read()).jobs) {
      if (!inConfig(job) || job.environment !== 'production' || job.taxKind !== 'pit_business_a' || job.period.slice(0, 4) !== context.filing.period.slice(0, 4) || !['paid','archived','cancelled'].includes(job.status)) continue;
      const end = job.snapshot.calculation?.endDate;
      if (!end || end >= context.calculation.endDate || job.payment.status !== 'paid') continue;
      gate(job.payment.paidMinor !== null, 'PRIOR_PAYMENT_UNKNOWN', '历史 API 申报的缴款金额尚未核实，不能重复抵扣或漏记预缴。');
      gate(job.payment.paidMinor === job.expectedTaxMinor, 'PRIOR_PRINCIPAL_UNRESOLVED', '历史实缴与申报税款本金不同，请先核实更正差额、滞纳金和罚款，不能全部计入经营所得预缴。');
      const mirrored = context.book.apiTaxRecords?.find(record => record.jobId === job.id);
      const refunded = mirrored?.refundedMinor ?? 0;
      gate(Number.isSafeInteger(refunded) && refunded >= 0 && refunded <= job.payment.paidMinor, 'REFUND_AMOUNT_INVALID', '累计退回本金必须在该任务已核实的实缴本金范围内。');
      const cancelled = job.feedback?.outcome === 'cancelled';
      const reference = cancelled ? job.receipts.filter(receipt => receipt.kind === 'declaration').at(-1)?.reference : job.externalReference;
      if (mirrored) gate(mirrored.environment === job.environment && mirrored.taxpayerId === job.taxpayerId && mirrored.taxKind === job.taxKind
        && mirrored.period === job.period && mirrored.sourceBookId === job.sourceBookId && mirrored.sourceBookId === context.book.id
        && mirrored.sourceFilingId === job.sourceFilingId && mirrored.sourceFinancialRevision === job.financialRevision
        && mirrored.externalReference === reference && mirrored.paidMinor === job.payment.paidMinor,
        'PRIOR_RECORD_MISMATCH', '账本中的历史申报与网关原始任务或实缴本金不一致，请重新核验并同步原始回执。');
      if (refunded > 0) gate(job.followUps.some(f => f.kind === 'refund' && f.status === 'completed' && f.evidence && f.externalReference === mirrored.refundReference
        && mirrored.refundAttachmentIds?.some(id => context.book.attachments.some(attachment => attachment.id === id && attachment.sha256 === f.evidence.sha256))),
        'REFUND_EVIDENCE_NOT_LINKED', '本地退回本金尚未关联已办结的官方退款凭证，请同步退款跟进后再核对预缴。');
      gate(!cancelled || refunded === job.payment.paidMinor, 'CANCELLED_REFUND_UNRESOLVED', '历史已缴申报已正式作废，须先同步并核清原税款退款本金；不能遗漏已缴事实或默认自动冲回。');
      const key = reference || job.id, net = job.payment.paidMinor - refunded, previous = seen.get(key);
      gate(!previous || previous.scope === job.submissionScopeKey && previous.paid === job.payment.paidMinor && previous.net === net,
        'PRIOR_REFERENCE_CONFLICT', '不同历史申报复用了同一官方编号或金额存在冲突，请核对原件，不能覆盖后继续计算累计预缴。');
      seen.set(key, { scope: job.submissionScopeKey, paid: job.payment.paidMinor, net });
    }
    const known = [...seen.values()].reduce((sum, item) => sum + item.net, 0);
    gate(context.calculation.pitPrepaidMinor >= known, 'PREPAYMENT_BELOW_KNOWN_API', '本地累计预缴少于已核实的历史 API 缴款，请同步回执并更新预缴后再申报。');
  }
  async function obligationData() {
    const month = filingMonth(), key = `${connectionBinding(config, 'vat_small')}:${month.year}-${month.period}`;
    return single(`obligations:${key}`, async () => {
      let cached = taxLists.get(key);
      if (cached?.raw && now().getTime() - cached.at < 120000) return cached.raw;
      if (!cached || now().getTime() - cached.at > 15 * 60000) {
        const started = await provider.request('obligationStart', { aggOrgId: config.tenantId, ...month });
        cached = { taskId: taskIdFromAcceptance(started), at: now().getTime() }; taxLists.set(key, cached);
      }
      const raw = await provider.request('taskQuery', { aggOrgId: config.tenantId, taskId: cached.taskId });
      if (Number(raw.data?.businessStatus) === 3 && Array.isArray(raw.data.detail)) { cached.raw = raw; cached.at = now().getTime(); return raw; }
      gate(false, 'INITIALIZATION_PENDING', '服务商正在获取本月应申报清册，请稍后再次准备或查询。该步骤没有提交申报。');
    });
  }
  function findVatItem(raw, context) {
    const matches = raw.data.detail.filter(item => /小规模/.test(item.taxProjectName || '') && /增值税/.test(item.taxProjectName || '')
      && item.fromDate === context.calculation.startDate && item.toDate === context.calculation.endDate);
    gate(matches.length === 1 && matches[0].yzpzzlDm, 'VAT_OBLIGATION_MISSING', '当前申报月清册中没有与该所属期唯一匹配的小规模增值税事项。逾期或未认定事项请在官方系统办理。');
    return matches[0];
  }
  async function liveVat(context) {
    const identity = await enterpriseIdentity();
    const version = await vatVersion();
    gate(version.status !== 'upgraded', 'VAT_NEW_FORM_UNSUPPORTED', `本主体已于 ${version.upgradeMonth} 升级增值税新表，不能继续使用旧 xgmData 自动申报。历史期间请按税局实际表版核实办理。`);
    const obligations = await obligationData(), item = findVatItem(obligations, context), month = filingMonth();
    const key = `${connectionBinding(config, 'vat_small')}:${context.filing.period}:${item.yzpzzlDm}`;
    return single(`init:${key}`, async () => {
      let cached = initializations.get(key);
      if (!cached || now().getTime() - cached.at > 10 * 60000) {
        const started = await provider.request('vatInitStart', { aggOrgId: config.tenantId, ...month,
          zsxmList: [{ yzpzzlDm: item.yzpzzlDm, ssqQ: item.fromDate, ssqZ: item.toDate }] });
        cached = { taskId: taskIdFromAcceptance(started), at: now().getTime() }; initializations.set(key, cached);
      }
      const raw = await provider.request('vatInitGet', { aggOrgId: config.tenantId, ...month, yzpzzlDm: item.yzpzzlDm });
      const data = parseDocument(raw.data?.initData);
      gate(data, 'INITIALIZATION_PENDING', '完整税局初始化表尚未返回，请稍后再次准备。不会自动用零补齐缺失表单。');
      return { data, raw, item, month, obligations, identity };
    });
  }
  async function diagnose(input = {}) {
    gate(object(input), 'INVALID_DIAGNOSTIC_INPUT', '诊断参数必须是对象。');
    gate(Object.keys(input).every(key => ['mode', 'taxKind', 'book', 'filingId'].includes(key)), 'INVALID_DIAGNOSTIC_INPUT', '诊断不接收自定义接口、凭据或申报报文。');
    gate(input.taxKind === undefined || ['pit_business_a', 'vat_small'].includes(input.taxKind), 'UNSUPPORTED_TAX_KIND', '诊断只支持已实现的经营所得 A 表或小规模增值税。');
    const mode = input.mode || 'configuration';
    gate(['configuration', 'connection', 'subject'].includes(mode), 'INVALID_DIAGNOSTIC_MODE', '请选择配置检查、应用连接或主体检查。');
    return single(`diagnostics:${hashJson(input)}`, async () => {
      const all = configurationChecks(config, now());
      const ids = mode === 'connection' ? ['environment', 'credentials'] : mode === 'subject'
        ? ['environment', 'credentials', 'taxpayer', 'authorization', 'products', `account_${input.taxKind}`] : all.map(check => check.id);
      const checks = all.filter(check => ids.includes(check.id));
      const report = { checkedAt: now().toISOString(), mode, environment: config.environment, readOnly: true, ready: false,
        ...(input.taxKind ? { taxKind: input.taxKind } : {}), checks, limitations: [...DIAGNOSTIC_LIMITATIONS] };
      const finish = () => {
        report.ready = checks.length > 0 && checks.every(check => check.status === 'passed');
        lastDiagnostics = report;
        lastDiagnosticsBinding = diagnosticBinding();
        return structuredClone(report);
      };
      if (mode === 'configuration') return finish();
      if (mode === 'subject') {
        try {
          gate(['pit_business_a', 'vat_small'].includes(input.taxKind), 'UNSUPPORTED_TAX_KIND', '主体检查只支持已实现的经营所得 A 表或小规模增值税。');
          assertConfigured(config, input.taxKind, { authorization: true, now: now() });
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
        gate(typeof provider.authenticate === 'function', 'AUTH_DIAGNOSTIC_UNAVAILABLE', '当前适配器没有独立认证诊断能力。');
        const result = await provider.authenticate();
        gate(result?.authenticated === true, 'AUTH_DIAGNOSTIC_UNVERIFIED', '未取得明确的应用认证结果。');
        checks.push({ id: 'oauth', status: 'passed', message: '应用令牌已取得或仍在有效缓存期内；这不替代企业办税授权。', requestId: failure({ requestId: result.requestId }, 'diagnose').requestId });
      } catch (error) { checks.push({ id: 'oauth', status: 'failed', ...failure(error, 'diagnose') }); return finish(); }
      if (mode === 'connection') return finish();
      try {
        if (input.taxKind === 'pit_business_a') {
          const live = await livePit(context);
          checks.push({ id: 'investor', status: 'passed', message: '当前所属期的唯一经营者、完整身份、征收方式及开业日期与账套相符。', requestId: failure({ requestId: live.identityRaw.reqId }, 'diagnose').requestId });
          checks.push({ id: 'prepayment', status: 'passed', message: '同一经营者的累计预缴与费用扣除可用性已按当前底稿核对。', requestId: failure({ requestId: live.prepaymentRaw.reqId }, 'diagnose').requestId });
          checks.push({ id: 'taxpayer_remote', status: 'not_checked', message: '个税身份接口没有返回企业税号与名称。投资者税号不能代替企业税号，仍须在服务商核对本应用的企业绑定。', action: '核对服务商中的 aggOrgId、accountId、企业主体及授权；本项不能靠 OAuth 通过来代替。' });
        } else {
          const raw = await enterpriseIdentity();
          checks.push({ id: 'taxpayer_remote', status: 'passed', message: '服务商最近已采集的普通本主体资料中，企业税号和名称与本机绑定匹配；不是实时税局登录或跨区域授权证明。', requestId: failure({ requestId: raw.reqId }, 'diagnose').requestId });
          report.limitations.push('queryOrgInfo 未提供 orgId 回显；orgId、产品订购和人员权限仍需按服务商实际开通信息核对。');
          try {
            const version = await vatVersion();
            checks.push({ id: 'vat_form_version', status: 'blocked', code: 'VAT_NEW_FORM_UNSUPPORTED', message: `本主体已于 ${version.upgradeMonth} 升级新版增值税，当前旧表自动提交已阻断。`, action: '按本主体及所属期的实际税局表版办理；历史期间不能仅根据年份或升级月份猜测表版。', requestId: failure({ requestId: version.raw.reqId }, 'diagnose').requestId });
          } catch (error) { checks.push({ id: 'vat_form_version', status: 'blocked', ...failure(error, 'diagnose') }); }
        }
      } catch (error) { checks.push({ id: 'subject_query', status: 'failed', ...failure(error, 'diagnose') }); }
      return finish();
    });
  }
  async function listJobs(bookId) { return (await store.read()).jobs.filter(j => !bookId || j.sourceBookId === bookId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  async function discover(input) {
    assertConfigured(config, undefined, { authorization: true, now: now() }); const context = bookContext(input, config, now());
    const raw = {}, warnings = ['清册没有“已申报”状态。零收入仍需核实申报义务；未在列表中不等于免申报。'];
    let enterpriseItems = [];
    if (config.environment === 'production' && config.enabledTaxKinds.includes('vat_small')) {
      try { assertConfigured(config, 'vat_small', { authorization: true, now: now() }); raw.enterpriseIdentity = await enterpriseIdentity(); raw.enterprise = await obligationData(); enterpriseItems = raw.enterprise.data.detail; }
      catch (error) { warnings.push(error.message); }
    }
    if (config.enabledTaxKinds.includes('pit_business_a') && context.filing.kind === 'periodic') {
      try { assertConfigured(config, 'pit_business_a', { authorization: true, now: now() }); raw.pit = await livePit(context); } catch (error) { warnings.push(error.message); }
    }
    const items = TAX_KINDS.map(taxKind => {
      const relevant = enterpriseItems.filter(item => taxKind === 'vat_small' ? /增值税.*小规模|小规模.*增值税/.test(item.taxProjectName || '') : taxKind === 'stamp' ? /印花/.test(item.taxProjectName || '') : taxKind === 'financial_statements' ? /财务报表/.test(item.taxProjectName || '') : false);
      return { taxKind, label: LABELS[taxKind], period: context.filing.period, required: relevant.length ? true : null,
        dueDate: context.calculation.dueDate, status: relevant.length ? '税局清册有此事项' : taxKind === 'pit_business_a' && raw.pit ? '身份与累计预缴已核实' : '需核实认定与实际义务',
        supported: config.enabledTaxKinds.includes(taxKind), note: publicStatus(config, now()).capabilities.find(c => c.taxKind === taxKind).note };
    });
    return { checkedAt: now().toISOString(), period: context.filing.period, taxpayerId: config.taxpayerId, tenantId: config.tenantId, items, warnings, raw };
  }
  async function prepare(input) {
    assertConfigured(config, input.taxKind, { authorization: true, now: now() });
    const context = bookContext(input, config, now()); await assertKnownPrepayments(context);
    return single(`prepare:${context.book.id}:${context.filing.id}:${input.taxKind}`, async () => {
      let payload, evidence;
      if (input.taxKind === 'pit_business_a') {
        const live = await livePit(context); let candidate = input.providerPayload;
        if (!candidate) {
          gate(config.pitTemplateFile, 'PIT_TEMPLATE_MISSING', '请先配置本机服务商审核模板 QXY_PIT_TEMPLATE_FILE，或导入完整申报包。');
          gate((await stat(config.pitTemplateFile)).size <= 2_000_000, 'TEMPLATE_TOO_LARGE', '本机申报模板超过 2 MB。');
          candidate = fillPitTemplate(context, JSON.parse(await readFile(config.pitTemplateFile, 'utf8')), live.identity, config);
        }
        payload = validatePitPayload(candidate, context, live.identity, config); evidence = live;
      } else {
        const live = await liveVat(context), candidate = input.providerPayload || { orgId: config.orgId, ...live.month, isDirectDeclare: true, xgmData: live.data.xgmData || live.data };
        payload = validateVatPayload(candidate, context, config, live.data, live.month); evidence = { initialization: live.data, initializationResponse: live.raw, obligation: live.item, filingMonth: live.month, enterpriseIdentity: live.identity };
      }
      const job = createJob({ environment: config.environment, tenantId: config.tenantId, taxpayerId: config.taxpayerId, taxpayerName: config.taxpayerName,
        taxKind: input.taxKind, period: context.filing.period, sourceBookId: context.book.id, sourceFilingId: context.filing.id, financialRevision: context.book.financialRevision,
        payload, expectedTaxMinor: context.expectedTaxMinor,
        snapshot: { financialHash: context.financialHash, connectionBinding: connectionBinding(config, input.taxKind), calculation: context.calculation, preparedAt: now().toISOString(), evidence, policyCheckedAt: DOCS_DATE } }, { now: now().toISOString() });
      let selected = job;
      await store.transact(state => {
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
    const job = await getJob(id); assertConfigured(config, job.taxKind, { authorization: true, now: now() }); assertConnection(job);
    const context = assertCurrentBook(job, input.book, config, now()); await assertKnownPrepayments(context);
    return change(id, { type: 'review', financialRevision: input.book.financialRevision, formHash: input.formHash, acknowledged: input.acknowledged });
  }
  async function refresh(id) {
    return single(`refresh:${id}`, async () => {
      let job = await getJob(id); assertConfigured(config, job.taxKind);
      if (['draft', 'reviewed', 'cancelled', 'archived', 'paid'].includes(job.status)) return job;
      assertConfigured(config, job.taxKind, { authorization: true, now: now() }); assertConnection(job);
      if (!job.providerTaskId) return change(id, { type: 'query_error', message: '未取得可核验的服务商任务号，请凭审计请求信息联系服务商核实；结果未明时不能重报。' });
      try {
        if (job.taxKind === 'pit_business_a') {
          const raw = await provider.request('pitFeedback', { aggOrgId: config.tenantId, accountId: config.accountId, taskId: job.providerTaskId });
          job = await change(id, { type: 'feedback', feedback: parsePitFeedback(raw, job, now()) });
          if (finished.has(job.status) && job.payment.status !== 'not_required' && job.payment.status !== 'paid') {
            const paymentRaw = await provider.request('pitPaymentStatus', { aggOrgId: config.tenantId, accountId: config.accountId, skssqq: job.payload.skssqq, skssqz: job.payload.skssqz, bbmc: '1' });
            const payment = parsePitPayment(paymentRaw, job, now());
            if (payment.outcome === 'paid') job = await change(id, { type: 'feedback', feedback: payment });
            else job = await change(id, { type: 'query_error', message: payment.message }, next => { next.snapshot.lastPaymentQuery = paymentRaw; });
          }
          return job;
        }
        const raw = await provider.request('declarationTaskQuery', { aggOrgId: config.tenantId, taskId: job.providerTaskId });
        return await change(id, { type: 'feedback', feedback: parseVatFeedback(raw, job, now()) });
      } catch (error) {
        const detail = failure(error);
        return change(id, { type: 'query_error', message: detail.message, requestId: detail.requestId, providerError: detail }, next => { next.snapshot.lastProviderError = detail; });
      }
    });
  }
  async function submit(id, input) {
    return single(`submit:${id}`, async () => {
      let job = await getJob(id); assertConfigured(config, job.taxKind, { submission: true, now: now() });
      gate(input.confirmation === config.taxpayerId, 'CONFIRMATION_REQUIRED', '请确认当前环境和申报内容，输入本次纳税人识别号。');
      if (['submitting', 'processing', 'unknown', 'succeeded', 'payment_due', 'paid', 'archived'].includes(job.status)) return job;
      assertConnection(job);
      const context = assertCurrentBook(job, input.book, config, now()); await assertKnownPrepayments(context);
      gate(now().getTime() - Date.parse(job.snapshot.preparedAt) <= 30 * 60000, 'INITIALIZATION_EXPIRED', '初始化信息超过 30 分钟，请关闭未提交任务并重新准备、复核。');
      // Fresh read-only checks occur BEFORE persisting the one-time submission intent.
      if (job.taxKind === 'pit_business_a') {
        const live = await livePit(context); validatePitPayload(job.payload, context, live.identity, config);
        await assertPitNotAlreadyFiled(context, live.identity);
      } else {
        const live = await liveVat(context); validateVatPayload(job.payload, context, config, live.data, live.month);
      }
      const committed = await store.transact(state => {
        const index = state.jobs.findIndex(j => j.id === id); gate(index >= 0, 'JOB_NOT_FOUND', '任务不存在。');
        assertNoDuplicateSubmission(state.jobs, state.jobs[index]);
        state.jobs[index] = transitionJob(state.jobs[index], { type: 'begin_submit', financialRevision: input.book.financialRevision, formHash: input.formHash, confirmation: input.confirmation }, { now: now().toISOString() });
      });
      job = committed.jobs.find(j => j.id === id);
      let response;
      try {
        response = await provider.request(job.taxKind === 'pit_business_a' ? 'pitSubmit' : 'vatSubmit', job.payload);
        const taskId = taskIdFromAcceptance(response);
        job = await change(id, { type: 'accepted', taskId, requestId: String(response.reqId || ''), message: '服务商已受理请求，等待税局最终反馈。' }, next => { next.snapshot.submissionResponse = response; });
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
      assertConfigured(config, job.taxKind, { authorization: true, now: now() }); assertConnection(job);
      taxCertificateContext(job);
      // This retrieves an already-paid PIT certificate. It is not the separate
      // bank withholding-voucher operation and never requests a payment.
      const raw = await provider.request('pitTaxCertificate', { aggOrgId: config.tenantId, accountId: config.accountId,
        skssqq: job.payload.skssqq, skssqz: job.payload.skssqz });
      return change(id, { type: 'tax_certificate', raw, requestId: failure({ requestId: raw.reqId }, 'certificate').requestId });
    });
  }
  async function taxCertificateFile(id, receiptId) {
    const job = await getJob(id, false), receipt = job.receipts.find(item => item.id === receiptId && item.kind === 'tax_certificate' && item.source === 'provider');
    gate(receipt, 'CERTIFICATE_NOT_FOUND', '该任务没有对应的完税证明原件。');
    return structuredClone(receipt.data);
  }
  async function cancelDraft(id, reason) { await getJob(id, false); return change(id, { type: 'cancel_draft', reason }); }
  async function recordManualResolution(id, resolution) { await getJob(id); return change(id, { type: 'manual_resolution', resolution }); }
  async function recordFollowUp(id, input) { await getJob(id, false); return change(id, { type: 'follow_up', kind: input.kind, note: input.note,
    externalReference: input.externalReference, evidence: input.evidence, followUpId: input.followUpId }); }
  async function evidence(id) {
    return { format: 'opsdeck-tax-evidence-v1', exportedAt: now().toISOString(), note: '原始服务商反馈与本机审计，不是伪造的税局 PDF。银行流水须单独保存。', job: await getJob(id, false) };
  }

  const status = () => {
    const recent = lastDiagnostics && lastDiagnosticsBinding === diagnosticBinding() && now().getTime() - Date.parse(lastDiagnostics.checkedAt) <= 5 * 60000 ? lastDiagnostics : null;
    const oauth = recent?.checks.find(check => check.id === 'oauth');
    const subject = recent?.checks.find(check => check.id === 'taxpayer_remote');
    return { ...publicStatus(config, now()), configurationChecks: configurationChecks(config, now()),
      connectionStatus: oauth?.status === 'passed' ? 'verified' : oauth?.status === 'failed' ? 'failed' : 'not_checked',
      subjectStatus: subject?.status === 'passed' ? 'verified' : subject?.status === 'not_checked' ? 'partial' : recent?.checks.some(check => check.id === 'subject_query' && check.status === 'failed') ? 'failed' : 'not_checked',
      diagnosticsCurrent: Boolean(recent),
      lastDiagnostics: lastDiagnostics ? structuredClone(lastDiagnostics) : null };
  };
  const service = { status, diagnose, listJobs, discover, prepare, review, submit, refresh, archive, fetchTaxCertificates, taxCertificateFile, cancelDraft, recordFollowUp, recordManualResolution, evidence, getJob };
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
          const match = /^jobs\/([a-zA-Z0-9-]+)\/(review|submit|refresh|archive|cancel|follow-up|resolve|tax-certificates)$/.exec(route);
          if (!match) respond(404, { error: { code: 'NOT_FOUND', message: '接口不存在。' } });
          else {
            const [ , id, action ] = match;
            const result = action === 'review' ? await review(id, input) : action === 'submit' ? await submit(id, input) : action === 'refresh' ? await refresh(id)
              : action === 'archive' ? await archive(id) : action === 'tax-certificates' ? await fetchTaxCertificates(id) : action === 'cancel' ? await cancelDraft(id, input.reason) : action === 'resolve' ? await recordManualResolution(id, input) : await recordFollowUp(id, input);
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
