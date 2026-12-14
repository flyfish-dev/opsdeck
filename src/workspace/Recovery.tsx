import { useState } from 'react';

export function RecoveryScreen({ error, demo, busy, onRetry, onRestore, onCloud }: {
  error: string; demo: boolean; busy: boolean;
  onRetry: () => Promise<void>;
  onRestore: (file: File, password?: string) => Promise<void>;
  onCloud?: () => void;
}) {
  const [failure, setFailure] = useState('');
  return <main className="platform-start"><div>
    <h1>账套暂时未能打开</h1>
    <p role="alert">{error}</p>
    <p>原始数据保留在本机。请先关闭其他窗口后重新读取；如刚升级，请保留旧版数据库。</p>
    <button type="button" disabled={busy} onClick={() => { setFailure(''); onRetry().catch(e => setFailure(e instanceof Error ? e.message : String(e))); }}>重新读取</button>
    <form className="platform-recovery" onSubmit={async event => {
      event.preventDefault(); setFailure('');
      const data = new FormData(event.currentTarget), file = data.get('backup');
      try {
        if (!(file instanceof File) || !file.size) throw new Error('请选择完整的 .ibiz9 或 .ibiz9enc 备份文件。');
        await onRestore(file, String(data.get('password') ?? '') || undefined);
      } catch (e) { setFailure(e instanceof Error ? e.message : String(e)); }
    }}>
      <fieldset disabled={busy}>
        <legend>从完整备份恢复{demo ? '演示账套' : '正式账套'}</legend>
        <p>校验备份和全部附件成功后才替换账套。当前无法读取的原始记录会先保留在本机恢复点；恢复失败时不替换原账套。</p>
        <label>备份文件<input type="file" name="backup" accept=".ibiz9,.ibiz9enc" required/></label>
        <label>备份口令（未加密可留空）<input type="password" name="password" autoComplete="new-password"/></label>
        <label className="platform-recovery-confirm"><input type="checkbox" required/>我已确认备份来源和所属账套，同意恢复并替换当前{demo ? '演示' : '正式'}账套</label>
        <button type="submit">{busy ? '正在校验并恢复…' : '校验完整备份并恢复'}</button>
      </fieldset>
    </form>
    {onCloud && <section className="ws-cloud-recovery-entry"><h2>从云端历史恢复</h2><p>使用恢复密钥连接云空间，完整校验快照后预览。确认前不替换本机账套，恢复时仍保留原始记录检查点。</p><button type="button" onClick={onCloud}>打开云端同步与恢复</button></section>}
    {failure && <p role="alert" className="platform-error">{failure}</p>}
  </div></main>;
}
