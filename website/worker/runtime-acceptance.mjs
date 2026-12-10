/** Real local workerd + R2 checks. This does not simulate an edge cache HIT. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { assetKey, METADATA_NAMES, REPOSITORY } from './downloads.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(await readFile(new URL('../scripts/tests/fixtures/release-manifest-preview.5.json', import.meta.url)));
const tag = 'v0.10.1-preview.5';
const objects = [];
const makeAsset = (name, extra = {}) => {
  const bytes = Buffer.from(`Local runtime fixture for ${name}. Do not distribute this as a package.`);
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
  modules: ['entry.mjs', 'downloads.mjs'].map((name) => ({ type: 'ESModule', path: fileURLToPath(new URL(name, import.meta.url)) })),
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
  assert.equal(digest(Buffer.from(await full.arrayBuffer())), asset.sha256);
  const head = await request(asset.downloadUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(asset.size));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const range = await request(asset.downloadUrl, { headers: { Range: 'bytes=2-9' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), `bytes 2-9/${asset.size}`);
  assert.equal(range.headers.get('content-length'), '8');
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), objects[0][1].subarray(2, 10));
  const cached = await request(asset.downloadUrl, { headers: { 'If-None-Match': `"sha256-${asset.sha256}"` } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);
  const unsatisfied = await request(asset.downloadUrl, { headers: { Range: `bytes=${asset.size}-` } });
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), `bytes */${asset.size}`);
  assert.equal((await unsatisfied.arrayBuffer()).byteLength, 0);
  assert.equal((await request('/api/releases/latest?channel=stable')).status, 404);
  console.log('Local workerd/R2 verified: 24-package API, streamed SHA-256/Content-Length, HEAD, 206, 304, 416, channel 404. Edge cache is not claimed.');
} finally { await mf.dispose(); }
