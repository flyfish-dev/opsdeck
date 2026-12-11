import type { Invoice, PlatformState, Transaction } from '../core/types';

export type TransactionEntrySource = { type: 'new' } | { type: 'contract' | 'invoice'; id: string };
export interface TransactionEntry {
  draft: Partial<Pick<Transaction, 'kind' | 'counterparty' | 'amountMinor' | 'contractId' | 'invoiceId' | 'description' | 'taxTreatment' | 'exemptionReason'>>;
  notice: string;
}

export function invoicePaymentKind(invoice: Invoice): Transaction['kind'] {
  return invoice.direction === 'sales'
    ? invoice.redOf ? 'customer_refund' : 'business_income'
    : invoice.redOf ? 'supplier_refund' : 'business_expense';
}

export function invoiceUnsettledMinor(state: PlatformState, invoice: Invoice, editingId = ''): number {
  if (invoice.status !== 'confirmed' || invoice.replacesUnbilledTransactionId) return 0;
  const original = invoice.redOf ? state.invoices.find(item => item.id === invoice.redOf) : invoice;
  if (!original) return 0;
  const redInvoices = state.invoices.filter(item => item.redOf === original.id && item.status === 'confirmed');
  const redIds = new Set(redInvoices.map(item => item.id));
  const transactions = state.transactions.filter(item => item.id !== editingId);
  const paid = transactions.filter(item => item.invoiceId === original.id || item.id === original.replacesUnbilledTransactionId)
    .reduce((sum, item) => sum + item.amountMinor, 0);
  const refunded = transactions.filter(item => redIds.has(item.invoiceId)).reduce((sum, item) => sum + item.amountMinor, 0);
  const netInvoiced = original.grossMinor - redInvoices.reduce((sum, item) => sum + item.grossMinor, 0);
  if (!invoice.redOf) return Math.max(0, netInvoiced - paid + refunded);
  const alreadyAllocated = transactions.filter(item => item.invoiceId === invoice.id).reduce((sum, item) => sum + item.amountMinor, 0);
  return Math.max(0, Math.min(invoice.grossMinor - alreadyAllocated, paid - refunded - netInvoiced));
}

/** Prepare an editable entry only. Bank facts and accounting actions always require a save. */
export function prepareTransactionEntry(state: PlatformState, source: TransactionEntrySource): TransactionEntry {
  if (source.type === 'new') return { draft: {}, notice: '' };
  if (source.type === 'invoice') {
    const invoice = state.invoices.find(item => item.id === source.id);
    if (!invoice || invoice.status !== 'confirmed') throw new Error('请先确认发票，再登记对应收付款。');
    if (invoice.replacesUnbilledTransactionId) throw new Error('这张发票已关联补票前的收款，不应重复登记。');
    const amountMinor = invoiceUnsettledMinor(state, invoice);
    if (amountMinor <= 0) throw new Error(invoice.redOf ? '这张红字发票没有尚待退回的已收付款，请先核对原票、退款和银行流水。' : '这张发票已结清或已由红字冲减，请先查看已有收付款。');
    return {
      draft: {
        kind: invoicePaymentKind(invoice), counterparty: invoice.counterparty, amountMinor,
        contractId: invoice.contractId, invoiceId: invoice.id,
        description: `${invoice.redOf ? '红字退款' : invoice.direction === 'sales' ? '发票收款' : '发票付款'} · ${invoice.number}`,
        taxTreatment: invoice.taxTreatment, exemptionReason: invoice.exemptionReason,
      },
      notice: '已带入发票与尚未关联的金额。请按实际银行收付款调整金额、日期，并上传回单；保存前不会记账。',
    };
  }
  const contract = state.contracts.find(item => item.id === source.id);
  if (!contract || contract.status === 'cancelled' || contract.status === 'closed') throw new Error('合同不存在、已取消或已关闭，请重新核对收款业务。');
  const invoices = state.invoices.filter(invoice => invoice.contractId === contract.id && invoice.direction === 'sales' && !invoice.redOf && invoiceUnsettledMinor(state, invoice) > 0);
  if (invoices.length === 1) return prepareTransactionEntry(state, { type: 'invoice', id: invoices[0].id });
  return {
    draft: { kind: 'business_income', counterparty: contract.customer, contractId: contract.id, description: contract.title },
    notice: invoices.length > 1
      ? '已带入合同和客户。本合同有多张未收齐发票，请选择本次收款对应的发票，核对金额与银行到账日期。'
      : '已带入合同和客户。请按实际到账填写金额；尚未履约的预收款请选择“客户预收款”，避免提前确认收入。',
  };
}
