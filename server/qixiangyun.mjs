import { createHash } from 'node:crypto';

/** Verified provider endpoints. No URL or arbitrary path supplied by a browser is accepted. */
export const QXY_OPERATIONS = Object.freeze({
  orgLoad: { path: '/v2/public/org/loadOrgTaxInfo', product: 'enterprise' },
  orgQuery: { path: '/v2/public/org/queryOrgInfo', product: 'enterprise' },
  vatVersionStart: { path: '/v2/tax/qys/loadVatVersionUpgrade', product: 'enterprise' },
  vatVersionGet: { path: '/v2/tax/qys/vatVersionUpgradeResult', product: 'enterprise' },
  obligationStart: { path: '/v2/tax/qys/loadTaxItemTask', product: 'enterprise' },
  taskQuery: { path: '/v2/tax/qys/queryTaskTaxInfo', product: 'enterprise' },
  declarationTaskQuery: { path: '/v2/tax/qys/queryTaskInfo', product: 'enterprise' },
  vatInitStart: { path: '/v2/tax/qys/loadInitDataTask', product: 'enterprise' },
  vatInitGet: { path: '/v2/tax/qys/getInitData', product: 'enterprise' },
  vatSubmit: { path: '/v2/tax/qys/writeTaxData', product: 'enterprise', mutation: true },
  pitSubmit: { path: '/v2/scjy/report/send', product: 'pit', mutation: true },
  pitFeedback: { path: '/v2/scjy/report/getFeedback', product: 'pit' },
  pitIdentity: { path: '/v2/scjy/basic/getEnterpriseAndInvestorInfo', product: 'pit' },
  pitCalculate: { path: '/v2/scjy/calculateTax/calculateASynIndividualIncomeTax', product: 'pit' },
  pitCalculationFeedback: { path: '/v2/scjy/calculateTax/getASynIndividualIncomeTaxFeedback', product: 'pit' },
  pitPrepayment: { path: '/v2/scjy/calculateTax/getRevenueExpenseAndPrepaymentInfo', product: 'pit' },
  pitPaymentStatus: { path: '/v2/scjy/payment/checkStatus', product: 'pit' },
  pitDeclarationStatus: { path: '/v2/scjy/report/checkStatus', product: 'pit' },
  pitTaxCertificate: { path: '/v2/scjy/payment/getWithheldVoucher', product: 'pit' },
});

export class ProviderError extends Error {
  constructor(message, { code = 'PROVIDER_ERROR', outcome = 'rejected', requestId = '', statusCode = 502 } = {}) {
    super(message); this.name = 'ProviderError'; this.code = code; this.outcome = outcome; this.requestId = requestId; this.statusCode = statusCode;
  }
}
export const md5 = value => createHash('md5').update(value, 'utf8').digest('hex');

// The provider specifies Base64 of the LOWERCASE HEX MD5 string, not the MD5 binary bytes.
export function signRequest({ body, timestamp, accessToken, appKey, appSecret }) {
  const digest = md5(`POST_${md5(body)}_${timestamp}_${accessToken}_${appSecret}`);
  return `API-SV1:${appKey}:${Buffer.from(digest, 'utf8').toString('base64')}`;
}

export function redactProviderData(value, secrets = []) {
  if (typeof value === 'string') return secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join('[REDACTED]'), value);
  if (Array.isArray(value)) return value.map(x => redactProviderData(x, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, val]) => [key,
    /(?:password|passwd|secret|app.?key|access.?token|refresh.?token|req_sign|authorization|client_secret)/i.test(key) ? '[REDACTED]' : redactProviderData(val, secrets)]));
  return value;
}

function parseProviderResponse(text) {
  // QXY task IDs are int64 values. Recover the exact integer token before a
  // rounded JavaScript number can be used in a follow-up request. Other numeric
  // fields, including tax amounts, retain their existing validation rules.
  return JSON.parse(text, (key, value, context) => ['taskId', 'aggOrgId', 'orgId', 'accountId'].includes(key) && typeof value === 'number'
    && !Number.isSafeInteger(value) && /^[1-9]\d*$/.test(context?.source || '') ? context.source : value);
}

/** Fetch is injectable for deterministic contract tests, never a selectable mock in the running app. */
export function createQixiangyunClient(config, { fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 15000 } = {}) {
  // A running client has exactly one authentication identity. Environment-file
  // changes take effect after a restart, never by reusing an old application's
  // token with a new URL, AppKey or signature secret.
  const auth = Object.freeze({ environment: config.environment, baseUrl: config.baseUrl, appKey: config.appKey, appSecret: config.appSecret });
  if (!['https://api.qixiangyun.com', 'https://sandbox-api.qixiangyun.com'].includes(auth.baseUrl)) throw new Error('不允许未核验的报税服务地址。');
  if (!['production', 'sandbox'].includes(auth.environment)
    || (auth.environment === 'sandbox') !== (auth.baseUrl === 'https://sandbox-api.qixiangyun.com')) throw new Error('报税环境与网关地址不一致。');
  let cachedToken = '', expiresAt = 0, tokenPromise = null, authenticationRequestId = '', tokenGeneration = 0;
  function assertAuthConfiguration(mutationAlreadySent = false) {
    if (Object.keys(auth).some(key => config[key] !== auth[key])) {
      throw new ProviderError(mutationAlreadySent
        ? '请求发送后服务商配置发生变化，须按原配置核实结果；不要重复申报。请重启网关后继续核对。'
        : '服务商认证配置已变更。请重启网关后重新验证；当前客户端不会切换应用或沿用旧令牌核验新配置。',
      { code: 'CONFIGURATION_CHANGED', statusCode: 409, outcome: mutationAlreadySent ? 'unknown' : 'rejected' });
    }
  }
  function invalidateToken() {
    cachedToken = ''; expiresAt = 0; authenticationRequestId = ''; tokenPromise = null; tokenGeneration++;
  }
  // AppKey is an identifier, not a substring secret: redacting its digits in
  // arbitrary values could corrupt legitimate int64 task/org identifiers.
  const secrets = () => [auth.appSecret, auth.appSecret ? md5(auth.appSecret) : '', cachedToken];
  async function send(path, body, headers = {}, mutation = false) {
    assertAuthConfiguration();
    let response;
    try {
      response = await fetchImpl(auth.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json;charset=UTF-8', ...headers }, body,
        signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    } catch {
      throw new ProviderError(mutation ? '提交连接中断，税局可能已受理。请查询或联系服务商核对，不要重复提交。' : '服务商暂时无法连接，请稍后查询。', { code: 'TRANSPORT_UNKNOWN', outcome: mutation ? 'unknown' : 'rejected' });
    }
    assertAuthConfiguration(mutation);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) invalidateToken();
      throw new ProviderError(`服务商返回 HTTP ${response.status}。${mutation ? '需核实是否受理后再处理。' : '请检查权限或稍后重试查询。'}`, { code: `HTTP_${response.status}`, outcome: mutation ? 'unknown' : 'rejected' });
    }
    let result;
    try {
      const reader = response.body?.getReader();
      let bytes = 0, chunks = [];
      if (reader) {
        try { for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > 4 * 1024 * 1024) throw new Error('response too large'); chunks.push(Buffer.from(value)); } }
        finally { await reader.cancel().catch(() => {}); }
        result = parseProviderResponse(Buffer.concat(chunks).toString('utf8'));
      } else result = parseProviderResponse(await response.text());
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('invalid envelope');
    } catch { throw new ProviderError('服务商响应格式异常；不能据此判定申报成功。', { code: 'INVALID_RESPONSE', outcome: mutation ? 'unknown' : 'rejected' }); }
    assertAuthConfiguration(mutation);
    const allowed = path === '/v2/public/oauth2/login' || path.startsWith('/v2/scjy/') ? ['2000'] : ['2000', 'SUCCESS'];
    if (result.success !== true || !allowed.includes(String(result.code))) {
      const responseSecrets = secrets();
      const safe = redactProviderData(String(result.message || '服务商拒绝了请求。').slice(0, 500), responseSecrets);
      if (['40100', '40101', '40102'].includes(String(result.code))) invalidateToken();
      // A business/server error after sending a declaration is not proof that nothing was submitted.
      const definitelyRejected = ['PARAMETER_ERROR', 'PARAMETERCheck', '4002', '4003'].includes(String(result.code));
      throw new ProviderError(safe, { code: `QXY_${redactProviderData(String(result.code).slice(0, 80), responseSecrets)}`,
        requestId: typeof result.reqId === 'string' && result.reqId.length <= 500 ? redactProviderData(result.reqId, responseSecrets) : '', outcome: mutation && !definitelyRejected ? 'unknown' : 'rejected' });
    }
    return result;
  }
  async function token() {
    assertAuthConfiguration();
    if (cachedToken && expiresAt > now() + 60000) return cachedToken;
    if (tokenPromise) return tokenPromise;
    const generation = tokenGeneration;
    const pending = (async () => {
      if (!auth.appKey || !auth.appSecret) throw new ProviderError('缺少服务商凭证。', { code: 'NOT_CONFIGURED', statusCode: 409 });
      const response = await send('/v2/public/oauth2/login', JSON.stringify({ grant_type: 'client_credentials', client_appkey: auth.appKey, client_secret: md5(auth.appSecret) }));
      assertAuthConfiguration();
      if (generation !== tokenGeneration) throw new ProviderError('本次应用认证已失效，旧响应不能替代后续认证。请重新检查连接。', { code: 'AUTHENTICATION_STALE', statusCode: 409 });
      const access = response.data?.access_token;
      if (typeof access !== 'string' || !access) throw new ProviderError('服务商没有返回有效访问令牌。', { code: 'TOKEN_MISSING' });
      cachedToken = access;
      authenticationRequestId = typeof response.reqId === 'string' && response.reqId.length <= 500 ? redactProviderData(response.reqId, secrets()) : '';
      const ttl = Number(response.data.expires_in);
      // Documented examples disagree on lifetime. Prefer actual expiry; otherwise cache at most one hour.
      expiresAt = now() + (Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 7 * 24 * 3600) : 3600) * 1000;
      return access;
    })();
    tokenPromise = pending;
    try { return await pending; } finally { if (tokenPromise === pending) tokenPromise = null; }
  }
  return {
    // Returns evidence of application authentication only, never the bearer token.
    async authenticate() {
      await token();
      assertAuthConfiguration();
      return { authenticated: true, expiresAt: new Date(expiresAt).toISOString(), requestId: authenticationRequestId };
    },
    async request(operation, payload) {
      const spec = QXY_OPERATIONS[operation];
      if (!spec) throw new ProviderError('该报税操作未实现。', { code: 'UNSUPPORTED_OPERATION', statusCode: 400 });
      assertAuthConfiguration();
      if (auth.environment === 'sandbox' && spec.product !== 'pit') throw new ProviderError('个税沙箱不能调用企业税产品。', { code: 'SANDBOX_PRODUCT_MISMATCH', statusCode: 409 });
      const body = JSON.stringify(payload);
      const accessToken = await token();
      assertAuthConfiguration();
      const timestamp = String(now());
      const result = await send(spec.path, body, { access_token: accessToken, req_date: timestamp,
        req_sign: signRequest({ body, timestamp, accessToken, appKey: auth.appKey, appSecret: auth.appSecret }) }, Boolean(spec.mutation));
      return redactProviderData(result, secrets());
    },
    clearToken: invalidateToken,
  };
}
