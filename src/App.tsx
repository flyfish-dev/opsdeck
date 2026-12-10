import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Workspace } from './workspace/Workspace';
import { RecoveryScreen } from './workspace/Recovery';
import type { WorkspaceServices } from './workspace/types';
import { assertEditUnchanged, type EditSnapshot } from './workspace/edit-snapshot';
import { applyAction, createDemoState, createEmptyState, defaultProfile, validateState } from './core';
import type { Attachment, PlatformAction, PlatformState } from './core/types';
import { assertWorkspaceUnchanged, captureWorkspace, getBlob, loadState, loadRecovery, putBlob, readLegacy, requestDurableStorage, saveState, storageLabel, type WorkspaceKey, type WorkspaceSnapshot } from './platform/storage';
import { migrateLegacy } from './platform/migration';
import { encodeBackup, fromBase64, sha256, toBase64 } from './platform/backup';
import { restoreWorkspaceBackup } from './platform/recovery';
import { downloadBytes, exportFilingBundle, exportFinancialReport, exportRecords } from './platform/exports';
import { previewTransactionFile, type ImportPreview } from './platform/imports';
import { ImportPreviewDialog } from './platform/ImportPreview';
import './platform/platform.css';
import { canonicalEvidenceJson, createTaxGatewayClient, getTaxJob } from './tax/client';
import type { TaxEvidenceFile } from './tax/types';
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
  const importResolver = useRef<{ resolve:()=>void; reject:(reason:Error)=>void } | null>(null);
  const importSessionRef = useRef<WorkspaceSnapshot | null>(null);
  const stateRef = useRef<PlatformState | null>(null);
  const keyRef = useRef<WorkspaceKey>('main');
  const busyRef = useRef(false);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const loadsRef = useRef(new Map<WorkspaceKey, Promise<PlatformState>>());
  const publish = useCallback((next:PlatformState) => { stateRef.current=next; setState(next); },[]);
  const runExclusive = useCallback(async <T,>(operation:()=>Promise<T>):Promise<T> => {
    if(busyRef.current)throw new Error('正在保存上一项操作，请稍候。');
    busyRef.current=true;setBusy(true);
    try{
      return await (typeof navigator!=='undefined'&&navigator.locks?navigator.locks.request('opsdeck-ledger-mutation',operation):operation());
    }finally{busyRef.current=false;setBusy(false);}
  },[]);
  const execute = useCallback(async <T,>(operation:()=>Promise<T>):Promise<T> => runExclusive(async()=>{
    const snapshot=stateRef.current;
    if(snapshot){const disk=await loadState(keyRef.current);if(disk&&disk.revision!==snapshot.revision){const refreshed=hydrate(disk);validateState(refreshed);publish(refreshed);throw new Error('另一窗口已更新账套，当前数据已刷新，请复核后重试。');}}
    return operation();
  }),[publish,runExclusive]);
  const current = () => {if(!stateRef.current)throw new Error('账套尚未加载完成。');return stateRef.current;};
  const persist = useCallback(async(next:PlatformState, previous:number, recovery=false)=>{
    validateState(next);await saveState(keyRef.current,next,previous,recovery);publish(next);
    channelRef.current?.postMessage({key:keyRef.current,revision:next.revision});
  },[publish]);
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
        if(!data)data=createEmptyState();data=hydrate(data);validateState(data);return data;
      })();
      loadsRef.current.set(key,pending);
    }
    try{const data=await pending;keyRef.current=key;publish(data);setLoadError('');}
    finally{if(loadsRef.current.get(key)===pending)loadsRef.current.delete(key);}
  },[publish]);
  useEffect(()=>{
    let live=true;
    load('main').catch(error=>{if(live)setLoadError(error instanceof Error?error.message:String(error));});
    requestDurableStorage().catch(()=>undefined);
    if('BroadcastChannel' in window){
      const channel=new BroadcastChannel('indiebiz-revisions-v9');channelRef.current=channel;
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
    taxGateway,
    syncTaxJobToBook:id=>execute(async()=>{
      const before=current(),job=await getTaxJob(id);
      if(before.demo||job.environment!=='production'||job.sourceBookId!==before.id||job.taxpayerId!==before.profile.creditCode.toUpperCase())throw new Error('只有当前真实账套对应的生产申报回执可以同步。');
      const cancelled=job.feedback?.outcome==='cancelled';
      if(!(cancelled?['cancelled','archived']:['succeeded','payment_due','paid','archived']).includes(job.status)||!job.externalReference)throw new Error('尚未取得有效官方结果和真实外部编号，不能登记到账本。');
      if(!cancelled&&job.payment.status==='paid'&&job.payment.paidMinor!==job.expectedTaxMinor)throw new Error('实际缴款与原申报本金不同，请核实补缴、滞纳金和罚款，拆分税款本金后再登记，不能全部作为预缴抵扣。');
      let next=before;const receipts:string[]=[],payments:string[]=[],cancellations:string[]=[];
      for(const receipt of job.receipts){
        if(!['declaration','payment','cancellation'].includes(receipt.kind))continue;
        const bytes=new TextEncoder().encode(canonicalEvidenceJson(receipt.data)),hash=await sha256(bytes);
        if(hash!==receipt.sha256)throw new Error('网关回执完整性校验失败，未同步任何账务记录。');
        if(bytes.length>25*1024*1024)throw new Error('回执超过单文件限制，请拆分保存官方原件。');
        const ids=receipt.kind==='declaration'?receipts:receipt.kind==='payment'?payments:cancellations;
        const original=receipt.data.evidence as TaxEvidenceFile|undefined;
        if(receipt.source==='official_manual'&&original){const saved=await appendTaxAttachment(next,fromBase64(original.base64),original.name,original.mime,original.sha256);next=saved.document;ids.push(saved.id);}
        const saved=await appendTaxAttachment(next,bytes,`OpsDeck-${job.taxKind}-${job.period}-${receipt.kind}-${hash.slice(0,8)}.json`,'application/json',receipt.sha256);next=saved.document;ids.push(saved.id);
      }
      if(cancelled){
        const existing=before.apiTaxRecords?.find(record=>record.jobId===job.id);
        if(job.payment.status==='paid'&&existing?.paymentStatus!=='paid'){
          // A taxpayer may obtain cancellation before syncing the earlier paid
          // return. Preserve that proven original payment before marking it void.
          const originalDeclaration=job.receipts.filter(receipt=>receipt.kind==='declaration').at(-1);
          if(!originalDeclaration?.reference||job.payment.paidMinor!==job.expectedTaxMinor)throw new Error('原申报及实缴本金尚未核实，不能由作废凭证补造原付款事实。请先核对原申报和缴款原件。');
          next=applyAction(next,{type:'record_api_tax_result',record:{jobId:job.id,environment:'production',taxpayerId:job.taxpayerId,taxKind:job.taxKind,period:job.period,
            sourceBookId:job.sourceBookId,sourceFilingId:job.sourceFilingId,sourceFinancialRevision:job.financialRevision,status:'paid',paymentStatus:'paid',
            resultSource:originalDeclaration.source,externalReference:originalDeclaration.reference,paidMinor:job.payment.paidMinor,paymentReference:job.payment.reference,
            receiptAttachmentIds:[...new Set(receipts)],paymentAttachmentIds:[...new Set(payments)]}});
        }
        next=applyAction(next,{type:'record_api_tax_cancellation',jobId:job.id,reference:job.externalReference,attachmentIds:[...new Set(cancellations)],reason:job.feedback?.message||'已根据真实官方作废凭证核验。'});
        await persist({...next,revision:before.revision+1},before.revision);return;
      }
      next=applyAction(next,{type:'record_api_tax_result',record:{jobId:job.id,environment:'production',taxpayerId:job.taxpayerId,taxKind:job.taxKind,period:job.period,
        sourceBookId:job.sourceBookId,sourceFilingId:job.sourceFilingId,sourceFinancialRevision:job.financialRevision,status:job.status as 'succeeded'|'payment_due'|'paid'|'archived',
        paymentStatus:job.payment.status,resultSource:job.feedback?.source??'provider',externalReference:job.externalReference,paidMinor:job.payment.paidMinor,paymentReference:job.payment.reference,
        receiptAttachmentIds:[...new Set(receipts)],paymentAttachmentIds:[...new Set(payments)]}});
      await persist({...next,revision:before.revision+1},before.revision);
    }),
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
      if(importSessionRef.current)throw new Error('已有流水文件正在解析或等待确认，请先完成或取消本次导入。');
      const session=captureWorkspace(keyRef.current,current());importSessionRef.current=session;
      try{
        const parsed=await previewTransactionFile(file);
        assertWorkspaceUnchanged(session,keyRef.current,current());
        await new Promise<void>((resolve,reject)=>{importResolver.current={resolve,reject};setImportPreview(parsed);});
      }finally{
        if(importSessionRef.current===session)importSessionRef.current=null;
      }
    },
    loadDemo:()=>execute(async()=>{
      let demo=await loadState('demo');if(!demo){demo={...createDemoState(),revision:1};validateState(demo);await saveState('demo',demo,0);}
      demo=hydrate(demo);validateState(demo);keyRef.current='demo';publish(demo);
    }),
    resetDemo:()=>execute(()=>load('main')),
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
  const cancelImport=()=>{setImportPreview(null);importResolver.current?.reject(new Error('已取消导入，账套未改变。'));importResolver.current=null;};
  if(loadError)return <RecoveryScreen error={loadError} demo={keyRef.current==='demo'} busy={busy} onRetry={()=>runExclusive(()=>load(keyRef.current))} onRestore={(file,password)=>runExclusive(async()=>{
    const next=await restoreWorkspaceBackup({key:keyRef.current,bytes:new Uint8Array(await file.arrayBuffer()),password});
    publish(next);setLoadError('');
    if(importResolver.current)cancelImport();
    channelRef.current?.postMessage({key:keyRef.current,revision:next.revision});
  })}/>;
  if(!state)return <div className="platform-start"><div><span className="platform-spinner"/><h1>正在打开你的账套</h1><p>读取本机资料与账务记录…</p></div></div>;
  return <><Workspace state={state} busy={busy} onAction={dispatch} services={services} storageLabel={storageLabel()}/>{importPreview&&<ImportPreviewDialog preview={importPreview} busy={busy} onConfirm={confirmImport} onCancel={cancelImport}/>}</>;
}
