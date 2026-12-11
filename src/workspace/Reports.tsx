import { useMemo, useState } from 'react';
import { Download, Printer, FileChartColumn, ExternalLink } from 'lucide-react';
import { AnnualReportFlow } from './AnnualReportFlow';
import { deriveReport } from '../core';
import { profitReportRows } from '../platform/report-presentation';
import type { PageProps } from './types';
import { SectionHead, Stat, Notice, money, Select, DetailList, dateToday } from './ui';
export function Reports(props:PageProps){
 const {state,services,period,setPeriod,notify}=props;
 const [tab,setTab]=useState('profit'),[year,setYear]=useState(dateToday().slice(0,4));
 const effectivePeriod=tab==='annual'?year:period;
 const report=useMemo(()=>deriveReport(state,effectivePeriod),[state,effectivePeriod]);
 const financialRows:{label:string;value:number;total?:boolean}[]=tab==='balance'?[
 {label:'资产',value:report.assetsMinor,total:true},{label:'　银行存款',value:report.cashBalanceMinor},{label:'　应收账款',value:report.receivableMinor},{label:'　其他资产',value:report.assetsMinor-report.cashBalanceMinor-report.receivableMinor},{label:'负债',value:report.liabilitiesMinor,total:true},{label:'　应付账款',value:report.payableMinor},{label:'　其他负债',value:report.liabilitiesMinor-report.payableMinor},{label:'所有者权益（含本期未分配利润）',value:report.equityMinor,total:true},{label:'负债及所有者权益合计',value:report.liabilitiesMinor+report.equityMinor,total:true},{label:'资产负债校验差额',value:report.balanceDifferenceMinor,total:true}
 ]:tab==='cash'?[
 ...(['operating','investing','financing','unclassified'] as const).flatMap(key=>[{label:{operating:'经营活动',investing:'投资活动',financing:'筹资活动',unclassified:'待分类现金活动'}[key],value:report.cashFlows[key].netMinor,total:true},{label:'　现金流入',value:report.cashFlows[key].inMinor},{label:'　现金流出',value:report.cashFlows[key].outMinor}]),{label:'本期现金净流量',value:report.cashInMinor-report.cashOutMinor,total:true},{label:'期末银行账面余额',value:report.cashBalanceMinor,total:true}
 ]:profitReportRows(state,report);
 const title=tab==='balance'?'资产负债表':tab==='cash'?'现金收支表':tab==='annual'?'年度经营数据底稿':'利润表';
 return <><SectionHead title="财务报表" subtitle="从已过账凭证实时生成，可追溯到科目和原始资料。">{tab==='annual'?<Select aria-label="年报年度" value={year} onChange={e=>setYear(e.target.value)}>{Array.from({length:4},(_,i)=>String(Number(dateToday().slice(0,4))-3+i)).map(y=><option key={y} value={y}>{y} 年度</option>)}</Select>:<input type="month" aria-label="报表月份" value={period} onChange={e=>setPeriod(e.target.value)} style={{width:145}}/>}<button className="ws-button" onClick={()=>window.print()}><Printer size={14}/>打印 / PDF</button><button className="ws-button primary" onClick={()=>services.exportReport(tab,effectivePeriod).catch(e=>notify(String(e),true))}><Download size={14}/>导出报表</button></SectionHead>
 <div className="ws-stat-grid"><Stat label={tab==='annual'?'年度收入合计':'本期收入合计'} value={money(report.revenueMinor)} detail={`含营业外收入 · ${report.postedCount} 张已过账凭证`} accent/><Stat label="本期成本费用" value={money(report.expenseMinor)} detail="已过账费用净额 · 不含结转"/><Stat label={tab==='annual'?'年度利润':'本期利润'} value={money(report.profitMinor)} detail="收入合计 − 成本费用"/><Stat label="资产负债差额" value={money(report.balanceDifferenceMinor)} detail={report.balanceDifferenceMinor===0?'资产 = 负债 + 所有者权益':'存在不平衡，需要核查账簿'}/></div>
 <div className="ws-tabs"><button className={tab==='profit'?'active':''} onClick={()=>setTab('profit')}>利润表</button><button className={tab==='balance'?'active':''} onClick={()=>setTab('balance')}>资产负债表</button><button className={tab==='cash'?'active':''} onClick={()=>setTab('cash')}>现金收支</button><button className={tab==='annual'?'active':''} onClick={()=>setTab('annual')}>工商年报</button></div>
 {report.warnings.length>0&&<Notice tone="warning">{report.warnings.map(w=>w.detail||w.title).join('；')}</Notice>}
 {(tab==='profit'||tab==='annual')&&<Notice>收入合计包含营业收入与营业外收入，本期利润为收入合计减成本费用。损益金额不含结转凭证及其冲回。</Notice>}
 {tab==='cash'&&<Notice>现金流按已过账凭证的资金科目与业务类型分为经营、投资和筹资活动。无法自动分类的手工凭证单独列示，需结合原始资料核对。</Notice>}
 {tab==='annual'&&<AnnualReportFlow {...props} year={year}/>}
 <section className="ws-table-panel"><header className="ws-panel-head"><div><h2>{title}</h2><p>{state.profile.name||'未设置主体名称'} · {effectivePeriod} · 单位：人民币元</p></div><span className="ws-count">仅含已过账数据</span></header><div className="ws-table-scroll"><table className="ws-report-table"><thead><tr><th style={{width:'65%'}}>项目</th><th className="numeric">{tab==='balance'?'期末余额':'本期金额'}</th></tr></thead><tbody>{financialRows.map((r,i)=><tr key={`${r.label}-${i}`} className={r.total?'total':''}><td>{r.label}</td><td className="numeric">{money(r.value)}</td></tr>)}</tbody></table></div><div style={{padding:'14px 20px',fontSize:11,color:'#91a097',borderTop:'1px solid var(--ws-line)'}}>生成日期 {dateToday()} · 凭证 {report.postedCount} 张 · 账套数据版本 {state.financialRevision}</div></section>
 <div className="ws-grid-equal"><section className="ws-panel"><header className="ws-panel-head"><h2>应收与应付</h2></header><div className="ws-panel-body"><div className="ws-inline-line"><span>应收账款余额</span><strong>{money(report.receivableMinor)}</strong></div><div className="ws-inline-line"><span>应付账款余额</span><strong>{money(report.payableMinor)}</strong></div><p style={{fontSize:11,marginTop:10}}>以凭证中的往来科目余额为准，关联合同金额不直接作为应收账款入账。</p></div></section><section className="ws-panel"><header className="ws-panel-head"><h2>报表核对</h2></header><div className="ws-panel-body"><div className="ws-inline-line"><span>本期借贷发生额差额</span><strong className={report.trialBalance.reduce((n,l)=>n+l.debitMinor-l.creditMinor,0)===0?'positive':'negative'}>{money(report.trialBalance.reduce((n,l)=>n+l.debitMinor-l.creditMinor,0))}</strong></div><div className="ws-inline-line"><span>资产负债校验</span><strong className={report.balanceDifferenceMinor===0?'positive':'negative'}>{report.balanceDifferenceMinor===0?'平衡':'存在差额'}</strong></div><p style={{fontSize:11,marginTop:10}}>可在“凭证与账簿”查看科目余额和明细账，逐笔追溯报表金额。</p></div></section></div>
 <div className="ws-print-only">{title} · 数据截止 {report.endDate} · 操作人：本机用户<br/>依据：当前账套已过账凭证。此报表不表示已向税务机关或登记机关提交。</div>
 </>;
}
