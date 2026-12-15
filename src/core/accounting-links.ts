import type { CheckItem, Invoice, PlatformState, Transaction, Voucher } from './types';

export function invoiceIdentityKey(invoice: Pick<Invoice, 'code' | 'number'>): string {
  return `${invoice.code.trim()}|${invoice.number.trim()}`;
}

function repeatedSettlementReversalRoot(voucher: Voucher, vouchers: ReadonlyMap<string, Voucher>): Voucher | undefined {
  let current: Voucher | undefined = voucher, depth = 0;
  const visited = new Set<string>();
  while (current?.sourceType === 'reversal' && !visited.has(current.id)) {
    visited.add(current.id); depth += 1; current = vouchers.get(current.reversalOf);
  }
  return depth > 1 && current?.sourceType === 'settlement_adjustment' ? current : undefined;
}

export function isSettlementReversalChain(state: PlatformState, voucher: Voucher): boolean {
  return !!repeatedSettlementReversalRoot(voucher, new Map(state.vouchers.map(item => [item.id, item])));
}

/** Old posted journals stay readable. Diagnose unsupported history without guessing a repair. */
export function settlementReversalHistoryChecks(state: PlatformState, startDate: string, endDate: string): CheckItem[] {
  const vouchers = new Map(state.vouchers.map(item => [item.id, item]));
  return state.vouchers.flatMap(voucher => {
    if (voucher.status !== 'posted' || voucher.date < startDate || voucher.date > endDate) return [];
    const root = repeatedSettlementReversalRoot(voucher, vouchers);
    if (!root) return [];
    return [{ code: 'LEGACY_SETTLEMENT_REVERSAL_CHAIN', severity: 'error' as const,
      title: '历史关联更正冲销链需要人工核对', entityId: voucher.id, module: 'accounting',
      detail: `${voucher.number}（${voucher.date}）再次冲销了关联更正 ${root.number} 的冲销记录，凭证金额与发票关联可能不一致。请先导出包含附件的完整备份和原流水、整组凭证，交由会计人工核对，再按核对结果办理账务及必要的官方更正。软件未自动改写旧账，此类历史不能直接使用自动申报底稿。`,
    }];
  });
}

/** Suggestions are never applied automatically: matching party/amount is not proof of one business. */
export function matchingUnlinkedInvoices(state: PlatformState, transaction: Transaction): Invoice[] {
  if (transaction.invoiceId || !['business_income', 'business_expense'].includes(transaction.kind)) return [];
  if (state.invoices.some(invoice => invoice.status !== 'void' && invoice.replacesUnbilledTransactionId === transaction.id)) return [];
  const normalized = (value: string) => value.trim().replace(/\s+/g, '').toLocaleLowerCase();
  return state.invoices.filter(invoice => {
    if (invoice.status !== 'confirmed' || invoice.redOf || invoice.replacesUnbilledTransactionId) return false;
    if (invoice.direction !== (transaction.kind === 'business_income' ? 'sales' : 'purchase')) return false;
    if (invoice.recognitionDate.slice(0, 7) !== transaction.date.slice(0, 7)) return false;
    if (transaction.contractId && invoice.contractId && transaction.contractId !== invoice.contractId) return false;
    if (normalized(invoice.counterparty) !== normalized(transaction.counterparty) && !(transaction.contractId && transaction.contractId === invoice.contractId)) return false;
    const allocated = state.transactions.filter(item => item.id !== transaction.id && item.invoiceId === invoice.id).reduce((sum, item) => sum + item.amountMinor, 0);
    return transaction.amountMinor <= invoice.grossMinor - allocated;
  });
}

export function voucherBusinessPurpose(state: PlatformState, voucher: Voucher): string {
  if (voucher.sourceType === 'invoice') {
    const invoice = state.invoices.find(item => item.id === voucher.sourceId);
    if (invoice?.redOf) return '红字冲减原业务';
    return invoice?.direction === 'purchase' ? '确认采购与应付款' : '确认销售与应收款';
  }
  if (voucher.sourceType === 'transaction') {
    const transaction = state.transactions.find(item => item.id === voucher.sourceId);
    if (transaction?.kind === 'bank_interest') return '银行存款结息，冲减财务费用';
    const hasBusinessIncome = voucher.lines.some(line => ['5001', '5051'].includes(line.accountCode));
    const hasExpense = voucher.lines.some(line => ['5401', '5601', '5602', '5603'].includes(line.accountCode));
    if (hasBusinessIncome) return '收款并确认未开票收入';
    if (hasExpense) return '付款并确认成本费用';
    if (transaction?.invoiceId) return '收付款核销往来';
    return '记录资金往来';
  }
  if (voucher.sourceType === 'settlement_adjustment') return '补关联更正 · 不动银行余额';
  return ({ manual: '手工凭证', reversal: '冲销凭证', closing: '期间结转', tax_adjustment: '税费调整' } as const)[voucher.sourceType];
}
