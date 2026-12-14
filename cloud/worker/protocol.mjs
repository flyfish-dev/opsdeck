export const ORIGIN = 'https://sync.opsdeck.flyfish.group';
export const MAX_OBJECT_BYTES = 4 * 1024 * 1024 + 28;
export const MAX_SNAPSHOT_BYTES = 160 * 1024 * 1024;
export const MAX_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_SNAPSHOTS = 1000;
export const MAX_OBJECTS = 512000;
export const HEX32 = /^[0-9a-f]{32}$/;
export const HEX64 = /^[0-9a-f]{64}$/;
export const isId = value => typeof value === 'string' && HEX32.test(value);
export const isHash = value => typeof value === 'string' && HEX64.test(value);
const encoder = new TextEncoder();

export class CloudError extends Error {
  constructor(status, code, extra = {}) { super(code); this.status = status; this.code = code; this.extra = extra; }
}
export function requireValue(condition, status, code) {
  if (!condition) throw new CloudError(status, code);
}
export function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  } });
}
export function failure(error) {
  return error instanceof CloudError ? json({ code: error.code, ...error.extra }, error.status)
    : json({ code: 'STORAGE_UNAVAILABLE' }, 503);
}
export async function sha256(value) {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
}
export function equalHash(left, right) {
  if (!isHash(left) || !isHash(right)) return false;
  // workerd provides a native constant-time comparison. Never compare secret
  // hashes using a short-circuit string/Array comparison.
  return crypto.subtle.timingSafeEqual(encoder.encode(left), encoder.encode(right));
}
export function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
export function validateAllowlist(value) {
  requireValue(exactKeys(value, ['schema', 'vaults']) && value.schema === 1
    && value.vaults !== null && typeof value.vaults === 'object' && !Array.isArray(value.vaults), 503, 'CONFIGURATION_INVALID');
  requireValue(Object.keys(value.vaults).length <= 1000, 503, 'CONFIGURATION_INVALID');
  for (const [id, item] of Object.entries(value.vaults)) {
    requireValue(isId(id) && exactKeys(item, ['invitationHash', 'quotaBytes']) && isHash(item.invitationHash)
      && Number.isSafeInteger(item.quotaBytes) && item.quotaBytes >= 28 && item.quotaBytes <= MAX_QUOTA_BYTES,
    503, 'CONFIGURATION_INVALID');
  }
  return value.vaults;
}
export function route(request) {
  const url = new URL(request.url);
  requireValue(url.origin === ORIGIN && !url.username && !url.password && !url.hash, 404, 'NOT_FOUND');
  requireValue(!/[\\%\x00-\x20]/.test(url.pathname) && !url.pathname.includes('//'), 404, 'NOT_FOUND');
  if (url.pathname === '/v1/health') {
    requireValue(request.method === 'GET' && !url.search, 404, 'NOT_FOUND');
    return { health: true };
  }
  const match = /^\/v1\/vaults\/([0-9a-f]{32})\/(activate|head|objects\/([0-9a-f]{64})|snapshots(?:\/([0-9a-f]{32}))?)$/.exec(url.pathname);
  requireValue(match, 404, 'NOT_FOUND');
  const [, vaultId, resource, hash, snapshotId] = match;
  let cursor = null;
  if (resource === 'snapshots' && request.method === 'GET') {
    requireValue([...url.searchParams.keys()].every(key => key === 'cursor') && url.searchParams.getAll('cursor').length <= 1,
      400, 'INVALID_CURSOR');
    if (url.searchParams.has('cursor')) {
      cursor = url.searchParams.get('cursor');
      requireValue(/^[1-9][0-9]{0,15}$/.test(cursor) && Number.isSafeInteger(Number(cursor)), 400, 'INVALID_CURSOR');
    }
  } else requireValue(!url.search, 404, 'NOT_FOUND');
  const allowed = resource === 'activate' ? ['POST'] : resource === 'head' ? ['GET', 'POST']
    : hash ? ['PUT', 'GET'] : snapshotId ? ['GET'] : ['GET', 'POST'];
  requireValue(allowed.includes(request.method), 405, 'METHOD_NOT_ALLOWED');
  return { vaultId, resource, hash, snapshotId, cursor };
}
export async function readBytes(body, maximum, declaredLength = null) {
  requireValue(body, 400, 'BODY_REQUIRED');
  if (declaredLength !== null) requireValue(/^(?:0|[1-9][0-9]*)$/.test(declaredLength)
    && Number.isSafeInteger(Number(declaredLength)) && Number(declaredLength) <= maximum, 413, 'BODY_TOO_LARGE');
  const reader = body.getReader(), buffer = new Uint8Array(maximum);
  let length = 0, timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new CloudError(408, 'BODY_TIMEOUT')), 15000); });
  try {
    while (true) {
      const next = await Promise.race([reader.read(), timeout]);
      if (next.done) break;
      requireValue(length + next.value.byteLength <= maximum, 413, 'BODY_TOO_LARGE');
      buffer.set(next.value, length); length += next.value.byteLength;
    }
    requireValue(declaredLength === null || length === Number(declaredLength), 400, 'BODY_LENGTH_MISMATCH');
    return buffer.slice(0, length);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error instanceof CloudError ? error : new CloudError(400, 'BODY_TRUNCATED');
  } finally { clearTimeout(timer); reader.releaseLock(); }
}
export async function readJson(request, maximum = 65536) {
  requireValue(/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') || ''), 415, 'CONTENT_TYPE');
  const bytes = await readBytes(request.body, maximum, request.headers.get('content-length'));
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new CloudError(400, 'INVALID_JSON'); }
}
