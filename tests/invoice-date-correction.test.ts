import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createEmptyState,applyAction,checkPeriod,calculateTax} from '../src/core/index';
import type {PlatformState,PlatformAction} from '../src/core/types';

const AT='2026-12-09T03:00:00.000Z';
function act(s:PlatformState,a:PlatformAction):PlatformState{return applyAction(s,a,{at:AT,actor:'测试操作员'});}
function fixture():PlatformState{
  let s=createEmptyState({at:AT});
  s=act(s,{type:'save_profile',profile:{name:'测试主体',creditCode:'000000000000000000',operatorName:'测试经营者',accountingStart:'2026-01',registrationDate:'2026-01-01',taxPeriod:'monthly',collectionMethod:'accounting',taxIdentityConfirmed:true,ownerDeductionElection:'comprehensive',deductionsConfirmed:true}});
  s=act(s,{type:'save_invoice',invoice:{number:'DATE-001',date:'2026-11-05',recognitionDate:'2026-11-05',direction:'sales',counterparty:'测试客户',netMinor:1000000,taxMinor:10000,grossMinor:1010000,taxTreatment:'standard_1'}});
  s=act(s,{type:'verify_invoice',id:s.invoices[0].id,verification:'verified',note:'2026-11-05 官方平台查验一致'});
  s=act(s,{type:'confirm_invoice',id:s.invoices[0].id});
  return s;
}
function correct(s:PlatformState,date='2026-11-06',recognitionDate='2026-11-07'):PlatformState{
  return act(s,{type:'correct_invoice_date',id:s.invoices[0].id,date,recognitionDate,reason:'OCR 日期识别错误，已对照原票'});
}
function reviewFirstVoucher(s:PlatformState):PlatformState{
  s=act(s,{type:'generate_vouchers',period:'2026-11'});
  return act(s,{type:'review_voucher',id:s.vouchers[0].id});
}

test('confirmed invoice date correction resets verification and rebuilds the accounting loop',()=>{
  let s=fixture();s=act(s,{type:'generate_vouchers',period:'2026-11'});
  assert.equal(s.invoices[0].status,'confirmed');assert.equal(s.invoices[0].verification,'verified');assert.equal(s.vouchers.length,1);
  s=correct(s);
  const invoice=s.invoices[0];
  assert.equal(invoice.date,'2026-11-06');assert.equal(invoice.recognitionDate,'2026-11-07');
  assert.equal(invoice.status,'draft');assert.equal(invoice.verification,'pending');
  assert.equal(invoice.verificationNote,'');assert.match(invoice.notes,/更正前核验记录.*官方平台查验一致/);
  assert.equal(s.vouchers.length,0,'unreviewed source voucher must be withdrawn');
  assert.match(invoice.notes,/2026-11-05→2026-11-06/);assert.match(invoice.notes,/OCR 日期识别错误/);
  assert.equal(s.auditLog.at(-1)?.action,'correct_invoice_date');
  assert.match(s.auditLog.at(-1)?.detail??'',/2026-11-05→2026-11-06/);
  assert(checkPeriod(s,'2026-11').some(x=>x.code==='UNVERIFIED_INVOICE'));
  s=act(s,{type:'verify_invoice',id:invoice.id,verification:'verified',note:'2026-11-06 已按更正后原票重新查验一致'});
  s=act(s,{type:'confirm_invoice',id:invoice.id});
  s=act(s,{type:'generate_vouchers',period:'2026-11'});
  assert.equal(s.vouchers.length,1);assert.equal(s.vouchers[0].date,'2026-11-07');
  assert(!checkPeriod(s,'2026-11').some(x=>x.code==='MISSING_INVOICE_VOUCHER'));
});

test('reviewed source voucher blocks correction without mutating invoice or voucher',()=>{
  let s=reviewFirstVoucher(fixture());const before=structuredClone(s);
  assert.throws(()=>correct(s),{code:'SOURCE_LOCKED'});
  assert.deepEqual(s,before);
});

test('posted source voucher requires reversal instead of date mutation',()=>{
  let s=reviewFirstVoucher(fixture());s=act(s,{type:'post_voucher',id:s.vouchers[0].id});
  const before=structuredClone(s);
  assert.throws(()=>correct(s),{code:'SOURCE_LOCKED'});
  assert.deepEqual(s,before);
});

test('closed accounting period blocks date correction',()=>{
  let s=fixture();s.periods.push({period:'2026-11',status:'closed',closedAt:AT,closedBy:'测试操作员',note:'测试结账'});
  assert.throws(()=>correct(s),{code:'PERIOD_CLOSED'});
  assert.equal(s.invoices[0].date,'2026-11-05');assert.equal(s.invoices[0].verification,'verified');
  assert.throws(()=>correct(s,'2026-12-06','2026-12-07'),{code:'PERIOD_CLOSED'});
  let recognitionClosed=correct(fixture(),'2026-12-05','2026-11-05');recognitionClosed=act(recognitionClosed,{type:'confirm_invoice',id:recognitionClosed.invoices[0].id});
  recognitionClosed.periods.push({...s.periods[0]});assert.throws(()=>correct(recognitionClosed,'2026-12-06','2026-12-07'),{code:'PERIOD_CLOSED'});
});

test('date correction requires a reason, a change and valid invoice links',()=>{
  let s=fixture();
  assert.throws(()=>act(s,{type:'correct_invoice_date',id:s.invoices[0].id,date:'2026-11-06',recognitionDate:'2026-11-05',reason:''}),{code:'REASON_REQUIRED'});
  assert.throws(()=>act(s,{type:'correct_invoice_date',id:s.invoices[0].id,date:s.invoices[0].date,recognitionDate:s.invoices[0].recognitionDate,reason:'没有实际修改'}),{code:'NO_CHANGE'});
  assert.throws(()=>correct(s,'2025-12-31','2026-11-05'),{code:'BEFORE_BOOK_START'});
});

test('late invoice correction keeps the original unbilled revenue date constraint',()=>{
  let s=createEmptyState({at:AT});
  s=act(s,{type:'save_profile',profile:{name:'测试主体',creditCode:'000000000000000000',operatorName:'测试经营者',accountingStart:'2026-01',registrationDate:'2026-01-01',taxPeriod:'monthly',collectionMethod:'accounting',taxIdentityConfirmed:true,ownerDeductionElection:'comprehensive',deductionsConfirmed:true}});
  s=act(s,{type:'save_transaction',transaction:{date:'2026-11-05',kind:'business_income',amountMinor:1010000,counterparty:'测试客户',taxTreatment:'standard_1'}});
  const transactionId=s.transactions[0].id;
  s=act(s,{type:'generate_vouchers',period:'2026-11'});
  s=act(s,{type:'review_voucher',id:s.vouchers[0].id});
  s=act(s,{type:'post_voucher',id:s.vouchers[0].id});
  s=act(s,{type:'save_invoice',invoice:{number:'LATE-001',date:'2026-11-05',recognitionDate:'2026-11-05',direction:'sales',counterparty:'测试客户',netMinor:1000000,taxMinor:10000,grossMinor:1010000,taxTreatment:'standard_1',replacesUnbilledTransactionId:transactionId}});
  s=act(s,{type:'confirm_invoice',id:s.invoices[0].id});
  assert.throws(()=>correct(s,'2026-11-04','2026-11-05'),{code:'LATE_INVOICE_MISMATCH'});
  assert.equal(s.invoices[0].date,'2026-11-05');assert.equal(s.invoices[0].status,'confirmed');
  s=act(s,{type:'reconcile_transaction',id:transactionId,reconciled:true});
  if(calculateTax(s,'2026-11').adjustmentRequired)s=act(s,{type:'generate_tax_adjustment',period:'2026-11'});
  for(const v of s.vouchers.filter(v=>v.status==='draft')){s=act(s,{type:'review_voucher',id:v.id});s=act(s,{type:'post_voucher',id:v.id});}
  s=act(s,{type:'close_period',period:'2026-11'});
  assert(!s.vouchers.some(v=>v.sourceType==='invoice'),'late invoice intentionally has no independent source voucher');
  const closed=structuredClone(s);assert.throws(()=>correct(s,'2026-12-06','2026-12-07'),{code:'PERIOD_CLOSED'});assert.deepEqual(s,closed);
});
