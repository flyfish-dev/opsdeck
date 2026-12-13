import { readFile, stat } from 'node:fs/promises';
import { createQixiangyunClient } from '../qixiangyun.mjs';
import { publicStatus, configurationChecks, assertConfigured, TAX_KINDS } from '../config.mjs';
import { hashJson, taxCertificateContext } from '../workflow.mjs';
import { gate, validatePitIdentity, validatePitPayload, fillPitTemplate, validateVatPayload, pitRange, amount, chinaDate } from '../forms.mjs';
import { parsePitFeedback, parsePitPayment, parseVatFeedback, taskIdFromAcceptance } from '../feedback.mjs';
import { connectionBinding, safeGatewayError, DIAGNOSTIC_LIMITATIONS } from '../diagnostics.mjs';
import { parseVatVersion } from '../vat-version.mjs';

const LABELS = { vat_small: '增值税及附加（小规模）', pit_business_a: '经营所得 A 表预缴', pit_business_b: '经营所得 B 表年度汇算', pit_business_c: '经营所得 C 表多处经营汇总', stamp: '印花税', financial_statements: '财务报表报送' };
const object = x => x && typeof x === 'object' && !Array.isArray(x);
function parseDocument(value) {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return null; } }
  return object(value) ? value : null;
}

/**
 * The existing QXY business protocol, including its exact wire payloads,
 * version gates and result interpretation. Transport injection is for contract
 * tests; the running gateway does not accept URLs or operations from a browser.
 */
export function createQixiangyunProvider(config, { transport = createQixiangyunClient(config), now = () => new Date() } = {}) {
  const provider = transport;
  const flights = new Map(), initializations = new Map(), taxLists = new Map(), vatVersions = new Map();
  async function single(key, fn) {
    if (flights.has(key)) return flights.get(key);
    const task = Promise.resolve().then(fn); flights.set(key, task);
    try { return await task; } finally { flights.delete(key); }
  }
  const diagnosticBinding = () => hashJson({ environment: config.environment, baseUrl: config.baseUrl, appKey: config.appKey, appSecret: config.appSecret,
    tenantId: config.tenantId, accountId: config.accountId, orgId: config.orgId, taxpayerId: config.taxpayerId, taxpayerName: config.taxpayerName,
    authorizationReference: config.authorizationReference, authorizationExpiresAt: config.authorizationExpiresAt, enabledTaxKinds: config.enabledTaxKinds });
  const failure = (error, operation = 'query') => safeGatewayError(error, config, { operation, at: now().toISOString() });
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
  async function diagnoseSubject(context, taxKind) {
    const checks = [], limitations = [];
    if (taxKind === 'pit_business_a') {
      const live = await livePit(context);
      checks.push({ id: 'investor', status: 'passed', message: '当前所属期的唯一经营者、完整身份、征收方式及开业日期与账套相符。', requestId: failure({ requestId: live.identityRaw.reqId }, 'diagnose').requestId });
      checks.push({ id: 'prepayment', status: 'passed', message: '同一经营者的累计预缴与费用扣除可用性已按当前底稿核对。', requestId: failure({ requestId: live.prepaymentRaw.reqId }, 'diagnose').requestId });
      checks.push({ id: 'taxpayer_remote', status: 'not_checked', message: '个税身份接口没有返回企业税号与名称。投资者税号不能代替企业税号，仍须在服务商核对本应用的企业绑定。', action: '核对服务商中的 aggOrgId、accountId、企业主体及授权；本项不能靠 OAuth 通过来代替。' });
    } else {
      const raw = await enterpriseIdentity();
      checks.push({ id: 'taxpayer_remote', status: 'passed', message: '服务商最近已采集的普通本主体资料中，企业税号和名称与本机绑定匹配；不是实时税局登录或跨区域授权证明。', requestId: failure({ requestId: raw.reqId }, 'diagnose').requestId });
      limitations.push('queryOrgInfo 未提供 orgId 回显；orgId、产品订购和人员权限仍需按服务商实际开通信息核对。');
      try {
        const version = await vatVersion();
        checks.push({ id: 'vat_form_version', status: 'blocked', code: 'VAT_NEW_FORM_UNSUPPORTED', message: `本主体已于 ${version.upgradeMonth} 升级新版增值税，当前旧表自动提交已阻断。`, action: '按本主体及所属期的实际税局表版办理；历史期间不能仅根据年份或升级月份猜测表版。', requestId: failure({ requestId: version.raw.reqId }, 'diagnose').requestId });
      } catch (error) { checks.push({ id: 'vat_form_version', status: 'blocked', ...failure(error, 'diagnose') }); }
    }
    return { checks, limitations };
  }
  async function discover(context) {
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
  async function prepare(context, providerPayload) {
    let payload, evidence;
    if (context.taxKind === 'pit_business_a') {
      const live = await livePit(context); let candidate = providerPayload;
      if (!candidate) {
        gate(config.pitTemplateFile, 'PIT_TEMPLATE_MISSING', '请先配置本机服务商审核模板 QXY_PIT_TEMPLATE_FILE，或导入完整申报包。');
        gate((await stat(config.pitTemplateFile)).size <= 2_000_000, 'TEMPLATE_TOO_LARGE', '本机申报模板超过 2 MB。');
        candidate = fillPitTemplate(context, JSON.parse(await readFile(config.pitTemplateFile, 'utf8')), live.identity, config);
      }
      payload = validatePitPayload(candidate, context, live.identity, config); evidence = live;
    } else {
      const live = await liveVat(context), candidate = providerPayload || { orgId: config.orgId, ...live.month, isDirectDeclare: true, xgmData: live.data.xgmData || live.data };
      payload = validateVatPayload(candidate, context, config, live.data, live.month); evidence = { initialization: live.data, initializationResponse: live.raw, obligation: live.item, filingMonth: live.month, enterpriseIdentity: live.identity };
    }
    return { payload, evidence };
  }
  async function validateSubmission(job, context) {
    if (job.taxKind === 'pit_business_a') {
      const live = await livePit(context); validatePitPayload(job.payload, context, live.identity, config);
      await assertPitNotAlreadyFiled(context, live.identity);
    } else {
      const live = await liveVat(context); validateVatPayload(job.payload, context, config, live.data, live.month);
    }
  }

  async function authenticate() {
    gate(typeof provider.authenticate === 'function', 'AUTH_DIAGNOSTIC_UNAVAILABLE', '当前适配器没有独立认证诊断能力。');
    return provider.authenticate();
  }
  async function submitDeclaration(job) {
    return provider.request(job.taxKind === 'pit_business_a' ? 'pitSubmit' : 'vatSubmit', job.payload);
  }
  function parseAcceptance(raw) {
    return { taskId: taskIdFromAcceptance(raw), requestId: String(raw.reqId || '') };
  }
  async function declarationFeedback(job) {
    if (job.taxKind === 'pit_business_a') {
      const raw = await provider.request('pitFeedback', { aggOrgId: config.tenantId, accountId: config.accountId, taskId: job.providerTaskId });
      return parsePitFeedback(raw, job, now());
    }
    const raw = await provider.request('declarationTaskQuery', { aggOrgId: config.tenantId, taskId: job.providerTaskId });
    return parseVatFeedback(raw, job, now());
  }
  async function paymentFeedback(job) {
    const raw = await provider.request('pitPaymentStatus', { aggOrgId: config.tenantId, accountId: config.accountId, skssqq: job.payload.skssqq, skssqz: job.payload.skssqz, bbmc: '1' });
    return { raw, feedback: parsePitPayment(raw, job, now()) };
  }
  async function fetchTaxCertificates(job) {
    taxCertificateContext(job);
    // Retrieves an already-paid PIT certificate; never requests a payment.
    const raw = await provider.request('pitTaxCertificate', { aggOrgId: config.tenantId, accountId: config.accountId,
      skssqq: job.payload.skssqq, skssqz: job.payload.skssqz });
    return { raw, requestId: raw.reqId };
  }

  return Object.freeze({
    id: 'qixiangyun',
    status: at => publicStatus(config, at),
    configurationChecks: at => configurationChecks(config, at),
    assertConfigured: (taxKind, options) => assertConfigured(config, taxKind, options),
    connectionBinding: taxKind => connectionBinding(config, taxKind),
    diagnosticBinding, failure, diagnosticLimitations: DIAGNOSTIC_LIMITATIONS,
    authenticate, diagnoseSubject, discover, prepare, validateSubmission,
    // Keep the raw response before parsing so an unrecognized acceptance still
    // leaves the original evidence attached to the durable one-time send intent.
    submitDeclaration, parseAcceptance, declarationFeedback,
    canQueryPayment: job => job.taxKind === 'pit_business_a',
    paymentFeedback, fetchTaxCertificates,
  });
}
