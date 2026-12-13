import { periodRange, validDate } from '../src/core/index.ts';
import { gate } from './forms.mjs';

function periodEnd(period) {
  try { return periodRange(period).endDate; } catch { return null; }
}

/**
 * Compare the current PIT calculation with durable payment facts, regardless
 * of which provider account recorded them. Call again with the transaction's
 * latest jobs immediately before recording a new submission intent.
 * This check performs no I/O and never changes a job, receipt or ledger.
 */
export function assertKnownPitPrepayments(context, jobs, config) {
  if (config.environment !== 'production' || context.taxKind !== 'pit_business_a') return;
  const taxpayerId = config.taxpayerId.trim().toUpperCase();
  const year = context.filing.period.slice(0, 4), targetEnd = context.calculation.endDate;
  const seen = new Map();
  for (const job of jobs) {
    if (job.environment !== 'production' || job.taxpayerId.trim().toUpperCase() !== taxpayerId || job.taxKind !== 'pit_business_a'
      || job.period.slice(0, 4) !== year || !['paid', 'archived', 'cancelled'].includes(job.status) || job.payment.status !== 'paid') continue;
    const labelEnd = periodEnd(job.period), end = job.snapshot?.calculation?.endDate;
    const cancelled = job.feedback?.outcome === 'cancelled';
    // A missing old snapshot must not silently discard an earlier payment.
    // Same-period cancellations also require a settled refund before refiling;
    // a valid later period, or an active same-period job, is checked elsewhere.
    const outsidePrior = labelEnd && (labelEnd > targetEnd || (labelEnd === targetEnd && !cancelled));
    if (outsidePrior && (!validDate(end) || end >= targetEnd)) continue;
    gate(labelEnd && validDate(end) && end === labelEnd, 'PRIOR_PAYMENT_PERIOD_UNVERIFIED',
      '同一纳税主体本年已缴任务缺少可核验的原始所属期，或所属期与原始计算快照不一致。请核对原申报回执和任务快照，不能忽略该实缴记录后继续申报。');
    gate(job.payment.paidMinor !== null, 'PRIOR_PAYMENT_UNKNOWN', '历史 API 申报的缴款金额尚未核实，不能重复抵扣或漏记预缴。');
    gate(job.payment.paidMinor === job.expectedTaxMinor, 'PRIOR_PRINCIPAL_UNRESOLVED', '历史实缴与申报税款本金不同，请先核实更正差额、滞纳金和罚款，不能全部计入经营所得预缴。');
    const mirrored = context.book.apiTaxRecords?.find(record => record.jobId === job.id);
    const refunded = mirrored?.refundedMinor ?? 0;
    gate(Number.isSafeInteger(refunded) && refunded >= 0 && refunded <= job.payment.paidMinor, 'REFUND_AMOUNT_INVALID', '累计退回本金必须在该任务已核实的实缴本金范围内。');
    const reference = cancelled ? job.receipts.filter(receipt => receipt.kind === 'declaration').at(-1)?.reference : job.externalReference;
    if (mirrored) gate(mirrored.environment === job.environment && mirrored.taxpayerId === job.taxpayerId && mirrored.taxKind === job.taxKind
      && mirrored.period === job.period && mirrored.sourceBookId === job.sourceBookId && mirrored.sourceBookId === context.book.id
      && mirrored.sourceFilingId === job.sourceFilingId && mirrored.sourceFinancialRevision === job.financialRevision
      && mirrored.externalReference === reference && mirrored.paidMinor === job.payment.paidMinor,
      'PRIOR_RECORD_MISMATCH', '账本中的历史申报与网关原始任务或实缴本金不一致，请重新核验并同步原始回执。');
    if (refunded > 0) gate(job.followUps.some(f => f.kind === 'refund' && f.status === 'completed' && f.evidence && f.externalReference === mirrored.refundReference
      && mirrored.refundAttachmentIds?.some(id => context.book.attachments.some(attachment => attachment.id === id && attachment.sha256 === f.evidence.sha256))),
      'REFUND_EVIDENCE_NOT_LINKED', '本地退回本金尚未关联已办结的官方退款凭证，请同步退款跟进后再核对预缴。');
    gate(!cancelled || refunded === job.payment.paidMinor, 'CANCELLED_REFUND_UNRESOLVED', '历史已缴申报已正式作废，须先同步并核清原税款退款本金；不能遗漏已缴事实或默认自动冲回。');
    const key = reference || job.id, net = job.payment.paidMinor - refunded, previous = seen.get(key);
    gate(!previous || previous.scope === job.submissionScopeKey && previous.paid === job.payment.paidMinor && previous.net === net,
      'PRIOR_REFERENCE_CONFLICT', '不同历史申报复用了同一官方编号或金额存在冲突，请核对原件，不能覆盖后继续计算累计预缴。');
    seen.set(key, { scope: job.submissionScopeKey, paid: job.payment.paidMinor, net });
  }
  const known = [...seen.values()].reduce((sum, item) => sum + item.net, 0);
  gate(context.calculation.pitPrepaidMinor >= known, 'PREPAYMENT_BELOW_KNOWN_API', '本地累计预缴少于已核实的历史 API 缴款，请同步回执并更新预缴后再申报。');
}
