import { parseMoney, validDate } from '../core/money';
import { TRANSACTION_KINDS, transactionDirection } from '../core/policy';
import type { PlatformAction, Transaction, TransactionKind } from '../core/types';
import { sha256 } from './backup';

export class TransactionImportCancelled extends Error {
  constructor() { super('已取消导入，账套未改变。'); this.name = 'TransactionImportCancelled'; }
}

export type TransactionDraft = Partial<Transaction> & Pick<Transaction, 'date'|'kind'|'amountMinor'|'counterparty'>;
export interface ImportPreview { fileName: string; rows: TransactionDraft[]; warnings: string[]; }
export function parseCsv(text: string): string[][] {
  const result: string[][] = [];
  let row: string[] = [], value = '', quoted = false, afterQuote = false;
  const firstLine = text.split(/\r?\n/)[0] ?? '';
  const delimiter = firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',';
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i+1] === '"') { value += '"'; i++; }
      else if (ch === '"') { quoted = false; afterQuote = true; }
      else value += ch;
    } else if (ch === '"' && value === '' && !afterQuote) quoted = true;
    else if (ch === delimiter) { row.push(value.trim()); value = ''; afterQuote = false; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i+1] === '\n') i++;
      row.push(value.trim()); if (row.some(x => x !== '')) result.push(row); row = []; value = ''; afterQuote = false;
    } else {
      if (afterQuote && ch.trim() !== '') throw new Error('CSV引号后存在无效内容，请检查文件格式。');
      if (!afterQuote) value += ch;
    }
  }
  if (quoted) throw new Error('CSV含未闭合引号，未导入任何数据。');
  row.push(value.trim()); if (row.some(x => x !== '')) result.push(row);
  return result;
}
const kindNames: Record<string, TransactionKind> = {
  '银行存款利息收入':'bank_interest','银行存款结息':'bank_interest','经营账户存款结息':'bank_interest',
  '利息':'unclassified','利息收入':'unclassified','存款利息':'unclassified','银行利息':'unclassified','结息':'unclassified','结息收入':'unclassified','理财收益':'unclassified','个人储蓄利息':'unclassified',
  '营业收入':'business_income','经营收款':'business_income','收入':'unclassified','收款':'unclassified','income':'unclassified',
  '经营支出':'business_expense','经营费用':'business_expense','经营付款':'business_expense','支出':'unclassified','付款':'unclassified','expense':'unclassified','待确认往来':'unclassified',
  '客户预付款':'customer_advance','预收款':'customer_advance','经营者投入':'owner_contribution','业主投入':'owner_contribution',
  '业主提款':'owner_draw','借入款项':'loan_received','归还借款':'loan_repaid','缴纳税款':'tax_payment','客户退款':'customer_refund','供应商退款':'supplier_refund',
};
const validKinds = TRANSACTION_KINDS.map(kind=>kind.value);
function normalizeDate(s: string): string {
  const trimmed=s.trim().replace(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/, '$1-$2-$3');
  let m=/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/.exec(trimmed);
  if (!m) m=/^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  return m ? `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}` : '';
}
export function transactionRows(table: string[][], sourceHash: string): { rows: TransactionDraft[]; warnings: string[] } {
  if (table.length < 2) throw new Error('文件没有可导入的数据行。');
  if (table.length > 5001) throw new Error('一次最多导入5000行，请按月份拆分文件。');
  const headers=table[0].map(h=>h.replace(/\s/g,''));
  const col=(names:string[])=>headers.findIndex(h=>names.includes(h));
  const dateCol=col(['日期','交易日期','交易时间','记账日期','date']);
  const amountCol=col(['金额','交易金额','发生额','amount']);
  const kindCol=col(['业务类型','收支类型','方向','类型','kind']);
  const incomeCol=col(['收入','收入金额','贷方发生额']);
  const expenseCol=col(['支出','支出金额','借方发生额']);
  const counterpartyCol=col(['交易对象','对方户名','对方名称','交易对手','客户名称','counterparty']);
  const descriptionCol=col(['摘要','用途','备注','说明','description']);
  const refCol=col(['流水号','银行流水号','交易流水号','参考号','bankReference']);
  if(dateCol<0 || (amountCol<0 && incomeCol<0 && expenseCol<0)) throw new Error('缺少日期或金额列。可使用“日期,业务类型,金额,交易对象,摘要,流水号”模板。');
  const warnings=new Set<string>();const rows:TransactionDraft[]=[];
  for(let i=1;i<table.length;i++) {
    const cells=table[i]; if(!cells.some(Boolean))continue;
    const rowNo=i+1;const date=normalizeDate(cells[dateCol]??'');
    if(!validDate(date))throw new Error(`第${rowNo}行日期无效，未导入任何数据。`);
    const rawKind=(cells[kindCol]??'').trim();
    let kind=kindNames[rawKind]??(validKinds.some(kind=>kind===rawKind)?rawKind as TransactionKind:undefined);
    let amountMinor=0,direction='';
    try {
      const incoming=incomeCol>=0&&cells[incomeCol]?parseMoney(cells[incomeCol]):0;
      const outgoing=expenseCol>=0&&cells[expenseCol]?parseMoney(cells[expenseCol]):0;
      if(incoming&&outgoing)throw new Error('同一行同时有收入和支出');
      if(incoming<0||outgoing<0)throw new Error('收入/支出金额不能为负数');
      if(incoming||outgoing){amountMinor=incoming||outgoing;direction=incoming?'银行流入':'银行流出';}
      else { const signed=parseMoney(cells[amountCol]??''); amountMinor=Math.abs(signed); if(signed<0)direction='银行流出'; }
      if(amountMinor===0)throw new Error('金额不能为零');
    }catch(error){throw new Error(`第${rowNo}行金额无效：${error instanceof Error?error.message:String(error)}。未导入任何数据。`);}
    if(rawKind&&!kind)throw new Error(`第${rowNo}行包含无法识别的业务类型“${rawKind}”，请按模板填写。`);
    kind=kind??'unclassified';
    if(direction&&kind!=='unclassified'&&transactionDirection(kind)!==(direction==='银行流入'?'in':'out'))throw new Error(`第${rowNo}行银行收支方向与业务类型不一致，请核对金额正负及收入、支出列。未导入任何数据。`);
    if(kind==='unclassified')warnings.add('银行流入/流出不能决定业务性质，相关行保留为待确认往来。请逐笔分类后再生成凭证、结账或申报。');
    if(['利息','利息收入','存款利息','银行利息','结息','结息收入','理财收益','个人储蓄利息'].includes(rawKind))warnings.add('利息或理财字样不能确认业务性质。请先区分本账套经营账户的普通存款结息、个人储蓄和投资收益，再逐笔分类。');
    if(kind==='bank_interest')warnings.add('已按明确的银行存款结息类型保留，请核对属于本账套经营账户的普通存款利息，不包含个人储蓄、理财或出借资金利息。');
    if(counterpartyCol<0||!cells[counterpartyCol])throw new Error(`第${rowNo}行缺少交易对象，请补充后导入。`);
    rows.push({date,kind,amountMinor,counterparty:cells[counterpartyCol],description:cells[descriptionCol]??'',bankReference:cells[refCol]?.trim()||`csv:${sourceHash}:${i}`,category:`导入待核对${direction?' · '+direction:''}`,reconciled:false,taxTreatment:'standard_1',attachmentIds:[]});
  }
  return {rows,warnings:[...warnings]};
}
export async function previewTransactionFile(file: File): Promise<ImportPreview> {
  if (file.size>10*1024*1024)throw new Error('流水文件不能超过10 MB。');
  const bytes=new Uint8Array(await file.arrayBuffer());
  const hash=await sha256(bytes);
  let table: string[][];
  if (/\.xlsx$/i.test(file.name)) {
    const {default:readExcelFile}=await import('read-excel-file/browser');
    const sheets=await readExcelFile(bytes,{worker:false});
    if(sheets.length!==1)throw new Error('流水文件需只保留一个待导入的工作表，避免遗漏其他工作表。');
    table=sheets[0].data.map(row=>row.map(cell=>cell instanceof Date?cell.toISOString().slice(0,10):cell==null?'':String(cell)));
  } else if (/\.(csv|tsv)$/i.test(file.name)) {
    let text:string;
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(bytes); } catch { text=new TextDecoder('gb18030').decode(bytes); }
    table=parseCsv(text);
  } else throw new Error('流水导入支持CSV、TSV和XLSX；旧版XLS请先另存为XLSX。');
  const parsed=transactionRows(table,hash);
  return {fileName:file.name,...parsed};
}
export const importActions=(rows:TransactionDraft[]):PlatformAction[]=>rows.map(transaction=>({type:'save_transaction',transaction}));
