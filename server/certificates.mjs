import { createHash } from 'node:crypto';

// Official schema, checked 2026-12-10:
// https://s.apifox.cn/apidoc/docs-site/2393904/api-280656266
// getWithheldVoucher supplies completed-payment certificates. The similarly
// named withholdingVoucher creates bank payment slips and is not supported here.
export const PIT_CERTIFICATE_ENDPOINT = '/v2/scjy/payment/getWithheldVoucher';
export const PIT_CERTIFICATE_LIMITS = Object.freeze({
  maxFiles: 4,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
});

const MAX_ENCODED_FILE_LENGTH = Math.ceil(PIT_CERTIFICATE_LIMITS.maxFileBytes / 3) * 4;
const MAX_PDF_TRAILING_WHITESPACE = 1024;
const PROVIDER = 'qixiangyun';
const OPERATION = 'pitTaxCertificate';
const PERIOD_VERIFICATION = 'request_context_only';
const ANNUAL_UNPAID_MESSAGE = '请先进行申报缴款，才能开具完税证明';
const FILE_LIMIT_MESSAGE = '单份完税证明超过本应用自动归档的 1 MiB 限额。请在官方或服务商系统获取原件后人工关联归档；超限不代表没有完税证明。';
const CONTROL_OR_MASK = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069*＊]/u;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

export class TaxCertificateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TaxCertificateError';
    this.code = code;
    this.statusCode = 409;
  }
}

function requireValue(condition, code, message) {
  if (!condition) throw new TaxCertificateError(code, message);
}

function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function knownFields(value, allowed, code, message) {
  requireValue(plainObject(value) && Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key)), code, message);
}

function identityText(value, limit) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
    && value.trim() === value && !CONTROL_OR_MASK.test(value);
}

function validDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function validateContext(context) {
  knownFields(context, ['investor', 'requestedPeriod', 'jobId'], 'CERTIFICATE_CONTEXT_INVALID', '完税证明缺少有效的已授权申报任务上下文。');
  requireValue(typeof context.jobId === 'string' && IDENTIFIER.test(context.jobId), 'CERTIFICATE_CONTEXT_INVALID', '完税证明必须绑定有效的申报任务标识。');
  knownFields(context.investor, ['xm', 'zzlx', 'zzhm'], 'CERTIFICATE_INVESTOR_INVALID', '完税证明必须绑定完整的唯一经营者身份。');
  requireValue(identityText(context.investor.xm, 200) && identityText(context.investor.zzlx, 100) && identityText(context.investor.zzhm, 200),
    'CERTIFICATE_INVESTOR_INVALID', '经营者姓名、证件类型和证件号必须完整，不能使用空值或脱敏值。');
  knownFields(context.requestedPeriod, ['startDate', 'endDate'], 'CERTIFICATE_PERIOD_INVALID', '完税证明缺少有效的请求所属期。');
  const { startDate, endDate } = context.requestedPeriod;
  requireValue(validDate(startDate) && validDate(endDate) && startDate <= endDate && startDate.slice(0, 4) === endDate.slice(0, 4),
    'CERTIFICATE_PERIOD_INVALID', '经营所得预缴完税证明的请求所属期须为同一年度的有效起止日期。');
  return { jobId: context.jobId, investor: { ...context.investor }, requestedPeriod: { startDate, endDate } };
}

function decodePdf(base64) {
  requireValue(typeof base64 === 'string' && base64.length > 0, 'CERTIFICATE_BASE64_INVALID', '完税证明必须提供非空的标准 Base64 文件内容。');
  // Bound the encoded input before character scanning or allocating a Buffer.
  requireValue(base64.length <= MAX_ENCODED_FILE_LENGTH, 'CERTIFICATE_FILE_TOO_LARGE', FILE_LIMIT_MESSAGE);
  requireValue(base64.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(base64),
    'CERTIFICATE_BASE64_INVALID', '完税证明包含非标准 Base64 字符、空白或缺少必要填充。');
  const paddingIndex = base64.indexOf('=');
  const padding = paddingIndex === -1 ? 0 : base64.length - paddingIndex;
  requireValue(padding <= 2 && (padding === 0 || base64.slice(paddingIndex) === '='.repeat(padding)),
    'CERTIFICATE_BASE64_INVALID', '完税证明 Base64 填充位置不正确。');
  const byteLength = base64.length / 4 * 3 - padding;
  requireValue(byteLength > 0 && byteLength <= PIT_CERTIFICATE_LIMITS.maxFileBytes,
    'CERTIFICATE_FILE_TOO_LARGE', FILE_LIMIT_MESSAGE);
  const bytes = Buffer.from(base64, 'base64');
  requireValue(bytes.length === byteLength && bytes.toString('base64') === base64,
    'CERTIFICATE_BASE64_INVALID', '完税证明 Base64 不是规范编码，不能静默修复或忽略额外字符。');

  // latin1 keeps high bits intact; Node's ascii decoder would mask them and
  // could mistake a corrupted, non-ASCII header for the literal PDF signature.
  const header = bytes.subarray(0, 10).toString('latin1');
  requireValue(/^%PDF-(?:1\.[0-7]|2\.0)(?:\r\n|\r|\n)/.test(header),
    'CERTIFICATE_PDF_INVALID', '完税证明没有有效的 PDF 文件头。');
  const tail = bytes.subarray(Math.max(0, bytes.length - MAX_PDF_TRAILING_WHITESPACE - 8)).toString('latin1');
  requireValue(new RegExp(`(?:\\r\\n|\\r|\\n)%%EOF[\\t\\n\\f\\r ]{0,${MAX_PDF_TRAILING_WHITESPACE}}$`).test(tail),
    'CERTIFICATE_PDF_INVALID', '完税证明缺少完整的 PDF 文件尾，或文件尾后含额外数据。');
  return { byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Pure parser for the documented, completed-payment PIT A certificate response.
 *
 * The caller must fetch this exact operation for an authorized production job
 * with independently verified positive payment, original filing evidence, and
 * the identical provider/tenant/investor/period binding. This parser neither
 * contacts the provider nor determines whether a job is eligible to fetch.
 *
 * The provider response does not independently identify the requested period.
 * requestedPeriod is bound from the caller's authorized request; PDF contents,
 * signatures, tax amounts, and in-document period/identity are NOT verified here.
 * PDF validation is limited to canonical Base64, size, and PDF header/EOF markers.
 * A documented annual unpaid/empty-file companion result is ignored explicitly;
 * annual certificates, unknown annual states, and other investors are rejected.
 * No raw response or unrecognized provider fields are included in the output.
 */
export function parsePitTaxCertificates(raw, context) {
  const binding = validateContext(context);
  knownFields(raw, ['reqId', 'code', 'success', 'message', 'data'], 'CERTIFICATE_SCHEMA_UNKNOWN', '完税证明响应结构尚未适配，不能按缴款凭证或其他接口响应处理。');
  requireValue(raw.code === '2000' && raw.success === true, 'CERTIFICATE_PROVIDER_REJECTED', '服务商未确认完税证明查询成功。');
  requireValue(typeof raw.reqId === 'string' && IDENTIFIER.test(raw.reqId),
    'CERTIFICATE_REQUEST_ID_MISSING', '服务商未返回有效请求标识，不能补造完税证明来源。');
  knownFields(raw.data, ['yjns', 'ndhj'], 'CERTIFICATE_SCHEMA_UNKNOWN', '完税证明缺少经营所得预缴凭证结构，或混入未支持的数据。');
  const ignoredResults = [];
  if (Object.hasOwn(raw.data, 'ndhj')) {
    requireValue(Array.isArray(raw.data.ndhj) && raw.data.ndhj.length <= 1,
      'CERTIFICATE_ANNUAL_UNSUPPORTED', '预缴 A 表不能导入未知或多个年度汇算结果。');
    if (raw.data.ndhj.length === 1) {
      const annual = raw.data.ndhj[0];
      knownFields(annual, ['xm', 'zzlx', 'zzhm', 'jkzt', 'jksbyy', 'wszmlb'],
        'CERTIFICATE_ANNUAL_UNSUPPORTED', '年度分支结构未核验，本次不能导入完税证明。');
      requireValue(['xm', 'zzlx', 'zzhm'].every(key => typeof annual[key] === 'string' && annual[key] === binding.investor[key])
        && annual.jkzt === '1' && annual.jksbyy === ANNUAL_UNPAID_MESSAGE && Array.isArray(annual.wszmlb) && annual.wszmlb.length === 0,
      'CERTIFICATE_ANNUAL_UNSUPPORTED', '只允许跳过同一经营者明确未缴且无文件的年度分支；年度 PDF、未知状态或其他身份须单独核实。');
      ignoredResults.push({ branch: 'ndhj', code: 'ANNUAL_UNPAID_NO_CERTIFICATE',
        reason: '服务商年度分支明确提示须先申报缴款且文件列表为空，本次未导入该分支，仅保留预缴 A 表完税证明。' });
    }
  }
  requireValue(Array.isArray(raw.data.yjns) && raw.data.yjns.length === 1,
    'CERTIFICATE_INVESTOR_SCOPE', '完税证明必须且只能返回当前申报任务的唯一经营者。');
  const row = raw.data.yjns[0];
  knownFields(row, ['xm', 'zzlx', 'zzhm', 'jkzt', 'jksbyy', 'wszmlb'], 'CERTIFICATE_SCHEMA_UNKNOWN', '完税证明经营者结果包含未适配字段或不是完整对象。');
  requireValue(['xm', 'zzlx', 'zzhm'].every(key => typeof row[key] === 'string' && row[key] === binding.investor[key]),
    'CERTIFICATE_INVESTOR_MISMATCH', '完税证明经营者姓名、证件类型或证件号与已核验申报任务不一致。');
  requireValue(row.jkzt === '0' && row.jksbyy === '成功',
    'CERTIFICATE_STATUS_UNKNOWN', '完税证明未返回已核验的成功状态，不能按已开具处理。');
  requireValue(Array.isArray(row.wszmlb) && row.wszmlb.length > 0,
    'CERTIFICATE_FILE_COUNT', '服务商尚未返回可归档的完税证明文件，请在官方或服务商系统核实原件。');
  requireValue(row.wszmlb.length <= PIT_CERTIFICATE_LIMITS.maxFiles,
    'CERTIFICATE_FILE_COUNT', '本应用单次自动归档最多 4 份完税证明。请在官方或服务商系统获取本次全部原件后人工关联归档。');

  let totalByteLength = 0;
  const seen = new Set();
  const certificates = Array.from({ length: row.wszmlb.length }, (_, index) => {
    const base64 = row.wszmlb[index];
    const { byteLength, sha256 } = decodePdf(base64);
    totalByteLength += byteLength;
    requireValue(totalByteLength <= PIT_CERTIFICATE_LIMITS.maxTotalBytes,
      'CERTIFICATE_TOTAL_TOO_LARGE', '本次完税证明超过本应用自动归档的 2 MiB 总限额。请在官方或服务商系统获取全部原件后人工关联归档；超限不代表没有凭证。');
    requireValue(!seen.has(sha256), 'CERTIFICATE_DUPLICATE', '服务商重复返回相同完税证明，请核查后重新获取。');
    seen.add(sha256);
    const idHash = createHash('sha256').update(JSON.stringify([
      'opsdeck-pit-tax-certificate-v1', binding.jobId, binding.requestedPeriod.startDate, binding.requestedPeriod.endDate, sha256,
    ])).digest('hex');
    return {
      id: `qxy-pit-certificate-${idHash.slice(0, 32)}`,
      name: `opsdeck-pit-tax-certificate-${binding.requestedPeriod.startDate}_${binding.requestedPeriod.endDate}-${sha256.slice(0, 16)}.pdf`,
      mime: 'application/pdf', byteLength, sha256, base64,
      source: 'provider', provider: PROVIDER, operation: OPERATION, sourceEndpoint: PIT_CERTIFICATE_ENDPOINT,
      requestId: raw.reqId, jobId: binding.jobId, requestedPeriod: { ...binding.requestedPeriod }, periodVerification: PERIOD_VERIFICATION,
    };
  });
  return {
    source: PROVIDER, provider: PROVIDER, operation: OPERATION, sourceEndpoint: PIT_CERTIFICATE_ENDPOINT,
    requestId: raw.reqId, jobId: binding.jobId, requestedPeriod: { ...binding.requestedPeriod },
    periodVerification: PERIOD_VERIFICATION, totalByteLength, certificates, ignoredResults,
  };
}
