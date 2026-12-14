import { useEffect, useRef, useState } from 'react';
import { Check, Cloud, CloudUpload, Download, History, KeyRound, LoaderCircle, LockKeyhole, Pause, Play, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react';
import { cloudErrorText, cloudIsConfirmed, cloudRestoreBlockedReason } from '../platform/cloud';
import type { CloudBookSummary, CloudController, CloudHistory, CloudKeepLocalInput, CloudRecoveryKey, CloudRestoreBlockers, CloudRestoreOutcome, CloudRestorePreview, CloudRestoreStage, CloudSnapshot, CloudStatus, CloudViewState, CloudWorkspace } from '../platform/cloud';
import { downloadBytes } from '../platform/exports';
import { Drawer, Notice } from './ui';
import './cloud-sync.css';

export interface WorkspaceCloud {
  controller: CloudController;
  view: CloudViewState;
  workspace: CloudWorkspace;
  currentSummary: CloudBookSummary | null;
  blockers: CloudRestoreBlockers;
  open: () => void;
  close: () => Promise<void>;
  restore: { stage: CloudRestoreStage | null; preview: CloudRestorePreview | null; outcome: CloudRestoreOutcome | null; error: string | null };
  prepareRestore: (snapshot: CloudSnapshot) => Promise<void>;
  confirmRestore: (input: { token: string; confirmed: true }) => Promise<void>;
  cancelRestore: () => Promise<void>;
  retryRestoreConfirmation: () => Promise<void>;
  keepLocal: (input: CloudKeepLocalInput) => Promise<void>;
}
const bytesText = (value: number) => value >= 1024 * 1024 * 1024 ? (value / 1024 / 1024 / 1024).toFixed(2) + ' GB' : value >= 1024 * 1024 ? (value / 1024 / 1024).toFixed(1) + ' MB' : value >= 1024 ? (value / 1024).toFixed(1) + ' KB' : value + ' B';
const dateText = (value: string | null) => {
  if (!value) return '尚无记录';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN') : '时间不可用';
};
const revisionText = (value: number | null) => value === null ? '尚未读取' : 'r' + value;
export function cloudHeading(status: CloudStatus, localRevision: number | null = status.localRevision): string {
  if (!status.supported) return '当前设备不支持云同步';
  switch (status.phase) {
    case 'unconfigured': return '尚未启用云同步';
    case 'locked': return '输入恢复密钥以解锁';
    case 'pending': return '本地已保存，等待同步';
    case 'syncing': return '正在加密并同步';
    case 'synced': return cloudIsConfirmed(status) && localRevision === status.syncedRevision ? '当前保存已获云端确认' : '最新本地保存仍待确认';
    case 'paused': return '云同步已暂停';
    case 'retrying': return '等待网络恢复后重试';
    case 'conflict': return '两边版本不同，需要核对';
    case 'quota': return '云空间额度不足';
    case 'error': return '云同步尚未完成';
    case 'restoring': return '正在处理云端恢复';
    default: return '云同步已连接';
  }
}
export function CloudIndicator({ cloud }: { cloud: WorkspaceCloud }) {
  const { status } = cloud.view;
  const main = cloud.workspace.key === 'main';
  const confirmed = !!status && cloudIsConfirmed(status) && cloud.workspace.revision === status.syncedRevision;
  const busy = status?.phase === 'syncing' || status?.phase === 'restoring' || !!cloud.restore.stage;
  const attention = status && ['conflict', 'quota', 'error', 'locked'].includes(status.phase);
  const label = !main ? '云同步 · 仅正式账套' : !cloud.view.desktop || !status?.enabled ? '云端同步' : attention ? '云同步待处理' : confirmed ? '云端已确认' : status.phase === 'paused' ? '云同步已暂停' : busy ? '云同步处理中' : '云同步待确认';
  const shortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? 'Command+Shift+K' : 'Ctrl+Shift+K';
  return <button type="button" className={'ws-cloud-entry' + (attention ? ' needs-attention' : '')} onClick={cloud.open} title={'打开云端同步与恢复（' + shortcut + '）'} aria-keyshortcuts="Control+Shift+K Meta+Shift+K" aria-label={label}>
    {busy ? <LoaderCircle size={14} className="ws-spin"/> : <Cloud size={14}/>}<span>{label}</span>{confirmed && main && <Check size={12}/>}
  </button>;
}
export function CloudUnsupported({ demo = false }: { demo?: boolean }) {
  return <section className="ws-panel ws-cloud-summary">
    <div className="ws-cloud-title"><Cloud size={25}/><div><h2>桌面正式账套的云同步</h2><p>{demo ? '演示账套不连接云空间，也不会上传虚构练习资料。' : '浏览器、官网演示和离线 HTML 不连接桌面云同步服务。'}</p></div></div>
    <p className="ws-cloud-muted">{demo ? '请返回“我的账套”，在桌面端明确启用云同步。' : '请在桌面客户端中启用。未启用前，资料仍仅按当前使用方式保存在本机。'}</p>
    <a className="ws-button" href="https://opsdeck.flyfish.group/download" target="_blank" rel="noreferrer"><Download size={14}/>打开官网下载页</a>
  </section>;
}
export function CloudRestoreComparison({ preview, current }: { preview: CloudRestorePreview; current: CloudBookSummary | null }) {
  const rows: [string, keyof CloudBookSummary][] = [
    ['合同记录', 'contracts'], ['发票记录', 'invoices'], ['收支流水', 'transactions'],
    ['会计凭证', 'vouchers'], ['附件原件', 'attachments'], ['税务申报记录', 'filings'], ['工商年报记录', 'annualReports'],
  ];
  return <div className="ws-cloud-comparison">
    <table><thead><tr><th>核对项目</th><th>本机当前</th><th>拟恢复的云快照</th></tr></thead><tbody>
      <tr><th>账套名称</th><td>{current?.name ?? '当前账套无法读取'}</td><td>{preview.source.name}</td></tr>
      <tr><th>原始账套版本</th><td>{revisionText(preview.expectedRevision)}</td><td>{revisionText(preview.source.revision)}</td></tr>
      {rows.map(([label, key]) => <tr key={key}><th>{label}</th><td>{current ? String(current[key]) : '未读取'}</td><td>{String(preview.source[key])}</td></tr>)}
      <tr><th>附件大小</th><td>{current ? bytesText(current.attachmentBytes) : '未读取'}</td><td>{bytesText(preview.source.attachmentBytes)}</td></tr>
    </tbody></table>
    <p className="ws-cloud-muted">云快照时间：{dateText(preview.backupCreatedAt)}。恢复后的本机版本为 {revisionText(preview.expectedRevision + 1)}，保留还原前检查点。</p>
  </div>;
}

export function CloudSyncPanel({ cloud }: { cloud?: WorkspaceCloud }) {
  const [mode, setMode] = useState<'create' | 'recover'>('create');
  const [invitation, setInvitation] = useState('');
  const [generated, setGenerated] = useState<CloudRecoveryKey | null>(null);
  const [keyVisible, setKeyVisible] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  const [keyConfirmed, setKeyConfirmed] = useState(false);
  const [inputKey, setInputKey] = useState('');
  const [recoverConfirmed, setRecoverConfirmed] = useState(false);
  const [remember, setRemember] = useState(true);
  const [savingKey, setSavingKey] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [history, setHistory] = useState<CloudHistory>({ snapshots: [], cursor: null });
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [restoreAck, setRestoreAck] = useState<string | null>(null);
  const [choosingLocal, setChoosingLocal] = useState(false);
  const [keepAck, setKeepAck] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const status = cloud?.view.status ?? null;
  useEffect(() => {
    setHistory({ snapshots: [], cursor: null }); setHistoryLoaded(false);
    setChoosingLocal(false); setKeepAck(null);
  }, [status?.vaultId]);
  useEffect(() => {
    if (status?.enabled) { setGenerated(null); setInvitation(''); setInputKey(''); setKeyVisible(false); setKeySaved(false); setKeyConfirmed(false); }
  }, [status?.enabled, status?.vaultId]);
  const run = async <T,>(operation: () => Promise<T>): Promise<T | undefined> => {
    setLocalError(null);
    try { return await operation(); } catch (error) {
      if (alive.current) setLocalError(cloudErrorText(error, [inputKey, invitation, generated?.recoveryKey]));
      return undefined;
    }
  };
  if (!cloud || !cloud.view.desktop || cloud.workspace.key !== 'main') return <CloudUnsupported demo={cloud?.workspace.key === 'demo'}/>;
  const view = cloud.view;
  if (!status) return <section className="ws-panel ws-cloud-summary">
    {view.initializing ? <><LoaderCircle className="ws-spin" size={24}/><h2>正在读取本机云同步状态</h2></> : <><Notice tone="error">{view.requestError || '暂时无法连接桌面云同步服务。'}</Notice><button type="button" className="ws-button" onClick={() => void run(cloud.controller.reconnect)}><RefreshCw size={14}/>重试连接</button></>}
  </section>;
  if (!status.supported) return <section className="ws-panel ws-cloud-summary"><Notice tone="warning">{status.message || '当前桌面环境无法使用云同步，请继续保留本地完整备份。'}</Notice></section>;

  const pending = (action: string) => view.pending.some(item => item === action);
  const commandBusy = view.pending.some(action => action !== 'status' && action !== 'history');
  const stage = cloud.restore.stage;
  const restoreBusy = stage === 'preparing' || stage === 'applying' || stage === 'confirming' || stage === 'cancelling';
  const locked = status.phase === 'locked';
  const blocking = cloudRestoreBlockedReason(cloud.workspace, cloud.blockers);
  const error = cloud.restore.error || localError || view.requestError;
  const preview = cloud.restore.preview;
  const restoreKey = preview ? JSON.stringify([preview.token, preview.snapshotId, preview.headSnapshotId, preview.localBookId, preview.expectedRevision, cloud.workspace.id, cloud.workspace.revision, status.remoteSnapshotId]) : '';
  const bindingChanged = preview && (preview.localBookId !== cloud.workspace.id || preview.expectedRevision !== cloud.workspace.revision || preview.headSnapshotId !== status.remoteSnapshotId);
  const keepKey = JSON.stringify([status.vaultId, cloud.workspace.id, cloud.workspace.revision, status.remoteSnapshotId]);
  // A renderer restart loses its preview token. The persisted restore guard must
  // still allow read-only history and a fresh preview, including an unreadable book.
  const canReadHistory = status.enabled && !locked && !restoreBusy && !stage && status.phase !== 'syncing' && !commandBusy;
  const createKey = async () => {
    const key = await cloud.controller.generateRecovery(invitation.trim());
    if (!key || typeof key.vaultId !== 'string' || !key.vaultId || typeof key.recoveryKey !== 'string' || !key.recoveryKey) throw new Error('桌面端未返回完整恢复密钥，尚未启用云同步。');
    if (alive.current) { setGenerated(key); setKeySaved(false); setKeyConfirmed(false); setKeyVisible(false); }
  };
  const saveKey = async () => {
    if (!generated) return;
    setSavingKey(true);
    try {
      const content = 'OpsDeck 云同步恢复密钥\n\n云空间：' + generated.vaultId + '\n恢复密钥：' + generated.recoveryKey +
        '\n\n此文件含敏感恢复信息。换设备时需要使用它，请保存到你控制的安全位置。不要发送到公开仓库、截图或客服群。\n';
      await downloadBytes(new TextEncoder().encode(content), 'OpsDeck-云同步恢复密钥.txt', 'text/plain;charset=utf-8');
      if (alive.current) setKeySaved(true);
    } finally { if (alive.current) setSavingKey(false); }
  };
  const connect = async (creating: boolean) => {
    if (creating && (!generated || !keySaved || !keyConfirmed)) throw new Error('请先另存恢复密钥并勾选确认。');
    if (!creating && (!inputKey.trim() || !recoverConfirmed)) throw new Error('请填写恢复密钥并确认连接。');
    const result = await cloud.controller.connect({ recoveryKey: creating ? generated!.recoveryKey : inputKey.trim(), invitation: creating ? invitation.trim() : null, confirmed: true, remember });
    if (!result.enabled) throw new Error(result.message || '云空间尚未连接，请检查提示。');
    if (alive.current) { setInputKey(''); setGenerated(null); setInvitation(''); setRecoverConfirmed(false); }
  };
  const readHistory = async (append: boolean) => {
    const result = await cloud.controller.history(append ? history.cursor : null);
    if (!result || !Array.isArray(result.snapshots) || !(result.cursor === null || typeof result.cursor === 'string') ||
        result.snapshots.some(item => typeof item.id !== 'string' || !item.id || typeof item.createdAt !== 'string' || !Array.isArray(item.objectHashes) || typeof item.manifestHash !== 'string')) {
      throw new Error('云历史返回不完整，请重新读取。');
    }
    if (alive.current) {
      const combined = append ? [...history.snapshots, ...result.snapshots] : result.snapshots;
      setHistory({ snapshots: [...new Map(combined.map(item => [item.id, item])).values()], cursor: result.cursor });
      setHistoryLoaded(true);
    }
  };
  const remembered = <label className="ws-cloud-check"><input type="checkbox" checked={remember} disabled={commandBusy} onChange={event => setRemember(event.target.checked)}/><span>保存在系统凭据库，下次启动自动同步。<small>系统凭据库不可用时不会改为明文保存；下次需要重新输入恢复密钥。</small></span></label>;

  return <div className="ws-cloud-panels">
    <section className="ws-panel ws-cloud-summary">
      <div className="ws-cloud-title"><div className="ws-cloud-symbol">{status.phase === 'syncing' || restoreBusy ? <LoaderCircle size={24} className="ws-spin"/> : locked ? <LockKeyhole size={24}/> : <Cloud size={24}/>}</div><div><h2 aria-live="polite">{cloudHeading(status, cloud.workspace.revision ?? status.localRevision)}</h2><p>仅同步正式账套中已经成功保存的资料与附件。</p></div></div>
      {status.enabled && <><dl className="ws-cloud-meta">
        <div><dt>本机已保存版本</dt><dd>{revisionText(cloud.workspace.revision ?? status.localRevision)}</dd></div>
        <div><dt>云端已确认的本机版本</dt><dd>{revisionText(status.syncedRevision)}</dd></div>
        <div><dt>最近云端确认</dt><dd>{dateText(status.lastSyncedAt)}</dd></div>
        <div><dt>云空间用量</dt><dd>{bytesText(status.usedBytes)}{status.quotaBytes > 0 ? ' / ' + bytesText(status.quotaBytes) : ' · 额度待确认'}</dd></div>
      </dl>{status.pendingRevision !== null && <p className="ws-cloud-muted">等待确认的本机保存：{revisionText(status.pendingRevision)}。尚未保存的表单不包含在同步中。</p>}</>}
      {status.message && <Notice tone={['error', 'conflict', 'quota'].includes(status.phase) ? 'warning' : 'info'}>{status.message}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {status.errorCode && <p className="ws-cloud-muted">错误代码：{status.errorCode}</p>}
      {status.nextRetryAt && status.phase === 'retrying' && <p className="ws-cloud-muted">预计下次尝试：{dateText(status.nextRetryAt)}。你也可以在网络恢复后手动同步。</p>}
      {status.enabled && !status.keyStored && <Notice tone="warning">系统凭据库未保存恢复密钥。重新启动后可能需要再次输入，请保留另存的密钥文件。</Notice>}
      {status.phase === 'restoring' && !stage && <Notice tone="warning">上次云端恢复尚未确认，自动上传保持暂停。请核对本机资料；可以重新读取云端历史并预览，或明确选择以本机版本继续同步。</Notice>}
      {status.enabled && !locked && <div className="ws-action-row ws-cloud-actions">
        <button type="button" className="ws-button primary" disabled={commandBusy || !!stage || status.phase === 'syncing' || status.phase === 'restoring' || status.phase === 'conflict' || status.phase === 'paused'} onClick={() => void run(() => cloud.controller.sync())}><CloudUpload size={14}/>{pending('sync') ? '正在请求同步…' : '立即同步'}</button>
        <button type="button" className="ws-button" disabled={commandBusy || !!stage || status.phase === 'restoring'} onClick={() => void run(() => cloud.controller.pause(status.phase !== 'paused'))}>{status.phase === 'paused' ? <Play size={14}/> : <Pause size={14}/>} {status.phase === 'paused' ? '恢复自动同步' : '暂停自动同步'}</button>
      </div>}
      {status.phase === 'syncing' && <div className="ws-cloud-progress" aria-live="polite">
        <div role="progressbar" aria-label="云同步传输" aria-valuemin={0} aria-valuemax={100} aria-valuenow={status.totalBytes > 0 ? Math.min(100, Math.round(status.uploadedBytes / status.totalBytes * 100)) : undefined} className={'ws-cloud-track' + (status.totalBytes ? '' : ' indeterminate')}><span style={status.totalBytes > 0 ? { width: Math.min(100, status.uploadedBytes / status.totalBytes * 100) + '%' } : undefined}/></div>
        <p>{bytesText(status.uploadedBytes)}{status.totalBytes > 0 ? ' / ' + bytesText(status.totalBytes) : ' · 总大小待确认'} · 上传结束后仍需云端确认</p>
      </div>}
      <p className="ws-cloud-muted">云同步需要网络与可用额度。请继续另存完整备份；离线、暂停、冲突或失败时，不把最新本地记录视为已经送达云端。</p>
    </section>

    {!status.enabled && <section className="ws-panel"><header className="ws-panel-head"><div><h2>连接你的私有云空间</h2><p>明确启用后，桌面端才会加密并上传正式账套快照。</p></div><KeyRound size={22}/></header><div className="ws-panel-body">
      <div className="ws-cloud-modes"><button type="button" className={mode === 'create' ? 'active' : ''} disabled={commandBusy} onClick={() => { setMode('create'); setLocalError(null); setInputKey(''); }}>首次启用</button><button type="button" className={mode === 'recover' ? 'active' : ''} disabled={commandBusy} onClick={() => { setMode('recover'); setLocalError(null); setGenerated(null); setInvitation(''); }}>已有恢复密钥</button></div>
      {mode === 'create' ? <form onSubmit={event => { event.preventDefault(); void run(generated ? () => connect(true) : createKey); }}>
        <label className="ws-cloud-field"><span>开通邀请码</span><input type="password" autoComplete="off" spellCheck={false} value={invitation} disabled={commandBusy || !!generated} onChange={event => setInvitation(event.target.value)} required/></label>
        {!generated ? <><p className="ws-cloud-muted">生成密钥不会创建服务器资料。请先准备好保存密钥的位置，再继续。</p><button type="submit" className="ws-button primary" disabled={commandBusy || !invitation.trim()}><KeyRound size={14}/>{pending('generate') ? '正在生成…' : '生成恢复密钥'}</button></> : <div className="ws-cloud-key">
          <Notice tone="warning">换设备恢复需要此密钥。请主动保存到你控制的安全位置，再确认启用。</Notice>
          <label className="ws-cloud-field"><span>恢复密钥</span><input type={keyVisible ? 'text' : 'password'} readOnly value={generated.recoveryKey} autoComplete="off" spellCheck={false} aria-label="新生成的恢复密钥"/></label>
          <div className="ws-action-row"><button type="button" className="ws-text-button" onClick={() => setKeyVisible(!keyVisible)}>{keyVisible ? '隐藏密钥' : '显示密钥'}</button><button type="button" className="ws-button" disabled={savingKey || commandBusy} onClick={() => void run(saveKey)}><Download size={14}/>{savingKey ? '正在保存…' : '保存恢复密钥文件'}</button>{keySaved && <span className="ws-cloud-saved"><Check size={13}/>文件已保存</span>}</div>
          <label className="ws-cloud-check"><input type="checkbox" checked={keyConfirmed} disabled={!keySaved || commandBusy} onChange={event => setKeyConfirmed(event.target.checked)}/><span>我已另存恢复密钥，并知道换设备恢复时需要它。</span></label>
          {remembered}<button type="submit" className="ws-button primary" disabled={!keySaved || !keyConfirmed || commandBusy}><ShieldCheck size={14}/>{pending('connect') ? '正在连接云空间…' : '确认并启用云同步'}</button>
        </div>}
      </form> : <form onSubmit={event => { event.preventDefault(); void run(() => connect(false)); }}>
        <label className="ws-cloud-field"><span>恢复密钥</span><input type="password" autoComplete="off" spellCheck={false} value={inputKey} disabled={commandBusy} onChange={event => { setInputKey(event.target.value); setRecoverConfirmed(false); }} required/></label>
        <Notice>连接后先读取并核对云端历史；不会自动把远端账套覆盖到这台设备。本机有其他业务资料时，请先另存备份。</Notice>
        <label className="ws-cloud-check"><input type="checkbox" checked={recoverConfirmed} disabled={commandBusy} onChange={event => setRecoverConfirmed(event.target.checked)}/><span>我确认使用此密钥连接已有云空间，并核对本机与云端资料。</span></label>
        {remembered}<button type="submit" className="ws-button primary" disabled={commandBusy || !inputKey.trim() || !recoverConfirmed}><KeyRound size={14}/>{pending('connect') ? '正在连接…' : '连接已有云空间'}</button>
      </form>}
    </div></section>}

    {status.enabled && locked && <section className="ws-panel"><header className="ws-panel-head"><h2>解锁此设备的云同步</h2><LockKeyhole size={22}/></header><form className="ws-panel-body" onSubmit={event => { event.preventDefault(); void run(async () => { const result = await cloud.controller.unlock(inputKey.trim(), remember); if (result.phase === 'locked') throw new Error(result.message || '尚未解锁，请核对恢复密钥。'); if (alive.current) setInputKey(''); }); }}>
      <label className="ws-cloud-field"><span>恢复密钥</span><input type="password" autoComplete="off" spellCheck={false} value={inputKey} disabled={commandBusy} onChange={event => setInputKey(event.target.value)} required/></label>{remembered}<button type="submit" className="ws-button primary" disabled={commandBusy || !inputKey.trim()}><KeyRound size={14}/>{pending('unlock') ? '正在解锁…' : '解锁云同步'}</button>
    </form></section>}

    {cloud.restore.outcome && <Notice tone={cloud.restore.outcome.cloudConfirmed ? 'success' : 'info'}><strong>本机恢复已完成，数据版本 {revisionText(cloud.restore.outcome.appliedRevision)}</strong><div>{cloud.restore.outcome.message}</div></Notice>}
    {(stage || preview) && <section className="ws-panel"><header className="ws-panel-head"><div><h2>{stage === 'applied' ? '完成恢复后的云端确认' : '云端快照恢复预览'}</h2><p>先核对，再替换；本机原记录保留在还原前检查点。</p></div><RotateCcw size={22}/></header><div className="ws-panel-body">
      {restoreBusy && <Notice><LoaderCircle size={14} className="ws-spin"/> {stage === 'preparing' ? '正在下载、解密并完整校验快照，尚未替换账套。' : stage === 'applying' ? '正在重新核对云端与本机版本，通过后保存附件、保留检查点并恢复。' : stage === 'cancelling' ? '正在结束这次恢复操作并保留当前本机资料。' : '本机恢复已完成，正在确认后续云同步基线。'}</Notice>}
      {stage === 'cleanup' && <><Notice tone="warning">快照未完成预览校验，本机账套尚未替换。请结束这次恢复后再继续。</Notice><button type="button" className="ws-button" disabled={commandBusy} onClick={() => void run(cloud.cancelRestore)}>结束未完成的恢复</button></>}
      {preview && stage === 'preview' && <>
        <CloudRestoreComparison preview={preview} current={cloud.currentSummary}/>
        <Notice tone="warning">确认后使用所选云快照替换当前正式账套，不合并两边的修改。独立税务网关任务不包含在此快照中。</Notice>
        {blocking && <Notice tone="warning">{blocking}</Notice>}
        {bindingChanged && <Notice tone="warning">本机或云端版本已经变化，请取消预览后重新核对。</Notice>}
        <label className="ws-cloud-check"><input type="checkbox" checked={restoreAck === restoreKey} disabled={!!blocking || !!bindingChanged || commandBusy} onChange={event => setRestoreAck(event.target.checked ? restoreKey : null)}/><span>我已核对账套、快照时间和记录数量，同意保留检查点后恢复。</span></label>
        <div className="ws-action-row ws-cloud-actions"><button type="button" className="ws-button" disabled={commandBusy} onClick={() => void run(cloud.cancelRestore)}>取消恢复预览</button><button type="button" className="ws-button primary" disabled={restoreAck !== restoreKey || !!blocking || !!bindingChanged || commandBusy} onClick={() => void run(() => cloud.confirmRestore({ token: preview.token, confirmed: true }))}><RotateCcw size={14}/>保留检查点并恢复</button></div>
        <details className="ws-cloud-details"><summary>已核验的快照身份</summary><dl><dt>快照</dt><dd>{preview.snapshotId}</dd><dt>完整备份 SHA-256</dt><dd>{preview.backupSha256}</dd></dl></details>
      </>}
      {stage === 'applied' && <><Notice tone="warning">本机恢复已完成，云端确认尚未完成。下面的重试只处理云端确认；如果本机又有保存，请核对当前版本后选择“以本机版本继续同步”。</Notice><div className="ws-action-row ws-cloud-actions"><button type="button" className="ws-button primary" disabled={commandBusy || !!blocking} onClick={() => void run(cloud.retryRestoreConfirmation)}><RefreshCw size={14}/>重试云端确认</button><button type="button" className="ws-button" disabled={commandBusy} onClick={() => void run(cloud.cancelRestore)}>保留本机并暂停同步</button></div></>}
    </div></section>}

    {status.enabled && !locked && <section className="ws-panel"><header className="ws-panel-head"><div><h2>云端历史</h2><p>读取历史不会替换本机数据；只有明确确认恢复后才会修改账套。</p></div><History size={22}/></header><div className="ws-panel-body">
      <button type="button" className="ws-button" disabled={!canReadHistory || pending('history')} onClick={() => void run(() => readHistory(false))}><RefreshCw size={14}/>{pending('history') ? '正在读取历史…' : historyLoaded ? '刷新云端历史' : '读取云端历史'}</button>
      {historyLoaded && !history.snapshots.length && <p className="ws-cloud-muted">此次读取没有返回可恢复快照。只有成功上传并经云端确认的快照会出现在这里。</p>}
      <div className="ws-cloud-history">{history.snapshots.map(item => <article key={item.id}><div><strong>{dateText(item.createdAt)}</strong><small>{item.id === status.remoteSnapshotId ? '云端最新' : '历史快照'}</small><code>{item.id}</code></div><button type="button" className="ws-button" disabled={!canReadHistory || !!blocking} onClick={() => void run(() => cloud.prepareRestore(item))}>预览恢复</button></article>)}</div>
      {history.cursor && <button type="button" className="ws-text-button" disabled={!canReadHistory || pending('history')} onClick={() => void run(() => readHistory(true))}>读取更多历史</button>}
      {blocking && <p className="ws-cloud-muted">{blocking}</p>}
    </div></section>}

    {status.enabled && !locked && (['conflict', 'paused', 'error'].includes(status.phase) || (status.phase === 'restoring' && (!stage || stage === 'applied'))) && <section className="ws-panel"><header className="ws-panel-head"><div><h2>核对同步方向</h2><p>适用于版本冲突，或恢复中断后重新确认本机资料。</p></div></header><div className="ws-panel-body">
      <p className="ws-cloud-muted">请先查看云端历史。选择本机继续后，当前本机账套作为后续同步版本，远端其他修改不会自动合并到本机。</p>
      {!choosingLocal ? <button type="button" className="ws-button" disabled={restoreBusy || commandBusy || !!blocking || !cloud.workspace.readable} onClick={() => { setChoosingLocal(true); setKeepAck(null); }}>以本机版本继续同步…</button> : <>
        <Notice tone="warning">即将使用本机 {revisionText(cloud.workspace.revision)} 继续同步。请确认当前账套是你准备保留的内容。</Notice>
        <label className="ws-cloud-check"><input type="checkbox" checked={keepAck === keepKey} disabled={commandBusy || !!blocking} onChange={event => setKeepAck(event.target.checked ? keepKey : null)}/><span>我已核对本机内容与云端历史，确认使用当前本机版本。</span></label>
        <div className="ws-action-row"><button type="button" className="ws-button" disabled={commandBusy} onClick={() => setChoosingLocal(false)}>取消</button><button type="button" className="ws-button primary" disabled={keepAck !== keepKey || commandBusy || !!blocking || cloud.workspace.revision === null} onClick={() => void run(async () => { await cloud.keepLocal({ expectedHeadSnapshotId: status.remoteSnapshotId, expectedRevision: cloud.workspace.revision!, confirmed: true }); if (alive.current) { setChoosingLocal(false); setKeepAck(null); } })}>确认以本机版本继续</button></div>
      </>}
    </div></section>}

    {status.enabled && <details className="ws-cloud-details"><summary>云空间与同步身份</summary><dl><dt>云空间</dt><dd>{status.vaultId}</dd><dt>本机已确认基线</dt><dd>{status.headSnapshotId || '尚无'}</dd><dt>最近读取的云端最新快照</dt><dd>{status.remoteSnapshotId || '尚无'}</dd></dl></details>}
  </div>;
}
export function CloudSyncDrawer({ cloud }: { cloud: WorkspaceCloud }) {
  const waiting = ['preparing', 'applying', 'confirming', 'cancelling'].includes(cloud.restore.stage ?? '');
  return <Drawer title="云端同步与恢复" subtitle="查看云端确认版本、密钥状态和可恢复的历史。" wide trackChanges={false} onClose={() => { if (!waiting) void cloud.close().catch(() => undefined); }} footer={<div className="ws-action-row right"><button type="button" className="ws-button" disabled={waiting} onClick={() => void cloud.close().catch(() => undefined)}>{cloud.restore.stage === 'preview' ? '取消预览并返回工作台' : '返回工作台'}</button></div>}><CloudSyncPanel cloud={cloud}/></Drawer>;
}

export function CloudExitDrawer({ cloud }: { cloud: WorkspaceCloud }) {
  const [error, setError] = useState<string | null>(null);
  const pending = cloud.view.pending.includes('exit');
  const dirty = cloud.blockers.dirtyForms > 0 || cloud.blockers.importing;
  const unsafeToExit = cloud.blockers.saving || cloud.blockers.pendingForms > 0 || cloud.blockers.updatePreparing ||
    ['preparing', 'applying', 'confirming', 'cancelling'].includes(cloud.restore.stage ?? '');
  const cannotWaitForSync = unsafeToExit || dirty || !!cloud.restore.stage || ['restoring', 'locked', 'conflict', 'quota'].includes(cloud.view.status?.phase ?? '');
  const cancel = () => { if (!pending) cloud.controller.dismissClose(); };
  const exit = async (allowUnsynced: boolean) => {
    setError(null);
    try { await cloud.controller.exit(allowUnsynced); }
    catch (failure) { setError(cloudErrorText(failure)); }
  };
  return <Drawer title="退出前核对云同步" subtitle="还有本机资料尚未完成云端确认。" onClose={cancel} trackChanges={false} footer={<div className="ws-action-row ws-cloud-actions right">
    <button type="button" className="ws-button" disabled={pending} onClick={cancel}>取消退出</button>
    <button type="button" className="ws-button primary" disabled={pending || cannotWaitForSync} onClick={() => void exit(false)}><CloudUpload size={14}/>{pending ? '正在处理退出请求…' : '同步完成后退出'}</button>
    <button type="button" className="ws-button danger" disabled={pending || unsafeToExit} onClick={() => void exit(true)}>{dirty ? '放弃未保存编辑，仅保留本机已保存并退出' : '仅保留本机并退出'}</button>
  </div>}>
    <Notice tone="warning">只有已经获云端确认的版本可以从云端恢复。选择仅保留本机退出时，未同步的已保存记录和待同步队列仍留在这台设备。</Notice>
    {dirty && <Notice tone="warning">还有未保存的表单或未确认的导入，它们不属于已保存资料，也不会被同步。请取消退出并处理，或明确放弃这些未保存修改。</Notice>}
    {unsafeToExit && <Notice>正在保存或处理恢复/更新步骤，请等待完成后再退出。</Notice>}
    {(cloud.restore.stage || cloud.view.status?.phase === 'restoring') && <Notice>云端恢复尚待核对。请先完成或取消恢复；直接退出后，云同步会保持恢复保护，重新打开时需要人工核对。</Notice>}
    {cloud.view.status?.phase === 'locked' && <Notice>此设备的云空间尚未解锁。请取消退出并输入恢复密钥，或选择仅保留本机退出。</Notice>}
    {pending && <Notice><LoaderCircle size={14} className="ws-spin"/> 正在处理明确的退出请求，请保持窗口打开。</Notice>}
    {(error || cloud.view.requestError) && <Notice tone="error">{error || cloud.view.requestError}</Notice>}
    <p className="ws-cloud-muted">异常断电或操作系统强制关闭不能保证完成上传；请保留本地备份和恢复密钥。</p>
  </Drawer>;
}
