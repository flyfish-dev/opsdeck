import type {PlatformState,TaxCalculation,CheckItem,Minor,TaxTreatment,BusinessProfile} from './types';
import {rateMinor,periodRange,requireValue,inPeriod} from './money';
import {POLICY_SOURCES,DEADLINES_2026} from './policy';
import {deriveReport,bankInterestIncomeMinor} from './reports';
import {settlementReversalHistoryChecks} from './accounting-links';
import {activeFilingEvidence,filingEvidenceScope,verifiedFilingPayments} from './filing-evidence';
import {evidenceMatchesPayment} from './tax-payment-links';
export function operatingIncomeTax(taxableMinor:Minor):Minor {
 if(taxableMinor<=0)return 0;
 const bands=[{max:3_000_000,rate:500,ded:0},{max:9_000_000,rate:1000,ded:150_000},{max:30_000_000,rate:2000,ded:1_050_000},{max:50_000_000,rate:3000,ded:4_050_000},{max:Infinity,rate:3500,ded:6_550_000}];
 const b=bands.find(x=>taxableMinor<=x.max)!;return rateMinor(taxableMinor,b.rate)-b.ded;
}
export function pitRelief(taxableMinor:Minor,otherReliefMinor=0):Minor {
 if(taxableMinor<=0)return 0;
 const eligible=Math.min(taxableMinor,200_000_000);
 const allocated=Number((BigInt(otherReliefMinor)*BigInt(eligible)+BigInt(taxableMinor)/2n)/BigInt(taxableMinor));
 return Math.max(0,rateMinor(operatingIncomeTax(eligible)-allocated,1,2));
}
export function taxDeadline(period:string):{dueDate:string|null;dueDateNote:string}{
 const {endDate}=periodRange(period);const end=new Date(`${endDate}T00:00:00Z`);const dueYear=end.getUTCMonth()===11?end.getUTCFullYear()+1:end.getUTCFullYear();const dueMonth=end.getUTCMonth()===11?1:end.getUTCMonth()+2;
 if(dueYear===2026)return {dueDate:`2026-${String(dueMonth).padStart(2,'0')}-${DEADLINES_2026[dueMonth-1]}`,dueDateNote:'依据税总办征科函〔2025〕64号；当地另有调整时以主管机关通知为准。'};
 return {dueDate:null,dueDateNote:`${dueYear} 年申报日历尚未在本规则集中核验，请查电子税务局确认期限。`};
}
function profileForTaxYear(profile:BusinessProfile,year:string):BusinessProfile {
 if(profile.taxAdjustmentYear===Number(year))return profile;
 return {...profile,pitAdjustmentMinor:0,pitOtherDeductionMinor:0,pitOtherReliefMinor:0,pitPrepaidMinor:0,annualOwnerDeductionMinor:null,annualOwnerDeductionNote:'',ownerDeductionElection:'unconfirmed',deductionsConfirmed:false};
}
function recordedApiPitPayments(state:PlatformState,year:string,beforeDate?:string) {
 return (state.apiTaxRecords??[]).filter(r=>r.environment==='production'&&r.taxpayerId===state.profile.creditCode&&r.taxKind==='pit_business_a'&&r.paymentStatus==='paid'&&r.period.slice(0,4)===year&&(!beforeDate||periodRange(r.period).endDate<beforeDate));
}
function knownPitPayments(state:PlatformState,year:string,beforeDate?:string):{paidMinor:number;issues:CheckItem[]} {
 const issues:CheckItem[]=[],issue=(code:string,detail:string)=>issues.push({code,severity:'error',module:'tax',title:code==='PIT_PAYMENT_PRINCIPAL_UNCONFIRMED'?'先前经营所得缴款本金尚未核实':'经营所得缴款证明需核对去重',detail});
 const inScope=(record:{taxpayerId:string;taxKind:string;period:string})=>record.taxpayerId===state.profile.creditCode&&record.taxKind==='pit_business_a'&&record.period.slice(0,4)===year&&(!beforeDate||periodRange(record.period).endDate<beforeDate);
 const apiRecords=recordedApiPitPayments(state,year,beforeDate),seen=new Set<string>();
 const facts:{scope:string;principalMinor:number;netMinor:number;paymentReference:string;paymentAttachmentIds:string[]}[]=[];
 // Provider refunds and cancellation facts stay authoritative. Another copy of the paid original is not a new payment.
 for(const record of apiRecords)if(record.paidMinor!==null&&!seen.has(record.externalReference)){
  seen.add(record.externalReference);facts.push({scope:filingEvidenceScope(record),principalMinor:record.paidMinor,netMinor:record.cancelledAt?0:record.paidMinor-(record.refundedMinor??0),paymentReference:record.paymentReference,paymentAttachmentIds:record.paymentAttachmentIds});
 }
 const oldPayments=state.filings.filter(f=>f.kind==='periodic'&&['paid','archived'].includes(f.status)&&f.paidMinor>0&&f.externalReference&&f.paymentReference);
 for(const filing of oldPayments){
  if(filing.period.slice(0,4)!==year||beforeDate&&filing.calculation.endDate>=beforeDate||apiRecords.some(r=>r.sourceFilingId===filing.id)||seen.has(filing.externalReference))continue;
  seen.add(filing.externalReference);facts.push({scope:filingEvidenceScope({taxpayerId:state.profile.creditCode,taxKind:'pit_business_a',period:filing.period}),principalMinor:filing.calculation.pitDueMinor,netMinor:filing.calculation.pitDueMinor,paymentReference:filing.paymentReference,paymentAttachmentIds:filing.paymentAttachmentIds});
 }
 if(!state.demo)for(const filing of state.filings)for(const evidence of activeFilingEvidence(filing)){
  if(evidence.kind==='payment'&&inScope(evidence)&&(!evidence.scopeConfirmed||evidence.principalMinor===null))issue('PIT_PAYMENT_PRINCIPAL_UNCONFIRMED',`${evidence.period} 已保存官方缴款材料，单一税种、所属期或税款本金尚未核实。请核对明细后确认，不能把未知金额当作零或把含滞纳金的实付全额作为预缴本金。`);
 }
 const additional=new Map<string,ReturnType<typeof verifiedFilingPayments>>();
 for(const evidence of verifiedFilingPayments(state).filter(inScope)){
  const scope=filingEvidenceScope(evidence);
  const apiOriginals=(state.apiTaxRecords??[]).filter(r=>r.environment==='production'&&r.taxpayerId===state.profile.creditCode&&r.paymentStatus==='paid'&&evidenceMatchesPayment(state,evidence,r));
  const legacyOriginals=oldPayments.filter(f=>evidenceMatchesPayment(state,evidence,f));
  if(apiOriginals.some(r=>filingEvidenceScope(r)!==scope)||legacyOriginals.some(f=>periodRange(f.period).endDate!==periodRange(evidence.period).endDate)){
   issue('PIT_PAYMENT_CONFLICT',`${evidence.period} 的付款原件已用于另一税种或所属期，请取得逐项明细后核对，不能重复使用同一笔本金。`);continue;
  }
  const matches=facts.filter(f=>f.scope===scope&&evidenceMatchesPayment(state,evidence,f));
  if(matches.length){
   if(matches.length!==1||matches[0].principalMinor!==evidence.principalMinor)issue('PIT_PAYMENT_CONFLICT',`${evidence.period} 同一付款的本金与已有 API 或人工缴款登记不一致，请依据官方明细更正。现有已核实净缴款保留，不叠加另一份证明。`);
   continue;
  }
  if(apiRecords.some(r=>filingEvidenceScope(r)===scope)||facts.some(f=>f.scope===scope)){
   issue('PIT_PAYMENT_CONFLICT',`${evidence.period} 已有缴款登记，新增证明缺少可匹配的实际缴款号或同一原件。请核对是否同一笔付款；金额相同或不同都不能作为自动合并或相加依据。`);continue;
  }
  additional.set(scope,[...(additional.get(scope)??[]),evidence]);
 }
 let paidMinor=facts.reduce((sum,fact)=>sum+fact.netMinor,0);
 for(const records of additional.values()){
  const distinctPayments=records.every(record=>record.referenceType==='payment_number')&&new Set(records.map(record=>record.reference.trim())).size===records.length;
  if(records.length>1&&!distinctPayments){
   issue('PIT_PAYMENT_CONFLICT',`${records[0].period} 存在多份缴款、完税或纳税记录，尚不能证明对应不同实际付款。请取得各笔缴款编号或更正重复证明；目前只保留已证明的本金下限，不累计可疑重复金额。`);
   paidMinor+=Math.max(...records.map(record=>record.principalMinor!));
  }else paidMinor+=records.reduce((sum,record)=>sum+record.principalMinor!,0);
 }
 requireValue(Number.isSafeInteger(paidMinor),'PIT_PAYMENT_AMOUNT_OVERFLOW','累计已缴本金超过可安全计算的金额范围，请核对原始记录。');
 return {paidMinor,issues};
}
export function calculateTax(state:PlatformState,period:string,checkPrevious=true):TaxCalculation{
 requireValue(/^\d{4}-(Q[1-4]|0[1-9]|1[0-2])$/.test(period),'INVALID_TAX_PERIOD','税务底稿请选择月份或季度。');
 const {startDate,endDate}=periodRange(period),profile=profileForTaxYear(state.profile,period.slice(0,4)),quarter=period.includes('Q');const blockers:CheckItem[]=[],warnings:CheckItem[]=[];
 const issue=(code:string,title:string,detail:string,warning=false)=>{(warning?warnings:blockers).push({code,title,detail,severity:warning?'warning':'error',module:'tax'});};
 if(state.profile.taxAdjustmentYear!==Number(period.slice(0,4)))issue('TAX_ADJUSTMENT_YEAR_MISMATCH','扣除、调整与预缴所属年度不一致','请在设置中切换并核实本纳税年度的经营所得扣除、调整和累计预缴；其他年度的金额未用于本次计算。');
 if(profile.entityType!=='individual_business'||profile.taxpayerType!=='small_scale')issue('UNSUPPORTED_TAXPAYER','当前自动计算适用于个体小规模纳税人','公司、自然人或一般纳税人可记账，但须使用相应税种及抵扣规则，不套用本底稿。');
 if(profile.collectionMethod!=='accounting')issue('COLLECTION_METHOD_UNSUPPORTED','自动经营所得计算仅适用于查账征收','请确认税务机关核定的征收方式；核定征收、定期定额和未确认身份不套用本底稿。');
 if(!profile.taxIdentityConfirmed)issue('TAX_IDENTITY_UNCONFIRMED','请确认税务登记信息','请在主体设置中核对纳税人身份、申报周期和城建税所在地税率。');
 if(!profile.name||!profile.creditCode)issue('PROFILE_INCOMPLETE','主体信息不完整','请填写经营主体名称和统一社会信用代码。');
 if((quarter?'quarterly':'monthly')!==profile.taxPeriod)issue('TAX_PERIOD_MISMATCH','申报周期与登记不一致','请按主体档案的月报或季报周期生成申报底稿。');
 if(startDate<'2026-01-01'||endDate>'2027-12-31')issue('POLICY_OUT_OF_RANGE','所选账期超出已核验规则有效期','当前增值税规则覆盖 2026-01-01 至 2027-12-31，请更新政策后计算。');
 // A form publication date is not its applicable tax period. In particular, 2026 Q4
 // remains on the former form even though its return is filed during 2027.
 if(startDate>='2027-01-01')issue('VAT_FORM_VERSION_2027','2027年所属期需使用新版增值税申报表','国家税务总局公告2026年第24号自2027年1月1日起施行，适用于2027年起的税款所属期。本底稿仍按有效税额规则计算，正式申报须使用新版业务信息表、主表及适用附表；当前API旧表映射不能直接用于此所属期。',true);
 else if(startDate>='2026-01-01')warnings.push({code:'VAT_FORM_2026_6',severity:'info',title:'2026年增值税申报栏次要求',detail:'国家税务总局公告2026年第6号自2026年2月1日起调整原申报表部分栏次填报要求。2026年所属期在2027年办理申报仍需按其适用表版处理，不能仅因提交日期进入2027年就改套新表。金额底稿不替代完整申报表。',module:'tax'});
 if(profile.ownerDeductionElection==='unconfirmed'||!profile.deductionsConfirmed)issue('PIT_DEDUCTIONS_UNCONFIRMED','经营所得扣除尚未确认','确认业主费用扣除归属及纳税调整；综合所得与经营所得不得重复扣除。');
 const ytdStart=`${endDate.slice(0,4)}-01-01`;
 blockers.push(...settlementReversalHistoryChecks(state,ytdStart,endDate));
 if(state.legacyMigration&&!state.legacyMigration.reviewedAt)issue('MIGRATION_NOT_REVIEWED','旧版迁移资料尚未复核','请核对迁移提示和历史资料后，在设置中确认迁移审查。');
 const unposted=state.vouchers.filter(v=>v.date>=ytdStart&&v.date<=endDate&&v.status!=='posted');
 if(unposted.length)issue('TAX_UNPOSTED','仍有未过账凭证',`${unposted.length} 张未过账凭证未计入底稿。`);
 const sourcePosted=(type:'invoice'|'transaction',id:string)=>state.vouchers.some(v=>v.sourceType===type&&v.sourceId===id&&v.status==='posted'&&v.date<=endDate&&!state.vouchers.some(r=>r.reversalOf===v.id&&r.status==='posted'&&r.date<=endDate));
 type TaxEvent={net:number;tax:number;special:boolean;treatment:TaxTreatment;id:string};const events:TaxEvent[]=[];
 for(const i of state.invoices.filter(i=>i.direction==='sales'&&i.status!=='void'&&!i.replacesUnbilledTransactionId&&inPeriod(i.date,period))){
  if(i.status!=='confirmed'){issue('TAX_DRAFT_INVOICE','有待确认销项发票',i.number);continue;}
  if(!sourcePosted('invoice',i.id)){issue('TAX_MISSING_INVOICE_POSTING','销项发票未完成过账',i.number);continue;}
  if(i.verification==='rejected')issue('TAX_INVOICE_REJECTED','存在查验异常发票',i.number);
  if(i.verification==='pending')issue('TAX_INVOICE_UNVERIFIED','销项发票尚未核实',`请核验发票 ${i.number} 并保留证据。`,true);
  if(i.taxTreatment==='special_case')issue('SPECIAL_VAT','有需单独计算的增值税业务',`${i.number} 涉及特殊税务口径，请复核差额、不动产、土地或其他政策。`);
  events.push({net:i.netMinor*(i.redOf?-1:1),tax:i.taxMinor*(i.redOf?-1:1),special:i.kind==='special',treatment:i.taxTreatment,id:i.id});
 }
 for(const t of state.transactions.filter(t=>t.kind==='business_income'&&!t.invoiceId&&inPeriod(t.date,period))){
  if(!sourcePosted('transaction',t.id)){issue('TAX_MISSING_TXN_POSTING','未开票收入尚未过账',`${t.date} ${t.counterparty}`);continue;}
  if(t.taxTreatment==='special_case')issue('SPECIAL_VAT','有需单独核对的未开票收入',t.description||t.counterparty);
  const voucher=state.vouchers.find(v=>v.sourceType==='transaction'&&v.sourceId===t.id&&v.status==='posted')!;
  const net=voucher.lines.filter(l=>['5001','5051'].includes(l.accountCode)).reduce((s,l)=>s+l.creditMinor-l.debitMinor,0);
  events.push({net,tax:t.amountMinor-net,special:false,treatment:t.taxTreatment,id:t.id});
 }
 for(const v of state.vouchers.filter(v=>v.status==='posted'&&v.sourceType==='manual'&&inPeriod(v.date,period)&&v.lines.some(l=>['5001','5051'].includes(l.accountCode))))issue('MANUAL_REVENUE_TAX','手工收入凭证需要核对纳税义务',`${v.number} 未关联可自动归类的发票或未开票收入，不能静默当作免税销售。`);
 const salesMinor=events.reduce((s,e)=>s+e.net,0),ordinarySalesMinor=events.filter(e=>!e.special&&e.treatment!=='exempt').reduce((s,e)=>s+e.net,0),specialSalesMinor=events.filter(e=>e.special).reduce((s,e)=>s+e.net,0),exemptSalesMinor=events.filter(e=>e.treatment==='exempt').reduce((s,e)=>s+e.net,0);
 if(salesMinor<0)issue('NEGATIVE_SALES','本期红字冲减超过正数销售额','跨期退税或更正申报需结合原申报记录处理，不能自动计算负税额。');
 const vatThresholdMinor=quarter?30_000_000:10_000_000;const belowThreshold=salesMinor<vatThresholdMinor;
 const taxableEvents=events.filter(e=>e.treatment!=='exempt'&&e.treatment!=='special_case'&&(!belowThreshold||e.special));
 const onePercentBase=taxableEvents.filter(e=>e.treatment==='standard_1').reduce((sum,e)=>sum+e.net,0);const threePercentBase=taxableEvents.filter(e=>e.treatment==='standard_3').reduce((sum,e)=>sum+e.net,0);
 let vatMinor=Math.max(0,rateMinor(onePercentBase,100)+rateMinor(threePercentBase,300));
 // 城建税以应缴增值税计税；教育两附加另有“含临界值”的免征条件。
 const cityTaxMinor=rateMinor(vatMinor,Math.round(profile.cityTaxRate*10000),20000);
 const educationExempt=salesMinor<=vatThresholdMinor;
 const educationMinor=educationExempt?0:rateMinor(vatMinor,300,20000),localEducationMinor=educationExempt?0:rateMinor(vatMinor,200,20000);
 const surchargeMinor=cityTaxMinor+educationMinor+localEducationMinor;
 const year=endDate.slice(0,4),endMonth=Number(endDate.slice(5,7));
 for(const t of state.transactions.filter(t=>t.date>=`${year}-01-01`&&t.date<=endDate)){if(t.kind==='unclassified')issue('UNCLASSIFIED_TRANSACTION','往来流水尚未分类',`${t.date} ${t.counterparty}`);if(!(t.kind==='bank_interest'?state.vouchers.some(v=>v.sourceType==='transaction'&&v.sourceId===t.id&&v.status==='posted'&&v.date<=endDate):sourcePosted('transaction',t.id)))issue('YTD_TRANSACTION_MISSING','年度累计流水未完整过账',`${t.date} ${t.counterparty}`);if(!t.reconciled)issue('YTD_TRANSACTION_UNRECONCILED','年度累计流水尚未核对',`${t.date} ${t.counterparty}`);}
 for(const i of state.invoices.filter(i=>i.status!=='void'&&i.recognitionDate>=`${year}-01-01`&&i.recognitionDate<=endDate)){if(i.status!=='confirmed'||(!i.replacesUnbilledTransactionId&&!sourcePosted('invoice',i.id)))issue('YTD_INVOICE_MISSING','年度累计发票未完整确认及过账',i.number);}
 let stampMinor=0;
 for(const c of state.contracts.filter(c=>c.signedDate&&inPeriod(c.signedDate,period)&&c.status!=='draft')){
  if(c.stampCategory==='unconfirmed'||c.stampCategory==='other'){issue('STAMP_CLASSIFICATION','合同印花税税目尚未确认',`${c.number||c.title} 需按合同实质确认税目、计税依据及申报周期。`);continue;}
  if(c.stampCategory==='technical')stampMinor+=rateMinor(c.stampBaseMinor,3,20000);
 }
 const vatReliefAdjustmentMinor=belowThreshold?Math.max(0,events.filter(e=>!e.special&&e.treatment!=='exempt').reduce((sum,e)=>sum+e.tax,0)):0;
 const taxAdjustments=state.vouchers.filter(v=>v.status==='posted'&&v.date<=endDate&&(v.sourceType==='tax_adjustment'&&v.sourceId===period||v.sourceType==='reversal'&&state.vouchers.some(o=>o.id===v.reversalOf&&o.sourceType==='tax_adjustment'&&o.sourceId===period)));
 const actualRelief=taxAdjustments.flatMap(v=>v.lines).filter(l=>l.accountCode==='5301').reduce((sum,l)=>sum+l.creditMinor-l.debitMinor,0);
 const actualDeductible=taxAdjustments.flatMap(v=>v.lines).filter(l=>l.accountCode==='5403').reduce((sum,l)=>sum+l.debitMinor-l.creditMinor,0);
 const actualPit=state.vouchers.filter(v=>v.status==='posted'&&v.date>=`${year}-01-01`&&v.date<=endDate&&(v.sourceType==='tax_adjustment'||v.sourceType==='reversal'&&state.vouchers.some(o=>o.id===v.reversalOf&&o.sourceType==='tax_adjustment'))).flatMap(v=>v.lines).filter(l=>l.accountCode==='3002').reduce((sum,l)=>sum+l.debitMinor-l.creditMinor,0);
 const sourceVat=events.filter(e=>e.treatment!=='exempt'&&e.treatment!=='special_case').reduce((sum,e)=>sum+e.tax,0);
 const vatRoundingMinor=vatMinor-(sourceVat-vatReliefAdjustmentMinor);
 if(Math.abs(vatRoundingMinor)>Math.max(events.length,1))issue('VAT_SOURCE_MISMATCH','票载税额与应缴税额口径需要复核','差异超过逐笔四舍五入可能范围，请核对税率、专票、免税与原票税额。');
 // Year-to-date calculations must exclude future posted entries in the same year.
 const yearState={...state,vouchers:state.vouchers.filter(v=>v.date<=endDate)};
 const ytd=deriveReport(yearState,year);
  const ytdRevenueMinor=ytd.revenueMinor,ytdExpenseMinor=ytd.expenseMinor,ytdBankInterestMinor=bankInterestIncomeMinor(yearState,year);
  // Interest is already a credit to financial expenses in the books. Reclassify both
  // PIT columns together so it is included in tax income exactly once, without VAT sales.
  const pitRevenueMinor=ytdRevenueMinor+ytdBankInterestMinor,pitExpenseMinor=ytdExpenseMinor+ytdBankInterestMinor;
 const businessStart=profile.registrationDate||`${year}-01-01`;const firstMonth=businessStart.slice(0,4)===year?Number(businessStart.slice(5,7)):1;
 const deductionMonths=Math.max(0,endMonth-Math.max(1,firstMonth)+1);
 const ownerDeductionMinor=profile.ownerDeductionElection==='business'?500_000*deductionMonths:0;
  const taxableIncomeMinor=Math.max(0,pitRevenueMinor-pitExpenseMinor+vatReliefAdjustmentMinor-actualRelief-surchargeMinor-stampMinor-vatRoundingMinor+actualDeductible+profile.pitAdjustmentMinor-ownerDeductionMinor-profile.pitOtherDeductionMinor);
 const pitBeforeReliefMinor=operatingIncomeTax(taxableIncomeMinor);
 if(profile.pitOtherReliefMinor>pitBeforeReliefMinor)issue('PIT_RELIEF_OVERFLOW','其他减免超过计算税额','请核对当年其他减免金额。');
 const pitReliefMinor=pitRelief(taxableIncomeMinor,Math.min(profile.pitOtherReliefMinor,pitBeforeReliefMinor));
 const pitMinor=Math.max(0,pitBeforeReliefMinor-profile.pitOtherReliefMinor-pitReliefMinor);
 const paymentReview=knownPitPayments(state,year,startDate),knownPitPaidMinor=paymentReview.paidMinor;blockers.push(...paymentReview.issues);
 if(recordedApiPitPayments(state,year,startDate).some(r=>r.paidMinor===null))issue('API_PIT_PAYMENT_AMOUNT_UNCONFIRMED','先前API经营所得缴款金额待核实','服务商已确认缴款状态但尚未给出可核验的实际税额。请查询缴款明细后重新同步，不能将未知金额当作零预缴。');
 if(recordedApiPitPayments(state,year).some(r=>r.cancelledAt&&(r.paidMinor===null||r.paidMinor-(r.refundedMinor??0)>0)&&periodRange(r.period).endDate<=endDate))issue('API_CANCELLED_PIT_BALANCE_UNRESOLVED','已作废经营所得仍有待核实资金','已作废申报的实缴事实仍保留；请核实官方退款或抵缴处理并登记本金处理凭证，未核实余额不自动当作新申报预缴。');
 if(profile.pitPrepaidMinor<knownPitPaidMinor)issue('PIT_PREPAYMENT_MISMATCH','累计预缴低于已登记缴款','本年先前期间已有经营所得缴款回执，请在设置中对照自然人电子税务局核对累计预缴，避免把已缴税款再次列为应补。');
 const pitPrepaidMinor=profile.pitPrepaidMinor,pitDueMinor=Math.max(0,pitMinor-pitPrepaidMinor),pitOverpaidMinor=Math.max(0,pitPrepaidMinor-pitMinor);
 const adjustmentLines:import('./types').VoucherLine[]=[];
 const pair=(debit:string,credit:string,delta:number)=>{if(delta===0)return;adjustmentLines.push({accountCode:delta>0?debit:credit,debitMinor:Math.abs(delta),creditMinor:0,description:'税费结算调整'},{accountCode:delta>0?credit:debit,debitMinor:0,creditMinor:Math.abs(delta),description:'税费结算调整'});};
 pair('2221','5301',vatReliefAdjustmentMinor-actualRelief);pair('5403','2221',surchargeMinor+stampMinor+vatRoundingMinor-actualDeductible);pair('3002','2221',pitMinor-actualPit);
 const adjustmentRequired=adjustmentLines.length>0;
 if(adjustmentRequired)issue('TAX_ADJUSTMENT_REQUIRED','税费计提或减免尚未入账','请生成税费调整凭证，审核过账后重新生成底稿。经营所得计算已考虑本次待入账调整。');
 if(checkPrevious){
  const currentN=quarter?Number(period.slice(-1)):Number(period.slice(5,7));
  for(let n=1;n<currentN;n++){const prior=quarter?`${year}-Q${n}`:`${year}-${String(n).padStart(2,'0')}`;const range=periodRange(prior);
   const active=state.vouchers.some(v=>v.date>=range.startDate&&v.date<=range.endDate)||state.contracts.some(c=>c.signedDate>=range.startDate&&c.signedDate<=range.endDate);if(!active)continue;
   const priorCalc=calculateTax(state,prior,false);if(priorCalc.adjustmentLines.some(l=>['5301','5403'].includes(l.accountCode)))issue('PRIOR_TAX_ADJUSTMENT_MISSING','前期税费及减免尚未完整入账',`${prior} 需要完成税费调整，才能正确计算本期累计经营所得。`);
  }
 }
 const deadline=taxDeadline(period);if(!deadline.dueDate)issue('DEADLINE_NOT_VERIFIED','申报截止日期待核实',deadline.dueDateNote,true);
 if(profile.accountingStart>`${year}-01`&&(!profile.registrationDate||profile.accountingStart>profile.registrationDate.slice(0,7)))issue('OPENING_YEAR_INCOMPLETE','年度累计数据不完整','账套起期晚于年初且不能证明为新登记主体。请补齐启用前的本年收入费用及累计预缴，不能仅凭本期数据申报经营所得。');
 if(pitOverpaidMinor)issue('PIT_OVERPAID','经营所得存在累计多缴参考额','多缴金额需通过官方申报及退抵税流程确认，不会自动冲抵其他税种。',true);
 const lines=[{code:'VAT-SALES',label:'本期不含税销售额',valueMinor:salesMinor,source:'已过账销项发票 + 已确认未开票收入，关联收款不重复累计'},
 {code:'VAT-PAYABLE',label:'增值税应纳税额',valueMinor:vatMinor,source:'2026年第10号、第4号；普通与专用发票分别处理'},
 {code:'CITY-TAX',label:'城市维护建设税',valueMinor:cityTaxMinor,source:'应缴增值税 × 所在地税率 × 50%'},
 {code:'EDUCATION',label:'教育费附加',valueMinor:educationMinor,source:'按销售额判断免征；适用时 × 3% × 50%'},
 {code:'LOCAL-EDUCATION',label:'地方教育附加',valueMinor:localEducationMinor,source:'按销售额判断免征；适用时 × 2% × 50%'},
  {code:'PIT-INCOME',label:'累计经营所得收入总额',valueMinor:pitRevenueMinor,source:'账面收入加经营账户存款利息；存款利息不计入增值税销售额'},
  {code:'PIT-COST',label:'累计经营所得成本费用',valueMinor:pitExpenseMinor,source:'账面净成本费用加回已冲减的存款利息，与收入同时重分类，不重复计税'},
  {code:'PIT-BANK-INTEREST',label:'其中：经营账户存款利息',valueMinor:ytdBankInterestMinor,source:'已过账结息及其冲销，账面冲减财务费用，经营所得计入收入总额'},
  {code:'PIT-TAXABLE',label:'累计经营所得应纳税所得额',valueMinor:taxableIncomeMinor,source:'经营所得收入总额 − 成本费用 + 纳税调整 − 确认扣除'},
  {code:'PIT-TOTAL',label:'累计应纳经营所得税额（减免后）',valueMinor:pitMinor,source:'经营所得分级税率，减其他减免和个体工商户优惠'},
  {code:'PIT-PREPAID',label:'经核对的累计已预缴税额',valueMinor:pitPrepaidMinor,source:'本年度设置中经核对的官方累计预缴，不能用本地测算额代替实缴'},
  {code:'PIT-KNOWN-PAID',label:'已登记的先前经营所得本金',valueMinor:knownPitPaidMinor,source:'已核实的先前所属期经营所得付款，按原件去重并扣除已核实退款'},
  {code:'PIT-DUE',label:'经营所得本期应缴参考额',valueMinor:pitDueMinor,source:'累计应纳税额减累计预缴；多预缴不自动抵减其他税种'},
  {code:'PIT-OVERPAID',label:'累计多缴参考额',valueMinor:pitOverpaidMinor,source:'累计预缴超过累计应纳的差额逐分保留，待官方核对退抵税，不代表已经退款'},
 {code:'STAMP',label:'印花税参考额',valueMinor:stampMinor,source:'已确认税目及计税依据；实际纳税期限按主管机关核定'}];
  return {period,startDate,endDate,...deadline,eligible:blockers.length===0,blockers,warnings,sourceRevision:state.financialRevision,salesMinor,ordinarySalesMinor,specialSalesMinor,exemptSalesMinor,vatThresholdMinor,belowThreshold,vatMinor,vatReliefAdjustmentMinor,adjustmentRequired,adjustmentLines,cityTaxMinor,educationMinor,localEducationMinor,surchargeMinor,ytdRevenueMinor,ytdExpenseMinor,ytdBankInterestMinor,pitRevenueMinor,pitExpenseMinor,ownerDeductionMinor,taxableIncomeMinor,pitBeforeReliefMinor,pitReliefMinor,pitMinor,pitPrepaidMinor,knownPitPaidMinor,pitDueMinor,pitOverpaidMinor,stampMinor,totalDueMinor:vatMinor+surchargeMinor+pitDueMinor+stampMinor,lines,sources:POLICY_SOURCES};
}
export const computeTax=calculateTax;

/** Annual operating-income reconciliation is a separate PIT return, never a second VAT return. */
export function calculateAnnualPit(state:PlatformState,yearInput:string|number):TaxCalculation {
 const year=String(yearInput);requireValue(/^20\d{2}$/.test(year),'INVALID_YEAR','请选择有效的汇算年度。');
 const period=year,{startDate,endDate}=periodRange(period),p=profileForTaxYear(state.profile,year);
 const blockers:CheckItem[]=[],warnings:CheckItem[]=[];const issue=(code:string,title:string,detail:string)=>blockers.push({code,title,detail,severity:'error',module:'tax'});
 blockers.push(...settlementReversalHistoryChecks(state,startDate,endDate));
 if(state.profile.taxAdjustmentYear!==Number(year))issue('TAX_ADJUSTMENT_YEAR_MISMATCH','年度扣除、调整与预缴设置不对应','请在设置中核实本纳税年度的数据；系统不会复用其他年度金额。');
 if(p.entityType!=='individual_business')issue('ANNUAL_ENTITY_UNSUPPORTED','当前年度底稿仅适用于个体经营所得','公司使用企业所得税汇算，自然人经营须单独核实身份。');
 if(p.collectionMethod!=='accounting')issue('COLLECTION_METHOD_UNSUPPORTED','年度自动汇算仅适用于查账征收','核定征收、定期定额和未确认征收方式需按主管机关要求办理。');
 if(!p.taxIdentityConfirmed||!p.name||!p.creditCode)issue('TAX_IDENTITY_UNCONFIRMED','主体与税务登记尚未确认','请补齐主体资料并确认税务登记。');
 if(!p.deductionsConfirmed||p.ownerDeductionElection==='unconfirmed')issue('PIT_DEDUCTIONS_UNCONFIRMED','年度扣除与调整尚未确认','请核实损失结转、税前扣除、纳税调整及是否有其他经营所得。多处经营需合并汇总，不能仅用本账套金额。');
 if(year<'2023'||year>'2027')issue('POLICY_OUT_OF_RANGE','经营所得优惠超出已核验期限','个体工商户 200 万元部分减半政策已核验至 2027 年底。');
 if(state.legacyMigration&&!state.legacyMigration.reviewedAt)issue('MIGRATION_NOT_REVIEWED','旧版资料尚未复核','请先完成迁移资料审查。');
 if(p.accountingStart>`${year}-01`&&(!p.registrationDate||p.accountingStart>p.registrationDate.slice(0,7)))issue('OPENING_YEAR_INCOMPLETE','年度数据未完整覆盖','请补齐本年建账前的账务数据及期初累计信息。');
 for(const t of state.transactions.filter(t=>inPeriod(t.date,year))){if(t.kind==='unclassified')issue('UNCLASSIFIED_TRANSACTION','往来流水尚未分类',`${t.date} ${t.counterparty}`);if(!t.reconciled)issue('YTD_TRANSACTION_UNRECONCILED','本年流水尚未核对',`${t.date} ${t.counterparty}`);if(!state.vouchers.some(v=>v.sourceType==='transaction'&&v.sourceId===t.id&&v.status==='posted'))issue('YTD_TRANSACTION_MISSING','本年流水尚未过账',`${t.date} ${t.counterparty}`);}
 for(const i of state.invoices.filter(i=>i.status!=='void'&&inPeriod(i.recognitionDate,year))){if(i.status!=='confirmed'||(!i.replacesUnbilledTransactionId&&!state.vouchers.some(v=>v.sourceType==='invoice'&&v.sourceId===i.id&&v.status==='posted')))issue('YTD_INVOICE_MISSING','本年发票尚未完整入账',i.number);}
 if(state.vouchers.some(v=>inPeriod(v.date,year)&&v.status!=='posted'))issue('YTD_UNPOSTED','本年仍有未审核或过账凭证','所有年度业务及调整凭证须审核过账。');
 if(year>='2026')for(let n=1;n<=(p.taxPeriod==='quarterly'?4:12);n++){
  const prior=p.taxPeriod==='quarterly'?`${year}-Q${n}`:`${year}-${String(n).padStart(2,'0')}`;const r=periodRange(prior);
  if(!state.vouchers.some(v=>v.date>=r.startDate&&v.date<=r.endDate)&&!state.contracts.some(c=>c.signedDate>=r.startDate&&c.signedDate<=r.endDate))continue;
  const calc=calculateTax(state,prior,false);if(calc.adjustmentLines.some(l=>['5301','5403'].includes(l.accountCode)))issue('PRIOR_TAX_ADJUSTMENT_MISSING','本年减免收益或税费未完整入账',`${prior} 的税费调整会影响年度经营所得。`);
 }
  const report=deriveReport(state,year),ytdRevenueMinor=report.revenueMinor,ytdExpenseMinor=report.expenseMinor,ytdBankInterestMinor=bankInterestIncomeMinor(state,year);
  const pitRevenueMinor=ytdRevenueMinor+ytdBankInterestMinor,pitExpenseMinor=ytdExpenseMinor+ytdBankInterestMinor;
 const partialYear=p.registrationDate.startsWith(year)&&p.registrationDate.slice(5,7)!=='01';
 if(p.ownerDeductionElection==='business'&&partialYear&&(p.annualOwnerDeductionMinor===null||!p.annualOwnerDeductionNote.trim()))issue('ANNUAL_OWNER_DEDUCTION_UNCONFIRMED','年中开业的年度费用扣除需单独确认','预缴按实际月份计算；年度汇算请核实可扣基本费用0至6万元并记录依据，不自动沿用预缴折算额。');
 const ownerDeductionMinor=p.ownerDeductionElection==='business'?(partialYear?(p.annualOwnerDeductionMinor??0):6_000_000):0;
  const taxableIncomeMinor=Math.max(0,pitRevenueMinor-pitExpenseMinor+p.pitAdjustmentMinor-ownerDeductionMinor-p.pitOtherDeductionMinor);
 const pitBeforeReliefMinor=operatingIncomeTax(taxableIncomeMinor);if(p.pitOtherReliefMinor>pitBeforeReliefMinor)issue('PIT_RELIEF_OVERFLOW','其他减免超过计算税额','请复核年度减免依据及数值。');
 const pitReliefMinor=pitRelief(taxableIncomeMinor,Math.min(p.pitOtherReliefMinor,pitBeforeReliefMinor));const pitMinor=Math.max(0,pitBeforeReliefMinor-p.pitOtherReliefMinor-pitReliefMinor);
 const paymentReview=knownPitPayments(state,year),knownPitPaidMinor=paymentReview.paidMinor;blockers.push(...paymentReview.issues);
 if(recordedApiPitPayments(state,year).some(r=>r.paidMinor===null))issue('API_PIT_PAYMENT_AMOUNT_UNCONFIRMED','本年API经营所得缴款金额待核实','已取得缴款状态但实际税额尚未核实，请先查询并同步缴款明细后再年度汇算。');
 if(recordedApiPitPayments(state,year).some(r=>r.cancelledAt&&(r.paidMinor===null||r.paidMinor-(r.refundedMinor??0)>0)))issue('API_CANCELLED_PIT_BALANCE_UNRESOLVED','已作废经营所得资金尚未核实','本年作废申报仍有未核实退回或抵缴的实缴本金，请先按官方结果处理后再年度汇算。');
 if(p.pitPrepaidMinor<knownPitPaidMinor)issue('PIT_PREPAYMENT_MISMATCH','年度累计预缴低于已登记缴款','本年度已有经营所得预缴回执，请核对设置中的累计预缴与官方记录，避免重复计税。');
 const pitPrepaidMinor=p.pitPrepaidMinor,pitDueMinor=Math.max(0,pitMinor-pitPrepaidMinor),pitOverpaidMinor=Math.max(0,pitPrepaidMinor-pitMinor);
 const accrued=state.vouchers.filter(v=>v.status==='posted'&&inPeriod(v.date,year)&&(v.sourceType==='tax_adjustment'||v.sourceType==='reversal'&&state.vouchers.some(o=>o.id===v.reversalOf&&o.sourceType==='tax_adjustment'))).flatMap(v=>v.lines).filter(l=>l.accountCode==='3002').reduce((sum,l)=>sum+l.debitMinor-l.creditMinor,0);
 const delta=pitMinor-accrued;const adjustmentLines:import('./types').VoucherLine[]=delta?[{accountCode:delta>0?'3002':'2221',debitMinor:Math.abs(delta),creditMinor:0,description:'经营所得年度税额调整'},{accountCode:delta>0?'2221':'3002',debitMinor:0,creditMinor:Math.abs(delta),description:'经营所得年度税额调整'}]:[];
 const adjustmentRequired=!!delta;if(adjustmentRequired)issue('TAX_ADJUSTMENT_REQUIRED','年度经营所得税额尚未完成调整','请生成年度税费调整凭证并审核过账，再重新生成年度汇算底稿。');
 if(pitOverpaidMinor)warnings.push({code:'PIT_OVERPAID',severity:'warning',title:'年度存在多缴参考额',detail:'请在自然人电子税务局核实申请退抵税，平台不自动冲抵其他税种。',module:'tax'});
 warnings.push({code:'ANNUAL_SCOPE',severity:'info',title:'年度汇算范围',detail:'本底稿不重复计算增值税及印花税。跨主体经营、境外所得、以前年度亏损等须在汇算前核实并汇总。',module:'tax'});
  const lines=[{code:'PIT-YTD-REVENUE',label:'年度账面收入',valueMinor:ytdRevenueMinor,source:'全年已过账收入，含已确认税费减免收益'},{code:'PIT-YTD-EXPENSE',label:'年度账面成本费用',valueMinor:ytdExpenseMinor,source:'全年已过账净成本费用，存款利息已冲减财务费用，不含业主个人所得税'},{code:'PIT-BANK-INTEREST',label:'其中：经营账户存款利息',valueMinor:ytdBankInterestMinor,source:'已过账结息及其冲销；同时重分类经营所得收入和成本，不重复计税'},{code:'PIT-INCOME',label:'年度经营所得收入总额',valueMinor:pitRevenueMinor,source:'年度账面收入加经营账户存款利息'},{code:'PIT-COST',label:'年度经营所得成本费用',valueMinor:pitExpenseMinor,source:'年度账面净成本费用加回已冲减的存款利息'},{code:'PIT-TAXABLE',label:'年度应纳税所得额',valueMinor:taxableIncomeMinor,source:'经营所得收入总额 − 成本费用 + 调整 − 确认扣除'},{code:'PIT-TOTAL',label:'年度应纳经营所得税额',valueMinor:pitMinor,source:'经营所得五级税率及个体减免'},{code:'PIT-PREPAID',label:'年度累计已预缴税额',valueMinor:pitPrepaidMinor,source:'经用户核对的官方累计预缴金额'},{code:'PIT-KNOWN-PAID',label:'已登记的年度经营所得本金',valueMinor:knownPitPaidMinor,source:'已核实的本年度经营所得预缴，按原件去重并扣除已核实退款'},{code:'PIT-DUE',label:'年度应补税额',valueMinor:pitDueMinor,source:'年度应纳税额减累计预缴'},{code:'PIT-OVERPAID',label:'年度多缴参考额',valueMinor:pitOverpaidMinor,source:'多缴差额逐分保留，待官方汇算及退抵税核实，不代表已经退款'}];
  return {period,startDate,endDate,dueDate:`${Number(year)+1}-03-31`,dueDateNote:'经营所得法定年度汇算期限为次年3月31日前；届时以官方期限和依法顺延通知为准。',eligible:blockers.length===0,blockers,warnings,sourceRevision:state.financialRevision,salesMinor:0,ordinarySalesMinor:0,specialSalesMinor:0,exemptSalesMinor:0,vatThresholdMinor:0,belowThreshold:false,vatMinor:0,vatReliefAdjustmentMinor:0,adjustmentRequired,adjustmentLines,cityTaxMinor:0,educationMinor:0,localEducationMinor:0,surchargeMinor:0,stampMinor:0,ytdRevenueMinor,ytdExpenseMinor,ytdBankInterestMinor,pitRevenueMinor,pitExpenseMinor,ownerDeductionMinor,taxableIncomeMinor,pitBeforeReliefMinor,pitReliefMinor,pitMinor,pitPrepaidMinor,knownPitPaidMinor,pitDueMinor,pitOverpaidMinor,totalDueMinor:pitDueMinor,lines,sources:POLICY_SOURCES.filter(s=>s.id.startsWith('pit')||s.id==='deduction-election'||s.id==='bank-interest-accounting')};
}
