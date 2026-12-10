import path from 'node:path';
import os from 'node:os';

export const DOCS_DATE = '2026-12-10';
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
    tenantId: (env.QXY_AGG_ORG_ID || '').trim(), orgId: (env.QXY_ORG_ID || '').trim(), accountId: (env.QXY_ACCOUNT_ID || '').trim(),
    taxpayerId: (env.QXY_TAXPAYER_ID || '').trim().toUpperCase(), taxpayerName: (env.QXY_TAXPAYER_NAME || '').trim(),
    authorizationReference: (env.QXY_AUTHORIZATION_REFERENCE || '').trim(), authorizationExpiresAt: (env.QXY_AUTHORIZATION_EXPIRES_AT || '').trim(),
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
  if (config.enabledTaxKinds.includes('pit_business_a') && !config.accountId) missing.push('配置已授权的经营所得 accountId');
  if (config.enabledTaxKinds.includes('vat_small') && !config.orgId) missing.push('配置企业税 orgId');
  if (!authorizationValid) missing.push('登记仍有效的企业授权编号和到期日');
  if (!config.submissionEnabled) missing.push('完成服务商联调后启用提交开关');
  if (config.enabledTaxKinds.includes('vat_small')) missing.push('增值税须按企业实际升级情况核对表版，本版暂不开放自动写入');
  return {
    available: true, provider: 'qixiangyun', environment: config.environment,
    credentialsConfigured, authorizationValid, taxpayerId: config.taxpayerId, taxpayerName: config.taxpayerName,
    tenantId: config.tenantId, enabledTaxKinds: config.enabledTaxKinds,
    submissionEnabled: credentialsConfigured && authorizationValid && config.submissionEnabled && config.enabledTaxKinds.includes('pit_business_a') && Boolean(config.accountId),
    authorizationExpiresAt: config.authorizationExpiresAt,
    message: missing.length ? missing.join('；') + '。' : '本机网关已配置。每次提交仍会核对主体、账本、申报表和服务商反馈。',
    documentationUrl: 'https://openapi.qixiangyun.com/', policyCheckedAt: DOCS_DATE,
    capabilities: TAX_KINDS.map(taxKind => {
      const implemented = IMPLEMENTED_KINDS.includes(taxKind);
      const enabled = config.enabledTaxKinds.includes(taxKind);
      const productConfigured = taxKind === 'pit_business_a' ? Boolean(config.accountId) : taxKind === 'vat_small' && Boolean(config.orgId);
      const configured = implemented && enabled && credentialsConfigured && productConfigured && authorizationValid;
      // Supported preparation stays available before the independent global
      // submission switch is opened; every actual write checks that switch.
      return { taxKind, implemented, enabled, submit: configured && taxKind === 'pit_business_a', query: configured,
        correction: false, cancellation: false, payment: false, refund: false,
        note: taxKind === 'vat_small' ? '可查询企业资料、表版和清册。已升级或无法核验的表版均阻断旧表；本版暂不开放 VAT 自动写入，保留底稿和官方办理。'
          : taxKind === 'pit_business_a' ? '经营所得 A 表：已登记人员、完整申报包、提交和逐投资者反馈；支持供应商个税沙箱。'
          : '本版提供底稿、官方办理与凭证跟进，不通过 API 提交。' };
    }),
  };
}

/** These checks describe local configuration, never commercial access or tax-office authorization. */
export function configurationChecks(config, now = new Date()) {
  const status = publicStatus(config, now);
  const check = (id, valid, message, action) => ({ id, status: valid ? 'passed' : 'blocked', message, ...(valid ? {} : { action }) });
  return [
    check('environment', ['production', 'sandbox'].includes(config.environment) && config.baseUrl === (config.environment === 'sandbox' ? 'https://sandbox-api.qixiangyun.com' : 'https://api.qixiangyun.com'),
      config.environment === 'sandbox' ? '当前使用独立个税沙箱；结果不能当作正式申报或缴款。' : '当前使用生产服务地址；正式提交可能产生真实申报。', '核对 QXY_ENV 与固定服务商地址。'),
    check('credentials', Boolean(config.appKey && config.appSecret), '仅检查本机 AppKey / AppSecret 是否已填写；尚不代表认证成功。', '在本机私有 .env 填写服务商颁发的应用凭证并重启。'),
    check('taxpayer', Boolean(config.tenantId && config.taxpayerId && config.taxpayerName), '本机绑定主体名称、税号及 aggOrgId。', '按服务商实际绑定填写主体资料，不得复制示例 ID。'),
    check('authorization', status.authorizationValid, status.authorizationValid ? '本地登记的授权尚在有效期内；仍需核验服务商及税局权限。' : '本地授权编号或到期日缺失、无效或已到期。', '由有权人员完成或续期授权，更新编号和有效日期。'),
    check('products', config.enabledTaxKinds.length > 0 && config.enabledTaxKinds.every(kind => IMPLEMENTED_KINDS.includes(kind) && (config.environment !== 'sandbox' || kind === 'pit_business_a')),
      '税种选择必须同时符合实现白名单、沙箱限制及实际服务商合同。', '仅启用已签约且本版支持的税种；沙箱只能选择经营所得 A 表。'),
    ...config.enabledTaxKinds.map(kind => check(`account_${kind}`, kind === 'pit_business_a' ? Boolean(config.accountId) : kind === 'vat_small' && Boolean(config.orgId),
      kind === 'pit_business_a' ? '经营所得使用已绑定的 accountId。' : '企业税使用独立 orgId。', kind === 'pit_business_a' ? '填写本应用下已授权的 QXY_ACCOUNT_ID。' : '填写本应用下的 QXY_ORG_ID，不能以 aggOrgId 代替。')),
    ...(config.enabledTaxKinds.includes('vat_small') ? [check('form_vat_small', false, '增值税新旧表按企业实际升级情况核对，本版暂不开放自动写入。', '通过只读主体诊断查询表版，再按实际税局表版在官方系统办理。')] : []),
    check('submission_switch', Boolean(config.submissionEnabled), '提交开关独立控制写入；诊断不会开启此开关。', '完成主体、地区、税种和表版联调后，才可启用 QXY_SUBMISSION_ENABLED。'),
  ];
}

export function assertConfigured(config, taxKind, { submission = false, authorization = false, now = new Date() } = {}) {
  const status = publicStatus(config, now);
  if (!status.credentialsConfigured) throw Object.assign(new Error('尚未配置服务商凭证和主体绑定。'), { code: 'NOT_CONFIGURED', statusCode: 409 });
  if (taxKind && !config.enabledTaxKinds.includes(taxKind)) throw Object.assign(new Error('该税种未在本机网关开通，先核对服务商产品权限。'), { code: 'CAPABILITY_DISABLED', statusCode: 409 });
  if (taxKind === 'vat_small' && !config.orgId) throw Object.assign(new Error('增值税需要配置服务商 orgId，不能以 aggOrgId 猜测代替。'), { code: 'ORG_NOT_CONFIGURED', statusCode: 409 });
  if (taxKind === 'pit_business_a' && !config.accountId) throw Object.assign(new Error('经营所得需要配置已授权的 accountId。'), { code: 'ACCOUNT_NOT_CONFIGURED', statusCode: 409 });
  if (submission && taxKind === 'vat_small') throw Object.assign(new Error('本主体的增值税表版与新旧报文兼容性尚未完成核验，本版不开放 VAT 自动写入。请运行只读主体诊断并按官方表版办理。'), { code: 'VAT_SUBMISSION_NOT_VERIFIED', statusCode: 409 });
  if (submission && !status.submissionEnabled) throw Object.assign(new Error(status.message), { code: 'SUBMISSION_DISABLED', statusCode: 409 });
  if (authorization && !status.authorizationValid) throw Object.assign(new Error('本地登记的企业授权缺失、无效或已到期。请由有权人员续期后再访问税务信息；历史记录仍可查阅。'), { code: 'AUTHORIZATION_INVALID', statusCode: 409 });
}
