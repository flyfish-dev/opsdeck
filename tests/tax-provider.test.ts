import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createQixiangyunClient, md5, signRequest } from '../server/qixiangyun.mjs';
import { parsePitFeedback, parsePitPayment, parseVatFeedback, taskIdFromAcceptance } from '../server/feedback.mjs';
import { parseVatVersion } from '../server/vat-version.mjs';
import { createTaxProvider, SUPPORTED_TAX_PROVIDERS } from '../server/providers/index.mjs';

// These are deterministic protocol fixtures. No live credentials, tax submission,
// provider sandbox, banking endpoint or network fetch is used by this test suite.
const AT = new Date('2026-12-09T03:00:00.000Z');
const API = 'https://api.qixiangyun.com';
const OAUTH = '/v2/public/oauth2/login';
const CONFIG = { baseUrl: API, environment: 'production', appKey: 'TEST-APP-ONLY', appSecret: 'TEST-SECRET-NOT-A-CREDENTIAL' };
const PERSON = { xm: '测试经营者', zzlx: '居民身份证', zzhm: 'TEST-INVESTOR-001' };
const TASK_ID = '1000000000000001304';
type Call = { url: string; init: RequestInit; json: Record<string, unknown> };
type Step = Response | ((call: Call) => Response | Promise<Response>);

function response(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}
function ok(data: unknown = {}, code = '2000') { return response({ code, success: true, reqId: 'TEST-REQ', data }); }
function login(accessToken = 'TEST-ACCESS-TOKEN', expiresIn: number | undefined = 7200) {
  return ok({ access_token: accessToken, ...(expiresIn === undefined ? {} : { expires_in: expiresIn }) });
}
function scripted(steps: Step[]) {
  const pending = [...steps], calls: Call[] = [];
  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    assert.match(url, /^https:\/\/(?:api|sandbox-api)\.qixiangyun\.com\/v2\//);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error', 'credentials must not follow redirects');
    assert.ok(init.signal instanceof AbortSignal, 'each network call needs a timeout signal');
    assert.equal(new Headers(init.headers).get('Content-Type'), 'application/json;charset=UTF-8');
    assert.equal(typeof init.body, 'string');
    const call = { url, init, json: JSON.parse(init.body as string) };
    calls.push(call);
    const next = pending.shift();
    assert.ok(next, `unexpected extra call: ${url}`);
    return typeof next === 'function' ? next(call) : next;
  };
  return { calls, fetchImpl, assertConsumed() { assert.equal(pending.length, 0, 'expected protocol calls were not made'); } };
}
function clientWith(steps: Step[], overrides: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  const wire = scripted(steps);
  return { ...wire, client: createQixiangyunClient({ ...CONFIG, ...overrides }, { fetchImpl: wire.fetchImpl, now: () => AT.getTime(), ...options }) };
}
function matchesError(code: string, outcome?: string) {
  return (error: { name?: string; code?: string; outcome?: string }) => {
    assert.equal(error.name, 'ProviderError'); assert.equal(error.code, code);
    if (outcome) assert.equal(error.outcome, outcome);
    return true;
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function job(expectedTaxMinor = 12345) {
  return { providerTaskId: TASK_ID, expectedTaxMinor, externalReference: '', taxKind: 'pit_business_a', status: 'processing',
    payload: { aggOrgId: 'TEST-ORG', accountId: 'TEST-ACCOUNT', skssqq: '20260101', skssqz: '20260930',
      yjns: { yjnssb: { zsfs: '1', tzzxxlb: [{ ...PERSON }] } } } };
}
function pitRow(overrides: Record<string, unknown> = {}) {
  return { ...PERSON, sbztbj: '6', fkztbj: '2', ybtse: '123.45', sbzt: '申报成功未缴款',
    fknr: JSON.stringify({ sblsh: 'TEST-DECLARATION-REF', sbxh: 'TEST-DECLARATION-ID', clzt: 'Y' }), ...overrides };
}
function pitRaw(rows: unknown[] = [pitRow()], result: Record<string, unknown> = {}) {
  return { code: '2000', success: true, reqId: 'TEST-DECLARATION-QUERY', data: { result: {
    taskId: TASK_ID, taskStatus: '3', code: '2000', bbmc: '1', taskTypeCode: 'gs-scjy-sbsjbs', sbqklb: rows, ...result,
  } } };
}
function paymentRaw(overrides: Record<string, unknown> = {}) {
  return { code: '2000', success: true, reqId: 'TEST-PAYMENT-QUERY', data: [{ ...PERSON, jkzt: 0, sbzt: '7',
    kkfhlb: [{ kkfhDm: '000', kkfhmc: '缴款成功', sjse: '123.45' }], ...overrides }] };
}

test('only the implemented QXY business protocol can be constructed and unavailable authentication sends nothing', async () => {
  assert.deepEqual(SUPPORTED_TAX_PROVIDERS, ['qixiangyun']);
  const requests: string[] = [];
  const transport = { async request(operation: string) { requests.push(operation); assert.fail('no business request expected'); } };
  for (const providerId of ['shanxi_official', '__proto__', 'constructor', '', null]) {
    assert.throws(() => createTaxProvider(CONFIG, { providerId, transport }), { code: 'UNSUPPORTED_PROVIDER' });
  }
  const provider = createTaxProvider(CONFIG, { transport, now: () => AT });
  assert.equal(provider.id, 'qixiangyun');
  await assert.rejects(provider.authenticate(), { code: 'AUTH_DIAGNOSTIC_UNAVAILABLE' });
  assert.deepEqual(requests, []);
});

test('the business adapter preserves the exact submission bytes and independently verifies declaration and payment replies', async () => {
  const target = job(), declaration = pitRaw(), payment = paymentRaw();
  const wire = clientWith([
    login(),
    call => {
      assert.equal(call.url, API + '/v2/scjy/report/send');
      assert.equal(call.init.body, JSON.stringify(target.payload));
      return ok({ taskId: TASK_ID });
    },
    call => {
      assert.equal(call.url, API + '/v2/scjy/report/getFeedback');
      assert.deepEqual(call.json, { aggOrgId: 'TEST-ORG', accountId: 'TEST-ACCOUNT', taskId: TASK_ID });
      return response(declaration);
    },
    call => {
      assert.equal(call.url, API + '/v2/scjy/payment/checkStatus');
      assert.deepEqual(call.json, { aggOrgId: 'TEST-ORG', accountId: 'TEST-ACCOUNT', skssqq: '20260101', skssqz: '20260930', bbmc: '1' });
      return response(payment);
    },
  ]);
  const provider = createTaxProvider({ ...CONFIG, tenantId: 'TEST-ORG', accountId: 'TEST-ACCOUNT' }, { transport: wire.client, now: () => AT });
  const accepted = await provider.submitDeclaration(target);
  assert.deepEqual(provider.parseAcceptance(accepted), { taskId: TASK_ID, requestId: 'TEST-REQ' });
  assert.equal(accepted.data.taskId, TASK_ID);
  const feedback = await provider.declarationFeedback(target);
  assert.equal(feedback.outcome, 'payment_due'); assert.equal(feedback.dueMinor, 12345);
  assert.deepEqual(feedback.raw, declaration);
  const queried = await provider.paymentFeedback({ ...target, externalReference: feedback.reference });
  assert.equal(queried.feedback.outcome, 'paid'); assert.equal(queried.feedback.paidMinor, 12345);
  assert.deepEqual(queried.raw, payment); assert.deepEqual(queried.feedback.raw, payment);
  assert.equal(wire.calls.filter(call => call.url.endsWith('/report/send')).length, 1);
  wire.assertConsumed();
});

test('QXY signature matches the published hexadecimal-MD5-to-Base64 vector exactly', () => {
  // Published verification vector, not account credentials:
  // https://s.apifox.cn/apidoc/docs-site/2393904/doc-2182015
  const body = '{"nsrsbh":"915211111111111111"}';
  const accessToken = 'eyJhbGciOiJIUzUxMiJ9.eyJzdWIiOiJbLTEsLTEsLTEsMTAwLFwiXCIsMTAwMDEwMDEsbnVsbCxcIlwiLC0xXSIsImV4cCI6MTU4Mjg4Mjg0NSwiaWF0IjoxNTgxNTg2ODQ1fQ.T4GTFFzf6xD2n1rrCFVu88dQA8ipEobX2_i-Ub7qvIkxrTScmUm_113r1VEsTGhysA-jLFVwFWOtRqEaWvIvVA';
  const input = { body, timestamp: '1581588537349', accessToken, appKey: '1000xxxx', appSecret: '9r27FCIHtmIAUBoNjA5Z5hq2vTCEfAL82YzrnV4vdlhpXAp2' };
  assert.equal(md5(body), '4e7f9b81e299ad014cfbc6949c3f4e04');
  assert.equal(signRequest(input), 'API-SV1:1000xxxx:YTQxY2M2NzlkM2MyMzAzOTMzZDBhY2IwMDJjMThiMTQ=');
  assert.equal(Buffer.from(signRequest(input).split(':')[2], 'base64').toString('utf8'), 'a41cc679d3c2303933d0acb002c18b14');
  assert.notEqual(signRequest({ ...input, body: `${body}\n` }), signRequest(input), 'body bytes, including whitespace, are signed');
});

test('QXY OAuth sends a hashed secret and business headers sign the exact UTF-8 body', async () => {
  const payload = { aggOrgId: 'TEST-ORG', note: '中文与空格 应原样签名' };
  const wire = clientWith([
    call => {
      assert.equal(call.url, API + OAUTH);
      assert.deepEqual(call.json, { grant_type: 'client_credentials', client_appkey: CONFIG.appKey,
        client_secret: createHash('md5').update(CONFIG.appSecret).digest('hex') });
      assert.equal(new Headers(call.init.headers).get('access_token'), null);
      assert.ok(!(call.init.body as string).includes(CONFIG.appSecret));
      return login();
    },
    call => {
      assert.equal(call.url, API + '/v2/scjy/basic/getEnterpriseAndInvestorInfo');
      assert.equal(call.init.body, JSON.stringify(payload));
      const headers = new Headers(call.init.headers), bodyDigest = createHash('md5').update(call.init.body as string, 'utf8').digest('hex');
      const signatureDigest = createHash('md5').update(`POST_${bodyDigest}_${AT.getTime()}_TEST-ACCESS-TOKEN_${CONFIG.appSecret}`, 'utf8').digest('hex');
      assert.equal(headers.get('req_date'), String(AT.getTime()));
      assert.equal(headers.get('access_token'), 'TEST-ACCESS-TOKEN');
      assert.equal(headers.get('req_sign'), `API-SV1:${CONFIG.appKey}:${Buffer.from(signatureDigest, 'utf8').toString('base64')}`);
      return ok({ zsfs: '查账征收' });
    },
  ]);
  assert.equal((await wire.client.request('pitIdentity', payload)).data.zsfs, '查账征收');
  wire.assertConsumed();
});

test('concurrent requests share one pending OAuth login and reuse the cached token', async () => {
  let release!: (value: Response) => void;
  const heldLogin = new Promise<Response>(resolve => { release = resolve; });
  const wire = clientWith([() => heldLogin, ok({ n: 1 }), ok({ n: 2 }), ok({ n: 3 })]);
  const first = wire.client.request('pitIdentity', { aggOrgId: 'TEST-ORG' });
  const second = wire.client.request('pitIdentity', { aggOrgId: 'TEST-ORG' });
  assert.equal(wire.calls.length, 1, 'only one authentication request may be in flight');
  release(login('TEST-SHARED-TOKEN'));
  await Promise.all([first, second]);
  await wire.client.request('pitIdentity', { aggOrgId: 'TEST-ORG' });
  assert.equal(wire.calls.filter(call => call.url.endsWith(OAUTH)).length, 1);
  for (const call of wire.calls.slice(1)) assert.equal(new Headers(call.init.headers).get('access_token'), 'TEST-SHARED-TOKEN');
  wire.assertConsumed();
});

test('standalone authentication diagnostics never expose a token or invoke a tax operation', async () => {
  const wire = clientWith([login('TEST-DIAGNOSTIC-ACCESS')]);
  const result = await wire.client.authenticate();
  assert.equal(result.authenticated, true); assert.equal(result.requestId, 'TEST-REQ');
  assert.equal(result.expiresAt, '2026-12-09T05:00:00.000Z');
  assert.deepEqual(await wire.client.authenticate(), result);
  assert.deepEqual(wire.calls.map(c => c.url), [API + OAUTH]);
  for (const secret of ['TEST-DIAGNOSTIC-ACCESS', CONFIG.appKey, CONFIG.appSecret]) assert.ok(!JSON.stringify(result).includes(secret));
  wire.assertConsumed();
});

test('a provider client fixes its startup identity and requires restart after credential, environment or URL changes', async t => {
  const changes = [
    { appKey: 'OTHER-TEST-APP' }, { appSecret: 'ROTATED-TEST-SECRET' },
    { environment: 'sandbox', baseUrl: 'https://sandbox-api.qixiangyun.com' },
    { baseUrl: 'https://unverified.invalid' },
  ];
  for (const change of changes) await t.test(Object.keys(change).join('/'), async () => {
    const config = { ...CONFIG }, wire = scripted([login()]);
    const client = createQixiangyunClient(config, { fetchImpl: wire.fetchImpl, now: () => AT.getTime() });
    await client.authenticate();
    Object.assign(config, change);
    await assert.rejects(client.authenticate(), matchesError('CONFIGURATION_CHANGED', 'rejected'));
    await assert.rejects(client.request('pitIdentity', {}), matchesError('CONFIGURATION_CHANGED', 'rejected'));
    await assert.rejects(client.request('pitSubmit', {}), matchesError('CONFIGURATION_CHANGED', 'rejected'));
    assert.equal(wire.calls.length, 1, 'old authentication must not verify a new configuration or transmit to its URL');
    wire.assertConsumed();
  });
});

test('a late OAuth response cannot authenticate a changed identity or replace a rebuilt client token', async () => {
  const held = deferred<Response>(), config = { ...CONFIG };
  const oldWire = scripted([() => held.promise]);
  const oldClient = createQixiangyunClient(config, { fetchImpl: oldWire.fetchImpl, now: () => AT.getTime() });
  const stale = assert.rejects(oldClient.authenticate(), matchesError('CONFIGURATION_CHANGED', 'rejected'));
  config.appKey = 'NEW-TEST-APPLICATION'; config.appSecret = 'NEW-TEST-SECRET';
  const nextWire = scripted([
    call => {
      assert.equal(call.json.client_appkey, 'NEW-TEST-APPLICATION');
      assert.equal(call.json.client_secret, md5('NEW-TEST-SECRET'));
      return response({ code: '2000', success: true, reqId: 'NEW-AUTH-REQUEST', data: { access_token: 'NEW-APP-TOKEN', expires_in: 7200 } });
    },
    call => {
      const headers = new Headers(call.init.headers);
      assert.equal(headers.get('access_token'), 'NEW-APP-TOKEN');
      assert.equal(headers.get('req_sign'), signRequest({ body: call.init.body, timestamp: String(AT.getTime()), accessToken: 'NEW-APP-TOKEN', appKey: config.appKey, appSecret: config.appSecret }));
      return ok();
    },
  ]);
  const rebuilt = createQixiangyunClient(config, { fetchImpl: nextWire.fetchImpl, now: () => AT.getTime() });
  const current = await rebuilt.authenticate();
  assert.equal(current.requestId, 'NEW-AUTH-REQUEST');
  held.resolve(response({ code: '2000', success: true, reqId: 'OLD-AUTH-REQUEST', data: { access_token: 'OLD-APP-TOKEN', expires_in: 7200 } }));
  await stale;
  await assert.rejects(oldClient.authenticate(), matchesError('CONFIGURATION_CHANGED', 'rejected'));
  assert.equal((await rebuilt.authenticate()).requestId, 'NEW-AUTH-REQUEST');
  await rebuilt.request('pitIdentity', {});
  assert.equal(oldWire.calls.length, 1); oldWire.assertConsumed(); nextWire.assertConsumed();
});

test('explicit token invalidation prevents late OAuth from overwriting or clearing a newer pending login', async t => {
  for (const order of ['old-first', 'new-first']) await t.test(order, async () => {
    const old = deferred<Response>(), current = deferred<Response>();
    const wire = clientWith([() => old.promise, () => current.promise, call => {
      assert.equal(new Headers(call.init.headers).get('access_token'), 'CURRENT-TOKEN');
      return ok();
    }]);
    const stale = assert.rejects(wire.client.authenticate(), matchesError('AUTHENTICATION_STALE', 'rejected'));
    wire.client.clearToken();
    const fresh = wire.client.authenticate();
    assert.equal(wire.calls.length, 2);
    const currentResponse = response({ code: '2000', success: true, reqId: 'CURRENT-AUTH-REQUEST', data: { access_token: 'CURRENT-TOKEN', expires_in: 7200 } });
    if (order === 'new-first') {
      current.resolve(currentResponse);
      assert.equal((await fresh).requestId, 'CURRENT-AUTH-REQUEST');
    }
    old.resolve(login('DISCARDED-TOKEN'));
    await stale;
    const shared = wire.client.authenticate();
    assert.equal(wire.calls.length, 2, 'finishing the obsolete promise must not clear a newer in-flight login');
    if (order === 'old-first') current.resolve(currentResponse);
    const results = await Promise.all([fresh, shared]);
    assert.ok(results.every(result => result.requestId === 'CURRENT-AUTH-REQUEST'));
    await wire.client.request('pitIdentity', {});
    assert.equal(wire.calls.filter(call => call.url.endsWith(OAUTH)).length, 2);
    wire.assertConsumed();
  });
});

test('configuration drift after a declaration was sent preserves unknown acceptance without replaying the write', async () => {
  const sent = deferred<void>(), held = deferred<Response>(), config = { ...CONFIG };
  const wire = scripted([login(), call => {
    assert.equal(call.url, API + '/v2/scjy/report/send');
    sent.resolve(); return held.promise;
  }]);
  const client = createQixiangyunClient(config, { fetchImpl: wire.fetchImpl, now: () => AT.getTime() });
  const result = assert.rejects(client.request('pitSubmit', { aggOrgId: 'TEST-ORIGINAL-SUBJECT' }), matchesError('CONFIGURATION_CHANGED', 'unknown'));
  await sent.promise;
  config.appSecret = 'ROTATED-WHILE-WRITE-PENDING';
  held.resolve(ok({ taskId: TASK_ID }));
  await result;
  assert.equal(wire.calls.filter(call => call.url.endsWith('/report/send')).length, 1);
  await assert.rejects(client.authenticate(), matchesError('CONFIGURATION_CHANGED', 'rejected'));
  assert.equal(wire.calls.length, 2); wire.assertConsumed();
});

test('a business request snapshots its exact payload before awaiting application authentication', async () => {
  const held = deferred<Response>(), payload = { aggOrgId: 'ORIGINAL-SUBJECT', value: 'original' };
  const wire = clientWith([() => held.promise, call => {
    assert.deepEqual(call.json, { aggOrgId: 'ORIGINAL-SUBJECT', value: 'original' });
    return ok({ taskId: TASK_ID });
  }]);
  const pending = wire.client.request('pitSubmit', payload);
  payload.aggOrgId = 'CHANGED-SUBJECT'; payload.value = 'changed';
  held.resolve(login());
  assert.equal((await pending).data.taskId, TASK_ID);
  wire.assertConsumed();
});

test('VAT version query preserves int64 tenant/task IDs and rejects unknown old-version inference', async () => {
  const tenantId = '1000000000000001999';
  const wire = clientWith([login(), new Response(`{"code":"2000","success":true,"reqId":"VERSION-REQ","data":{"aggOrgId":${tenantId},"taskId":${TASK_ID},"serviceCode":"vat-version-upgrade","businessStatus":3,"code":"2000","result":{"isNewVat":"Y","upgradeDate":"2026-09"}}}`)], { appKey: '1000' });
  const raw = await wire.client.request('vatVersionGet', { aggOrgId: tenantId, taskId: TASK_ID });
  assert.equal(raw.data.aggOrgId, tenantId); assert.equal(raw.data.taskId, TASK_ID);
  assert.equal(wire.calls[1].url, API + '/v2/tax/qys/vatVersionUpgradeResult');
  assert.equal(parseVatVersion(raw, { tenantId, taskId: TASK_ID }).upgradeMonth, '2026-09');
  for (const unknown of ['N', '', null, false, 0]) assert.throws(() => parseVatVersion({ ...raw, data: { ...raw.data, result: { isNewVat: unknown, upgradeDate: '2026-09' } } }, { tenantId, taskId: TASK_ID }), { code: 'VAT_VERSION_UNKNOWN' });
  assert.throws(() => parseVatVersion(raw, { tenantId: 'OTHER', taskId: TASK_ID }), { code: 'VAT_VERSION_BINDING' });
  assert.throws(() => parseVatVersion(raw, { tenantId, taskId: 'OTHER' }), { code: 'VAT_VERSION_BINDING' });
  wire.assertConsumed();
});

test('the paid PIT certificate operation uses its verified path and never calls the bank-voucher or payment operation', async () => {
  const wire = clientWith([login(), ok({ yjns: [] })]);
  await wire.client.request('pitTaxCertificate', { aggOrgId: 'TEST-ORG', accountId: 'TEST-ACCOUNT', skssqq: '20260101', skssqz: '20261130' });
  assert.equal(wire.calls[1].url, API + '/v2/scjy/payment/getWithheldVoucher');
  await assert.rejects(wire.client.request('withholdingVoucher', {}), matchesError('UNSUPPORTED_OPERATION'));
  assert.equal(wire.calls.length, 2); wire.assertConsumed();
});

test('actual token expiry triggers a new login without replaying prior operations', async () => {
  let clock = AT.getTime();
  const wire = clientWith([login('TOKEN-FIRST', 120), ok(), ok(), login('TOKEN-SECOND', 120), ok()], {}, { now: () => clock });
  await wire.client.request('pitIdentity', {});
  clock += 30000;
  await wire.client.request('pitIdentity', {});
  clock += 100000;
  await wire.client.request('pitIdentity', {});
  assert.equal(wire.calls.filter(call => call.url.endsWith(OAUTH)).length, 2);
  assert.equal(new Headers(wire.calls.at(-1)!.init.headers).get('access_token'), 'TOKEN-SECOND');
  wire.assertConsumed();
});

test('HTTP-200 authentication business errors invalidate the token for the next request', async t => {
  for (const code of ['40100', '40101', '40102']) await t.test(code, async () => {
    const wire = clientWith([login('OLD-TOKEN'), response({ code, success: false, message: '令牌过期' }), login('NEW-TOKEN'), ok()]);
    await assert.rejects(wire.client.request('pitIdentity', {}), matchesError(`QXY_${code}`, 'rejected'));
    assert.equal(wire.calls.length, 2, 'failed requests are not silently replayed');
    await wire.client.request('pitIdentity', {});
    assert.equal(new Headers(wire.calls[3].init.headers).get('access_token'), 'NEW-TOKEN');
    wire.assertConsumed();
  });
});

test('HTTP 401 clears the cache and a failed OAuth promise does not poison subsequent requests', async () => {
  const wire = clientWith([login('OLD-TOKEN'), response({ message: 'expired' }, 401),
    response({ code: '40100', success: false }), login('NEW-TOKEN'), ok()]);
  await assert.rejects(wire.client.request('pitIdentity', {}), matchesError('HTTP_401', 'rejected'));
  await assert.rejects(wire.client.request('pitIdentity', {}), matchesError('QXY_40100', 'rejected'));
  await wire.client.request('pitIdentity', {});
  assert.equal(wire.calls.filter(call => call.url.endsWith(OAUTH)).length, 3);
  wire.assertConsumed();
});

test('a true success flag cannot override PARAMETER_ERROR; a success code requires success=true', async () => {
  const wire = clientWith([login(), response({ code: 'PARAMETER_ERROR', success: true, reqId: 'PARAM-REQ', message: '缺少企业' }),
    response({ code: '2000', success: false }), response({ code: '2000' }), ok({}, 'SUCCESS')]);
  await assert.rejects(wire.client.request('vatSubmit', {}), error => {
    matchesError('QXY_PARAMETER_ERROR', 'rejected')(error); assert.equal(error.requestId, 'PARAM-REQ'); return true;
  });
  await assert.rejects(wire.client.request('pitIdentity', {}), matchesError('QXY_2000', 'rejected'));
  await assert.rejects(wire.client.request('pitIdentity', {}), matchesError('QXY_2000', 'rejected'));
  assert.equal((await wire.client.request('orgQuery', {})).code, 'SUCCESS', 'enterprise SUCCESS is a documented code');
  wire.assertConsumed();
});

test('mutation backend/unknown codes preserve uncertain acceptance and never auto-retry', async t => {
  for (const code of ['504001', '505002', 'UNRECOGNIZED', '2002', '4302']) await t.test(code, async () => {
    const wire = clientWith([login(), response({ code, success: false, reqId: `REQ-${code}`, message: '需要核实原始申报' })]);
    await assert.rejects(wire.client.request('vatSubmit', {}), error => {
      matchesError(`QXY_${code}`, 'unknown')(error); assert.equal(error.requestId, `REQ-${code}`); return true;
    });
    assert.equal(wire.calls.length, 2); wire.assertConsumed();
  });
});

test('mutation timeout and HTTP server errors cannot be treated as definitive rejection', async t => {
  for (const failure of ['timeout', 'http503']) await t.test(failure, async () => {
    const wire = clientWith([login(), failure === 'timeout' ? () => { throw new DOMException('fixture timeout', 'TimeoutError'); } : response({}, 503)]);
    await assert.rejects(wire.client.request('pitSubmit', {}), matchesError(failure === 'timeout' ? 'TRANSPORT_UNKNOWN' : 'HTTP_503', 'unknown'));
    assert.equal(wire.calls.length, 2); wire.assertConsumed();
  });
});

test('PIT-only sandbox rejects VAT before authentication and uses its own gateway for PIT', async () => {
  const wire = clientWith([login(), ok()], { environment: 'sandbox', baseUrl: 'https://sandbox-api.qixiangyun.com' });
  await assert.rejects(wire.client.request('vatSubmit', {}), matchesError('SANDBOX_PRODUCT_MISMATCH', 'rejected'));
  assert.equal(wire.calls.length, 0);
  await wire.client.request('pitIdentity', {});
  assert.ok(wire.calls.every(call => call.url.startsWith('https://sandbox-api.qixiangyun.com/')));
  wire.assertConsumed();
});

test('unconfigured credentials, arbitrary operations and unverified hosts never make network calls', async () => {
  const wire = clientWith([], { appSecret: '' });
  await assert.rejects(wire.client.request('pitSubmit', {}), matchesError('NOT_CONFIGURED', 'rejected'));
  await assert.rejects(wire.client.request('https://attacker.invalid/submit', {}), matchesError('UNSUPPORTED_OPERATION', 'rejected'));
  assert.equal(wire.calls.length, 0);
  assert.throws(() => createQixiangyunClient({ ...CONFIG, baseUrl: 'https://attacker.invalid' }, { fetchImpl: wire.fetchImpl }), /地址/);
  assert.throws(() => createQixiangyunClient({ ...CONFIG, environment: 'sandbox' }, { fetchImpl: wire.fetchImpl }), /环境/);
});

test('an OAuth success envelope without an access token never proceeds to business requests', async () => {
  const wire = clientWith([ok({ error_msg: '应用密钥无效' })]);
  await assert.rejects(wire.client.request('pitSubmit', {}), matchesError('TOKEN_MISSING', 'rejected'));
  assert.equal(wire.calls.length, 1); wire.assertConsumed();
});

test('oversized or malformed provider responses fail closed and writes remain unknown', async t => {
  for (const kind of ['oversized', 'invalid-json', 'wrong-envelope']) await t.test(kind, async () => {
    const oversized = () => response({ code: '2000', success: true, data: { text: 'x'.repeat(4 * 1024 * 1024) } });
    const wire = clientWith([login(), kind === 'oversized' ? oversized() : kind === 'invalid-json' ? new Response('{broken') : response([])]);
    await assert.rejects(wire.client.request('pitSubmit', {}), matchesError('INVALID_RESPONSE', 'unknown'));
    assert.equal(wire.calls.length, 2); wire.assertConsumed();
  });
});

test('wire-level int64 task IDs survive acceptance, feedback and the exact subsequent query', async () => {
  // Write the integer token directly: JSON.stringify(Number(TASK_ID)) would
  // already have destroyed the last digits before this transport test began.
  const acceptance = new Response(`{"code":"2000","success":true,"data":{"taskId":${TASK_ID}}}`);
  const feedback = new Response(JSON.stringify(pitRaw()).replace(`"taskId":"${TASK_ID}"`, `"taskId":${TASK_ID}`));
  const wire = clientWith([login(), acceptance, call => {
    assert.equal(call.json.taskId, TASK_ID);
    assert.equal(typeof call.json.taskId, 'string');
    return feedback;
  }]);
  const accepted = await wire.client.request('pitSubmit', {});
  assert.equal(accepted.data.taskId, TASK_ID);
  const taskId = taskIdFromAcceptance(accepted);
  const raw = await wire.client.request('pitFeedback', { taskId });
  assert.equal(raw.data.result.taskId, TASK_ID);
  assert.equal(raw.data.result.sbqklb[0].ybtse, '123.45');
  assert.equal(parsePitFeedback(raw, job(), AT).outcome, 'payment_due');
  assert.equal(wire.calls.filter(call => call.url === API + '/v2/scjy/report/send').length, 1);
  wire.assertConsumed();
});

test('redirect errors are never followed or retried with credentials', async () => {
  const wire = clientWith([login(), call => {
    assert.equal(call.init.redirect, 'error');
    throw new TypeError('fixture: redirect mode is error');
  }]);
  await assert.rejects(wire.client.request('pitSubmit', {}), matchesError('TRANSPORT_UNKNOWN', 'unknown'));
  assert.equal(wire.calls.length, 2); assert.ok(wire.calls.every(call => call.url.startsWith(API + '/'))); wire.assertConsumed();
});

test('provider result and error diagnostics redact secret values and credential keys', async () => {
  const hash = createHash('md5').update(CONFIG.appSecret).digest('hex');
  const wire = clientWith([login(), ok({ note: `${CONFIG.appSecret}|${hash}|TEST-ACCESS-TOKEN`, nested: { password: 'not-for-the-browser', access_token: 'another-token' } }),
    response({ code: 'PARAMETER_ERROR', success: true, message: `${CONFIG.appSecret}|${hash}|TEST-ACCESS-TOKEN` })]);
  const result = await wire.client.request('pitIdentity', {});
  assert.deepEqual(result.data, { note: '[REDACTED]|[REDACTED]|[REDACTED]', nested: { password: '[REDACTED]', access_token: '[REDACTED]' } });
  await assert.rejects(wire.client.request('pitSubmit', {}), error => {
    assert.equal(error.message, '[REDACTED]|[REDACTED]|[REDACTED]'); return true;
  });
  wire.assertConsumed();
});

test('invalidating an expired token does not reveal it through the error request identifier', async () => {
  const wire = clientWith([login('TOKEN-MUST-BE-REDACTED'), response({ code: '40101', success: false,
    reqId: `TOKEN-MUST-BE-REDACTED|${CONFIG.appSecret}`, message: 'expired' })]);
  await assert.rejects(wire.client.request('pitIdentity', {}), error => {
    matchesError('QXY_40101', 'rejected')(error);
    assert.equal(error.requestId, '[REDACTED]|[REDACTED]'); return true;
  });
  wire.assertConsumed();
});

test('PIT matches the exact investor, task and expected amount before recognizing tax-bureau success', () => {
  const target = job();
  const accepted = parsePitFeedback(pitRaw(), target, AT);
  assert.equal(accepted.outcome, 'payment_due'); assert.equal(accepted.dueMinor, 12345);
  assert.equal(accepted.reference, 'TEST-DECLARATION-REF'); assert.equal(accepted.taskId, TASK_ID);
  assert.equal(accepted.receivedAt, AT.toISOString());
  for (const change of [{ xm: '另一经营者' }, { zzlx: '护照' }, { zzhm: 'TEST-INVESTOR-002' }]) {
    assert.equal(parsePitFeedback(pitRaw([pitRow(change)]), target, AT).outcome, 'unknown');
  }
  assert.equal(parsePitFeedback(pitRaw(undefined, { taskId: 'ANOTHER-TASK' }), target, AT).outcome, 'unknown');
});

test('PIT rejects whole-task success for missing, duplicate or mixed-investor results', () => {
  const target = job();
  const cases = [[], [pitRow(), pitRow()], [pitRow(), pitRow({ zzhm: 'ANOTHER-INVESTOR', sbztbj: '3', fkztbj: '4' })]];
  for (const rows of cases) assert.equal(parsePitFeedback(pitRaw(rows), target, AT).outcome, 'unknown');
  assert.equal(parsePitFeedback(pitRaw(undefined, { sbqklb: undefined }), target, AT).outcome, 'unknown');
  const multiple = job(); multiple.payload.yjns.yjnssb.tzzxxlb.push({ ...PERSON, zzhm: 'SECOND-INVESTOR' });
  assert.equal(parsePitFeedback(pitRaw(), multiple, AT).outcome, 'unknown');
});

test('PIT missing, mixed or unknown filing/feedback states cannot become success', () => {
  for (const fields of [
    { sbztbj: undefined }, { fkztbj: undefined }, { sbztbj: '5', fkztbj: '2' },
    { sbztbj: '6', fkztbj: '1' }, { sbztbj: '7', fkztbj: '2' }, { sbztbj: 'NEW', fkztbj: '1' },
  ]) assert.equal(parsePitFeedback(pitRaw([pitRow(fields)]), job(), AT).outcome, 'unknown');
  assert.equal(parsePitFeedback(pitRaw(undefined, { taskStatus: undefined }), job(), AT).outcome, 'unknown');
  assert.equal(parsePitFeedback(pitRaw(undefined, { taskStatus: 'UNRECOGNIZED' }), job(), AT).outcome, 'unknown');
  assert.equal(parsePitFeedback({ code: '2000', success: true, data: {} }, job(), AT).outcome, 'unknown');
});

test('PIT amount mismatches, precision errors and missing receipts stay unresolved', () => {
  for (const ybtse of ['123.44', '123.46', undefined, null, '123.456', '-123.45', 'NaN']) {
    assert.equal(parsePitFeedback(pitRaw([pitRow({ ybtse })]), job(), AT).outcome, 'unknown');
  }
  for (const fknr of [undefined, '', 'invalid-json', '{}', []]) {
    assert.equal(parsePitFeedback(pitRaw([pitRow({ fknr })]), job(), AT).outcome, 'unknown');
  }
  for (const reference of [true, {}, ['TEST-REF'], 1.5, -1, Number.MAX_SAFE_INTEGER + 1, '   ', 'x'.repeat(501)]) {
    const raw = pitRaw([pitRow({ fknr: JSON.stringify({ sblsh: reference }) })]);
    assert.equal(parsePitFeedback(raw, job(), AT).outcome, 'unknown');
  }
  assert.equal(parsePitFeedback(pitRaw([pitRow({ fknr: { sbxh: 'TEST-FALLBACK-REF' } })]), job(), AT).reference, 'TEST-FALLBACK-REF');
});

test('zero PIT is complete only with explicit no-payment state and a matching zero amount', () => {
  const raw = pitRaw([pitRow({ sbztbj: '5', fkztbj: '1', ybtse: '0.00' })]);
  const done = parsePitFeedback(raw, job(0), AT);
  assert.equal(done.outcome, 'succeeded'); assert.equal(done.noPaymentRequired, true); assert.equal(done.dueMinor, 0);
  assert.equal(parsePitFeedback(raw, job(1), AT).outcome, 'unknown');
  const dueZero = parsePitFeedback(pitRaw([pitRow({ ybtse: '0.00' })]), job(0), AT);
  assert.equal(dueZero.outcome, 'payment_due'); assert.notEqual(dueZero.noPaymentRequired, true);
});

test('PIT only classifies the explicit paired failure codes as a rejected declaration', () => {
  const failed = parsePitFeedback(pitRaw([pitRow({ sbztbj: '3', fkztbj: '4', fknr: undefined, ybtse: undefined, fkzt: '明确申报失败' })]), job(), AT);
  assert.equal(failed.outcome, 'rejected'); assert.equal(failed.message, '明确申报失败');
  assert.equal(parsePitFeedback(pitRaw([pitRow({ sbztbj: '3', fkztbj: '2' })]), job(), AT).outcome, 'unknown');
});

test('PIT reported paid status still requires an independent matching payment query', () => {
  const target = job();
  const filing = parsePitFeedback(pitRaw([pitRow({ sbztbj: '7', fkztbj: '5' })]), target, AT);
  assert.equal(filing.outcome, 'succeeded'); assert.equal(filing.noPaymentRequired, false); assert.equal(filing.paidMinor, undefined);
  const verified = { ...target, externalReference: filing.reference };
  const paid = parsePitPayment(paymentRaw(), verified, AT);
  assert.equal(paid.outcome, 'paid'); assert.equal(paid.paidMinor, 12345);
  assert.equal(paid.reference, filing.reference); assert.equal(paid.paymentReference, 'QXY-QUERY:TEST-PAYMENT-QUERY');
  assert.match(paid.message, /不是银行流水号/);
});

test('PIT payment verification requires exact identity, all-success payment items and actual matching amounts', () => {
  const target = { ...job(), externalReference: 'TEST-DECLARATION-REF' };
  for (const overrides of [
    { xm: '另一经营者' }, { zzlx: '护照' }, { zzhm: 'ANOTHER' }, { sbzt: '6' }, { sbzt: undefined },
    { kkfhlb: [] }, { kkfhlb: undefined },
    { kkfhlb: [{ kkfhDm: 'FAILED', sjse: '123.45' }] },
    { kkfhlb: [{ kkfhDm: '000' }] },
    { kkfhlb: [{ kkfhDm: '000', sjse: '123.46' }] },
    { kkfhlb: [{ kkfhDm: '000', sjse: '123.44' }] },
    { kkfhlb: [{ kkfhDm: '000', sjse: '-123.45' }] },
    { kkfhlb: [{ kkfhDm: '000', sjse: '123.456' }] },
    { kkfhlb: [{ kkfhDm: '000', sjse: '100.00' }, { kkfhDm: 'FAILED', sjse: '23.45' }] },
  ]) assert.equal(parsePitPayment(paymentRaw(overrides), target, AT).outcome, 'unknown');
  const extraPerson = paymentRaw(); extraPerson.data.push({ ...extraPerson.data[0], zzhm: 'OTHER' });
  assert.equal(parsePitPayment(extraPerson, target, AT).outcome, 'unknown');
  const sum = parsePitPayment(paymentRaw({ kkfhlb: [{ kkfhDm: '000', sjse: '100.00' }, { kkfhDm: '000', sjse: '23.45' }] }), target, AT);
  assert.equal(sum.outcome, 'paid'); assert.equal(sum.paidMinor, 12345);
});

test('PIT payment evidence needs the known declaration reference and provider query identifier', () => {
  assert.equal(parsePitPayment(paymentRaw(), job(), AT).outcome, 'unknown');
  const raw = paymentRaw(); delete raw.reqId;
  assert.equal(parsePitPayment(raw, { ...job(), externalReference: 'TEST-DECLARATION-REF' }, AT).outcome, 'unknown');
  for (const reqId of [true, {}, ['TEST-REQ'], 1.5, -1, Number.MAX_SAFE_INTEGER + 1, '   ', 'x'.repeat(501)]) {
    assert.equal(parsePitPayment({ ...paymentRaw(), reqId }, { ...job(), externalReference: 'TEST-DECLARATION-REF' }, AT).outcome, 'unknown');
  }
});

test('conflicting nested task codes cannot override the actual PIT result', () => {
  assert.equal(parsePitFeedback(pitRaw(undefined, { code: '4002' }), job(), AT).outcome, 'unknown');
  assert.equal(parsePitFeedback(pitRaw(undefined, { code: 'UNRECOGNIZED' }), job(), AT).outcome, 'unknown');
});

test('unsafe numeric task identifiers cannot match a rounded PIT task by accident', () => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  assert.equal(parsePitFeedback(pitRaw(undefined, { taskId: unsafe }), { ...job(), providerTaskId: String(unsafe) }, AT).outcome, 'unknown');
});

test('PIT feedback must carry its own valid task identifier before it can advance a task', () => {
  for (const taskId of [undefined, null, '', '   ', 0, -1, 1.5, false, {}, [TASK_ID], 'x'.repeat(201)]) {
    for (const taskStatus of ['1', '3']) {
      const raw = pitRaw(undefined, { taskId, taskStatus });
      const parsed = parsePitFeedback(raw, job(), AT);
      assert.equal(parsed.outcome, 'unknown');
      assert.equal(parsed.raw, raw);
      assert.equal(parsed.reference, undefined);
    }
  }
  assert.equal(parsePitFeedback(pitRaw(undefined, { taskId: 123 }), { ...job(), providerTaskId: '123' }, AT).outcome, 'payment_due');
});

test('VAT task/envelope success remains unknown until a verified return schema is implemented', () => {
  for (const raw of [
    { code: 'SUCCESS', success: true, data: { businessStatus: 3, detail: [{ code: '2000', status: 'SUCCESS' }] } },
    { code: '2000', success: true, data: { taskStatus: '3', status: 'STATE_SUCCESS', taxAmount: '0.00' } },
    { code: '2002', success: true, data: {} },
  ]) {
    const parsed = parseVatFeedback(raw, { ...job(0), taxKind: 'vat_small' }, AT);
    assert.equal(parsed.outcome, 'unknown'); assert.equal(parsed.noPaymentRequired, undefined);
    assert.equal(parsed.raw, raw); assert.match(parsed.message, /禁止重复提交/);
  }
});

test('acceptance preserves 64-bit string task IDs and refuses imprecise or guessed shapes', () => {
  assert.equal(taskIdFromAcceptance({ data: { taskId: TASK_ID } }), TASK_ID);
  assert.equal(taskIdFromAcceptance({ data: { taskId: Number.MAX_SAFE_INTEGER } }), String(Number.MAX_SAFE_INTEGER));
  for (const taskId of [Number.MAX_SAFE_INTEGER + 1, 0, -1, 1.5, NaN, Infinity, null, undefined, '', '   ', 'x'.repeat(201)]) {
    assert.throws(() => taskIdFromAcceptance({ data: { taskId } }), { code: 'ACCEPTANCE_SCHEMA_UNKNOWN' });
  }
  for (const raw of [{}, { taskId: TASK_ID }, { data: { taskIds: [TASK_ID] } }, { data: { result: { taskId: TASK_ID } } }]) {
    assert.throws(() => taskIdFromAcceptance(raw), { code: 'ACCEPTANCE_SCHEMA_UNKNOWN' });
  }
});
