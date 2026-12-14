/** Native updater contract. URLs, paths, hashes, and package selection stay native. */
export type UpdateChannel = 'preview' | 'stable';
export type UpdatePhase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'verifying' | 'ready' | 'cancelling' | 'cancelled' | 'error' | 'preparing_install' | 'installer_opened';
export interface UpdatePreferences {
  automaticCheck: boolean;
  automaticDownload: boolean;
  channel: UpdateChannel;
  skippedReleaseTag: string | null;
}
export interface UpdateRelease {
  version: string;
  tag: string;
  channel: UpdateChannel;
  sourceCommit: string;
  publishedAt: string;
  notes: string;
  releaseUrl: string;
  package: {
    name: string;
    size: number;
    sha256: string;
    kind: string;
    platform: 'windows' | 'macos' | 'linux';
    architecture: 'x64' | 'arm64';
  };
}
export interface UpdateStatus {
  /** Monotonic for this native process, including IPC responses and events. */
  sequence: number;
  supported: boolean;
  unsupportedReason: string | null;
  platform: 'windows' | 'macos' | 'linux';
  architecture: 'x64' | 'arm64';
  installMode: 'installer' | 'disk_image' | 'manual';
  current: {
    version: string;
    channel: UpdateChannel | 'development';
    releaseTag: string | null;
    sourceCommit: string | null;
    runId: string | null;
    runNumber: number | null;
  };
  preferences: UpdatePreferences;
  phase: UpdatePhase;
  operationId: string;
  lastCheckedAt: string | null;
  comparison: 'newer' | 'same' | 'ahead' | 'unknown' | 'no_release' | null;
  release: UpdateRelease | null;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSecond: number;
  lastError: string | null;
  errorCode: string | null;
  backup: { path: string; createdAt: string; workspaceKey: 'main' | 'demo'; revision: number } | null;
}
export interface UpdateInstallRequest {
  releaseTag: string;
  workspaceKey: 'main' | 'demo';
  expectedRevision: number;
  confirmed: true;
}
export type UpdatePreferenceInput = Pick<UpdatePreferences, 'automaticCheck' | 'automaticDownload' | 'channel'>;
export interface UpdateTransport {
  status(): Promise<UpdateStatus>;
  listen(receive: (status: UpdateStatus) => void): Promise<() => void>;
  check(manual: boolean): Promise<UpdateStatus>;
  configure(preferences: UpdatePreferenceInput): Promise<UpdateStatus>;
  download(releaseTag: string): Promise<UpdateStatus>;
  cancel(operationId: string): Promise<UpdateStatus>;
  skip(releaseTag: string | null): Promise<UpdateStatus>;
  install(input: UpdateInstallRequest): Promise<UpdateStatus>;
  reveal(releaseTag: string): Promise<UpdateStatus>;
}

export type UpdateAction = 'status' | 'check' | 'configure' | 'download' | 'cancel' | 'skip' | 'install' | 'reveal';
export interface UpdateViewState {
  desktop: boolean;
  initializing: boolean;
  status: UpdateStatus | null;
  pending: readonly UpdateAction[];
  requestError: string | null;
}
export interface UpdateWorkspace {
  key: 'main' | 'demo';
  id: string;
  name: string;
  revision: number;
}
export interface UpdateInstallBlockers {
  saving: boolean;
  importing: boolean;
  dirtyForms: number;
  pendingForms: number;
}

export function updateInstallBlockedReason(blockers: UpdateInstallBlockers): string | null {
  if (blockers.saving || blockers.pendingForms > 0) return '正在保存资料，请等待当前操作完成后再安装。';
  if (blockers.importing) return '流水导入仍在解析或等待确认，请先完成或取消导入。';
  if (blockers.dirtyForms > 0) return '还有未保存的表单，请先保存或取消编辑，再安装更新。';
  return null;
}
export function assertUpdateInstallRequest(input: UpdateInstallRequest, workspace: Pick<UpdateWorkspace, 'key' | 'revision'>, blockers: UpdateInstallBlockers): void {
  const reason = updateInstallBlockedReason(blockers);
  if (reason) throw new Error(reason);
  if (input.confirmed !== true) throw new Error('请先确认安装前的保存与备份说明。');
  if (workspace.key !== input.workspaceKey || workspace.revision !== input.expectedRevision) throw new Error('账套或数据版本已经变化，请重新核对安装前说明。');
}

const changingPhases = new Set<UpdatePhase>(['checking', 'downloading', 'verifying', 'cancelling', 'preparing_install']);
export function updateIsWorking(status: UpdateStatus | null): boolean {
  return status !== null && changingPhases.has(status.phase);
}
export function updateBlocksLedgerWrites(status: UpdateStatus | null): boolean {
  return status?.phase === 'preparing_install';
}
export function isUpdateShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'repeat' | 'isComposing'>): boolean {
  return !event.repeat && !event.isComposing && !event.altKey && (event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'u';
}
export function updateWasSkipped(status: UpdateStatus): boolean {
  return status.comparison === 'newer' && !!status.release && status.preferences.skippedReleaseTag === status.release.tag;
}

/** This adapter is loaded only in the native application, never in the web demo. */
export function nativeUpdateTransport(): UpdateTransport {
  const call = async (command: string, args?: Record<string, unknown>): Promise<UpdateStatus> => {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<UpdateStatus>(command, args);
  };
  return {
    status: () => call('updater_status'),
    listen: async receive => {
      const { listen } = await import('@tauri-apps/api/event');
      return listen<UpdateStatus>('opsdeck:update-status', event => receive(event.payload));
    },
    check: manual => call('updater_check', { manual }),
    configure: preferences => call('updater_configure', { preferences }),
    download: releaseTag => call('updater_download', { releaseTag }),
    cancel: operationId => call('updater_cancel', { operationId }),
    skip: releaseTag => call('updater_skip', { releaseTag }),
    install: input => call('updater_install', { ...input }),
    reveal: releaseTag => call('updater_reveal', { releaseTag }),
  };
}

type Timer = ReturnType<typeof setInterval>;
interface UpdateControllerOptions {
  desktop: boolean;
  transport?: UpdateTransport;
  schedule?: (tick: () => void, milliseconds: number) => Timer;
  unschedule?: (timer: Timer) => void;
}

/** Application-scoped state; navigation does not interrupt a native download. */
export class UpdateController {
  private readonly transport: UpdateTransport;
  private readonly options: UpdateControllerOptions;
  private view: UpdateViewState;
  private listeners = new Set<() => void>();
  private operations = new Map<UpdateAction, Promise<UpdateStatus>>();
  private running = false;
  private generation = 0;
  private startup: Promise<void> | null = null;
  private unlisten: (() => void) | null = null;
  private timer: Timer | null = null;

  constructor(options: UpdateControllerOptions) {
    this.options = options;
    this.transport = options.transport ?? nativeUpdateTransport();
    this.view = { desktop: options.desktop, initializing: options.desktop, status: null, pending: [], requestError: null };
  }
  getSnapshot = (): UpdateViewState => this.view;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private patch(patch: Partial<UpdateViewState>): void {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach(listener => listener());
  }
  private receive(status: UpdateStatus): void {
    if (!status || !Number.isSafeInteger(status.sequence) || status.sequence < 0) {
      this.patch({ requestError: '更新服务返回了无法识别的状态，请重新检查。' });
      return;
    }
    // The listener is registered before status(): its newer event wins over a late IPC response.
    if (this.view.status && status.sequence < this.view.status.sequence) return;
    this.patch({ status, initializing: false, requestError: null });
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
        const status = await this.transport.status();
        if (!active()) return;
        this.receive(status);
        this.timer = (this.options.schedule ?? setInterval)(() => { void this.checkAutomatically(); }, 60 * 60 * 1000);
        await this.checkAutomatically();
      } catch (error) {
        if (active()) this.patch({ initializing: false, requestError: error instanceof Error ? error.message : String(error) });
      }
    })();
    return this.startup;
  }
  stop(): void {
    this.running = false;
    this.generation++;
    this.unlisten?.();
    this.unlisten = null;
    if (this.timer !== null) (this.options.unschedule ?? clearInterval)(this.timer);
    this.timer = null;
    this.startup = null;
    // Only detach the UI. A native download deliberately continues until explicit cancellation.
  }
  reconnect = async (): Promise<void> => { this.stop(); await this.start(); };
  private async checkAutomatically(): Promise<void> {
    const status = this.view.status;
    if (!this.running || !status?.supported || !status.preferences.automaticCheck || updateIsWorking(status) || status.phase === 'ready' || status.phase === 'installer_opened') return;
    // Native owns the 24-hour interval, skipped versions, and optional automatic download.
    await this.check(false).catch(() => undefined);
  }
  private perform(action: UpdateAction, operation: () => Promise<UpdateStatus>): Promise<UpdateStatus> {
    if (!this.options.desktop) return Promise.reject(new Error('应用内更新仅适用于桌面客户端。'));
    const existing = this.operations.get(action);
    if (existing) return existing;
    const generation = this.generation;
    const startingSequence = this.view.status?.sequence ?? -1;
    this.patch({ pending: [...this.view.pending, action], requestError: null });
    const pending = Promise.resolve().then(operation).then(status => {
      if (generation === this.generation) this.receive(status);
      return status;
    }).catch(error => {
      // A cancelled old download must not replace a newer cancellation or verification event.
      if (generation === this.generation && (this.view.status?.sequence ?? -1) <= startingSequence) {
        this.patch({ requestError: error instanceof Error ? error.message : String(error) });
      }
      throw error;
    }).finally(() => {
      if (this.operations.get(action) === pending) {
        this.operations.delete(action);
        this.patch({ pending: this.view.pending.filter(item => item !== action) });
      }
    });
    this.operations.set(action, pending);
    return pending;
  }
  refresh = (): Promise<UpdateStatus> => this.perform('status', () => this.transport.status());
  check = (manual = true): Promise<UpdateStatus> => this.perform('check', () => this.transport.check(manual));
  configure = (preferences: UpdatePreferenceInput): Promise<UpdateStatus> => this.perform('configure', () => this.transport.configure(preferences));
  download = (releaseTag: string): Promise<UpdateStatus> => this.perform('download', () => this.transport.download(releaseTag));
  cancel = (operationId: string): Promise<UpdateStatus> => this.perform('cancel', () => this.transport.cancel(operationId));
  skip = (releaseTag: string | null): Promise<UpdateStatus> => this.perform('skip', () => this.transport.skip(releaseTag));
  install = (input: UpdateInstallRequest): Promise<UpdateStatus> => this.perform('install', () => this.transport.install(input));
  reveal = (releaseTag: string): Promise<UpdateStatus> => this.perform('reveal', () => this.transport.reveal(releaseTag));
}
