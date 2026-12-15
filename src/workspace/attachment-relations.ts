import type { PlatformState } from '../core/types';

const taxKinds: Record<string, string> = { vat_small: '增值税及附加', pit_business_a: '经营所得预缴', pit_business_b: '经营所得汇算', pit_business_c: '多处经营汇总', stamp: '印花税', financial_statements: '财务报表' };

export function attachmentRelations(state: PlatformState, id: string): string[] {
  const relations = [
    ...state.contracts.filter(c => c.attachmentIds.includes(id)).map(c => `合同 · ${c.title}`),
    ...state.invoices.filter(i => i.attachmentIds.includes(id)).map(i => `发票 · ${i.number}`),
    ...state.transactions.filter(t => t.attachmentIds.includes(id)).map(t => `流水 · ${t.date} ${t.counterparty}`),
    ...state.vouchers.filter(v => v.attachmentIds.includes(id)).map(v => `凭证 · ${v.number}`),
    ...state.filings.filter(f => f.receiptAttachmentIds.includes(id) || f.paymentAttachmentIds.includes(id)).map(f => `申报回执 · ${f.period}`),
    ...(state.annualReports ?? []).filter(r => r.receiptAttachmentIds.includes(id)).map(r => `工商年报 · ${r.year}`),
  ];
  for (const filing of state.filings) for (const proof of filing.officialEvidence ?? []) {
    if (proof.attachmentIds.includes(id)) relations.push(`官方${proof.kind === 'payment' ? '缴款证明' : '申报证明'} · ${filing.period} · ${taxKinds[proof.taxKind] ?? proof.taxKind}`);
  }
  for (const record of state.apiTaxRecords ?? []) {
    const suffix = `${record.period} · ${taxKinds[record.taxKind] ?? record.taxKind}`;
    if (record.receiptAttachmentIds.includes(id)) relations.push(`API 申报回执 · ${suffix}`);
    if (record.paymentAttachmentIds.includes(id)) relations.push(`API 缴款凭证 · ${suffix}`);
    if (record.cancellationAttachmentIds?.includes(id)) relations.push(`API 作废凭证 · ${suffix}`);
    if (record.refundAttachmentIds?.includes(id) || record.refunds?.some(refund => refund.attachmentIds.includes(id))) relations.push(`API 退税凭证 · ${suffix}`);
  }
  return [...new Set(relations)];
}
