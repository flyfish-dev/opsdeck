/** Read-only release API. The R2 writer lives in CI, never in this Worker. */
export const REPOSITORY = 'flyfish-dev/opsdeck';
export const METADATA_NAMES = ['RELEASE_MANIFEST.json', 'RELEASE_NOTES.md', 'SHA256SUMS.txt', 'BUILD_PROVENANCE.sigstore.json'];
export const PACKAGE_FORMATS = {
  windows: { msi: 'msi', setup: 'exe', standalone: 'exe', portable: 'zip', msix: 'msix' },
  macos: { dmg: 'dmg', app: 'zip' },
  linux: { deb: 'deb', rpm: 'rpm', appimage: 'AppImage', portable: 'tar.gz', standalone: 'bin' },
};
const ARCHITECTURES = ['x64', 'arm64'];
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const TAG = /^v[0-9][0-9A-Za-z.-]{0,119}$/;
const HASH = /^[0-9a-f]{64}$/;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const STREAM_BATCH_BYTES = 1024 * 1024;
const IMMUTABLE = 'public, max-age=31536000, immutable, no-transform';
const LATEST_CACHE = 'public, max-age=30, s-maxage=60, no-transform';
const OPTIONAL_NOT_RUN = { windows: ['windows-installers-runtime'], linux: ['rpm-runtime'], macos: [] };

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
function invariant(condition) { if (!condition) throw new HttpError(502, 'invalid_release_catalog'); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function validTag(value) { return typeof value === 'string' && TAG.test(value); }
function validSize(value, maximum = MAX_PACKAGE_BYTES) { return Number.isSafeInteger(value) && value > 0 && value <= maximum; }
function validDetail(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 4000 && !/[\x00-\x08\x0b-\x1f]/.test(value);
}
function catalogKey(tag) { return `catalog/releases/${tag}.json`; }
export function assetKey(asset) { return `objects/${asset.sha256}/${asset.name}`; }
function shaTag(digest) { return `"sha256-${digest}"`; }
async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The runtime accepts precisely the publisher's six-build, 24-package matrix. */
export function validateCatalog(catalog, expectedTag) {
  invariant(object(catalog) && catalog.schemaVersion === 1 && catalog.repository === REPOSITORY);
  invariant(validTag(catalog.tag) && (!expectedTag || catalog.tag === expectedTag));
  invariant(typeof catalog.version === 'string' && catalog.version.length < 100 && VERSION.test(catalog.version));
  invariant(catalog.channel === 'stable' || catalog.channel === 'preview');
  const prefix = `v${catalog.version}`;
  invariant(catalog.channel === 'stable' ? catalog.tag === prefix
    : catalog.tag.startsWith(`${prefix}-preview.`) && /^[1-9]\d*$/.test(catalog.tag.slice(prefix.length + 9)));
  invariant(typeof catalog.sourceCommit === 'string' && /^[0-9a-f]{40}$/.test(catalog.sourceCommit));
  invariant(typeof catalog.runId === 'string' && /^[1-9]\d*$/.test(catalog.runId));
  invariant(Number.isSafeInteger(catalog.releaseId) && catalog.releaseId > 0);
  invariant(typeof catalog.publishedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(catalog.publishedAt)
    && Number.isFinite(Date.parse(catalog.publishedAt)));
  invariant(catalog.releaseUrl === `https://github.com/${REPOSITORY}/releases/tag/${catalog.tag}`);
  invariant(catalog.buildUrl === `https://github.com/${REPOSITORY}/actions/runs/${catalog.runId}`);
  invariant(typeof catalog.notes === 'string' && catalog.notes.length > 0 && catalog.notes.length <= 1024 * 1024);
  invariant(Array.isArray(catalog.builds) && catalog.builds.length === 6);
  const scopes = new Set();
  for (const build of catalog.builds) {
    invariant(object(build) && Object.hasOwn(PACKAGE_FORMATS, build.platform) && ARCHITECTURES.includes(build.architecture));
    const scope = `${build.platform}/${build.architecture}`;
    invariant(!scopes.has(scope)); scopes.add(scope);
    const distribution = build.distribution;
    invariant(object(distribution) && Object.keys(distribution).sort().join(',') === 'notarization,notes,ready,signing'
      && typeof distribution.ready === 'boolean');
    invariant(['unsigned', 'self-signed', 'publisher-signed', 'mixed', 'not-applicable'].includes(distribution.signing));
    invariant(['notarized', 'not-notarized', 'not-applicable'].includes(distribution.notarization));
    invariant(build.platform === 'macos' ? distribution.notarization !== 'not-applicable' : distribution.notarization === 'not-applicable');
    invariant(build.platform === 'linux' || distribution.signing !== 'not-applicable');
    invariant(Array.isArray(distribution.notes) && distribution.notes.length <= 30 && distribution.notes.every(validDetail));
    invariant(catalog.channel !== 'stable' || distribution.ready === true);
    // Mirrors release_assets._checks: build and package-structure must pass.
    // The only accepted not-run entries are explicitly documented optional
    // acceptance checks, retained verbatim for the website to display.
    invariant(object(build.checks) && Object.keys(build.checks).length >= 2 && Object.keys(build.checks).length <= 100);
    invariant(build.checks.build?.status === 'passed' && build.checks['package-structure']?.status === 'passed');
    for (const [name, check] of Object.entries(build.checks)) {
      invariant(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) && object(check)
        && Object.keys(check).sort().join(',') === 'detail,status' && validDetail(check.detail));
      invariant(['passed', 'not-applicable', 'not-run'].includes(check.status));
      invariant(check.status !== 'not-run' || OPTIONAL_NOT_RUN[build.platform].includes(name));
    }
  }
  invariant(Array.isArray(catalog.packages) && catalog.packages.length === 24);
  invariant(Array.isArray(catalog.metadata) && catalog.metadata.length === METADATA_NAMES.length);
  const names = new Set();
  const packages = new Set();
  for (const asset of [...catalog.packages, ...catalog.metadata]) {
    invariant(object(asset) && typeof asset.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,220}$/.test(asset.name));
    invariant(!names.has(asset.name)); names.add(asset.name);
    invariant(typeof asset.sha256 === 'string' && HASH.test(asset.sha256) && validSize(asset.size));
    invariant(asset.downloadUrl === `/downloads/${catalog.tag}/${asset.name}`);
    invariant(asset.githubUrl === `https://github.com/${REPOSITORY}/releases/download/${catalog.tag}/${asset.name}`);
    if (catalog.packages.includes(asset)) {
      invariant(Object.hasOwn(PACKAGE_FORMATS, asset.platform) && ARCHITECTURES.includes(asset.architecture));
      invariant(Object.hasOwn(PACKAGE_FORMATS[asset.platform], asset.kind));
      invariant(asset.name === `OpsDeck_${catalog.version}_${asset.platform}_${asset.architecture}_${asset.kind}.${PACKAGE_FORMATS[asset.platform][asset.kind]}`);
      const scope = `${asset.platform}/${asset.architecture}/${asset.kind}`;
      invariant(!packages.has(scope)); packages.add(scope);
    } else {
      invariant(METADATA_NAMES.includes(asset.name) && validSize(asset.size, 10 * 1024 * 1024));
    }
  }
  invariant(METADATA_NAMES.every((name) => names.has(name)));
  return catalog;
}

function publicHeaders(cacheControl = 'no-store') {
  return new Headers({
    'Cache-Control': cacheControl,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Range, Content-Disposition, Cf-Cache-Status, X-OpsDeck-Source',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-OpsDeck-Source': 'r2-verified-release',
  });
}
function errorResponse(error, method) {
  const known = error instanceof HttpError;
  const status = known ? error.status : 502;
  const code = known ? error.code : 'release_storage_unavailable';
  const headers = publicHeaders();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (status >= 500) headers.set('Retry-After', '30');
  if (status === 405) headers.set('Allow', 'GET, HEAD, OPTIONS');
  return new Response(method === 'HEAD' ? null : JSON.stringify({ error: { code } }), { status, headers });
}

async function deadline(promise, milliseconds, onLateValue) {
  let timer;
  let expired = false;
  const task = Promise.resolve(promise).then((value) => {
    if (expired && onLateValue) void Promise.resolve(onLateValue(value)).catch(() => {});
    return value;
  });
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(new HttpError(504, 'release_storage_timeout')); }, milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function readSmall(bucket, key, timeout, missingStatus = 404) {
  const result = await deadline(bucket.get(key), timeout, (late) => late?.body?.cancel());
  if (!result) throw new HttpError(missingStatus, missingStatus === 404 ? 'release_not_found' : 'incomplete_release');
  if (!result.body || !validSize(result.size, MAX_CATALOG_BYTES)) {
    await result.body?.cancel();
    throw new HttpError(502, 'invalid_release_catalog');
  }
  const reader = result.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await deadline(reader.read(), timeout);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_CATALOG_BYTES || size > result.size) throw new HttpError(502, 'invalid_release_catalog');
      chunks.push(value);
    }
    invariant(size === result.size);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const digest = await sha256(bytes);
  invariant(result.customMetadata?.sha256 === digest);
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new HttpError(502, 'invalid_release_catalog'); }
  return { value, bytes, digest };
}

function matchesNoneMatch(header, etag) {
  return header !== null && header.split(',').some((part) => part.trim() === '*' || part.trim().replace(/^W\//, '') === etag);
}
function notModified(request, etag, publishedAt) {
  if (request.headers.has('If-None-Match')) return matchesNoneMatch(request.headers.get('If-None-Match'), etag);
  const since = Date.parse(request.headers.get('If-Modified-Since') ?? '');
  return Number.isFinite(since) && Date.parse(publishedAt) <= since;
}
function permitsRange(request, etag, publishedAt) {
  const condition = request.headers.get('If-Range');
  if (!condition) return true;
  if (condition.startsWith('"') || condition.startsWith('W/')) return condition === etag;
  const date = Date.parse(condition);
  return Number.isFinite(date) && Date.parse(publishedAt) <= date;
}

/** Unsupported/malformed units and multiple ranges are ignored per RFC 9110. */
export function parseRange(header, size) {
  if (!header || !header.startsWith('bytes=') || header.includes(',')) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match) return null;
  if (!match[1] && !match[2]) throw new HttpError(416, 'range_not_satisfiable');
  const a = match[1] ? Number(match[1]) : null;
  const b = match[2] ? Number(match[2]) : null;
  if ((a !== null && !Number.isSafeInteger(a)) || (b !== null && !Number.isSafeInteger(b))) return null;
  if (a === null) {
    if (b === 0 || size === 0) throw new HttpError(416, 'range_not_satisfiable');
    return { offset: Math.max(0, size - b), length: Math.min(b, size) };
  }
  if (a >= size || (b !== null && b < a)) throw new HttpError(416, 'range_not_satisfiable');
  return { offset: a, length: Math.min(b ?? size - 1, size - 1) - a + 1 };
}

function contentType(name) {
  if (name.endsWith('.json')) return 'application/json';
  if (name.endsWith('.md') || name.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (name.endsWith('.zip')) return 'application/zip';
  if (name.endsWith('.tar.gz')) return 'application/gzip';
  return 'application/octet-stream';
}

function packageReader(body) {
  // R2 supplies a native byte stream. readAtLeast coalesces small network chunks
  // inside workerd, avoiding a JavaScript turn for every chunk on a cold MISS.
  let reader;
  try { reader = body.getReader({ mode: 'byob' }); }
  catch { return { reader: body.getReader(), batched: false }; }
  if (typeof reader.readAtLeast === 'function') return { reader, batched: true };
  reader.releaseLock();
  return { reader: body.getReader(), batched: false };
}

/** Native reads are <=1 MiB; read deadlines exclude downstream backpressure. */
function boundedBody(body, length, timeout, ctx, assetIdentity) {
  const transport = typeof FixedLengthStream === 'function' ? new FixedLengthStream(length) : new TransformStream();
  const transfer = (async () => {
    const { reader, batched } = packageReader(body);
    const writer = transport.writable.getWriter();
    const started = performance.now();
    const batchBytes = Math.min(STREAM_BATCH_BYTES, length);
    let written = 0, readStarted = null, expired = null, timer;
    // One watchdog per transfer, instead of allocating a timer and Promise.race
    // for every small R2 chunk. Native BYOB has a deadline per <=1 MiB batch,
    // which is stricter than an idle deadline reset by every arriving byte.
    // Downstream backpressure never consumes the upstream read budget.
    const watch = () => {
      const remaining = readStarted === null ? timeout : timeout - (performance.now() - readStarted);
      if (remaining > 0) { timer = setTimeout(watch, remaining); return; }
      expired = new HttpError(504, 'release_storage_timeout');
      void Promise.allSettled([writer.abort(expired), reader.cancel(expired)]);
    };
    timer = setTimeout(watch, timeout);
    try {
      while (true) {
        readStarted = performance.now();
        let next;
        try {
          const nextBatchBytes = Math.min(batchBytes, Math.max(1, length - written));
          next = batched
            ? await reader.readAtLeast(nextBatchBytes, new Uint8Array(nextBatchBytes))
            : await reader.read();
        }
        finally { readStarted = null; }
        if (expired) throw expired;
        const { value, done } = next;
        if (done) break;
        written += value.byteLength;
        if (written > length) throw new Error('Release object exceeded its verified length');
        await writer.write(value);
        // A fresh bounded buffer avoids detaching bytes a downstream consumer
        // may still retain. No next read starts before this write completes.
        // Once written === length, the next read still probes for EOF/overrun.
      }
      if (written !== length) throw new Error('Release object ended before its verified length');
      await writer.close();
    } catch (error) {
      // Public asset identity and counters only; never log request headers,
      // credentials, storage keys, or arbitrary upstream error messages.
      console.error('release_download_stream_failed', {
        asset: assetIdentity, receivedBytes: written, expectedBytes: length,
        elapsedMilliseconds: Math.round(performance.now() - started),
        readerMode: batched ? 'native_batch' : 'default', batchBytes: batched ? batchBytes : null,
        reason: expired ? 'upstream_read_timeout' : written > length ? 'exceeded_length'
          : error?.message === 'Release object ended before its verified length' ? 'truncated' : 'stream_error',
      });
      await Promise.allSettled([writer.abort(error), reader.cancel(error)]);
    } finally { clearTimeout(timer); reader.releaseLock(); writer.releaseLock(); }
  })();
  // Transfer failures error the body. A response already being streamed cannot
  // become a JSON 502; the downloader observes a failed/truncated transfer.
  ctx?.waitUntil?.(transfer);
  return transport.readable;
}

function verifyStoredAsset(stored, asset) {
  if (!stored) throw new HttpError(502, 'incomplete_release');
  if (stored.size !== asset.size || stored.customMetadata?.sha256 !== asset.sha256) {
    throw new HttpError(502, 'release_object_mismatch');
  }
}

async function download(request, bucket, catalog, name, timeouts, ctx) {
  const asset = [...catalog.packages, ...catalog.metadata].find((item) => item.name === name);
  if (!asset) throw new HttpError(404, 'asset_not_found');
  const etag = shaTag(asset.sha256);
  const headers = publicHeaders(IMMUTABLE);
  headers.set('ETag', etag);
  headers.set('Last-Modified', new Date(catalog.publishedAt).toUTCString());
  headers.set('Content-Type', contentType(name));
  headers.set('Content-Disposition', `attachment; filename="${name}"`);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Length', String(asset.size));
  const unchanged = notModified(request, etag, catalog.publishedAt);
  if (request.method === 'HEAD' || unchanged) {
    const stored = await deadline(bucket.head(assetKey(asset)), timeouts.metadata);
    verifyStoredAsset(stored, asset);
    if (unchanged) headers.delete('Content-Length');
    return new Response(null, { status: unchanged ? 304 : 200, headers });
  }
  let range = null;
  try { if (permitsRange(request, etag, catalog.publishedAt)) range = parseRange(request.headers.get('Range'), asset.size); }
  catch (error) {
    if (error.status !== 416) throw error;
    headers.set('Cache-Control', 'no-store');
    headers.set('Content-Range', `bytes */${asset.size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  const stored = await deadline(bucket.get(assetKey(asset), range ? { range } : undefined), timeouts.metadata,
    (late) => late?.body?.cancel());
  try {
    verifyStoredAsset(stored, asset);
    invariant(Boolean(stored.body));
    if (range) invariant(stored.range?.offset === range.offset && stored.range?.length === range.length);
  } catch (error) { await stored?.body?.cancel(); throw error; }
  const length = range?.length ?? asset.size;
  headers.set('Content-Length', String(length));
  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + length - 1}/${asset.size}`);
  return new Response(boundedBody(stored.body, length, timeouts.stream, ctx, `${catalog.tag}/${asset.name}`), { status: range ? 206 : 200, headers });
}

/** Return null for UI/static paths, so any website framework can compose this. */
export async function handleReleaseRequest(request, env, ctx, options = {}) {
  const url = new URL(request.url);
  const handled = url.pathname === '/api/releases' || url.pathname.startsWith('/api/releases/')
    || url.pathname === '/downloads' || url.pathname.startsWith('/downloads/');
  if (!handled) return null;
  try {
    if (request.method === 'OPTIONS') {
      const headers = publicHeaders();
      headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Range, If-Range, If-None-Match, If-Modified-Since');
      return new Response(null, { status: 204, headers });
    }
    if (!['GET', 'HEAD'].includes(request.method)) throw new HttpError(405, 'method_not_allowed');
    if (url.pathname.includes('%') || url.pathname.includes('\\')) throw new HttpError(404, 'release_not_found');
    const isLatest = url.pathname === '/api/releases/latest';
    if ([...url.searchParams.keys()].some((key) => !isLatest || key !== 'channel') || url.searchParams.getAll('channel').length > 1) {
      throw new HttpError(400, 'invalid_query');
    }
    const match = /^\/api\/releases\/([^/]+)$/.exec(url.pathname);
    const fileMatch = /^\/downloads\/([^/]+)\/([A-Za-z0-9][A-Za-z0-9_.-]{0,220})$/.exec(url.pathname);
    if (!isLatest && !(match && validTag(match[1])) && !(fileMatch && validTag(fileMatch[1]))) {
      throw new HttpError(404, 'release_not_found');
    }
    if (!env.RELEASE_BUCKET?.get || !env.RELEASE_BUCKET?.head) throw new HttpError(503, 'release_mirror_not_configured');
    const timeouts = { metadata: options.metadataTimeoutMs ?? 10000, stream: options.streamTimeoutMs ?? 30000 };
    const bucket = env.RELEASE_BUCKET;
    let tag = match?.[1] ?? fileMatch?.[1];
    let pointer;
    if (isLatest) {
      const channel = url.searchParams.get('channel') ?? 'preview';
      if (!['stable', 'preview'].includes(channel)) throw new HttpError(400, 'invalid_channel');
      ({ value: pointer } = await readSmall(bucket, `catalog/latest/${channel}.json`, timeouts.metadata));
      invariant(object(pointer) && pointer.schemaVersion === 1 && pointer.repository === REPOSITORY
        && pointer.channel === channel && validTag(pointer.tag) && HASH.test(pointer.catalogSha256));
      tag = pointer.tag;
    }
    const snapshot = await readSmall(bucket, catalogKey(tag), timeouts.metadata, isLatest ? 502 : 404);
    const catalog = validateCatalog(snapshot.value, tag);
    if (pointer) invariant(pointer.catalogSha256 === snapshot.digest && pointer.channel === catalog.channel
      && pointer.publishedAt === catalog.publishedAt);
    if (fileMatch) return await download(request, bucket, catalog, fileMatch[2], timeouts, ctx);
    const headers = publicHeaders(isLatest ? LATEST_CACHE : IMMUTABLE);
    const etag = shaTag(snapshot.digest);
    headers.set('Content-Type', 'application/json; charset=utf-8');
    headers.set('ETag', etag);
    headers.set('Last-Modified', new Date(catalog.publishedAt).toUTCString());
    if (notModified(request, etag, catalog.publishedAt)) return new Response(null, { status: 304, headers });
    headers.set('Content-Length', String(snapshot.bytes.byteLength));
    return new Response(request.method === 'HEAD' ? null : snapshot.bytes, { headers });
  } catch (error) { return errorResponse(error, request.method); }
}

export default {
  async fetch(request, env, ctx) {
    const response = await handleReleaseRequest(request, env, ctx);
    if (response) return response;
    const path = new URL(request.url).pathname;
    if (path === '/api' || path.startsWith('/api/')) return errorResponse(new HttpError(404, 'api_not_found'), request.method);
    if (env.ASSETS?.fetch) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  },
};
