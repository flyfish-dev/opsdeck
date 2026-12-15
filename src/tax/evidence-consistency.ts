import { money } from '../core/money';
import type { TaxJob, TaxManualEvidence } from './types';

/**
 * Independent documents never rewrite the provider result. Before finalizing or
 * mirroring that result, unresolved or contradictory new facts must be checked.
 * The same pure check is used by the gateway, the drawer and book sync.
 */
export function taxOfficialEvidenceIssues(job: Pick<TaxJob, 'receipts' | 'payment' | 'feedback' | 'externalReference' | 'taxpayerId' | 'taxKind' | 'period'>): string[] {
  const entries = job.receipts.filter(receipt => receipt.kind === 'official_evidence');
  if (!entries.length) return [];
  const issues = new Set<string>();
  const previous = new Map<string, typeof entries[number]>(), replaced = new Set<string>();
  for (const receipt of entries) {
    const predecessor = receipt.data?.replacesReceiptId;
    if (!receipt.id || previous.has(receipt.id) || receipt.source !== 'official_manual' || receipt.reference !== receipt.data?.reference) {
      issues.add('新增官方证明的记录标识或来源无效，请核对原始任务备份。');
    }
    if (predecessor !== undefined) {
      const original = typeof predecessor === 'string' ? previous.get(predecessor) : undefined;
      if (!original || replaced.has(original.id) || original.data?.kind !== receipt.data?.kind) {
        issues.add('新增官方证明的补充或更正链无效，请保留原件并核对原始记录。');
      } else replaced.add(original.id);
    }
    previous.set(receipt.id, receipt);
  }
  const active = entries.filter(receipt => !replaced.has(receipt.id));
  const payments: TaxManualEvidence[] = [];
  const minor = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 9_000_000_000_000;
  const baselineDue = job.payment.status === 'paid' && minor(job.payment.paidMinor) ? job.payment.paidMinor
    : job.payment.status === 'not_required' ? 0 : minor(job.payment.dueMinor) ? job.payment.dueMinor : null;
  for (const receipt of active) {
    const data = receipt.data as unknown as TaxManualEvidence;
    if (!data || !['declaration', 'payment'].includes(data.kind) || data.taxpayerId !== job.taxpayerId || data.taxKind !== job.taxKind || data.period !== job.period) {
      issues.add('新增官方证明的主体、税种或所属期尚未核实，请先核对原件。'); continue;
    }
    if (data.scopeConfirmed !== true) { issues.add('已有官方证明的范围仍待核实，请先核对单一税种及所属期。'); continue; }
    if (data.officialDueMinor !== null && (!minor(data.officialDueMinor) || baselineDue !== null && data.officialDueMinor !== baselineDue)) {
      issues.add('新增证明中的官方应缴与原确认结果不一致，请核对更正或退补税情况，原结果继续保留。');
    }
    if (data.kind === 'payment') {
      if (!minor(data.paidMinor) || data.paidMinor === 0) { issues.add('新增缴款证明的实际金额尚未核实。'); continue; }
      if (!minor(data.principalMinor)) issues.add('新增缴款证明的税款本金尚未核实，不能直接沿用原结果结案或回写。');
      else if (data.principalMinor !== data.paidMinor) issues.add('新增缴款证明包含尚未与原税款分清的其他金额，请核对本金、滞纳金或罚款。');
      payments.push(data);
    } else {
      if (data.noPaymentRequired === true && (data.officialDueMinor !== 0 || job.payment.status === 'paid' && (job.payment.paidMinor ?? 0) > 0)) {
        issues.add('新增无需缴款结论与已保存的实际缴款事实冲突，请分别核实申报及退抵税情况。');
      }
      if (data.referenceType === 'declaration_number' && job.feedback?.source === 'official_manual' && job.feedback.outcome !== 'cancelled'
        && job.externalReference && data.reference !== job.externalReference) {
        issues.add('新增申报证明编号与原人工核验的申报编号不一致，请核对是否为更正或另一份申报。');
      }
    }
  }
  if (payments.length) {
    const distinct = payments.length < 2 || payments.every(data => data.referenceType === 'payment_number')
      && new Set(payments.map(data => data.reference)).size === payments.length;
    if (!distinct) issues.add('多份完税、缴款或纳税材料可能对应同一笔付款，请核对逐笔缴款编号，不能直接累计后结案。');
    if (job.payment.status !== 'paid' || !minor(job.payment.paidMinor)) {
      issues.add('已保存新的实际缴款证明，但任务原缴款结果仍未核实一致；请先核对官方结果。');
    } else if (distinct) {
      const sum = payments.reduce((total, data) => total + BigInt(data.paidMinor!), 0n);
      if (sum > 9_000_000_000_000n || sum !== BigInt(job.payment.paidMinor)) {
        issues.add(`新增证明的实际缴款与原确认金额 ${money(job.payment.paidMinor)} 不一致，请保留分差并核对，不能直接结案或回写。`);
      }
      if (payments.length === 1 && payments[0].referenceType === 'payment_number' && job.payment.reference
        && !job.payment.reference.startsWith('QXY-QUERY:') && payments[0].reference !== job.payment.reference) {
        const hash = payments[0].evidence?.sha256;
        const sameOriginal = hash && job.receipts.some(receipt => receipt.kind === 'payment'
          && (receipt.data.evidence as { sha256?: string } | undefined)?.sha256 === hash);
        if (!sameOriginal) issues.add('新增逐笔缴款编号与原缴款编号不同，请核对是否为同一笔付款。');
      }
    }
  }
  return [...issues];
}
