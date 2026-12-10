import { hashJson } from './workflow.mjs';
import { md5, redactProviderData } from './qixiangyun.mjs';

/** AppSecret rotation is permitted; changing the application or product account is not. */
export function connectionBinding(config, taxKind) {
  return hashJson({ version: 1, environment: config.environment, appKey: config.appKey,
    tenantId: config.tenantId, taxpayerId: config.taxpayerId, taxKind,
    accountId: taxKind === 'pit_business_a' ? config.accountId : '', orgId: taxKind === 'vat_small' ? config.orgId : '' });
}

export function safeGatewayError(error, config, { operation = 'query', at = new Date().toISOString() } = {}) {
  const scrub = value => redactProviderData(String(value ?? ''), [config.appKey, config.appSecret, config.appSecret ? md5(config.appSecret) : '']);
  const code = scrub(typeof error?.code === 'string' ? error.code : 'GATEWAY_ERROR').slice(0, 100);
  const requestId = typeof error?.requestId === 'string' && error.requestId.trim() && error.requestId.length <= 500 ? scrub(error.requestId) : '';
  let category = 'business', action = '保留错误码和请求编号，在服务商核对本次业务。未知结果不能重报。', retryable = false;
  if (/^(?:HTTP_40[13]|QXY_4010[012])$/.test(code)) {
    category = 'authorization'; action = '核对应用、产品权限及办税授权；由有权人员在服务商完成登录或认证后再查询。';
  } else if (code === 'QXY_401103') {
    category = 'network_policy'; action = '本机出口 IP 未被服务商授权。请由应用管理员核对服务商 IP 白名单，不要改用未知代理。';
  } else if (['QXY_505017', 'QXY_505018', 'QXY_505019'].includes(code)) {
    category = 'signature'; action = code === 'QXY_505018' ? '校准本机系统时间后再查询；不要重发结果未知的申报。' : '核对应用密钥及请求签名配置，由服务商核验请求编号。';
  } else if (['QXY_product_binding_check', 'QXY_505069', 'QXY_505070'].includes(code)) {
    category = 'product_access'; action = '在服务商核对本应用、本企业的产品订购、有效期及使用额度；代码支持不代表已开通产品。';
  } else if (['HTTP_429', 'QXY_400429'].includes(code)) {
    category = 'rate_limit'; action = '等待服务商限流恢复后再查询，不要连续点击。'; retryable = true;
  } else if (/^HTTP_5\d\d$/.test(code) || ['TRANSPORT_UNKNOWN', 'QXY_400430', 'QXY_504001'].includes(code)) {
    category = 'connectivity'; action = '稍后查询原任务并保留请求编号；网络中断不证明税局没有受理。'; retryable = true;
  } else if (code === 'CONFIGURATION_CHANGED') {
    category = 'configuration'; action = '运行中的认证配置发生变化。重启本机网关后重新核对应用连接；已发送的任务仍须按原配置核实结果。';
  } else if (code === 'AUTHENTICATION_STALE') {
    category = 'authorization'; action = '旧应用认证请求已失效。重新进行连接检查；此结果不表示申报未被受理，也不会重放业务请求。';
  } else if (['INVALID_RESPONSE', 'TOKEN_MISSING'].includes(code)) {
    category = 'protocol'; action = '服务商响应无法按已核验协议解析；联系服务商核对，不能据此认定成功。';
  } else if (/CONFIGURED|AUTHORIZATION_INVALID|CAPABILITY_DISABLED|SUBMISSION_DISABLED|BINDING|CONNECTION_UNVERIFIED/.test(code)) {
    category = 'configuration'; action = '核对本机配置及原任务的应用、产品账户和主体绑定，再由有权人员处理。';
  }
  if (operation === 'submit') {
    retryable = false;
    action = error?.outcome === 'rejected' ? '保留明确拒绝原因，修正前先核对服务商没有受理；不能重用已发送任务。' : '本次提交是否受理尚不明确。查询原任务或联系服务商核实，严禁自动重试申报。';
  }
  return { code, requestId, message: scrub(error?.message || '本机网关处理失败。').slice(0, 1000), category, action, retryable, operation, occurredAt: at };
}

export const DIAGNOSTIC_LIMITATIONS = [
  '诊断不发送申报、缴款、更正、作废、人员报送或退税请求，也不会开启提交开关。',
  '应用认证、读取本期主体信息和本地授权登记分别核对；任何一项通过均不代表所有税种或地区已经取得商业权限。',
  '诊断结果只记录本次检查。正式提交仍会重新核对账本、主体、期间、表版和实时反馈。',
];
