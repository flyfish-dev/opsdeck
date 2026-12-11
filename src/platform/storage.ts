import { invoke } from '@tauri-apps/api/core';
import type { PlatformState } from '../core/types';
import { sha256 } from './backup';
import { ledgerDatabaseName, publicDemo } from './runtime';

export const isDesktop = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
export const storageLabel = () => isDesktop() ? '本机 · SQLite' : '本机 · 浏览器';
export type WorkspaceKey = 'main' | 'demo';
export type WorkspaceSnapshot = { key: WorkspaceKey; id: string; revision: number };
type RecordRow = { key: string; revision: number; document: PlatformState; savedAt: string };
let database: Promise<IDBDatabase> | undefined;

/** A backup or delayed operation must retain the identity of its original book. */
export function assertWorkspaceDocument(key: WorkspaceKey, document: PlatformState): void {
  if (publicDemo && key !== 'demo') throw new Error('在线演示只能使用独立的虚构账套。请下载桌面版管理真实业务。');
  if (key !== 'main' && key !== 'demo') throw new Error('账套标识不合法。');
  if (document.demo !== (key === 'demo')) throw new Error('正式账套与演示账套不能互相覆盖。请切换到备份所属的账套后再恢复。');
}

export function captureWorkspace(key: WorkspaceKey, document: PlatformState): WorkspaceSnapshot {
  assertWorkspaceDocument(key, document);
  return { key, id: document.id, revision: document.revision };
}

export function assertWorkspaceUnchanged(expected: WorkspaceSnapshot, key: WorkspaceKey, document: PlatformState): void {
  assertWorkspaceDocument(key, document);
  if (expected.key !== key || expected.id !== document.id || expected.revision !== document.revision) {
    throw new Error('账套或账务数据已变化，文件尚未导入。请取消本次预览，在目标账套重新选择文件。');
  }
}

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  if (!globalThis.indexedDB) return Promise.reject(new Error('当前浏览器不支持本地账套存储，请使用桌面版或现代浏览器。'));
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    let abandoned = false;
    const request = indexedDB.open(ledgerDatabaseName, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('records', { keyPath: 'key' });
      db.createObjectStore('blobs');
      db.createObjectStore('recovery', { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const db = request.result;
      if (abandoned) { db.close(); return; }
      const forget = () => { if (database === opening) database = undefined; };
      db.onversionchange = () => { forget(); db.close(); };
      db.onclose = forget;
      resolve(db);
    };
    request.onerror = () => { abandoned = true; reject(new Error('无法打开本地账套：' + request.error?.message)); };
    request.onblocked = () => { abandoned = true; reject(new Error('账套升级被另一个窗口占用，请关闭其他个体管家窗口后重试。')); };
  });
  database = opening;
  void opening.catch(() => { if (database === opening) database = undefined; });
  return opening;
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}

export async function loadState(key: WorkspaceKey): Promise<PlatformState | null> {
  if (publicDemo && key !== 'demo') throw new Error('在线演示不读取真实账套。');
  if (isDesktop()) {
    const document = await invoke<PlatformState | null>('platform_load', { workspaceKey: key });
    if (document) assertWorkspaceDocument(key, document);
    return document;
  }
  const db = await openDatabase();
  const row = await requestValue<RecordRow | undefined>(db.transaction('records').objectStore('records').get(key));
  if (row) {
    assertWorkspaceDocument(key, row.document);
    if (row.revision !== row.document.revision) throw new Error('账套版本记录不一致，请保留本机数据并从完整备份恢复。');
  }
  return row?.document ?? null;
}

export async function loadRecovery(key: WorkspaceKey): Promise<PlatformState | null> {
  if (isDesktop()) {
    const document = await invoke<PlatformState | null>('platform_load_recovery', { workspaceKey: key });
    if (document) assertWorkspaceDocument(key, document);
    return document;
  }
  const db = await openDatabase();
  const row = await requestValue<RecordRow | undefined>(db.transaction('recovery').objectStore('recovery').get(`${key}-before-restore`));
  if (row) {
    assertWorkspaceDocument(key, row.document);
    if (row.revision !== row.document.revision) throw new Error('恢复点版本记录不一致，请使用完整备份恢复。');
  }
  return row?.document ?? null;
}

/** Read storage metadata for explicit recovery even if the saved document is unreadable. */
export async function recoveryRevision(key: WorkspaceKey): Promise<number> {
  if (key !== 'main' && key !== 'demo') throw new Error('账套标识不合法。');
  let revision: number;
  if (isDesktop()) revision = await invoke<number>('platform_recovery_revision', { workspaceKey: key });
  else {
    const db = await openDatabase();
    const row = await requestValue<RecordRow | undefined>(db.transaction('records').objectStore('records').get(key));
    revision = row ? row.revision : 0;
  }
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw new Error('账套存储版本异常，请保留本机数据并联系支持。');
  return revision;
}

/** Compare-and-swap prevents another tab/window from silently overwriting financial records. */
export async function saveState(key: WorkspaceKey, document: PlatformState, expectedRevision: number, recovery = false): Promise<void> {
  assertWorkspaceDocument(key, document);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(document.revision) || document.revision !== expectedRevision + 1) throw new Error('账套版本不连续，请重新打开账套。');
  if (isDesktop()) {
    await invoke('platform_save', { workspaceKey: key, document, expectedRevision, recovery });
    return;
  }
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['records', 'recovery'], 'readwrite');
    const records = tx.objectStore('records');
    const get = records.get(key);
    let failure: Error | undefined;
    get.onsuccess = () => {
      const current = get.result as RecordRow | undefined;
      if ((current?.revision ?? 0) !== expectedRevision) {
        failure = new Error('另一个窗口已更新账套，本次未覆盖。请刷新页面后重新操作。'); tx.abort(); return;
      }
      if (current && recovery) tx.objectStore('recovery').put({ ...current, key: `${key}-before-restore` });
      records.put({ key, revision: document.revision, document, savedAt: new Date().toISOString() } satisfies RecordRow);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(failure ?? new Error('账套保存失败，原有数据保留。' + (tx.error?.name === 'QuotaExceededError' ? ' 本机空间不足，请先导出备份。' : tx.error?.message ?? '')));
    tx.onabort = () => reject(failure ?? new Error('保存已中止，原有账套未修改。'));
  });
}

export async function putBlob(hash: string, bytes: Uint8Array): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('附件摘要无效。');
  if (bytes.byteLength > 25 * 1024 * 1024) throw new Error('单个附件不能超过25 MB。');
  if (isDesktop()) { await invoke('platform_put_blob', { hash, bytes: Array.from(bytes) }); return; }
  if (await sha256(bytes) !== hash) throw new Error('附件SHA-256校验失败。');
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('blobs', 'readwrite');
    tx.objectStore('blobs').put(bytes, hash);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error('附件保存失败：' + (tx.error?.message ?? '本机空间不足')));
    tx.onabort = () => reject(new Error('附件保存被中止。'));
  });
}

export async function getBlob(hash: string): Promise<Uint8Array> {
  if (isDesktop()) return Uint8Array.from(await invoke<number[]>('platform_get_blob', { hash }));
  const db = await openDatabase();
  const bytes = await requestValue<Uint8Array | undefined>(db.transaction('blobs').objectStore('blobs').get(hash));
  if (!bytes) throw new Error('附件原件不存在，请从完整备份恢复。');
  return bytes;
}

export async function readLegacy(): Promise<Record<string, Record<string, unknown>[]> | null> {
  if (!isDesktop()) return null;
  return invoke('platform_legacy_export');
}

export async function readLegacyFile(id: string): Promise<Uint8Array> {
  if (!isDesktop()) throw new Error('旧版附件只能在桌面端迁移。');
  return Uint8Array.from(await invoke<number[]>('platform_legacy_file', { id }));
}

export async function requestDurableStorage(): Promise<void> {
  if (!isDesktop() && navigator.storage?.persist) await navigator.storage.persist().catch(() => false);
}
