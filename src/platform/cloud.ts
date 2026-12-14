import { validateState } from '../core';
import type { PlatformState } from '../core/types';
import { decodeBackup, sha256 } from './backup';
import { assertWorkspaceDocument, type WorkspaceKey } from './storage';

export type CloudPhase = 'unconfigured' | 'locked' | 'idle' | 'pending' | 'syncing' | 'synced' | 'paused' | 'retrying' | 'conflict' | 'quota' | 'error' | 'restoring';
export interface CloudStatus {
  sequence: number;
  supported: boolean;
  enabled: boolean;
  vaultId: string | null;
  keyStored: boolean;
  phase: CloudPhase;
  localRevision: number | null;
  pendingRevision: number | null;
  syncedRevision: number | null;
  lastSyncedAt: string | null;
  nextRetryAt: string | null;
  headSnapshotId: string | null;
  remoteSnapshotId: string | null;
  uploadedBytes: number;
  totalBytes: number;
  usedBytes: number;
  quotaBytes: number;
  errorCode: string | null;
  message: string | null;
}
export interface CloudRecoveryKey { vaultId: string; recoveryKey: string; }
export interface CloudSnapshot {
  id: string; createdAt: string; head: boolean; baseSnapshotId: string | null;
  manifestHash: string; objectHashes: string[];
}
export interface CloudHistory { snapshots: CloudSnapshot[]; cursor: string | null; }
export interface CloudPreparedRestore {
  token: string; snapshotId: string; headSnapshotId: string | null;
  expectedRevision: number; bytes: number[];
}
export interface CloudConnectInput { recoveryKey: string; invitation: string | null; confirmed: true; remember: boolean; }
export interface CloudKeepLocalInput { expectedHeadSnapshotId: string | null; expectedRevision: number; confirmed: true; }
export interface CloudTransport {
  status(): Promise<CloudStatus>;
  listen(receive: (status: CloudStatus) => void): Promise<() => void>;
  listenClose?(receive: () => void): Promise<() => void>;
  generateRecovery(invitation: string): Promise<CloudRecoveryKey>;
  connect(input: CloudConnectInput): Promise<CloudStatus>;
  unlock(recoveryKey: string, remember: boolean): Promise<CloudStatus>;
  pause(paused: boolean): Promise<CloudStatus>;
  sync(): Promise<CloudStatus>;
  history(cursor: string | null): Promise<CloudHistory>;
  prepareRestore(snapshotId: string, expectedRevision: number): Promise<CloudPreparedRestore>;
  validateRestore(token: string, expectedRevision: number): Promise<CloudStatus>;
  cancelRestore(token: string): Promise<CloudStatus>;
  finishRestore(token: string, appliedRevision: number): Promise<CloudStatus>;
  keepLocal(input: CloudKeepLocalInput): Promise<CloudStatus>;
  exit(allowUnsynced: boolean): Promise<void>;
}
export type CloudAction = 'status' | 'generate' | 'connect' | 'unlock' | 'pause' | 'sync' | 'history' | 'prepare' | 'validateRestore' | 'cancelRestore' | 'finishRestore' | 'keepLocal' | 'exit';
export interface CloudViewState {
  desktop: boolean; initializing: boolean; status: CloudStatus | null;
  pending: readonly CloudAction[]; requestError: string | null;
  closeRequested: boolean;
}
export interface CloudWorkspace {
  key: WorkspaceKey; id: string | null; name: string;
  revision: number | null; readable: boolean;
}
export interface CloudRestoreBlockers {
  saving: boolean; importing: boolean; updatePreparing: boolean;
  dirtyForms: number; pendingForms: number;
}
export interface CloudBookSummary {
  id: string; name: string; revision: number; createdAt: string; updatedAt: string;
  contracts: number; invoices: number; transactions: number; vouchers: number;
  attachments: number; attachmentBytes: number; filings: number; annualReports: number;
}
export interface CloudRestorePreview {
  token: string; snapshotId: string; headSnapshotId: string | null;
  expectedRevision: number; localBookId: string | null;
  backupCreatedAt: string; backupSha256: string; byteLength: number;
  source: CloudBookSummary;
}
export interface CloudRestoreSession {
  preview: CloudRestorePreview;
  bytes: Uint8Array;
  appliedRevision: number | null;
}
export type CloudRestoreStage = 'preparing' | 'preview' | 'applying' | 'confirming' | 'applied' | 'cleanup' | 'cancelling';
export interface CloudRestoreOutcome { snapshotId: string; appliedRevision: number; cloudConfirmed: boolean; message: string; }

const phases = new Set<CloudPhase>(['unconfigured', 'locked', 'idle', 'pending', 'syncing', 'synced', 'paused', 'retrying', 'conflict', 'quota', 'error', 'restoring']);
const safeRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < Number.MAX_SAFE_INTEGER;
const nullableText = (value: unknown) => value === null || typeof value === 'string';
export function cloudErrorText(error: unknown, secrets: readonly (string | null | undefined)[] = []): string {
  let message = error instanceof Error ? error.message : typeof error === 'string' ? error : '云同步操作未完成，请重试。';
  for (const secret of secrets) if (secret) message = message.split(secret).join('[敏感信息已隐藏]');
  return message;
}

/** Pick only the public contract: never retain unexpected credentials in application state. */
export function publicCloudStatus(value: CloudStatus): CloudStatus {
  if (!value || !Number.isSafeInteger(value.sequence) || value.sequence < 0 ||
      typeof value.supported !== 'boolean' || typeof value.enabled !== 'boolean' || typeof value.keyStored !== 'boolean' ||
      !phases.has(value.phase) || ![value.localRevision, value.pendingRevision, value.syncedRevision].every(item => item === null || safeRevision(item)) ||
      ![value.uploadedBytes, value.totalBytes, value.usedBytes, value.quotaBytes].every(item => Number.isSafeInteger(item) && item >= 0) ||
      ![value.vaultId, value.lastSyncedAt, value.nextRetryAt, value.headSnapshotId, value.remoteSnapshotId, value.errorCode, value.message].every(nullableText)) {
    throw new Error('云同步服务返回了无法识别的状态，请重新连接。');
  }
  return {
    sequence: value.sequence, supported: value.supported, enabled: value.enabled, vaultId: value.vaultId,
    keyStored: value.keyStored, phase: value.phase, localRevision: value.localRevision, pendingRevision: value.pendingRevision,
    syncedRevision: value.syncedRevision, lastSyncedAt: value.lastSyncedAt, nextRetryAt: value.nextRetryAt,
    headSnapshotId: value.headSnapshotId, remoteSnapshotId: value.remoteSnapshotId, uploadedBytes: value.uploadedBytes,
    totalBytes: value.totalBytes, usedBytes: value.usedBytes, quotaBytes: value.quotaBytes, errorCode: value.errorCode, message: value.message,
  };
}
export function cloudIsConfirmed(status: CloudStatus): boolean {
  return status.enabled && status.phase === 'synced' && status.localRevision !== null &&
    status.localRevision === status.syncedRevision && status.pendingRevision === null &&
    !!status.headSnapshotId && status.headSnapshotId === status.remoteSnapshotId && !!status.lastSyncedAt;
}
export function isCloudShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'repeat' | 'isComposing'>): boolean {
  return !event.repeat && !event.isComposing && !event.altKey && (event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'k';
}
export function cloudRestoreBlockedReason(workspace: CloudWorkspace, blockers: CloudRestoreBlockers): string | null {
  if (workspace.key !== 'main') return '云同步只用于桌面正式账套，请先返回我的账套。';
  if (blockers.updatePreparing) return '正在准备应用更新，请等待安装交接结束后再处理云端恢复。';
  if (blockers.saving || blockers.pendingForms > 0) return '正在保存资料，请等待完成后再恢复或处理冲突。';
  if (blockers.importing) return '流水导入仍在解析或等待确认，请先完成或取消导入。';
  if (blockers.dirtyForms > 0) return '还有未保存的表单，请先保存或取消编辑。';
  return null;
}
export function assertCloudRestoreBinding(
  preview: CloudRestorePreview, workspace: CloudWorkspace, blockers: CloudRestoreBlockers,
  latestRemoteHead: string | null | undefined,
): void {
  const blocked = cloudRestoreBlockedReason(workspace, blockers);
  if (blocked) throw new Error(blocked);
  if (workspace.id !== preview.localBookId || workspace.revision !== preview.expectedRevision) {
    throw new Error('本机账套或数据版本已变化，请取消预览并重新读取云端快照。');
  }
  if (latestRemoteHead === undefined || latestRemoteHead !== preview.headSnapshotId) {
    throw new Error('云端最新版本已变化，请取消预览并重新核对。');
  }
}
export function cloudBookSummary(state: PlatformState): CloudBookSummary {
  return {
    id: state.id, name: state.profile.name || '未命名账套', revision: state.revision,
    createdAt: state.createdAt, updatedAt: state.updatedAt, contracts: state.contracts.length,
    invoices: state.invoices.length, transactions: state.transactions.length, vouchers: state.vouchers.length,
    attachments: state.attachments.length, attachmentBytes: state.attachments.reduce((total, item) => total + item.size, 0),
    filings: state.filings.length, annualReports: state.annualReports?.length ?? 0,
  };
}

/** This function is read-only. A valid preview has not written any blob or ledger. */
export async function validateCloudRestore(
  result: CloudPreparedRestore, requestedSnapshotId: string, workspace: CloudWorkspace,
): Promise<CloudRestoreSession> {
  if (workspace.key !== 'main' || !safeRevision(workspace.revision)) throw new Error('请先核对正式账套的本机存储版本。');
  if (!requestedSnapshotId || !result || typeof result.token !== 'string' || !result.token || result.snapshotId !== requestedSnapshotId ||
      result.expectedRevision !== workspace.revision || !nullableText(result.headSnapshotId) ||
      !Array.isArray(result.bytes) || result.bytes.length === 0 || result.bytes.length > 160 * 1024 * 1024 ||
      !result.bytes.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
    throw new Error('云端恢复预览的身份或数据不完整，尚未修改本机账套。');
  }
  const bytes = new Uint8Array(result.bytes);
  try {
    const payload = await decodeBackup(bytes);
    validateState(payload.state);
    assertWorkspaceDocument('main', payload.state);
    if (typeof payload.createdAt !== 'string' || !Number.isFinite(new Date(payload.createdAt).getTime())) throw new Error('云端快照的创建时间无效，尚未修改本机账套。');
    const preview: CloudRestorePreview = {
      token: result.token, snapshotId: result.snapshotId, headSnapshotId: result.headSnapshotId,
      expectedRevision: result.expectedRevision, localBookId: workspace.id, backupCreatedAt: payload.createdAt,
      backupSha256: await sha256(bytes), byteLength: bytes.length, source: cloudBookSummary(payload.state),
    };
    return { preview, bytes, appliedRevision: null };
  } catch (error) { bytes.fill(0); throw error; }
}
export function discardCloudRestoreBytes(session: CloudRestoreSession): void {
  session.bytes.fill(0);
  session.bytes = new Uint8Array();
}
/** Record local success before cloud confirmation so retry can never apply a backup twice. */
export async function applyCloudRestoreSession(session: CloudRestoreSession, dependencies: {
  validateBeforeApply: () => Promise<void>;
  restore: (bytes: Uint8Array, expectedRevision: number) => Promise<PlatformState>;
  applied: (state: PlatformState) => void;
  finish: (token: string, appliedRevision: number) => Promise<CloudStatus>;
}): Promise<CloudStatus> {
  if (session.appliedRevision === null) {
    if (!session.bytes.length) throw new Error('恢复预览已释放，请重新读取云端快照。');
    await dependencies.validateBeforeApply();
    const restored = await dependencies.restore(session.bytes, session.preview.expectedRevision);
    session.appliedRevision = restored.revision;
    discardCloudRestoreBytes(session);
    dependencies.applied(restored);
    if (restored.revision !== session.preview.expectedRevision + 1) throw new Error('本机恢复版本与预期不同，请保留本地资料并重新核对云端确认。');
  }
  return dependencies.finish(session.preview.token, session.appliedRevision);
}
export function assertCloudKeepLocal(
  input: CloudKeepLocalInput, workspace: CloudWorkspace, blockers: CloudRestoreBlockers, currentRemoteHead: string | null | undefined,
): void {
  const blocked = cloudRestoreBlockedReason(workspace, blockers);
  if (blocked) throw new Error(blocked);
  if (!workspace.readable || workspace.id === null) throw new Error('本机账套尚未通过读取与财务校验，请先恢复后再继续同步。');
  if (input.confirmed !== true || !safeRevision(input.expectedRevision) || workspace.revision !== input.expectedRevision ||
      currentRemoteHead === undefined || input.expectedHeadSnapshotId !== currentRemoteHead) {
    throw new Error('本机或云端版本已变化，请重新核对并确认同步选择。');
  }
}

/** Credentials are arguments only; this adapter never logs or persists them. */
export function nativeCloudTransport(): CloudTransport {
  const call = async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(command, args);
  };
  return {
    status: () => call('cloud_status'),
    listen: async receive => {
      const { listen } = await import('@tauri-apps/api/event');
      return listen<CloudStatus>('opsdeck:cloud-status', event => receive(event.payload));
    },
    listenClose: async receive => {
      const { listen } = await import('@tauri-apps/api/event');
      return listen('opsdeck:cloud-close-requested', () => receive());
    },
    generateRecovery: invitation => call('cloud_generate_recovery', { invitation }),
    connect: input => call('cloud_connect', { ...input }),
    unlock: (recoveryKey, remember) => call('cloud_unlock', { recoveryKey, remember }),
    pause: paused => call('cloud_pause', { paused }),
    sync: () => call('cloud_sync'),
    history: cursor => call('cloud_history', { cursor }),
    prepareRestore: (snapshotId, expectedRevision) => call('cloud_prepare_restore', { snapshotId, expectedRevision }),
    validateRestore: (token, expectedRevision) => call('cloud_validate_restore', { token, expectedRevision }),
    cancelRestore: token => call('cloud_cancel_restore', { token }),
    finishRestore: (token, appliedRevision) => call('cloud_finish_restore', { token, appliedRevision }),
    keepLocal: input => call('cloud_keep_local', { ...input }),
    exit: allowUnsynced => call('cloud_exit', { allowUnsynced, confirmed: true }),
  };
}

type Timer = ReturnType<typeof setInterval>;
interface CloudControllerOptions {
  desktop: boolean;
  workspace?: () => WorkspaceKey;
  transport?: CloudTransport;
  schedule?: (tick: () => void, milliseconds: number) => Timer;
  unschedule?: (timer: Timer) => void;
}
/** Native owns upload scheduling and retry. The renderer only observes or sends explicit intent. */
export class CloudController {
  private readonly transport: CloudTransport;
  private view: CloudViewState;
  private listeners = new Set<() => void>();
  private operations = new Map<CloudAction, Promise<unknown>>();
  private running = false;
  private generation = 0;
  private startup: Promise<void> | null = null;
  private unlisten: (() => void) | null = null;
  private unlistenClose: (() => void) | null = null;
  private timer: Timer | null = null;
  constructor(private readonly options: CloudControllerOptions) {
    this.transport = options.transport ?? nativeCloudTransport();
    this.view = { desktop: options.desktop, initializing: options.desktop, status: null, pending: [], requestError: null, closeRequested: false };
  }
  getSnapshot = (): CloudViewState => this.view;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private patch(value: Partial<CloudViewState>): void {
    this.view = { ...this.view, ...value };
    this.listeners.forEach(listener => listener());
  }
  private receive(value: CloudStatus): void {
    try {
      const status = publicCloudStatus(value);
      if (this.view.status && status.sequence < this.view.status.sequence) return;
      this.patch({ status, initializing: false, requestError: null });
    } catch (error) { this.patch({ initializing: false, requestError: cloudErrorText(error) }); }
  }
  start(): Promise<void> {
    if (!this.options.desktop) return Promise.resolve();
    if (this.running) return this.startup ?? Promise.resolve();
    this.running = true;
    const generation = ++this.generation;
    const active = () => this.running && this.generation === generation;
    this.patch({ initializing: true, requestError: null });
    this.startup = (async () => {
      try {
        const unlisten = await this.transport.listen(status => { if (active()) this.receive(status); });
        if (!active()) { unlisten(); return; }
        this.unlisten = unlisten;
        const unlistenClose = await this.transport.listenClose?.(() => { if (active()) this.patch({ closeRequested: true }); });
        if (!active()) { unlistenClose?.(); return; }
        this.unlistenClose = unlistenClose ?? null;
        const status = await this.transport.status();
        if (!active()) return;
        this.receive(status);
        this.timer = (this.options.schedule ?? setInterval)(() => { if (active()) void this.refresh().catch(() => undefined); }, 10_000);
      } catch (error) {
        if (active()) this.patch({ initializing: false, requestError: cloudErrorText(error) });
      }
    })();
    return this.startup;
  }
  stop(): void {
    this.running = false;
    this.generation++;
    this.unlisten?.(); this.unlisten = null;
    this.unlistenClose?.(); this.unlistenClose = null;
    if (this.timer !== null) (this.options.unschedule ?? clearInterval)(this.timer);
    this.timer = null; this.startup = null;
    // Native transfers remain active; closing a panel is not an upload cancellation.
  }
  reconnect = async (): Promise<void> => { this.stop(); await this.start(); };
  dismissClose = (): void => { this.patch({ closeRequested: false }); };
  private perform<T>(
    action: CloudAction, operation: () => Promise<T>, options: { status?: boolean; main?: boolean; secrets?: readonly (string | null)[] } = {},
  ): Promise<T> {
    if (!this.options.desktop) return Promise.reject(new Error('云同步仅适用于桌面正式账套。'));
    if (options.main !== false && this.options.workspace?.() === 'demo') return Promise.reject(new Error('演示账套不连接云端，请先返回我的账套。'));
    const existing = this.operations.get(action);
    if (existing) return existing as Promise<T>;
    const generation = this.generation, startingSequence = this.view.status?.sequence ?? -1;
    this.patch({ pending: [...this.view.pending, action], requestError: null });
    const work = Promise.resolve().then(operation).then(value => {
      if (options.status && generation === this.generation) this.receive(value as CloudStatus);
      return value;
    }).catch(error => {
      const safe = new Error(cloudErrorText(error, options.secrets));
      if (generation === this.generation && (this.view.status?.sequence ?? -1) <= startingSequence) this.patch({ requestError: safe.message });
      throw safe;
    }).finally(() => {
      if (this.operations.get(action) === work) {
        this.operations.delete(action);
        this.patch({ pending: this.view.pending.filter(item => item !== action) });
      }
    });
    this.operations.set(action, work);
    return work;
  }
  refresh = (): Promise<CloudStatus> => this.perform('status', () => this.transport.status(), { status: true, main: false });
  generateRecovery = (invitation: string): Promise<CloudRecoveryKey> => this.perform('generate', () => this.transport.generateRecovery(invitation), { secrets: [invitation] });
  connect = (input: CloudConnectInput): Promise<CloudStatus> => this.perform('connect', () => this.transport.connect(input), { status: true, secrets: [input.recoveryKey, input.invitation] });
  unlock = (recoveryKey: string, remember: boolean): Promise<CloudStatus> => this.perform('unlock', () => this.transport.unlock(recoveryKey, remember), { status: true, secrets: [recoveryKey] });
  pause = (paused: boolean): Promise<CloudStatus> => this.perform('pause', () => this.transport.pause(paused), { status: true });
  sync = (): Promise<CloudStatus> => this.perform('sync', () => this.transport.sync(), { status: true });
  history = (cursor: string | null = null): Promise<CloudHistory> => this.perform('history', () => this.transport.history(cursor));
  prepareRestore = (snapshotId: string, expectedRevision: number): Promise<CloudPreparedRestore> => this.perform('prepare', () => this.transport.prepareRestore(snapshotId, expectedRevision));
  validateRestore = (token: string, expectedRevision: number): Promise<CloudStatus> => this.perform('validateRestore', () => this.transport.validateRestore(token, expectedRevision), { status: true });
  cancelRestore = (token: string): Promise<CloudStatus> => this.perform('cancelRestore', () => this.transport.cancelRestore(token), { status: true, main: false });
  finishRestore = (token: string, appliedRevision: number): Promise<CloudStatus> => this.perform('finishRestore', () => this.transport.finishRestore(token, appliedRevision), { status: true });
  keepLocal = (input: CloudKeepLocalInput): Promise<CloudStatus> => this.perform('keepLocal', () => this.transport.keepLocal(input), { status: true });
  exit = (allowUnsynced: boolean): Promise<void> => this.perform('exit', () => this.transport.exit(allowUnsynced), { main: false });
}
