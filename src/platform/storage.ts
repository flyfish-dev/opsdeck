import { invoke } from '@tauri-apps/api/core';
import type { PlatformState } from '../core/types';

export const isDesktop = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
export const storageLabel = () => isDesktop() ? '本机 · SQLite' : '本机 · 浏览器';
export type WorkspaceKey = 'main' | 'demo';
type RecordRow = { key: string; revision: number; document: PlatformState; savedAt: string };
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (!database) database = new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error('当前浏览器不支持本地账套存储，请使用桌面版或现代浏览器。')); return; }
    const request = indexedDB.open('indiebiz-manager-v9', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('records', { keyPath: 'key' });
      db.createObjectStore('blobs');
      db.createObjectStore('recovery', { keyPath: 'key' });
    };
    request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
    request.onerror = () => { database = undefined; reject(new Error('无法打开本地账套：' + request.error?.message)); };
    request.onblocked = () => reject(new Error('账套升级被另一个窗口占用，请关闭其他个体管家窗口后重试。'));
  });
  return database;
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}

export async function loadState(key: WorkspaceKey): Promise<PlatformState | null> {
  if (isDesktop()) return invoke<PlatformState | null>('platform_load', { workspaceKey: key });
  const db = await openDatabase();
  const row = await requestValue<RecordRow | undefined>(db.transaction('records').objectStore('records').get(key));
  return row?.document ?? null;
}

export async function loadRecovery(key: WorkspaceKey): Promise<PlatformState | null> {
  if (isDesktop()) return invoke<PlatformState | null>('platform_load_recovery', { workspaceKey: key });
  const db = await openDatabase();
  const row = await requestValue<RecordRow | undefined>(db.transaction('recovery').objectStore('recovery').get(`${key}-before-restore`));
  return row?.document ?? null;
}

/** Compare-and-swap prevents another tab/window from silently overwriting financial records. */
export async function saveState(key: WorkspaceKey, document: PlatformState, expectedRevision: number, recovery = false): Promise<void> {
  if (document.revision !== expectedRevision + 1) throw new Error('账套版本不连续，请重新打开账套。');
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
