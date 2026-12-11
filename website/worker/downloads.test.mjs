import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import worker, { assetKey, handleReleaseRequest, METADATA_NAMES, PACKAGE_FORMATS, parseRange, REPOSITORY, validateCatalog } from './downloads.mjs';
import { verifyDownloadSite } from '../scripts/check-downloads.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const encode = (value) => new TextEncoder().encode(value);
// Models the documented Cloudflare extension, including buffer transfer and
// partial EOF batches. The real R2 implementation is exercised in workerd.
function batchBody(bytes, { tickMs = 0, bytesPerTick = 1024 * 1024 } = {}) {
  const stats = { reads: [], canceled: false, ticks: 0 };
  let offset = 0, pending;
  const body = { getReader(options) {
    assert.equal(options?.mode, 'byob');
    return {
      readAtLeast(minimum, view) {
        assert.ok(minimum >= 1 && minimum <= view.byteLength);
        stats.reads.push({ minimum, capacity: view.byteLength });
        const buffer = structuredClone(view.buffer, { transfer: [view.buffer] });
        const target = new Uint8Array(buffer);
        return new Promise((resolve) => {
          let filled = 0;
          const finish = () => { clearTimeout(pending?.timer); pending = null;
            resolve({ value: target.subarray(0, filled), done: filled === 0 }); };
          const step = () => {
            stats.ticks++;
            const count = Math.min(bytesPerTick, target.length - filled, bytes.length - offset);
            target.set(bytes.subarray(offset, offset + count), filled); offset += count; filled += count;
            if (filled >= minimum || offset === bytes.length) finish();
            else pending.timer = setTimeout(step, tickMs);
          };
          pending = { finish, timer: setTimeout(step, tickMs) };
        });
      },
      cancel() { stats.canceled = true; pending?.finish(); },
      releaseLock() {},
    };
  } };
  return { body, stats };
}
function fixture() {
  const tag = 'v0.10.1-preview.5';
  const bodies = new Map();
  const catalog = {
    schemaVersion: 1, repository: REPOSITORY, tag, version: '0.10.1', channel: 'preview',
    sourceCommit: '8'.repeat(40), runId: '48505732707', releaseId: 476392156,
    publishedAt: '2026-12-10T05:30:00Z',
    releaseUrl: `https://github.com/${REPOSITORY}/releases/tag/${tag}`,
    buildUrl: `https://github.com/${REPOSITORY}/actions/runs/48505732707`,
    notes: 'Verified preview. Windows and macOS are not publisher signed.', builds: [], packages: [], metadata: [],
  };
  function add(name, extra, target) {
    const bytes = encode(`bytes for ${name}: 0123456789`);
    const asset = { name, size: bytes.length, sha256: digest(bytes),
      downloadUrl: `/downloads/${tag}/${name}`, githubUrl: `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`, ...extra };
    target.push(asset); bodies.set(assetKey(asset), bytes); return asset;
  }
  for (const [platform, formats] of Object.entries(PACKAGE_FORMATS)) {
    for (const architecture of ['x64', 'arm64']) {
      catalog.builds.push({ platform, architecture, checks: {
        build: { status: 'passed', detail: 'Build passed' },
        'package-structure': { status: 'passed', detail: 'Package structure verified' },
        launch: { status: 'passed', detail: 'Process and storage verified' },
      },
        distribution: { ready: platform === 'linux', signing: platform === 'macos' ? 'self-signed' : 'unsigned',
          notarization: platform === 'macos' ? 'not-notarized' : 'not-applicable', notes: ['Preview'] } });
      for (const [kind, extension] of Object.entries(formats)) {
        add(`OpsDeck_0.10.1_${platform}_${architecture}_${kind}.${extension}`, { platform, architecture, kind }, catalog.packages);
      }
    }
  }
  for (const name of METADATA_NAMES) add(name, {}, catalog.metadata);
  const calls = [];
  const metadata = new Map();
  function save(key, value) {
    const bytes = value instanceof Uint8Array ? value : encode(JSON.stringify(value));
    bodies.set(key, bytes); metadata.set(key, { sha256: digest(bytes) }); return digest(bytes);
  }
  for (const [key, bytes] of bodies) metadata.set(key, { sha256: digest(bytes) });
  function saveCatalog() {
    const sha = save(`catalog/releases/${tag}.json`, catalog);
    save('catalog/latest/preview.json', { schemaVersion: 1, repository: REPOSITORY, channel: 'preview', tag,
      catalogSha256: sha, publishedAt: catalog.publishedAt });
  }
  saveCatalog();
  const bucket = {
    async head(key) {
      calls.push(['head', key]);
      if (!bodies.has(key)) return null;
      return { size: bodies.get(key).length, customMetadata: metadata.get(key), etag: digest(bodies.get(key)) };
    },
    async get(key, options) {
      calls.push(['get', key, options]);
      const full = bodies.get(key);
      if (!full) return null;
      const range = options?.range;
      const bytes = range ? full.slice(range.offset, range.offset + range.length) : full;
      return { size: full.length, customMetadata: metadata.get(key), etag: digest(full), range,
        body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) };
    },
  };
  const waits = [];
  const ctx = { waitUntil(promise) { waits.push(promise); } };
  const request = (path, init, options) => handleReleaseRequest(new Request(`https://opsdeck.flyfish.group${path}`, init), { RELEASE_BUCKET: bucket }, ctx, options);
  return { tag, catalog, bodies, metadata, bucket, calls, save, saveCatalog, request, waits };
}

test('latest API exposes exactly the published matrix with honest preview readiness', async () => {
  const f = fixture();
  const response = await f.request('/api/releases/latest?channel=preview');
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.packages.length, 24);
  assert.equal(result.metadata.length, 4);
  assert.equal(result.builds.filter((build) => build.distribution.ready).length, 2);
  assert.equal(result.repository, REPOSITORY);
  assert.match(response.headers.get('cache-control'), /s-maxage=60/);
  assert.equal(response.headers.get('cf-cache-status'), null, 'the Worker never invents edge cache hits');
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
});

test('stable absence stays 404; a broken latest pointer is 502 and never cached', async () => {
  const f = fixture();
  assert.equal((await f.request('/api/releases/latest?channel=stable')).status, 404);
  f.save('catalog/latest/preview.json', { schemaVersion: 1, repository: REPOSITORY, channel: 'preview',
    tag: f.tag, catalogSha256: '1'.repeat(64), publishedAt: f.catalog.publishedAt });
  const response = await f.request('/api/releases/latest');
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('retry-after'), '30');
});

test('catalog rejects foreign repos, missing packages, renamed payloads, duplicates and stable unsigned builds', () => {
  const f = fixture();
  for (const change of [
    (value) => { value.repository = 'other/repo'; },
    (value) => { value.packages.pop(); },
    (value) => { value.packages[0].name = '../secret'; },
    (value) => { value.packages[1] = value.packages[0]; },
    (value) => { value.packages[0].githubUrl = 'https://attacker.invalid/payload'; },
    (value) => { value.builds[0].checks.launch.status = 'failed'; },
    (value) => { value.channel = 'stable'; value.tag = 'v0.10.1'; },
  ]) {
    const value = structuredClone(f.catalog); change(value);
    assert.throws(() => validateCatalog(value), /invalid_release_catalog/);
  }
});

test('a preview suffix embedded in package version can never masquerade as a stable release', () => {
  const { catalog } = fixture();
  catalog.version = '0.10.1-preview.5';
  catalog.channel = 'stable';
  for (const build of catalog.builds) build.distribution.ready = true;
  for (const asset of catalog.packages) {
    asset.name = asset.name.replace('OpsDeck_0.10.1_', 'OpsDeck_0.10.1-preview.5_');
    asset.downloadUrl = `/downloads/${catalog.tag}/${asset.name}`;
    asset.githubUrl = `https://github.com/${REPOSITORY}/releases/download/${catalog.tag}/${asset.name}`;
  }
  assert.throws(() => validateCatalog(catalog), /invalid_release_catalog/);
});

test('known optional not-run acceptance is visible, while essential not-run and failures are blocked', () => {
  const { catalog } = fixture();
  catalog.builds.find((build) => build.platform === 'windows').checks['windows-installers-runtime'] = {
    status: 'not-run', detail: 'Clean-machine MSI/NSIS/MSIX install was not certified',
  };
  catalog.builds.find((build) => build.platform === 'linux').checks['rpm-runtime'] = {
    status: 'not-run', detail: 'RPM installation on an RPM distribution was not certified',
  };
  assert.equal(validateCatalog(catalog), catalog);
  for (const name of ['build', 'package-structure', 'native-tests', 'unknown-security-check']) {
    const invalid = structuredClone(catalog);
    invalid.builds[0].checks[name] = { status: 'not-run', detail: 'Not executed' };
    assert.throws(() => validateCatalog(invalid));
  }
  const invalid = structuredClone(catalog);
  invalid.builds[0].checks['windows-installers-runtime'].status = 'failed';
  assert.throws(() => validateCatalog(invalid));
});

test('the exact public preview.5 manifest remains compatible with the release API', () => {
  const bytes = readFileSync(new URL('../scripts/tests/fixtures/release-manifest-preview.5.json', import.meta.url));
  assert.equal(digest(bytes), 'd9d8b7aa09efd9f0947d84f08ea9729ff61da0edf8b01443742198bf0720ae29');
  const manifest = JSON.parse(bytes);
  const { catalog } = fixture();
  catalog.builds = manifest.builds.map(({ platform, architecture, checks, distribution }) => ({ platform, architecture, checks, distribution }));
  validateCatalog(catalog);
  const notRun = catalog.builds.flatMap((build) => Object.entries(build.checks).filter(([, check]) => check.status === 'not-run'));
  assert.equal(notRun.length, 4);
  assert.deepEqual(new Set(notRun.map(([name]) => name)), new Set(['windows-installers-runtime', 'rpm-runtime']));
  assert.equal(catalog.builds.filter((build) => build.distribution.ready).length, 2);
});

test('full downloads preserve exact bytes and verified metadata', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  const response = await f.request(asset.downloadUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(asset.size));
  assert.equal(response.headers.get('etag'), `"sha256-${asset.sha256}"`);
  assert.equal(response.headers.get('content-disposition'), `attachment; filename="${asset.name}"`);
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.match(response.headers.get('cache-control'), /immutable/);
  assert.equal(digest(new Uint8Array(await response.arrayBuffer())), asset.sha256);
  await Promise.all(f.waits);
});

test('single, suffix and open-ended ranges read only their requested R2 interval', async () => {
  const f = fixture(); const asset = f.catalog.packages[0]; const bytes = f.bodies.get(assetKey(asset));
  for (const [range, start, end] of [['bytes=2-9', 2, 9], ['bytes=-4', asset.size - 4, asset.size - 1], ['bytes=5-', 5, asset.size - 1]]) {
    const response = await f.request(asset.downloadUrl, { headers: { Range: range } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${asset.size}`);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(start, end + 1));
    assert.deepEqual(f.calls.at(-1)[2], { range: { offset: start, length: end - start + 1 } });
  }
});

test('If-Range mismatch returns complete body; weak validators cannot authorize a range', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  for (const validator of ['"different"', `W/"sha256-${asset.sha256}"`, 'invalid date']) {
    const response = await f.request(asset.downloadUrl, { headers: { Range: 'bytes=0-3', 'If-Range': validator } });
    assert.equal(response.status, 200); assert.equal((await response.arrayBuffer()).byteLength, asset.size);
  }
  const response = await f.request(asset.downloadUrl, { headers: { Range: 'bytes=0-3', 'If-Range': `"sha256-${asset.sha256}"` } });
  assert.equal(response.status, 206); assert.equal((await response.arrayBuffer()).byteLength, 4);
});

test('HEAD and conditional requests use R2 metadata and no payload read', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  const head = await f.request(asset.downloadUrl, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal(head.headers.get('content-length'), String(asset.size));
  const cached = await f.request(asset.downloadUrl, { headers: { 'If-None-Match': `"other", W/"sha256-${asset.sha256}"`, Range: 'bytes=0-1' } });
  assert.equal(cached.status, 304); assert.equal(await cached.text(), '');
  assert.equal(f.calls.filter(([method, key]) => method === 'get' && key === assetKey(asset)).length, 0);
  const api = await f.request(`/api/releases/${f.tag}`);
  const apiCached = await f.request(`/api/releases/${f.tag}`, { headers: { 'If-None-Match': api.headers.get('etag') } });
  assert.equal(apiCached.status, 304);
});

test('unsatisfiable ranges return correct 416; unsupported multiple ranges safely return full bytes', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  for (const range of [`bytes=${asset.size}-`, 'bytes=-0', 'bytes=9-2', 'bytes=-']) {
    const response = await f.request(asset.downloadUrl, { headers: { Range: range } });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), `bytes */${asset.size}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(parseRange('bytes=0-1,5-6', asset.size), null);
  const response = await f.request(asset.downloadUrl, { headers: { Range: 'bytes=0-1,5-6' } });
  assert.equal(response.status, 200); await response.arrayBuffer();
});

test('unknown files, arbitrary URLs, traversal and write methods cannot reach asset storage', async () => {
  const f = fixture();
  for (const [path, status] of [
    [`/downloads/${f.tag}/credentials.json`, 404],
    [`/downloads/${f.tag}/RELEASE_NOTES.md?url=https://internal.invalid`, 400],
    [`/downloads/${f.tag}/%2e%2e%2fsecret`, 404],
    ['/api/releases/latest?channel=stable&channel=preview', 400],
    ['/api/releases/latest?channel=nightly', 400],
    ['/downloads/https://example.com/file', 404],
  ]) assert.equal((await f.request(path)).status, status, path);
  const denied = await f.request(`/downloads/${f.tag}/RELEASE_NOTES.md`, { method: 'POST', body: 'secret' });
  assert.equal(denied.status, 405);
  assert.equal(f.calls.some(([, key]) => key.startsWith('objects/')), false);
});

test('configuration failure is an explicit 503 and static paths compose with the frontend', async () => {
  const response = await handleReleaseRequest(new Request('https://opsdeck.flyfish.group/api/releases/latest'), {}, {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'release_mirror_not_configured');
  assert.equal(await handleReleaseRequest(new Request('https://opsdeck.flyfish.group/features'), {}, {}), null);
  const page = await worker.fetch(new Request('https://opsdeck.flyfish.group/features'), { ASSETS: { fetch: async () => new Response('website') } }, {});
  assert.equal(await page.text(), 'website');
  for (const path of ['/api', '/api/unknown']) {
    const missing = await worker.fetch(new Request(`https://opsdeck.flyfish.group${path}`), {
      ASSETS: { fetch: async () => { throw new Error('An API typo must never become the SPA HTML'); } },
    }, {});
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.equal((await missing.json()).error.code, 'api_not_found');
  }
});

test('public acceptance hashes all 28 exact-version assets and requires actual cache evidence', async () => {
  const f = fixture();
  const urls = [];
  const fetcher = async (url, init) => {
    assert.equal(init.headers['User-Agent'], 'OpsDeck-download-verification/1.0 (+https://github.com/flyfish-dev/opsdeck)');
    assert.equal(init.headers['Accept-Encoding'], 'identity');
    urls.push(url.pathname);
    const response = await f.request(url.pathname + url.search, init);
    if (response.status === 206) {
      response.headers.set('cf-cache-status', 'HIT');
      response.headers.set('cf-ray', 'test-only-simulated-edge');
    }
    return response;
  };
  const result = await verifyDownloadSite('https://opsdeck.flyfish.group', { all: true, tag: f.tag, fetcher });
  assert.equal(result.tag, f.tag);
  assert.equal(result.verifiedAssets, 28);
  assert.equal(result.cacheEvidence.cacheStatus, 'HIT');
  assert.equal(urls[0], `/api/releases/${f.tag}`);
  await assert.rejects(() => verifyDownloadSite('https://opsdeck.flyfish.group', { tag: '../../other', fetcher }), /Invalid exact/);
});

test('a failed public transfer reports its asset and actual body bytes, not socket lifetime counters', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  const fetcher = async (url, init) => {
    if (url.pathname.startsWith('/api/')) return f.request(url.pathname + url.search, init);
    let reads = 0;
    return new Response(new ReadableStream({ pull(controller) {
      if (reads++ === 0) controller.enqueue(new Uint8Array([1, 2, 3]));
      else controller.error(new Error('test transport closed'));
    } }), { status: 200, headers: { 'Content-Length': String(asset.size),
      ETag: `"sha256-${asset.sha256}"`, 'Content-Disposition': `attachment; filename="${asset.name}"`,
      'Cf-Cache-Status': 'MISS', 'Cf-Ray': 'test-only-diagnostic-ray' } });
  };
  await assert.rejects(() => verifyDownloadSite('https://opsdeck.flyfish.group', { all: true, tag: f.tag, fetcher }), error => {
    assert.equal(error.transfer.url, `https://opsdeck.flyfish.group${asset.downloadUrl}`);
    assert.equal(error.transfer.receivedBytes, 3);
    assert.equal(error.transfer.expectedBytes, asset.size);
    assert.equal(error.transfer.cacheStatus, 'MISS');
    assert.equal(error.transfer.cloudflareRay, 'test-only-diagnostic-ray');
    assert.equal(error.cause.message, 'test transport closed');
    return true;
  });
});

test('missing or altered R2 objects fail closed instead of returning success bytes', async () => {
  for (const kind of ['missing', 'metadata', 'size']) {
    const f = fixture(); const asset = f.catalog.packages[0]; const key = assetKey(asset);
    if (kind === 'missing') f.bodies.delete(key);
    if (kind === 'metadata') f.metadata.set(key, { sha256: '0'.repeat(64) });
    if (kind === 'size') f.bodies.set(key, encode('truncated'));
    assert.equal((await f.request(asset.downloadUrl)).status, 502);
  }
});

test('metadata timeouts fail 504 without leaking underlying error or credentials', async () => {
  const f = fixture(); f.bucket.get = () => new Promise(() => {});
  const response = await f.request('/api/releases/latest', undefined, { metadataTimeoutMs: 5 });
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.code, 'release_storage_timeout');
  f.bucket.get = async () => { throw new Error('Authorization: Bearer a-private-token'); };
  const failed = await f.request('/api/releases/latest');
  assert.equal(failed.status, 502); assert.doesNotMatch(await failed.text(), /private-token|Authorization/);
});

test('a truncated stream errors after headers rather than becoming a successful short download', async () => {
  const f = fixture(); const asset = f.catalog.packages[0]; const original = f.bucket.get.bind(f.bucket);
  f.bucket.get = async (key, options) => {
    const result = await original(key, options);
    if (key === assetKey(asset)) result.body = new ReadableStream({ start(controller) { controller.enqueue(encode('short')); controller.close(); } });
    return result;
  };
  const response = await f.request(asset.downloadUrl);
  assert.equal(response.status, 200);
  await assert.rejects(() => response.arrayBuffer(), /ended before/);
  await Promise.all(f.waits);
});

test('a stalled payload errors with a bounded stream idle timeout', async () => {
  const f = fixture(); const asset = f.catalog.packages[0]; const original = f.bucket.get.bind(f.bucket);
  f.bucket.get = async (key, options) => {
    const result = await original(key, options);
    if (key === assetKey(asset)) result.body = new ReadableStream({ pull() { return new Promise(() => {}); } });
    return result;
  };
  const response = await f.request(asset.downloadUrl, undefined, { streamTimeoutMs: 5 });
  await assert.rejects(() => response.arrayBuffer(), /release_storage_timeout/);
});

test('slow downstream consumption is not mistaken for an idle R2 read', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  const response = await f.request(asset.downloadUrl, undefined, { streamTimeoutMs: 10 });
  // The first write remains backpressured for several complete watchdog cycles.
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(digest(Buffer.from(await response.arrayBuffer())), asset.sha256);
  await Promise.all(f.waits);
});

test('a read that stalls after progress receives its own full idle deadline', async () => {
  const f = fixture(); const asset = f.catalog.packages[0]; const original = f.bucket.get.bind(f.bucket);
  let pulls = 0, stalledAt;
  f.bucket.get = async (key, options) => {
    const result = await original(key, options);
    if (key === assetKey(asset)) result.body = new ReadableStream({ async pull(controller) {
      if (pulls++ === 0) { await new Promise(resolve => setTimeout(resolve, 12)); controller.enqueue(encode('one')); }
      else { stalledAt = performance.now(); await new Promise(() => {}); }
    } });
    return result;
  };
  const response = await f.request(asset.downloadUrl, undefined, { streamTimeoutMs: 25 });
  await assert.rejects(() => response.arrayBuffer(), /release_storage_timeout/);
  assert.ok(performance.now() - stalledAt >= 22, 'the later read must not inherit the stream-start deadline');
});

test('oversized bodies fail and a downstream cancellation cancels the upstream reader', async () => {
  const f = fixture(); const asset = f.catalog.packages[0]; const original = f.bucket.get.bind(f.bucket);
  let canceled = false;
  f.bucket.get = async (key, options) => {
    const result = await original(key, options);
    if (key === assetKey(asset)) result.body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(asset.size + 1)); controller.close(); },
    });
    return result;
  };
  const oversized = await f.request(asset.downloadUrl);
  await assert.rejects(() => oversized.arrayBuffer(), /exceeded its verified length/);
  f.bucket.get = async (key, options) => {
    const result = await original(key, options);
    if (key === assetKey(asset)) result.body = new ReadableStream({
      pull(controller) { controller.enqueue(encode('x')); }, cancel() { canceled = true; },
    });
    return result;
  };
  const response = await f.request(asset.downloadUrl);
  const reader = response.body.getReader();
  await reader.read(); await reader.cancel('test client stopped');
  await Promise.all(f.waits);
  assert.equal(canceled, true);
});

test('native batch contract preserves varied bytes, a short tail, EOF probing and slow downstream', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 37);
  bytes.fill(0x12, 0, 1024 * 1024); bytes.fill(0xa7, 1024 * 1024, 2 * 1024 * 1024); bytes.fill(0x5c, 2 * 1024 * 1024);
  asset.size = bytes.length; asset.sha256 = digest(bytes); f.saveCatalog();
  const original = f.bucket.get.bind(f.bucket); const source = batchBody(bytes);
  f.bucket.get = async (key, options) => key === assetKey(asset)
    ? { size: asset.size, customMetadata: { sha256: asset.sha256 }, body: source.body }
    : original(key, options);
  const response = await f.request(asset.downloadUrl, undefined, { streamTimeoutMs: 20 });
  const reader = response.body.getReader(); const hash = createHash('sha256');
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    hash.update(next.value); await new Promise(resolve => setTimeout(resolve, 35));
  }
  assert.equal(hash.digest('hex'), asset.sha256);
  assert.deepEqual(source.stats.reads.map(item => item.minimum), [1048576, 1048576, 37, 1]);
  assert.deepEqual(source.stats.reads.map(item => item.capacity), [1048576, 1048576, 37, 1]);
  assert.equal(source.stats.canceled, false);
  await Promise.all(f.waits);
});

test('batch deadline bounds trickling upstream data without becoming a total download deadline', async () => {
  const f = fixture(); const asset = f.catalog.packages[0]; const original = f.bucket.get.bind(f.bucket);
  const source = batchBody(f.bodies.get(assetKey(asset)), { tickMs: 2, bytesPerTick: 1 });
  f.bucket.get = async (key, options) => {
    const result = await original(key, options);
    if (key === assetKey(asset)) result.body = source.body;
    return result;
  };
  const response = await f.request(asset.downloadUrl, undefined, { streamTimeoutMs: 20 });
  await assert.rejects(() => response.arrayBuffer(), /release_storage_timeout/);
  await Promise.all(f.waits);
  assert.ok(source.stats.ticks > 1, 'partial bytes arrived while the batch remained pending');
  assert.equal(source.stats.canceled, true);
});

test('batch EOF detects truncation and one extra byte; Range preserves its bounded body', async () => {
  for (const difference of [-1, 1, 0]) {
    const f = fixture(); const asset = f.catalog.packages[0]; const original = f.bucket.get.bind(f.bucket);
    let source;
    f.bucket.get = async (key, options) => {
      const result = await original(key, options);
      if (key === assetKey(asset)) {
        const bytes = options?.range ? f.bodies.get(key).slice(options.range.offset, options.range.offset + options.range.length)
          : new Uint8Array(asset.size + difference);
        source = batchBody(bytes); result.body = source.body;
      }
      return result;
    };
    const response = await f.request(asset.downloadUrl, difference === 0 ? { headers: { Range: 'bytes=2-9' } } : undefined);
    if (difference) await assert.rejects(() => response.arrayBuffer(), difference < 0 ? /ended before/ : /exceeded/);
    else {
      assert.equal(response.status, 206);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), f.bodies.get(assetKey(asset)).slice(2, 10));
      assert.deepEqual(source.stats.reads.map(item => item.minimum), [8, 1]);
    }
    await Promise.all(f.waits);
  }
});

test('downstream cancellation also cancels a native batch reader', async () => {
  const f = fixture(); const asset = f.catalog.packages[0];
  const bytes = new Uint8Array(3 * 1024 * 1024);
  asset.size = bytes.length; asset.sha256 = digest(bytes); f.saveCatalog();
  const original = f.bucket.get.bind(f.bucket); const source = batchBody(bytes);
  f.bucket.get = async (key, options) => key === assetKey(asset)
    ? { size: asset.size, customMetadata: { sha256: asset.sha256 }, body: source.body }
    : original(key, options);
  const response = await f.request(asset.downloadUrl);
  const reader = response.body.getReader();
  await reader.read(); await reader.cancel('test client stopped');
  await Promise.all(f.waits);
  assert.equal(source.stats.canceled, true);
  assert.ok(source.stats.reads.length <= 2, 'backpressure prevents draining the remaining package');
});
