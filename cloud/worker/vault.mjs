import { DurableObject } from 'cloudflare:workers';
import registry from '../vaults.json';
import { CloudError, isId, isHash, MAX_OBJECT_BYTES, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOTS, MAX_OBJECTS,
  equalHash, exactKeys, failure, json, readBytes, readJson, requireValue, route, sha256, validateAllowlist } from './protocol.mjs';

export class CloudVault extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx; this.env = env; this.queue = Promise.resolve(); this.pending = 0;
    this.sql = ctx.storage.sql;
    // Synchronous schema creation is protected by the DO input/output gates.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS vault (singleton INTEGER PRIMARY KEY CHECK(singleton=1), auth_hash TEXT NOT NULL, head_id TEXT,
        used_bytes INTEGER NOT NULL DEFAULT 0, object_count INTEGER NOT NULL DEFAULT 0, snapshot_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS objects (hash TEXT PRIMARY KEY, size INTEGER NOT NULL CHECK(size>=28), status TEXT NOT NULL CHECK(status IN ('reserved','complete')));
      CREATE TABLE IF NOT EXISTS snapshots (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, base_id TEXT, manifest_hash TEXT NOT NULL, object_hashes TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY); INSERT OR IGNORE INTO schema_version VALUES (1);`);
  }
  async fetch(request) {
    // R2 awaits yield the input gate. A bounded queue serializes the complete
    // operation, including durable reservations and R2 verification, per vault.
    if (this.pending >= 8) return json({ code: 'BUSY' }, 429);
    this.pending++;
    const operation = this.queue.then(() => this.handle(request));
    this.queue = operation.catch(() => {});
    try { return await operation; } catch (error) { return failure(error); }
    finally { this.pending--; }
  }
  one(query, ...params) { return this.sql.exec(query, ...params).toArray()[0] || null; }
  authState() { return this.one('SELECT * FROM vault WHERE singleton=1'); }
  usage() { const state = this.authState(); return { bytes: state.used_bytes, count: state.object_count }; }
  descriptor(row) {
    return { id: row.id, baseSnapshotId: row.base_id, manifestHash: row.manifest_hash,
      objectHashes: JSON.parse(row.object_hashes), createdAt: row.created_at, head: this.authState().head_id === row.id };
  }
  async handle(request) {
    const target = route(request), allowlist = validateAllowlist(registry), item = allowlist[target.vaultId];
    requireValue(item && this.ctx.id.toString() === this.env.VAULTS.idFromName(target.vaultId).toString(), 404, 'NOT_FOUND');
    this.vaultId = target.vaultId; this.quotaBytes = item.quotaBytes;
    if (target.resource === 'activate') return this.activate(request, item);
    const bearer = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('authorization') || '');
    const state = this.authState();
    requireValue(bearer && state && equalHash(await sha256(bearer[1]), state.auth_hash), 401, 'UNAUTHORIZED');
    if (target.hash) return request.method === 'PUT' ? this.putObject(request, target.hash) : this.getObject(target.hash);
    if (target.resource === 'head') return request.method === 'POST' ? this.promote(request) : this.head();
    if (target.snapshotId) {
      const row = this.one('SELECT * FROM snapshots WHERE id=?', target.snapshotId);
      requireValue(row, 404, 'NOT_FOUND'); return json({ snapshot: this.descriptor(row) });
    }
    if (request.method === 'POST') return this.commit(request);
    const rows = target.cursor
      ? this.sql.exec('SELECT * FROM snapshots WHERE seq<? ORDER BY seq DESC LIMIT 51', Number(target.cursor)).toArray()
      : this.sql.exec('SELECT * FROM snapshots ORDER BY seq DESC LIMIT 51').toArray();
    return json({ snapshots: rows.slice(0, 50).map(row => this.descriptor(row)), cursor: rows.length > 50 ? String(rows[49].seq) : null });
  }
  async activate(request, item) {
    const body = await readJson(request, 512);
    requireValue(exactKeys(body, ['invitation', 'authHash']) && typeof body.invitation === 'string' && /^[A-Za-z0-9_-]{43}$/.test(body.invitation)
      && isHash(body.authHash), 400, 'INVALID_ACTIVATION');
    // A canonical 32-byte base64url value has two zero padding bits.
    requireValue('AEIMQUYcgkosw048'.includes(body.invitation.at(-1)), 400, 'INVALID_ACTIVATION');
    requireValue(equalHash(await sha256(body.invitation), item.invitationHash), 401, 'UNAUTHORIZED');
    const state = this.authState();
    if (state) {
      requireValue(equalHash(body.authHash, state.auth_hash), 409, 'ALREADY_ACTIVATED');
      return json({ activated: true, vaultId: this.vaultId }, 200);
    }
    this.sql.exec('INSERT INTO vault(singleton, auth_hash, head_id) VALUES (1, ?, NULL)', body.authHash);
    return json({ activated: true, vaultId: this.vaultId }, 201);
  }
  key(hash) { return `vaults/${this.vaultId}/objects/${hash}`; }
  async readObject(hash, expectedSize) {
    const object = await this.env.CLOUD_DATA.get(this.key(hash));
    requireValue(object && object.size === expectedSize && object.size <= MAX_OBJECT_BYTES, 502, 'OBJECT_STORAGE_MISMATCH');
    let bytes;
    try { bytes = await readBytes(object.body, MAX_OBJECT_BYTES, String(expectedSize)); }
    catch { throw new CloudError(502, 'OBJECT_STORAGE_MISMATCH'); }
    requireValue(equalHash(await sha256(bytes), hash), 502, 'OBJECT_STORAGE_MISMATCH');
    return bytes;
  }
  async putObject(request, hash) {
    requireValue(request.headers.get('content-type') === 'application/octet-stream', 415, 'CONTENT_TYPE');
    const bytes = await readBytes(request.body, MAX_OBJECT_BYTES, request.headers.get('content-length'));
    requireValue(bytes.byteLength >= 28, 400, 'INVALID_CIPHERTEXT');
    requireValue(equalHash(await sha256(bytes), hash), 422, 'DIGEST_MISMATCH');
    let object = this.one('SELECT * FROM objects WHERE hash=?', hash);
    if (object) requireValue(object.size === bytes.byteLength, 409, 'OBJECT_CONFLICT');
    if (object?.status === 'complete') {
      await this.readObject(hash, object.size);
      return json({ hash, size: object.size }, 200);
    }
    if (!object) {
      this.ctx.storage.transactionSync(() => {
        const usage = this.usage();
        requireValue(usage.bytes + bytes.byteLength <= this.quotaBytes && usage.count < MAX_OBJECTS, 413, 'QUOTA_EXCEEDED');
        this.sql.exec('INSERT INTO objects(hash,size,status) VALUES (?,?,\'reserved\')', hash, bytes.byteLength);
        this.sql.exec('UPDATE vault SET used_bytes=used_bytes+?, object_count=object_count+1 WHERE singleton=1', bytes.byteLength);
      });
      object = { size: bytes.byteLength };
      await this.ctx.storage.sync();
    }
    // A failed or interrupted write keeps its charged reservation. Retrying the
    // same immutable hash can finish it; an ambiguous failure never frees quota.
    const existing = await this.env.CLOUD_DATA.head(this.key(hash));
    if (!existing) await this.env.CLOUD_DATA.put(this.key(hash), bytes,
      { onlyIf: { etagDoesNotMatch: '*' }, sha256: hash, httpMetadata: { contentType: 'application/octet-stream', cacheControl: 'no-store' } });
    await this.readObject(hash, object.size);
    this.sql.exec('UPDATE objects SET status=\'complete\' WHERE hash=?', hash);
    return json({ hash, size: object.size }, 201);
  }
  async getObject(hash) {
    const object = this.one('SELECT * FROM objects WHERE hash=? AND status=\'complete\'', hash);
    requireValue(object, 404, 'NOT_FOUND');
    const bytes = await this.readObject(hash, object.size);
    return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'no-store', 'ETag': `"sha256-${hash}"`, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } });
  }
  head() {
    const state = this.authState(), row = state.head_id ? this.one('SELECT * FROM snapshots WHERE id=?', state.head_id) : null;
    return json({ snapshot: row ? this.descriptor(row) : null, usedBytes: this.usage().bytes, quotaBytes: this.quotaBytes,
      snapshotCount: state.snapshot_count });
  }
  async commit(request) {
    const body = await readJson(request);
    requireValue(exactKeys(body, ['id', 'baseSnapshotId', 'manifestHash', 'objectHashes']) && isId(body.id)
      && (body.baseSnapshotId === null || isId(body.baseSnapshotId)) && body.baseSnapshotId !== body.id && isHash(body.manifestHash)
      && Array.isArray(body.objectHashes) && body.objectHashes.length <= 512 && body.objectHashes.every(isHash)
      && new Set(body.objectHashes).size === body.objectHashes.length, 400, 'INVALID_SNAPSHOT');
    const hashes = [...new Set([body.manifestHash, ...body.objectHashes])].sort();
    requireValue(hashes.length <= 512, 400, 'INVALID_SNAPSHOT');
    const objectHashes = [...body.objectHashes].sort(), encodedHashes = JSON.stringify(objectHashes);
    const old = this.one('SELECT * FROM snapshots WHERE id=?', body.id);
    if (old) {
      requireValue(old.base_id === body.baseSnapshotId && old.manifest_hash === body.manifestHash && old.object_hashes === encodedHashes, 409, 'SNAPSHOT_ID_CONFLICT');
      return json({ snapshot: this.descriptor(old), headSnapshotId: this.authState().head_id }, 200);
    }
    requireValue(this.authState().snapshot_count < MAX_SNAPSHOTS, 413, 'HISTORY_LIMIT');
    if (body.baseSnapshotId !== null) requireValue(this.one('SELECT id FROM snapshots WHERE id=?', body.baseSnapshotId), 409, 'BASE_NOT_FOUND');
    let total = 0; const objects = [];
    for (const hash of hashes) {
      const object = this.one('SELECT * FROM objects WHERE hash=? AND status=\'complete\'', hash);
      requireValue(object, 409, 'OBJECT_MISSING');
      total += object.size; requireValue(total <= MAX_SNAPSHOT_BYTES, 413, 'SNAPSHOT_TOO_LARGE');
      objects.push(object);
    }
    for (const object of objects) {
      // The complete snapshot is reverified before history/head publication,
      // including a same-length object corrupted after its original upload.
      // Each bounded object is released before the next read; no 160MiB buffer.
      await this.readObject(object.hash, object.size);
    }
    const head = this.authState().head_id, createdAt = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT INTO snapshots(id,base_id,manifest_hash,object_hashes,created_at) VALUES (?,?,?,?,?)',
        body.id, body.baseSnapshotId, body.manifestHash, encodedHashes, createdAt);
      this.sql.exec('UPDATE vault SET snapshot_count=snapshot_count+1 WHERE singleton=1');
      if (head === body.baseSnapshotId) this.sql.exec('UPDATE vault SET head_id=? WHERE singleton=1', body.id);
    });
    const row = this.one('SELECT * FROM snapshots WHERE id=?', body.id);
    const response = { snapshot: this.descriptor(row), headSnapshotId: this.authState().head_id };
    return head === body.baseSnapshotId ? json(response, 201) : json({ code: 'CONFLICT', ...response }, 409);
  }
  async promote(request) {
    const body = await readJson(request, 512);
    requireValue(exactKeys(body, ['snapshotId', 'expectedHeadSnapshotId']) && isId(body.snapshotId)
      && (body.expectedHeadSnapshotId === null || isId(body.expectedHeadSnapshotId)), 400, 'INVALID_HEAD');
    const row = this.one('SELECT * FROM snapshots WHERE id=?', body.snapshotId);
    requireValue(row, 404, 'NOT_FOUND');
    const head = this.authState().head_id;
    if (head !== body.expectedHeadSnapshotId && head !== body.snapshotId)
      return json({ code: 'CONFLICT', snapshot: this.descriptor(row), headSnapshotId: head }, 409);
    this.sql.exec('UPDATE vault SET head_id=? WHERE singleton=1', body.snapshotId);
    return json({ snapshot: this.descriptor(row), headSnapshotId: body.snapshotId });
  }
}
