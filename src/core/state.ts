import type {PlatformState, BusinessProfile} from './types';
import {uid} from './money';
export function defaultProfile(at=new Date().toISOString()): BusinessProfile {return {
 name:'',creditCode:'',operatorName:'',phone:'',address:'',registrationDate:'',taxOffice:'',bankName:'',bankAccount:'',
 entityType:'individual_business',taxpayerType:'small_scale',collectionMethod:'unconfirmed',taxPeriod:'quarterly',taxIdentityConfirmed:false,
 cityTaxRate:0.07,ownerDeductionElection:'unconfirmed',deductionsConfirmed:false,taxAdjustmentYear:Number(at.slice(0,4)),annualOwnerDeductionMinor:null,annualOwnerDeductionNote:'',pitAdjustmentMinor:0,pitOtherDeductionMinor:0,pitOtherReliefMinor:0,pitPrepaidMinor:0,
 accountingStart:at.slice(0,7),
};}
export function createEmptyState(options: {id?:string;at?:string;name?:string}|string={}):PlatformState {
 const o=typeof options==='string'?{name:options}:options;const at=o.at??new Date().toISOString();
 return {schemaVersion:9,id:o.id??uid(),revision:0,financialRevision:0,createdAt:at,updatedAt:at,profile:{...defaultProfile(at),name:o.name??''},contracts:[],invoices:[],transactions:[],vouchers:[],filings:[],periods:[],annualReports:[],attachments:[],auditLog:[],apiTaxRecords:[],demo:false};
}
