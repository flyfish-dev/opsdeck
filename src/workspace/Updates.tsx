import { useState } from 'react';
import { ArrowUpCircle, Check, Download, ExternalLink, FolderOpen, LoaderCircle, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { version } from '../../package.json';
import { updateInstallBlockedReason, updateIsWorking, updateWasSkipped } from '../platform/updates';
import type { UpdateController, UpdateInstallBlockers, UpdateInstallRequest, UpdateStatus, UpdateViewState, UpdateWorkspace } from '../platform/updates';
import { Drawer, Notice } from './ui';
import './updates.css';

export interface WorkspaceUpdates {
  controller: UpdateController;
  view: UpdateViewState;
  workspace: UpdateWorkspace;
  blockers: UpdateInstallBlockers;
  open: () => void;
  install: (input: UpdateInstallRequest) => Promise<void>;
}

const channelLabel = (channel: string) => channel === 'stable' ? '稳定版' : channel === 'preview' ? '预发布' : '开发构建';
const platformLabel = (platform: string) => platform === 'windows' ? 'Windows' : platform === 'macos' ? 'macOS' : 'Linux';
const bytesText = (bytes: number) => bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB` : bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${Math.max(0, Math.round(bytes))} B`;
const dateText = (value: string | null) => {
  if (!value) return '尚未检查';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN') : '时间不可用';
};
function officialReleaseLink(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && url.pathname.startsWith('/flyfish-dev/opsdeck/releases/') ? url.href : null;
  } catch { return null; }
}

export function updateHeading(status: UpdateStatus): string {
  if (!status.supported) return '当前运行方式需要手动更新';
  switch (status.phase) {
    case 'checking': return '正在检查更新';
    case 'available': return '发现可用更新';
    case 'downloading': return '正在下载更新';
    case 'verifying': return '正在校验安装包';
    case 'ready': return '更新已就绪';
    case 'cancelling': return '正在取消下载';
    case 'cancelled': return '下载已取消';
    case 'preparing_install': return '正在备份本机资料';
    case 'installer_opened': return status.installMode === 'manual' ? '安装文件位置已打开' : status.installMode === 'disk_image' ? '安装镜像已打开' : '安装器已启动';
    case 'error': return '更新操作未完成';
    case 'current':
      if (updateWasSkipped(status)) return '已跳过此版本';
      if (status.comparison === 'ahead') return '当前构建较新';
      if (status.comparison === 'unknown') return '暂无法比较发行身份';
      if (status.comparison === 'no_release') return '所选通道暂无可用版本';
      if (status.comparison === 'same') return '当前已是最新版本';
      return '版本信息已检查';
    default: return '检查并下载桌面更新';
  }
}

export function UpdateIndicator({ updates }: { updates: WorkspaceUpdates }) {
  const { status, initializing } = updates.view;
  let label = '应用更新';
  if (status?.phase === 'downloading') label = '更新下载中';
  else if (status?.phase === 'verifying') label = '校验更新中';
  else if (status?.phase === 'ready') label = '更新已就绪';
  else if (status?.phase === 'preparing_install') label = '准备安装中';
  else if (status?.phase === 'available') label = '有可用更新';
  else if (status?.phase === 'error' || updates.view.requestError) label = '查看更新状态';
  const highlighted = status?.phase === 'available' || status?.phase === 'ready';
  const shortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? 'Command+Shift+U' : 'Ctrl+Shift+U';
  return <button type="button" className={`ws-update-entry ${highlighted ? 'has-update' : ''}`} onClick={updates.open} title={`打开应用与更新（${shortcut}）`} aria-keyshortcuts="Control+Shift+U Meta+Shift+U" aria-label={`${label}，当前版本 ${status?.current.version ?? version}`}>
    {initializing || (status && updateIsWorking(status)) ? <LoaderCircle size={14} className="ws-spin"/> : <ArrowUpCircle size={14}/>}
    <span>{label}</span><small>v{status?.current.version ?? version}</small>
  </button>;
}

export function UpdatesPanel({ updates }: { updates?: WorkspaceUpdates }) {
  const [acknowledgedFor, setAcknowledgedFor] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const view = updates?.view;
  const status = view?.status ?? null;
  const release = status?.release ?? null;
  const acknowledgementKey = JSON.stringify([release?.tag, updates?.workspace.id, updates?.workspace.revision, status?.preferences.channel]);
  const acknowledged = acknowledgedFor === acknowledgementKey;
  const run = async (operation: () => Promise<unknown>) => {
    setLocalError(null);
    try { await operation(); } catch (error) { setLocalError(error instanceof Error ? error.message : String(error)); }
  };
  if (!updates || !view?.desktop) return <section className="ws-panel ws-update-web">
    <div className="ws-update-title"><ArrowUpCircle size={25}/><div><h2>桌面客户端更新</h2><p>当前界面 v{version}</p></div></div>
    <p>应用内检查、下载安装包适用于桌面客户端。当前浏览器或离线 HTML 不会连接桌面更新服务。</p>
    <a className="ws-button primary" href="https://opsdeck.flyfish.group/download" target="_blank" rel="noreferrer"><Download size={15}/>打开官网下载页</a>
  </section>;
  if (!status) return <section className="ws-panel ws-panel-body ws-update-loading" aria-live="polite">
    {view.initializing ? <><LoaderCircle size={22} className="ws-spin"/><h2>正在读取本机更新状态</h2><p>账务操作不受影响。</p></> : <><Notice tone="error">{view.requestError || '暂时无法连接本机更新服务。'}</Notice><button className="ws-button" type="button" onClick={() => void run(updates.controller.reconnect)}><RefreshCw size={14}/>重试连接</button></>}
  </section>;

  const working = updateIsWorking(status);
  const pending = (action: string) => view.pending.some(item => item === action);
  const preferencesBusy = working || pending('configure') || pending('install');
  const blockedReason = updateInstallBlockedReason(updates.blockers);
  const retryInstall = status.phase === 'error' && ['BACKUP', 'INSTALLER', 'REVALIDATION'].includes(status.errorCode ?? '');
  const installReady = status.supported && (status.phase === 'ready' || retryInstall) && !!release && status.comparison === 'newer';
  const showDownload = status.supported && !!release && status.comparison === 'newer' && ['available', 'cancelled', 'error'].includes(status.phase);
  const error = localError || view.requestError || (status.phase === 'error' ? status.lastError : null);
  const total = status.totalBytes !== null && status.totalBytes > 0 ? status.totalBytes : null;
  const percentage = total ? Math.max(0, Math.min(100, Math.round(status.downloadedBytes / total * 100))) : null;
  const progressPhase = ['downloading', 'verifying', 'cancelling'].includes(status.phase);
  const releaseLink = release ? officialReleaseLink(release.releaseUrl) : null;
  const installLabel = status.installMode === 'manual' ? '备份并打开安装文件位置' : status.installMode === 'disk_image' ? '备份并打开安装镜像' : '备份并启动安装器';
  const configure = (patch: Partial<Pick<UpdateStatus['preferences'], 'automaticCheck' | 'automaticDownload' | 'channel'>>) => updates.controller.configure({
    automaticCheck: status.preferences.automaticCheck,
    automaticDownload: status.preferences.automaticDownload,
    channel: status.preferences.channel,
    ...patch,
  });
  return <div className="ws-updates">
    <section className="ws-panel ws-update-summary">
      <div className="ws-update-title"><div className={`ws-update-symbol ${status.phase === 'ready' || status.comparison === 'same' ? 'success' : ''}`}>{working ? <LoaderCircle size={24} className="ws-spin"/> : status.phase === 'ready' || status.comparison === 'same' ? <Check size={24}/> : <ArrowUpCircle size={24}/>}</div><div><h2 aria-live="polite">{updateHeading(status)}</h2><p>当前版本 <strong>{status.current.version}</strong> · {channelLabel(status.current.channel)} · {platformLabel(status.platform)} {status.architecture === 'arm64' ? 'ARM64' : 'x64'}</p></div></div>
      <dl className="ws-update-meta"><div><dt>当前发行批次</dt><dd>{status.current.releaseTag || '未记录发行批次'}</dd></div><div><dt>最近检查</dt><dd>{dateText(status.lastCheckedAt)}</dd></div></dl>
      {!status.supported ? <Notice tone="warning">{status.unsupportedReason || '当前运行方式不支持应用内安装，请从官网下载适用版本。'}</Notice> : <div className="ws-action-row"><button className="ws-button" type="button" disabled={working || pending('check')} onClick={() => void run(() => updates.controller.check(true))}><RefreshCw size={14}/>{status.phase === 'checking' || pending('check') ? '正在检查…' : '检查更新'}</button>{status.phase === 'current' && updateWasSkipped(status) && <span className="ws-update-muted">手动检查仍可查看并下载此版本。</span>}</div>}
      {status.comparison === 'unknown' && !working && <Notice tone="warning">当前构建缺少可比较的发行身份。请核对发行批次，暂不自动下载或安装。</Notice>}
      {status.comparison === 'ahead' && !working && <p className="ws-update-muted">所选通道中的版本早于当前构建，不提供自动降级。</p>}
      {status.comparison === 'no_release' && !working && <p className="ws-update-muted">可以稍后检查，或选择另一发行通道。</p>}
      {error && <Notice tone="error">{error}{status.errorCode && <small className="ws-update-error-code">错误代码：{status.errorCode}</small>}</Notice>}
      {!status.supported && <a className="ws-button" href="https://opsdeck.flyfish.group/download" target="_blank" rel="noreferrer"><ExternalLink size={14}/>打开官网下载页</a>}
    </section>

    {status.supported && <section className="ws-panel ws-update-preferences"><header className="ws-panel-head"><div><h2>检查与下载偏好</h2><p>设置保存在本机，正式账套与演示账套共用。</p></div></header><div className="ws-panel-body">
      <label className="ws-update-toggle"><input type="checkbox" checked={status.preferences.automaticCheck} disabled={preferencesBusy} onChange={event => void run(() => configure({ automaticCheck: event.target.checked }))}/><span><strong>自动检查更新</strong><small>启动后检查，应用运行期间按本机检查间隔继续检查。</small></span></label>
      <label className="ws-update-toggle"><input type="checkbox" checked={status.preferences.automaticDownload} disabled={preferencesBusy} onChange={event => void run(() => configure({ automaticDownload: event.target.checked }))}/><span><strong>发现更新后自动下载</strong><small>下载会使用网络流量；下载完成后仍由你决定何时安装。</small></span></label>
      <label className="ws-update-channel"><span>发行通道</span><select value={status.preferences.channel} disabled={preferencesBusy} onChange={event => void run(() => configure({ channel: event.target.value === 'stable' ? 'stable' : 'preview' }))}><option value="stable">稳定版</option><option value="preview">预发布</option></select></label>
      <p className="ws-update-muted">预发布用于提前体验改进。切换通道后请重新检查；正在检查、下载、校验或备份时不能切换。</p>
    </div></section>}

    {release && <section className="ws-panel ws-update-release"><header className="ws-panel-head"><div><h2>{release.version} <span className="ws-update-channel-label">{channelLabel(release.channel)}</span></h2><p>{release.tag} · {dateText(release.publishedAt)}</p></div><Download size={20}/></header><div className="ws-panel-body">
      <div className="ws-update-package"><strong>{release.package.name}</strong><span>{bytesText(release.package.size)} · {platformLabel(release.package.platform)} {release.package.architecture === 'arm64' ? 'ARM64' : 'x64'}</span></div>
      <details className="ws-update-notes" open><summary>本次更新说明</summary><p>{release.notes.trim() || '此版本未提供更新说明，请查看官方发布页。'}</p>{releaseLink && <a className="ws-text-button" href={releaseLink} target="_blank" rel="noreferrer">查看官方发布页 <ExternalLink size={12}/></a>}</details>
      {progressPhase && <div className="ws-update-progress" aria-live="polite"><div className="ws-update-progress-label"><strong>{status.phase === 'verifying' ? '正在校验安装包完整性' : status.phase === 'cancelling' ? '正在停止下载' : '下载进度'}</strong><span>{status.phase === 'downloading' && percentage !== null ? `${percentage}%` : ''}</span></div><div className={`ws-update-track ${status.phase !== 'downloading' || percentage === null ? 'indeterminate' : ''}`} role="progressbar" aria-label={status.phase === 'verifying' ? '安装包校验' : '安装包下载'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={status.phase === 'downloading' && percentage !== null ? percentage : undefined}><span style={status.phase === 'downloading' && percentage !== null ? { width: `${percentage}%` } : undefined}/></div><div className="ws-update-progress-label"><span>{bytesText(status.downloadedBytes)}{total ? ` / ${bytesText(total)}` : ' · 总大小待确认'}</span><span>{status.phase === 'downloading' && status.bytesPerSecond > 0 ? `${bytesText(status.bytesPerSecond)}/s` : ''}</span></div></div>}
      <div className="ws-action-row ws-update-actions">
        {showDownload && <button className="ws-button primary" type="button" disabled={pending('download')} onClick={() => void run(() => updates.controller.download(release.tag))}><Download size={14}/>{status.phase === 'error' || status.phase === 'cancelled' ? '重新下载并校验' : '下载更新'}</button>}
        {['downloading', 'verifying', 'cancelling'].includes(status.phase) && <button className="ws-button" type="button" disabled={status.phase === 'cancelling' || pending('cancel')} onClick={() => void run(() => updates.controller.cancel(status.operationId))}><X size={14}/>{status.phase === 'cancelling' ? '正在取消…' : '取消下载'}</button>}
        {status.phase === 'available' && <button className="ws-text-button" type="button" disabled={pending('skip') || pending('download')} onClick={() => void run(() => updates.controller.skip(release.tag))}>跳过此版本的自动提醒</button>}
        {['ready', 'installer_opened'].includes(status.phase) && <button className="ws-button" type="button" disabled={pending('reveal')} onClick={() => void run(() => updates.controller.reveal(release.tag))}><FolderOpen size={14}/>查看安装文件</button>}
      </div>
      <details className="ws-update-integrity"><summary>安装包校验信息</summary><dl><div><dt>SHA-256</dt><dd>{release.package.sha256}</dd></div><div><dt>来源提交</dt><dd>{release.sourceCommit}</dd></div></dl></details>
    </div></section>}

    {(installReady || status.phase === 'preparing_install' || status.phase === 'installer_opened') && <section className="ws-panel ws-update-install"><header className="ws-panel-head"><div><h2>{status.phase === 'installer_opened' ? '接下来完成安装' : '安装前保存与备份'}</h2><p>{retryInstall ? '重试会重新核对发行信息、校验安装包并创建备份。' : '安装包已通过本机完整性校验。'}</p></div><ShieldCheck size={22}/></header><div className="ws-panel-body">
      {status.phase === 'installer_opened' ? <Notice tone="success">{status.installMode === 'manual' ? '已打开安装文件位置。请按当前 Linux 系统的安装方式手动更新；应用没有自动提权或替换程序。' : status.installMode === 'disk_image' ? '安装镜像已打开。请按安装提示完成更新；如需替换应用，请先关闭 OpsDeck。' : '安装器已启动。请按安装提示完成更新；如提示程序正在运行，请先关闭 OpsDeck。'}<div>当前仍在运行原版本；完成安装并再次打开后，再核对版本与发行批次。</div></Notice> : <><p>当前账套：<strong>{updates.workspace.name || '未命名账套'}</strong> · {updates.workspace.key === 'demo' ? '演示账套' : '正式账套'} · 数据版本 {updates.workspace.revision}</p><Notice>安装前会由本机更新服务备份账务库与旧附件。<strong>不含独立税务网关任务</strong>，网关任务仍需单独备份。此备份不会替代你保存在其他位置的完整账套备份。</Notice>{blockedReason && <Notice tone="warning">{blockedReason}</Notice>}<label className="ws-update-toggle ws-update-ack"><input type="checkbox" checked={acknowledged} disabled={status.phase === 'preparing_install'} onChange={event => setAcknowledgedFor(event.target.checked ? acknowledgementKey : null)}/><span>已保存或取消未完成的编辑，了解备份范围；准备好按提示完成安装。</span></label><button className="ws-button primary" type="button" disabled={!installReady || !acknowledged || !!blockedReason || pending('install')} onClick={() => { if (release) void run(() => updates.install({ releaseTag: release.tag, workspaceKey: updates.workspace.key, expectedRevision: updates.workspace.revision, confirmed: true })); }}>{status.phase === 'preparing_install' ? <LoaderCircle size={15} className="ws-spin"/> : <ShieldCheck size={15}/>} {status.phase === 'preparing_install' ? '正在创建更新前备份…' : retryInstall ? '重试安装' : installLabel}</button><p className="ws-update-muted">可以关闭此面板稍后安装。下载文件会保留；启动安装器后不会自动关闭当前应用。</p></>}
      {status.backup && <div className="ws-update-backup"><strong>更新前备份已创建</strong><span>{dateText(status.backup.createdAt)}</span><code>{status.backup.path}</code><small>本次核对：{status.backup.workspaceKey === 'demo' ? '演示账套' : '正式账套'} · 数据版本 {status.backup.revision}</small></div>}
    </div></section>}
  </div>;
}

export function UpdatesDrawer({ updates, onClose }: { updates: WorkspaceUpdates; onClose: () => void }) {
  return <Drawer title="应用与更新" subtitle="检查发行版本、下载进度与安装前备份。" onClose={onClose} wide trackChanges={false} footer={<div className="ws-action-row right"><button className="ws-button" type="button" onClick={onClose}>{updates.view.status?.phase === 'ready' ? '稍后安装' : '返回工作台'}</button></div>}><UpdatesPanel updates={updates}/></Drawer>;
}
