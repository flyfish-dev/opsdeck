import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyState } from '../src/core';
import type { PlatformState } from '../src/core/types';
import { encodeBackup, sha256, toBase64, type BackupPayload } from '../src/platform/backup';
import { restoreWorkspaceBackup } from '../src/platform/recovery';
import type { WorkspaceKey } from '../src/platform/storage';

async function fixture(demo = false) {
  const state = createEmptyState({ at: '2026-12-10T03:00:00Z' }); state.demo = demo;
  const blobs = [];
  for (let index = 0; index < 2; index++) {
    const bytes = new TextEncoder().encode(`Original receipt ${index}`), hash = await sha256(bytes);
    state.attachments.push({ id: `test-evidence-${index}`, name: `test-${index}.txt`, size: bytes.length, mime: 'text/plain', sha256: hash, storageKey: hash, createdAt: state.createdAt });
    blobs.push({ hash, content: toBase64(bytes) });
  }
  const payload: BackupPayload = { schema: 'indiebiz.backup.v9', state, blobs, createdAt: state.createdAt };
  return { payload, bytes: await encodeBackup(payload) };
}

function storageFixture() {
  let revision = 7;
  let document: unknown = '{damaged original financial document';
  let retained: unknown;
  const writes: string[] = [];
  const blobs = new Map<string, Uint8Array>();
  const storage = {
    async recoveryRevision(_key: WorkspaceKey) { writes.push('metadata'); return revision; },
    async putBlob(hash: string, bytes: Uint8Array) { writes.push(`blob:${hash}`); blobs.set(hash, bytes); },
    async saveState(key: WorkspaceKey, next: PlatformState, expected: number, recovery = false) {
      writes.push('commit');
      assert.equal(key, 'main'); assert.equal(recovery, true); assert.equal(next.revision, expected + 1);
      if (expected !== revision) throw new Error('another window updated the book');
      retained = document; document = next; revision = next.revision;
    },
  };
  return { storage, writes, blobs, get document() { return document; }, get retained() { return retained; }, get revision() { return revision; }, advance() { revision++; document = 'newer document from another window'; } };
}

test('unreadable books restore only after every verified attachment, preserving the original at the final CAS', async () => {
  const { payload, bytes } = await fixture(), store = storageFixture();
  const restored = await restoreWorkspaceBackup({ key: 'main', bytes }, store.storage);
  assert.equal(restored.revision, 8); assert.equal(restored.demo, false); assert.equal(restored.id, payload.state.id);
  assert.equal(restored.auditLog.at(-1)?.action, 'restore_backup');
  assert.equal(store.retained, '{damaged original financial document');
  assert.deepEqual(store.document, restored);
  assert.equal(store.writes[0], 'metadata'); assert.equal(store.writes.at(-1), 'commit'); assert.equal(store.blobs.size, 2);
  for (const [hash, saved] of store.blobs) assert.equal(await sha256(saved), hash);
});

test('attachment failures, incomplete backups and cross-workspace backups never replace the document', async () => {
  const { payload, bytes } = await fixture(), failed = storageFixture();
  let writes = 0;
  await assert.rejects(() => restoreWorkspaceBackup({ key: 'main', bytes }, { ...failed.storage, async putBlob() { if (++writes === 2) throw new Error('disk full'); } }), /disk full/);
  assert.equal(failed.document, '{damaged original financial document'); assert.equal(failed.retained, undefined); assert.ok(!failed.writes.includes('commit'));

  const missing = storageFixture();
  const incomplete = await encodeBackup({ ...payload, blobs: payload.blobs.slice(1) });
  await assert.rejects(() => restoreWorkspaceBackup({ key: 'main', bytes: incomplete }, missing.storage), /缺少附件/);
  assert.equal(missing.blobs.size, 0); assert.ok(!missing.writes.includes('commit'));

  const wrongBook = storageFixture(), demo = await fixture(true);
  await assert.rejects(() => restoreWorkspaceBackup({ key: 'main', bytes: demo.bytes }, wrongBook.storage), /正式账套与演示账套/);
  assert.equal(wrongBook.blobs.size, 0); assert.ok(!wrongBook.writes.includes('commit'));
});

test('a concurrent update during recovery is rejected by CAS and its document remains intact', async () => {
  const { bytes } = await fixture(), store = storageFixture();
  await assert.rejects(() => restoreWorkspaceBackup({ key: 'main', bytes }, {
    ...store.storage,
    async putBlob(hash, content) { await store.storage.putBlob(hash, content); store.advance(); },
  }), /another window/);
  assert.equal(store.document, 'newer document from another window');
  assert.equal(store.retained, undefined);
});

test('normal backup restores keep their original expected revision and encrypted recovery checks its password', async () => {
  const { payload, bytes } = await fixture(), store = storageFixture();
  await restoreWorkspaceBackup({ key: 'main', bytes, expectedRevision: 7 }, store.storage);
  assert.ok(!store.writes.includes('metadata'), 'normal restores keep the book revision already reviewed in the UI');
  const encrypted = await encodeBackup(payload, 'Test-recovery-password-2026'), failed = storageFixture();
  await assert.rejects(() => restoreWorkspaceBackup({ key: 'main', bytes: encrypted, password: 'incorrect' }, failed.storage), /密码/);
  assert.equal(failed.blobs.size, 0); assert.ok(!failed.writes.includes('commit'));
  const recovered = await restoreWorkspaceBackup({ key: 'main', bytes: encrypted, password: 'Test-recovery-password-2026' }, failed.storage);
  assert.equal(recovered.revision, 8);
});
