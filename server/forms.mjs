import { validateState, calculateTax, calculateAnnualPit, parseMoney, rateMinor, validDate } from '../src/core/index.ts';
import { hashJson } from './workflow.mjs';
import { activeFilingEvidence, filingEvidenceScope } from '../src/core/filing-evidence.ts';

export function gate(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code, statusCode: 409 });
}
export const yuan = minor => (minor / 100).toFixed(2);
export function amount(value, label) {
  gate(typeof value === 'number' || typeof value === 'string', 'FORM_AMOUNT_MISSING', `申报表缺少「${label}」金额。`);
  try { return parseMoney(value); } catch { gate(false, 'FORM_AMOUNT_INVALID', `申报表「${label}」必须是最多两位小数的金额。`); }
}
export const compactDate = date => date.replaceAll('-', '');
export function pitRange(context) {
  const registered = context.book.profile.registrationDate;
  gate(validDate(registered), 'REGISTRATION_DATE_REQUIRED', '经营所得累计申报需要核实实际开业日期。');
  gate(registered.slice(0, 4) !== context.calculation.endDate.slice(0, 4) || registered.endsWith('-01'), 'FIRST_YEAR_PERIOD_REVIEW', '首年非月初开业的累计申报起期需服务商确认，本版不自动猜测具体注册日或月初，请使用官方办理流程。');
  const startDate = registered > `${context.calculation.endDate.slice(0, 4)}-01-01` ? registered : `${context.calculation.endDate.slice(0, 4)}-01-01`;
  gate(startDate <= context.calculation.endDate, 'REGISTRATION_AFTER_PERIOD', '开业日期晚于所选所属期。');
  return { skssqq: compactDate(startDate), skssqz: compactDate(context.calculation.endDate) };
}
export const chinaDate = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (actual, expected, label) => gate(String(actual ?? '') === String(expected), 'FORM_MISMATCH', `申报表「${label}」与当前主体、账本或税局初始化不一致。`);

export function financialHash(book) {
  return hashJson({ id: book.id, profile: book.profile, invoices: book.invoices, contracts: book.contracts, transactions: book.transactions, vouchers: book.vouchers });
}

export function bookContext({ book, filingId, taxKind }, config, now = new Date()) {
  validateState(book);
  gate(!book.demo, 'DEMO_FORBIDDEN', '演示账套不能调用报税 API。请返回真实账套；沙箱测试也需单独绑定服务商测试主体。');
  exact(book.profile.creditCode.toUpperCase(), config.taxpayerId, '纳税人识别号');
  exact(book.profile.name.trim(), config.taxpayerName, '纳税人名称');
  const filing = book.filings.find(x => x.id === filingId);
  gate(filing, 'FILING_MISSING', '所选底稿不存在。');
  gate(['reviewed', 'exported'].includes(filing.status), 'FILING_NOT_REVIEWED', '请先复核底稿；已在官方系统登记完成的底稿不能再次自动申报。');
  gate(filing.sourceRevision === book.financialRevision, 'STALE_FINANCIALS', '账务已改变，请重新生成并复核底稿。');
  const calculation = filing.kind === 'annual_pit' ? calculateAnnualPit(book, filing.period) : calculateTax(book, filing.period);
  gate(calculation.eligible && !calculation.adjustmentRequired, 'ACCOUNTING_BLOCKED', `账本校验尚未通过。${calculation.blockers.map(x => x.title).join('；')}${calculation.adjustmentRequired ? '请先过账税费调整凭证。' : ''}`);
  gate(calculation.endDate < chinaDate(now), 'PERIOD_NOT_ENDED', '所属期尚未结束，不能发起正式申报。');
  gate(hashJson(calculation.lines) === hashJson(filing.calculation.lines), 'STALE_CALCULATION', '底稿金额与重新计算的账本不一致，请重新生成底稿。');
  if (taxKind) {
    const scope = filingEvidenceScope({ taxpayerId: book.profile.creditCode, taxKind, period: filing.period });
    const existingProof = book.filings.flatMap(item => activeFilingEvidence(item)).find(item => filingEvidenceScope(item) === scope);
    gate(!existingProof, 'OFFICIAL_EVIDENCE_REQUIRES_REVIEW', '此纳税主体、税种及所属期已有官方证明。请在税务底稿中核对原申报和缴款记录，不能因本地状态尚未更新而重复自动申报。');
    gate(['vat_small', 'pit_business_a'].includes(taxKind), 'UNSUPPORTED_TAX_KIND', '此事项需要在官方系统办理并登记凭证。');
    gate(filing.kind === 'periodic', 'WRONG_RETURN_TYPE', '年度 B 表不能通过预缴 A 表接口提交。');
    if (taxKind === 'vat_small') gate(calculation.startDate >= '2026-01-01' && calculation.endDate < '2027-01-01', 'VAT_FORM_VERSION', '本版 API 映射覆盖 2026 所属期。2027 所属期适用新申报表，须更新映射和服务商联调后才能提交。');
  }
  return { book, filing, calculation, taxKind, financialHash: financialHash(book), today: chinaDate(now),
    expectedTaxMinor: taxKind === 'vat_small' ? calculation.vatMinor + calculation.surchargeMinor : calculation.pitDueMinor };
}

export function assertCurrentBook(job, book, config, now) {
  const context = bookContext({ book, filingId: job.sourceFilingId, taxKind: job.taxKind }, config, now);
  gate(book.id === job.sourceBookId && book.financialRevision === job.financialRevision && context.financialHash === job.snapshot.financialHash,
    'STALE_FINANCIALS', '此申报任务对应的账本已变更。关闭未提交任务并重新准备，不能沿用旧表。');
  return context;
}

function envelopeKeys(payload, allowed) {
  gate(object(payload), 'INVALID_FORM', '需要完整的 JSON 申报对象。');
  const unknown = Object.keys(payload).filter(k => !allowed.includes(k));
  gate(!unknown.length, 'EXTRA_OPERATION', `申报包包含未支持的顶层字段：${unknown.join('、')}。申报不能夹带缴款、人员报送或其他税种操作。`);
}

export function validatePitIdentity(identity, context) {
  gate(identity?.zsfs === '查账征收', 'COLLECTION_MISMATCH', '服务商返回的征收方式不是查账征收，本版不自动套用经营所得据实预缴。');
  const investors = identity.tzzxxlb;
  gate(Array.isArray(investors) && investors.length === 1, 'INVESTOR_SCOPE', '本版自动经营所得支持单一经营者。多投资者、合伙或多处经营请使用相应官方流程。');
  const person = investors[0];
  gate(person?.xm && person.zzlx && person.zzhm && !String(person.zzhm).includes('*'), 'INVESTOR_INCOMPLETE', '服务商没有返回完整、已登记的经营者身份。');
  exact(person.xm, context.book.profile.operatorName, '经营者姓名');
  const opened = String(identity.kyrq || '').replaceAll('-', '');
  gate(/^\d{8}$/.test(opened), 'OPENING_DATE_UNKNOWN', '税局开业日期尚未取得，不能猜测首次经营所得累计申报起期。');
  exact(opened, compactDate(context.book.profile.registrationDate), '税局开业日期');
  return person;
}

/** A provider-approved template is a one-time integration input, never shipped with personal data. */
export function fillPitTemplate(context, template, identity, config) {
  const person = validatePitIdentity(identity, context), c = context.calculation, p = context.book.profile;
  gate(p.pitAdjustmentMinor === 0 && p.pitOtherDeductionMinor === 0 && p.pitOtherReliefMinor === 0,
    'PIT_COMPLEX_ADJUSTMENTS', '存在纳税调整、其他扣除或其他减免，不能使用简化自动模板，请提供逐项核对的完整申报包。');
  gate(object(template?.yjns?.yjnssb), 'PIT_TEMPLATE_MISSING', '经营所得自动填报需先配置服务商审核过的 QXY_PIT_TEMPLATE_FILE，或导入完整申报包。');
  const payload = structuredClone(template), table = payload.yjns.yjnssb;
  exact(table.zsfs, '1', '审核模板的查账据实预缴方式');
  gate(Array.isArray(table.tzzxxlb) && table.tzzxxlb.length === 1, 'PIT_TEMPLATE_INVESTOR', '模板必须只包含一个已登记经营者。');
  const row = table.tzzxxlb[0];
  exact(row.zzhm, person.zzhm, '模板经营者证件号'); exact(row.xm, person.xm, '模板经营者姓名'); exact(row.zzlx, person.zzlx, '模板证件类型');
  gate(['1', '2'].includes(String(row.sfjcfy)), 'DEDUCTION_TEMPLATE', '模板未包含服务商审核的费用扣除选择，不猜测该字段默认值。');
  validateDeductionBinding(row, context, config);
  const optionalDeductionKeys = ['jbylaobx', 'jbylbx', 'sybx', 'zfgjj', 'syjkbx', 'syylbx', 'qtkc', 'zykcdjze'];
  gate(optionalDeductionKeys.every(k => row[k] == null || amount(row[k], k) === 0) && amount(table.mbyqndks ?? 0, '弥补以前年度亏损') === 0,
    'TEMPLATE_OTHER_DEDUCTIONS', '模板包含额外扣除或以前年度亏损，请提供本期逐项复核的完整申报包。');
  payload.aggOrgId = config.tenantId; payload.accountId = config.accountId;
  Object.assign(payload, pitRange(context));
  payload.yjns.rylb = []; payload.yjns.sfrysb = '0';
  table.zsfs = '1'; table.srze = Number(yuan(c.pitRevenueMinor ?? c.ytdRevenueMinor)); table.cbfy = Number(yuan(c.pitExpenseMinor ?? c.ytdExpenseMinor)); table.mbyqndks = 0;
  // Deduction choice is preserved from an approved template; exact deduction amount is separately reviewed.
  row.tzzjcfy = Number(yuan(c.ownerDeductionMinor)); row.ynssde = Number(yuan(c.taxableIncomeMinor)); row.ybtse = Number(yuan(c.pitDueMinor));
  // As of the provider's October 2026 change, omitting jmse lets it calculate the individual-business relief.
  // If this approved template supplies relief fields, they must be explicit and agree with this period.
  if ('jmse' in row || row.jmsxfb) {
    row.jmse = Number(yuan(c.pitReliefMinor));
    gate(Array.isArray(row.jmsxfb) && row.jmsxfb.length === 1 && /个体工商户.*减半/.test(row.jmsxfb[0].jmsx || ''), 'RELIEF_TEMPLATE', '减免附表模板不完整，需服务商核对现行减半优惠。');
    row.jmsxfb[0].sjkcje = yuan(c.pitReliefMinor);
  }
  return payload;
}

function validateDeductionBinding(row, context, config) {
  gate(['business', 'comprehensive'].includes(config.pitDeductionElection) && ['1', '2'].includes(config.pitDeductionCode), 'DEDUCTION_BINDING_REQUIRED',
    '请先配置服务商已核验的 QXY_PIT_DEDUCTION_ELECTION 和 QXY_PIT_DEDUCTION_CODE，明确扣除归属与接口代码的对应关系。');
  exact(context.book.profile.ownerDeductionElection, config.pitDeductionElection, '扣除归属与接口绑定');
  exact(String(row.sfjcfy), config.pitDeductionCode, '服务商核验的费用扣除选择');
}

export function validatePitPayload(payload, context, identity, config) {
  envelopeKeys(payload, ['aggOrgId', 'accountId', 'skssqq', 'skssqz', 'yjns']);
  const person = validatePitIdentity(identity, context), c = context.calculation;
  exact(payload.aggOrgId, config.tenantId, 'aggOrgId'); exact(payload.accountId, config.accountId, 'accountId');
  const range = pitRange(context);
  exact(payload.skssqq, range.skssqq, '累计税款所属期起'); exact(payload.skssqz, range.skssqz, '累计税款所属期止');
  gate(object(payload.yjns?.yjnssb), 'PIT_FORM_MISSING', '经营所得包缺少 yjns.yjnssb 完整表。');
  gate(payload.yjns.sfrysb == null || String(payload.yjns.sfrysb) === '0', 'PERSONNEL_REPORT_DISABLED', '本次操作只申报税款，不进行人员报送。请先在服务商完成实名登记。');
  gate(!payload.yjns.rylb?.length, 'PERSONNEL_REPORT_DISABLED', '不能在申报包中夹带未复核的人员报送。');
  const table = payload.yjns.yjnssb;
  exact(table.zsfs, '1', '查账据实预缴征收方式');
  exact(amount(table.srze, '累计收入总额'), c.pitRevenueMinor ?? c.ytdRevenueMinor, '累计收入总额');
  exact(amount(table.cbfy, '累计成本费用'), c.pitExpenseMinor ?? c.ytdExpenseMinor, '累计成本费用');
  gate(context.book.profile.pitAdjustmentMinor === 0, 'PIT_ADJUSTMENT_MAPPING', '本版未映射查账纳税调整各明细，不将调整额藏入成本费用。请使用官方申报流程。');
  gate(Array.isArray(table.tzzxxlb) && table.tzzxxlb.length === 1, 'INVESTOR_SCOPE', '经营所得必须包含且只包含该已登记投资者。');
  const row = table.tzzxxlb[0];
  exact(row.xm, person.xm, '经营者姓名'); exact(row.zzlx, person.zzlx, '证件类型'); exact(row.zzhm, person.zzhm, '经营者证件号');
  gate(!row.fpbl || Number(row.fpbl) === 1, 'INVESTOR_SHARE', '单一经营者分配比例应为 100%。');
  gate(['1', '2'].includes(String(row.sfjcfy)), 'DEDUCTION_TEMPLATE', '须保留经服务商核对的费用扣除选择。');
  validateDeductionBinding(row, context, config);
  exact(amount(row.tzzjcfy, '投资者减除费用'), c.ownerDeductionMinor, '投资者减除费用');
  const nonnegative = (value, label) => {
    const minor = amount(value, label);
    gate(minor >= 0, 'PIT_NEGATIVE_DEDUCTION', `申报表「${label}」不能为负数，不能与其他项目相抵后通过核对。`);
    return minor;
  };
  const deductions = ['jbylaobx', 'jbylbx', 'sybx', 'zfgjj', 'syjkbx', 'syylbx', 'qtkc', 'zykcdjze'].reduce((sum, k) => sum + nonnegative(row[k] ?? 0, k), 0)
    + nonnegative(table.mbyqndks, '弥补以前年度亏损');
  exact(deductions, context.book.profile.pitOtherDeductionMinor, '其他扣除及亏损总额');
  exact(amount(row.ynssde, '应纳税所得额'), c.taxableIncomeMinor, '应纳税所得额');
  exact(amount(row.ybtse, '应补退税额'), c.pitDueMinor - c.pitOverpaidMinor, '应补退税额');
  gate(c.pitOverpaidMinor === 0, 'REFUND_REQUIRES_REVIEW', '存在多预缴或退税，请走退税核实流程，不能把负数当作零缴款自动结案。');
  if (row.jmse != null) {
    exact(amount(row.jmse, '减免税额'), c.pitReliefMinor + context.book.profile.pitOtherReliefMinor, '减免税额');
    gate(Array.isArray(row.jmsxfb), 'RELIEF_DETAILS_REQUIRED', '传入减免税额时必须提供完整减免附表。');
    exact(row.jmsxfb.reduce((sum, line) => sum + nonnegative(line.sjkcje, '附表减免税额'), 0), amount(row.jmse, '减免税额'), '减免附表合计');
  } else gate(context.book.profile.pitOtherReliefMinor === 0, 'OTHER_RELIEF_REQUIRED', '存在其他减免，不能仅交由服务商默认计算个体户减半优惠。');
  return structuredClone(payload);
}

const VAT_KEYS = ['yzzzsbhsxse', 'swjgdkdzzszyfpbhsxse', 'skqjkjdptfpbhsxse', 'xsczbdcbhsxse', 'xssygdysgdzcbhsxse', 'msxse', 'xwqymsxse', 'wdqzdxse', 'qtmsxse', 'ckmsxse', 'hdxse', 'bqynse', 'hdynse', 'bqynsejze', 'bqmse', 'xwqymse', 'wdqzdmse', 'ynsehj', 'bqyjse1', 'bqybtse'];
const VAT_EXTRA_AMOUNTS = ['swjgdkdzzszyfpbhsxse1', 'skqjkjdptfpbhsxse2', 'skqjkjdptfpbhsxse1', 'skqjkjdptfpxse1', 'bqybtsecjs', 'bqybtsejyfj', 'bqybtsedfjyfj', 'bdcxse'];
function requireZeroFinancialFields(value, key = '') {
  if (Array.isArray(value)) { for (const item of value) requireZeroFinancialFields(item, key); return; }
  if (object(value)) { for (const [k, v] of Object.entries(value)) requireZeroFinancialFields(v, k); return; }
  if (value === '' || value == null) return;
  if (/^(sl\d*|phjzbl|xgmjzbl|ewblxh|ewbhxh|xh|qzd)$/.test(key) || /(?:Dm|dm|bh|rq|qq|qz|ssq|bs)$/.test(key)) return;
  // Amount suffixes may carry a rate-column number (qcye5) or a total suffix
  // (phjmsehj). Test the field name independently of its JSON representation.
  if (/(?:se|sfe|xse|je|ye|fse|kce|hssr|jme|jze|mse|bqys|jsyj)(?:hj)?\d*$/.test(key) || key === 'xgmzzs' || (typeof value === 'string' && /^-?\d+\.\d{1,2}$/.test(value))) {
    exact(amount(value, key), 0, `零申报 ${key}`);
  }
}
export function validateVatPayload(payload, context, config, initialization, filingMonth) {
  envelopeKeys(payload, ['orgId', 'year', 'period', 'isDirectDeclare', 'xgmData']);
  exact(payload.orgId, config.orgId, 'orgId'); exact(payload.year, filingMonth.year, '申报年份'); exact(payload.period, filingMonth.period, '申报月份');
  gate(payload.isDirectDeclare === true, 'DIRECT_DECLARE_REQUIRED', '该服务商接口只支持上传并直接申报。本系统复核不调用上传接口。');
  const c = context.calculation, data = payload.xgmData;
  gate(object(data?.zzssyyxgmnsr), 'VAT_FORM_MISSING', '增值税包缺少完整小规模主表。');
  const initial = initialization?.xgmData ?? initialization;
  gate(object(initial?.zzssyyxgmnsr), 'INIT_SCHEMA_UNKNOWN', '服务商初始化表结构尚未适配，不能猜测累计数。请在官方系统办理并保留回执。');
  const supported = ['zzssyyxgmnsr', 'zzsxgmflzl', 'fjssbb', 'zzsjmssbmxb'];
  gate([data, initial].every(form => Object.keys(form).every(k => supported.includes(k))), 'VAT_UNSUPPORTED_SUBFORM', '初始化或申报包带有未适配附表（例如定期定额个税），请使用官方办理流程。');
  gate(c.startDate < '2027-01-01', 'VAT_FORM_VERSION', '2027 所属期使用新申报表，本版旧表映射不可提交。');
  gate(c.salesMinor === 0 && c.ytdRevenueMinor === 0 && c.vatMinor === 0 && c.surchargeMinor === 0
    && !context.book.invoices.some(i => i.direction === 'sales' && i.status !== 'void' && i.date >= `${c.endDate.slice(0, 4)}-01-01` && i.date <= c.endDate)
    && !context.book.transactions.some(t => ['business_income', 'customer_refund'].includes(t.kind) && t.date >= `${c.endDate.slice(0, 4)}-01-01` && t.date <= c.endDate),
    'VAT_NONZERO_REQUIRES_INTEGRATION', '自动增值税当前只开放全年无销售、完整初始化为零的情形。非零申报须先完成累计栏和附表的服务商联调，请使用底稿导出及官方办理流程。');
  gate(c.exemptSalesMinor === 0 && !context.book.invoices.some(i => i.direction === 'sales' && i.redOf && i.date >= c.startDate && i.date <= c.endDate),
    'VAT_SPECIAL_CASE', '特定免税、红字跨期冲减需单独核对，本版自动接口暂不覆盖。');
  const main = data.zzssyyxgmnsr, head = main.sbbhead;
  const validateHeader = (header, label, primary = false) => {
    exact(header?.nsrsbh, config.taxpayerId, `${label}税号`); exact(header?.nsrmc, config.taxpayerName, `${label}名称`);
    exact(header?.skssqq, c.startDate, `${label}所属期起`); exact(header?.skssqz, c.endDate, `${label}所属期止`);
    gate(validDate(header?.sbrq1), 'VAT_FILING_DATE', `${label}必须提供有效的 YYYY-MM-DD 申报日期。`);
    gate(Number(header.sbrq1.slice(0, 4)) === Number(filingMonth.year) && Number(header.sbrq1.slice(5, 7)) === Number(filingMonth.period)
      && header.sbrq1 > c.endDate && header.sbrq1 <= context.today, 'VAT_FILING_DATE', `${label}申报日期必须属于当前申报月份、晚于所属期且不晚于今日。`);
    if (primary) exact(header?.sbsxDm1, '11', `${label}申报属性`);
  };
  validateHeader(head, '主表', true); validateHeader(initial.zzssyyxgmnsr.sbbhead, '初始化主表', true);
  gate(main.slxxForm?.jbrxm && main.slxxForm?.blrysfzjhm, 'VAT_HANDLER_MISSING', '增值税申报包缺少实际经办人信息。');
  const rows = main.zzsxgmGrid?.zzsxgmGridlb;
  gate(Array.isArray(rows) && rows.length === 4 && new Set(rows.map(x => String(x.ewblxh))).size === 4 && ['1','2','3','4'].every(k => rows.some(x => String(x.ewblxh) === k)),
    'VAT_COLUMNS', '主表必须包含货劳/服务本期及本年累计四列，不能以省略字段代替零。');
  for (const row of rows) for (const key of VAT_KEYS) gate(amount(row[key], `${row.ewblxh}.${key}`) >= 0, 'VAT_NEGATIVE', '当前自动申报不支持负数主表，需办理更正或退税。');
  for (const row of rows) for (const key of [...VAT_KEYS, ...VAT_EXTRA_AMOUNTS]) exact(amount(row[key] ?? (VAT_EXTRA_AMOUNTS.includes(key) ? 0 : undefined), key), 0, `零申报主表 ${key}`);
  const current = rows.filter(r => ['1','2'].includes(String(r.ewblxh)));
  const sum = key => current.reduce((total, row) => total + amount(row[key], key), 0);
  for (const key of ['xsczbdcbhsxse', 'xssygdysgdzcbhsxse', 'ckmsxse', 'hdxse', 'hdynse', 'qtmsxse', 'bqyjse1']) exact(sum(key), 0, '不动产/资产/出口/核定/特定免税/预缴暂不适用');
  exact(sum('yzzzsbhsxse') + sum('msxse'), c.salesMinor, '本期销售额合计');
  exact(sum('swjgdkdzzszyfpbhsxse'), c.specialSalesMinor, '专票销售额');
  exact(sum('msxse'), c.belowThreshold ? c.ordinarySalesMinor : 0, '免税销售额');
  exact(sum('wdqzdxse'), sum('msxse'), '个体户未达起征点销售额');
  exact(sum('xwqymsxse'), 0, '个体户不填小微企业免税栏'); exact(sum('xwqymse'), 0, '个体户不填小微企业免税额栏');
  exact(sum('bqybtse'), c.vatMinor, '增值税应补税额'); exact(sum('ynsehj'), c.vatMinor, '增值税应纳税额合计');
  exact(sum('bqynse') - sum('bqynsejze'), c.vatMinor, '增值税减征勾稽');
  exact(sum('wdqzdmse'), rateMinor(sum('wdqzdxse'), 300), '未达起征点免税额');
  // An initialized YTD column is not zeroed/rebuilt. Without its documented cumulative basis we require an exact retained copy.
  requireZeroFinancialFields(data); requireZeroFinancialFields(initial);
  const initialRows = initial?.zzssyyxgmnsr?.zzsxgmGrid?.zzsxgmGridlb;
  gate(Array.isArray(initialRows) && initialRows.length === 4 && new Set(initialRows.map(row => String(row.ewblxh))).size === 4
    && ['1', '2', '3', '4'].every(key => initialRows.some(row => String(row.ewblxh) === key)),
    'INIT_SCHEMA_UNKNOWN', '服务商初始化必须完整包含本期及累计四列，不能由导入表补造缺失的税局初始化。');
  for (const row of initialRows) for (const key of VAT_KEYS) exact(amount(row[key], `初始化 ${row.ewblxh}.${key}`), 0, `零申报初始化 ${key}`);
  for (const row of rows.filter(r => ['3','4'].includes(String(r.ewblxh)))) {
    const before = initialRows.find(r => String(r.ewblxh) === String(row.ewblxh));
    gate(before && VAT_KEYS.every(key => amount(before[key], `初始化累计 ${key}`) === amount(row[key], key)), 'VAT_YTD_REVIEW', '本年累计列与税局初始化不一致，需核实本期是否已含在累计数中，禁止盲目累加或清零。');
  }
  const surcharge = data.fjssbb;
  gate(object(surcharge?.fjsnsrxxForm) && Array.isArray(surcharge?.sbxxGrid?.sbxxGridlbVO), 'SURCHARGE_MISSING', '增值税须同时提供完整附加税费表。');
  validateHeader(surcharge.fjsnsrxxForm, '附加表'); validateHeader(initial.fjssbb?.fjsnsrxxForm, '初始化附加表');
  const extraRows = surcharge.sbxxGrid.sbxxGridlbVO;
  const expected = { '10109': c.cityTaxMinor, '30203': c.educationMinor, '30216': c.localEducationMinor };
  gate(extraRows.length === 3 && new Set(extraRows.map(r => r.zsxmDm)).size === 3, 'SURCHARGE_ITEMS', '附加税费必须逐项核对城建税和教育两附加。');
  const initializedExtra = initial?.fjssbb?.sbxxGrid?.sbxxGridlbVO;
  gate(Array.isArray(initializedExtra) && initializedExtra.length === 3 && new Set(initializedExtra.map(row => row.zsxmDm)).size === 3
    && initializedExtra.every(row => Object.hasOwn(expected, row.zsxmDm)), 'SURCHARGE_INIT_MISSING', '税局初始化必须包含完整、不重复的附加税费认定。');
  for (const row of extraRows) {
    gate(Object.hasOwn(expected, row.zsxmDm), 'SURCHARGE_ITEM_UNKNOWN', '附加税费存在未覆盖征收项目。');
    const origin = initializedExtra?.find(r => r.zsxmDm === row.zsxmDm);
    gate(origin, 'SURCHARGE_INIT_MISSING', '税局初始化未包含该附加税种，不能自行设定税种认定。');
    for (const item of [row, origin]) {
      gate(typeof item.zspmDm === 'string' && item.zspmDm.trim().length > 0, 'SURCHARGE_ITEM_MISSING', '附加税认定缺少必填征收品目代码。');
      gate((typeof item.sl1 === 'string' || typeof item.sl1 === 'number') && /^\d+(?:\.\d+)?$/.test(String(item.sl1))
        && Number(item.sl1) >= 0 && Number(item.sl1) <= 1, 'SURCHARGE_RATE_MISSING', '附加税认定缺少有效税率，不能把双方空值视为一致。');
    }
    for (const key of ['zspmDm', 'sl1', 'jmxzDm', 'swsxDm', 'phjzbl']) exact(row[key] ?? '', origin[key] ?? '', `附加税认定 ${key}`);
    exact(amount(row.xgmzzs, '附加计税依据'), c.vatMinor, '附加计税依据');
    exact(amount(row.bqybtse, '附加应补税额'), expected[row.zsxmDm], row.zsxmMc || row.zsxmDm);
    exact(amount(row.bqyjse, '附加已缴'), 0, '附加已缴');
  }
  exact(amount(surcharge.hj?.bqybsehj, '附加合计'), c.surchargeMinor, '附加合计');
  // Any unexpected subform can include a separate tax or a special-business declaration.
  return structuredClone(payload);
}
