import { validateState } from '../core';
import type { PlatformState } from '../core/types';
import { decodeBackup, fromBase64 } from './backup';
import { assertWorkspaceDocument, putBlob, recoveryRevision, saveState, type WorkspaceKey } from './storage';

interface RecoveryStorage {
  recoveryRevision: typeof recoveryRevision;
  putBlob: typeof putBlob;
  saveState: typeof saveState;
}

/** Validate a complete backup and restore its blobs before an atomic document replacement. */
export async function restoreWorkspaceBackup(
  input: { key: WorkspaceKey; bytes: Uint8Array; password?: string; expectedRevision?: number },
  storage: RecoveryStorage = { recoveryRevision, putBlob, saveState },
): Promise<PlatformState> {
  const revision = input.expectedRevision ?? await storage.recoveryRevision(input.key);
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw new Error('账套存储版本异常，请保留本机数据并联系支持。');
  const payload = await decodeBackup(input.bytes, input.password);
  validateState(payload.state);
  assertWorkspaceDocument(input.key, payload.state);
  const now = new Date().toISOString();
  const next: PlatformState = {
    ...payload.state, revision: revision + 1, updatedAt: now,
    auditLog: [...payload.state.auditLog, {
      id: crypto.randomUUID(), at: now, actor: '本机经营者', action: 'restore_backup', entityId: payload.state.id,
      detail: '由完整性校验通过的备份恢复；恢复前账套原文保留在本机恢复点。',
    }],
  };
  validateState(next);
  for (const blob of payload.blobs) await storage.putBlob(blob.hash, fromBase64(blob.content));
  await storage.saveState(input.key, next, revision, true);
  return next;
}
