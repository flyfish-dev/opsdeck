import { createEmptyState } from '../core/state';
import { parseMoney, validDate } from '../core/money';
import type { PlatformState, Contract, Invoice, Transaction, Voucher, Attachment } from '../core/types';
import { sha256 } from './backup';
import { putBlob, readLegacyFile } from './storage';

type LegacyRow = Record<string, unknown>;
export type LegacyData = Record<string, LegacyRow[]>;
const text = (r: LegacyRow, key: string) => String(r[key] ?? '');
const monetary = (r: LegacyRow, key: string) => {
  const value = Number(r[key] ?? 0);
  if (!Number.isFinite(value)) throw new Error(`旧数据金额无法迁移：${key}`);
  return parseMoney(value.toFixed(2));
};
const date = (r: LegacyRow, key: string, fallback = '') => {
  const v = text(r, key).slice(0, 10);
  return validDate(v) ? v : fallback;
};
const requiredDate = (r:LegacyRow,key:string,table:string) => {
  const value=text(r,key).slice(0,10);
  if(!validDate(value))throw new Error(`旧版${table}记录“${text(r,'id')}”的${key}无效（${text(r,key)||'空值'}），迁移已停止。原账套未修改，请先在旧版纠正该日期。`);
  return value;
};
interface MigrationIO { putBlob:(hash:string,bytes:Uint8Array)=>Promise<void>; readLegacyFile:(id:string)=>Promise<Uint8Array>; }

/** Never mutates old SQLite tables. A verbatim JSON archive accompanies every migrated account. */
export async function migrateLegacy(data: LegacyData, io:MigrationIO={putBlob,readLegacyFile}): Promise<PlatformState | null> {
  const profile = data.profiles?.[0];
  if (!profile?.name && !['contracts', 'invoices', 'transactions', 'vouchers', 'files'].some(k => data[k]?.length)) return null;
  const now = new Date().toISOString();
  const state = createEmptyState({ at: now });
  const warnings = ['旧版的已记账分录原样保留；请核对发票与收付款是否重复确认收入，并检查期初余额。', '旧版税务状态与年报草稿保存在迁移原件中，不自动转换为本版已申报状态。'];
  if (profile) state.profile = {
    ...state.profile, name: text(profile, 'name'), creditCode: text(profile, 'credit_code'),
    operatorName: text(profile, 'operator_name'), phone: text(profile, 'phone'), address: text(profile, 'address'),
    registrationDate: date(profile, 'register_date'), taxOffice: text(profile, 'tax_office'),
    bankName: text(profile, 'bank_name'), bankAccount: text(profile, 'bank_account_no'),
    taxpayerType: profile.taxpayer_type === 'general' ? 'general' : 'small_scale',
    taxPeriod: profile.tax_period === 'monthly' ? 'monthly' : 'quarterly',
  };
  const mapping = new Map<string, string>();
  for (const file of data.files ?? []) {
    try {
      const bytes = await io.readLegacyFile(text(file, 'id'));
      const hash = await sha256(bytes);
      await io.putBlob(hash, bytes);
      const attachment: Attachment = { id: text(file, 'id'), name: text(file, 'original_name'), size: bytes.length, mime: text(file, 'mime_type') || 'application/octet-stream', sha256: hash, storageKey: hash, createdAt: now };
      state.attachments.push(attachment); mapping.set(attachment.id, attachment.id);
    } catch (error) { warnings.push(`附件“${text(file, 'original_name')}”未迁移：${String(error)}。原文件未删除。`); }
  }
  const linked = (id: string): string[] => mapping.has(id) ? [id] : [];
  state.contracts = (data.contracts ?? []).map((r): Contract => ({
    id: text(r, 'id'), number: text(r, 'contract_no'), title: text(r, 'title'), customer: text(r, 'customer_name'), amountMinor: monetary(r, 'amount'),
    status: ({ in_progress: 'active', paid: 'accepted' } as Record<string, Contract['status']>)[text(r, 'status')] ?? (['draft', 'signed', 'accepted', 'closed'].includes(text(r, 'status')) ? text(r, 'status') as Contract['status'] : 'draft'),
    signedDate: date(r, 'sign_date'), startDate: date(r, 'start_date'), endDate: date(r, 'end_date'), dueDate: date(r, 'receivable_due_date'),
    stampCategory: 'unconfirmed', stampBaseMinor: 0, stampBasisNote: '', description: text(r, 'notes'), acceptanceCriteria: '', attachmentIds: linked(text(r, 'file_id')), createdAt: now, updatedAt: now,
  }));
  state.invoices = (data.invoices ?? []).map((r): Invoice => {
    const grossMinor = monetary(r, 'total_amount'), taxMinor = monetary(r, 'tax_amount');
    const rate = grossMinor === taxMinor ? 0 : taxMinor / (grossMinor - taxMinor);
    if (r.status === 'red') warnings.push(`红字发票${text(r, 'invoice_no')}需要人工关联对应蓝字发票；本版保留为草稿。`);
    return {
      id: text(r, 'id'), number: text(r, 'invoice_no'), code: text(r, 'invoice_code'), date: requiredDate(r, 'invoice_date', '发票'), recognitionDate: requiredDate(r, 'invoice_date', '发票'),
      direction: r.direction === 'sales' ? 'sales' : 'purchase', kind: /专|special/.test(text(r, 'invoice_type')) ? 'special' : 'normal',
      counterparty: text(r, r.direction === 'sales' ? 'buyer_name' : 'seller_name'), taxNo: text(r, r.direction === 'sales' ? 'buyer_tax_no' : 'seller_tax_no'),
      netMinor: grossMinor - taxMinor, taxMinor, grossMinor, taxTreatment: Math.abs(rate - 0.03) < .001 ? 'standard_3' : rate === 0 || Math.abs(rate - 0.01) < .001 ? 'standard_1' : 'special_case',
      exemptionReason: '', status: r.status === 'voided' ? 'void' : ['draft', 'red'].includes(text(r, 'status')) ? 'draft' : 'confirmed',
      verification: r.verify_status === 'failed' ? 'rejected' : 'pending', verificationNote: r.verify_status === 'verified' ? '旧版标记已验真，尚待补录查验证据。' : '',
      contractId: state.contracts.some(c => c.id === r.contract_id) ? text(r, 'contract_id') : '', redOf: '', attachmentIds: linked(text(r, 'file_id')),
      notes: r.status === 'red' ? '旧版红字标识待复核' : '', recognizeRevenue: true, replacesUnbilledTransactionId:'', purchaseAccountCode:'', createdAt: now, updatedAt: now,
    };
  });
  state.transactions = (data.transactions ?? []).map((r): Transaction => ({
    id: text(r, 'id'), date: requiredDate(r, 'txn_date', '流水'), kind: r.type === 'income' ? 'business_income' : r.type === 'expense' ? 'business_expense' : 'unclassified',
    amountMinor: monetary(r, 'amount'), counterparty: text(r, 'counterparty'), description: text(r, 'description'), category: text(r, 'category'), bankReference: text(r, 'source_row_id'),
    invoiceId: state.invoices.some(i => i.id === r.invoice_id) ? text(r, 'invoice_id') : '', contractId: state.contracts.some(c => c.id === r.contract_id) ? text(r, 'contract_id') : '',
    taxTreatment: 'standard_1', exemptionReason: '', filingId:'', attachmentIds: linked(text(r, 'attachment_id')), reconciled: false, createdAt: now, updatedAt: now,
  }));
  if (state.transactions.some(t => t.kind === 'unclassified')) warnings.push('旧版转账或未知类型流水保留为待确认往来。请逐笔确认实际业务类型后再生成凭证、结账或申报。');
  state.vouchers = (data.vouchers ?? []).map((r): Voucher => ({
    id: text(r, 'id'), number: text(r, 'voucher_no'), date: requiredDate(r, 'voucher_date', '凭证'), period: text(r, 'period'), summary: text(r, 'summary'),
    status: r.status === 'posted' ? 'posted' : 'draft', sourceType: ['invoice', 'transaction'].includes(text(r, 'source_type')) ? text(r, 'source_type') as Voucher['sourceType'] : 'manual', sourceId: text(r, 'source_id'),
    lines: (data.voucher_lines ?? []).filter(l => l.voucher_id === r.id).sort((a, b) => Number(a.line_no) - Number(b.line_no)).map(l => ({ accountCode: text(l, 'account_code'), debitMinor: monetary(l, 'debit'), creditMinor: monetary(l, 'credit'), description: text(l, 'description') })),
    attachmentIds: [], reversalOf: '', reviewedAt: r.status === 'posted' ? now : '', postedAt: r.status === 'posted' ? now : '', createdAt: now, updatedAt: now,
  }));
  state.periods = (data.fiscal_periods ?? []).map(r => ({ period: text(r, 'period'), status: r.status === 'closed' ? 'closed' : 'open', closedAt: text(r, 'closed_at'), closedBy: text(r, 'locked_by'), note: text(r, 'notes') }));
  const dates = [...state.transactions.map(t => t.date), ...state.invoices.map(i => i.date), ...state.vouchers.map(v => v.date)].sort();
  if (dates.length) state.profile.accountingStart = dates[0].slice(0, 7);
  const archive = new TextEncoder().encode(JSON.stringify({ schema: 'indiebiz.legacy.v8.readonly', exportedAt: now, originalTables: data }, null, 2));
  const hash = await sha256(archive); await io.putBlob(hash, archive);
  state.attachments.push({ id: crypto.randomUUID(), name: 'v0.8-完整原始资料.json', size: archive.length, mime: 'application/json', sha256: hash, storageKey: hash, createdAt: now });
  state.legacyMigration = { at: now, warnings };
  state.auditLog.push({ id: crypto.randomUUID(), at: now, actor: '本机迁移', action: 'migrate_v8', entityId: state.id, detail: '从v0.8只读迁移；旧表未更改，完整原始资料已归档。' });
  return state;
}
