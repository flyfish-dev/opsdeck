import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyState, createDemoState } from '../src/core';
import { sha256 } from '../src/platform/backup';
import { assertWorkspaceDocument, assertWorkspaceUnchanged, captureWorkspace, loadRecovery, loadState, putBlob, recoveryRevision, saveState } from '../src/platform/storage';

test('real and demo documents cannot cross storage slots, including backup restores', async () => {
  const main = createEmptyState(), demo = createDemoState();
  assert.doesNotThrow(() => assertWorkspaceDocument('main', main));
  assert.doesNotThrow(() => assertWorkspaceDocument('demo', demo));
  assert.throws(() => assertWorkspaceDocument('main', demo), /正式账套与演示账套/);
  assert.throws(() => assertWorkspaceDocument('demo', main), /正式账套与演示账套/);
  await assert.rejects(() => saveState('main', { ...demo, revision: 1 }, 0, true), /正式账套与演示账套/);
  await assert.rejects(() => saveState('demo', { ...main, revision: 1 }, 0, true), /正式账套与演示账套/);
  await assert.rejects(() => saveState('main', { ...main, revision: Number.MAX_SAFE_INTEGER + 1 }, Number.MAX_SAFE_INTEGER), /版本不连续/);
  await assert.rejects(() => saveState('main', { ...main, revision: 0 }, -1), /版本不连续/);
});

test('delayed file imports remain bound to their original book and revision', () => {
  const main = createEmptyState(), snapshot = captureWorkspace('main', main);
  assert.doesNotThrow(() => assertWorkspaceUnchanged(snapshot, 'main', structuredClone(main)));
  assert.throws(() => assertWorkspaceUnchanged(snapshot, 'demo', { ...main, demo: true }), /文件尚未导入/);
  assert.throws(() => assertWorkspaceUnchanged(snapshot, 'main', { ...main, id: 'restored-different-book' }), /文件尚未导入/);
  assert.throws(() => assertWorkspaceUnchanged(snapshot, 'main', { ...main, revision: main.revision + 1 }), /文件尚未导入/);
});

test('browser attachment writes reject a mismatched digest before opening storage', async () => {
  const bytes = new TextEncoder().encode('original receipt');
  const hash = await sha256(bytes);
  await assert.rejects(() => putBlob(hash, new TextEncoder().encode('changed receipt')), /SHA-256/);
  await assert.rejects(() => putBlob('../../invalid', bytes), /摘要无效/);
});

test('blocked, closed and failed IndexedDB connections can be retried without reusing stale handles', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const requests: IDBOpenDBRequest[] = [];
  const handles: IDBDatabase[] = [];
  let storedRow: unknown;
  function handle() {
    let closed = false;
    const db = {
      onversionchange: null,
      onclose: null,
      close() { closed = true; },
      get closed() { return closed; },
      transaction() {
        assert.equal(closed, false, 'closed database handles must never be reused');
        return {
          objectStore() {
            return {
              get() {
                const request = { result: storedRow, onsuccess: null } as unknown as IDBRequest;
                queueMicrotask(() => request.onsuccess?.call(request, {} as Event));
                return request;
              },
            };
          },
        };
      },
    } as unknown as IDBDatabase & { closed: boolean };
    handles.push(db);
    return db;
  }
  function succeed(request: IDBOpenDBRequest, db = handle()) {
    Object.defineProperty(request, 'result', { value: db, configurable: true });
    request.onsuccess?.call(request, {} as Event);
    return db;
  }
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: { open() { const request = {} as IDBOpenDBRequest; requests.push(request); return request; } },
  });
  try {
    const blocked = loadState('main');
    requests[0].onblocked?.call(requests[0], {} as IDBVersionChangeEvent);
    await assert.rejects(blocked, /另一个窗口占用/);

    const retry = loadState('main');
    assert.equal(requests.length, 2);
    const abandoned = succeed(requests[0]);
    assert.equal(abandoned.closed, true, 'a late success from an abandoned request must close its connection');
    const db = succeed(requests[1]);
    assert.equal(await retry, null);
    assert.equal(await loadState('main'), null);
    assert.equal(requests.length, 2, 'the current live handle should be reused');

    db.onversionchange?.call(db, {} as IDBVersionChangeEvent);
    assert.equal(db.closed, true);
    const reopened = loadState('main');
    assert.equal(requests.length, 3);
    const next = succeed(requests[2]);
    assert.equal(await reopened, null);

    const main = createEmptyState();
    storedRow = { key: 'main', revision: main.revision, document: { ...main, demo: true } };
    await assert.rejects(() => loadState('main'), /正式账套与演示账套/);
    await assert.rejects(() => loadRecovery('main'), /正式账套与演示账套/);
    storedRow = { key: 'main', revision: main.revision + 1, document: main };
    await assert.rejects(() => loadState('main'), /版本记录不一致/);
    await assert.rejects(() => loadRecovery('main'), /版本记录不一致/);
    storedRow = { key: 'main', revision: 17, document: 'unreadable original retained for recovery' };
    assert.equal(await recoveryRevision('main'), 17, 'recovery metadata does not parse the damaged document');
    for (const revision of [undefined, -1, '17', Number.MAX_SAFE_INTEGER]) {
      storedRow = { key: 'main', revision, document: 'unreadable original' };
      await assert.rejects(() => recoveryRevision('main'), /存储版本异常/);
    }
    storedRow = undefined;
    assert.equal(await recoveryRevision('main'), 0, 'only an absent storage row has initial revision zero');

    next.close();
    next.onclose?.call(next, {} as Event);
    const failed = loadState('main');
    assert.equal(requests.length, 4);
    Object.defineProperty(requests[3], 'error', { value: new Error('temporary storage failure') });
    requests[3].onerror?.call(requests[3], {} as Event);
    await assert.rejects(failed, /无法打开本地账套/);
    const recovered = loadState('main');
    assert.equal(requests.length, 5);
    succeed(requests[4]);
    assert.equal(await recovered, null);
  } finally {
    for (const db of handles) { db.close(); db.onclose?.call(db, {} as Event); }
    if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  }
});
