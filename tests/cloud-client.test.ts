import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createEmptyState } from '../src/core';
import type { PlatformState } from '../src/core/types';
import { encodeBackup, sha256, toBase64, type BackupPayload } from '../src/platform/backup';
import { restoreWorkspaceBackup } from '../src/platform/recovery';
import { CloudController, applyCloudRestoreSession, assertCloudKeepLocal, assertCloudRestoreBinding, cloudBookSummary, cloudIsConfirmed, cloudRestoreBlockedReason, discardCloudRestoreBytes, isCloudShortcut, publicCloudStatus, validateCloudRestore } from '../src/platform/cloud';
import type { CloudPreparedRestore, CloudStatus, CloudTransport, CloudWorkspace } from '../src/platform/cloud';
import { CloudExitDrawer, CloudIndicator, CloudRestoreComparison, CloudSyncPanel, cloudHeading } from '../src/workspace/CloudSync';
import type { WorkspaceCloud } from '../src/workspace/CloudSync';
import { RecoveryScreen } from '../src/workspace/Recovery';

const emptyBlockers = { saving: false, importing: false, updatePreparing: false, dirtyForms: 0, pendingForms: 0 };
const workspace: CloudWorkspace = { key: 'main', id: 'local-book', name: '测试账套', revision: 7, readable: true };
function status(patch: Partial<CloudStatus> = {}): CloudStatus {
  return {
    sequence: 1, supported: true, enabled: false, vaultId: null, keyStored: false, phase: 'unconfigured',
    localRevision: 7, pendingRevision: null, syncedRevision: null, lastSyncedAt: null, nextRetryAt: null,
    headSnapshotId: null, remoteSnapshotId: null, uploadedBytes: 0, totalBytes: 0,
    usedBytes: 0, quotaBytes: 2147483648, errorCode: null, message: null, ...patch,
  };
}
const connected = (patch: Partial<CloudStatus> = {}) => status({ enabled: true, vaultId: 'fixture-vault', phase: 'idle', ...patch });
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness(initial = status(), scope: 'main' | 'demo' = 'main') {
  let current = initial, workspaceKey = scope;
  const calls: { action: string; value?: unknown }[] = [];
  const receives: ((value: CloudStatus) => void)[] = [], closeRequests: (() => void)[] = [];
  const intervals: (() => void)[] = [], removals: string[] = [];
  const next = (patch: Partial<CloudStatus>) => { current = { ...current, sequence: current.sequence + 1, ...patch }; return current; };
  const transport: CloudTransport = {
    status: async () => { calls.push({ action: 'status' }); return current; },
    listen: async receive => { receives.push(receive); calls.push({ action: 'listen' }); return () => { removals.push('listen'); }; },
    listenClose: async receive => { closeRequests.push(receive); calls.push({ action: 'listenClose' }); return () => { removals.push('close'); }; },
    generateRecovery: async () => { calls.push({ action: 'generate' }); return { vaultId: 'fixture-vault', recoveryKey: 'TEST-ONLY-RECOVERY-KEY' }; },
    connect: async () => { calls.push({ action: 'connect' }); return next({ enabled: true, phase: 'idle', vaultId: 'fixture-vault' }); },
    unlock: async () => { calls.push({ action: 'unlock' }); return next({ phase: 'idle' }); },
    pause: async paused => { calls.push({ action: 'pause', value: paused }); return next({ phase: paused ? 'paused' : 'pending' }); },
    sync: async () => { calls.push({ action: 'sync' }); return next({ phase: 'pending', pendingRevision: 7 }); },
    history: async cursor => { calls.push({ action: 'history', value: cursor }); return { snapshots: [], cursor: null }; },
    prepareRestore: async () => { throw new Error('supply a verified fixture'); },
    validateRestore: async (token, revision) => { calls.push({ action: 'validateRestore', value: { token, revision } }); return current; },
    cancelRestore: async token => { calls.push({ action: 'cancelRestore', value: token }); return next({ phase: 'paused' }); },
    finishRestore: async (token, revision) => { calls.push({ action: 'finishRestore', value: { token, revision } }); return next({ phase: 'pending', localRevision: revision, pendingRevision: revision }); },
    keepLocal: async input => { calls.push({ action: 'keepLocal', value: input }); return next({ phase: 'pending', pendingRevision: input.expectedRevision }); },
    exit: async allowUnsynced => { calls.push({ action: 'exit', value: allowUnsynced }); },
  };
  const controller = new CloudController({ desktop: true, transport, workspace: () => workspaceKey,
    schedule: (tick, ms) => { assert.equal(ms, 10_000); intervals.push(tick); return intervals.length as unknown as ReturnType<typeof setInterval>; },
    unschedule: () => { removals.push('timer'); },
  });
  const emit = (value: CloudStatus) => { current = value; receives.at(-1)?.(value); };
  return { controller, transport, calls, receives, closeRequests, intervals, removals, emit, setWorkspace: (key: 'main' | 'demo') => { workspaceKey = key; } };
}
function panel(h = harness(), patch: Partial<WorkspaceCloud> = {}): WorkspaceCloud {
  return {
    controller: h.controller, view: { ...h.controller.getSnapshot(), initializing: false, status: status() },
    workspace, currentSummary: null, blockers: emptyBlockers, open: () => {}, close: async () => {},
    restore: { stage: null, preview: null, outcome: null, error: null },
    prepareRestore: async () => {}, confirmRestore: async () => {}, cancelRestore: async () => {},
    retryRestoreConfirmation: async () => {}, keepLocal: async () => {}, ...patch,
  };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const render = (cloud: WorkspaceCloud) => renderToStaticMarkup(createElement(CloudSyncPanel, { cloud }));

test('browser cloud controls neither initialize IPC nor claim a configured vault', async () => {
  const h = harness(), controller = new CloudController({ desktop: false, transport: h.transport });
  await controller.start();
  await assert.rejects(controller.generateRecovery('TEST-INVITE'), /仅适用于桌面正式账套/);
  await assert.rejects(controller.sync(), /仅适用于桌面正式账套/);
  await assert.rejects(controller.exit(true), /仅适用于桌面正式账套/);
  assert.deepEqual(h.calls, []);
  const html = renderToStaticMarkup(createElement(CloudSyncPanel));
  assert.match(html, /浏览器、官网演示和离线 HTML 不连接/);
  assert.doesNotMatch(html, /type="password"|当前保存已获云端确认|生成恢复密钥/);
});
test('demo scope cannot enroll, sync or read main-cloud history while status remains observable', async () => {
  const h = harness(connected(), 'demo');
  await h.controller.start();
  await assert.rejects(h.controller.connect({ recoveryKey: 'TEST-KEY', invitation: null, confirmed: true, remember: false }), /演示账套/);
  await assert.rejects(h.controller.sync(), /演示账套/);
  await assert.rejects(h.controller.history(), /演示账套/);
  await assert.rejects(h.controller.prepareRestore('fixture', 7), /演示账套/);
  assert.equal(h.calls.some(call => ['connect', 'sync', 'history'].includes(call.action)), false);
  await h.controller.cancelRestore('cleanup-main-token');
  assert.equal(h.calls.at(-1)?.action, 'cancelRestore');
  const html = render(panel(h, { workspace: { ...workspace, key: 'demo' } }));
  assert.match(html, /演示账套不连接云空间/);
  assert.doesNotMatch(html, /预览恢复|开通邀请码/);
  h.controller.stop();
});
test('cloud listener precedes status and stale replies cannot replace a later acknowledged state', async () => {
  const h = harness();
  h.transport.listen = async receive => { h.calls.push({ action: 'listen' }); receive(connected({ sequence: 8, phase: 'pending' })); return () => {}; };
  h.transport.status = async () => { h.calls.push({ action: 'status' }); return status({ sequence: 1 }); };
  await h.controller.start();
  assert.deepEqual(h.calls.map(call => call.action), ['listen', 'listenClose', 'status']);
  assert.equal(h.controller.getSnapshot().status?.sequence, 8);
  assert.equal(h.controller.getSnapshot().status?.enabled, true);
  h.controller.stop();
});
test('status polling never enqueues uploads and close events never exit without explicit intent', async () => {
  const h = harness(connected({ phase: 'pending', pendingRevision: 7 }));
  await h.controller.start();
  h.intervals[0](); await flush();
  assert.equal(h.calls.filter(call => call.action === 'status').length, 2);
  assert.equal(h.calls.some(call => call.action === 'sync'), false);
  h.closeRequests[0]();
  assert.equal(h.controller.getSnapshot().closeRequested, true);
  assert.equal(h.calls.some(call => call.action === 'exit'), false);
  h.controller.dismissClose();
  assert.equal(h.controller.getSnapshot().closeRequested, false);
  await h.controller.exit(false);
  await h.controller.exit(true);
  assert.deepEqual(h.calls.filter(call => call.action === 'exit').map(call => call.value), [false, true]);
  h.controller.stop();
  assert.deepEqual(h.removals.sort(), ['close', 'listen', 'timer']);
  assert.equal(h.calls.some(call => call.action === 'pause' || call.action === 'cancelRestore'), false);
});
test('strict-mode cleanup detaches a late close listener and ignores old process events', async () => {
  const h = harness(), waiting = deferred<() => void>();
  let oldClose: (() => void) | undefined, oldReceive: ((value: CloudStatus) => void) | undefined, removed = 0, starts = 0;
  h.transport.listen = async receive => { if (!oldReceive) oldReceive = receive; return () => { removed++; }; };
  h.transport.listenClose = async receive => { if (++starts === 1) { oldClose = receive; return waiting.promise; } return () => { removed++; }; };
  const first = h.controller.start(); await flush();
  h.controller.stop();
  await h.controller.start();
  waiting.resolve(() => { removed++; }); await first;
  oldClose?.(); oldReceive?.(connected({ sequence: 900 }));
  assert.equal(h.controller.getSnapshot().closeRequested, false);
  assert.equal(h.controller.getSnapshot().status?.enabled, false);
  assert.equal(h.intervals.length, 1);
  h.controller.stop(); assert.equal(removed, 4);
});
test('generated recovery data stays outside public status and failed secrets are redacted', async () => {
  const h = harness(); await h.controller.start();
  const generated = await h.controller.generateRecovery('TEST-PRIVATE-INVITE');
  assert.equal(generated.recoveryKey, 'TEST-ONLY-RECOVERY-KEY');
  assert.equal(h.controller.getSnapshot().status?.enabled, false);
  assert.doesNotMatch(JSON.stringify(h.controller.getSnapshot()), /TEST-ONLY-RECOVERY-KEY|TEST-PRIVATE-INVITE/);
  h.transport.connect = async input => { throw new Error('rejected ' + input.recoveryKey + ' / ' + input.invitation); };
  await assert.rejects(h.controller.connect({ recoveryKey: generated.recoveryKey, invitation: 'TEST-PRIVATE-INVITE', confirmed: true, remember: false }), /敏感信息已隐藏/);
  assert.doesNotMatch(JSON.stringify(h.controller.getSnapshot()), /TEST-ONLY-RECOVERY-KEY|TEST-PRIVATE-INVITE/);
  const publicValue = publicCloudStatus({ ...status(), recoveryKey: 'SHOULD-NOT-LEAK', accessToken: 'SHOULD-NOT-LEAK' } as CloudStatus);
  assert.equal(Object.hasOwn(publicValue, 'recoveryKey'), false);
  assert.equal(Object.hasOwn(publicValue, 'accessToken'), false);
  h.controller.stop();
});
test('late failed sync intent cannot replace a newer paused native status', async () => {
  const h = harness(connected()), reply = deferred<CloudStatus>();
  h.transport.sync = async () => reply.promise;
  await h.controller.start();
  const pending = h.controller.sync(), duplicate = h.controller.sync();
  assert.equal(pending, duplicate);
  const rejected = assert.rejects(pending, /late failure/);
  h.emit(connected({ sequence: 10, phase: 'paused' }));
  reply.reject(new Error('late failure')); await rejected;
  assert.equal(h.controller.getSnapshot().status?.phase, 'paused');
  assert.equal(h.controller.getSnapshot().requestError, null);
  h.controller.stop();
});
test('cloud confirmation requires native acknowledgement and the latest local saved revision', () => {
  const acknowledged = connected({ phase: 'synced', syncedRevision: 7, headSnapshotId: 'fixture-head', remoteSnapshotId: 'fixture-head', lastSyncedAt: '2026-12-14T01:00:00Z' });
  assert.equal(cloudIsConfirmed(acknowledged), true);
  assert.equal(cloudIsConfirmed({ ...acknowledged, pendingRevision: 8 }), false);
  assert.equal(cloudIsConfirmed({ ...acknowledged, remoteSnapshotId: 'newer-remote' }), false);
  assert.match(cloudHeading(acknowledged, 8), /仍待确认/);
  assert.match(cloudHeading(acknowledged, 7), /已获云端确认/);
  assert.match(cloudHeading({ ...acknowledged, phase: 'syncing' }), /正在/);
});
test('restore and keep-local guards bind actual remote head, workspace, revision and pending financial work', () => {
  const input = { expectedHeadSnapshotId: 'remote-head', expectedRevision: 7, confirmed: true as const };
  assert.doesNotThrow(() => assertCloudKeepLocal(input, workspace, emptyBlockers, 'remote-head'));
  assert.throws(() => assertCloudKeepLocal(input, workspace, emptyBlockers, 'older-local-base'), /云端版本/);
  assert.throws(() => assertCloudKeepLocal(input, { ...workspace, revision: 8 }, emptyBlockers, 'remote-head'), /版本/);
  assert.throws(() => assertCloudKeepLocal(input, { ...workspace, id: null, readable: false }, emptyBlockers, 'remote-head'), /财务校验/);
  for (const [patch, message] of [
    [{ saving: true }, /正在保存/], [{ pendingForms: 1 }, /正在保存/], [{ importing: true }, /导入/],
    [{ dirtyForms: 1 }, /未保存/], [{ updatePreparing: true }, /应用更新/],
  ] as const) assert.match(cloudRestoreBlockedReason(workspace, { ...emptyBlockers, ...patch })!, message);
  assert.match(cloudRestoreBlockedReason({ ...workspace, key: 'demo' }, emptyBlockers)!, /正式账套/);
});
async function backupFixture(demo = false) {
  const state = createEmptyState({ at: '2026-12-14T01:00:00Z' });
  state.demo = demo; state.profile.name = '合成云恢复测试';
  const bytes = new TextEncoder().encode('synthetic original receipt, not customer data'), hash = await sha256(bytes);
  state.attachments.push({ id: 'fixture-evidence', name: 'fixture.txt', size: bytes.length, mime: 'text/plain', sha256: hash, storageKey: hash, createdAt: state.createdAt });
  const payload: BackupPayload = { schema: 'indiebiz.backup.v9', createdAt: state.createdAt, state, blobs: [{ hash, content: toBase64(bytes) }] };
  const encoded = await encodeBackup(payload);
  const reply: CloudPreparedRestore = { token: 'fixture-restore-token', snapshotId: 'fixture-snapshot', headSnapshotId: 'remote-head', expectedRevision: 7, bytes: Array.from(encoded) };
  return { payload, reply };
}
test('cloud restore preview validates complete financial data and evidence without applying it', async () => {
  const { payload, reply } = await backupFixture();
  const session = await validateCloudRestore(reply, 'fixture-snapshot', workspace);
  assert.equal(session.appliedRevision, null);
  assert.equal(session.preview.expectedRevision, 7);
  assert.equal(session.preview.localBookId, workspace.id);
  assert.equal(session.preview.source.id, payload.state.id);
  assert.equal(session.preview.source.attachments, 1);
  assert.equal(session.preview.source.attachmentBytes, payload.state.attachments[0].size);
  assert.equal(session.preview.backupSha256, await sha256(session.bytes));
  assert.doesNotThrow(() => assertCloudRestoreBinding(session.preview, workspace, emptyBlockers, 'remote-head'));
  assert.throws(() => assertCloudRestoreBinding(session.preview, { ...workspace, revision: 8 }, emptyBlockers, 'remote-head'), /本机账套或数据版本/);
  assert.throws(() => assertCloudRestoreBinding(session.preview, { ...workspace, id: 'another-book' }, emptyBlockers, 'remote-head'), /本机账套/);
  assert.throws(() => assertCloudRestoreBinding(session.preview, workspace, emptyBlockers, 'changed-head'), /云端最新版本/);
  const bytes = session.bytes;
  discardCloudRestoreBytes(session);
  assert.equal(session.bytes.length, 0);
  assert.ok(bytes.every(value => value === 0));
});
test('invalid cloud snapshot identity, damaged evidence, demo scope and financial schema never yield a preview', async () => {
  const { payload, reply } = await backupFixture();
  await assert.rejects(validateCloudRestore({ ...reply, expectedRevision: 8 }, 'fixture-snapshot', workspace), /身份或数据/);
  await assert.rejects(validateCloudRestore(reply, 'different-snapshot', workspace), /身份或数据/);
  await assert.rejects(validateCloudRestore({ ...reply, bytes: [-1, 256] }, 'fixture-snapshot', workspace), /身份或数据/);
  const missing = await encodeBackup({ ...payload, blobs: [] });
  await assert.rejects(validateCloudRestore({ ...reply, bytes: Array.from(missing) }, 'fixture-snapshot', workspace), /缺少附件/);
  const damaged = await encodeBackup({ ...payload, blobs: [{ ...payload.blobs[0], content: toBase64(new TextEncoder().encode('corruption')) }] });
  await assert.rejects(validateCloudRestore({ ...reply, bytes: Array.from(damaged) }, 'fixture-snapshot', workspace), /附件校验/);
  const demo = await backupFixture(true);
  await assert.rejects(validateCloudRestore(demo.reply, 'fixture-snapshot', workspace), /正式账套与演示账套/);
  const invalid = await encodeBackup({ ...payload, state: { ...payload.state, revision: -1 } });
  await assert.rejects(validateCloudRestore({ ...reply, bytes: Array.from(invalid) }, 'fixture-snapshot', workspace));
});
test('local restore plus a failed cloud confirmation retains checkpoint and retries confirmation without a second restore', async () => {
  const { reply } = await backupFixture();
  const session = await validateCloudRestore(reply, 'fixture-snapshot', { ...workspace, id: null, readable: false });
  let revision = 7, document: unknown = '{corrupt original ledger', checkpoint: unknown;
  let restores = 0, confirms = 0, applied = 0, blobWrites = 0;
  const storage = {
    recoveryRevision: async () => revision,
    putBlob: async (hash: string, bytes: Uint8Array) => { assert.equal(await sha256(bytes), hash); blobWrites++; },
    saveState: async (_key: 'main' | 'demo', next: PlatformState, expected: number, recovery = false) => {
      assert.equal(recovery, true); assert.equal(expected, revision); checkpoint = document; document = next; revision = next.revision;
    },
  };
  const deps = {
    validateBeforeApply: async () => {},
    restore: async (bytes: Uint8Array, expectedRevision: number) => { restores++; return restoreWorkspaceBackup({ key: 'main', bytes, expectedRevision }, storage); },
    applied: () => { applied++; },
    finish: async (_token: string, appliedRevision: number) => {
      confirms++; assert.equal(appliedRevision, 8);
      if (confirms === 1) throw new Error('synthetic network failure after local commit');
      return connected({ phase: 'pending', localRevision: 8, pendingRevision: 8 });
    },
  };
  await assert.rejects(applyCloudRestoreSession(session, deps), /after local commit/);
  assert.equal(session.appliedRevision, 8);
  assert.equal(session.bytes.length, 0);
  assert.equal(checkpoint, '{corrupt original ledger');
  assert.equal((document as PlatformState).revision, 8);
  const result = await applyCloudRestoreSession(session, deps);
  assert.equal(result.phase, 'pending');
  assert.equal(cloudIsConfirmed(result), false);
  assert.deepEqual({ restores, confirms, applied, blobWrites }, { restores: 1, confirms: 2, applied: 1, blobWrites: 1 });
});
test('failure before local commit keeps restore session unapplied and never calls cloud finish', async () => {
  const { reply } = await backupFixture(), session = await validateCloudRestore(reply, 'fixture-snapshot', workspace);
  let finishes = 0;
  await assert.rejects(applyCloudRestoreSession(session, {
    validateBeforeApply: async () => {},
    restore: async () => { throw new Error('synthetic CAS revision conflict'); },
    applied: () => { throw new Error('must not publish'); },
    finish: async () => { finishes++; return connected(); },
  }), /CAS/);
  assert.equal(session.appliedRevision, null); assert.ok(session.bytes.length > 0); assert.equal(finishes, 0);
  discardCloudRestoreBytes(session);
});
test('actual setup and locked panels use explicit actions without invented cloud-ready state', () => {
  const h = harness(), base = panel(h);
  const html = render(base);
  assert.match(html, /尚未启用云同步|开通邀请码|生成恢复密钥/);
  assert.doesNotMatch(html, /当前保存已获云端确认|文件已保存|TEST-ONLY-RECOVERY-KEY/);
  const locked = render(panel(h, { view: { ...base.view, status: connected({ phase: 'locked' }) } }));
  assert.match(locked, /解锁此设备的云同步|系统凭据库/);
  assert.doesNotMatch(locked, /读取云端历史|预览恢复/);
});
test('actual progress and restore panels distinguish partial upload, preview and already-applied recovery', async () => {
  const h = harness(), base = panel(h);
  const transfer = render(panel(h, { view: { ...base.view, status: connected({ phase: 'syncing', uploadedBytes: 50, totalBytes: 100 }) } }));
  assert.match(transfer, /aria-valuenow="50"/);
  assert.match(transfer, /上传结束后仍需云端确认/);
  const unknown = render(panel(h, { view: { ...base.view, status: connected({ phase: 'syncing', uploadedBytes: 50, totalBytes: 0 }) } }));
  assert.doesNotMatch(unknown, /aria-valuenow=/);
  const { payload, reply } = await backupFixture(), session = await validateCloudRestore(reply, 'fixture-snapshot', workspace);
  const preview = render(panel(h, { view: { ...base.view, status: connected({ phase: 'restoring', remoteSnapshotId: 'remote-head' }) }, currentSummary: cloudBookSummary(payload.state),
    restore: { stage: 'preview', preview: session.preview, outcome: null, error: null } }));
  assert.match(preview, /保留检查点并恢复|独立税务网关任务/);
  assert.match(preview, /disabled=""[^>]*><svg[^]*?保留检查点并恢复/);
  const applied = render(panel(h, { view: { ...base.view, status: connected({ phase: 'restoring', localRevision: 8 }) }, workspace: { ...workspace, revision: 8 },
    restore: { stage: 'applied', preview: session.preview, outcome: { snapshotId: session.preview.snapshotId, appliedRevision: 8, cloudConfirmed: false, message: '本机已恢复，云端确认未完成。' }, error: 'synthetic network error' } }));
  assert.match(applied, /重试云端确认|保留本机并暂停同步/);
  assert.match(applied, /核对同步方向|以本机版本继续同步…/);
  assert.doesNotMatch(applied, /保留检查点并恢复/);
  assert.match(renderToStaticMarkup(createElement(CloudRestoreComparison, { preview: session.preview, current: null })), /当前账套无法读取/);
  discardCloudRestoreBytes(session);
});
test('an interrupted restore remains paused but permits fresh history and preview even when the local book is unreadable', () => {
  const h = harness(), base = panel(h);
  const html = render(panel(h, {
    view: { ...base.view, status: connected({ phase: 'restoring', localRevision: 7, remoteSnapshotId: 'remote-head' }) },
    workspace: { ...workspace, id: null, readable: false },
  }));
  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  const history = buttons.find(button => button.includes('读取云端历史'));
  assert.ok(history);
  assert.doesNotMatch(history, /disabled=/);
  assert.match(html, /上次云端恢复尚未确认|自动上传保持暂停/);
  const sync = buttons.find(button => button.includes('立即同步'));
  assert.ok(sync);
  assert.match(sync, /disabled=/);
  const keepLocal = buttons.find(button => button.includes('以本机版本继续同步…'));
  assert.ok(keepLocal);
  assert.match(keepLocal, /disabled=/);
  assert.doesNotMatch(html, /当前保存已获云端确认|本机恢复已完成/);
});
test('actual recovery screen exposes cloud access even when the financial document is unreadable', () => {
  const html = renderToStaticMarkup(createElement(RecoveryScreen, { error: 'synthetic unreadable document', demo: false, busy: false, onRetry: async () => {}, onRestore: async () => {}, onCloud: () => {} }));
  assert.match(html, /打开云端同步与恢复|原始记录检查点/);
});
test('cloud shortcut is deliberate and discoverable without matching the existing search shortcut', () => {
  const base = { key: 'K', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, repeat: false, isComposing: false };
  assert.equal(isCloudShortcut(base), true);
  assert.equal(isCloudShortcut({ ...base, ctrlKey: false, metaKey: true }), true);
  for (const patch of [{ shiftKey: false }, { altKey: true }, { repeat: true }, { isComposing: true }, { ctrlKey: false }, { key: 'u' }]) assert.equal(isCloudShortcut({ ...base, ...patch }), false);
  const html = renderToStaticMarkup(createElement(CloudIndicator, { cloud: panel() }));
  assert.match(html, /Control\+Shift\+K Meta\+Shift\+K/);
});
test('close prompt blocks wait-for-sync with dirty work and never equates local durability with cloud acknowledgement', () => {
  const base = panel(), cloud = { ...base, view: { ...base.view, status: connected({ phase: 'pending', pendingRevision: 7 }), closeRequested: true }, blockers: { ...emptyBlockers, dirtyForms: 1 } };
  const html = renderToStaticMarkup(createElement(CloudExitDrawer, { cloud }));
  assert.match(html, /尚未保存的表单|未保存的表单|未确认的导入/);
  assert.match(html, /放弃未保存编辑，仅保留本机已保存并退出/);
  assert.match(html, /disabled=""[^>]*><svg[^]*?同步完成后退出/);
  assert.match(html, /操作系统强制关闭不能保证完成上传/);
});

test('a failed authoritative cloud preflight leaves all financial bytes unapplied and cannot call finish', async () => {
  const { reply } = await backupFixture(), session = await validateCloudRestore(reply, 'fixture-snapshot', workspace);
  let validations = 0, restores = 0, finishes = 0;
  const original = new Uint8Array(session.bytes);
  await assert.rejects(applyCloudRestoreSession(session, {
    validateBeforeApply: async () => { validations++; throw new Error('remote head changed after preview'); },
    restore: async () => { restores++; throw new Error('must not write'); },
    applied: () => { throw new Error('must not publish'); },
    finish: async () => { finishes++; return connected(); },
  }), /remote head changed/);
  assert.deepEqual({ validations, restores, finishes }, { validations: 1, restores: 0, finishes: 0 });
  assert.equal(session.appliedRevision, null);
  assert.deepEqual(session.bytes, original);
  discardCloudRestoreBytes(session);
});
