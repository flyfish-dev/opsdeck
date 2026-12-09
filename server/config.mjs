import path from 'node:path';
import os from 'node:os';

export const DOCS_DATE = '2026-12-09';
export const TAX_KINDS = ['vat_small', 'pit_business_a', 'pit_business_b', 'pit_business_c', 'stamp', 'financial_statements'];
export const IMPLEMENTED_KINDS = ['vat_small', 'pit_business_a'];

/** Credentials are server-only. This file must never be imported into the browser bundle. */
export function readTaxConfig(env = process.env) {
  const environment = env.QXY_ENV || 'production';
  if (!['production', 'sandbox'].includes(environment)) throw new Error('QXY_ENV 仅支持 production 或 sandbox。');
  const enabledTaxKinds = (env.QXY_ENABLED_TAX_KINDS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (enabledTaxKinds.some(x => !IMPLEMENTED_KINDS.includes(x))) throw new Error('QXY_ENABLED_TAX_KINDS 包含尚未实现的自动申报税种。');
  if (environment === 'sandbox' && enabledTaxKinds.some(x => x !== 'pit_business_a')) throw new Error('企享云官方沙箱仅支持个税产品，不能用于增值税。');
  const port = Number(env.OPSDECK_PORT || env.INDIEBIZ_PORT || 4173);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('OPSDECK_PORT 必须为 1024 至 65535 的整数。');
  const dataDirectory = path.resolve(env.OPSDECK_DATA_DIR || path.join(os.homedir(), '.opsdeck', 'tax-gateway', environment));
  return Object.freeze({
    environment,
    baseUrl: environment === 'sandbox' ? 'https://sandbox-api.qixiangyun.com' : 'https://api.qixiangyun.com',
    appKey: env.QXY_APP_KEY || '', appSecret: env.QXY_APP_SECRET || '',
    tenantId: env.QXY_AGG_ORG_ID || '', orgId: env.QXY_ORG_ID || '', accountId: env.QXY_ACCOUNT_ID || '',
    taxpayerId: (env.QXY_TAXPAYER_ID || '').trim().toUpperCase(), taxpayerName: (env.QXY_TAXPAYER_NAME || '').trim(),
    authorizationReference: env.QXY_AUTHORIZATION_REFERENCE || '', authorizationExpiresAt: env.QXY_AUTHORIZATION_EXPIRES_AT || '',
    submissionEnabled: env.QXY_SUBMISSION_ENABLED === 'true',
    enabledTaxKinds: [...new Set(enabledTaxKinds)], dataDirectory, port,
    // Credentials, client registration and tax-office login are completed in the provider console.
    pitTemplateFile: env.QXY_PIT_TEMPLATE_FILE ? path.resolve(env.QXY_PIT_TEMPLATE_FILE) : '',
    pitDeductionElection: env.QXY_PIT_DEDUCTION_ELECTION || '',
    pitDeductionCode: env.QXY_PIT_DEDUCTION_CODE || '',
  });
}

export function publicStatus(config, now = new Date()) {
  const credentialsConfigured = Boolean(config.appKey && config.appSecret && config.tenantId && config.taxpayerId && config.taxpayerName);
  const date = config.authorizationExpiresAt, parsedDate = new Date(`${date}T00:00:00Z`);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const authorizationValid = Boolean(config.authorizationReference && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(+parsedDate) && parsedDate.toISOString().slice(0, 10) === date && date >= today);
  const missing = [];
  if (!credentialsConfigured) missing.push('在本机 .env 配置服务商凭证与绑定主体');
  if (!config.enabledTaxKinds.length) missing.push('选择已签约开通的税种');
  if (!authorizationValid) missing.push('登记仍有效的企业授权编号和到期日');
  if (!config.submissionEnabled) missing.push('完成服务商联调后启用提交开关');
  return {
    available: true, provider: 'qixiangyun', environment: config.environment,
    credentialsConfigured, taxpayerId: config.taxpayerId, taxpayerName: config.taxpayerName,
    tenantId: config.tenantId, enabledTaxKinds: config.enabledTaxKinds,
    submissionEnabled: credentialsConfigured && authorizationValid && config.submissionEnabled,
    authorizationExpiresAt: config.authorizationExpiresAt,
    message: missing.length ? missing.join('；') + '。' : '本机网关已配置。每次提交仍会核对主体、账本、申报表和服务商反馈。',
    documentationUrl: 'https://openapi.qixiangyun.com/', policyCheckedAt: DOCS_DATE,
    capabilities: TAX_KINDS.map(taxKind => {
      const implemented = IMPLEMENTED_KINDS.includes(taxKind);
      const enabled = config.enabledTaxKinds.includes(taxKind);
      return { taxKind, implemented, enabled, submit: implemented && enabled, query: implemented && enabled,
        correction: false, cancellation: false, payment: false, refund: false,
        note: taxKind === 'vat_small' ? '2026 所属期、全年无销售且税局初始化完整为零时允许直报；非零、特殊业务和 2027 新表需官方办理与服务商联调。'
          : taxKind === 'pit_business_a' ? '经营所得 A 表：已登记人员、完整申报包、提交和逐投资者反馈；支持供应商个税沙箱。'
          : '本版提供底稿、官方办理与凭证跟进，不通过 API 提交。' };
    }),
  };
}

export function assertConfigured(config, taxKind, { submission = false, now = new Date() } = {}) {
  const status = publicStatus(config, now);
  if (!status.credentialsConfigured) throw Object.assign(new Error('尚未配置服务商凭证和主体绑定。'), { code: 'NOT_CONFIGURED', statusCode: 409 });
  if (taxKind && !config.enabledTaxKinds.includes(taxKind)) throw Object.assign(new Error('该税种未在本机网关开通，先核对服务商产品权限。'), { code: 'CAPABILITY_DISABLED', statusCode: 409 });
  if (taxKind === 'vat_small' && !config.orgId) throw Object.assign(new Error('增值税需要配置服务商 orgId，不能以 aggOrgId 猜测代替。'), { code: 'ORG_NOT_CONFIGURED', statusCode: 409 });
  if (taxKind === 'pit_business_a' && !config.accountId) throw Object.assign(new Error('经营所得需要配置已授权的 accountId。'), { code: 'ACCOUNT_NOT_CONFIGURED', statusCode: 409 });
  if (submission && !status.submissionEnabled) throw Object.assign(new Error(status.message), { code: 'SUBMISSION_DISABLED', statusCode: 409 });
}
