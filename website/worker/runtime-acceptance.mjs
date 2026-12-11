/** Real local workerd + R2 checks. This does not simulate an edge cache HIT. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { assetKey, METADATA_NAMES, REPOSITORY } from './downloads.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(await readFile(new URL('../scripts/tests/fixtures/release-manifest-preview.5.json', import.meta.url)));
const tag = 'v0.10.1-preview.5';
const objects = [];
const makeAsset = (name, extra = {}) => {
  // Exercise the same scale as the first production AppImage, without storing
  // a binary fixture in git. The local runtime does not prove a Free CPU budget.
  const bytes = objects.length === 0 ? Buffer.alloc(82_029_064)
    : Buffer.from(`Local runtime fixture for ${name}. Do not distribute this as a package.`);
  if (objects.length === 0) {
    // Non-uniform blocks detect repeated, reordered or prematurely reused BYOB
    // buffers; a constant-filled large fixture would miss those regressions.
    for (let offset = 0; offset < bytes.length; offset += 65536) {
      bytes.fill((offset / 65536) % 251, offset, Math.min(offset + 65536, bytes.length));
      bytes.writeUInt32LE(offset, offset);
    }
    bytes.writeUInt32LE(bytes.length, bytes.length - 4);
  }
  const asset = { name, ...extra, size: bytes.length, sha256: digest(bytes),
    downloadUrl: `/downloads/${tag}/${name}`, githubUrl: `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}` };
  objects.push([assetKey(asset), bytes]); return asset;
};
const catalog = {
  schemaVersion: 1, repository: REPOSITORY, tag, version: manifest.version, channel: manifest.channel,
  sourceCommit: manifest.sourceCommit, runId: manifest.runId, releaseId: 476392156,
  publishedAt: '2026-12-10T05:30:00Z', releaseUrl: `https://github.com/${REPOSITORY}/releases/tag/${tag}`,
  buildUrl: `https://github.com/${REPOSITORY}/actions/runs/${manifest.runId}`, notes: 'Local runtime fixture.',
  builds: manifest.builds.map(({ platform, architecture, checks, distribution }) => ({ platform, architecture, checks, distribution })),
  packages: manifest.files.map(({ name, platform, architecture, kind }) => makeAsset(name, { platform, architecture, kind })),
  metadata: METADATA_NAMES.map((name) => makeAsset(name)),
};
const catalogBytes = Buffer.from(JSON.stringify(catalog));
objects.push([`catalog/releases/${tag}.json`, catalogBytes]);
objects.push(['catalog/latest/preview.json', Buffer.from(JSON.stringify({ schemaVersion: 1, repository: REPOSITORY,
  tag, channel: 'preview', publishedAt: catalog.publishedAt, catalogSha256: digest(catalogBytes) }))]);

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: [{
    type: 'ESModule', path: fileURLToPath(new URL('runtime-probe-entry.mjs', import.meta.url)),
    contents: `import worker from './entry.mjs';
      const stats = { reads: 0, bytes: 0, maxBatch: 0, lastDataBatch: 0, detached: true };
      const nativeRead = ReadableStreamBYOBReader.prototype.readAtLeast;
      if (typeof nativeRead !== 'function') throw new Error('Native readAtLeast is unavailable');
      ReadableStreamBYOBReader.prototype.readAtLeast = function (minimum, view) {
        if (minimum < 1 || view.byteLength > 1048576) throw new Error('Unbounded BYOB batch');
        const originalBuffer = view.buffer;
        stats.reads++;
        const pending = nativeRead.call(this, minimum, view);
        stats.detached = stats.detached && originalBuffer.byteLength === 0;
        return pending.then(result => {
          if (result.value?.byteLength) {
            stats.bytes += result.value.byteLength;
            stats.maxBatch = Math.max(stats.maxBatch, result.value.byteLength);
            stats.lastDataBatch = result.value.byteLength;
          }
          return result;
        });
      };
      export default { fetch(request, env, ctx) {
        if (new URL(request.url).pathname === '/__runtime_probe') return Response.json(stats);
        return worker.fetch(request, env, ctx);
      } };`,
  }, ...['entry.mjs', 'downloads.mjs'].map((name) => ({ type: 'ESModule', path: fileURLToPath(new URL(name, import.meta.url)) }))],
  modulesRoot: fileURLToPath(new URL('.', import.meta.url)),
  compatibilityDate: '2026-12-10',
  r2Buckets: ['RELEASE_BUCKET'],
  cf: false,
}));
try {
  const bucket = await mf.getR2Bucket('RELEASE_BUCKET');
  for (const [key, bytes] of objects) await bucket.put(key, bytes, { customMetadata: { sha256: digest(bytes) } });
  const request = (path, init) => mf.dispatchFetch(`https://opsdeck.flyfish.group${path}`, init);
  const api = await request('/api/releases/latest?channel=preview');
  assert.equal(api.status, 200);
  assert.equal((await api.json()).packages.length, 24);
  const asset = catalog.packages[0];
  const full = await request(asset.downloadUrl);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), String(asset.size));
  const fullHash = createHash('sha256'); let fullBytes = 0;
  for await (const chunk of full.body) {
    fullHash.update(chunk); fullBytes += chunk.byteLength;
    if (fullBytes < 2 * 1024 * 1024) await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.equal(fullBytes, asset.size);
  assert.equal(fullHash.digest('hex'), asset.sha256);
  const batches = await (await request('/__runtime_probe')).json();
  assert.deepEqual(batches, { reads: 80, bytes: 82_029_064, maxBatch: 1048576, lastDataBatch: 240136, detached: true });
  const head = await request(asset.downloadUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(asset.size));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const range = await request(asset.downloadUrl, { headers: { Range: 'bytes=2-9' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), `bytes 2-9/${asset.size}`);
  assert.equal(range.headers.get('content-length'), '8');
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), objects[0][1].subarray(2, 10));
  const boundaryStart = 1024 * 1024 - 13, boundaryEnd = 2 * 1024 * 1024 + 29;
  const boundary = await request(asset.downloadUrl, { headers: { Range: `bytes=${boundaryStart}-${boundaryEnd}` } });
  assert.equal(boundary.status, 206);
  assert.deepEqual(Buffer.from(await boundary.arrayBuffer()), objects[0][1].subarray(boundaryStart, boundaryEnd + 1));
  const cached = await request(asset.downloadUrl, { headers: { 'If-None-Match': `"sha256-${asset.sha256}"` } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);
  const unsatisfied = await request(asset.downloadUrl, { headers: { Range: `bytes=${asset.size}-` } });
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), `bytes */${asset.size}`);
  assert.equal((await unsatisfied.arrayBuffer()).byteLength, 0);
  assert.equal((await request('/api/releases/latest?channel=stable')).status, 404);
  console.log('Local workerd/R2 verified: 24-package API, non-uniform 82,029,064-byte streamed SHA-256/Content-Length in 80 actual native BYOB reads, short tail/EOF, cross-batch Range, HEAD, 206, 304, 416, channel 404. Edge cache and production CPU budget are not claimed.');
} finally { await mf.dispose(); }

// Exercise the actual Cloudflare asset parser: overlapping _headers rules
// concatenate values unless the narrower rule explicitly detaches the header.
const configuration = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url)));
const clientDirectory = new URL('../dist/client/', import.meta.url);
const staticRuntime = new Miniflare(convertV4MiniflareOptions({
  modules: ['entry.mjs', 'downloads.mjs'].map((name) => ({ type: 'ESModule', path: fileURLToPath(new URL(name, import.meta.url)) })),
  modulesRoot: fileURLToPath(new URL('.', import.meta.url)),
  compatibilityDate: configuration.compatibility_date,
  assets: {
    directory: fileURLToPath(clientDirectory),
    binding: configuration.assets.binding,
    run_worker_first: configuration.assets.run_worker_first,
    routerConfig: { has_user_worker: true },
    assetConfig: { not_found_handling: configuration.assets.not_found_handling },
  },
  r2Buckets: ['RELEASE_BUCKET'],
  cf: false,
}));
try {
  const fingerprinted = (await readdir(new URL('assets/', clientDirectory))).filter((name) => /\.(?:css|js)$/.test(name));
  assert.ok(fingerprinted.some((name) => name.endsWith('.js')) && fingerprinted.some((name) => name.endsWith('.css')));
  const cases = [
    ['/', 'public, max-age=0, must-revalidate', 'index.html'],
    ['/download?platform=windows&arch=x64', 'public, max-age=0, must-revalidate', 'index.html'],
    ['/guide', 'public, max-age=0, must-revalidate', 'index.html'],
    ['/brand/opsdeck.png', 'public, max-age=86400', 'brand/opsdeck.png'],
    ['/product/workspace.png', 'public, max-age=86400', 'product/workspace.png'],
    ['/releases/fallback.json', 'public, max-age=60, must-revalidate', 'releases/fallback.json'],
    ...fingerprinted.map((name) => [`/assets/${name}`, 'public, max-age=31536000, immutable', `assets/${name}`]),
  ];
  const manualManifest = await readFile(new URL('manual/manifest.json', clientDirectory)).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (manualManifest) {
    const manual = JSON.parse(manualManifest);
    cases.push(['/manual/', 'public, max-age=0, must-revalidate', 'manual/index.html']);
    for (const name of ['manual.css', 'manifest.json', ...manual.screenshots.map((item) => `images/${item.file}`)]) {
      cases.push([`/manual/${name}`, 'public, max-age=0, must-revalidate', `manual/${name}`]);
    }
  }
  for (const [path, cacheControl, assetPath] of cases) {
    const response = await staticRuntime.dispatchFetch(`https://opsdeck.flyfish.group${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), cacheControl, path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
    assert.match(response.headers.get('content-security-policy'), /script-src 'self'/, path);
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/, path);
    assert.ok(!response.headers.get('content-security-policy').includes("'unsafe-inline'"), path);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL(assetPath, clientDirectory)), path);
  }
  const demoIndex = await readFile(new URL('demo/index.html', clientDirectory)).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (demoIndex) {
    const demoCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'";
    const demoAssets = (await readdir(new URL('demo/assets/', clientDirectory))).filter((name) => /\.(?:css|js)$/.test(name));
    for (const [path, assetPath] of [['/demo/', 'demo/index.html'], ...demoAssets.map((name) => [`/demo/assets/${name}`, `demo/assets/${name}`])]) {
      const response = await staticRuntime.dispatchFetch(`https://opsdeck.flyfish.group${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-security-policy'), demoCsp, path);
      assert.equal(response.headers.get('cache-control'), path === '/demo/' ? 'public, max-age=0, must-revalidate' : 'public, max-age=31536000, immutable', path);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL(assetPath, clientDirectory)), path);
    }
  }
  // Missing API/download objects must stay JSON errors when the Worker is
  // installed, even though ordinary site routes use the SPA fallback.
  for (const path of ['/api/releases/latest?channel=preview', catalog.packages[0].downloadUrl]) {
    const response = await staticRuntime.dispatchFetch(`https://opsdeck.flyfish.group${path}`);
    assert.equal(response.status, 404, path);
    assert.match(response.headers.get('content-type'), /^application\/json/, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
    await response.arrayBuffer();
  }
  console.log('Local workerd/ASSETS verified: exact built bytes, direct SPA routes, one effective cache policy per asset, CSP, and API/download JSON errors. Public deployment verification remains separate.');
} finally { await staticRuntime.dispose(); }
