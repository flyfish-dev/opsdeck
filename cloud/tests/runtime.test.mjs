/** Real local workerd + private R2 + SQLite Durable Objects. No production data. */
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { MAX_OBJECT_BYTES, readBytes, route, validateAllowlist } from '../worker/protocol.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const ident = n => n.toString(16).padStart(32, '0');
const invitation = Buffer.alloc(32, 17).toString('base64url');
const token = id => digest('only-a-local-runtime-fixture-' + id);
const registry = { schema: 1, vaults: Object.fromEntries(Array.from({ length: 12 }, (_, n) =>
  [ident(n + 1), { invitationHash: digest(invitation), quotaBytes: n === 5 ? 100 : 2147483648 }])) };
let mf, bucket;
before(async () => {
  const bundled = await build({ entryPoints: [fileURLToPath(new URL('../worker/index.mjs', import.meta.url))],
    bundle: true, format: 'esm', platform: 'browser', write: false, external: ['cloudflare:workers'],
    plugins: [{ name: 'local-fixture-registry', setup(builder) {
      builder.onLoad({ filter: /vaults\.json$/ }, () => ({ contents: JSON.stringify(registry), loader: 'json' }));
    } }] });
  mf = new Miniflare(convertV4MiniflareOptions({ name: 'opsdeck-cloud-test', script: bundled.outputFiles[0].text,
    modules: true, compatibilityDate: '2026-12-12', durableObjects: { VAULTS: { className: 'CloudVault', useSQLite: true } },
    r2Buckets: ['CLOUD_DATA'], unsafeInspectDurableObjects: true, cf: false }));
  await mf.ready; bucket = await mf.getR2Bucket('CLOUD_DATA');
});
after(async () => { await mf?.dispose(); });
const request = (path, init = {}) => mf.dispatchFetch('https://sync.opsdeck.flyfish.group/v1' + path, init);
const signed = (id, path, init = {}) => request(`/vaults/${id}${path}`, { ...init,
  headers: { authorization: `Bearer ${token(id)}`, ...init.headers } });
const jsonInit = value => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
const activate = id => request(`/vaults/${id}/activate`, jsonInit({ invitation, authHash: digest(token(id)) }));
const upload = (id, bytes, hash = digest(bytes)) => signed(id, `/objects/${hash}`, {
  method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes });
const commit = (id, snapshotId, hash, base = null, hashes = [hash]) => signed(id, '/snapshots',
  jsonInit({ id: snapshotId, baseSnapshotId: base, manifestHash: hash, objectHashes: hashes }));
const check = async (response, status, code) => {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const data = await response.json(); if (code) assert.equal(data.code, code); return data;
};

test('public health is nonsensitive; unknown vaults allocate no DO or R2 state', async () => {
  assert.deepEqual(await check(await request('/health'), 200), { protocol: 1, service: 'opsdeck-cloud' });
  const before = await mf.listDurableObjectIds('CloudVault');
  await check(await activate(ident(9999)), 404, 'NOT_FOUND');
  await check(await request(`/vaults/${ident(1)}/head`), 401, 'UNAUTHORIZED');
  assert.deepEqual(await mf.listDurableObjectIds('CloudVault'), before);
  assert.equal((await bucket.list()).objects.length, 0);
  for (const path of ['/health?foo=x', `/vaults/${ident(1)}/objects/%2f`, `/vaults/${ident(1)}/head/`, '/api/releases/latest'])
    await check(await request(path), 404, 'NOT_FOUND');
  await check(await request('/health', { method: 'OPTIONS' }), 404, 'NOT_FOUND');
});

test('one-time invitation is canonical, allowlisted and idempotent only for the same auth hash', async () => {
  const id = ident(1);
  await check(await request(`/vaults/${id}/activate`, jsonInit({ invitation: Buffer.alloc(32, 18).toString('base64url'), authHash: digest(token(id)) })), 401, 'UNAUTHORIZED');
  await check(await activate(id), 201);
  await check(await activate(id), 200);
  await check(await request(`/vaults/${id}/activate`, jsonInit({ invitation, authHash: digest('different-fixture') })), 409, 'ALREADY_ACTIVATED');
  await check(await request(`/vaults/${id}/activate`, jsonInit({ invitation: invitation.slice(0, -1) + 'B', authHash: digest(token(id)) })), 400, 'INVALID_ACTIVATION');
  await check(await request(`/vaults/${id}/activate`, jsonInit({ invitation, authHash: [digest(token(id))] })), 400, 'INVALID_ACTIVATION');
  assert.deepEqual(await check(await signed(id, '/head'), 200), { snapshot: null, usedBytes: 0, quotaBytes: 2147483648, snapshotCount: 0 });
});

test('immutable authenticated ciphertext is fully hashed and read back, with exact repeat semantics', async () => {
  const id = ident(2); await check(await activate(id), 201);
  const bytes = Buffer.alloc(3103); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const hash = digest(bytes);
  assert.deepEqual(await check(await upload(id, bytes), 201), { hash, size: bytes.length });
  await check(await upload(id, bytes), 200);
  const read = await signed(id, `/objects/${hash}`); assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'no-store'); assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
  assert.equal((await check(await signed(id, '/head'), 200)).usedBytes, bytes.length);
  assert.equal((await bucket.list({ prefix: `vaults/${id}/` })).objects.length, 1);
  await check(await upload(id, Buffer.alloc(32), 'f'.repeat(64)), 422, 'DIGEST_MISMATCH');
  await check(await upload(id, Buffer.alloc(27)), 400, 'INVALID_CIPHERTEXT');
  // Unknown-length transport exercises the actual byte bound. A deliberately
  // oversized Content-Length can be refused before upload, which undici may
  // surface as EPIPE while it is still sending its request body.
  await check(await signed(id, `/objects/${'f'.repeat(64)}`, { method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' }, body: new Blob([Buffer.alloc(MAX_OBJECT_BYTES + 1)]).stream(), duplex: 'half' }), 413, 'BODY_TOO_LARGE');
  const maximum = Buffer.alloc(MAX_OBJECT_BYTES, 12);
  await check(await upload(id, maximum), 201);
  await check(await signed(id, `/objects/${hash}`, { method: 'PUT', body: bytes }), 415, 'CONTENT_TYPE');
});

test('bad bearer and cross-vault access never reveal object existence or bytes', async () => {
  const id = ident(3); await activate(id);
  const hash = digest(Buffer.alloc(32, 99)); await upload(id, Buffer.alloc(32, 99));
  const other = ident(4); await activate(other);
  for (const path of ['/head', `/objects/${hash}`, '/snapshots']) {
    await check(await signed(id, path, { headers: { authorization: `Bearer ${token(other)}` } }), 401, 'UNAUTHORIZED');
    await check(await signed(id, path, { headers: { authorization: `Bearer ${token(id).toUpperCase()}` } }), 401, 'UNAUTHORIZED');
  }
  await check(await signed(other, `/objects/${hash}`), 404, 'NOT_FOUND');
  await check(await upload(other, Buffer.alloc(32, 99)), 201);
  assert.equal((await bucket.list({ prefix: `vaults/${other}/` })).objects.length, 1);
  assert.equal((await check(await signed(other, '/head'), 200)).usedBytes, 32);
});

test('concurrent head CAS retains both complete snapshots; retry does not revert the head', async () => {
  const id = ident(5); await activate(id); const bytes = Buffer.alloc(64, 5), hash = digest(bytes); await upload(id, bytes);
  const [a, b] = await Promise.all([commit(id, ident(501), hash), commit(id, ident(502), hash)]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const accepted = await check(a.status === 201 ? a : b, 201), conflict = await check(a.status === 409 ? a : b, 409, 'CONFLICT');
  assert.equal(conflict.headSnapshotId, accepted.snapshot.id); assert.equal(conflict.snapshot.head, false);
  const head = await check(await signed(id, '/head'), 200); assert.equal(head.snapshotCount, 2); assert.equal(head.snapshot.id, accepted.snapshot.id);
  await check(await commit(id, conflict.snapshot.id, hash), 200);
  assert.equal((await check(await signed(id, '/head'), 200)).snapshot.id, accepted.snapshot.id);
  await check(await signed(id, '/head', jsonInit({ snapshotId: conflict.snapshot.id, expectedHeadSnapshotId: null })), 409, 'CONFLICT');
  await check(await signed(id, '/head', jsonInit({ snapshotId: conflict.snapshot.id, expectedHeadSnapshotId: accepted.snapshot.id })), 200);
  await check(await commit(id, accepted.snapshot.id, hash), 200);
  assert.equal((await check(await signed(id, '/head'), 200)).snapshot.id, conflict.snapshot.id);
  assert.equal((await check(await signed(id, `/snapshots/${accepted.snapshot.id}`), 200)).snapshot.head, false);
  await check(await commit(id, accepted.snapshot.id, 'a'.repeat(64)), 409, 'SNAPSHOT_ID_CONFLICT');
});

test('durable quota reservations serialize simultaneous uploads and survive object restarts', async () => {
  const id = ident(6); await activate(id);
  const responses = await Promise.all([upload(id, Buffer.alloc(60, 6)), upload(id, Buffer.alloc(60, 7))]);
  assert.deepEqual(responses.map(x => x.status).sort(), [201, 413]);
  const head = await check(await signed(id, '/head'), 200); assert.equal(head.usedBytes, 60); assert.equal(head.quotaBytes, 100);
  await mf.unsafeEvictDurableObject('opsdeck-cloud-test', 'CloudVault', { name: id });
  assert.equal((await check(await signed(id, '/head'), 200)).usedBytes, 60);
  await check(await upload(id, Buffer.alloc(41, 9)), 413, 'QUOTA_EXCEEDED');
});

test('missing/corrupted R2 objects cannot be committed or served', async () => {
  const id = ident(7); await activate(id); const bytes = Buffer.alloc(64, 7), hash = digest(bytes);
  await check(await commit(id, ident(701), hash), 409, 'OBJECT_MISSING');
  await upload(id, bytes);
  await bucket.put(`vaults/${id}/objects/${hash}`, Buffer.alloc(64, 8));
  await check(await signed(id, `/objects/${hash}`), 502, 'OBJECT_STORAGE_MISMATCH');
  await check(await upload(id, bytes), 502, 'OBJECT_STORAGE_MISMATCH');
  await check(await commit(id, ident(701), hash), 502, 'OBJECT_STORAGE_MISMATCH');
  await bucket.delete(`vaults/${id}/objects/${hash}`);
  await check(await commit(id, ident(701), hash), 502, 'OBJECT_STORAGE_MISMATCH');
  assert.equal((await check(await signed(id, '/head'), 200)).snapshotCount, 0);
});

test('snapshot schema rejects missing manifests, duplicate hashes, oversized sets and unsafe cursors', async () => {
  const id = ident(8); await activate(id); const bytes = Buffer.alloc(64, 8), hash = digest(bytes); await upload(id, bytes);
  await check(await commit(id, ident(801), hash, null, [hash, hash]), 400, 'INVALID_SNAPSHOT');
  const hashes = Array.from({ length: 512 }, (_, n) => digest('fixture' + n));
  await check(await commit(id, ident(801), hash, null, hashes), 400, 'INVALID_SNAPSHOT');
  await check(await commit(id, ident(801), hash, ident(999)), 409, 'BASE_NOT_FOUND');
  await check(await signed(id, '/snapshots?cursor=-1'), 400, 'INVALID_CURSOR');
  await check(await signed(id, '/snapshots?cursor=1&cursor=2'), 400, 'INVALID_CURSOR');
  await check(await signed(id, '/snapshots?limit=1000000'), 400, 'INVALID_CURSOR');
  await check(await signed(id, '/snapshots', jsonInit({ id: [ident(801)], baseSnapshotId: null, manifestHash: hash, objectHashes: [hash] })), 400, 'INVALID_SNAPSHOT');
});

test('history pagination is bounded and immutable descriptors keep server timestamps', async () => {
  const id = ident(9); await activate(id); const bytes = Buffer.alloc(32, 9), hash = digest(bytes); await upload(id, bytes);
  let base = null;
  for (let n = 0; n < 53; n++) {
    const snapshotId = ident(900 + n), result = await check(await commit(id, snapshotId, hash, base), 201);
    assert.ok(Number.isFinite(Date.parse(result.snapshot.createdAt))); base = snapshotId;
  }
  const first = await check(await signed(id, '/snapshots'), 200); assert.equal(first.snapshots.length, 50); assert.ok(first.cursor);
  const second = await check(await signed(id, '/snapshots?cursor=' + first.cursor), 200); assert.equal(second.snapshots.length, 3); assert.equal(second.cursor, null);
  assert.equal(first.snapshots[0].head, true); assert.equal(new Set([...first.snapshots, ...second.snapshots].map(x => x.id)).size, 53);
});

test('interrupted durable reservations finish safely with and without an already written R2 object', async () => {
  const id = ident(10); await activate(id);
  const storage = await mf.unsafeGetDurableObjectStorage('opsdeck-cloud-test', 'CloudVault', { name: id });
  const bytes = Buffer.alloc(64, 10), hash = digest(bytes);
  await storage.exec('INSERT INTO objects(hash,size,status) VALUES (?,?,\'reserved\')', hash, bytes.length);
  await storage.exec('UPDATE vault SET used_bytes=64, object_count=1 WHERE singleton=1');
  await bucket.put(`vaults/${id}/objects/${hash}`, bytes);
  await mf.unsafeEvictDurableObject('opsdeck-cloud-test', 'CloudVault', { name: id });
  await check(await upload(id, bytes), 201);
  assert.equal((await check(await signed(id, '/head'), 200)).usedBytes, 64);
  const more = Buffer.alloc(32, 10), otherHash = digest(more);
  await storage.exec('INSERT INTO objects(hash,size,status) VALUES (?,?,\'reserved\')', otherHash, more.length);
  await storage.exec('UPDATE vault SET used_bytes=96, object_count=2 WHERE singleton=1');
  await mf.unsafeEvictDurableObject('opsdeck-cloud-test', 'CloudVault', { name: id });
  await check(await upload(id, more), 201);
  assert.equal((await check(await signed(id, '/head'), 200)).usedBytes, 96);
  assert.equal((await bucket.list({ prefix: `vaults/${id}/` })).objects.length, 2);
});

test('snapshot byte, history and object-count gates use durable state before adding R2 data or history', async () => {
  const id = ident(11); await activate(id);
  const storage = await mf.unsafeGetDurableObjectStorage('opsdeck-cloud-test', 'CloudVault', { name: id });
  // Simulate a previously verified 40-chunk set in the real SQLite state. The
  // declared total exceeds 160MiB before any remote object is queried.
  const hashes = Array.from({ length: 40 }, (_, n) => digest('size-limit-fixture-' + n));
  for (const hash of hashes) await storage.exec('INSERT INTO objects(hash,size,status) VALUES (?,?,\'complete\')', hash, MAX_OBJECT_BYTES);
  await storage.exec('UPDATE vault SET used_bytes=?, object_count=40 WHERE singleton=1', 40 * MAX_OBJECT_BYTES);
  await check(await commit(id, ident(1101), hashes[0], null, hashes), 413, 'SNAPSHOT_TOO_LARGE');
  await storage.exec('UPDATE vault SET snapshot_count=1000 WHERE singleton=1');
  await check(await commit(id, ident(1102), hashes[0]), 413, 'HISTORY_LIMIT');
  await storage.exec('UPDATE vault SET snapshot_count=0, object_count=512000 WHERE singleton=1');
  await check(await upload(id, Buffer.alloc(32, 11)), 413, 'QUOTA_EXCEEDED');
  assert.equal((await bucket.list({ prefix: `vaults/${id}/` })).objects.length, 0);
  assert.equal((await storage.exec('SELECT COUNT(*) AS count FROM snapshots'))[0].count, 0);
});

test('bounded parser rejects declared truncation, stream failure and hostile allowlist shape', async () => {
  await assert.rejects(readBytes(new Blob([Buffer.alloc(31)]).stream(), 64, '32'), error => error.code === 'BODY_LENGTH_MISMATCH');
  await assert.rejects(readBytes(new Blob([Buffer.alloc(31)]).stream(), 64, '65'), error => error.code === 'BODY_TOO_LARGE');
  await assert.rejects(readBytes(new ReadableStream({ start(controller) { controller.error(new Error('fixture stream failure')); } }), 64), error => error.code === 'BODY_TRUNCATED');
  assert.throws(() => validateAllowlist({ schema: 1, vaults: { [ident(1)]: { invitationHash: ['a'.repeat(64)], quotaBytes: 100 } } }));
  assert.throws(() => route(new Request('http://sync.opsdeck.flyfish.group/v1/health')));
});

test('concurrent invitation claims can bind only one authentication hash', async () => {
  const id = ident(12), alternate = digest('competing-local-fixture');
  const responses = await Promise.all([activate(id), request(`/vaults/${id}/activate`,
    jsonInit({ invitation, authHash: digest(alternate) }))]);
  assert.deepEqual(responses.map(result => result.status).sort(), [201, 409]);
  const winner = responses[0].status === 201 ? token(id) : alternate;
  const loser = responses[0].status === 201 ? alternate : token(id);
  await check(await signed(id, '/head', { headers: { authorization: `Bearer ${winner}` } }), 200);
  await check(await signed(id, '/head', { headers: { authorization: `Bearer ${loser}` } }), 401, 'UNAUTHORIZED');
});
