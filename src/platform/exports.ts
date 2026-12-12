import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import type { PlatformState, Filing } from '../core/types';
import { deriveReport } from '../core/reports';
import { settlementReversalHistoryChecks } from '../core/accounting-links';
import { requireValue } from '../core/money';
import { isDesktop } from './storage';
import { profitReportRows } from './report-presentation';

export async function downloadBytes(bytes: Uint8Array, filename: string, mime='application/octet-stream'): Promise<void> {
  if (isDesktop()) {
    const path = await save({ defaultPath: filename });
    if (!path) throw new Error('已取消保存，文件未导出。');
    await invoke('platform_write_export', { path, bytes: Array.from(bytes) });
    return;
  }
  const blob=new Blob([bytes],{type:mime});
  const url=URL.createObjectURL(blob);const anchor=document.createElement('a');
  anchor.href=url;anchor.download=filename;document.body.append(anchor);anchor.click();anchor.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30_000);
}
export const downloadText=(text:string, filename:string, mime='text/plain;charset=utf-8')=>downloadBytes(new TextEncoder().encode(text),filename,mime);
/** Spreadsheet formula injection guard applies to every user-entered cell. */
export function csvCell(value: unknown): string {
  let str=String(value??'');
  if(/^[\s\u0000-\u001f]*[=+\-@]/.test(str))str="'"+str;
  return '"'+str.replace(/"/g,'""')+'"';
}
export const csv=(rows:unknown[][])=>'\uFEFF'+rows.map(row=>row.map(csvCell).join(',')).join('\r\n');
const yuan=(value:number)=>(value/100).toFixed(2);
export function financialReportCsv(state:PlatformState,kind:string,period:string):string {
  const r=deriveReport(state,period);
  const rows:unknown[][]=[['个体管家 · 财务报表'],['主体',state.profile.name||'未填写'],['期间',period],['币种','CNY'],['生成时间',new Date().toISOString()],['账套版本',state.revision],['口径','仅已过账凭证；金额单位为元']];
  if(kind==='ledger'||kind==='明细账') {
    rows.push([],['日期','凭证号','摘要','科目代码','科目名称','借方发生额','贷方发生额','余额（借方为正）']);
    r.ledger.forEach(l=>rows.push([l.date,l.voucherNo,l.summary,l.accountCode,l.accountName,yuan(l.debitMinor),yuan(l.creditMinor),yuan(l.balanceMinor)]));
  } else if(kind==='trial'||kind==='trialBalance'||kind==='科目余额表') {
    rows.push([],['科目代码','科目名称','期初借方','期初贷方','本期借方','本期贷方','期末借方','期末贷方']);
    r.trialBalance.forEach(l=>rows.push([l.code,l.name,yuan(l.openingDebitMinor),yuan(l.openingCreditMinor),yuan(l.debitMinor),yuan(l.creditMinor),yuan(l.closingDebitMinor),yuan(l.closingCreditMinor)]));
  } else if(kind==='balance'||kind==='balanceSheet') {
    rows.push([],['资产合计',yuan(r.assetsMinor)],['负债合计',yuan(r.liabilitiesMinor)],['所有者权益',yuan(r.equityMinor)],['资产-负债-权益',yuan(r.balanceDifferenceMinor)],[],['项目','借方余额','贷方余额']);
    r.trialBalance.filter(l=>['asset','liability','equity'].includes(l.category)).forEach(l=>rows.push([l.name,yuan(l.closingDebitMinor),yuan(l.closingCreditMinor)]));
  } else if(kind==='cash'||kind==='cashflow'||kind==='cashFlow') {
    rows.push([],['现金流入',yuan(r.cashInMinor)],['现金流出',yuan(r.cashOutMinor)],['现金净增加',yuan(r.cashInMinor-r.cashOutMinor)],['期末现金余额',yuan(r.cashBalanceMinor)]);
    rows.push([],['现金流量类别','流入','流出','净额']);
    for(const [key,name] of [['operating','经营活动'],['investing','投资活动'],['financing','筹资活动'],['unclassified','待分类']] as const){const flow=r.cashFlows[key];rows.push([name,yuan(flow.inMinor),yuan(flow.outMinor),yuan(flow.netMinor)]);}
  } else {
    rows.push([],['项目','本期金额（元）'],...profitReportRows(state,r).map(line=>[line.label,yuan(line.value)]));
    rows.push([],['收入口径','收入合计包含营业收入和营业外收入；损益明细不含结转及其冲回。']);
  }
  if(kind==='annual')rows.push([],['年度经营资料（工商年报及汇算核对用）'],['统一社会信用代码',state.profile.creditCode],['经营者',state.profile.operatorName],['联系电话',state.profile.phone],['经营地址',state.profile.address],['资产合计',yuan(r.assetsMinor)],['负债合计',yuan(r.liabilitiesMinor)],['所有者权益',yuan(r.equityMinor)],['说明','本文件为账簿汇总，不是官方申报回执。工商年报和经营所得汇算分别办理。']);
  if(r.warnings.length)rows.push([],['待核对事项'],...r.warnings.map(w=>[w.title,w.detail]));
  return csv(rows);
}
export async function exportFinancialReport(state:PlatformState,kind:string,period:string):Promise<void> {
  await downloadText(financialReportCsv(state,kind,period),`个体管家-${kind}-${period}.csv`,'text/csv;charset=utf-8');
}
export async function exportRecords(state:PlatformState,kind:'contracts'|'invoices'|'transactions'|'vouchers',period?:string):Promise<void> {
  let rows:unknown[][];
  if(kind==='contracts')rows=[['合同编号','项目','客户','合同金额','状态','签订日期','回款日期'],...state.contracts.map(c=>[c.number,c.title,c.customer,yuan(c.amountMinor),c.status,c.signedDate,c.dueDate])];
  else if(kind==='invoices')rows=[['发票号码','日期','方向','种类','交易对象','不含税金额','税额','价税合计','状态','查验状态','合同ID','原蓝票ID','本地删除时间','本地删除原因'],...state.invoices.filter(i=>!period||i.date.startsWith(period)).map(i=>[i.number,i.date,i.direction,i.kind,i.counterparty,yuan(i.redOf?-i.netMinor:i.netMinor),yuan(i.redOf?-i.taxMinor:i.taxMinor),yuan(i.redOf?-i.grossMinor:i.grossMinor),i.deletedAt?'本地已删除（回收站）':i.status,i.verification,i.contractId,i.redOf,i.deletedAt??'',i.deletionReason??''])];
  else if(kind==='transactions')rows=[['日期','业务类型','金额','交易对象','摘要','流水号'],...state.transactions.filter(t=>!period||t.date.startsWith(period)).map(t=>[t.date,t.kind,yuan(t.amountMinor),t.counterparty,t.description,t.bankReference])];
  else rows=[['凭证编号','日期','摘要','状态','科目','借方','贷方','原始单据'],...state.vouchers.filter(v=>!period||v.date.startsWith(period)).flatMap(v=>v.lines.map(l=>[v.number,v.date,v.summary,v.status,l.accountCode,yuan(l.debitMinor),yuan(l.creditMinor),v.sourceId]))];
  await downloadText(csv(rows),`个体管家-${kind}-${period||'全部'}.csv`,'text/csv;charset=utf-8');
}
export async function exportFilingBundle(state:PlatformState,filing:Filing):Promise<void> {
  const history=settlementReversalHistoryChecks(state,`${filing.period.slice(0,4)}-01-01`,filing.calculation.endDate)[0];
  requireValue(!history,'LEGACY_SETTLEMENT_REVERSAL_CHAIN',history?.detail??'历史关联更正冲销链需要人工核对。');
  const bundle={schema:'indiebiz.tax-package.v9',notice:'本文件是申报底稿和核对资料，不是税局申报成功回执。请在官方系统核对提交，并归档实际回执。',generatedAt:new Date().toISOString(),workspaceRevision:state.revision,profile:state.profile,filing,sourceInvoices:state.invoices.filter(i=>i.date>=filing.calculation.startDate&&i.date<=filing.calculation.endDate),sourceVouchers:state.vouchers.filter(v=>v.status==='posted'&&v.date>=`${filing.period.slice(0,4)}-01-01`&&v.date<=filing.calculation.endDate)};
  await downloadText(JSON.stringify(bundle,null,2),`申报底稿-${filing.period}-${filing.id.slice(0,8)}.json`,'application/json');
}
