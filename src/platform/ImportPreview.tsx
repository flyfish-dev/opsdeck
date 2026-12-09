import { useEffect, useRef, useState } from 'react';
import type { ImportPreview } from './imports';
const labels:Record<string,string>={business_income:'营业收入',business_expense:'经营支出',customer_advance:'客户预付款',owner_contribution:'经营者投入',owner_draw:'业主提款',loan_received:'借入款项',loan_repaid:'归还借款',tax_payment:'缴纳税款',customer_refund:'客户退款',supplier_refund:'供应商退款'};
export function ImportPreviewDialog({preview,busy,onConfirm,onCancel}:{preview:ImportPreview;busy:boolean;onConfirm:()=>Promise<void>;onCancel:()=>void}){
  const [error,setError]=useState('');const button=useRef<HTMLButtonElement>(null);const modal=useRef<HTMLDivElement>(null);
  useEffect(()=>{button.current?.focus();const handle=(e:KeyboardEvent)=>{
    if(e.key==='Escape'&&!busy)onCancel();
    if(e.key==='Tab'){
      const nodes=modal.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),[tabindex="0"]');
      if(!nodes?.length)return;const first=nodes[0],last=nodes[nodes.length-1];
      if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
    }
  };window.addEventListener('keydown',handle);return()=>window.removeEventListener('keydown',handle);},[busy,onCancel]);
  return <div className="platform-overlay"><div ref={modal} role="dialog" aria-modal="true" aria-labelledby="import-title" className="platform-import"><header><div><h2 id="import-title">确认导入流水</h2><p>{preview.fileName} · 共 {preview.rows.length} 笔，全部校验通过后一次保存</p></div><button aria-label="关闭导入" disabled={busy} onClick={onCancel}>×</button></header><div className="platform-import-body">{preview.warnings.map(w=><p className="platform-note" key={w}>{w}</p>)}<p className="platform-note">导入后仍需逐笔核对业务类型与银行流水，核对完成才可结账。正数入账可能是借款或业主投入，请先检查。</p><table><thead><tr><th>日期</th><th>业务类型</th><th>交易对象</th><th>摘要</th><th>金额</th></tr></thead><tbody>{preview.rows.slice(0,100).map((r,i)=><tr key={i}><td>{r.date}</td><td>{labels[r.kind]??r.kind}</td><td>{r.counterparty}</td><td>{r.description}</td><td className="platform-number">{(r.amountMinor/100).toFixed(2)}</td></tr>)}</tbody></table>{preview.rows.length>100&&<p>预览前100行，确认时导入全部{preview.rows.length}行。</p>}{error&&<p role="alert" className="platform-error">{error}</p>}</div><footer><button ref={button} disabled={busy} onClick={onCancel}>取消</button><button className="primary" disabled={busy} onClick={()=>{setError('');onConfirm().catch(e=>setError(e instanceof Error?e.message:String(e)));}}>{busy?'正在保存…':`确认导入 ${preview.rows.length} 笔`}</button></footer></div></div>;
}
