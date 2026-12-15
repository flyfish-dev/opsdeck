import type {PlatformState, PlatformAction, ActionContext, Contract, Invoice, Transaction, Voucher, VoucherLine, Filing, AnnualBusinessReport, ApiTaxRecord} from './types';
import {assertMinor,dateRequired,validDate,uid,requireValue,periodRange,rateMinor,inPeriod} from './money';
import {ACCOUNTS,TRANSACTION_KINDS,transactionDirection} from './policy';
import {calculateTax,calculateAnnualPit} from './tax';
import {checkPeriod,deriveReport,contractReceived} from './reports';
import {invoiceIdentityKey,isSettlementReversalChain,settlementReversalHistoryChecks} from './accounting-links';
import {evidencePaymentForTransaction,evidenceMatchesPayment,transactionBooksEvidence} from './tax-payment-links';
import {activeFilingEvidence,filingEvidenceScope,recordFilingEvidence,validateFilingEvidenceState} from './filing-evidence';

function byId<T extends {id:string}>(items:T[],id:string,label:string):T {const item=items.find(x=>x.id===id);requireValue(item,'NOT_FOUND',`${label}不存在或已移除。`);return item;}
function openDate(state:PlatformState,date:string):void {
 dateRequired(date);requireValue(date.slice(0,7)>=state.profile.accountingStart,'BEFORE_BOOK_START','日期早于账套启用月份，请先核对期初数据和启用月份。');
 requireValue(!state.periods.some(p=>p.period===date.slice(0,7)&&p.status==='closed'),'PERIOD_CLOSED','该期间已结账，不能新增或修改业务数据。需要更正时请使用后续开放期间的冲销凭证。');
}
function attachmentsExist(state:PlatformState,ids:string[]):void {requireValue(Array.isArray(ids),'INVALID_ATTACHMENTS','附件列表无效。');requireValue(new Set(ids).size===ids.length,'DUPLICATE_ATTACHMENTS','附件不能重复关联。');for(const id of ids)byId(state.attachments,id,'附件');}
function unlockSource(state:PlatformState,type:'invoice'|'transaction',id:string):void {
 const source=state.vouchers.filter(v=>v.sourceType===type&&v.sourceId===id);
 requireValue(source.every(v=>v.status==='draft'),'SOURCE_LOCKED','原始单据已审核或过账，不能直接修改。未过账凭证可先到凭证与账簿撤回审核；已过账请保留原单据并冲销、更正。');
 state.vouchers=state.vouchers.filter(v=>!(v.sourceType===type&&v.sourceId===id));
}
function validateLines(lines:VoucherLine[]):void {
 requireValue(Array.isArray(lines)&&lines.length>=2&&lines.length<=200,'INVALID_LINES','凭证需要 2 至 200 条分录。');let debit=0,credit=0;
 for(const line of lines){requireValue(ACCOUNTS.some(a=>a.code===line.accountCode),'UNKNOWN_ACCOUNT','凭证包含未启用的会计科目。');assertMinor(line.debitMinor,'借方金额');assertMinor(line.creditMinor,'贷方金额');requireValue((line.debitMinor>0)!==(line.creditMinor>0),'INVALID_LINE_SIDE','每条分录只能填写借方或贷方的一个正数金额。');debit+=line.debitMinor;credit+=line.creditMinor;}
 assertMinor(debit);assertMinor(credit);requireValue(debit===credit,'UNBALANCED_VOUCHER','借贷合计必须相等。');
}
function line(accountCode:string,debitMinor:number,creditMinor:number,description=''):VoucherLine{return {accountCode,debitMinor,creditMinor,description};}
function numberFor(state:PlatformState,period:string):string {const prefix=`记-${period.replace('-','')}-`;const sequence=state.vouchers.filter(v=>v.status==='posted'&&v.period===period).length+1;return `${prefix}${String(sequence).padStart(4,'0')}`;}
function draftVoucher(state:PlatformState,input:Pick<Voucher,'date'|'summary'|'sourceType'|'sourceId'|'lines'>,at:string):Voucher{
 validateLines(input.lines);const id=uid();return {id,number:`草稿-${input.date.slice(0,7).replace('-','')}-${id.slice(0,6)}`,period:input.date.slice(0,7),status:'draft',attachmentIds:[],reversalOf:'',reviewedAt:'',postedAt:'',createdAt:at,updatedAt:at,...input};
}
function splitGross(gross:number,treatment:Invoice['taxTreatment']):{net:number;tax:number}{
 if(treatment==='exempt'||treatment==='special_case')return {net:gross,tax:0};const rate=treatment==='standard_3'?3:1;const net=rateMinor(gross,100,100+rate);return {net,tax:gross-net};
}
function invoiceLines(i:Invoice):VoucherLine[]{
 let lines:VoucherLine[];
 if(i.direction==='sales'){lines=[line('1122',i.grossMinor,0),line(i.recognizeRevenue?'5001':'2203',0,i.netMinor)];if(i.taxMinor)lines.push(line('2221',0,i.taxMinor));}
 else {requireValue(['1123','1405','1601','5401','5601','5602','5603'].includes(i.purchaseAccountCode),'PURCHASE_ACCOUNT_REQUIRED','请先确认进项采购属于资产、预付、成本还是期间费用，不能一律费用化。');lines=[line(i.purchaseAccountCode,i.grossMinor,0),line('2202',0,i.grossMinor)];}
 if(i.redOf)lines=lines.map(l=>({...l,debitMinor:l.creditMinor,creditMinor:l.debitMinor}));return lines.filter(l=>l.debitMinor||l.creditMinor);
}
function validateBankInterestTransaction(t:Transaction):void {
 if(t.kind==='bank_interest')requireValue(!t.invoiceId&&!t.contractId&&!t.filingId&&!t.apiJobId&&!t.filingEvidenceId,'BANK_INTEREST_LINK','银行存款结息不关联经营发票、客户合同或缴税记录，请依据本账套经营账户的银行结息回单单独登记。');
}
function transactionLines(t:Transaction):VoucherLine[]{
 const a=t.amountMinor;
 if(t.kind==='bank_interest'){validateBankInterestTransaction(t);return [line('1002',a,0,'银行存款结息'),line('5603',0,a,'银行存款利息冲减财务费用')];}
 if(t.invoiceId){if(t.kind==='business_income'||t.kind==='supplier_refund')return [line('1002',a,0),line(t.kind==='business_income'?'1122':'2202',0,a)];return [line(t.kind==='business_expense'?'2202':'1122',a,0),line('1002',0,a)];}
 if(t.kind==='business_income'){const {net,tax}=splitGross(a,t.taxTreatment);return [line('1002',a,0),line('5001',0,net),...(tax?[line('2221',0,tax)]:[])];}
 if(t.kind==='business_expense')return [line(t.category==='主营业务成本'?'5401':t.category==='财务费用'?'5603':'5602',a,0),line('1002',0,a)];
 const map:Record<string,[string,string]>={customer_advance:['1002','2203'],owner_contribution:['1002','3001'],owner_draw:['3002','1002'],loan_received:['1002','2001'],loan_repaid:['2001','1002'],tax_payment:['2221','1002'],customer_refund:['2203','1002'],supplier_refund:['1002','1123']};
 const accounts=map[t.kind];requireValue(accounts,'UNKNOWN_TRANSACTION_KIND','不支持的流水类型。');return [line(accounts[0],a,0),line(accounts[1],0,a)];
}
function lineBalances(lines:VoucherLine[]):Map<string,number>{
 const balances=new Map<string,number>();for(const l of lines)balances.set(l.accountCode,(balances.get(l.accountCode)??0)+l.debitMinor-l.creditMinor);return new Map([...balances].filter(([,amount])=>amount));
}
function sameLineBalances(a:VoucherLine[],b:VoucherLine[]):boolean{
 const left=lineBalances(a),right=lineBalances(b);return left.size===right.size&&[...left].every(([code,amount])=>right.get(code)===amount);
}
function assertUnfiledDates(state:PlatformState,dates:string[]):void{
 const affects=(date:string,period:string,cumulative:boolean)=>{const {endDate}=periodRange(period);return inPeriod(date,period)||(cumulative&&date.slice(0,4)===endDate.slice(0,4)&&date<=endDate);};
 requireValue(!state.filings.some(f=>['submitted','paid','archived'].includes(f.status)&&dates.some(date=>affects(date,f.period,true)))&&!(state.apiTaxRecords??[]).some(record=>dates.some(date=>affects(date,record.period,['pit_business_a','pit_business_b','pit_business_c','financial_statements'].includes(record.taxKind))))&&!state.filings.some(f=>activeFilingEvidence(f).some(record=>record.scopeConfirmed&&dates.some(date=>affects(date,record.period,['pit_business_a','pit_business_b','pit_business_c','financial_statements'].includes(record.taxKind))))),'FILED_HISTORY_LOCKED','相关业务已影响正式申报、年度累计申报或缴款回执，请先核对官方更正流程，不能直接删除资料或改变原收付款关联。');
 requireValue(!state.annualReports.some(report=>['submitted','archived'].includes(report.status)&&dates.some(date=>date.startsWith(String(report.year)))),'ANNUAL_HISTORY_LOCKED','相关年度已登记工商年报回执，请先核对年报更正，不能直接删除资料或改变原收付款关联。');
}
function assertInvoiceRemovalAllowed(state:PlatformState,i:Invoice):void{
 requireValue(!i.deletedAt,'INVOICE_ALREADY_DELETED','该记录已在回收站。');
 openDate(state,i.date);openDate(state,i.recognitionDate);assertUnfiledDates(state,[i.date,i.recognitionDate]);
 requireValue(!state.vouchers.some(v=>v.sourceType==='invoice'&&v.sourceId===i.id&&v.status!=='draft'),'SOURCE_LOCKED','该发票已有已审核或已过账凭证。未过账请先到凭证与账簿撤回审核，再删除本地记录；已过账请保留原单据并更正。');
 requireValue(!state.vouchers.some(v=>v.sourceType==='settlement_adjustment'&&v.settlementInvoiceId===i.id),'INVOICE_HAS_CORRECTION','该发票已有收付款关联更正凭证，请先处理更正记录。');
 requireValue(!state.transactions.some(t=>t.invoiceId===i.id),'INVOICE_HAS_PAYMENTS','该发票已关联收付款。请先解除未过账流水关联；已过账业务须保留资料并更正。');
 requireValue(!state.invoices.some(red=>red.redOf===i.id&&red.status!=='void'),'INVALID_RED_INVOICE','该蓝字发票仍有有效红字记录，请先处理误录的红字发票，再处理蓝字发票。');
}
export function invoiceRemovalBlockReason(state:PlatformState,i:Invoice):string{
 try{assertInvoiceRemovalAllowed(state,i);return '';}catch(error){return error instanceof Error?error.message:String(error);}
}
function isReversed(state:PlatformState,voucher:Voucher):boolean{return state.vouchers.some(v=>v.reversalOf===voucher.id&&v.status==='posted');}
function validateSettlementTarget(state:PlatformState,t:Transaction,invoiceId:string):Invoice{
 requireValue(['business_income','business_expense'].includes(t.kind),'SETTLEMENT_KIND','补关联仅用于经营收款或经营支出，退款请按红字与实际资金流程登记。');
 const i=byId(state.invoices,invoiceId,'关联发票');
 requireValue(i.status==='confirmed'&&!i.redOf&&!i.replacesUnbilledTransactionId,'SETTLEMENT_INVOICE','请选择已经确认的普通蓝字业务记录；补开发票及红字不能作为本次核销来源。');
 requireValue(i.direction===(t.kind==='business_income'?'sales':'purchase'),'INVOICE_DIRECTION','收付款方向与发票方向不一致。');
 requireValue(!t.contractId||!i.contractId||t.contractId===i.contractId,'CONTRACT_MISMATCH','流水和发票不能关联不同合同。');
 const allocated=state.transactions.filter(other=>other.id!==t.id&&other.invoiceId===i.id).reduce((sum,other)=>sum+other.amountMinor,0);
 requireValue(allocated+t.amountMinor<=i.grossMinor,'OVER_ALLOCATION','本次金额加已有收付款超过发票价税合计，请核对分期和重复录入。');
 return i;
}
function settlementDifference(t:Transaction,i:Invoice,original:Voucher):VoucherLine[]{
 const desired=lineBalances(transactionLines({...t,invoiceId:i.id})),previous=lineBalances(original.lines),codes=new Set([...desired.keys(),...previous.keys()]);
 return [...codes].map(code=>{const amount=(desired.get(code)??0)-(previous.get(code)??0);return line(code,Math.max(amount,0),Math.max(-amount,0));}).filter(l=>l.debitMinor||l.creditMinor);
}
function settlementCorrectionLines(state:PlatformState,t:Transaction,i:Invoice,original:Voucher,date:string):VoucherLine[]{
 openDate(state,t.date);openDate(state,i.date);openDate(state,i.recognitionDate);openDate(state,date);
 requireValue(date.slice(0,7)===t.date.slice(0,7)&&date.slice(0,7)===i.recognitionDate.slice(0,7)&&date>=t.date&&date>=i.recognitionDate,'SETTLEMENT_PERIOD','已过账补关联须在原收付款与发票确认的同一开放月份内更正，且更正日不得早于两项业务；跨期请先人工核对账务与申报。');
 assertUnfiledDates(state,[t.date,i.date,i.recognitionDate,date]);
 requireValue(original.sourceType==='transaction'&&original.sourceId===t.id&&original.status==='posted'&&!state.vouchers.some(v=>v.reversalOf===original.id),'SETTLEMENT_SOURCE','原收付款必须是尚无冲销记录的已过账凭证。');
 requireValue(!state.invoices.some(other=>other.status!=='void'&&other.replacesUnbilledTransactionId===t.id),'SETTLEMENT_LATE_INVOICE','该收款已有补开发票，不能再补关联另一张发票。');
 requireValue(!t.invoiceId||t.invoiceId===i.id,'SETTLEMENT_ALREADY_LINKED','该流水已有其他发票关联，请核对原业务，不能覆盖已过账的另一项核销。');
 requireValue(state.vouchers.some(v=>v.sourceType==='invoice'&&v.sourceId===i.id&&v.status==='posted'&&!isReversed(state,v)),'SETTLEMENT_INVOICE_UNPOSTED','请先完成这张发票的凭证审核和过账，再更正已过账收付款。');
 requireValue(sameLineBalances(original.lines,transactionLines({...t,invoiceId:''})),'SETTLEMENT_SOURCE_CHANGED','原凭证不是可自动更正的未关联收入或费用分录，请保留原账并人工核对；系统不会改写已有核销。');
 const result=settlementDifference(t,i,original);
 requireValue(result.length>=2&&!result.some(l=>['1001','1002'].includes(l.accountCode)),'SETTLEMENT_NO_CHANGE','原凭证已经正确核销，或无法生成不影响银行余额的更正，请核对原关联。');
 validateLines(result);return result;
}
function validatePendingSettlement(state:PlatformState,voucher:Voucher):{transaction:Transaction;invoice:Invoice}{
 const t=byId(state.transactions,voucher.sourceId,'更正流水'),i=validateSettlementTarget(state,t,voucher.settlementInvoiceId??''),original=byId(state.vouchers,voucher.settlementOriginalVoucherId??'','原收付款凭证');
 requireValue(t.invoiceId===(voucher.settlementPreviousInvoiceId??''),'SETTLEMENT_STALE','收付款的关联已改变，请核对并重新准备更正凭证。');
 requireValue(sameLineBalances(voucher.lines,settlementCorrectionLines(state,t,i,original,voucher.date)),'SETTLEMENT_LINES_CHANGED','更正分录与原凭证不一致，不能过账。');
 return {transaction:t,invoice:i};
}
function settlementReversalTarget(state:PlatformState,voucher:Voucher):{transaction:Transaction;invoiceId:string}|undefined{
 if(voucher.sourceType!=='reversal')return;
 const original=state.vouchers.find(v=>v.id===voucher.reversalOf);
 requireValue(!isSettlementReversalChain(state,voucher),'SETTLEMENT_REVERSAL_CHAIN','关联更正的冲销凭证不能再次冲销。请到原收付款流水核对发票，重新生成补关联更正，再审核过账；原冲销记录会保留。');
 if(original?.sourceType!=='settlement_adjustment')return;
 const t=byId(state.transactions,original.sourceId,'原更正流水');openDate(state,t.date);openDate(state,voucher.date);assertUnfiledDates(state,[t.date,voucher.date]);
 requireValue(voucher.date.slice(0,7)===original.period&&voucher.date>=original.date,'SETTLEMENT_PERIOD','关联更正的冲销须在同一开放月份办理；跨期请人工核对。');
 requireValue(t.invoiceId===original.settlementInvoiceId,'SETTLEMENT_STALE','当前发票关联与原更正不一致，请先核对关联历史。');
 return {transaction:t,invoiceId:original.settlementPreviousInvoiceId??''};
}
function validateInvoiceLinks(state:PlatformState,i:Invoice,payments=state.transactions.filter(t=>t.invoiceId===i.id),reds=state.invoices.filter(x=>x.redOf===i.id&&x.status!=='void')):void {
 if(payments.length){
  requireValue(i.status!=='void','INVOICE_HAS_PAYMENTS','发票已关联收付款，请先核对并解除未过账流水的关联；已过账业务须保留原单据并红冲更正。');
  requireValue(!i.replacesUnbilledTransactionId,'ALREADY_SETTLED','已关联收付款的发票不能改为补开未开票收入，避免重复确认现金。');
  requireValue(payments.reduce((sum,t)=>sum+t.amountMinor,0)<=i.grossMinor,'OVER_ALLOCATION','发票价税合计不能低于已关联的累计收付款金额。');
  for(const t of payments){
   requireValue((i.direction==='sales'?['business_income','customer_refund']:['business_expense','supplier_refund']).includes(t.kind)&&Boolean(i.redOf)===['customer_refund','supplier_refund'].includes(t.kind),'INVOICE_PAYMENT_MISMATCH','发票方向或红字属性与已关联的收付款不一致，请先核对原流水。');
   if(t.contractId&&i.contractId)requireValue(t.contractId===i.contractId,'CONTRACT_MISMATCH','发票不能改为与已关联收付款不同的合同。');
  }
 }
 if(reds.length){
  requireValue(i.status!=='void'&&!i.redOf&&reds.every(x=>x.direction===i.direction&&x.kind===i.kind&&(i.direction!=='purchase'||x.purchaseAccountCode===i.purchaseAccountCode)),'INVALID_RED_INVOICE','已有红字发票的蓝票不能取消或修改为不一致的方向、种类和采购科目。');
  requireValue(reds.reduce((sum,x)=>sum+x.netMinor,0)<=i.netMinor&&reds.reduce((sum,x)=>sum+x.taxMinor,0)<=i.taxMinor,'RED_EXCEEDS_ORIGINAL','蓝字发票金额或税额不能低于已有累计红冲金额。');
 }
}
function resetInvoiceVerification(invoice:Invoice,previous:Invoice):void {
 const oldNote=previous.verificationNote,oldStatus=previous.verification;
 invoice.verification='pending';invoice.verificationNote='';
 if(oldNote)invoice.notes=[invoice.notes,`更正前核验记录（${oldStatus==='verified'?'查验一致':oldStatus==='rejected'?'查验异常':'待查验'}）：${oldNote}`].filter(Boolean).join('\n');
}
function validateInvoice(state:PlatformState,i:Invoice):void {
 requireValue(i.number.trim().length>=3&&i.number.length<=50,'INVALID_INVOICE_NO','请输入有效的发票号码。');
 dateRequired(i.date,'开票日期');dateRequired(i.recognitionDate,'记账确认日期');openDate(state,i.date);openDate(state,i.recognitionDate);
 requireValue(['sales','purchase'].includes(i.direction)&&['normal','special'].includes(i.kind),'INVALID_INVOICE','发票方向或种类无效。');
 assertMinor(i.netMinor,'不含税金额');assertMinor(i.taxMinor,'税额');assertMinor(i.grossMinor,'价税合计');
 requireValue(i.netMinor>0&&i.grossMinor===i.netMinor+i.taxMinor,'INVOICE_TOTAL','价税合计必须等于不含税金额加税额，且金额必须大于零。');
 requireValue(i.counterparty.trim(),'INVOICE_COUNTERPARTY','请填写发票交易对方。');
 requireValue(['standard_1','standard_3','exempt','special_case'].includes(i.taxTreatment),'INVALID_TAX_TREATMENT','请选择税务处理方式。');
 if(i.taxTreatment==='exempt')requireValue(i.exemptionReason.trim(),'EXEMPT_REASON','免税业务必须填写适用政策或确认说明。');
 requireValue(!state.invoices.some(x=>x.id!==i.id&&!x.deletedAt&&invoiceIdentityKey(x)===invoiceIdentityKey(i)),'DUPLICATE_INVOICE','该发票代码及号码已录入（进项和销项共用查重）。请先更正或删除误录的本地记录，不要重复录入另一方向。');
 if(i.contractId){const c=byId(state.contracts,i.contractId,'合同');requireValue(c.status!=='cancelled','CANCELLED_CONTRACT','已取消合同不能关联新发票。');}
 if(i.redOf){const original=byId(state.invoices,i.redOf,'被冲红发票');requireValue(original.id!==i.id&&!original.redOf&&original.status==='confirmed'&&original.direction===i.direction,'INVALID_RED_INVOICE','红字发票必须关联同方向的已确认蓝字发票。');if(i.direction==='purchase')requireValue(original.purchaseAccountCode===i.purchaseAccountCode,'RED_ACCOUNT_MISMATCH','红字采购发票须沿用原蓝票的采购科目。');requireValue(original.kind===i.kind,'RED_KIND_MISMATCH','红字与蓝字发票种类必须一致。');const others=state.invoices.filter(x=>x.id!==i.id&&x.redOf===i.redOf&&x.status!=='void');requireValue(others.reduce((s,x)=>s+x.netMinor,0)+i.netMinor<=original.netMinor&&others.reduce((s,x)=>s+x.taxMinor,0)+i.taxMinor<=original.taxMinor,'RED_EXCEEDS_ORIGINAL','累计红冲金额或税额不能超过原发票。');}
 if(i.replacesUnbilledTransactionId){
  const t=byId(state.transactions,i.replacesUnbilledTransactionId,'原未开票收款');
  const v=state.vouchers.find(v=>v.sourceType==='transaction'&&v.sourceId===t.id&&v.status==='posted'&&!state.vouchers.some(r=>r.reversalOf===v.id&&r.status==='posted'));
  requireValue(i.direction==='sales'&&i.kind==='normal'&&!i.redOf&&t.kind==='business_income'&&!t.invoiceId&&v,'INVALID_LATE_INVOICE','补开普通发票须关联已过账、未关联发票且未冲销的经营收入。专票补开涉及原期更正，请人工处理。');
  requireValue(i.date>=t.date&&i.grossMinor===t.amountMinor&&i.taxTreatment===t.taxTreatment,'LATE_INVOICE_MISMATCH','补开发票日期、价税合计与税务处理须和原未开票收入一致。');
  const net=v!.lines.filter(l=>['5001','5051'].includes(l.accountCode)).reduce((sum,l)=>sum+l.creditMinor-l.debitMinor,0);
  requireValue(i.netMinor===net&&i.taxMinor===t.amountMinor-net,'LATE_INVOICE_TAX_MISMATCH','补开发票的不含税金额和税额须与原收入凭证一致。');
  requireValue(!state.invoices.some(x=>x.id!==i.id&&x.status!=='void'&&x.replacesUnbilledTransactionId===t.id),'DUPLICATE_LATE_INVOICE','该未开票收入已有补开发票。');
  if(t.contractId&&i.contractId)requireValue(t.contractId===i.contractId,'CONTRACT_MISMATCH','补开发票不能关联不同合同。');
 }
 validateInvoiceLinks(state,i);attachmentsExist(state,i.attachmentIds);
}
function filingFresh(state:PlatformState,id:string):Filing {
 const f=byId(state.filings,id,'申报底稿');requireValue(f.sourceRevision===state.financialRevision,'STALE_FILING','账务或主体数据已变更，此底稿已过期，请重新生成并复核。');
 const history=settlementReversalHistoryChecks(state,`${f.period.slice(0,4)}-01-01`,f.calculation.endDate)[0];
 requireValue(!history,'LEGACY_SETTLEMENT_REVERSAL_CHAIN',history?.detail??'历史关联更正冲销链需要人工核对。');return f;
}
function dateText(date:string,allowBlank=true):void{if(date||!allowBlank)dateRequired(date);}

function validateApiTaxRecord(state:PlatformState,r:ApiTaxRecord):void {
 requireValue(r&&typeof r==='object'&&r.environment==='production'&&!state.demo,'API_PRODUCTION_ONLY','正式账本只接收生产环境真实回执；演示与沙箱记录不能写入。');
 requireValue(typeof r.jobId==='string'&&r.jobId.trim().length>=3&&r.jobId.length<=200,'INVALID_API_TAX_RECORD','API申报任务编号无效。');
 requireValue(r.sourceBookId===state.id&&r.taxpayerId===state.profile.creditCode,'API_TAX_IDENTITY_MISMATCH','API回执的账本或纳税人识别号与当前账套不符。');
 const source=byId(state.filings,r.sourceFilingId,'API申报来源底稿');
 requireValue(r.period===source.period&&Number.isSafeInteger(r.sourceFinancialRevision)&&r.sourceFinancialRevision===source.sourceRevision&&r.sourceFinancialRevision<=state.financialRevision,'API_TAX_SOURCE_MISMATCH','API回执的所属期或来源账务版本与底稿不符。');
 requireValue(['vat_small','pit_business_a','pit_business_b','pit_business_c','stamp','financial_statements'].includes(r.taxKind),'INVALID_API_TAX_KIND','API回执税种无效。');
 requireValue((r.taxKind==='pit_business_b'||r.taxKind==='pit_business_c')?source.kind==='annual_pit':source.kind==='periodic','API_TAX_KIND_MISMATCH','税种与来源底稿申报事项不符。');
 requireValue(['succeeded','payment_due','paid','archived'].includes(r.status)&&['unknown','not_required','due','paid'].includes(r.paymentStatus),'INVALID_API_TAX_STATUS','仅已取得申报成功反馈的API任务可以同步到账本。');
 requireValue(typeof r.externalReference==='string'&&r.externalReference.trim().length>=3,'API_RECEIPT_REQUIRED','请保留服务商申报反馈的可追溯编号。');
 attachmentsExist(state,r.receiptAttachmentIds);attachmentsExist(state,r.paymentAttachmentIds);
 requireValue(r.receiptAttachmentIds.length>0&&r.receiptAttachmentIds.every(id=>state.attachments.find(a=>a.id===id)!.size>0),'API_RECEIPT_REQUIRED','API申报结果须保留非空的原始反馈附件。');
 requireValue(typeof r.paymentReference==='string','INVALID_API_PAYMENT','API缴款反馈编号格式无效。');
 if(r.paidMinor!==null)assertMinor(r.paidMinor,'API实际缴款税额');
 requireValue(r.resultSource===undefined||['provider','official_manual'].includes(r.resultSource),'INVALID_API_TAX_SOURCE','回执应明确来自服务商或人工核验官方凭证。');
 if(r.paymentStatus==='paid'&&r.paidMinor!==null){const expected=r.taxKind==='vat_small'?source.calculation.vatMinor+source.calculation.surchargeMinor:r.taxKind==='stamp'?source.calculation.stampMinor:r.taxKind==='financial_statements'?0:source.calculation.pitDueMinor;requireValue(r.paidMinor===expected,'API_TAX_PRINCIPAL_MISMATCH','实际缴款与来源底稿该税种本金不一致。请核对税款、滞纳金、罚款或更正差额，不能把混合金额直接用于预缴抵扣或自动销账。');}
 if(r.paymentStatus==='paid')requireValue(r.paymentAttachmentIds.length>0&&r.paymentAttachmentIds.every(id=>state.attachments.find(a=>a.id===id)!.size>0),'API_PAYMENT_EVIDENCE_REQUIRED','API已缴款状态须保留非空缴款结果反馈附件。');
 else requireValue(r.paidMinor===null||r.paidMinor===0,'API_PAYMENT_STATUS_MISMATCH','尚未确认已缴款时不能登记正数实缴税额。');
 if(r.status==='paid')requireValue(r.paymentStatus==='paid','API_PAYMENT_STATUS_MISMATCH','已缴款任务缺少真实缴款确认。');
 if(r.status==='payment_due')requireValue(r.paymentStatus==='due','API_PAYMENT_STATUS_MISMATCH','待缴款任务的缴款状态不一致。');
 if(r.status==='archived')requireValue(['not_required','paid'].includes(r.paymentStatus),'API_PAYMENT_STATUS_MISMATCH','归档任务需确认缴款或无需缴款。');
 if(r.paymentStatus==='not_required')requireValue(r.paidMinor===0,'API_PAYMENT_STATUS_MISMATCH','明确无需缴款的回执实缴应为零。');
 requireValue(r.refundAttachmentIds===undefined||Array.isArray(r.refundAttachmentIds),'API_REFUND_EVIDENCE','退款凭证列表无效。');if(r.refundAttachmentIds)attachmentsExist(state,r.refundAttachmentIds);
 requireValue(r.refundReference===undefined||typeof r.refundReference==='string','API_REFUND_EVIDENCE','退款办理编号格式无效。');
 const refunded=r.refundedMinor??0;assertMinor(refunded,'已退税款本金');
 requireValue(refunded===0||(r.paymentStatus==='paid'&&r.paidMinor!==null&&refunded<=r.paidMinor),'API_REFUND_AMOUNT','累计退回本金不能超过已核实实缴税额。');
 if(refunded>0){requireValue(typeof r.refundReference==='string'&&r.refundReference.trim().length>=3&&Array.isArray(r.refundAttachmentIds)&&r.refundAttachmentIds.length>0,'API_REFUND_EVIDENCE','已退税款缺少正式办理编号或退款凭证。');attachmentsExist(state,r.refundAttachmentIds);requireValue(r.refundAttachmentIds.every(id=>state.attachments.find(a=>a.id===id)!.size>0),'API_REFUND_EVIDENCE','退款凭证不能是空文件。');}
 requireValue(r.refunds===undefined||Array.isArray(r.refunds),'API_REFUND_HISTORY','退款历史记录无效。');let priorRefund=0;for(const item of r.refunds??[]){assertMinor(item.cumulativeMinor,'退款累计本金');assertMinor(item.incrementMinor,'本次退款本金');requireValue(item.cumulativeMinor>=priorRefund&&item.cumulativeMinor<=refunded&&item.incrementMinor<=item.cumulativeMinor&&typeof item.reference==='string'&&item.reference.trim().length>=3&&typeof item.reason==='string'&&item.reason.trim().length>=4&&typeof item.at==='string'&&!Number.isNaN(Date.parse(item.at)),'API_REFUND_HISTORY','退款历史金额或凭证信息不完整。');attachmentsExist(state,item.attachmentIds);requireValue(item.attachmentIds.length>0,'API_REFUND_HISTORY','退款历史缺少凭证。');priorRefund=item.cumulativeMinor;}if(r.refunds?.length)requireValue(priorRefund===refunded,'API_REFUND_HISTORY','退款历史与累计退回本金不一致。');
 requireValue((r.cancelledAt===undefined||typeof r.cancelledAt==='string')&&(r.cancellationReference===undefined||typeof r.cancellationReference==='string')&&(r.cancellationAttachmentIds===undefined||Array.isArray(r.cancellationAttachmentIds)),'API_CANCELLATION_EVIDENCE','正式作废字段格式无效。');
 if(r.cancelledAt||r.cancellationReference||r.cancellationAttachmentIds?.length){requireValue(typeof r.cancelledAt==='string'&&!Number.isNaN(Date.parse(r.cancelledAt))&&typeof r.cancellationReference==='string'&&r.cancellationReference.trim().length>=3&&Array.isArray(r.cancellationAttachmentIds)&&r.cancellationAttachmentIds.length>0,'API_CANCELLATION_EVIDENCE','正式作废标记缺少办理时间、官方编号或凭证。');attachmentsExist(state,r.cancellationAttachmentIds);requireValue(r.cancellationAttachmentIds.every(id=>state.attachments.find(a=>a.id===id)!.size>0),'API_CANCELLATION_EVIDENCE','正式作废凭证不能是空文件。');}
 requireValue(typeof r.syncedAt==='string'&&!Number.isNaN(Date.parse(r.syncedAt)),'INVALID_API_TAX_RECORD','API回执同步时间无效。');
}
function validateApiTaxPaymentLink(state:PlatformState,t:Transaction):void {
 requireValue([t.filingId,t.apiJobId,t.filingEvidenceId].filter(Boolean).length<=1,'TAX_PAYMENT_LINK_CONFLICT','税款流水只能关联整份人工申报、API单税种回执或独立官方缴款证明其中一项。');
 if(!t.apiJobId)return;
 requireValue(t.kind==='tax_payment'&&!t.invoiceId&&!t.contractId,'TAX_PAYMENT_KIND','API缴款回执只能关联税款付款，不能关联经营发票或合同。');
 const r=state.apiTaxRecords?.find(item=>item.jobId===t.apiJobId);
 requireValue(r&&r.environment==='production'&&r.paymentStatus==='paid'&&r.paidMinor!==null&&r.paidMinor>0,'API_TAX_NOT_PAID','请先同步具有明确实缴金额的生产环境缴款回执。');
 requireValue(t.amountMinor===r.paidMinor,'API_TAX_PAYMENT_AMOUNT','税款流水金额必须等于API回执中核实的实际缴款税额。');
 requireValue(t.bankReference.trim().length>=3&&t.reconciled,'API_TAX_BANK_EVIDENCE','关联API缴款时请填写真实银行流水号并完成银行核对。');
 requireValue(!state.transactions.some(x=>x.id!==t.id&&x.apiJobId===r.jobId),'DUPLICATE_API_TAX_PAYMENT','该API缴款回执已关联银行流水，不能重复冲减应交税费。');
 requireValue(!state.transactions.some(x=>x.id!==t.id&&x.filingId&&state.filings.some(f=>f.id===x.filingId&&(f.id===r.sourceFilingId||f.period===r.period||f.externalReference===r.externalReference))),'DUPLICATE_API_TAX_PAYMENT','该期间已有关联整份人工申报的缴款流水，请核对并处理原关联后再按税种匹配。');
}
function validateFilingEvidencePaymentLink(state:PlatformState,t:Transaction):void {
 requireValue(t.filingEvidenceId===undefined||typeof t.filingEvidenceId==='string','INVALID_FILING_PAYMENT_LINK','官方缴款证明关联格式无效。');
 const linked=evidencePaymentForTransaction(state,t);
 if(t.filingEvidenceId){
  requireValue(linked&&linked.evidence.taxpayerId===state.profile.creditCode,'FILING_PAYMENT_EVIDENCE_MISSING','关联的官方缴款证明不存在或已失效，请重新核对原件与更正记录。');
  const e=linked.evidence;
  requireValue(t.kind==='tax_payment'&&!t.invoiceId&&!t.contractId,'TAX_PAYMENT_KIND','官方缴款证明只能关联税款付款，不能关联经营发票或合同。');
  requireValue(e.scopeConfirmed&&e.principalMinor!==null&&e.principalMinor===e.paidMinor&&e.paidMinor>0,'FILING_PAYMENT_PRINCIPAL_UNCONFIRMED','请先核实单一税种和所属期，且本笔全部为税款本金。滞纳金、罚款或汇总金额尚未拆清时，不能整笔记入应交税费。');
  requireValue(t.amountMinor===e.paidMinor,'FILING_PAYMENT_AMOUNT','银行流水须等于该次官方证明中的实际税款本金，不能用本地应缴参考额替代。');
  requireValue(t.bankReference.trim().length>=3&&t.reconciled,'FILING_PAYMENT_BANK_EVIDENCE','请填写真实银行流水号，并核对实际银行扣款金额与日期。');
 }
 for(const other of state.transactions.filter(item=>item.id!==t.id)){
  const previous=evidencePaymentForTransaction(state,other);
  if(linked){
   const e=linked.evidence;
   requireValue(!transactionBooksEvidence(state,other,e),'DUPLICATE_FILING_EVIDENCE_PAYMENT','这份缴款证明或同一付款原件已经关联银行流水，不能重复冲减应交税费。');
   if(other.filingId){const filing=state.filings.find(item=>item.id===other.filingId);requireValue(!filing||(filing.id!==linked.filing.id&&filing.calculation.endDate!==periodRange(e.period).endDate),'FILING_PAYMENT_LINK_CONFLICT','该期已按整份人工申报登记银行付款，请先核对原付款范围，不能再把其中税款重复登记。');}
   if(other.apiJobId){const api=state.apiTaxRecords?.find(item=>item.jobId===other.apiJobId);requireValue(!api||filingEvidenceScope(api)!==filingEvidenceScope(e),'FILING_PAYMENT_LINK_CONFLICT','该税种该期已有 API 缴款关联，请核对是否同一实际扣款，不能把另一份证明直接当作新增付款。');}
   if(previous&&filingEvidenceScope(previous.evidence)===filingEvidenceScope(e))requireValue(previous.evidence.referenceType==='payment_number'&&e.referenceType==='payment_number'&&previous.evidence.reference!==e.reference,'FILING_PAYMENT_LINK_CONFLICT','同税种同期间的多份证明尚不能确认是不同扣款，请取得各笔真实缴款编号后分别登记银行流水。');
  }
  if(previous&&t.apiJobId){const api=state.apiTaxRecords?.find(item=>item.jobId===t.apiJobId);requireValue(!api||!evidenceMatchesPayment(state,previous.evidence,api)&&filingEvidenceScope(api)!==filingEvidenceScope(previous.evidence),'FILING_PAYMENT_LINK_CONFLICT','该笔或该税种该期已有关联独立官方证明的银行付款，请先核对，不能重复登记 API 税款流水。');}
  if(previous&&t.filingId){const filing=state.filings.find(item=>item.id===t.filingId);requireValue(!filing||!evidenceMatchesPayment(state,previous.evidence,filing)&&filing.id!==previous.filing.id&&filing.calculation.endDate!==periodRange(previous.evidence.period).endDate,'FILING_PAYMENT_LINK_CONFLICT','该期已有按独立证明登记的税款流水，不能再登记整份申报的合计付款。');}
 }
}

export function applyAction(previous:PlatformState,action:PlatformAction,context:ActionContext={}):PlatformState {
 const state=structuredClone(previous),at=context.at??new Date().toISOString(),actor=context.actor||state.profile.operatorName||'本机操作员';let financial=false,entityId='',detail='';
 switch(action.type){
  case 'record_api_tax_result': {
   const record:ApiTaxRecord={...structuredClone(action.record),syncedAt:at};
   requireValue(!record.cancelledAt&&!record.cancellationReference&&!record.cancellationAttachmentIds?.length,'API_CANCELLATION_SEPARATE_ACTION','正式作废须通过独立动作核验，不能夹带在申报成功状态同步中。');
   requireValue((record.refundedMinor??0)===0&&!record.refundReference&&!record.refundAttachmentIds?.length&&!record.refunds?.length,'API_REFUND_SEPARATE_ACTION','退款必须通过独立退款事实登记动作核验，不能夹带在申报状态同步中。');validateApiTaxRecord(state,record);
   const existing=(state.apiTaxRecords??[]).find(r=>r.jobId===record.jobId);
   requireValue(existing?.cancelledAt||!(state.apiTaxRecords??[]).some(r=>r.jobId!==record.jobId&&r.taxKind===record.taxKind&&r.period===record.period&&!r.cancelledAt),'API_DUPLICATE_TAX_PERIOD','同一税种及所属期已有API申报回执；更正须保留原申报并经对应流程核实，不能新增重复实缴。');
   if(existing){
    requireValue(existing.sourceBookId===record.sourceBookId&&existing.sourceFilingId===record.sourceFilingId&&existing.sourceFinancialRevision===record.sourceFinancialRevision&&existing.taxpayerId===record.taxpayerId&&existing.taxKind===record.taxKind&&existing.period===record.period,'API_TAX_RECORD_IMMUTABLE','已同步API回执的主体、税种、所属期及来源不能替换。');
    if(existing.paymentStatus==='paid')requireValue(record.paymentStatus==='paid'&&(existing.paidMinor===null||record.paidMinor===existing.paidMinor),'API_PAYMENT_REGRESSION','已确认实缴状态或金额不可被后续不一致反馈覆盖，请核查更正或退税。');
    if(existing.paymentStatus==='not_required')requireValue(record.paymentStatus==='not_required','API_PAYMENT_REGRESSION','明确无需缴款的历史回执发生变化，请通过更正流程核查。');
    if(existing.status==='archived')requireValue(record.status==='archived','API_STATUS_REGRESSION','已归档回执不能被较旧的状态覆盖。');
    record.receiptAttachmentIds=[...new Set([...existing.receiptAttachmentIds,...record.receiptAttachmentIds])];record.paymentAttachmentIds=[...new Set([...existing.paymentAttachmentIds,...record.paymentAttachmentIds])];
    record.refundedMinor=existing.refundedMinor??0;record.refundReference=existing.refundReference??'';record.refundAttachmentIds=[...(existing.refundAttachmentIds??[])];record.refunds=structuredClone(existing.refunds??[]);record.cancelledAt=existing.cancelledAt??'';record.cancellationReference=existing.cancellationReference??'';record.cancellationAttachmentIds=[...(existing.cancellationAttachmentIds??[])];
   }
   state.apiTaxRecords=[...(state.apiTaxRecords??[]).filter(r=>r.jobId!==record.jobId),record];
   financial=record.taxKind==='pit_business_a'&&record.paymentStatus==='paid'&&(!existing||existing.paymentStatus!=='paid'||existing.paidMinor!==record.paidMinor);
   entityId=record.jobId;detail=`同步 ${record.period} ${record.taxKind} ${record.resultSource==='official_manual'?'人工核验官方凭证':'服务商真实反馈'}；仅记录该税种，未修改合计底稿或生成银行流水`;break;
  }
  case 'record_api_tax_cancellation': {
   const record=(state.apiTaxRecords??[]).find(r=>r.jobId===action.jobId);
   requireValue(record&&record.environment==='production'&&!state.demo,'API_CANCELLATION_SOURCE','正式作废事实应关联已经同步到本账本的生产环境申报回执。');
   requireValue(typeof action.reference==='string'&&action.reference.trim().length>=3&&typeof action.reason==='string'&&action.reason.trim().length>=4,'API_CANCELLATION_REASON','请填写真实作废办理编号和完整核验说明。');
   attachmentsExist(state,action.attachmentIds);requireValue(action.attachmentIds.length>0&&action.attachmentIds.every(id=>state.attachments.find(a=>a.id===id)!.size>0),'API_CANCELLATION_EVIDENCE','正式作废须上传非空税局办理凭证，不能只取消本地记录。');
   if(record.cancelledAt)requireValue(record.cancellationReference===action.reference.trim(),'API_CANCELLATION_IMMUTABLE','已登记的正式作废编号不能直接替换。');
   financial=!record.cancelledAt;record.cancelledAt=record.cancelledAt||at;record.cancellationReference=action.reference.trim();record.cancellationAttachmentIds=[...new Set([...(record.cancellationAttachmentIds??[]),...action.attachmentIds])];
   entityId=record.jobId;detail=`人工核验正式作废 ${action.reference.trim()}：${action.reason.trim()}。保留原申报、实缴、退款与银行事实，未调用作废接口或冲销账务。`;break;
  }
  case 'record_api_tax_refund': {
   const record=(state.apiTaxRecords??[]).find(r=>r.jobId===action.jobId);
   requireValue(record&&record.environment==='production'&&!state.demo&&record.paymentStatus==='paid'&&record.paidMinor!==null,'API_REFUND_SOURCE','退款登记必须关联具有明确实缴本金的生产环境缴款回执。');
   assertMinor(action.refundedMinor,'累计退回税款本金');
   requireValue(action.refundedMinor>=(record.refundedMinor??0)&&action.refundedMinor<=record.paidMinor,'API_REFUND_AMOUNT','累计退款本金不能减少，也不能超过已核实的实缴税款本金。');
   requireValue(typeof action.reference==='string'&&action.reference.trim().length>=3&&typeof action.reason==='string'&&action.reason.trim().length>=4,'API_REFUND_REASON','请填写正式退款办理编号和完整核验说明。');
   attachmentsExist(state,action.attachmentIds);requireValue(action.attachmentIds.length>0&&action.attachmentIds.every(id=>state.attachments.find(a=>a.id===id)!.size>0),'API_REFUND_EVIDENCE','请上传非空正式退款凭证后登记实际退回本金。');
   requireValue(!(state.apiTaxRecords??[]).some(r=>r.jobId!==record.jobId&&(r.refundReference===action.reference.trim()||r.refunds?.some(item=>item.reference===action.reference.trim()))&&(r.refundedMinor??0)>0),'DUPLICATE_API_REFUND','该退款办理编号已用于其他申报，请先核对逐笔本金分配，不能重复登记。');
   record.refunds=[...(record.refunds??[]),{reference:action.reference.trim(),cumulativeMinor:action.refundedMinor,incrementMinor:action.refundedMinor-(record.refundedMinor??0),attachmentIds:[...action.attachmentIds],reason:action.reason.trim(),at}];
   financial=(record.refundedMinor??0)!==action.refundedMinor;record.refundedMinor=action.refundedMinor;record.refundReference=action.reference.trim();record.refundAttachmentIds=[...new Set([...(record.refundAttachmentIds??[]),...action.attachmentIds])];
   entityId=record.jobId;detail=`核验API税款累计退回本金 ${action.refundedMinor} 分，办理编号 ${action.reference.trim()}：${action.reason.trim()}。保留原实缴事实，未自动生成银行收款或冲回分录。`;break;
  }
  case 'generate_annual_report': {
   requireValue(Number.isInteger(action.year)&&action.year>=2000&&action.year<=2100,'INVALID_YEAR','请选择有效的工商年报年度。');const year=String(action.year),report=deriveReport(state,year);
   const operatingRevenue=state.vouchers.filter(v=>v.status==='posted'&&inPeriod(v.date,year)&&v.sourceType!=='closing'&&!(v.sourceType==='reversal'&&state.vouchers.find(o=>o.id===v.reversalOf)?.sourceType==='closing')).flatMap(v=>v.lines).filter(l=>['5001','5051'].includes(l.accountCode)).reduce((sum,l)=>sum+l.creditMinor-l.debitMinor,0);
   const taxPaid=state.transactions.filter(t=>t.kind==='tax_payment'&&inPeriod(t.date,year)&&state.vouchers.some(v=>v.sourceType==='transaction'&&v.sourceId===t.id&&v.status==='posted')).reduce((sum,t)=>sum+t.amountMinor,0);
   const p=state.profile;const annual:AnnualBusinessReport={id:uid(),year:action.year,status:'draft',sourceRevision:state.financialRevision,snapshot:{profile:{name:p.name,creditCode:p.creditCode,operatorName:p.operatorName,phone:p.phone,address:p.address},revenueMinor:operatingRevenue,expenseMinor:report.expenseMinor,profitMinor:report.profitMinor,assetsMinor:report.assetsMinor,liabilitiesMinor:report.liabilitiesMinor,taxPaidMinor:taxPaid},reference:'',receiptAttachmentIds:[],employees:0,websites:[],notes:'年度经营数据为已过账账簿摘要；实际公示字段和口径需在国家企业信用信息公示系统核对。',createdAt:at,preparedAt:'',submittedAt:'',archivedAt:'',dueDate:`${action.year+1}-06-30`};state.annualReports.push(annual);entityId=annual.id;detail=`整理 ${year} 工商年报资料，未向市场监管部门提交`;break;
  }
  case 'prepare_annual_report': {
   const a=byId(state.annualReports,action.id,'工商年报');requireValue(a.status==='draft','ANNUAL_TRANSITION','仅年报草稿可以复核资料。');requireValue(a.sourceRevision===state.financialRevision,'ANNUAL_STALE','账务或主体信息已变更，请重新生成年度经营资料。');requireValue(`${a.year}-12-31`<at.slice(0,10),'ANNUAL_PERIOD_NOT_ENDED','本年度尚未结束，次年1月1日起办理上一年度年报。');requireValue(a.snapshot.profile.name&&a.snapshot.profile.creditCode,'ANNUAL_PROFILE_INCOMPLETE','请补齐主体名称和统一社会信用代码。');
   requireValue(state.profile.accountingStart<=`${a.year}-01`||(state.profile.registrationDate&&state.profile.registrationDate.slice(0,4)===String(a.year)&&state.profile.accountingStart<=state.profile.registrationDate.slice(0,7)),'ANNUAL_BOOK_START_GAP','账套未完整覆盖本年经营期间，请补齐年初或登记至启用月份的数据。');
   const checks=checkPeriod(state,String(a.year)).filter(x=>x.severity==='error');requireValue(!checks.length,'ANNUAL_BOOKS_INCOMPLETE',`请先完成年度账务：${checks.slice(0,3).map(x=>x.title).join('、')}`);
   if(state.legacyMigration)requireValue(state.legacyMigration.reviewedAt,'MIGRATION_NOT_REVIEWED','请先核对旧版迁移资料。');
   const employees=action.employees??a.employees,websites=action.websites??a.websites;requireValue(Number.isInteger(employees)&&employees>=0&&employees<=100000,'INVALID_EMPLOYEES','从业人数须为有效非负整数。');requireValue(Array.isArray(websites)&&websites.length<=100&&websites.every(url=>/^https?:\/\/[^\s]+$/i.test(url)),'INVALID_WEBSITES','网站或网店地址应为 http/https 链接。');a.employees=employees;a.websites=[...websites];a.notes=action.notes??a.notes;a.status='prepared';a.preparedAt=at;entityId=a.id;detail='人工复核工商年报经营资料，不代替官方填报';break;
  }
  case 'submit_annual_report': {
   const a=byId(state.annualReports,action.id,'工商年报');requireValue(a.status==='prepared','ANNUAL_TRANSITION','请先整理并复核年报资料。');requireValue(a.sourceRevision===state.financialRevision,'ANNUAL_STALE','年报资料已过期，请重新生成并核对。');requireValue(`${a.year}-12-31`<at.slice(0,10),'ANNUAL_PERIOD_NOT_ENDED','应在报告年度结束后办理。');requireValue(action.reference.trim().length>=3&&action.receiptAttachmentIds.length>0,'ANNUAL_RECEIPT_REQUIRED','请填写官方年报记录编号并上传提交回执。');attachmentsExist(state,action.receiptAttachmentIds);requireValue(!state.annualReports.some(r=>r.id!==a.id&&r.reference===action.reference.trim()),'DUPLICATE_ANNUAL_RECEIPT','该年报回执已登记。');a.reference=action.reference.trim();a.receiptAttachmentIds=[...action.receiptAttachmentIds];a.status='submitted';a.submittedAt=at;entityId=a.id;detail='登记已在国家企业信用信息公示系统完成的年报及回执';break;
  }
  case 'archive_annual_report': {const a=byId(state.annualReports,action.id,'工商年报');requireValue(a.status==='submitted','ANNUAL_TRANSITION','取得官方年报回执后才能归档。');a.status='archived';a.archivedAt=at;entityId=a.id;detail='工商年报资料与官方回执归档';break;}
  case 'acknowledge_migration': {requireValue(state.legacyMigration,'NO_MIGRATION','当前账套没有迁移记录。');state.legacyMigration.reviewedAt=at;financial=true;detail='用户确认已完成旧版资料与凭证人工复核';break;}
  case 'import_transactions': {requireValue(action.transactions.length>0&&action.transactions.length<=10000,'IMPORT_SIZE','每批导入 1 至 10000 条流水。');let batch=state;for(const transaction of action.transactions)batch=applyAction(batch,{type:'save_transaction',transaction},context);Object.assign(state,batch);financial=true;detail=`原子导入 ${action.transactions.length} 条流水`;break;}
  case 'generate_tax_adjustment': {const c=action.kind==='annual_pit'?calculateAnnualPit(state,action.period):calculateTax(state,action.period);requireValue(c.endDate<at.slice(0,10),'TAX_PERIOD_NOT_ENDED','本期尚未结束，可预估税额；期满后再生成税费结算凭证。');requireValue(c.blockers.every(b=>b.code==='TAX_ADJUSTMENT_REQUIRED'),'TAX_ADJUSTMENT_BLOCKED','请先处理主体、征收方式、账务完整性或特殊业务阻断项，不能按不适用的规则生成税费凭证。');requireValue(c.adjustmentRequired,'NO_TAX_ADJUSTMENT','本期没有待生成的税费调整。');openDate(state,c.endDate);requireValue(!state.vouchers.some(v=>v.sourceType==='tax_adjustment'&&v.sourceId===action.period&&v.status!=='posted'),'TAX_ADJUSTMENT_EXISTS','本期已有税费调整凭证；请先审核过账。若源数据更正，请冲销原计提后重建。');const v=draftVoucher(state,{date:c.endDate,summary:`${action.period} 税费计提及减免确认`,sourceType:'tax_adjustment',sourceId:action.period,lines:c.adjustmentLines},at);state.vouchers.push(v);entityId=v.id;financial=true;detail='生成税费调整草稿，审核过账后重新生成申报底稿';break;}
  case 'save_profile': {
   const p={...state.profile,...action.profile};requireValue(['individual_business','company','natural_person'].includes(p.entityType),'INVALID_ENTITY','经营主体类型不正确。');requireValue(['small_scale','general'].includes(p.taxpayerType),'INVALID_TAXPAYER','纳税人类型不正确。');requireValue(['monthly','quarterly'].includes(p.taxPeriod),'INVALID_TAX_PERIOD','申报周期不正确。');
   requireValue(/^\d{4}-(0[1-9]|1[0-2])$/.test(p.accountingStart),'INVALID_START','账套启用月份格式不正确。');
   if(p.accountingStart!==state.profile.accountingStart)requireValue(!state.vouchers.some(v=>v.date.slice(0,7)<p.accountingStart)&&!state.transactions.some(t=>t.date.slice(0,7)<p.accountingStart)&&!state.invoices.some(i=>i.date.slice(0,7)<p.accountingStart||i.recognitionDate.slice(0,7)<p.accountingStart),'START_AFTER_DATA','启用月份不能晚于已有业务数据。');
   requireValue([0.07,0.05,0.01].includes(p.cityTaxRate),'INVALID_CITY_TAX','城建税税率须为 7%、5% 或 1%。');
   requireValue(['unconfirmed','comprehensive','business'].includes(p.ownerDeductionElection),'INVALID_DEDUCTION','请选择费用扣除归属。');
   requireValue(Number.isInteger(p.taxAdjustmentYear)&&p.taxAdjustmentYear>=2000&&p.taxAdjustmentYear<=2100,'INVALID_ADJUSTMENT_YEAR','请填写经营所得调整、扣除与预缴对应的纳税年度。');
   if(p.annualOwnerDeductionMinor!==null){assertMinor(p.annualOwnerDeductionMinor,'年度基本费用扣除');requireValue(p.annualOwnerDeductionMinor<=6_000_000,'ANNUAL_DEDUCTION_LIMIT','年度基本费用扣除不能超过6万元。');}assertMinor(p.pitAdjustmentMinor,'纳税调整',true);for(const amount of [p.pitOtherDeductionMinor,p.pitOtherReliefMinor,p.pitPrepaidMinor])assertMinor(amount);
   dateText(p.registrationDate);if(p.creditCode)requireValue(/^[0-9A-Z]{18}$/.test(p.creditCode),'INVALID_CREDIT_CODE','统一社会信用代码应为 18 位大写字母或数字。');
   requireValue(['accounting','assessment','fixed_quota','unconfirmed'].includes(p.collectionMethod),'INVALID_COLLECTION_METHOD','请选择正确征收方式。');
   if(p.taxIdentityConfirmed)requireValue(p.name.trim()&&p.creditCode,'TAX_PROFILE_INCOMPLETE','确认税务身份前请填写主体名称和统一社会信用代码。');state.profile=p;financial=true;detail='更新主体与税务设置';break;
  }
  case 'save_contract': {
   const old=action.contract.id?byId(state.contracts,action.contract.id,'合同'):undefined;

   const c:Contract={id:uid(),number:'',title:'',customer:'',amountMinor:0,status:'draft',signedDate:'',startDate:'',endDate:'',dueDate:'',description:'',acceptanceCriteria:'',attachmentIds:[],stampCategory:'unconfirmed',stampBaseMinor:0,stampBasisNote:'',createdAt:at,updatedAt:at,...old,...(action.contract as Partial<Contract>)};
   c.id=old?.id??uid();c.updatedAt=at;c.status=old?.status??'draft';
   if(old&&old.status!=='draft'){const protectedKeys:(keyof Contract)[]=['number','title','customer','amountMinor','signedDate','startDate','endDate','description','acceptanceCriteria'];requireValue(protectedKeys.every(k=>c[k]===old[k]),'CONTRACT_LOCKED','已签署合同的金额和条款不能直接改动；可以补充税目、附件和回款日期。');requireValue(old.attachmentIds.every(id=>c.attachmentIds.includes(id)),'SIGNED_ATTACHMENT_LOCKED','已签署合同原附件应保留，可追加补充材料。');if(c.stampCategory!==old.stampCategory||c.stampBaseMinor!==old.stampBaseMinor)openDate(state,c.signedDate);}requireValue(c.title.trim()&&c.customer.trim(),'CONTRACT_REQUIRED','请填写合同名称和客户。');assertMinor(c.amountMinor,'合同金额');requireValue(c.amountMinor>0,'CONTRACT_AMOUNT','合同金额必须大于零。');assertMinor(c.stampBaseMinor,'印花税计税依据');requireValue(c.stampBaseMinor<=c.amountMinor,'STAMP_BASE_EXCEEDS','印花税计税依据不能超过合同金额。');requireValue(['unconfirmed','technical','sale','not_listed','other'].includes(c.stampCategory),'INVALID_STAMP_CATEGORY','请选择有效印花税税目。');
   for(const d of [c.signedDate,c.startDate,c.endDate,c.dueDate])dateText(d);if(c.startDate&&c.endDate)requireValue(c.endDate>=c.startDate,'CONTRACT_DATES','结束日期不能早于开始日期。');
   if(c.number)requireValue(!state.contracts.some(x=>x.id!==c.id&&x.number===c.number),'DUPLICATE_CONTRACT','合同编号已存在。');attachmentsExist(state,c.attachmentIds);
   if(old)state.contracts=state.contracts.map(x=>x.id===c.id?c:x);else state.contracts.push(c);entityId=c.id;financial=true;detail=c.title;break;
  }
  case 'set_contract_status': {
   const c=byId(state.contracts,action.id,'合同');const allowed:Record<Contract['status'],Contract['status'][]>= {draft:['signed','cancelled'],signed:['active','cancelled'],active:['accepted','cancelled'],accepted:['closed'],closed:[],cancelled:[]};
   requireValue(allowed[c.status].includes(action.status),'CONTRACT_TRANSITION','合同不能跳过签署、履约、验收流程。');
   if(action.status==='signed')requireValue(c.signedDate&&validDate(c.signedDate),'SIGN_DATE_REQUIRED','签署合同前请在草稿中填写签署日期。');
   if(action.status==='closed')requireValue(contractReceived(state,c)>=c.amountMinor,'CONTRACT_UNPAID','合同仍有未收款，请完成回款后关闭。');
   if(action.status==='cancelled')requireValue(!state.transactions.some(t=>t.contractId===c.id)&&!state.invoices.some(i=>i.contractId===c.id&&i.status==='confirmed'),'CONTRACT_HAS_BUSINESS','合同已有收付款或有效发票，请先处理退款/红冲并保留履约记录。');
   c.status=action.status;c.updatedAt=at;entityId=c.id;financial=true;detail=`合同状态更新为 ${action.status}`;break;
  }
  case 'save_invoice': {
   const old=action.invoice.id?byId(state.invoices,action.invoice.id,'发票'):undefined;if(old){requireValue(old.status==='draft','INVOICE_LOCKED','已确认发票不可直接修改，请录入红字发票更正。');openDate(state,old.date);openDate(state,old.recognitionDate);unlockSource(state,'invoice',old.id);}
   const i:Invoice={id:uid(),number:'',code:'',date:'',recognitionDate:action.invoice.date,direction:'sales',kind:'normal',counterparty:'',taxNo:'',netMinor:0,taxMinor:0,grossMinor:0,taxTreatment:'standard_1',exemptionReason:'',status:'draft',verification:'pending',verificationNote:'',contractId:'',redOf:'',replacesUnbilledTransactionId:'',attachmentIds:[],notes:'',recognizeRevenue:true,purchaseAccountCode:'',createdAt:at,updatedAt:at,...old,...(action.invoice as Partial<Invoice>)};
   i.id=old?.id??uid();i.status='draft';i.verification=old?.verification??'pending';i.verificationNote=old?.verificationNote??'';i.updatedAt=at;
   const checkedFields:(keyof Invoice)[]=['number','code','date','recognitionDate','direction','kind','counterparty','taxNo','netMinor','taxMinor','grossMinor','taxTreatment'];
   if(old&&checkedFields.some(key=>i[key]!==old[key]))resetInvoiceVerification(i,old);
   validateInvoice(state,i);if(old)state.invoices=state.invoices.map(x=>x.id===i.id?i:x);else state.invoices.push(i);entityId=i.id;financial=true;detail=`保存发票 ${i.number}`;break;
  }
  case 'correct_invoice_date': {
   const i=byId(state.invoices,action.id,'发票');
   requireValue(i.status==='confirmed','INVOICE_TRANSITION','只有已确认发票需要此更正流程，草稿请直接编辑。');
   requireValue(action.reason.trim().length>=4,'REASON_REQUIRED','请填写至少 4 个字的日期更正原因。');
   const date=action.date.trim(),recognitionDate=action.recognitionDate.trim();
   requireValue(date!==i.date||recognitionDate!==i.recognitionDate,'NO_CHANGE','开票日期或确认日期没有变化，请修改后再保存。');
   openDate(state,i.date);openDate(state,i.recognitionDate);openDate(state,date);openDate(state,recognitionDate);
   const corrected={...i,date,recognitionDate};validateInvoice(state,corrected);
   const previousDate=i.date,previousRecognitionDate=i.recognitionDate;
   unlockSource(state,'invoice',i.id);
   resetInvoiceVerification(corrected,i);Object.assign(i,corrected);
   i.status='draft';i.verification='pending';i.updatedAt=at;
   i.notes=[i.notes,`日期更正：${previousDate}→${date}，确认日期：${previousRecognitionDate}→${recognitionDate}。原因：${action.reason.trim()}`].filter(Boolean).join('\n');
   entityId=i.id;financial=true;detail=`更正开票日期 ${previousDate}→${date}，确认日期 ${previousRecognitionDate}→${recognitionDate}；退回草稿并待重新核验。${action.reason.trim()}`;break;
  }
  case 'confirm_invoice': {
   const i=byId(state.invoices,action.id,'发票');requireValue(i.status==='draft','INVOICE_TRANSITION','只有草稿发票可以确认。');validateInvoice(state,i);if(i.direction==='purchase')requireValue(['1123','1405','1601','5401','5601','5602','5603'].includes(i.purchaseAccountCode),'PURCHASE_ACCOUNT_REQUIRED','请先确认进项采购科目，避免将资产或预付误计费用。');requireValue(i.verification!=='rejected','INVOICE_REJECTED','查验异常发票不能确认入账。');i.status='confirmed';i.updatedAt=at;entityId=i.id;financial=true;detail=`确认发票 ${i.number}`;break;
  }
  case 'void_invoice': {
   const i=byId(state.invoices,action.id,'发票');openDate(state,i.date);openDate(state,i.recognitionDate);requireValue(i.status==='draft','INVOICE_VOID','本地只能取消未确认草稿，正式发票请使用税务系统红冲并归档结果。');requireValue(action.reason.trim().length>=2,'REASON_REQUIRED','请填写取消原因。');validateInvoiceLinks(state,{...i,status:'void'});unlockSource(state,'invoice',i.id);i.status='void';i.notes=`${i.notes}\n取消原因：${action.reason}`.trim();i.updatedAt=at;financial=true;entityId=i.id;detail=action.reason;break;
  }
  case 'delete_invoice': {
   const i=byId(state.invoices,action.id,'发票');requireValue(action.reason.trim().length>=4,'REASON_REQUIRED','请填写至少 4 个字的本地删除原因。');assertInvoiceRemovalAllowed(state,i);unlockSource(state,'invoice',i.id);
   i.status='void';i.deletedAt=at;i.deletionReason=action.reason.trim();i.updatedAt=at;entityId=i.id;financial=true;detail=`发票 ${i.number} 移入本地回收站，保留原字段和附件，不代表税局作废。原因：${i.deletionReason}`;break;
  }
  case 'restore_invoice': {
   const i=byId(state.invoices,action.id,'发票');requireValue(i.deletedAt&&i.status==='void','INVOICE_NOT_DELETED','该发票不在本地回收站。');openDate(state,i.date);openDate(state,i.recognitionDate);assertUnfiledDates(state,[i.date,i.recognitionDate]);
   const restored={...i,status:'draft' as const};delete restored.deletedAt;delete restored.deletionReason;validateInvoice(state,restored);resetInvoiceVerification(restored,i);restored.updatedAt=at;
   restored.notes=[restored.notes,`从本地回收站恢复为草稿。原删除原因：${i.deletionReason}`].filter(Boolean).join('\n');Object.assign(i,restored);delete i.deletedAt;delete i.deletionReason;entityId=i.id;financial=true;detail=`恢复发票 ${i.number} 为草稿，待重新核验和确认。`;break;
  }
  case 'verify_invoice': {
   const i=byId(state.invoices,action.id,'发票');requireValue(['pending','verified','rejected'].includes(action.verification),'INVALID_VERIFICATION','查验状态不正确。');requireValue(action.note.trim().length>=2,'VERIFICATION_EVIDENCE','请记录人工查验来源、时间或结果编号。');i.verification=action.verification;i.verificationNote=action.note.trim();i.updatedAt=at;financial=true;entityId=i.id;detail='保存人工核验记录；本软件未自动连接税务查验平台';break;
  }
  case 'save_transaction': {
   const old=action.transaction.id?byId(state.transactions,action.transaction.id,'流水'):undefined;if(old){openDate(state,old.date);unlockSource(state,'transaction',old.id);}
   const t:Transaction={id:uid(),date:'',kind:'business_income',amountMinor:0,counterparty:'',description:'',category:'',bankReference:'',invoiceId:'',contractId:'',filingId:'',apiJobId:'',filingEvidenceId:'',taxTreatment:'standard_1',exemptionReason:'',attachmentIds:[],reconciled:false,createdAt:at,updatedAt:at,...old,...(action.transaction as Partial<Transaction>)};
   t.id=old?.id??uid();openDate(state,t.date);assertMinor(t.amountMinor,'收付款金额');requireValue(t.amountMinor>0,'TRANSACTION_AMOUNT','收付款金额必须大于零。');requireValue(TRANSACTION_KINDS.some(x=>x.value===t.kind),'INVALID_TRANSACTION_KIND','请选择有效收付款类型。');requireValue(t.counterparty.trim(),'TRANSACTION_COUNTERPARTY','请填写交易对方。');
   if(t.bankReference)requireValue(!state.transactions.some(x=>x.id!==t.id&&x.bankReference===t.bankReference),'DUPLICATE_BANK_REFERENCE','该银行交易流水号已存在。');
    validateBankInterestTransaction(t);validateApiTaxPaymentLink(state,t);validateFilingEvidencePaymentLink(state,t);
   if(t.filingId){requireValue(t.kind==='tax_payment','TAX_PAYMENT_KIND','只有税款付款可以关联缴款申报。');const f=byId(state.filings,t.filingId,'缴款申报');requireValue(['paid','archived'].includes(f.status)&&f.paidMinor>0,'FILING_NOT_PAID','请先登记官方实际缴款结果，再关联税款流水。');requireValue(t.amountMinor===f.paidMinor,'TAX_PAYMENT_AMOUNT','关联税款流水金额必须等于官方缴款登记金额。');requireValue(!state.transactions.some(x=>x.id!==t.id&&x.filingId===f.id),'DUPLICATE_FILING_PAYMENT','该申报已关联税款流水，不能重复冲减应交税费。');requireValue(!state.transactions.some(x=>x.id!==t.id&&x.apiJobId&&(state.apiTaxRecords??[]).some(r=>r.jobId===x.apiJobId&&(r.sourceFilingId===f.id||r.period===f.period||r.externalReference===f.externalReference))),'DUPLICATE_API_TAX_PAYMENT','该申报期间已有按API税种关联的税款流水，不能再录入整份合计缴款。');}
   if(t.contractId)byId(state.contracts,t.contractId,'合同');
   if(t.invoiceId){const i=byId(state.invoices,t.invoiceId,'发票');requireValue(!i.replacesUnbilledTransactionId,'ALREADY_SETTLED','该发票为已收款业务的补开发票，不应再次登记收款。');requireValue(i.status==='confirmed','INVOICE_UNCONFIRMED','请先确认发票，再关联收付款。');requireValue((i.direction==='sales'&&['business_income','customer_refund'].includes(t.kind))||(i.direction==='purchase'&&['business_expense','supplier_refund'].includes(t.kind)),'INVOICE_DIRECTION','收付款方向与发票方向不一致。');requireValue(!!i.redOf===['customer_refund','supplier_refund'].includes(t.kind),'REFUND_INVOICE','退款请关联红字发票；普通收付款请关联蓝字发票。');const allocated=state.transactions.filter(x=>x.id!==t.id&&x.invoiceId===t.invoiceId).reduce((s,x)=>s+x.amountMinor,0);requireValue(allocated+t.amountMinor<=i.grossMinor,'OVER_ALLOCATION','累计核销金额不能超过发票价税合计。');if(t.contractId&&i.contractId)requireValue(t.contractId===i.contractId,'CONTRACT_MISMATCH','流水和发票不能关联不同合同。');if(!t.contractId)t.contractId=i.contractId;}
   if(t.taxTreatment==='exempt'&&t.kind==='business_income'&&!t.invoiceId)requireValue(t.exemptionReason.trim(),'EXEMPT_REASON','未开票免税收入需要填写适用依据。');attachmentsExist(state,t.attachmentIds);t.updatedAt=at;if(old)state.transactions=state.transactions.map(x=>x.id===t.id?t:x);else state.transactions.push(t);entityId=t.id;financial=true;detail=`录入${transactionDirection(t.kind)==='in'?'收款':'付款'} · ${t.counterparty}`;break;
  }
  case 'delete_transaction':{const t=byId(state.transactions,action.id,'流水');openDate(state,t.date);unlockSource(state,'transaction',t.id);state.transactions=state.transactions.filter(x=>x.id!==t.id);entityId=t.id;financial=true;detail='删除未审核流水';break;}
  case 'reconcile_transaction':{const t=byId(state.transactions,action.id,'流水');openDate(state,t.date);t.reconciled=action.reconciled;t.updatedAt=at;entityId=t.id;financial=true;detail=action.reconciled?'已对照银行流水人工核对':'撤销流水核对';break;}
  case 'link_transaction_invoice': {
   const t=byId(state.transactions,action.id,'流水'),i=validateSettlementTarget(state,t,action.invoiceId);requireValue(action.reason.trim().length>=4,'REASON_REQUIRED','请填写至少 4 个字的关联核对说明。');
   requireValue(!state.vouchers.some(v=>v.sourceType==='settlement_adjustment'&&v.sourceId===t.id&&!isReversed(state,v)),'SETTLEMENT_EXISTS','该流水已有待完成或有效的关联更正，请先处理原更正凭证。');
   const original=state.vouchers.find(v=>v.sourceType==='transaction'&&v.sourceId===t.id);
   if(!original||original.status==='draft'){
    openDate(state,t.date);assertUnfiledDates(state,[t.date,i.date,i.recognitionDate]);
    const updated=applyAction(state,{type:'save_transaction',transaction:{...t,invoiceId:i.id,contractId:t.contractId||i.contractId}},context);Object.assign(state,updated);
    entityId=t.id;financial=true;detail=`补关联发票 ${i.number}，撤回原未审核流水凭证，重新生成时仅核销往来。${action.reason.trim()}`;break;
   }
   requireValue(original.status==='posted','SOURCE_LOCKED','原流水凭证已审核但尚未过账，请先到凭证与账簿撤回审核，再补关联发票。');
   const lines=settlementCorrectionLines(state,t,i,original,action.date);
   const correction=draftVoucher(state,{date:action.date,summary:`收付款补关联发票 ${i.number}：${action.reason.trim()}`,sourceType:'settlement_adjustment',sourceId:t.id,lines},at);
   correction.settlementInvoiceId=i.id;correction.settlementOriginalVoucherId=original.id;correction.settlementPreviousInvoiceId=t.invoiceId;correction.attachmentIds=[...new Set([...t.attachmentIds,...i.attachmentIds])];
   state.vouchers.push(correction);entityId=correction.id;financial=true;detail=`保留原凭证 ${original.number}，生成不影响银行余额的往来更正草稿；审核过账时才更新发票关联。${action.reason.trim()}`;break;
  }
  case 'generate_vouchers': {
   const {startDate,endDate}=periodRange(action.period);requireValue(startDate.slice(0,7)===endDate.slice(0,7),'MONTH_REQUIRED','凭证按月份生成。');openDate(state,startDate);
   for(const i of state.invoices.filter(i=>i.status==='confirmed'&&!i.replacesUnbilledTransactionId&&inPeriod(i.recognitionDate,action.period))){if(state.vouchers.some(v=>v.sourceType==='invoice'&&v.sourceId===i.id))continue;const v=draftVoucher(state,{date:i.recognitionDate,summary:`${i.redOf?'红字 ':''}${i.direction==='sales'?'销售':'采购'}发票 ${i.number}`,sourceType:'invoice',sourceId:i.id,lines:invoiceLines(i)},at);v.attachmentIds=[...i.attachmentIds];state.vouchers.push(v);}
   for(const t of state.transactions.filter(t=>inPeriod(t.date,action.period))){requireValue(t.kind!=='unclassified','UNCLASSIFIED_TRANSACTION','本期存在未分类往来，请先确认性质后生成凭证。');if(state.vouchers.some(v=>v.sourceType==='transaction'&&v.sourceId===t.id))continue;const v=draftVoucher(state,{date:t.date,summary:t.description||`${TRANSACTION_KINDS.find(k=>k.value===t.kind)!.label} · ${t.counterparty}`,sourceType:'transaction',sourceId:t.id,lines:transactionLines(t)},at);v.attachmentIds=[...new Set([...t.attachmentIds,...(evidencePaymentForTransaction(state,t)?.evidence.attachmentIds??[])])];state.vouchers.push(v);}
   financial=true;entityId=action.period;detail='按原始单据生成凭证草稿，重复执行不会重复生成';break;
  }
  case 'save_voucher':{
   const old=action.voucher.id?byId(state.vouchers,action.voucher.id,'凭证'):undefined;if(old)requireValue(old.status==='draft'&&old.sourceType==='manual','VOUCHER_LOCKED','仅手工凭证草稿可以修改。');openDate(state,action.voucher.date);validateLines(action.voucher.lines);requireValue(action.voucher.summary.trim(),'VOUCHER_SUMMARY','请填写凭证摘要。');
   const v=draftVoucher(state,{date:action.voucher.date,summary:action.voucher.summary,sourceType:'manual',sourceId:uid(),lines:action.voucher.lines},at);if(old){v.id=old.id;v.number=old.number;v.createdAt=old.createdAt;v.sourceId=old.sourceId;}v.attachmentIds=action.voucher.attachmentIds??old?.attachmentIds??[];attachmentsExist(state,v.attachmentIds);if(old)state.vouchers=state.vouchers.map(x=>x.id===v.id?v:x);else state.vouchers.push(v);financial=true;entityId=v.id;detail='保存手工凭证草稿';break;
  }
  case 'delete_voucher':{const v=byId(state.vouchers,action.id,'凭证');openDate(state,v.date);requireValue(v.status==='draft','VOUCHER_IMMUTABLE','已审核或过账凭证不能删除。');state.vouchers=state.vouchers.filter(x=>x.id!==v.id);financial=true;entityId=v.id;detail='删除凭证草稿';break;}
  case 'review_voucher':{const v=byId(state.vouchers,action.id,'凭证');openDate(state,v.date);requireValue(v.status==='draft','VOUCHER_TRANSITION','只有草稿凭证可以审核。');validateLines(v.lines);if(v.sourceType==='settlement_adjustment')validatePendingSettlement(state,v);settlementReversalTarget(state,v);v.status='reviewed';v.reviewedAt=at;v.updatedAt=at;financial=true;entityId=v.id;detail='审核凭证';break;}
  case 'unreview_voucher':{
   const v=byId(state.vouchers,action.id,'凭证');requireValue(v.status==='reviewed'&&!v.postedAt,'VOUCHER_TRANSITION','仅已审核但尚未过账的凭证可以撤回审核；已过账凭证请保留并创建冲销。');
   openDate(state,v.date);assertUnfiledDates(state,[v.date]);requireValue(action.reason.trim().length>=4,'REASON_REQUIRED','请填写至少 4 个字的撤回审核原因。');
   const previousReviewedAt=v.reviewedAt;v.status='draft';v.reviewedAt='';v.updatedAt=at;financial=true;entityId=v.id;detail=`撤回凭证 ${v.number} 的审核并退回草稿，原审核时间 ${previousReviewedAt}。原因：${action.reason.trim()}。分录、附件和原始单据保持不变。`;break;
  }
  case 'post_voucher':{const v=byId(state.vouchers,action.id,'凭证');openDate(state,v.date);requireValue(v.status==='reviewed','VOUCHER_NOT_REVIEWED','凭证须先审核再过账。');validateLines(v.lines);const settlement=v.sourceType==='settlement_adjustment'?validatePendingSettlement(state,v):undefined;const reversal=settlementReversalTarget(state,v);if(settlement){settlement.transaction.invoiceId=settlement.invoice.id;settlement.transaction.updatedAt=at;}if(reversal){reversal.transaction.invoiceId=reversal.invoiceId;reversal.transaction.updatedAt=at;}v.number=numberFor(state,v.period);v.status='posted';v.postedAt=at;v.updatedAt=at;financial=true;entityId=v.id;detail=`过账 ${v.number}；凭证内容已锁定${settlement?'；同步完成收付款发票关联，银行余额未变':reversal?'；已恢复更正前的收付款发票关联':''}`;break;}
  case 'reverse_voucher':{const original=byId(state.vouchers,action.id,'凭证');requireValue(!state.vouchers.some(v=>v.sourceType==='settlement_adjustment'&&v.settlementOriginalVoucherId===original.id&&!isReversed(state,v)),'SETTLEMENT_EXISTS','原流水已有有效或待完成的补关联更正，请先冲销已过账更正或删除未审核更正草稿，再处理原流水凭证。');requireValue(original.status==='posted'&&original.sourceType!=='closing','REVERSAL_SOURCE','仅已过账业务凭证可冲销；损益结转由期间流程处理。');openDate(state,action.date);requireValue(action.date>=original.date,'REVERSAL_DATE','冲销日期不能早于原凭证。');requireValue(action.reason.trim().length>=2,'REVERSAL_REASON','请填写冲销原因。');requireValue(!state.vouchers.some(v=>v.reversalOf===original.id),'ALREADY_REVERSED','该凭证已有冲销记录。');const v=draftVoucher(state,{date:action.date,summary:`冲销 ${original.number}：${action.reason}`,sourceType:'reversal',sourceId:original.id,lines:original.lines.map(l=>({...l,debitMinor:l.creditMinor,creditMinor:l.debitMinor}))},at);v.reversalOf=original.id;settlementReversalTarget(state,v);state.vouchers.push(v);financial=true;entityId=v.id;detail=action.reason;break;}
  case 'generate_filing':{const calc=action.kind==='annual_pit'?calculateAnnualPit(state,action.period):calculateTax(state,action.period);const f:Filing={id:uid(),period:action.period,kind:action.kind??'periodic',status:'draft',calculation:calc,sourceRevision:state.financialRevision,externalReference:'',receiptAttachmentIds:[],paymentReference:'',paymentAttachmentIds:[],paidMinor:0,notes:'',createdAt:at,reviewedAt:'',exportedAt:'',submittedAt:'',paidAt:'',archivedAt:''};state.filings.push(f);entityId=f.id;detail=`生成 ${action.period} 申报底稿，不代表官方申报`;break;}
  case 'record_filing_evidence':{const f=byId(state.filings,action.id,'申报底稿');const saved=recordFilingEvidence(state,f,action.evidence,at);financial=saved.financialImpact;entityId=saved.evidence.id;detail=saved.duplicate?'该官方证明已保存，未重复累计金额':`${saved.evidence.replacesEvidenceId?'追加补充 / 更正':'登记'} ${saved.evidence.period} ${saved.evidence.taxKind} ${saved.evidence.kind==='payment'?'实际缴款证明':'申报证明'}，编号类型 ${saved.evidence.referenceType}，${saved.evidence.scopeConfirmed?'已核对单一税种与属期':'材料范围待核实'}${saved.evidence.correctionReason?`；原因：${saved.evidence.correctionReason}`:''}；保留原件与原底稿，未修改整期申报状态或生成银行流水`;break;}
  case 'review_filing':{const f=filingFresh(state,action.id);requireValue(f.status==='draft','FILING_TRANSITION','只有草稿可以复核。');requireValue(f.calculation.endDate<at.slice(0,10),'PERIOD_NOT_ENDED','申报所属期间尚未结束，可预估和保存底稿，期满后再复核申报。');requireValue(f.calculation.eligible,'FILING_BLOCKED','请先处理底稿中的阻断项，再重新生成。');f.status='reviewed';f.reviewedAt=at;entityId=f.id;detail='人工复核申报底稿';break;}
  case 'export_filing':{const f=filingFresh(state,action.id);requireValue(['reviewed','exported'].includes(f.status),'FILING_NOT_REVIEWED','请先复核申报底稿。');f.status='exported';f.exportedAt=at;entityId=f.id;detail='申报资料已导出，等待在官方系统办理';break;}
  case 'submit_filing':{const f=byId(state.filings,action.id,'申报底稿');requireValue(!activeFilingEvidence(f).length,'FILING_EVIDENCE_SEPARATE','本底稿已登记分税种官方证明，请在原证明中补充申报结果，不能把单税种或缴款材料重复登记成整期已申报。');filingFresh(state,action.id);requireValue(f.status==='exported','FILING_TRANSITION','请先复核并导出本期申报底稿。');requireValue(action.externalReference.trim().length>=3,'OFFICIAL_REFERENCE_REQUIRED','请填写官方申报回执号。');requireValue(action.receiptAttachmentIds.length>0,'OFFICIAL_RECEIPT_REQUIRED','请上传官方申报回执后登记提交结果。');attachmentsExist(state,action.receiptAttachmentIds);requireValue(!state.filings.some(x=>x.id!==f.id&&x.externalReference===action.externalReference.trim()),'DUPLICATE_RECEIPT','该申报回执号已登记。');f.status='submitted';f.externalReference=action.externalReference.trim();f.receiptAttachmentIds=[...action.receiptAttachmentIds];f.submittedAt=action.submittedAt||at;entityId=f.id;detail='登记用户在官方系统完成的申报及回执';break;}
  case 'pay_filing':{const f=byId(state.filings,action.id,'申报底稿');requireValue(!activeFilingEvidence(f).length,'FILING_EVIDENCE_SEPARATE','本底稿已登记独立官方证明，请逐笔补充或更正缴款材料，不能再重复登记整期合计付款。');requireValue(f.status==='submitted','FILING_TRANSITION','请先登记官方申报回执。');assertMinor(action.paidMinor,'缴款金额');requireValue(action.paidMinor===f.calculation.totalDueMinor&&action.paidMinor>0,'PAYMENT_AMOUNT_MISMATCH','缴款金额须与本底稿应缴合计一致；官方金额有差异时请先更正底稿。');requireValue(action.paymentReference.trim().length>=3&&action.paymentAttachmentIds.length>0,'PAYMENT_EVIDENCE_REQUIRED','请填写缴款凭证号并上传缴款证据。');attachmentsExist(state,action.paymentAttachmentIds);requireValue(!state.filings.some(other=>other.id!==f.id&&other.paymentReference===action.paymentReference.trim()&&['paid','archived'].includes(other.status)),'DUPLICATE_TAX_PAYMENT','该缴款凭证号已用于其他申报。本平台按单份申报登记缴款，合并缴款请先核对每份实际明细，不能重复登记。');f.status='paid';f.paidMinor=action.paidMinor;f.paymentReference=action.paymentReference.trim();f.paymentAttachmentIds=[...action.paymentAttachmentIds];f.paidAt=at;entityId=f.id;detail='登记官方缴款结果；未发起资金扣款';break;}
  case 'archive_filing':{const f=byId(state.filings,action.id,'申报底稿');requireValue(!activeFilingEvidence(f).length,'FILING_EVIDENCE_SEPARATE','本底稿已采用分税种证明登记，请分别核对申报与缴款进度，不能由单份材料完成整期归档。');requireValue(f.status==='paid'||(f.status==='submitted'&&f.calculation.totalDueMinor===0),'FILING_NOT_COMPLETE','有应缴税额的申报须先登记缴款凭证；零税额申报可在取得回执后归档。');f.status='archived';f.archivedAt=at;entityId=f.id;detail='申报、回执和缴款证据归档';break;}
  case 'close_period': {
   requireValue(/^\d{4}-(0[1-9]|1[0-2])$/.test(action.period),'MONTH_REQUIRED','请按月份结账。');const range=periodRange(action.period);requireValue(range.endDate<at.slice(0,10),'PERIOD_NOT_ENDED','本月尚未结束，不能提前结账。');openDate(state,range.endDate);const problems=checkPeriod(state,action.period).filter(x=>x.severity==='error');requireValue(!problems.length,'CLOSE_BLOCKED',`结账前请处理：${problems.slice(0,3).map(x=>x.title).join('、')}`);
   const earlier=state.vouchers.filter(v=>v.date<range.startDate).map(v=>v.period);requireValue(earlier.every(p=>state.periods.some(x=>x.period===p&&x.status==='closed')),'EARLIER_PERIOD_OPEN','存在更早期间的凭证未结账，请按时间顺序处理。');
   const report=deriveReport(state,action.period),lines:VoucherLine[]=[];let profit=0;
   for(const a of report.trialBalance.filter(a=>a.category==='income'||a.category==='expense')){const balance=a.closingDebitMinor-a.closingCreditMinor;if(balance>0)lines.push(line(a.code,0,balance));else if(balance<0)lines.push(line(a.code,-balance,0));profit-=balance;}
   if(profit>0)lines.push(line('3103',0,profit));else if(profit<0)lines.push(line('3103',-profit,0));
   if(lines.length){const v=draftVoucher(state,{date:range.endDate,summary:`${action.period} 月末损益结转`,sourceType:'closing',sourceId:`${action.period}:${uid()}`,lines},at);v.number=numberFor(state,action.period);v.status='posted';v.reviewedAt=at;v.postedAt=at;state.vouchers.push(v);}
   state.periods=state.periods.filter(p=>p.period!==action.period);state.periods.push({period:action.period,status:'closed',closedAt:at,closedBy:actor,note:'月末检查通过，损益已结转，原始单据与凭证已锁定'});entityId=action.period;detail='完成月末检查、损益结转与期间锁定';break;
  }
  case 'reopen_period': {
   const p=state.periods.find(p=>p.period===action.period);requireValue(p?.status==='closed','PERIOD_NOT_CLOSED','该期间尚未结账。');requireValue(action.reason.trim().length>=4,'REOPEN_REASON','请说明反结账原因（至少 4 个字）。');requireValue(!state.periods.some(x=>x.period>action.period&&x.status==='closed'),'LATER_PERIOD_CLOSED','后续期间已结账，请从最新期间依次处理。');p.status='open';p.note=`反结账：${action.reason}`;
   for(const original of state.vouchers.filter(v=>v.period===action.period&&v.sourceType==='closing'&&v.status==='posted'&&!state.vouchers.some(r=>r.reversalOf===v.id))){const v=draftVoucher(state,{date:original.date,summary:`反结账冲销 ${original.number}：${action.reason}`,sourceType:'reversal',sourceId:original.id,lines:original.lines.map(l=>({...l,debitMinor:l.creditMinor,creditMinor:l.debitMinor}))},at);v.reversalOf=original.id;v.number=numberFor(state,action.period);v.status='posted';v.reviewedAt=at;v.postedAt=at;state.vouchers.push(v);}
   entityId=action.period;detail=action.reason;break;
  }
  case 'add_attachment': {const a=action.attachment;requireValue(!state.attachments.some(x=>x.id===a.id),'DUPLICATE_ID','附件编号已存在。');requireValue(a.name.trim()&&Number.isSafeInteger(a.size)&&a.size>=0&&/^[a-f0-9]{64}$/i.test(a.sha256),'INVALID_ATTACHMENT','附件元数据或 SHA-256 校验值无效。');state.attachments.push(a);entityId=a.id;detail=`归档附件 ${a.name}`;break;}
  case 'remove_attachment':{const a=byId(state.attachments,action.id,'附件');requireValue(!state.contracts.some(c=>c.attachmentIds.includes(a.id))&&!state.invoices.some(i=>i.attachmentIds.includes(a.id))&&!state.transactions.some(t=>t.attachmentIds.includes(a.id))&&!state.vouchers.some(v=>v.attachmentIds.includes(a.id))&&!state.filings.some(f=>[...f.receiptAttachmentIds,...f.paymentAttachmentIds,...(f.officialEvidence??[]).flatMap(record=>record.attachmentIds)].includes(a.id))&&!state.annualReports.some(r=>r.receiptAttachmentIds.includes(a.id))&&!(state.apiTaxRecords??[]).some(r=>[...r.receiptAttachmentIds,...r.paymentAttachmentIds,...(r.refundAttachmentIds??[]),...(r.refunds??[]).flatMap(item=>item.attachmentIds),...(r.cancellationAttachmentIds??[])].includes(a.id)),'ATTACHMENT_REFERENCED','附件已关联业务单据或申报回执，不能删除。');state.attachments=state.attachments.filter(x=>x.id!==a.id);entityId=a.id;detail=`移除附件 ${a.name}`;break;}
  default: {const neverAction:never=action;throw new Error(`未知操作：${JSON.stringify(neverAction)}`);}
 }
 state.revision=previous.revision+1;state.financialRevision=previous.financialRevision+(financial?1:0);state.updatedAt=at;
 state.auditLog.push({id:uid(),at,actor,action:action.type,entityId,detail});validateState(state);return state;
}

export function validateState(state:unknown):asserts state is PlatformState {
 requireValue(state&&typeof state==='object','INVALID_STATE','账套数据不是有效对象。');const s=state as PlatformState;
 requireValue(s.schemaVersion===9&&typeof s.id==='string'&&s.id.length>0,'INVALID_SCHEMA','不支持的账套版本或缺少账套标识。');
 requireValue(Number.isSafeInteger(s.revision)&&s.revision>=0&&Number.isSafeInteger(s.financialRevision)&&s.financialRevision>=0,'INVALID_REVISION','账套版本号无效。');
 requireValue(s.profile&&typeof s.profile.name==='string'&&['individual_business','company','natural_person'].includes(s.profile.entityType)&&['small_scale','general'].includes(s.profile.taxpayerType)&&['monthly','quarterly'].includes(s.profile.taxPeriod),'INVALID_PROFILE','主体档案结构无效。');
 for(const amount of [s.profile.pitOtherDeductionMinor,s.profile.pitOtherReliefMinor,s.profile.pitPrepaidMinor])assertMinor(amount);assertMinor(s.profile.pitAdjustmentMinor,'纳税调整',true);
 requireValue(/^\d{4}-(0[1-9]|1[0-2])$/.test(s.profile.accountingStart),'INVALID_PROFILE','账套启用月份无效。');
 for(const key of ['contracts','invoices','transactions','vouchers','filings','periods','annualReports','attachments','auditLog'] as const)requireValue(Array.isArray(s[key]),'INVALID_COLLECTION',`账套 ${key} 数据缺失。`);
 requireValue(s.apiTaxRecords===undefined||Array.isArray(s.apiTaxRecords),'INVALID_COLLECTION','API申报回执集合无效。');
 const apiIds=new Set<string>(),apiScopes=new Set<string>();for(const record of s.apiTaxRecords??[]){validateApiTaxRecord(s,record);requireValue(!apiIds.has(record.jobId)&&!!(record.cancelledAt||!apiScopes.has(`${record.taxKind}:${record.period}`)),'DUPLICATE_API_TAX_RECORD','API回执任务或有效税种所属期重复。');apiIds.add(record.jobId);if(!record.cancelledAt)apiScopes.add(`${record.taxKind}:${record.period}`);}
 for(const items of [s.contracts,s.invoices,s.transactions,s.vouchers,s.filings,s.annualReports,s.attachments,s.auditLog]){const ids=new Set<string>();for(const item of items){requireValue(item&&typeof item.id==='string'&&item.id&&!ids.has(item.id),'DUPLICATE_ID','账套内存在缺失或重复的记录编号。');ids.add(item.id);}}
 const has=(items:{id:string}[],id:string,label:string)=>{if(id)requireValue(items.some(x=>x.id===id),'BROKEN_REFERENCE',`${label}关联记录不存在。`);};
 for(const c of s.contracts){assertMinor(c.amountMinor);assertMinor(c.stampBaseMinor);requireValue(typeof c.title==='string'&&typeof c.customer==='string'&&['draft','signed','active','accepted','closed','cancelled'].includes(c.status),'INVALID_CONTRACT','合同记录无效。');attachmentsExist(s,c.attachmentIds);}
 const allMoney=[...s.contracts.map(c=>c.amountMinor),...s.invoices.map(i=>i.grossMinor),...s.transactions.map(t=>t.amountMinor),...(s.apiTaxRecords??[]).map(r=>r.paidMinor??0)];let budget=0n;for(const m of allMoney){assertMinor(m);budget+=BigInt(m);}requireValue(budget<=9_000_000_000_000n,'MONEY_TOTAL_LIMIT','账套累计单据金额超出安全计算范围。');
 const invoiceKeys=new Set<string>();for(const i of s.invoices){dateRequired(i.date);dateRequired(i.recognitionDate);for(const a of [i.netMinor,i.taxMinor,i.grossMinor])assertMinor(a);requireValue(i.netMinor+i.taxMinor===i.grossMinor&&i.grossMinor>0,'INVOICE_TOTAL','备份中发票金额不平衡。');requireValue(['draft','confirmed','void'].includes(i.status)&&['sales','purchase'].includes(i.direction)&&['normal','special'].includes(i.kind)&&['pending','verified','rejected'].includes(i.verification),'INVALID_INVOICE','发票记录状态无效。');requireValue(i.deletedAt===undefined||(typeof i.deletedAt==='string'&&!Number.isNaN(Date.parse(i.deletedAt))&&i.status==='void'&&typeof i.deletionReason==='string'&&i.deletionReason.trim().length>=4),'INVALID_INVOICE_DELETION','本地回收站记录缺少有效删除时间或原因。');const key=[i.direction,i.code,i.number].join('|');if(!i.deletedAt){requireValue(!invoiceKeys.has(key),'DUPLICATE_INVOICE','账套包含重复发票。');invoiceKeys.add(key);}has(s.contracts,i.contractId,'合同');has(s.invoices,i.redOf,'红字发票');has(s.transactions,i.replacesUnbilledTransactionId,'补开发票');if(i.redOf)requireValue(i.redOf!==i.id&&!s.invoices.find(x=>x.id===i.redOf)!.redOf,'INVALID_RED_INVOICE','红字发票引用无效。');attachmentsExist(s,i.attachmentIds);}
  const bankRefs=new Set<string>();for(const t of s.transactions){dateRequired(t.date);assertMinor(t.amountMinor);requireValue(t.amountMinor>0&&TRANSACTION_KINDS.some(x=>x.value===t.kind),'INVALID_TRANSACTION','流水金额或类型无效。');if(t.bankReference){requireValue(!bankRefs.has(t.bankReference),'DUPLICATE_BANK_REFERENCE','账套包含重复银行流水号。');bankRefs.add(t.bankReference);}has(s.invoices,t.invoiceId,'流水发票');has(s.filings,t.filingId,'税款流水');has(s.contracts,t.contractId,'流水合同');attachmentsExist(s,t.attachmentIds);validateBankInterestTransaction(t);validateApiTaxPaymentLink(s,t);validateFilingEvidencePaymentLink(s,t);}
 const paymentsByInvoice=new Map<string,Transaction[]>(),redsByInvoice=new Map<string,Invoice[]>();
 for(const t of s.transactions)if(t.invoiceId){const linked=paymentsByInvoice.get(t.invoiceId)??[];linked.push(t);paymentsByInvoice.set(t.invoiceId,linked);}
 for(const i of s.invoices)if(i.redOf&&i.status!=='void'){const linked=redsByInvoice.get(i.redOf)??[];linked.push(i);redsByInvoice.set(i.redOf,linked);}
 for(const i of s.invoices)validateInvoiceLinks(s,i,paymentsByInvoice.get(i.id)??[],redsByInvoice.get(i.id)??[]);
 let voucherBudget=0n;for(const v of s.vouchers)for(const l of v.lines){assertMinor(l.debitMinor);voucherBudget+=BigInt(l.debitMinor);}requireValue(voucherBudget<=9_000_000_000_000n,'MONEY_TOTAL_LIMIT','累计凭证金额超出安全计算范围。');
 const postedNos=new Set<string>(),sources=new Set<string>();for(const v of s.vouchers){dateRequired(v.date);requireValue(v.period===v.date.slice(0,7)&&['draft','reviewed','posted'].includes(v.status),'INVALID_VOUCHER','凭证期间或状态无效。');validateLines(v.lines);if(v.status==='posted'){requireValue(v.postedAt&&v.reviewedAt&&!postedNos.has(v.number),'INVALID_POSTING','已过账凭证缺少审核时间或编号重复。');postedNos.add(v.number);}if(v.sourceType==='invoice'||v.sourceType==='transaction'){const key=`${v.sourceType}:${v.sourceId}`;requireValue(!sources.has(key),'DUPLICATE_SOURCE','同一原始单据不能重复生成凭证。');sources.add(key);has(v.sourceType==='invoice'?s.invoices:s.transactions,v.sourceId,'凭证来源');}has(s.vouchers,v.reversalOf,'冲销凭证');attachmentsExist(s,v.attachmentIds);}
 const activeSettlements=new Set<string>();for(const v of s.vouchers.filter(item=>item.sourceType==='settlement_adjustment')){
  const t=byId(s.transactions,v.sourceId,'关联更正流水'),i=byId(s.invoices,v.settlementInvoiceId??'','关联更正发票'),original=byId(s.vouchers,v.settlementOriginalVoucherId??'','原收付款凭证');
  requireValue(typeof v.settlementPreviousInvoiceId==='string'&&(!v.settlementPreviousInvoiceId||v.settlementPreviousInvoiceId===i.id),'INVALID_SETTLEMENT','关联更正的原发票字段无效。');
  requireValue(original.status==='posted'&&original.sourceType==='transaction'&&original.sourceId===t.id&&['business_income','business_expense'].includes(t.kind)&&i.direction===(t.kind==='business_income'?'sales':'purchase')&&i.status==='confirmed'&&!i.redOf&&!i.replacesUnbilledTransactionId,'INVALID_SETTLEMENT','关联更正的原凭证或目标发票无效。');
  requireValue(v.date.slice(0,7)===t.date.slice(0,7)&&v.date.slice(0,7)===i.recognitionDate.slice(0,7)&&v.date>=t.date&&v.date>=i.recognitionDate,'INVALID_SETTLEMENT','关联更正不在同一业务月份。');
  requireValue(sameLineBalances(original.lines,transactionLines({...t,invoiceId:''}))&&sameLineBalances(v.lines,settlementDifference(t,i,original))&&!v.lines.some(l=>['1001','1002'].includes(l.accountCode)),'INVALID_SETTLEMENT','关联更正分录与保留的原凭证不符。');
  if(!isReversed(s,v)){requireValue(!activeSettlements.has(t.id),'DUPLICATE_SETTLEMENT','同一流水存在重复的有效关联更正。');activeSettlements.add(t.id);requireValue(t.invoiceId===(v.status==='posted'?i.id:v.settlementPreviousInvoiceId),'INVALID_SETTLEMENT','关联更正状态与流水的当前发票关联不符。');}
 }
 for(const i of s.invoices.filter(item=>item.deletedAt))requireValue(!s.vouchers.some(v=>v.sourceType==='invoice'&&v.sourceId===i.id),'INVALID_INVOICE_DELETION','回收站发票不能保留有效记账凭证。');
 const periods=new Set<string>();for(const p of s.periods){requireValue(/^\d{4}-(0[1-9]|1[0-2])$/.test(p.period)&&!periods.has(p.period)&&['open','closed'].includes(p.status),'INVALID_PERIOD','期间记录无效或重复。');periods.add(p.period);}
 for(const a of s.attachments)requireValue(typeof a.name==='string'&&Number.isSafeInteger(a.size)&&a.size>=0&&/^[a-f0-9]{64}$/i.test(a.sha256),'INVALID_ATTACHMENT','附件元数据无效。');
 for(const a of s.annualReports){requireValue(Number.isInteger(a.year)&&a.year>=2000&&a.year<=2100&&['draft','prepared','submitted','archived'].includes(a.status)&&a.snapshot&&a.snapshot.profile,'INVALID_ANNUAL_REPORT','工商年报记录结构无效。');for(const m of [a.snapshot.revenueMinor,a.snapshot.expenseMinor,a.snapshot.profitMinor,a.snapshot.assetsMinor,a.snapshot.liabilitiesMinor,a.snapshot.taxPaidMinor])assertMinor(m,'年报金额',true);attachmentsExist(s,a.receiptAttachmentIds);if(['submitted','archived'].includes(a.status))requireValue(a.reference&&a.receiptAttachmentIds.length>0,'MISSING_ANNUAL_RECEIPT','已提交工商年报缺少官方回执。');}
 for(const f of s.filings){requireValue(['draft','reviewed','exported','submitted','paid','archived'].includes(f.status)&&f.calculation&&f.calculation.period===f.period&&Number.isSafeInteger(f.sourceRevision),'INVALID_FILING','申报记录结构无效。');assertMinor(f.paidMinor);assertMinor(f.calculation.totalDueMinor);attachmentsExist(s,f.receiptAttachmentIds);attachmentsExist(s,f.paymentAttachmentIds);if(['submitted','paid','archived'].includes(f.status))requireValue(f.externalReference&&f.receiptAttachmentIds.length>0,'MISSING_RECEIPT','已提交申报缺少官方回执。');if(f.status==='paid')requireValue(f.paymentReference&&f.paymentAttachmentIds.length>0&&f.paidMinor===f.calculation.totalDueMinor,'MISSING_PAYMENT','缴款记录缺少完整凭据。');}
 validateFilingEvidenceState(s);
}
