import type {PlatformState,PlatformAction} from './types';
import {createEmptyState} from './state';
import {applyAction} from './engine';
import {calculateTax} from './tax';
export function createDemoState(options:{at?:string}={}):PlatformState {
 const at=options.at??'2026-12-09T03:00:00Z';const year=at.slice(0,4),month=at.slice(5,7);let state=createEmptyState({at,name:'青禾数字工作室 · 演示账套'});
 const act=(action:PlatformAction)=>{state=applyAction(state,action,{at,actor:'演示数据初始化'});};
 act({type:'save_profile',profile:{name:'青禾数字工作室 · 演示账套',creditCode:'000000000000000000',operatorName:'演示经营者',address:'演示资料，请勿用于真实申报',registrationDate:`${year}-01-01`,accountingStart:`${year}-01`,taxpayerType:'small_scale',collectionMethod:'accounting',taxPeriod:'monthly',taxIdentityConfirmed:false,ownerDeductionElection:'comprehensive',deductionsConfirmed:false,bankName:'演示银行',bankAccount:'演示账户'}});
 const records=[{title:'品牌官网建设',customer:'远山设计 · 示例',amount:38_000_00,received:25_000_00,day:'02'},{title:'数据看板维护',customer:'未央科技 · 示例',amount:16_800_00,received:16_800_00,day:'05'},{title:'移动端体验优化',customer:'山川文化 · 示例',amount:24_000_00,received:0,day:'08'}];
 for(const [idx,r] of records.entries()){
  act({type:'save_contract',contract:{title:r.title,customer:r.customer,amountMinor:r.amount,number:`DEMO-${year}-${idx+1}`,signedDate:`${year}-${month}-01`,dueDate:`${year}-${month}-${idx===0?'15':'25'}`,acceptanceCriteria:'示例：交付源代码及验收记录',stampCategory:'technical',stampBaseMinor:r.amount,stampBasisNote:'演示税目，真实业务需复核'}});const c=state.contracts.at(-1)!;
  act({type:'set_contract_status',id:c.id,status:'signed'});act({type:'set_contract_status',id:c.id,status:'active'});if(idx<2)act({type:'set_contract_status',id:c.id,status:'accepted'});
  act({type:'save_invoice',invoice:{number:`DEMO-INV-${year}-${idx+1}`,date:`${year}-${month}-${r.day}`,direction:'sales',counterparty:r.customer,netMinor:r.amount,taxMinor:Math.round(r.amount*.01),grossMinor:r.amount+Math.round(r.amount*.01),contractId:c.id,kind:'normal',taxTreatment:'standard_1',notes:'虚构演示记录，不是真实发票，尚未查验'}});
  const i=state.invoices.at(-1)!;act({type:'confirm_invoice',id:i.id});
  if(r.received)act({type:'save_transaction',transaction:{date:`${year}-${month}-${r.day}`,kind:'business_income',amountMinor:r.received,counterparty:r.customer,invoiceId:i.id,contractId:c.id,bankReference:`DEMO-BANK-${idx+1}`,description:r.title,reconciled:true}});
 }
 act({type:'save_transaction',transaction:{date:`${year}-${month}-01`,kind:'owner_contribution',amountMinor:20_000_00,counterparty:'经营者 · 示例',description:'期初经营资金',reconciled:true}});
 act({type:'save_transaction',transaction:{date:`${year}-${month}-03`,kind:'business_expense',amountMinor:3_480_00,counterparty:'云服务商 · 示例',description:'云服务与域名',category:'主营业务成本',reconciled:true}});
 act({type:'save_transaction',transaction:{date:`${year}-${month}-06`,kind:'business_expense',amountMinor:1_260_00,counterparty:'办公供应商 · 示例',description:'办公软件订阅',category:'管理费用',reconciled:true}});
 act({type:'generate_vouchers',period:`${year}-${month}`});
 for(const v of [...state.vouchers]){act({type:'review_voucher',id:v.id});act({type:'post_voucher',id:v.id});}

 state.demo=true;return state;
}
