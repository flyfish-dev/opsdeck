import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Workspace } from './workspace/Workspace';
import { RecoveryScreen } from './workspace/Recovery';
import type { WorkspaceServices } from './workspace/types';
import { assertEditUnchanged, type EditSnapshot } from './workspace/edit-snapshot';
import { applyAction, createDemoState, createEmptyState, defaultProfile, validateState } from './core';
import type { Attachment, PlatformAction, PlatformState } from './core/types';
import { assertWorkspaceUnchanged, captureWorkspace, getBlob, isDesktop, loadState, loadRecovery, putBlob, readLegacy, recoveryRevision, requestDurableStorage, saveState, storageLabel, type WorkspaceKey, type WorkspaceSnapshot } from './platform/storage';
import { migrateLegacy } from './platform/migration';
import { encodeBackup, fromBase64, sha256, toBase64 } from './platform/backup';
import { restoreWorkspaceBackup } from './platform/recovery';
import { downloadBytes, exportFilingBundle, exportFinancialReport, exportRecords } from './platform/exports';
import { previewTransactionFile, TransactionImportCancelled, type ImportPreview } from './platform/imports';
import { ImportPreviewDialog } from './platform/ImportPreview';
import './platform/platform.css';
import { createTaxGatewayClient, getTaxJob } from './tax/client';
import { syncTaxJobToBook } from './tax/book-sync';
import { publicDemo, ledgerBroadcastName } from './platform/runtime';
import { UpdateController, assertUpdateInstallRequest, isUpdateShortcut, updateBlocksLedgerWrites, type UpdateInstallRequest } from './platform/updates';
import { UpdatesDrawer, type WorkspaceUpdates } from './workspace/Updates';
import { EditingLockContext, FormActivityContext, type FormActivity } from './workspace/ui';
import { CloudController, applyCloudRestoreSession, assertCloudKeepLocal, assertCloudRestoreBinding, cloudBookSummary, cloudErrorText, cloudIsConfirmed, cloudRestoreBlockedReason, discardCloudRestoreBytes, isCloudShortcut, validateCloudRestore, type CloudKeepLocalInput, type CloudPreparedRestore, type CloudRestoreSession, type CloudRestoreStage, type CloudSnapshot, type CloudWorkspace } from './platform/cloud';
import { CloudExitDrawer, CloudSyncDrawer, type WorkspaceCloud } from './workspace/CloudSync';
const rawTaxGateway = createTaxGatewayClient();

// Additive v0.9 development fields have explicit, conservative defaults.
function hydrate(document:PlatformState):PlatformState {
  if(document.schemaVersion!==9)return document;
  return {...document,profile:{...defaultProfile(document.createdAt),...document.profile},apiTaxRecords:document.apiTaxRecords??[],annualReports:document.annualReports??[],invoices:document.invoices?.map(invoice=>({...invoice,replacesUnbilledTransactionId:invoice.replacesUnbilledTransactionId??'',purchaseAccountCode:invoice.purchaseAccountCode??''})),transactions:document.transactions?.map(transaction=>({...transaction,filingId:transaction.filingId??'',apiJobId:transaction.apiJobId??''}))};
}

export default function App() {
  const [state, setState] = useState<PlatformState | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importing, setImporting] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updater] = useState(() => new UpdateController({ desktop: isDesktop() && !publicDemo }));
  const updateView = useSyncExternalStore(updater.subscribe, updater.getSnapshot, updater.getSnapshot);
  const preparingUpdate = updateBlocksLedgerWrites(updateView.status);
  const formsRef = useRef(new Map<string, FormActivity>());
  const formCountsRef = useRef({ dirtyForms: 0, pendingForms: 0 });
  const [formCounts, setFormCounts] = useState(formCountsRef.current);
  const importResolver = useRef<{ resolve:()=>void; reject:(reason:Error)=>void } | null>(null);
  const importSessionRef = useRef<WorkspaceSnapshot | null>(null);
  const stateRef = useRef<PlatformState | null>(null);
  const keyRef = useRef<WorkspaceKey>(publicDemo ? 'demo' : 'main');
  const [cloud] = useState(() => new CloudController({ desktop: isDesktop() && !publicDemo, workspace: () => keyRef.current }));
  const cloudView = useSyncExternalStore(cloud.subscribe, cloud.getSnapshot, cloud.getSnapshot);
  const [cloudOpen, setCloudOpen] = useState(false);
  const [cloudRestoreUi, setCloudRestoreUi] = useState<WorkspaceCloud['restore']>({ stage: null, preview: null, outcome: null, error: null });
  const cloudRestoreRef = useRef<CloudRestoreSession | null>(null);
  const cloudCleanupTokenRef = useRef<string | null>(null);
  const cloudStageRef = useRef<CloudRestoreStage | null>(null);
  const [cloudRecoveryRevision, setCloudRecoveryRevision] = useState<number | null>(null);
  const loadErrorRef = useRef(false);
  loadErrorRef.current = !!loadError;
  const busyRef = useRef(false);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const loadsRef = useRef(new Map<WorkspaceKey, Promise<PlatformState>>());
  const publish = useCallback((next:PlatformState) => { stateRef.current=next; setState(next); },[]);
  const reportFormActivity = useCallback((id: string, activity: FormActivity | null) => {
    if (activity && (activity.dirty || activity.pending)) formsRef.current.set(id, activity);
    else formsRef.current.delete(id);
    const values = [...formsRef.current.values()];
    const next = { dirtyForms: values.filter(value => value.dirty).length, pendingForms: values.filter(value => value.pending).length };
    formCountsRef.current = next;
    setFormCounts(previous => previous.dirtyForms === next.dirtyForms && previous.pendingForms === next.pendingForms ? previous : next);
  }, []);
  useEffect(() => { void cloud.start(); return () => cloud.stop(); }, [cloud]);
  useEffect(() => {
    const status = cloudView.status;
    if (!status || !cloudIsConfirmed(status)) return;
    setCloudRestoreUi(previous => previous.outcome && !previous.outcome.cloudConfirmed && status.syncedRevision !== null && status.syncedRevision >= previous.outcome.appliedRevision && !previous.stage
      ? { ...previous, outcome: { ...previous.outcome, cloudConfirmed: true, message: '本机恢复已完成，当前保存版本也已获云端确认。' } } : previous);
  }, [cloudView.status]);
  const cloudBlocksMutation = useCallback(() => ['preparing', 'preview', 'applying', 'confirming', 'cleanup', 'cancelling'].includes(cloudStageRef.current ?? '') ||
    (cloud.getSnapshot().status?.phase === 'restoring' && cloudRestoreRef.current?.appliedRevision == null), [cloud]);
  const preparingCloud = cloudBlocksMutation();
  useEffect(() => {
    if (!state || loadError) return;
    void updater.start();
    return () => updater.stop();
  }, [updater, !!state, !!loadError]);
  useEffect(() => {
    const openUpdates = (event: KeyboardEvent) => {
      if (isUpdateShortcut(event)) { event.preventDefault(); setUpdateOpen(true); }
      else if (isCloudShortcut(event)) { event.preventDefault(); setCloudOpen(true); }
    };
    window.addEventListener('keydown', openUpdates);
    return () => window.removeEventListener('keydown', openUpdates);
  }, []);
  const runExclusive = useCallback(async <T,>(operation:()=>Promise<T>, allowCloudRestore=false):Promise<T> => {
    if(updateBlocksLedgerWrites(updater.getSnapshot().status))throw new Error('正在创建更新前备份并准备安装，请等待完成后再修改账务资料。');
    if(!allowCloudRestore&&cloudBlocksMutation())throw new Error('云端恢复正在预览或处理中，请完成或取消后再修改账务资料。');
    if(busyRef.current)throw new Error('正在保存上一项操作，请稍候。');
    busyRef.current=true;setBusy(true);
    const guardedOperation = () => {
      if(updateBlocksLedgerWrites(updater.getSnapshot().status))throw new Error('正在创建更新前备份并准备安装，请等待完成后再修改账务资料。');
      if(!allowCloudRestore&&cloudBlocksMutation())throw new Error('云端恢复正在预览或处理中，请完成或取消后再修改账务资料。');
      return operation();
    };
    try{
      return await (typeof navigator!=='undefined'&&navigator.locks?navigator.locks.request('opsdeck-ledger-mutation',guardedOperation):guardedOperation());
    }finally{busyRef.current=false;setBusy(false);}
  },[updater,cloudBlocksMutation]);
  const execute = useCallback(async <T,>(operation:()=>Promise<T>):Promise<T> => runExclusive(async()=>{
    const snapshot=stateRef.current;
    if(snapshot){const disk=await loadState(keyRef.current);if(disk&&disk.revision!==snapshot.revision){const refreshed=hydrate(disk);validateState(refreshed);publish(refreshed);throw new Error('另一窗口已更新账套，当前数据已刷新，请复核后重试。');}}
    if(updateBlocksLedgerWrites(updater.getSnapshot().status))throw new Error('正在创建更新前备份并准备安装，请等待完成后再修改账务资料。');
    if(cloudBlocksMutation())throw new Error('云端恢复正在预览或处理中，当前操作尚未写入。');
    return operation();
  }),[publish,runExclusive,updater,cloudBlocksMutation]);
  const current = () => {if(!stateRef.current)throw new Error('账套尚未加载完成。');return stateRef.current;};
  const persist = useCallback(async(next:PlatformState, previous:number, recovery=false)=>{
    if(updateBlocksLedgerWrites(updater.getSnapshot().status))throw new Error('正在创建更新前备份并准备安装，账务资料尚未写入，请稍后重试。');
    if(cloudBlocksMutation())throw new Error('云端恢复正在预览或处理中，账务资料尚未写入。');
    validateState(next);await saveState(keyRef.current,next,previous,recovery);publish(next);
    channelRef.current?.postMessage({key:keyRef.current,revision:next.revision});
  },[publish,updater,cloudBlocksMutation]);
  const dispatch = useCallback(async(action:PlatformAction,expected?:EditSnapshot)=>execute(async()=>{
    const before=current();assertEditUnchanged(before,expected);await persist(applyAction(before,action),before.revision);
  }),[execute,persist]);
  const load = useCallback(async(key:WorkspaceKey)=>{
    let pending=loadsRef.current.get(key);
    if(!pending){
      pending=(async()=>{
        let data=await loadState(key);
        if(!data && key==='main') {
          const legacy=await readLegacy();if(legacy)data=await migrateLegacy(legacy);
          if(data){data={...data,revision:1};validateState(data);await saveState(key,data,0);}
        }
        if(!data && key==='demo') {
          data={...createDemoState({at:new Date().toISOString()}),revision:1};
          validateState(data);await saveState('demo',data,0);
        }
        if(!data)data=createEmptyState();data=hydrate(data);validateState(data);return data;
      })();
      loadsRef.current.set(key,pending);
    }
    try{const data=await pending;keyRef.current=key;publish(data);setLoadError('');}
    finally{if(loadsRef.current.get(key)===pending)loadsRef.current.delete(key);}
  },[publish]);
  useEffect(()=>{
    let live=true;
    load(publicDemo ? 'demo' : 'main').catch(error=>{if(live)setLoadError(error instanceof Error?error.message:String(error));});
    if(!publicDemo)requestDurableStorage().catch(()=>undefined);
    if('BroadcastChannel' in window){
      const channel=new BroadcastChannel(ledgerBroadcastName);channelRef.current=channel;
      channel.onmessage=event=>{
        if(event.data?.key===keyRef.current && event.data.revision>(stateRef.current?.revision??0) && !busyRef.current){
          // Reserve the same UI mutation gate as workspace switches before awaiting disk.
          busyRef.current=true;setBusy(true);
          load(keyRef.current).catch(error=>setLoadError(String(error))).finally(()=>{busyRef.current=false;setBusy(false);});
        }
      };
    }
    return()=>{live=false;channelRef.current?.close();channelRef.current=null;};
  },[load]);
  useEffect(()=>{
    if(!('__TAURI_INTERNALS__' in window))return;
    const openExternal=(event:MouseEvent)=>{
      const anchor=(event.target as Element|null)?.closest('a[href]') as HTMLAnchorElement|null;
      if(!anchor||!anchor.href.startsWith('https://'))return;
      event.preventDefault();
      import('@tauri-apps/plugin-opener').then(({openUrl})=>openUrl(anchor.href)).catch(error=>window.alert(`官方页面未能打开，请在浏览器打开：${anchor.href}\n${String(error)}`));
    };
    document.addEventListener('click',openExternal);return()=>document.removeEventListener('click',openExternal);
  },[]);
  useEffect(()=>{
    if(!state||loadError||!('__TAURI_INTERNALS__' in window))return;
    let cancelled=false,secondFrame=0;
    const firstFrame=requestAnimationFrame(()=>{secondFrame=requestAnimationFrame(()=>{
      if(!cancelled)import('@tauri-apps/api/core').then(({invoke})=>{
        if(!cancelled)return invoke('report_frontend_ready');
      }).catch(()=>undefined);
    });});
    return()=>{cancelled=true;cancelAnimationFrame(firstFrame);cancelAnimationFrame(secondFrame);};
  },[!!state,loadError]);
  const appendTaxAttachment=async(document:PlatformState,bytes:Uint8Array,name:string,mime:string,expectedHash?:string)=>{
    const hash=await sha256(bytes);if(expectedHash&&hash!==expectedHash)throw new Error('税务凭证原件摘要校验失败，未更新账本。');
    if(!bytes.length||bytes.length>25*1024*1024)throw new Error('税务凭证必须是 25 MB 以内的非空文件。');
    // Verified receipt bytes also repair a missing blob behind existing metadata.
    await putBlob(hash,bytes);
    const existing=document.attachments.find(a=>a.sha256===hash);if(existing)return {document,id:existing.id};
    const attachment:Attachment={id:crypto.randomUUID(),name:name.replace(/[\\/]/g,'_'),mime,size:bytes.length,sha256:hash,storageKey:hash,createdAt:new Date().toISOString()};
    return {document:applyAction(document,{type:'add_attachment',attachment}),id:attachment.id};
  };
  const taxGateway=useMemo(()=>({...rawTaxGateway,
    prepare:(input:Parameters<typeof rawTaxGateway.prepare>[0])=>execute(()=>rawTaxGateway.prepare({...input,book:current()})),
    review:(id:string,input:Parameters<typeof rawTaxGateway.review>[1])=>execute(()=>rawTaxGateway.review(id,{...input,book:current()})),
    submit:(id:string,input:Parameters<typeof rawTaxGateway.submit>[1])=>execute(()=>rawTaxGateway.submit(id,{...input,book:current()})),
  }),[execute]);
  const services:WorkspaceServices={
    taxGateway: publicDemo ? undefined : taxGateway,
    syncTaxJobToBook:id=>execute(()=>syncTaxJobToBook(id,{
      currentWorkspace:()=>({key:keyRef.current,document:current()}),
      getJob:getTaxJob,putBlob,persist,
    })),
    syncTaxRefundToBook:(id,input)=>execute(async()=>{
      const before=current(),job=await getTaxJob(id);
      if(before.demo||job.environment!=='production'||job.sourceBookId!==before.id||job.taxpayerId!==before.profile.creditCode.toUpperCase())throw new Error('只能登记当前真实账套的正式退税事实。');
      const followUp=job.followUps.find(item=>item.id===input.followUpId&&item.kind==='refund'&&item.status==='completed');
      if(!followUp?.evidence||!followUp.externalReference)throw new Error('请先在退税跟进中保存真实办结编号和退款凭证。');
      const file=followUp.evidence;
      const saved=await appendTaxAttachment(before,fromBase64(file.base64),file.name,file.mime,file.sha256);
      const next=applyAction(saved.document,{type:'record_api_tax_refund',jobId:job.id,refundedMinor:input.refundedMinor,reference:followUp.externalReference,attachmentIds:[saved.id],reason:input.reason});
      await persist({...next,revision:before.revision+1},before.revision);
    }),
    exportBackup:password=>execute(async()=>{
      const snapshot=structuredClone(current());const hashes=[...new Set(snapshot.attachments.map(a=>a.sha256))];const blobs=[];
      for(const hash of hashes){const bytes=await getBlob(hash);if(await sha256(bytes)!==hash)throw new Error('附件原件校验失败，未生成不完整备份。');blobs.push({hash,content:toBase64(bytes)});}
      const bytes=await encodeBackup({schema:'indiebiz.backup.v9',createdAt:new Date().toISOString(),state:snapshot,blobs},password);
      await downloadBytes(bytes,`个体管家-${snapshot.demo?'演示':'账套'}-${new Date().toISOString().slice(0,10)}.${password?'ibiz9enc':'ibiz9'}`);
    }),
    importBackup:(file,password)=>execute(async()=>{
      const next=await restoreWorkspaceBackup({key:keyRef.current,bytes:new Uint8Array(await file.arrayBuffer()),password,expectedRevision:current().revision});
      publish(next);channelRef.current?.postMessage({key:keyRef.current,revision:next.revision});
    }),
    restorePrevious:()=>execute(async()=>{
      const recovered=await loadRecovery(keyRef.current);if(!recovered)throw new Error('当前账套尚无还原前恢复点。导入备份时会自动保留一份。');
      validateState(recovered);const before=current(),now=new Date().toISOString();
      for(const a of recovered.attachments)if(await sha256(await getBlob(a.sha256))!==a.sha256)throw new Error(`恢复点附件校验失败：${a.name}`);
      await persist({...recovered,revision:before.revision+1,updatedAt:now,auditLog:[...recovered.auditLog,{id:crypto.randomUUID(),at:now,actor:'本机经营者',action:'restore_previous',entityId:recovered.id,detail:'已回到上次还原前账套；本次操作前的账套替换为新的恢复点。'}]},before.revision,true);
    }),
    uploadAttachment:file=>execute(async()=>{
      if(file.size>25*1024*1024)throw new Error('单个附件不能超过25 MB。');
      const bytes=new Uint8Array(await file.arrayBuffer()),hash=await sha256(bytes),before=current(),existing=before.attachments.find(a=>a.sha256===hash);
      // Re-uploading the original also repairs missing or damaged stored bytes.
      await putBlob(hash,bytes);
      if(existing)return existing;
      const attachment:Attachment={id:crypto.randomUUID(),name:file.name.replace(/[\\/]/g,'_'),size:file.size,mime:file.type||'application/octet-stream',sha256:hash,storageKey:hash,createdAt:new Date().toISOString()};
      await persist(applyAction(before,{type:'add_attachment',attachment}),before.revision);return attachment;
    }),
    openAttachment:async id=>{
      const a=current().attachments.find(x=>x.id===id);if(!a)throw new Error('没有找到该附件。');
      const bytes=await getBlob(a.sha256);if(await sha256(bytes)!==a.sha256)throw new Error('附件校验失败，请使用备份原件。');
      await downloadBytes(bytes,a.name,a.mime);
    },
    exportReport:(kind,period)=>execute(()=>exportFinancialReport(current(),kind,period)),
    exportFiling:id=>execute(async()=>{
      const s=current(),f=s.filings.find(x=>x.id===id);if(!f)throw new Error('申报底稿不存在。');
      if(f.sourceRevision!==s.financialRevision)throw new Error('账务数据已变化，请重新生成和复核申报底稿。');
      if(f.status!=='reviewed'&&f.status!=='exported')throw new Error('请先复核申报底稿。');
      await exportFilingBundle(s,f);
    }),
    exportData:(kind,period)=>execute(()=>exportRecords(current(),kind,period)),
    importTransactions:async file=>{
      if(updateBlocksLedgerWrites(updater.getSnapshot().status))throw new Error('正在创建更新前备份并准备安装，请等待完成后再导入流水。');
      if(cloudBlocksMutation())throw new Error('云端恢复正在预览或处理中，请完成或取消后再导入流水。');
      if(importSessionRef.current)throw new Error('已有流水文件正在解析或等待确认，请先完成或取消本次导入。');
      const session=captureWorkspace(keyRef.current,current());importSessionRef.current=session;setImporting(true);
      try{
        const parsed=await previewTransactionFile(file);
        assertWorkspaceUnchanged(session,keyRef.current,current());
        await new Promise<void>((resolve,reject)=>{importResolver.current={resolve,reject};setImportPreview(parsed);});
      }finally{
        if(importSessionRef.current===session){importSessionRef.current=null;setImporting(false);}
      }
    },
    loadDemo:()=>execute(async()=>{
      let demo=await loadState('demo');if(!demo){demo={...createDemoState(),revision:1};validateState(demo);await saveState('demo',demo,0);}
      demo=hydrate(demo);validateState(demo);keyRef.current='demo';publish(demo);
    }),
    resetDemo:()=>execute(async()=>{
      if(publicDemo)throw new Error('在线演示使用独立的虚构账套；请下载桌面版开始真实记账。');
      await load('main');
    }),
  };
  const confirmImport=async()=>{
    if(!importPreview||!importSessionRef.current)return;
    const session=importSessionRef.current;
    await execute(async()=>{
      const before=current();assertWorkspaceUnchanged(session,keyRef.current,before);
      await persist(applyAction(before,{type:'import_transactions',transactions:importPreview.rows}),before.revision);
    });
    setImportPreview(null);importResolver.current?.resolve();importResolver.current=null;
  };
  const cancelImport=()=>{setImportPreview(null);importResolver.current?.reject(new TransactionImportCancelled());importResolver.current=null;};
  const cloudBlockers = (ownOperation = false) => ({
    saving: ownOperation ? false : busyRef.current,
    importing: !!importSessionRef.current,
    updatePreparing: updateBlocksLedgerWrites(updater.getSnapshot().status),
    ...formCountsRef.current,
  });
  const setCloudStage = (stage: CloudRestoreStage | null) => {
    cloudStageRef.current = stage;
    setCloudRestoreUi(previous => ({ ...previous, stage }));
  };
  const requireCloudAccess = () => {
    const status = cloud.getSnapshot().status;
    if (!isDesktop() || publicDemo || keyRef.current !== 'main') throw new Error('云同步仅适用于桌面正式账套。');
    if (!status?.supported || !status.enabled) throw new Error('请先连接可用的云空间。');
    if (status.phase === 'locked') throw new Error('请先使用恢复密钥解锁云同步。');
    return status;
  };
  const freshCloudWorkspace = async (): Promise<CloudWorkspace> => {
    requireCloudAccess();
    if (loadErrorRef.current) {
      const revision = await recoveryRevision('main');
      setCloudRecoveryRevision(revision);
      return { key: 'main', id: null, name: '无法读取的正式账套', revision, readable: false };
    }
    const snapshot = current();
    let disk: PlatformState | null;
    try { disk = await loadState('main'); }
    catch (error) { loadErrorRef.current = true; setLoadError(cloudErrorText(error)); throw error; }
    if ((disk?.revision ?? 0) !== snapshot.revision || (disk && disk.id !== snapshot.id)) {
      if (disk) { const refreshed = hydrate(disk); validateState(refreshed); publish(refreshed); }
      throw new Error('另一窗口已更新本机账套，请复核最新版本后重新操作。');
    }
    validateState(snapshot);
    return { key: 'main', id: snapshot.id, name: snapshot.profile.name, revision: snapshot.revision, readable: true };
  };
  const resetCloudRestore = () => {
    if (cloudRestoreRef.current) discardCloudRestoreBytes(cloudRestoreRef.current);
    cloudRestoreRef.current = null; cloudCleanupTokenRef.current = null;
    cloudStageRef.current = null;
    setCloudRestoreUi(previous => ({ ...previous, stage: null, preview: null, error: null }));
  };
  const prepareCloudRestore = async (snapshot: CloudSnapshot): Promise<void> => {
    requireCloudAccess();
    if (cloudRestoreRef.current || cloudCleanupTokenRef.current || cloudStageRef.current) throw new Error('请先完成或取消当前云端恢复。');
    let prepared: CloudPreparedRestore | null = null;
    try {
      const initial: CloudWorkspace = { key: keyRef.current, id: loadErrorRef.current ? null : stateRef.current?.id ?? null,
        name: '', revision: stateRef.current?.revision ?? null, readable: !loadErrorRef.current };
      const blocked = cloudRestoreBlockedReason(initial, cloudBlockers());
      if (blocked) throw new Error(blocked);
      await runExclusive(async () => {
        const workspace = await freshCloudWorkspace();
        const reason = cloudRestoreBlockedReason(workspace, cloudBlockers(true));
        if (reason) throw new Error(reason);
        setCloudStage('preparing');
        setCloudRestoreUi(previous => ({ ...previous, preview: null, outcome: null, error: null }));
        prepared = await cloud.prepareRestore(snapshot.id, workspace.revision!);
        cloudCleanupTokenRef.current = prepared.token;
        const session = await validateCloudRestore(prepared, snapshot.id, workspace);
        cloudRestoreRef.current = session;
        const latest = await freshCloudWorkspace();
        const refreshed = await cloud.refresh();
        assertCloudRestoreBinding(session.preview, latest, cloudBlockers(true), refreshed.remoteSnapshotId);
        cloudCleanupTokenRef.current = null;
        setCloudStage('preview');
        setCloudRestoreUi(previous => ({ ...previous, preview: session.preview, error: null }));
      }, true);
    } catch (error) {
      const message = cloudErrorText(error);
      const activeSession = cloudRestoreRef.current as CloudRestoreSession | null;
      const token = activeSession?.preview.token ?? cloudCleanupTokenRef.current;
      if (activeSession) discardCloudRestoreBytes(activeSession);
      cloudRestoreRef.current = null;
      if (token) {
        try { await cloud.cancelRestore(token); cloudCleanupTokenRef.current = null; setCloudStage(null); }
        catch { cloudCleanupTokenRef.current = token; setCloudStage('cleanup'); }
      } else setCloudStage(null);
      setCloudRestoreUi(previous => ({ ...previous, preview: null, error: message }));
      throw new Error(message);
    } finally {
      // A second copy from IPC is not retained after the validated in-memory session.
      if (prepared) (prepared as CloudPreparedRestore).bytes = [];
    }
  };
  const finishCloudSession = async (session: CloudRestoreSession): Promise<void> => {
    const result = await applyCloudRestoreSession(session, {
      validateBeforeApply: async () => {
        const remote = await cloud.validateRestore(session.preview.token, session.preview.expectedRevision);
        const workspace = await freshCloudWorkspace();
        assertCloudRestoreBinding(session.preview, workspace, cloudBlockers(true), remote.remoteSnapshotId);
        if (cloudRestoreRef.current !== session || session.appliedRevision !== null) throw new Error('恢复预览已被替换，请重新核对。');
      },
      restore: (bytes, expectedRevision) => restoreWorkspaceBackup({ key: 'main', bytes, expectedRevision }),
      applied: next => {
        publish(next); loadErrorRef.current = false; setLoadError(''); setCloudRecoveryRevision(null);
        channelRef.current?.postMessage({ key: 'main', revision: next.revision });
        setCloudStage('confirming');
        setCloudRestoreUi(previous => ({ ...previous, outcome: { snapshotId: session.preview.snapshotId, appliedRevision: next.revision,
          cloudConfirmed: false, message: '本机账套和检查点已保存，正在确认后续云同步基线。' } }));
      },
      finish: (token, appliedRevision) => cloud.finishRestore(token, appliedRevision),
    });
    if (['conflict', 'error', 'restoring'].includes(result.phase)) throw new Error(result.message || '本机已经恢复，但云端确认尚未完成。');
    const appliedRevision = session.appliedRevision!;
    resetCloudRestore();
    const confirmed = cloudIsConfirmed(result) && result.syncedRevision === appliedRevision;
    setCloudRestoreUi(previous => ({ ...previous, outcome: { snapshotId: session.preview.snapshotId, appliedRevision,
      cloudConfirmed: confirmed, message: confirmed ? '本机恢复和当前版本的云端确认均已完成。' : result.phase === 'paused'
        ? '本机恢复已完成，云同步仍按原设置暂停；需要时再明确恢复同步。'
        : '本机恢复已完成，恢复版本已进入后续同步流程；请以云端确认版本为准。' } }));
  };
  const confirmCloudRestore = async (input: { token: string; confirmed: true }): Promise<void> => {
    const session = cloudRestoreRef.current;
    if (input.confirmed !== true || !session || session.preview.token !== input.token || session.appliedRevision !== null || cloudStageRef.current !== 'preview') throw new Error('恢复预览已经变化，请重新核对。');
    const blocked = cloudRestoreBlockedReason({ key: keyRef.current, id: session.preview.localBookId, revision: session.preview.expectedRevision, name: '', readable: !loadErrorRef.current }, cloudBlockers());
    if (blocked) throw new Error(blocked);
    try {
      await runExclusive(async () => {
        const workspace = await freshCloudWorkspace();
        const remote = await cloud.refresh();
        assertCloudRestoreBinding(session.preview, workspace, cloudBlockers(true), remote.remoteSnapshotId);
        if (cloudRestoreRef.current !== session || cloudStageRef.current !== 'preview') throw new Error('恢复预览已被替换。');
        setCloudStage('applying'); setCloudRestoreUi(previous => ({ ...previous, error: null }));
        await finishCloudSession(session);
      }, true);
    } catch (error) {
      const message = cloudErrorText(error);
      setCloudStage(session.appliedRevision === null ? 'preview' : 'applied');
      setCloudRestoreUi(previous => ({ ...previous, error: message, outcome: session.appliedRevision === null ? previous.outcome : {
        snapshotId: session.preview.snapshotId, appliedRevision: session.appliedRevision, cloudConfirmed: false,
        message: '本机恢复已完成并保留检查点；云端确认失败，自动上传保持暂停。重试只处理云端确认。',
      } }));
      throw new Error(message);
    }
  };
  const retryCloudRestoreConfirmation = async (): Promise<void> => {
    const session = cloudRestoreRef.current;
    if (!session || session.appliedRevision === null || cloudStageRef.current !== 'applied') throw new Error('没有等待确认的本机恢复。');
    const workspace = await freshCloudWorkspace();
    const blocked = cloudRestoreBlockedReason(workspace, cloudBlockers());
    if (blocked) throw new Error(blocked);
    if (workspace.revision !== session.appliedRevision) throw new Error('本机恢复后又有新的保存，请核对当前版本并选择“以本机版本继续同步”。');
    try {
      await runExclusive(async () => {
        const latest = await freshCloudWorkspace();
        const reason = cloudRestoreBlockedReason(latest, cloudBlockers(true));
        if (reason) throw new Error(reason);
        if (latest.revision !== session.appliedRevision) throw new Error('本机版本已变化，请重新核对同步方向。');
        setCloudStage('confirming'); setCloudRestoreUi(previous => ({ ...previous, error: null }));
        await finishCloudSession(session);
      }, true);
    } catch (error) {
      setCloudStage('applied'); setCloudRestoreUi(previous => ({ ...previous, error: cloudErrorText(error) }));
      throw error;
    }
  };
  const cancelCloudRestore = async (): Promise<void> => {
    if (['preparing', 'applying', 'confirming', 'cancelling'].includes(cloudStageRef.current ?? '')) throw new Error('恢复步骤正在处理，请等待当前步骤结束。');
    const session = cloudRestoreRef.current;
    const token = session?.preview.token ?? cloudCleanupTokenRef.current;
    if (!token) { resetCloudRestore(); return; }
    const applied = session?.appliedRevision ?? null;
    if (session && applied === null) { discardCloudRestoreBytes(session); cloudRestoreRef.current = null; cloudCleanupTokenRef.current = token; }
    setCloudStage('cancelling');
    try {
      await cloud.cancelRestore(token);
      resetCloudRestore();
      if (applied !== null && session) setCloudRestoreUi(previous => ({ ...previous, outcome: {
        snapshotId: session.preview.snapshotId, appliedRevision: applied, cloudConfirmed: false,
        message: '本机恢复已保留，云同步保持暂停。核对当前内容后，可明确选择本机继续或重新读取云端历史。',
      } }));
    } catch (error) {
      setCloudStage(applied === null ? 'cleanup' : 'applied');
      setCloudRestoreUi(previous => ({ ...previous, preview: applied === null ? null : previous.preview, error: cloudErrorText(error) }));
      throw error;
    }
  };
  const keepCloudLocal = async (input: CloudKeepLocalInput): Promise<void> => {
    requireCloudAccess();
    const before = await freshCloudWorkspace();
    assertCloudKeepLocal(input, before, cloudBlockers(), cloud.getSnapshot().status?.remoteSnapshotId);
    await runExclusive(async () => {
      const latest = await freshCloudWorkspace();
      assertCloudKeepLocal(input, latest, cloudBlockers(true), cloud.getSnapshot().status?.remoteSnapshotId);
      const result = await cloud.keepLocal(input);
      if (['conflict', 'error', 'restoring', 'locked'].includes(result.phase)) throw new Error(result.message || '云端尚未接受同步方向，请重新核对。');
      resetCloudRestore();
      setCloudRestoreUi(previous => ({ ...previous, outcome: null }));
    }, true);
  };
  const closeCloud = async (): Promise<void> => {
    if (['preparing', 'applying', 'confirming', 'cancelling'].includes(cloudStageRef.current ?? '')) throw new Error('请等待当前恢复步骤完成。');
    if ((cloudRestoreRef.current && cloudRestoreRef.current.appliedRevision === null) || cloudCleanupTokenRef.current) await cancelCloudRestore();
    setCloudOpen(false);
  };

  const installUpdate = async (input: UpdateInstallRequest): Promise<void> => {
    const assertReady = () => {
      assertUpdateInstallRequest(input, { key: keyRef.current, revision: current().revision }, { saving: busyRef.current || cloudBlocksMutation(), importing: !!importSessionRef.current, ...formCountsRef.current });
    };
    assertReady();
    // Reuse the ledger mutation gate for the final consistency check, never for downloads.
    await execute(async () => {
      assertUpdateInstallRequest(input, { key: keyRef.current, revision: current().revision }, { saving: cloudBlocksMutation(), importing: !!importSessionRef.current, ...formCountsRef.current });
      await updater.install(input);
    });
  };
  const workspaceCloud: WorkspaceCloud = {
    controller: cloud, view: cloudView,
    workspace: { key: keyRef.current, id: loadError ? null : state?.id ?? null,
      name: loadError ? '无法读取的正式账套' : state?.profile.name ?? '',
      revision: loadError ? cloudRecoveryRevision ?? cloudView.status?.localRevision ?? null : state?.revision ?? null,
      readable: !!state && !loadError },
    currentSummary: state && !loadError ? cloudBookSummary(state) : null,
    blockers: { saving: busy, importing, updatePreparing: preparingUpdate, ...formCounts },
    open: () => setCloudOpen(true), close: closeCloud,
    restore: cloudRestoreUi, prepareRestore: prepareCloudRestore, confirmRestore: confirmCloudRestore,
    cancelRestore: cancelCloudRestore, retryRestoreConfirmation: retryCloudRestoreConfirmation, keepLocal: keepCloudLocal,
  };
  const cloudDrawer = cloudOpen ? <div className="workspace-root" style={{display:'contents'}}><CloudSyncDrawer cloud={workspaceCloud}/></div> : null;
  const cloudExitDrawer = cloudView.closeRequested ? <div className="workspace-root" style={{display:'contents'}}><CloudExitDrawer cloud={workspaceCloud}/></div> : null;
  if(loadError)return <FormActivityContext.Provider value={reportFormActivity}><EditingLockContext.Provider value={preparingUpdate || preparingCloud}><RecoveryScreen error={loadError} demo={keyRef.current==='demo'} busy={busy || preparingUpdate || preparingCloud} onCloud={isDesktop()&&!publicDemo&&keyRef.current==='main'?()=>setCloudOpen(true):undefined} onRetry={()=>runExclusive(()=>load(keyRef.current))} onRestore={(file,password)=>runExclusive(async()=>{
    const next=await restoreWorkspaceBackup({key:keyRef.current,bytes:new Uint8Array(await file.arrayBuffer()),password});
    publish(next);loadErrorRef.current=false;setLoadError('');
    if(importResolver.current)cancelImport();
    channelRef.current?.postMessage({key:keyRef.current,revision:next.revision});
  })}/>{cloudDrawer}{cloudExitDrawer}</EditingLockContext.Provider></FormActivityContext.Provider>;
  if(!state)return <><div className="platform-start"><div><span className="platform-spinner"/><h1>正在打开你的账套</h1><p>读取本机资料与账务记录…</p></div></div>{cloudExitDrawer}</>;
  const updates: WorkspaceUpdates = {
    controller: updater, view: updateView,
    workspace: { key: keyRef.current, id: state.id, name: state.profile.name, revision: state.revision },
    blockers: { saving: busy || preparingUpdate || preparingCloud, importing, ...formCounts },
    open: () => setUpdateOpen(true), install: installUpdate,
  };
  return <FormActivityContext.Provider value={reportFormActivity}><EditingLockContext.Provider value={preparingUpdate || preparingCloud}><Workspace state={state} busy={busy || preparingUpdate || preparingCloud} onAction={dispatch} services={services} publicDemo={publicDemo} updates={updates} cloud={workspaceCloud} storageLabel={publicDemo ? '虚构演示 · 浏览器本地保存' : storageLabel()}/>{importPreview&&<ImportPreviewDialog preview={importPreview} busy={busy || preparingUpdate || preparingCloud} onConfirm={confirmImport} onCancel={cancelImport}/>} {updateOpen&&<div className="workspace-root" style={{display:'contents'}}><UpdatesDrawer updates={updates} onClose={()=>setUpdateOpen(false)}/></div>}{cloudDrawer}{cloudExitDrawer}</EditingLockContext.Provider></FormActivityContext.Provider>;
}
