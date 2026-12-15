import type {PlatformState, FinancialReport, TrialBalanceLine, CheckItem, DashboardData, Contract} from './types';
import {ACCOUNTS,transactionDirection} from './policy';
import {periodRange, inPeriod} from './money';
import {invoiceIdentityKey,matchingUnlinkedInvoices,settlementReversalHistoryChecks} from './accounting-links';
import {activeBankPaymentEvidence,transactionBooksEvidence} from './tax-payment-links';
export function isClosing(state: PlatformState, voucher: PlatformState['vouchers'][number]):boolean {
 return voucher.sourceType==='closing'||(voucher.sourceType==='reversal'&&state.vouchers.find(x=>x.id===voucher.reversalOf)?.sourceType==='closing');
}
/** Posted operating-account deposit interest, including dated reversals, for PIT presentation only. */
export function bankInterestIncomeMinor(state:PlatformState,period:string):number {
 const {startDate,endDate}=periodRange(period);
 const interestIds=new Set(state.transactions.filter(t=>t.kind==='bank_interest').map(t=>t.id));
 const vouchers=new Map(state.vouchers.map(v=>[v.id,v]));let total=0;
 for(const voucher of state.vouchers){
  if(voucher.status!=='posted'||voucher.date<startDate||voucher.date>endDate)continue;
  let source:PlatformState['vouchers'][number]|undefined=voucher;const visited=new Set<string>();
  while(source?.sourceType==='reversal'){
   if(visited.has(source.id)){source=undefined;break;}visited.add(source.id);source=vouchers.get(source.reversalOf);
  }
  if(source?.sourceType==='transaction'&&interestIds.has(source.sourceId))total+=voucher.lines.filter(l=>l.accountCode==='5603').reduce((sum,l)=>sum+l.creditMinor-l.debitMinor,0);
 }
 return total;
}
export function deriveReport(state:PlatformState,period:string):FinancialReport {
 const {startDate,endDate}=periodRange(period);const posted=state.vouchers.filter(v=>v.status==='posted'&&v.date<=endDate).sort((a,b)=>a.date.localeCompare(b.date)||a.number.localeCompare(b.number));
 const map=new Map<string,TrialBalanceLine>();
 for(const a of ACCOUNTS)map.set(a.code,{code:a.code,name:a.name,category:a.category,openingDebitMinor:0,openingCreditMinor:0,debitMinor:0,creditMinor:0,closingDebitMinor:0,closingCreditMinor:0});
 const opening=new Map<string,number>(),closing=new Map<string,number>();const ledger:FinancialReport['ledger']=[];
 let revenueMinor=0,expenseMinor=0,cashInMinor=0,cashOutMinor=0;
 for(const v of posted)for(const line of v.lines){
   const item=map.get(line.accountCode);if(!item)continue;const delta=line.debitMinor-line.creditMinor;
   closing.set(item.code,(closing.get(item.code)??0)+delta);
   if(v.date<startDate){opening.set(item.code,(opening.get(item.code)??0)+delta);continue;}
   item.debitMinor+=line.debitMinor;item.creditMinor+=line.creditMinor;
   if(!isClosing(state,v)){if(item.category==='income')revenueMinor-=delta;if(item.category==='expense')expenseMinor+=delta;}
   if(item.code==='1001'||item.code==='1002'){cashInMinor+=line.debitMinor;cashOutMinor+=line.creditMinor;}
   ledger.push({voucherId:v.id,voucherNo:v.number,date:v.date,summary:v.summary,accountCode:item.code,accountName:item.name,debitMinor:line.debitMinor,creditMinor:line.creditMinor,balanceMinor:closing.get(item.code)??0});
 }
 for(const a of map.values()){
  const o=opening.get(a.code)??0,c=closing.get(a.code)??0;a.openingDebitMinor=Math.max(o,0);a.openingCreditMinor=Math.max(-o,0);a.closingDebitMinor=Math.max(c,0);a.closingCreditMinor=Math.max(-c,0);
 }
 let assetsMinor=0,liabilitiesMinor=0,equityMinor=0,unclosedProfitMinor=0;
 for(const a of map.values()){const net=closing.get(a.code)??0;if(a.category==='asset')assetsMinor+=net;if(a.category==='liability')liabilitiesMinor-=net;if(a.category==='equity')equityMinor-=net;if(a.category==='income'||a.category==='expense')unclosedProfitMinor-=net;}
 equityMinor+=unclosedProfitMinor;
 const cashFlows:FinancialReport['cashFlows']={operating:{inMinor:0,outMinor:0,netMinor:0},investing:{inMinor:0,outMinor:0,netMinor:0},financing:{inMinor:0,outMinor:0,netMinor:0},unclassified:{inMinor:0,outMinor:0,netMinor:0}};
 for(const v of posted.filter(v=>v.date>=startDate)){
  const net=v.lines.filter(l=>['1001','1002'].includes(l.accountCode)).reduce((sum,l)=>sum+l.debitMinor-l.creditMinor,0);if(!net)continue;
  const source=v.sourceType==='reversal'?state.vouchers.find(x=>x.id===v.reversalOf):v;
  const txn=source?.sourceType==='transaction'?state.transactions.find(t=>t.id===source.sourceId):undefined;
  let category:keyof typeof cashFlows='unclassified';
  if(txn){category=['owner_contribution','owner_draw','loan_received','loan_repaid'].includes(txn.kind)?'financing':'operating';const invoice=txn.invoiceId?state.invoices.find(i=>i.id===txn.invoiceId):undefined;if(invoice?.direction==='purchase'&&invoice.purchaseAccountCode==='1601')category='investing';else if(invoice?.direction==='purchase'&&invoice.purchaseAccountCode==='1123')category='unclassified';}
  else {const otherCodes=v.lines.filter(l=>!['1001','1002'].includes(l.accountCode)).map(l=>l.accountCode);if(otherCodes.length&&otherCodes.every(c=>['1601','1602'].includes(c)))category='investing';}
  cashFlows[category].inMinor+=Math.max(net,0);cashFlows[category].outMinor+=Math.max(-net,0);cashFlows[category].netMinor+=net;
 }
 cashInMinor=Object.values(cashFlows).reduce((sum,c)=>sum+c.inMinor,0);cashOutMinor=Object.values(cashFlows).reduce((sum,c)=>sum+c.outMinor,0);
 const draftCount=state.vouchers.filter(v=>inPeriod(v.date,period)&&v.status!=='posted').length;
 const warnings:CheckItem[]=[];
 if(cashFlows.unclassified.inMinor||cashFlows.unclassified.outMinor)warnings.push({code:'CASHFLOW_UNCLASSIFIED',severity:'warning',title:'现金流存在未分类项目',detail:'手工凭证现金发生额不能可靠区分经营、投资或筹资，请复核未分类项目。',module:'reports'});
 if(draftCount)warnings.push({code:'REPORT_UNPOSTED',severity:'warning',title:'尚有未过账凭证',detail:`本期 ${draftCount} 张未过账凭证未计入报表。`,module:'accounting'});
 if(assetsMinor-liabilitiesMinor-equityMinor!==0)warnings.push({code:'REPORT_UNBALANCED',severity:'error',title:'资产负债不平衡',detail:'请检查凭证和科目数据。',module:'accounting'});
 return {period,startDate,endDate,revenueMinor,expenseMinor,profitMinor:revenueMinor-expenseMinor,cashInMinor,cashOutMinor,cashBalanceMinor:(closing.get('1001')??0)+(closing.get('1002')??0),receivableMinor:closing.get('1122')??0,payableMinor:-(closing.get('2202')??0)||0,assetsMinor,liabilitiesMinor,equityMinor,balanceDifferenceMinor:assetsMinor-liabilitiesMinor-equityMinor,cashFlows,trialBalance:[...map.values()],ledger,warnings,postedCount:posted.filter(v=>v.date>=startDate).length};
}
export function contractReceived(state:PlatformState,contract:Contract|string):number {
 const id=typeof contract==='string'?contract:contract.id;
 return state.transactions.filter(t=>t.contractId===id||(t.invoiceId&&state.invoices.find(i=>i.id===t.invoiceId)?.contractId===id)||state.invoices.some(i=>i.replacesUnbilledTransactionId===t.id&&i.contractId===id)).reduce((sum,t)=>sum+(t.kind==='business_income'||t.kind==='customer_advance'?t.amountMinor:t.kind==='customer_refund'?-t.amountMinor:0),0);
}
export function checkPeriod(state:PlatformState,period:string):CheckItem[]{
 const checks:CheckItem[]=[];const vouchers=state.vouchers.filter(v=>inPeriod(v.date,period));
 const {startDate,endDate}=periodRange(period);checks.push(...settlementReversalHistoryChecks(state,startDate,endDate));
 for(const v of vouchers.filter(v=>v.status!=='posted'))checks.push({code:'UNPOSTED_VOUCHER',severity:'error',title:'凭证待审核或过账',detail:`${v.number} · ${v.summary}`,entityId:v.id,module:'accounting'});
 for(const t of state.transactions.filter(t=>inPeriod(t.date,period))){
  if(t.kind==='unclassified')checks.push({code:'UNCLASSIFIED_TRANSACTION',severity:'error',title:'往来流水尚未分类',detail:`${t.date} ${t.counterparty}，请确认性质后生成凭证。`,entityId:t.id,module:'ledger'});
  if(!state.vouchers.some(v=>v.sourceType==='transaction'&&v.sourceId===t.id))checks.push({code:'MISSING_TRANSACTION_VOUCHER',severity:'error',title:'流水尚未生成凭证',detail:t.description||t.counterparty,entityId:t.id,module:'ledger'});
  const matching=matchingUnlinkedInvoices(state,t);if(matching.length)checks.push({code:'POSSIBLE_INVOICE_LINK',severity:'warning',title:'这笔收付款可能已有发票',detail:`${t.counterparty} · 可核对 ${matching.length} 张发票。若属于同一业务，请到流水详情补关联，避免各确认一次收入或费用。`,entityId:t.id,module:'ledger'});
  const source=state.vouchers.find(v=>v.sourceType==='transaction'&&v.sourceId===t.id&&v.status==='posted');
  if(t.invoiceId&&source&&source.lines.some(l=>['5001','5051','5401','5601','5602','5603'].includes(l.accountCode))&&!state.vouchers.some(v=>v.sourceType==='settlement_adjustment'&&v.sourceId===t.id&&v.status==='posted'&&!state.vouchers.some(r=>r.reversalOf===v.id&&r.status==='posted')))checks.push({code:'LINKED_SOURCE_STALE',severity:'error',title:'发票关联与原收付款分录不一致',detail:`${t.counterparty} · 旧凭证仍在确认收入或费用。请到流水详情核对并生成补关联更正，保留原凭证。`,entityId:t.id,module:'ledger'});
  if(!t.reconciled)checks.push({code:'UNRECONCILED',severity:'error',title:'流水尚未核对',detail:`${t.date} · ${t.counterparty}`,entityId:t.id,module:'ledger'});
 }
 const seenInvoiceKeys=new Set<string>();
 for(const i of state.invoices.filter(i=>inPeriod(i.recognitionDate||i.date,period)&&i.status!=='void')){
  const identity=invoiceIdentityKey(i);if(!seenInvoiceKeys.has(identity)&&state.invoices.some(other=>other.id!==i.id&&other.status!=='void'&&invoiceIdentityKey(other)===identity))checks.push({code:'CROSS_DIRECTION_INVOICE',severity:'error',title:'同一发票被重复录入进项和销项',detail:`${i.number} · 请核对原票，先处理误录红字，再删除未过账的错误方向记录；已过账请保留原账并更正。`,entityId:i.id,module:'invoices'});seenInvoiceKeys.add(identity);
  if(i.direction==='purchase'&&!i.purchaseAccountCode&&!state.vouchers.some(v=>v.sourceType==='invoice'&&v.sourceId===i.id&&v.status==='posted'))checks.push({code:'PURCHASE_ACCOUNT_REQUIRED',severity:'error',title:'采购性质尚未确认',detail:'请确认资产、预付、成本或期间费用后入账。',entityId:i.id,module:'invoices'});
  if(i.status==='draft')checks.push({code:'DRAFT_INVOICE',severity:'error',title:'发票尚未确认',detail:i.number,entityId:i.id,module:'invoices'});
  if(i.verification==='rejected')checks.push({code:'REJECTED_INVOICE',severity:'error',title:'发票查验异常',detail:i.number,entityId:i.id,module:'invoices'});
  if(i.verification==='pending')checks.push({code:'UNVERIFIED_INVOICE',severity:'warning',title:'发票待查验',detail:i.number,entityId:i.id,module:'invoices'});
  if(i.status==='confirmed'&&!i.replacesUnbilledTransactionId&&!state.vouchers.some(v=>v.sourceType==='invoice'&&v.sourceId===i.id))checks.push({code:'MISSING_INVOICE_VOUCHER',severity:'error',title:'发票尚未生成凭证',detail:i.number,entityId:i.id,module:'accounting'});
 }
 for(const f of state.filings.filter(f=>['paid','archived'].includes(f.status)&&f.paidMinor>0&&f.paidAt&&inPeriod(f.paidAt.slice(0,10),period))){if(!state.transactions.some(t=>t.filingId===f.id))checks.push({code:'TAX_PAYMENT_NOT_BOOKED',severity:'error',title:'已缴税款尚未关联银行流水',detail:`${f.period} 申报已登记缴款，请在收支流水录入或关联实际税款付款。`,entityId:f.id,module:'ledger'});}
 for(const {filing,evidence} of activeBankPaymentEvidence(state).filter(item=>inPeriod(item.evidence.occurredOn,period))){if(!state.transactions.some(t=>transactionBooksEvidence(state,t,evidence)))checks.push({code:'FILING_EVIDENCE_PAYMENT_NOT_BOOKED',severity:'error',title:'官方缴款证明尚未关联银行流水',detail:`${filing.period} 已核实实际税款本金，请依据银行扣款登记流水并选择这份独立官方证明；登记证明本身不会改变银行余额。`,entityId:filing.id,module:'ledger'});}
 checks.push(...deriveReport(state,period).warnings.filter(w=>w.severity==='error'));
 return checks;
}
export function deriveDashboard(state:PlatformState,period=new Date().toISOString().slice(0,7)):DashboardData{
 const report=deriveReport(state,period);const {endDate}=periodRange(period);const year=endDate.slice(0,4);const months=Number(endDate.slice(5,7));
 const monthly=Array.from({length:Math.min(months,6)},(_,i)=>`${year}-${String(months-Math.min(months,6)+i+1).padStart(2,'0')}`).map(p=>{const r=deriveReport(state,p);return {period:p,revenueMinor:r.revenueMinor,expenseMinor:r.expenseMinor};});
 return {period,incomeMinor:report.revenueMinor,expenseMinor:report.expenseMinor,profitMinor:report.profitMinor,cashMinor:report.cashBalanceMinor,receivableMinor:report.receivableMinor,payableMinor:report.payableMinor,draftVouchers:state.vouchers.filter(v=>v.status!=='posted').length,pendingInvoices:state.invoices.filter(i=>i.status!=='void'&&(i.status==='draft'||i.verification==='pending')).length,openContracts:state.contracts.filter(c=>!['closed','cancelled'].includes(c.status)).length,dueContracts:state.contracts.filter(c=>c.dueDate&&c.dueDate<=endDate&&!['closed','cancelled'].includes(c.status)&&contractReceived(state,c)<c.amountMinor).length,checks:checkPeriod(state,period),monthly};
}
export const computeReports=deriveReport;
