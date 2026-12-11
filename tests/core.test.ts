import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createEmptyState,createDemoState,applyAction,deriveReport,calculateTax,calculateAnnualPit,operatingIncomeTax,pitRelief,taxDeadline,parseMoney,rateMinor,validateState,checkPeriod} from '../src/core/index';
import type {PlatformState,PlatformAction,Invoice} from '../src/core/types';
import {profitReportRows} from '../src/platform/report-presentation';
import {financialReportCsv} from '../src/platform/exports';
const AT='2026-12-09T03:00:00.000Z';
function fixture():PlatformState{let s=createEmptyState({at:AT});return act(s,{type:'save_profile',profile:{name:'测试主体',creditCode:'000000000000000000',operatorName:'测试经营者',accountingStart:'2026-01',registrationDate:'2026-01-01',taxPeriod:'monthly',collectionMethod:'accounting',taxIdentityConfirmed:true,ownerDeductionElection:'comprehensive',deductionsConfirmed:true}});}
function act(s:PlatformState,a:PlatformAction):PlatformState{return applyAction(s,a,{at:AT,actor:'测试操作员'});}
function addInvoice(s:PlatformState,net:number,options:Partial<Invoice>={}):PlatformState{
 const tax=rateMinor(net,100);s=act(s,{type:'save_invoice',invoice:{number:`TEST-${s.invoices.length+1}`,date:'2026-11-05',direction:'sales',counterparty:'测试客户',netMinor:net,taxMinor:tax,grossMinor:net+tax,...options}});return act(s,{type:'confirm_invoice',id:s.invoices.at(-1)!.id});
}
function postAll(s:PlatformState,period='2026-11'):PlatformState{s=act(s,{type:'generate_vouchers',period});for(const v of s.vouchers.filter(v=>v.status==='draft')){s=act(s,{type:'review_voucher',id:v.id});s=act(s,{type:'post_voucher',id:v.id});}return s;}
function settle(s:PlatformState,period='2026-11'):PlatformState{if(calculateTax(s,period).adjustmentRequired){s=act(s,{type:'generate_tax_adjustment',period});s=postAll(s,period);}return s;}
test('money uses integer fen, deterministic half-up rounding and strict precision',()=>{
 assert.equal(parseMoney('123,456.78'),12345678);assert.equal(parseMoney('-0.01'),-1);assert.equal(rateMinor(101,1,2),51);
 for(const v of ['NaN','Infinity','1e3','12.345','','9'.repeat(30)])assert.throws(()=>parseMoney(v));
});
test('2026 VAT threshold is strict < while education surcharge is <=',()=>{
 for(const [net,vat,city,edu,local] of [[9999999,0,0,0,0],[10000000,100000,3500,0,0],[12000000,120000,4200,1800,1200]]){
  const s=postAll(addInvoice(fixture(),net));const tax=calculateTax(s,'2026-11');assert.equal(tax.vatMinor,vat);assert.equal(tax.cityTaxMinor,city);assert.equal(tax.educationMinor,edu);assert.equal(tax.localEducationMinor,local);
 }
});
test('quarter threshold and period registration are enforced',()=>{
 let s=fixture();s=act(s,{type:'save_profile',profile:{taxPeriod:'quarterly'}});s=postAll(addInvoice(s,30000000));const tax=calculateTax(s,'2026-Q4');assert.equal(tax.vatMinor,300000);assert.equal(tax.belowThreshold,false);assert.equal(tax.dueDate,null);assert(calculateTax(s,'2026-11').blockers.some(x=>x.code==='TAX_PERIOD_MISMATCH'));
});
test('ordinary and special invoices share threshold but special invoice still pays below it',()=>{
 let s=addInvoice(fixture(),7000000);s=addInvoice(s,1000000,{kind:'special'});s=postAll(s);const tax=calculateTax(s,'2026-11');assert.equal(tax.salesMinor,8000000);assert.equal(tax.vatMinor,10000);assert.equal(tax.cityTaxMinor,350);assert.equal(tax.educationMinor,0);
});
test('business income bands and 2m benefit allocation are exact',()=>{
 for(const [income,raw,after] of [[30000,1500,750],[90000,7500,3750],[100000,9500,4750],[300000,49500,24750],[500000,109500,54750],[2000000,634500,317250],[2100000,669500,352250]]){
  assert.equal(operatingIncomeTax(income*100),raw*100);assert.equal(operatingIncomeTax(income*100)-pitRelief(income*100),after*100);
 }
 assert.equal(pitRelief(0),0);assert.equal(pitRelief(10000000,100000),425000);
});
test('official 2026 dates are loaded; later calendar is explicitly unknown',()=>{
 assert.equal(taxDeadline('2026-01').dueDate,'2026-02-24');assert.equal(taxDeadline('2026-Q3').dueDate,'2026-10-26');assert.equal(taxDeadline('2026-11').dueDate,'2026-12-15');assert.equal(taxDeadline('2026-Q4').dueDate,null);
});
test('invoice plus matched receipt recognizes revenue once, supports partial payment',()=>{
 let s=addInvoice(fixture(),1000000);const invoiceId=s.invoices[0].id;s=act(s,{type:'save_transaction',transaction:{date:'2026-11-08',kind:'business_income',amountMinor:500000,counterparty:'测试客户',invoiceId,reconciled:true}});s=postAll(s);const r=deriveReport(s,'2026-11');assert.equal(r.revenueMinor,1000000);assert.equal(r.receivableMinor,510000);assert.equal(r.cashBalanceMinor,500000);assert.equal(r.balanceDifferenceMinor,0);assert.equal(calculateTax(s,'2026-11').salesMinor,1000000);
 assert.throws(()=>act(s,{type:'save_transaction',transaction:{date:'2026-11-09',kind:'business_income',amountMinor:510001,counterparty:'测试客户',invoiceId}}),/超过/);
});
test('owner funds and loans are financing flows and never VAT/PIT revenue',()=>{
 let s=fixture();for(const kind of ['owner_contribution','loan_received'] as const)s=act(s,{type:'save_transaction',transaction:{date:'2026-11-01',kind,amountMinor:100000,counterparty:'经营者或借款人',reconciled:true}});s=postAll(s);const r=deriveReport(s,'2026-11');assert.equal(r.revenueMinor,0);assert.equal(r.cashFlows.financing.inMinor,200000);assert.equal(calculateTax(s,'2026-11').salesMinor,0);
});
test('duplicate invoice/CSV bank references reject atomically',()=>{
 let s=addInvoice(fixture(),100000);assert.throws(()=>act(s,{type:'save_invoice',invoice:{number:'TEST-1',date:'2026-11-05',direction:'sales',counterparty:'测试客户',netMinor:100000,taxMinor:1000,grossMinor:101000}}),/重复/);
 const before=JSON.stringify(s);assert.throws(()=>act(s,{type:'import_transactions',transactions:[{date:'2026-11-01',kind:'owner_contribution',amountMinor:100,counterparty:'经营者',bankReference:'same'},{date:'2026-11-02',kind:'owner_contribution',amountMinor:200,counterparty:'经营者',bankReference:'same'}]}),/流水号/);assert.equal(JSON.stringify(s),before);
 s=act(s,{type:'import_transactions',transactions:[{date:'2026-11-01',kind:'owner_contribution',amountMinor:100,counterparty:'经营者',bankReference:'one'},{date:'2026-11-02',kind:'owner_contribution',amountMinor:200,counterparty:'经营者',bankReference:'two'}]});assert.equal(s.transactions.length,2);
});
test('posted vouchers immutable; correction appends reversal without modifying original',()=>{
 let s=postAll(addInvoice(fixture(),100000));const v=s.vouchers[0],snapshot=JSON.stringify(v);assert.throws(()=>act(s,{type:'delete_voucher',id:v.id}),/不能删除/);assert.throws(()=>act(s,{type:'save_voucher',voucher:{id:v.id,date:v.date,summary:'改动',lines:v.lines}}),/仅手工/);
 s=act(s,{type:'reverse_voucher',id:v.id,date:'2026-11-08',reason:'测试更正'});const reversal=s.vouchers.at(-1)!;s=act(s,{type:'review_voucher',id:reversal.id});s=act(s,{type:'post_voucher',id:reversal.id});assert.equal(JSON.stringify(s.vouchers[0]),snapshot);assert.equal(deriveReport(s,'2026-11').revenueMinor,0);assert.throws(()=>act(s,{type:'reverse_voucher',id:v.id,date:'2026-11-09',reason:'重复冲销'}),/已有冲销/);
});
test('red invoice cannot exceed original and reduces sales/revenue once',()=>{
 let s=addInvoice(fixture(),1000000);const id=s.invoices[0].id;s=addInvoice(s,500000,{redOf:id});s=postAll(s);assert.equal(deriveReport(s,'2026-11').revenueMinor,500000);assert.equal(calculateTax(s,'2026-11').salesMinor,500000);assert.throws(()=>addInvoice(s,600000,{redOf:id}),/累计红冲/);
});
test('VAT exemption, surcharge and PIT accrual settle without circular recalculation',()=>{
 let s=postAll(addInvoice(fixture(),1000000));assert.equal(calculateTax(s,'2026-11').vatReliefAdjustmentMinor,10000);s=settle(s);let t=calculateTax(s,'2026-11');assert.equal(t.adjustmentRequired,false);assert.equal(t.eligible,true);const r=deriveReport(s,'2026-11');assert.equal(r.revenueMinor,1010000);assert.equal(r.balanceDifferenceMinor,0);assert.equal(r.liabilitiesMinor,t.pitDueMinor);
 let high=postAll(addInvoice(fixture(),12000000));high=settle(high);t=calculateTax(high,'2026-11');assert.equal(t.adjustmentRequired,false);assert.equal(t.ytdExpenseMinor,t.surchargeMinor);assert.equal(t.eligible,true);
});
test('income presentation separates 5301 relief from operating revenue and survives closing without changing tax or history',()=>{
 let s=settle(postAll(addInvoice(fixture(),7880000)));
 const originals=s.vouchers.map(v=>JSON.stringify(v));
 for(const stage of ['open','closed','reopened'] as const){
  if(stage==='closed')s=act(s,{type:'close_period',period:'2026-11'});
  if(stage==='reopened')s=act(s,{type:'reopen_period',period:'2026-11',reason:'测试核对展示口径'});
  const before=JSON.stringify(s),taxBefore=calculateTax(s,'2026-11'),report=deriveReport(s,'2026-11');
  const values=new Map(profitReportRows(s,report).map(row=>[row.label.trim(),row.value]));
  assert.equal(values.get('一、收入合计'),7958800);
  assert.equal(values.get('营业收入'),7880000);
  assert.equal(values.get('主营业务收入'),7880000);
  assert.equal(values.get('其他业务收入'),0);
  assert.equal(values.get('营业外收入'),78800);
  assert.equal(values.get('三、本期利润'),report.revenueMinor-report.expenseMinor);
  assert.equal(taxBefore.ytdRevenueMinor,7958800);
  for(const kind of ['profit','annual']){
   const output=financialReportCsv(s,kind,kind==='annual'?'2026':'2026-11');
   assert(output.includes('"一、收入合计","79588.00"'));
   assert(output.includes('"　营业收入","78800.00"'));
   assert(output.includes('"　营业外收入","788.00"'));
   assert(!output.includes('经营利润'));
  }
  assert.deepEqual(calculateTax(s,'2026-11'),taxBefore);
  assert.equal(JSON.stringify(s),before);
  originals.forEach((voucher,index)=>assert.equal(JSON.stringify(s.vouchers[index]),voucher));
 }
});
test('YTD missing records, year-start gaps, unsupported taxpayer and migration block readiness',()=>{
 let s=fixture();s=act(s,{type:'save_transaction',transaction:{date:'2026-02-01',kind:'business_income',amountMinor:1000,counterparty:'旧收入'}});assert(calculateTax(s,'2026-11').blockers.some(x=>x.code==='YTD_TRANSACTION_MISSING'));
 s=act(fixture(),{type:'save_profile',profile:{accountingStart:'2026-06'}});assert(calculateTax(s,'2026-11').blockers.some(x=>x.code==='OPENING_YEAR_INCOMPLETE'));
 s=act(fixture(),{type:'save_profile',profile:{taxpayerType:'general'}});assert(calculateTax(s,'2026-11').blockers.some(x=>x.code==='UNSUPPORTED_TAXPAYER'));
 s=fixture();s.legacyMigration={at:AT,warnings:['需核对']};assert(calculateTax(s,'2026-11').blockers.some(x=>x.code==='MIGRATION_NOT_REVIEWED'));s=act(s,{type:'acknowledge_migration'});assert(!calculateTax(s,'2026-11').blockers.some(x=>x.code==='MIGRATION_NOT_REVIEWED'));
});
test('book start cannot skip invoice issue or recognition dates before vouchers exist',()=>{
 for(const dates of [{date:'2026-11-05',recognitionDate:'2026-12-05'},{date:'2026-12-05',recognitionDate:'2026-11-05'}]){
  const s=addInvoice(fixture(),100000,dates),before=structuredClone(s);assert.equal(s.vouchers.length,0);
  assert.throws(()=>act(s,{type:'save_profile',profile:{accountingStart:'2026-12'}}),{code:'START_AFTER_DATA'});assert.deepEqual(s,before);
  assert.equal(act(s,{type:'save_profile',profile:{accountingStart:'2026-10'}}).profile.accountingStart,'2026-10');
 }
});
test('editing verified invoice facts resets verification but preserves its evidence history',()=>{
 let s=act(fixture(),{type:'save_invoice',invoice:{number:'VERIFIED-1',date:'2026-11-05',direction:'sales',counterparty:'测试客户',netMinor:100000,taxMinor:1000,grossMinor:101000}});
 const id=s.invoices[0].id;s=act(s,{type:'verify_invoice',id,verification:'verified',note:'2026-11-05 已在官方平台核对票面'});
 s=act(s,{type:'save_invoice',invoice:{...s.invoices[0],notes:'补充内部备注'}});assert.equal(s.invoices[0].verification,'verified');
 s=act(s,{type:'save_invoice',invoice:{...s.invoices[0],number:'VERIFIED-2'}});assert.equal(s.invoices[0].verification,'pending');assert.equal(s.invoices[0].verificationNote,'');assert.match(s.invoices[0].notes,/官方平台核对票面/);
 s=act(s,{type:'verify_invoice',id,verification:'rejected',note:'原票号码不符'});s=act(s,{type:'save_invoice',invoice:{...s.invoices[0],number:'VERIFIED-3'}});assert.equal(s.invoices[0].verification,'pending');assert.match(s.invoices[0].notes,/查验异常.*原票号码不符/);
});
test('invoice corrections cannot reduce or change already allocated payments',()=>{
 let s=fixture();for(const title of ['原合同','新合同'])s=act(s,{type:'save_contract',contract:{title,customer:'测试客户',amountMinor:101000}});
 s=addInvoice(s,100000,{contractId:s.contracts[0].id});const id=s.invoices[0].id;
 s=act(s,{type:'save_transaction',transaction:{date:'2026-11-08',kind:'business_income',amountMinor:101000,counterparty:'测试客户',invoiceId:id}});
 s=act(s,{type:'correct_invoice_date',id,date:'2026-11-06',recognitionDate:'2026-11-06',reason:'按原票更正识别日期'});const before=structuredClone(s);
 assert.throws(()=>act(s,{type:'save_invoice',invoice:{...s.invoices[0],netMinor:99999,grossMinor:100999}}),{code:'OVER_ALLOCATION'});
 assert.throws(()=>act(s,{type:'save_invoice',invoice:{...s.invoices[0],direction:'purchase',purchaseAccountCode:'5602'}}),{code:'INVOICE_PAYMENT_MISMATCH'});
 assert.throws(()=>act(s,{type:'save_invoice',invoice:{...s.invoices[0],contractId:s.contracts[1].id}}),{code:'CONTRACT_MISMATCH'});
 assert.throws(()=>act(s,{type:'void_invoice',id,reason:'测试取消'}),{code:'INVOICE_HAS_PAYMENTS'});assert.deepEqual(s,before);
 const invalid=structuredClone(s);invalid.invoices[0].netMinor--;invalid.invoices[0].grossMinor--;assert.throws(()=>validateState(invalid),{code:'OVER_ALLOCATION'});
 s=act(s,{type:'delete_transaction',id:s.transactions[0].id});s=act(s,{type:'void_invoice',id,reason:'已解除未过账收款关联'});assert.equal(s.invoices[0].status,'void');
});
test('blue invoice changes preserve existing red invoice amount and classification',()=>{
 let s=addInvoice(fixture(),100000);const id=s.invoices[0].id;s=addInvoice(s,50000,{redOf:id});
 s=act(s,{type:'correct_invoice_date',id,date:'2026-11-06',recognitionDate:'2026-11-06',reason:'按原票更正识别日期'});
 assert.throws(()=>act(s,{type:'save_invoice',invoice:{...s.invoices[0],netMinor:40000,taxMinor:400,grossMinor:40400}}),{code:'RED_EXCEEDS_ORIGINAL'});
 assert.throws(()=>act(s,{type:'save_invoice',invoice:{...s.invoices[0],kind:'special'}}),{code:'INVALID_RED_INVOICE'});
 assert.throws(()=>act(s,{type:'void_invoice',id,reason:'测试取消'}),{code:'INVALID_RED_INVOICE'});
 const invalid=structuredClone(s);invalid.invoices[0].taxMinor=0;invalid.invoices[0].grossMinor=invalid.invoices[0].netMinor;assert.throws(()=>validateState(invalid),{code:'RED_EXCEEDS_ORIGINAL'});
});
test('personal owner deduction is elected once and prorated in prepayment',()=>{
 let s=postAll(addInvoice(fixture(),10000000));const noDed=calculateTax(s,'2026-11');s=act(s,{type:'save_profile',profile:{ownerDeductionElection:'business'}});const yesDed=calculateTax(s,'2026-11');assert.equal(noDed.ownerDeductionMinor,0);assert.equal(yesDed.ownerDeductionMinor,5500000);assert(yesDed.taxableIncomeMinor<noDed.taxableIncomeMinor);
});
test('individual movable goods sales not taxed as technical contracts; signed technical remains taxable',()=>{
 let s=fixture();s=act(s,{type:'save_contract',contract:{title:'测试买卖合同',customer:'甲方',amountMinor:10000000,signedDate:'2026-11-01',stampCategory:'sale',stampBaseMinor:10000000}});s=act(s,{type:'set_contract_status',id:s.contracts[0].id,status:'signed'});assert.equal(calculateTax(s,'2026-11').stampMinor,0);
 s=act(s,{type:'save_contract',contract:{title:'测试技术合同',customer:'甲方',amountMinor:10000000,signedDate:'2026-11-01',stampCategory:'technical',stampBaseMinor:10000000}});const id=s.contracts[1].id;s=act(s,{type:'set_contract_status',id,status:'signed'});s=act(s,{type:'set_contract_status',id,status:'cancelled'});assert.equal(calculateTax(s,'2026-11').stampMinor,1500);
});
test('filing cannot jump states, stale draft rejected, receipts/payments are required',()=>{
 let s=settle(postAll(addInvoice(fixture(),1000000)));s=act(s,{type:'generate_filing',period:'2026-11'});const id=s.filings.at(-1)!.id;
 assert.throws(()=>act(s,{type:'export_filing',id}),/先复核/);s=act(s,{type:'review_filing',id});s=act(s,{type:'export_filing',id});assert.throws(()=>act(s,{type:'submit_filing',id,externalReference:'TEST-RECEIPT',receiptAttachmentIds:[]}),/上传/);
 const receipt={id:'receipt',name:'test-receipt.txt',size:1,mime:'text/plain',sha256:'a'.repeat(64),createdAt:AT};s=act(s,{type:'add_attachment',attachment:receipt});s=act(s,{type:'submit_filing',id,externalReference:'TEST-RECEIPT',receiptAttachmentIds:['receipt']});assert.throws(()=>act(s,{type:'archive_filing',id}),/缴款/);
 const total=s.filings[0].calculation.totalDueMinor;s=act(s,{type:'pay_filing',id,paidMinor:total,paymentReference:'TEST-PAYMENT',paymentAttachmentIds:['receipt']});s=act(s,{type:'archive_filing',id});assert.equal(s.filings[0].status,'archived');
 s=act(s,{type:'save_profile',profile:{phone:'123'}});assert.throws(()=>act(s,{type:'review_filing',id}),/过期/);
});
test('month close blocks writes and does not mutate posted originals',()=>{
 let s=settle(postAll(addInvoice(fixture(),1000000)));const before=s.vouchers.filter(v=>v.status==='posted').map(v=>JSON.stringify(v));assert(!checkPeriod(s,'2026-11').some(x=>x.severity==='error'));s=act(s,{type:'close_period',period:'2026-11'});for(let i=0;i<before.length;i++)assert.equal(JSON.stringify(s.vouchers[i]),before[i]);assert.throws(()=>act(s,{type:'save_transaction',transaction:{date:'2026-11-20',kind:'owner_contribution',amountMinor:100,counterparty:'经营者'}}),/已结账/);assert.equal(deriveReport(s,'2026-11').balanceDifferenceMinor,0);const revenue=deriveReport(s,'2026-11').revenueMinor;s=act(s,{type:'reopen_period',period:'2026-11',reason:'测试期末更正'});assert.equal(deriveReport(s,'2026-11').revenueMinor,revenue);s=act(s,{type:'close_period',period:'2026-11'});assert.equal(deriveReport(s,'2026-11').revenueMinor,revenue);
});
test('invalid restored state is rejected and demo never claims verified official records',()=>{
 const demo=createDemoState();validateState(demo);assert(demo.demo);assert(demo.invoices.every(i=>i.verification==='pending'&&i.number.startsWith('DEMO')));assert.equal(demo.attachments.length,0);assert(!demo.profile.taxIdentityConfirmed);
 for(const mutation of [(s:PlatformState)=>s.transactions.push({...s.transactions[0]}),(s:PlatformState)=>s.vouchers[0].lines[0].debitMinor++,(s:PlatformState)=>s.invoices[0].grossMinor++]){const s=structuredClone(demo);mutation(s);assert.throws(()=>validateState(s));}
});
test('late ordinary invoice links posted unbilled receipt without new revenue, VAT or cash',()=>{
 let s=fixture();s=act(s,{type:'save_transaction',transaction:{date:'2026-11-01',kind:'business_income',amountMinor:1010000,counterparty:'测试客户',reconciled:true}});s=settle(postAll(s));const original=s.transactions[0],nov=deriveReport(s,'2026-11'),vat=calculateTax(s,'2026-11').salesMinor;
 s=act(s,{type:'save_invoice',invoice:{number:'TEST-LATE-1',date:'2026-12-02',direction:'sales',counterparty:'测试客户',netMinor:1000000,taxMinor:10000,grossMinor:1010000,replacesUnbilledTransactionId:original.id}});s=act(s,{type:'confirm_invoice',id:s.invoices[0].id});s=postAll(s,'2026-12');assert.equal(s.vouchers.filter(v=>v.sourceType==='invoice').length,0);assert.equal(deriveReport(s,'2026-11').revenueMinor,nov.revenueMinor);assert.equal(deriveReport(s,'2026-12').revenueMinor,0);assert.equal(calculateTax(s,'2026-11').salesMinor,vat);assert.equal(calculateTax(s,'2026-12').salesMinor,0);
 assert.throws(()=>act(s,{type:'save_transaction',transaction:{date:'2026-12-03',kind:'business_income',amountMinor:1010000,counterparty:'测试客户',invoiceId:s.invoices[0].id}}),/不应再次/);
});
test('VAT grouped rounding reconciles the tax liability exactly',()=>{
 let s=fixture();for(let i=0;i<3;i++)s=addInvoice(s,34,{kind:'special',taxMinor:0,grossMinor:34});s=postAll(s);let t=calculateTax(s,'2026-11');assert.equal(t.vatMinor,1);assert(t.adjustmentRequired);s=settle(s);t=calculateTax(s,'2026-11');assert.equal(t.adjustmentRequired,false);assert.equal(deriveReport(s,'2026-11').liabilitiesMinor,t.totalDueMinor);
 const bad=postAll(addInvoice(fixture(),12000000,{taxMinor:0,grossMinor:12000000}));assert(calculateTax(bad,'2026-11').blockers.some(b=>b.code==='VAT_SOURCE_MISMATCH'));assert.throws(()=>act(bad,{type:'generate_tax_adjustment',period:'2026-11'}),/阻断项/);
});
test('earlier exemption adjustments required; PIT cumulative accrual never duplicates unpaid prior tax',()=>{
 let s=postAll(addInvoice(fixture(),1000000,{date:'2026-10-03',recognitionDate:'2026-10-03'}),'2026-10');s=addInvoice(s,1000000);s=postAll(s);assert(calculateTax(s,'2026-11').blockers.some(b=>b.code==='PRIOR_TAX_ADJUSTMENT_MISSING'));
 s=settle(s,'2026-10');s=settle(s,'2026-11');const tax=calculateTax(s,'2026-11'),r=deriveReport(s,'2026-11');assert.equal(tax.adjustmentRequired,false);assert.equal(r.liabilitiesMinor,tax.pitMinor);assert.equal(tax.ytdRevenueMinor,2020000);
});
test('annual PIT return excludes VAT, respects prepayment and remains a separate evidence workflow',()=>{
 let s=settle(postAll(addInvoice(fixture(),12000000)));const periodic=calculateTax(s,'2026-11');s=act(s,{type:'save_profile',profile:{pitPrepaidMinor:periodic.pitMinor}});let annual=calculateAnnualPit(s,2026);assert.equal(annual.vatMinor,0);assert.equal(annual.stampMinor,0);assert.equal(annual.totalDueMinor,0);assert.equal(annual.pitMinor,periodic.pitMinor);assert.equal(annual.adjustmentRequired,false);assert.equal(annual.dueDate,'2027-03-31');assert.equal(annual.eligible,true);
 s=act(s,{type:'generate_filing',period:'2026',kind:'annual_pit'});assert.equal(s.filings.at(-1)!.kind,'annual_pit');assert.throws(()=>act(s,{type:'review_filing',id:s.filings.at(-1)!.id}),/尚未结束/);s=applyAction(s,{type:'review_filing',id:s.filings.at(-1)!.id},{at:'2027-01-05T03:00:00Z'});assert.equal(s.filings.at(-1)!.status,'reviewed');
 s=act(s,{type:'save_profile',profile:{pitAdjustmentMinor:1000000}});annual=calculateAnnualPit(s,2026);assert(annual.adjustmentRequired);assert(annual.pitDueMinor>0);s=applyAction(s,{type:'generate_tax_adjustment',period:'2026',kind:'annual_pit'},{at:'2027-01-05T03:00:00Z'});s=postAll(s,'2026-12');annual=calculateAnnualPit(s,2026);assert.equal(annual.adjustmentRequired,false);assert.equal(deriveReport(s,'2026').revenueMinor,12000000);
});
test('official submitted snapshot can be paid and archived after later business entries',()=>{
 let s=settle(postAll(addInvoice(fixture(),1000000)));s=act(s,{type:'generate_filing',period:'2026-11'});const id=s.filings[0].id;s=act(s,{type:'review_filing',id});s=act(s,{type:'export_filing',id});s=act(s,{type:'add_attachment',attachment:{id:'proof',name:'test.txt',size:1,mime:'text/plain',sha256:'b'.repeat(64),createdAt:AT}});s=act(s,{type:'submit_filing',id,externalReference:'OFFICIAL-TEST',receiptAttachmentIds:['proof']});const snapshot=JSON.stringify(s.filings[0].calculation);s=act(s,{type:'save_transaction',transaction:{date:'2026-12-01',kind:'owner_contribution',amountMinor:100,counterparty:'经营者'}});assert.notEqual(s.financialRevision,s.filings[0].sourceRevision);s=act(s,{type:'pay_filing',id,paymentReference:'PAY-TEST',paymentAttachmentIds:['proof'],paidMinor:s.filings[0].calculation.totalDueMinor});s=act(s,{type:'archive_filing',id});assert.equal(JSON.stringify(s.filings[0].calculation),snapshot);assert.equal(s.filings[0].status,'archived');
});
test('signed contract may receive tax classification but signed terms remain immutable',()=>{
 let s=act(fixture(),{type:'save_contract',contract:{title:'合同',customer:'客户',amountMinor:10000000,signedDate:'2026-11-02'}});const id=s.contracts[0].id;s=act(s,{type:'set_contract_status',id,status:'signed'});s=act(s,{type:'save_contract',contract:{...s.contracts[0],stampCategory:'technical',stampBaseMinor:10000000,stampBasisNote:'已核对技术报酬'}});assert.equal(s.contracts[0].stampCategory,'technical');assert.throws(()=>act(s,{type:'save_contract',contract:{...s.contracts[0],amountMinor:11000000}}),/金额和条款/);
 const emptyId=act(fixture(),{type:'save_contract',contract:{id:'',title:'新合同',customer:'客户',amountMinor:100}});assert(emptyId.contracts[0].id.length>0);
});
test('business annual report has independent snapshot, year window, official receipt and archive',()=>{
 let s=settle(postAll(addInvoice(fixture(),1000000)));s=act(s,{type:'generate_annual_report',year:2026});const id=s.annualReports[0].id;assert.equal(s.annualReports[0].dueDate,'2027-06-30');assert.equal(s.annualReports[0].snapshot.revenueMinor,1000000);assert.equal(s.filings.length,0);
 assert.throws(()=>act(s,{type:'prepare_annual_report',id}),/尚未结束/);const next={at:'2027-01-02T03:00:00Z'};s=applyAction(s,{type:'prepare_annual_report',id,employees:1,websites:['https://example.com'],notes:'已核对官方公示字段'},next);assert.equal(s.annualReports[0].status,'prepared');assert.throws(()=>applyAction(s,{type:'submit_annual_report',id,reference:'TEST-ANNUAL',receiptAttachmentIds:[]},next),/回执/);
 s=act(s,{type:'add_attachment',attachment:{id:'annual-proof',name:'annual-test.txt',size:1,mime:'text/plain',sha256:'c'.repeat(64),createdAt:AT}});s=applyAction(s,{type:'submit_annual_report',id,reference:'TEST-ANNUAL',receiptAttachmentIds:['annual-proof']},next);s=act(s,{type:'save_profile',profile:{phone:'123'}});s=act(s,{type:'archive_annual_report',id});assert.equal(s.annualReports[0].status,'archived');assert.throws(()=>act(s,{type:'remove_attachment',id:'annual-proof'}),/不能删除/);validateState(s);
});
test('unclassified legacy transfers preserve facts without inventing income or capital',()=>{
 let s=act(fixture(),{type:'save_transaction',transaction:{date:'2026-11-03',kind:'unclassified',amountMinor:100000,counterparty:'旧版往来'}});assert.equal(s.transactions[0].kind,'unclassified');assert.throws(()=>postAll(s),/未分类/);assert(checkPeriod(s,'2026-11').some(c=>c.code==='UNCLASSIFIED_TRANSACTION'));assert(calculateTax(s,'2026-11').blockers.some(c=>c.code==='UNCLASSIFIED_TRANSACTION'));assert.throws(()=>act(s,{type:'close_period',period:'2026-11'}),/结账前/);
 s=act(s,{type:'save_transaction',transaction:{...s.transactions[0],kind:'loan_received',reconciled:true}});s=postAll(s);assert.equal(deriveReport(s,'2026-11').revenueMinor,0);assert.equal(deriveReport(s,'2026-11').liabilitiesMinor,100000);
});
test('mid-year annual owner deduction requires separately confirmed amount and evidence',()=>{
 let s=act(fixture(),{type:'save_profile',profile:{registrationDate:'2026-06-01',accountingStart:'2026-06',ownerDeductionElection:'business'}});assert(calculateAnnualPit(s,2026).blockers.some(c=>c.code==='ANNUAL_OWNER_DEDUCTION_UNCONFIRMED'));s=act(s,{type:'save_profile',profile:{annualOwnerDeductionMinor:6000000,annualOwnerDeductionNote:'已向主管税务机关核实年度扣除口径'}});assert.equal(calculateAnnualPit(s,2026).ownerDeductionMinor,6000000);assert.equal(calculateTax(s,'2026-11').ownerDeductionMinor,3000000);assert.throws(()=>act(s,{type:'save_profile',profile:{annualOwnerDeductionMinor:6000001}}),/不能超过/);
});
test('purchase assets require explicit classification, do not reduce PIT, and cash belongs to investing',()=>{
 let s=postAll(addInvoice(fixture(),1000000));const before=calculateTax(s,'2026-11').taxableIncomeMinor;
 s=act(s,{type:'save_invoice',invoice:{number:'TEST-EQUIPMENT',date:'2026-11-10',direction:'purchase',counterparty:'设备供应商',netMinor:100000,taxMinor:13000,grossMinor:113000,taxTreatment:'special_case'}});const id=s.invoices.at(-1)!.id;assert.throws(()=>act(s,{type:'confirm_invoice',id}),/采购科目/);
 s=act(s,{type:'save_invoice',invoice:{...s.invoices.at(-1)!,purchaseAccountCode:'1601'}});s=act(s,{type:'confirm_invoice',id});s=act(s,{type:'save_transaction',transaction:{date:'2026-11-12',kind:'business_expense',amountMinor:113000,counterparty:'设备供应商',invoiceId:id,reconciled:true}});s=postAll(s);const r=deriveReport(s,'2026-11');assert.equal(r.expenseMinor,0);assert.equal(r.trialBalance.find(a=>a.code==='1601')!.closingDebitMinor,113000);assert.equal(r.cashFlows.investing.outMinor,113000);assert.equal(calculateTax(s,'2026-11').taxableIncomeMinor,before);
 assert.throws(()=>addInvoice(s,100000,{number:'TEST-RED-EQUIPMENT',direction:'purchase',taxMinor:13000,grossMinor:113000,redOf:id,purchaseAccountCode:'5401'}),/沿用原蓝票/);
});
test('known PIT payments prevent repeat prepayment and tax transactions discharge liability exactly once',()=>{
 let s=settle(postAll(addInvoice(fixture(),1000000)));s=act(s,{type:'generate_filing',period:'2026-11'});const id=s.filings[0].id;s=act(s,{type:'review_filing',id});s=act(s,{type:'export_filing',id});s=act(s,{type:'add_attachment',attachment:{id:'tax-proof',name:'payment.txt',size:1,mime:'text/plain',sha256:'d'.repeat(64),createdAt:AT}});s=act(s,{type:'submit_filing',id,externalReference:'TEST-PIT-OFFICIAL',receiptAttachmentIds:['tax-proof']});const amount=s.filings[0].calculation.pitDueMinor,liability=deriveReport(s,'2026').liabilitiesMinor;s=act(s,{type:'pay_filing',id,paidMinor:s.filings[0].calculation.totalDueMinor,paymentReference:'TEST-PIT-PAY',paymentAttachmentIds:['tax-proof']});assert.equal(deriveReport(s,'2026').liabilitiesMinor,liability);
 assert.equal(calculateTax(s,'2026-12').knownPitPaidMinor,amount);assert(calculateTax(s,'2026-12').blockers.some(c=>c.code==='PIT_PREPAYMENT_MISMATCH'));assert(calculateAnnualPit(s,2026).blockers.some(c=>c.code==='PIT_PREPAYMENT_MISMATCH'));const duplicate=structuredClone(s);duplicate.filings.push({...duplicate.filings[0],id:'duplicate-local-snapshot'});assert.equal(calculateAnnualPit(duplicate,2026).knownPitPaidMinor,amount);
 assert(checkPeriod(s,'2026-12').some(c=>c.code==='TAX_PAYMENT_NOT_BOOKED'));s=act(s,{type:'save_transaction',transaction:{date:'2026-12-09',kind:'tax_payment',amountMinor:s.filings[0].paidMinor,counterparty:'税务机关',filingId:id,reconciled:true}});assert.throws(()=>act(s,{type:'save_transaction',transaction:{date:'2026-12-09',kind:'tax_payment',amountMinor:s.filings[0].paidMinor,counterparty:'税务机关',filingId:id}}),/不能重复/);s=postAll(s,'2026-12');assert.equal(deriveReport(s,'2026').liabilitiesMinor,0);s=act(s,{type:'save_profile',profile:{pitPrepaidMinor:amount}});assert.equal(calculateAnnualPit(s,2026).pitDueMinor,0);assert(!calculateAnnualPit(s,2026).blockers.some(c=>c.code==='PIT_PREPAYMENT_MISMATCH'));
});
test('tax adjustment, deductions and prepayment values are never reused across tax years',()=>{
 let s=act(fixture(),{type:'save_profile',profile:{taxAdjustmentYear:2026,pitPrepaidMinor:100000,pitAdjustmentMinor:1000000,pitOtherDeductionMinor:200000}});const next=calculateAnnualPit(s,2027);assert(next.blockers.some(c=>c.code==='TAX_ADJUSTMENT_YEAR_MISMATCH'));assert.equal(next.pitPrepaidMinor,0);assert.equal(next.taxableIncomeMinor,0);const nextMonth=calculateTax(s,'2027-01');assert(nextMonth.blockers.some(c=>c.code==='TAX_ADJUSTMENT_YEAR_MISMATCH'));assert.equal(nextMonth.pitPrepaidMinor,0);assert.throws(()=>act(s,{type:'generate_tax_adjustment',period:'2027-01'}),/尚未结束|阻断/);
});
