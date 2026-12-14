import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UpdateController, assertUpdateInstallRequest, isUpdateShortcut, updateBlocksLedgerWrites, updateInstallBlockedReason } from '../src/platform/updates';
import type { UpdateInstallRequest, UpdateStatus, UpdateTransport, UpdateViewState } from '../src/platform/updates';
import { UpdateIndicator, UpdatesPanel, updateHeading } from '../src/workspace/Updates';
import type { WorkspaceUpdates } from '../src/workspace/Updates';
import { EditingLockContext, Form, InputEditTracker } from '../src/workspace/ui';

function status(patch: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    sequence: 1, supported: true, unsupportedReason: null, platform: 'windows', architecture: 'x64', installMode: 'installer',
    current: { version: '0.12.0', channel: 'preview', releaseTag: 'v0.12.0-preview.test', sourceCommit: 'a'.repeat(40), runId: '123', runNumber: 23 },
    preferences: { automaticCheck: false, automaticDownload: false, channel: 'preview', skippedReleaseTag: null },
    phase: 'idle', operationId: 'TEST-IDLE', lastCheckedAt: null, comparison: null,
    release: { version: '0.12.1', tag: 'v0.12.1-preview.test', channel: 'preview', sourceCommit: 'b'.repeat(40), publishedAt: '2026-12-14T00:00:00Z', notes: '合成更新说明；不连接真实发布服务。', releaseUrl: 'https://github.com/flyfish-dev/opsdeck/releases/tag/v0.12.1-preview.test', package: { name: 'OpsDeck_TEST_windows_x64_setup.exe', size: 10485760, sha256: 'c'.repeat(64), kind: 'nsis', platform: 'windows', architecture: 'x64' } },
    downloadedBytes: 0, totalBytes: null, bytesPerSecond: 0, lastError: null, errorCode: null, backup: null,
    ...patch,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness(initial = status()) {
  let current = initial;
  const calls: { action: string; value?: unknown }[] = [];
  const receives: ((value: UpdateStatus) => void)[] = [];
  const intervals: (() => void)[] = [];
  const unlistened: number[] = [];
  const removedTimers: unknown[] = [];
  const next = (patch: Partial<UpdateStatus>) => { current = { ...current, sequence: current.sequence + 1, ...patch }; return current; };
  const transport: UpdateTransport = {
    status: async () => { calls.push({ action: 'status' }); return current; },
    listen: async receive => { const index = receives.push(receive) - 1; calls.push({ action: 'listen' }); return () => { unlistened.push(index); }; },
    check: async manual => { calls.push({ action: 'check', value: manual }); return next({ phase: 'current', comparison: 'same' }); },
    configure: async preferences => { calls.push({ action: 'configure', value: preferences }); return next({ preferences: { ...current.preferences, ...preferences } }); },
    download: async tag => { calls.push({ action: 'download', value: tag }); return next({ phase: 'downloading', operationId: 'TEST-DOWNLOAD' }); },
    cancel: async operationId => { calls.push({ action: 'cancel', value: operationId }); return next({ phase: 'cancelled', operationId }); },
    skip: async tag => { calls.push({ action: 'skip', value: tag }); return next({ phase: 'current', preferences: { ...current.preferences, skippedReleaseTag: tag } }); },
    install: async input => { calls.push({ action: 'install', value: input }); return next({ phase: 'installer_opened' }); },
    reveal: async tag => { calls.push({ action: 'reveal', value: tag }); return current; },
  };
  const controller = new UpdateController({ desktop: true, transport,
    schedule: (tick, milliseconds) => { assert.equal(milliseconds, 3600000); intervals.push(tick); return intervals.length as unknown as ReturnType<typeof setInterval>; },
    unschedule: timer => { removedTimers.push(timer); },
  });
  const emit = (value: UpdateStatus) => { current = value; receives.at(-1)?.(value); };
  return { transport, controller, calls, receives, intervals, unlistened, removedTimers, emit };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('web and portable HTML neither contact native update services nor start background checks', async () => {
  const h = harness();
  const controller = new UpdateController({ desktop: false, transport: h.transport });
  await controller.start();
  assert.deepEqual(h.calls, []);
  assert.equal(controller.getSnapshot().desktop, false);
  assert.equal(controller.getSnapshot().initializing, false);
  await assert.rejects(controller.check(), /仅适用于桌面/);
  assert.deepEqual(h.calls, []);
  const html = renderToStaticMarkup(createElement(UpdatesPanel));
  assert.match(html, /当前浏览器或离线 HTML 不会连接桌面更新服务/);
  assert.match(html, /https:\/\/opsdeck.flyfish.group\/download/);
  assert.doesNotMatch(html, /type="checkbox"|正在下载更新|备份并启动安装器/);
});

test('listener is attached before status and an older status response cannot replace a newer ready event', async () => {
  const h = harness();
  h.transport.listen = async receive => { h.calls.push({ action: 'listen' }); receive(status({ sequence: 5, phase: 'ready', operationId: 'TEST-READY' })); return () => {}; };
  h.transport.status = async () => { h.calls.push({ action: 'status' }); return status({ sequence: 1 }); };
  await h.controller.start();
  assert.deepEqual(h.calls.map(call => call.action), ['listen', 'status']);
  assert.equal(h.controller.getSnapshot().status?.sequence, 5);
  assert.equal(h.controller.getSnapshot().status?.phase, 'ready');
  h.controller.stop();
});

test('late check results and late old-operation events do not replace a newer operation', async () => {
  const h = harness(), reply = deferred<UpdateStatus>();
  h.transport.check = async manual => { h.calls.push({ action: 'check', value: manual }); return reply.promise; };
  await h.controller.start();
  const first = h.controller.check(true), duplicate = h.controller.check(true);
  assert.equal(first, duplicate);
  await flush();
  h.emit(status({ sequence: 4, phase: 'available', operationId: 'TEST-NEW', comparison: 'newer' }));
  reply.resolve(status({ sequence: 2, phase: 'current', operationId: 'TEST-OLD' }));
  await first;
  h.emit(status({ sequence: 3, phase: 'checking', operationId: 'TEST-OLD' }));
  assert.equal(h.controller.getSnapshot().status?.operationId, 'TEST-NEW');
  assert.equal(h.controller.getSnapshot().status?.phase, 'available');
  assert.equal(h.calls.filter(call => call.action === 'check').length, 1);
  assert.deepEqual(h.controller.getSnapshot().pending, []);
  h.controller.stop();
});

test('explicit cancel remains authoritative when an old download rejects after cancellation', async () => {
  const h = harness(), download = deferred<UpdateStatus>();
  h.transport.download = async tag => { h.calls.push({ action: 'download', value: tag }); return download.promise; };
  await h.controller.start();
  const work = h.controller.download('v0.12.1-preview.test');
  const rejected = assert.rejects(work, /cancelled/);
  await flush();
  h.emit(status({ sequence: 4, phase: 'downloading', operationId: 'TEST-DOWNLOAD' }));
  await h.controller.cancel('TEST-DOWNLOAD');
  download.reject(new Error('cancelled old request'));
  await rejected;
  assert.equal(h.controller.getSnapshot().status?.phase, 'cancelled');
  assert.equal(h.controller.getSnapshot().requestError, null);
  assert.deepEqual(h.calls.find(call => call.action === 'cancel')?.value, 'TEST-DOWNLOAD');
  h.controller.stop();
});

test('automatic checks defer cadence and automatic downloading to native preferences, while manual check stays explicit', async () => {
  const h = harness(status({ preferences: { automaticCheck: true, automaticDownload: true, channel: 'preview', skippedReleaseTag: 'v0.12.1-preview.test' } }));
  await h.controller.start();
  assert.deepEqual(h.calls.filter(call => call.action === 'check').map(call => call.value), [false]);
  assert.equal(h.calls.some(call => call.action === 'download'), false);
  h.intervals[0](); await flush();
  assert.equal(h.calls.filter(call => call.action === 'check').length, 2);
  await h.controller.configure({ automaticCheck: false, automaticDownload: true, channel: 'preview' });
  h.intervals[0](); await flush();
  assert.equal(h.calls.filter(call => call.action === 'check').length, 2);
  await h.controller.check(true);
  assert.equal(h.calls.filter(call => call.action === 'check').at(-1)?.value, true);
  h.controller.stop();
  assert.equal(h.removedTimers.length, 1);
});

test('StrictMode-style stop during listener setup releases old listeners and ignores their later events', async () => {
  const h = harness(), listening = deferred<() => void>();
  let calls = 0, oldReceive: ((value: UpdateStatus) => void) | undefined, cleaned = 0;
  h.transport.listen = async receive => {
    if (++calls === 1) { oldReceive = receive; return listening.promise; }
    return () => { cleaned++; };
  };
  const oldStart = h.controller.start();
  h.controller.stop();
  await h.controller.start();
  listening.resolve(() => { cleaned++; });
  await oldStart;
  oldReceive?.(status({ sequence: 999, phase: 'error', lastError: 'obsolete listener' }));
  assert.equal(h.controller.getSnapshot().status?.sequence, 1);
  assert.equal(cleaned, 1);
  assert.equal(h.intervals.length, 1);
  h.controller.stop();
  assert.equal(cleaned, 2);
});

test('closing the UI detaches listeners without cancelling a native download', async () => {
  const h = harness(status({ phase: 'downloading', sequence: 4, operationId: 'TEST-DOWNLOAD' }));
  await h.controller.start();
  h.controller.stop();
  assert.equal(h.calls.some(call => call.action === 'cancel'), false);
  assert.equal(h.unlistened.length, 1);
});

test('preparing-install keeps the ledger locked after the immediate IPC response until a terminal event', async () => {
  const h = harness(status({ phase: 'ready', comparison: 'newer' }));
  h.transport.install = async () => status({ sequence: 2, phase: 'preparing_install', comparison: 'newer' });
  await h.controller.start();
  await h.controller.install({ releaseTag: 'v0.12.1-preview.test', workspaceKey: 'main', expectedRevision: 7, confirmed: true });
  assert.equal(h.controller.getSnapshot().pending.includes('install'), false);
  assert.equal(updateBlocksLedgerWrites(h.controller.getSnapshot().status), true);
  h.emit(status({ sequence: 3, phase: 'error', errorCode: 'BACKUP' }));
  assert.equal(updateBlocksLedgerWrites(h.controller.getSnapshot().status), false);
  assert.equal(updateBlocksLedgerWrites(status({ phase: 'installer_opened' })), false);
  const html = renderToStaticMarkup(createElement(EditingLockContext.Provider, { value: true }, createElement(Form, { onSubmit: () => {}, children: createElement('input', { name: 'record', defaultValue: 'existing record' }) })));
  assert.match(html, /<fieldset disabled="">/);
  assert.match(html, /value="existing record"/);
  h.controller.stop();
});

test('the global update shortcut only matches deliberate Ctrl or Command Shift U and ignores repeated/composing keys', () => {
  const key = { key: 'U', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, repeat: false, isComposing: false };
  assert.equal(isUpdateShortcut(key), true);
  assert.equal(isUpdateShortcut({ ...key, ctrlKey: false, metaKey: true }), true);
  for (const other of [{ ...key, shiftKey: false }, { ...key, altKey: true }, { ...key, repeat: true }, { ...key, isComposing: true }, { ...key, ctrlKey: false }, { ...key, key: 'k' }]) assert.equal(isUpdateShortcut(other), false);
  const h = harness();
  const updates: WorkspaceUpdates = { controller: h.controller, view: h.controller.getSnapshot(), workspace: { key: 'main', id: 'TEST', name: '测试', revision: 1 }, blockers: { saving: false, importing: false, dirtyForms: 0, pendingForms: 0 }, open: () => {}, install: async () => {} };
  const html = renderToStaticMarkup(createElement(UpdateIndicator, { updates }));
  assert.match(html, /aria-keyshortcuts="Control\+Shift\+U Meta\+Shift\+U"/);
  assert.match(html, /title="打开应用与更新（(?:Ctrl|Command)\+Shift\+U）"/);
});

test('install gate rejects dirty forms, pending writes, import previews, changed revisions and changed workspaces', () => {
  const clean = { saving: false, importing: false, dirtyForms: 0, pendingForms: 0 };
  const input: UpdateInstallRequest = { releaseTag: 'v0.12.1-preview.test', workspaceKey: 'main', expectedRevision: 7, confirmed: true };
  assert.equal(updateInstallBlockedReason(clean), null);
  for (const blockers of [{ ...clean, saving: true }, { ...clean, pendingForms: 1 }, { ...clean, importing: true }, { ...clean, dirtyForms: 1 }]) {
    assert.throws(() => assertUpdateInstallRequest(input, { key: 'main', revision: 7 }, blockers), /保存|导入|编辑/);
  }
  assert.throws(() => assertUpdateInstallRequest(input, { key: 'main', revision: 8 }, clean), /版本已经变化/);
  assert.throws(() => assertUpdateInstallRequest(input, { key: 'demo', revision: 7 }, clean), /账套/);
  assert.throws(() => assertUpdateInstallRequest({ ...input, confirmed: false } as unknown as UpdateInstallRequest, { key: 'main', revision: 7 }, clean), /确认/);
  assert.doesNotThrow(() => assertUpdateInstallRequest(input, { key: 'main', revision: 7 }, clean));
});

test('manual tax fields outside a Form remain dirty until reverted, cleared after save, or removed on cancel', () => {
  const tracker = new InputEditTracker<string>();
  tracker.remember('official-reference', '');
  tracker.change('official-reference', 'TEST-UNSAVED', '');
  tracker.change('official-evidence', 'test.json:120:1000', '');
  assert.equal(tracker.dirty, true);
  tracker.change('official-reference', '', '');
  assert.equal(tracker.dirty, true, 'removing reference alone does not silently discard selected evidence');
  tracker.refresh(key => key === 'official-evidence' ? null : '');
  assert.equal(tracker.dirty, false, 'switching away from cancelled or saved fields releases the install guard');
  tracker.remember('followup-note', '');
  tracker.change('followup-note', 'unsaved followup', '');
  tracker.refresh(() => '');
  assert.equal(tracker.dirty, false, 'a successful form clearing its inputs no longer blocks install');
});

function panel(value: UpdateStatus, patch: Partial<WorkspaceUpdates> = {}) {
  const controller = harness(value).controller;
  const view: UpdateViewState = { desktop: true, initializing: false, pending: [], requestError: null, status: value };
  const updates: WorkspaceUpdates = { controller, view, workspace: { key: 'main', id: 'TEST-BOOK', name: '虚构更新测试账套', revision: 7 }, blockers: { saving: false, importing: false, dirtyForms: 0, pendingForms: 0 }, open: () => {}, install: async () => { throw new Error('SSR must not install'); }, ...patch };
  return renderToStaticMarkup(createElement(UpdatesPanel, { updates }));
}

test('actual update panel shows real byte progress, and indeterminate totals never invent a percentage', () => {
  const base = status({ phase: 'downloading', downloadedBytes: 5242880, totalBytes: 10485760, bytesPerSecond: 1048576 });
  const html = panel(base);
  assert.match(html, /aria-valuenow="50"/);
  assert.match(html, /5\.0 MB.*10\.0 MB/);
  assert.match(html, /1\.0 MB\/s/);
  assert.match(html, /取消下载/);
  assert.match(html, /<select[^>]*disabled=""/);
  const unknown = panel({ ...base, totalBytes: null });
  assert.doesNotMatch(unknown, /aria-valuenow=/);
  assert.match(unknown, /总大小待确认/);
  assert.doesNotMatch(panel({ ...base, phase: 'verifying' }), /aria-valuenow=/);
});

test('actual ready panel requires explicit confirmation and explains native backup scope and dirty input', () => {
  const html = panel(status({ phase: 'ready', comparison: 'newer' }), { blockers: { saving: false, importing: false, dirtyForms: 1, pendingForms: 0 } });
  assert.match(html, /不含独立税务网关任务/);
  assert.match(html, /还有未保存的表单/);
  assert.match(html, /备份并启动安装器/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>[\s\S]*?备份并启动安装器/);
  assert.doesNotMatch(html, /type="checkbox"[^>]*checked=""[^>]*\/?>[^]*已保存或取消/);
  assert.match(html, /稍后安装/);
});

test('installer handoff never claims update success, and Linux describes manual package handling', () => {
  const html = panel(status({ phase: 'installer_opened', comparison: 'newer' }));
  assert.match(html, /安装器已启动/);
  assert.match(html, /当前仍在运行原版本/);
  assert.doesNotMatch(html, /更新成功|已经升级|重启已完成/);
  const linux = panel(status({ phase: 'installer_opened', installMode: 'manual', platform: 'linux', comparison: 'newer' }));
  assert.match(linux, /手动更新/);
  assert.match(linux, /没有自动提权或替换程序/);
});

test('only explicit native install-retry error categories offer retry, without trusting a backup path', () => {
  for (const errorCode of ['BACKUP', 'INSTALLER', 'REVALIDATION']) {
    const html = panel(status({ phase: 'error', comparison: 'newer', errorCode, lastError: 'synthetic failure', backup: null }));
    assert.match(html, /重试安装/);
    assert.match(html, /重新核对发行信息、校验安装包并创建备份/);
  }
  const html = panel(status({ phase: 'error', comparison: 'newer', errorCode: 'HASH', backup: { path: 'TEST-BACKUP', createdAt: '2026-12-14T00:00:00Z', workspaceKey: 'main', revision: 7 } }));
  assert.doesNotMatch(html, /重试安装/);
  assert.match(html, /重新下载并校验/);
});

test('skipped and unknown releases are not described as latest, and release notes render only as escaped text', () => {
  const skipped = status({ phase: 'current', comparison: 'newer', preferences: { automaticCheck: true, automaticDownload: false, channel: 'preview', skippedReleaseTag: 'v0.12.1-preview.test' } });
  assert.equal(updateHeading(skipped), '已跳过此版本');
  assert.match(panel(skipped), /手动检查仍可查看并下载此版本/);
  assert.doesNotMatch(panel(skipped), /当前已是最新版本/);
  assert.doesNotMatch(panel(status({ phase: 'current', comparison: 'unknown' })), /当前已是最新版本/);
  const dangerous = status();
  dangerous.release = { ...dangerous.release!, notes: '<script>alert("synthetic")</script>', releaseUrl: 'javascript:alert(1)' };
  const html = panel(dangerous);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|href="javascript:/);
  assert.match(html, /v0\.12\.0-preview\.test/);
});
