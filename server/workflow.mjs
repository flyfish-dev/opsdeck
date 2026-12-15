import { createHash, randomUUID } from 'node:crypto';
import { parsePitTaxCertificates } from './certificates.mjs';
import { normalizeOfficialEvidence, activeOfficialReceipts, sameOfficialDocument, assertOfficialEvidenceNotReused } from './official-evidence.mjs';
import { taxOfficialEvidenceIssues } from '../src/tax/evidence-consistency.ts';

/** Durable filing states. A transport acknowledgement is never tax-bureau success. */
export const TAX_KINDS = Object.freeze(['vat_small', 'pit_business_a', 'pit_business_b', 'pit_business_c', 'stamp', 'financial_statements']);
export const JOB_STATUSES = Object.freeze(['draft', 'reviewed', 'submitting', 'processing', 'unknown', 'succeeded', 'payment_due', 'paid', 'failed', 'cancelled', 'archived']);
const SUBMITTED = new Set(['submitting', 'processing', 'unknown', 'succeeded', 'payment_due', 'paid', 'archived']);
const FINAL_SUCCESS = new Set(['succeeded', 'payment_due', 'paid']);
const blocksSubmission = job => SUBMITTED.has(job.status) && !(job.status === 'archived' && job.feedback?.outcome === 'cancelled');
const MAX_MINOR = 9_000_000_000_000;

export class TaxWorkflowError extends Error {
  constructor(code, message) { super(message); this.name = 'TaxWorkflowError'; this.code = code; this.statusCode = 409; }
}
function fail(code, message) { throw new TaxWorkflowError(code, message); }
function requireThat(condition, code, message) { if (!condition) fail(code, message); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function text(value, field, limit = 500) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.length <= limit, 'INVALID_INPUT', `${field}不能为空或超出长度限制。`);
  return value.trim();
}
function minor(value, field, nullable = false) {
  if (nullable && (value === null || value === undefined)) return null;
  requireThat(Number.isSafeInteger(value) && value >= 0 && value <= MAX_MINOR, 'INVALID_AMOUNT', `${field}必须是有效的非负整数分金额。`);
  return value;
}
function revision(value) { requireThat(Number.isSafeInteger(value) && value >= 0, 'INVALID_REVISION', '账本版本无效。'); return value; }
function timestamp(value = new Date().toISOString()) {
  const candidate = typeof value === 'function' ? value() : value;
  requireThat(typeof candidate === 'string' && !Number.isNaN(Date.parse(candidate)), 'INVALID_DATE', '操作时间无效。');
  return new Date(candidate).toISOString();
}
function clone(value) { return JSON.parse(canonicalJson(value)); }
/** Stable key order, strict JSON values: no NaN, sparse arrays, undefined or prototype objects. */
export function canonicalJson(value) {
  const seen = new Set();
  function visit(item, depth = 0) {
    requireThat(depth <= 80, 'INVALID_PAYLOAD', '申报报文嵌套过深。');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number') {
      requireThat(Number.isFinite(item), 'INVALID_PAYLOAD', '申报报文不能包含非有限数值。');
      return JSON.stringify(item);
    }
    requireThat(typeof item === 'object' && item !== null && !seen.has(item), 'INVALID_PAYLOAD', '申报报文必须是有限的纯 JSON。');
    seen.add(item);
    let encoded;
    if (Array.isArray(item)) {
      requireThat(Object.keys(item).length === item.length, 'INVALID_PAYLOAD', '申报报文不能包含稀疏数组。');
      encoded = `[${item.map(child => visit(child, depth + 1)).join(',')}]`;
    } else {
      requireThat(object(item), 'INVALID_PAYLOAD', '申报报文必须是普通 JSON 对象。');
      encoded = `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${visit(item[key], depth + 1)}`).join(',')}}`;
    }
    seen.delete(item);
    return encoded;
  }
  return visit(value);
}
export function hashJson(value) { return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex'); }
function scope(input) {
  return { provider: 'qixiangyun', environment: input.environment, tenantId: input.tenantId, taxpayerId: input.taxpayerId, taxKind: input.taxKind, period: input.period };
}
export function computeIdempotencyKey(input) {
  return hashJson({ ...scope(input), sourceBookId: input.sourceBookId, financialRevision: input.financialRevision, formHash: input.formHash ?? hashJson(input.payload) });
}
export function computeSubmissionScopeKey(input) { return hashJson(scope(input)); }
function audit(job, type, from, message, at, actor = '本机操作员', requestId, details) {
  const entry = { id: randomUUID(), at, type, actor, from, to: job.status, message };
  if (requestId) entry.requestId = String(requestId);
  if (details) entry.details = clone(details);
  job.events.push(entry);
}
function receipt(job, kind, feedback, at) {
  const data = clone(feedback.raw);
  const reference = kind === 'payment' ? feedback.paymentReference || feedback.reference || feedback.taskId : feedback.reference || feedback.taskId;
  const sha256 = hashJson(data);
  if (!job.receipts.some(item => item.kind === kind && item.sha256 === sha256 && item.reference === reference)) {
    job.receipts.push({ id: randomUUID(), kind, source: 'provider', reference, obtainedAt: at, sha256, data });
  }
}
function validateEvidenceFile(input) {
  requireThat(object(input), 'EVIDENCE_REQUIRED', '请上传可核验的正式办理凭证。');
  const evidence = clone(input);
  text(evidence.name, '凭证名称', 300); text(evidence.mime, '凭证格式', 100);
  const base64 = text(evidence.base64, '凭证内容', 8_400_000);
  requireThat(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64), 'INVALID_EVIDENCE', '凭证编码无效。');
  const data = Buffer.from(base64, 'base64');
  requireThat(data.byteLength > 0 && data.byteLength <= 6_000_000, 'INVALID_EVIDENCE', '正式办理凭证应为 6 MB 以内的非空文件。');
  requireThat(createHash('sha256').update(data).digest('hex') === evidence.sha256, 'INVALID_EVIDENCE', '办理凭证摘要校验失败。');
  return evidence;
}
function manualReceipt(job, kind, evidence, reference, reason, at) {
  const data = { evidence, reason, recordedSource: 'official_manual' };
  const sha256 = hashJson(data);
  if (!job.receipts.some(item => item.kind === kind && item.sha256 === sha256 && item.reference === reference)) job.receipts.push({ id: randomUUID(), kind, source: 'official_manual', reference, obtainedAt: at, sha256, data });
}
function applyManualEvidence(job, input, at) {
  const data = normalizeOfficialEvidence(input, job, validateEvidenceFile);
  const entries = job.receipts.filter(item => item.kind === 'official_evidence');
  const active = activeOfficialReceipts(job);
  const same = active.find(item => hashJson(item.data) === hashJson(data));
  if (same) return '这份证明已保存；本次未重复登记金额，申报与缴款结论保持不变。';
  const prior = data.replacesReceiptId ? active.find(item => item.id === data.replacesReceiptId) : undefined;
  requireThat(!data.replacesReceiptId || prior && prior.data.kind === data.kind, 'OFFICIAL_CORRECTION_INVALID', '请选择同一事项当前有效的记录补充或更正；历史记录不能被覆盖或重复更正。');
  const lineage = new Set();
  for (let item = prior; item; item = entries.find(entry => entry.id === item.data.replacesReceiptId)) lineage.add(item.id);
  requireThat(!entries.some(item => !lineage.has(item.id) && sameOfficialDocument(item.data, data)), 'OFFICIAL_EVIDENCE_DUPLICATE', '此原件或编号已有记录。请从原记录补充或更正，避免重复累计缴款。');
  requireThat(entries.length < 80 && entries.reduce((sum, item) => sum + item.data.evidence.base64.length, 0) + data.evidence.base64.length <= 48_000_000,
    'OFFICIAL_EVIDENCE_LIMIT', '本任务的官方证明已达数量或容量限制，请先导出原件备份。');
  job.receipts.push({ id: randomUUID(), kind: 'official_evidence', source: 'official_manual', reference: data.reference, obtainedAt: at, sha256: hashJson(data), data });
  return data.replacesReceiptId ? '已追加补充或更正证明，原件与历史均保留；原申报及缴款结论不变。' : '已独立保存官方证明；未推断申报成功、税款结清或发起扣款，待核实事项继续保留。';
}
function applyManualResolution(job, input, at) {
  requireThat(object(input), 'INVALID_MANUAL_RESOLUTION', '人工核验结果格式无效。');
  requireThat(['unknown', 'processing', 'succeeded', 'payment_due', 'paid', 'failed', 'archived'].includes(job.status), 'INVALID_TRANSITION', '仅已提交的申报任务可以登记官方办理结果。');
  requireThat(input.confirmation === job.taxpayerId, 'CONFIRMATION_REQUIRED', '请输入本次核验主体的完整纳税人识别号。');
  requireThat(['succeeded', 'payment_due', 'paid', 'cancelled'].includes(input.outcome), 'INVALID_MANUAL_RESOLUTION', '人工核验的办理结果无效。');
  const reason = text(input.reason, '人工核验说明', 5000), reference = text(input.externalReference, '官方办理编号', 500);
  requireThat(reason.length >= 4 && reference.length >= 3, 'MANUAL_REVIEW_REQUIRED', '请完整填写官方办理编号以及人工核验说明。');
  const due = minor(input.dueMinor, '官方应缴税额'), declarationEvidence = validateEvidenceFile(input.declarationEvidence);
  const priorPaid = job.payment.status === 'paid';
  if (priorPaid) requireThat(['paid', 'cancelled'].includes(input.outcome), 'PAYMENT_REGRESSION', '已有真实缴款事实，不能通过人工核验改为未缴；退款需独立凭证。');
  const originalPayment = clone(job.payment);
  let paymentEvidence, paid = null;
  if (input.outcome === 'paid') {
    paid = minor(input.paidMinor, '官方实缴税额');
    requireThat(paid === due, 'PAYMENT_AMOUNT_MISMATCH', '已缴款核验需实缴税额与该申报当前应缴税额一致；部分缴款、滞纳金或退款请分项核实。');
    requireThat(!priorPaid || originalPayment.paidMinor === null || originalPayment.paidMinor === paid, 'PAYMENT_REGRESSION', '历史实缴金额不能直接修改，退税或更正需要保留独立办理事实。');
    const paymentReference = text(input.paymentReference, '官方缴款凭证号', 500);
    paymentEvidence = validateEvidenceFile(input.paymentEvidence);
    job.payment = { status: 'paid', dueMinor: due, paidMinor: paid, reference: paymentReference, updatedAt: at };
    manualReceipt(job, 'payment', paymentEvidence, paymentReference, reason, at);
  } else if (input.outcome === 'cancelled') {
    requireThat(due === 0, 'CANCELLATION_AMOUNT', '正式作废后该申报剩余应缴应为零；如仍有欠税，请先核实税局办理结果。');
    requireThat(input.paidMinor == null || input.paidMinor === originalPayment.paidMinor || (!priorPaid && input.paidMinor === 0), 'CANCELLATION_PAYMENT', '作废凭证不能新增或更改缴款金额，请单独核验实际付款。');
    if (priorPaid) {
      job.payment = originalPayment;
      if (!job.followUps.some(item => item.kind === 'refund' && item.status === 'open')) job.followUps.push({ id: randomUUID(), kind: 'refund', status: 'open', note: '原申报已缴后作废。原缴款事实仍保留，请核实税局退税或抵缴结果，并另行核对银行回款；作废不会自动冲回现金。', externalReference: '', createdAt: at, completedAt: '' });
    } else job.payment = { status: 'not_required', dueMinor: 0, paidMinor: 0, reference: '', updatedAt: at };
  } else if (input.outcome === 'payment_due') {
    requireThat(input.noPaymentRequired !== true && (input.paidMinor == null || input.paidMinor === 0), 'CONFLICTING_PAYMENT', '待缴款不能同时声明无需缴款或已经缴款。');
    job.payment = { status: 'due', dueMinor: due, paidMinor: null, reference: '', updatedAt: at };
  } else if (input.noPaymentRequired === true) {
    requireThat(due === 0 && (input.paidMinor == null || input.paidMinor === 0), 'CONFLICTING_PAYMENT', '明确无需缴款须应缴与实缴均为零。');
    job.payment = { status: 'not_required', dueMinor: 0, paidMinor: 0, reference: '', updatedAt: at };
  } else {
    requireThat(input.paidMinor == null || input.paidMinor === 0, 'CONFLICTING_PAYMENT', '仅核验申报成功时不能同时登记已缴款金额。');
    job.payment = { status: 'unknown', dueMinor: due, paidMinor: null, reference: '', updatedAt: at };
  }
  const raw = { recordedSource: 'official_manual', officialReference: reference, reason, declarationEvidence, ...(paymentEvidence ? { paymentEvidence } : {}) };
  job.feedback = { source: 'official_manual', outcome: input.outcome, taskId: job.providerTaskId, reference, message: `人工核验官方凭证：${reason}`, receivedAt: at, dueMinor: due, paidMinor: job.payment.paidMinor, paymentReference: job.payment.reference, noPaymentRequired: job.payment.status === 'not_required', raw };
  job.externalReference = reference; job.status = input.outcome; job.completedAt ||= at;
  job.lastError = due !== job.expectedTaxMinor && input.outcome !== 'cancelled' ? '官方核验金额与原始底稿不同，已保留两者；请分清税款本金、滞纳金和更正差额后处理账务，不能直接抵扣或重复计提。' : '';
  manualReceipt(job, input.outcome === 'cancelled' ? 'cancellation' : 'declaration', declarationEvidence, reference, reason, at);
  return `人工核验并登记官方${input.outcome === 'cancelled' ? '作废' : '申报及缴款'}结果；仅保存既有事实，未调用申报、扣款或作废接口。`;
}

function assertSnapshot(job, event) {
  requireThat(event.financialRevision === job.financialRevision && event.formHash === job.formHash, 'STALE_SNAPSHOT', '账务版本或申报表内容已变更，请重新生成并复核。');
  requireThat(hashJson(job.payload) === job.formHash, 'PAYLOAD_TAMPERED', '申报表与已保存的摘要不一致，已阻止提交。');
}

export function createJob(input, options = {}) {
  requireThat(object(input), 'INVALID_INPUT', '申报任务内容无效。');
  const at = timestamp(options.now);
  requireThat(input.environment === 'production' || input.environment === 'sandbox', 'INVALID_ENVIRONMENT', '申报环境无效。');
  requireThat(TAX_KINDS.includes(input.taxKind), 'INVALID_TAX_KIND', '不支持的申报事项。');
  requireThat(input.environment !== 'sandbox' || input.taxKind.startsWith('pit_business_'), 'SANDBOX_UNSUPPORTED', '企享云沙箱仅支持个税产品，不能在沙箱提交企业税。');
  requireThat(object(input.payload) && Object.keys(input.payload).length > 0, 'EMPTY_FORM', '完整申报表不能为空。');
  const period = text(input.period, '所属期', 20);
  requireThat(/^\d{4}(?:-(?:0[1-9]|1[0-2]|Q[1-4]))?$/.test(period), 'INVALID_PERIOD', '所属期格式无效。');
  const payload = clone(input.payload);
  requireThat(Buffer.byteLength(canonicalJson(payload), 'utf8') <= 2_000_000, 'PAYLOAD_TOO_LARGE', '申报表超过 2 MB。');
  const job = {
    schemaVersion: 1, id: options.id ? text(options.id, '任务编号', 100) : randomUUID(), provider: 'qixiangyun', environment: input.environment,
    tenantId: text(input.tenantId, '服务商主体编号', 200), taxpayerId: text(input.taxpayerId, '纳税人识别号', 100), taxpayerName: String(input.taxpayerName || ''),
    taxKind: input.taxKind, period, sourceBookId: text(input.sourceBookId, '账本编号', 200), sourceFilingId: text(input.sourceFilingId, '申报底稿编号', 200),
    financialRevision: revision(input.financialRevision), snapshot: clone(input.snapshot ?? {}), payload,
    formHash: hashJson(payload), idempotencyKey: '', submissionScopeKey: '', expectedTaxMinor: minor(input.expectedTaxMinor ?? 0, '预计税额'),
    status: 'draft', providerTaskId: '', externalReference: '', attempts: 0, lastError: '', createdAt: at, updatedAt: at,
    reviewedAt: '', submittedAt: '', completedAt: '', archivedAt: '',
    payment: { status: 'unknown', dueMinor: null, paidMinor: null, reference: '', updatedAt: '' },
    feedback: null, receipts: [], events: [], followUps: [],
  };
  requireThat(object(job.snapshot), 'INVALID_SNAPSHOT', '账务快照格式无效。');
  job.idempotencyKey = computeIdempotencyKey(job);
  job.submissionScopeKey = computeSubmissionScopeKey(job);
  audit(job, 'created', '', '已保存所属期、账务版本与完整申报表摘要。', at);
  validateJob(job);
  return job;
}

function assertNoDuplicateChannelSubmission(jobs, candidate) {
  for (const other of jobs) {
    if (other.id === candidate.id) continue;
    if (other.submissionScopeKey === candidate.submissionScopeKey && blocksSubmission(other)) {
      fail('DUPLICATE_SUBMISSION', `该主体、税种和所属期已有申报任务（${other.id}）。请查询原任务；更正或作废应走对应办理流程。`);
    }
  }
}

/**
 * A production filing belongs to the taxpayer, not to a provider account.
 * Compare business fields without changing persisted v1 hashes or bindings.
 * Sandbox accounts retain their separate test scopes.
 */
function businessPeriod(job) {
  if (job.taxKind !== 'pit_business_a') return job.period;
  const match = /^(\d{4})(?:-(0[1-9]|1[0-2]|Q[1-4]))?$/.exec(job.period);
  if (!match) return job.period;
  // PIT A is cumulative (from the verified opening date in its first year).
  // September and Q3 have the same cut-off despite different ledger labels.
  const month = !match[2] ? 12 : match[2].startsWith('Q') ? Number(match[2].slice(1)) * 3 : Number(match[2]);
  return `${match[1]}-${String(month).padStart(2, '0')}`;
}

function sameProductionFiling(left, right) {
  return left.environment === 'production' && right.environment === 'production'
    && left.taxpayerId.trim().toUpperCase() === right.taxpayerId.trim().toUpperCase()
    && left.taxKind === right.taxKind && businessPeriod(left) === businessPeriod(right);
}

/** Called inside the durable store transaction before recording begin_submit. */
export function assertNoDuplicateSubmission(jobs, candidate) {
  assertNoDuplicateChannelSubmission(jobs, candidate);
  for (const other of jobs) {
    const unverifiedOfficial = activeOfficialReceipts(other).length > 0 && !FINAL_SUCCESS.has(other.status)
      && other.status !== 'archived' && other.feedback?.outcome !== 'cancelled';
    const samePitYear = other.environment === 'production' && candidate.environment === 'production'
      && other.taxpayerId.trim().toUpperCase() === candidate.taxpayerId.trim().toUpperCase()
      && other.taxKind === 'pit_business_a' && candidate.taxKind === 'pit_business_a' && other.period.slice(0, 4) === candidate.period.slice(0, 4);
    if (other.id !== candidate.id && unverifiedOfficial && (sameProductionFiling(other, candidate) || samePitYear)) {
      fail('OFFICIAL_EVIDENCE_REQUIRES_REVIEW', `已有官方证明记录（${other.id}）尚未完成结果核验。请先查清原申报及本金，不能重复申报或遗漏累计预缴。`);
    }
    if (other.id !== candidate.id && blocksSubmission(other) && sameProductionFiling(other, candidate)) {
      fail('DUPLICATE_SUBMISSION', `该纳税主体、税种和所属期已有申报任务（${other.id}）。更换服务商账户或接入通道不能重复申报，请恢复原任务的绑定查询原任务，或登记经核验的正式办理结果。`);
    }
    if (other.id === candidate.id || other.environment !== 'production' || candidate.environment !== 'production'
      || other.taxpayerId.trim().toUpperCase() !== candidate.taxpayerId.trim().toUpperCase()
      || other.taxKind !== 'pit_business_a' || candidate.taxKind !== 'pit_business_a'
      || other.period.slice(0, 4) !== candidate.period.slice(0, 4) || !blocksSubmission(other)) continue;
    // All A returns for this single-operator model are cumulative. A successful
    // remote list can lag a local send, so another period must not race an
    // unresolved request or drop a prior payment that has not been verified.
    if (['submitting', 'processing', 'unknown'].includes(other.status)) {
      fail('PIT_YEAR_UNRESOLVED', `本年度经营所得仍有已发送但结果未核实的任务（${other.id}）。请先核验原申报，再准备或提交其他期间，避免累计申报与预缴金额重叠。`);
    }
    if (businessPeriod(other) > businessPeriod(candidate)) {
      fail('PIT_LATER_PERIOD_ALREADY_FILED', `本年度后续期间已有经营所得申报任务（${other.id}）。请核实原申报及正式更正顺序，不能直接补报此前 A 表。`);
    }
    if (businessPeriod(other) < businessPeriod(candidate) && !['paid', 'not_required'].includes(other.payment.status)) {
      fail('PIT_PRIOR_PAYMENT_UNRESOLVED', `前期经营所得申报（${other.id}）的缴款仍未结清或核实。请先核对缴款及累计预缴，再自动报送后续期间。`);
    }
  }
}

function applyFeedback(job, input, at) {
  requireThat(object(input) && input.source === 'provider', 'INVALID_EVIDENCE', '只有服务商真实反馈可以更新税局申报状态。');
  const feedback = clone(input);
  const outcomes = ['processing', 'unknown', 'rejected', 'succeeded', 'payment_due', 'paid', 'cancelled'];
  requireThat(outcomes.includes(feedback.outcome), 'INVALID_FEEDBACK', '未知的服务商申报反馈状态。');
  text(feedback.taskId, '服务商任务编号', 500);
  requireThat(object(feedback.raw), 'INVALID_EVIDENCE', '服务商原始反馈不可缺失。');
  requireThat(job.providerTaskId && job.providerTaskId === feedback.taskId, 'TASK_ID_MISMATCH', '服务商反馈任务编号与本地任务不符。');
  requireThat(['processing', 'unknown', 'succeeded', 'payment_due', 'paid', 'failed'].includes(job.status), 'INVALID_TRANSITION', '当前任务不接受申报状态反馈。');
  const observed = timestamp(feedback.receivedAt || at);
  if (job.feedback && observed < job.feedback.receivedAt) {
    job.lastError = '收到较旧的服务商反馈，已保留现有申报状态并记录原始反馈。';
    return { message: job.lastError, details: { ignoredFeedback: feedback, reason: 'stale' } };
  }
  feedback.receivedAt = observed;
  // Late intermediate responses may not undo observed tax-bureau success or payment.
  if ((FINAL_SUCCESS.has(job.status) && ['processing', 'unknown', 'rejected'].includes(feedback.outcome)) || (job.status === 'paid' && ['succeeded', 'payment_due'].includes(feedback.outcome))) {
    job.lastError = '新反馈与已确认的申报或缴款状态冲突；已保留成功状态，请核查是否存在外部更正。';
    return { message: job.lastError, details: { ignoredFeedback: feedback, reason: 'status_regression' } };
  }
  if (feedback.outcome === 'cancelled') fail('UNSUPPORTED_CANCELLATION', '原申报查询不能直接作废任务；请归档独立的正式作废办理凭证。');
  job.feedback = feedback;
  job.lastError = '';
  if (feedback.reference) job.externalReference = text(feedback.reference, '申报回执号', 500);
  if (feedback.outcome === 'processing') job.status = 'processing';
  if (feedback.outcome === 'unknown') { job.status = 'unknown'; job.lastError = String(feedback.message || '税局申报状态仍不明确，请继续查询。'); }
  if (feedback.outcome === 'rejected') { job.status = 'failed'; job.lastError = String(feedback.message || '税局明确拒绝了此次申报。'); }
  if (['succeeded', 'payment_due', 'paid'].includes(feedback.outcome)) {
    job.status = feedback.outcome;
    job.completedAt ||= at;
    receipt(job, 'declaration', feedback, at);
    if (feedback.outcome === 'payment_due') {
      const due = minor(feedback.dueMinor, '税局待缴金额', true);
      // A zero amount alone is never evidence that a declaration requires no payment.
      job.payment = { status: 'due', dueMinor: due, paidMinor: null, reference: '', updatedAt: at };
    } else if (feedback.outcome === 'paid') {
      job.payment = { status: 'paid', dueMinor: minor(feedback.dueMinor, '税局应缴金额', true), paidMinor: minor(feedback.paidMinor, '实际缴款金额', true), reference: String(feedback.paymentReference || ''), updatedAt: at };
      receipt(job, 'payment', feedback, at);
    } else if (feedback.noPaymentRequired === true) {
      requireThat(feedback.dueMinor == null || feedback.dueMinor === 0, 'CONFLICTING_PAYMENT', '无需缴款标志与非零应缴金额冲突。');
      job.payment = { status: 'not_required', dueMinor: 0, paidMinor: 0, reference: '', updatedAt: at };
    } else if (job.payment.status !== 'paid' && job.payment.status !== 'due') {
      job.payment = { status: 'unknown', dueMinor: minor(feedback.dueMinor, '税局应缴金额', true), paidMinor: null, reference: '', updatedAt: at };
    }
  }
}

export function taxCertificateContext(job) {
  requireThat(job.environment === 'production' && job.taxKind === 'pit_business_a', 'CERTIFICATE_SCOPE', '完税证明只从已核验的生产环境经营所得 A 表任务获取。');
  requireThat(['paid', 'archived'].includes(job.status) && job.feedback?.outcome !== 'cancelled' && job.attempts === 1,
    'CERTIFICATE_NOT_PAID', '先取得本次申报的实际缴款结果；无需缴款或已作废任务不能获取此完税证明。');
  requireThat(job.payment.status === 'paid' && Number.isSafeInteger(job.payment.paidMinor) && job.payment.paidMinor > 0
    && job.receipts.some(item => item.kind === 'declaration') && job.receipts.some(item => item.kind === 'payment'),
    'CERTIFICATE_NOT_PAID', '缺少可核验的实际缴款金额、申报凭证或缴款证据。');
  const investors = job.payload.yjns?.yjnssb?.tzzxxlb;
  requireThat(Array.isArray(investors) && investors.length === 1, 'CERTIFICATE_INVESTOR', '完税证明必须绑定原申报唯一经营者。');
  const iso = value => {
    requireThat(typeof value === 'string' && /^\d{8}$/.test(value), 'CERTIFICATE_PERIOD', '原申报累计所属期不完整。');
    return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  };
  return { investor: { xm: investors[0].xm, zzlx: investors[0].zzlx, zzhm: investors[0].zzhm }, jobId: job.id,
    requestedPeriod: { startDate: iso(job.payload.skssqq), endDate: iso(job.payload.skssqz) } };
}

/** All mutations return a new value. Persist this value before making an external request. */
export function transitionJob(original, event, options = {}) {
  validateJob(original);
  requireThat(object(event), 'INVALID_EVENT', '申报任务操作无效。');
  const job = clone(original), from = job.status, at = timestamp(options.now), actor = String(event.actor || '本机操作员');
  let message = '', auditDetails;
  switch (event.type) {
    case 'review':
      requireThat(['draft', 'reviewed'].includes(job.status), 'INVALID_TRANSITION', '只有未提交的草稿可以复核。');
      assertSnapshot(job, event);
      requireThat(event.acknowledged === true, 'REVIEW_REQUIRED', '请确认已核对完整申报表与税务认定。');
      job.status = 'reviewed'; job.reviewedAt = at; message = '已核对账务快照、完整表单与申报目标。';
      break;
    case 'begin_submit':
      requireThat(job.status === 'reviewed', 'INVALID_TRANSITION', '必须先复核申报表；受理中或结果未知的任务不能重复提交。');
      requireThat(activeOfficialReceipts(job).length === 0, 'OFFICIAL_EVIDENCE_REQUIRES_REVIEW', '此任务已有官方证明。请先核对原申报结果，不能因为本地尚未提交而重复申报。');
      assertSnapshot(job, event);
      requireThat(event.confirmation === job.taxpayerId, 'CONFIRMATION_REQUIRED', '请输入本次申报主体的完整纳税人识别号确认提交。');
      job.status = 'submitting'; job.attempts += 1; job.submittedAt = at;
      requireThat(job.attempts === 1, 'DUPLICATE_SUBMISSION', '同一任务只能发起一次申报请求。');
      message = '提交意图已持久化，等待服务商受理；此时尚未确认税局申报成功。';
      break;
    case 'accepted':
      requireThat(['submitting', 'unknown', 'processing'].includes(job.status), 'INVALID_TRANSITION', '当前状态不能登记服务商受理任务。');
      text(event.taskId, '服务商任务编号', 500);
      requireThat(!job.providerTaskId || job.providerTaskId === event.taskId, 'TASK_ID_MISMATCH', '服务商任务编号不可替换。');
      job.providerTaskId = event.taskId; job.status = 'processing'; job.lastError = '';
      message = String(event.message || '服务商已受理，等待逐税种税局结果。');
      break;
    case 'transport_unknown':
      requireThat(['submitting', 'processing', 'unknown'].includes(job.status), 'INVALID_TRANSITION', '当前任务不在请求确认阶段。');
      job.status = job.providerTaskId ? 'processing' : 'unknown';
      job.lastError = String(event.message || '连接中断，尚不能确认是否已提交；请查询原任务，勿重复提交。');
      message = job.lastError;
      break;
    case 'provider_rejected':
      requireThat(job.status === 'submitting' && !job.providerTaskId, 'INVALID_TRANSITION', '只有发送后明确拒绝受理且没有任务编号时才能登记受理失败。');
      job.status = 'failed'; job.lastError = String(event.message || '服务商明确拒绝受理此次请求。'); message = job.lastError;
      break;
    case 'feedback': {
      const result = applyFeedback(job, event.feedback, at);
      message = result?.message || String(event.feedback.message || '已同步服务商原始反馈。'); auditDetails = result?.details;
      break;
    }
    case 'tax_certificate': {
      const context = taxCertificateContext(job);
      const parsed = parsePitTaxCertificates(event.raw, context);
      let added = 0;
      for (const file of parsed.certificates) {
        if (job.receipts.some(item => item.kind === 'tax_certificate' && item.data.sha256 === file.sha256)) continue;
        const stored = job.receipts.filter(item => item.kind === 'tax_certificate');
        requireThat(stored.length < 8 && stored.reduce((sum, item) => sum + item.data.byteLength, 0) + file.byteLength <= 4 * 1024 * 1024,
          'CERTIFICATE_LIMIT', '本任务保存的完税证明已达数量或容量限制，请保留原件并联系维护人员。');
        const data = clone(file);
        job.receipts.push({ id: file.id, kind: 'tax_certificate', source: 'provider', reference: parsed.requestId, obtainedAt: at, sha256: hashJson(data), data });
        added++;
      }
      message = added ? `已保存 ${added} 份服务商返回的完税证明 PDF。所属期仅绑定请求参数，未自动核验 PDF 正文或数字签名。` : '本次返回的完税证明已保存，按 PDF 摘要去重；原申报与缴款状态保持不变。';
      auditDetails = { operation: 'pitTaxCertificate', requestId: parsed.requestId, certificateCount: parsed.certificates.length, added,
        requestedPeriod: context.requestedPeriod, periodVerification: 'request_context_only', ignoredResults: clone(parsed.ignoredResults) };
      break;
    }
    case 'manual_resolution':
      message = applyManualResolution(job, event.resolution, at); auditDetails = { recordedSource: 'official_manual', outcome: event.resolution.outcome };
      break;
    case 'manual_evidence':
      message = applyManualEvidence(job, event.evidence, at); auditDetails = { recordedSource: 'official_manual', kind: event.evidence.kind, factsOnly: true };
      break;
    case 'query_error':
      requireThat(!['draft', 'reviewed', 'cancelled', 'archived'].includes(job.status), 'INVALID_TRANSITION', '此任务无需查询申报结果。');
      job.lastError = String(event.message || '暂时无法查询申报结果，已保留原有状态。'); message = job.lastError;
      break;
    case 'archive': {
      const cancelled = job.status === 'cancelled' && job.feedback?.outcome === 'cancelled';
      requireThat(FINAL_SUCCESS.has(job.status) || cancelled, 'ARCHIVE_BLOCKED', '需先取得真实申报成功或正式作废结果。');
      const evidenceIssues = taxOfficialEvidenceIssues(job);
      requireThat(evidenceIssues.length === 0, 'OFFICIAL_EVIDENCE_UNRESOLVED', evidenceIssues.join(' '));
      const kind = cancelled ? 'cancellation' : 'declaration';
      requireThat(job.receipts.some(item => item.kind === kind && ['provider', 'official_manual'].includes(item.source)) && job.feedback && (cancelled || FINAL_SUCCESS.has(job.feedback.outcome)), 'ARCHIVE_BLOCKED', '缺少可核验的官方结果及原始凭证。');
      requireThat(job.payment.status === 'not_required' || (job.payment.status === 'paid' && job.receipts.some(item => item.kind === 'payment' && ['provider', 'official_manual'].includes(item.source))), 'ARCHIVE_BLOCKED', '仍需确认缴款结果或税局明确无需缴款后才能归档。');
      requireThat(!job.followUps.some(item => item.status === 'open'), 'ARCHIVE_BLOCKED', '尚有未完成的更正、缴款或其他跟进事项。');
      job.status = 'archived'; job.archivedAt = at; message = cancelled ? '已归档正式作废凭证及后续办理事实，保留原始提交记录。' : '已归档申报报文、官方反馈及缴款状态证据。';
      break;
    }
    case 'cancel_draft':
      requireThat(['draft', 'reviewed'].includes(job.status), 'INVALID_TRANSITION', '本地取消仅适用于从未向服务商提交的草稿。');
      message = text(event.reason, '取消原因', 2000); job.status = 'cancelled';
      break;
    case 'follow_up': {
      requireThat(['correction', 'cancellation', 'refund', 'payment', 'support'].includes(event.kind), 'INVALID_FOLLOW_UP', '跟进事项类型无效。');
      requireThat(!['draft', 'reviewed'].includes(job.status) && (job.status !== 'cancelled' || job.attempts === 1 && job.feedback?.outcome === 'cancelled'), 'INVALID_TRANSITION', '提交后才能登记申报办理跟进。');
      const note = text(event.note, '办理说明', 5000);
      if (event.followUpId) {
        const existing = job.followUps.find(item => item.id === event.followUpId);
        requireThat(existing && existing.status === 'open' && existing.kind === event.kind, 'INVALID_FOLLOW_UP', '待完成的跟进事项不存在或已结束。');
        const evidence = validateEvidenceFile(event.evidence);
        existing.status = 'completed'; existing.note += `\n办结：${note}`; existing.externalReference = text(event.externalReference, '外部办理编号', 500);
        existing.evidence = evidence; existing.completedAt = at; message = '已保存人工办理凭证；原始 API 申报事实保持可追溯。';
      } else {
        job.followUps.push({ id: randomUUID(), kind: event.kind, status: 'open', note, externalReference: String(event.externalReference || ''), createdAt: at, completedAt: '' });
        message = '已建立办理跟进事项，请通过服务商或官方渠道完成并上传凭证。';
      }
      break;
    }
    default: fail('UNKNOWN_EVENT', '不支持的申报任务操作。');
  }
  if (event.providerError && ['query_error', 'transport_unknown', 'provider_rejected'].includes(event.type)) auditDetails = { providerError: clone(event.providerError) };
  job.updatedAt = at;
  audit(job, event.type, from, message, at, actor, event.requestId || event.feedback?.requestId, auditDetails);
  validateJob(job);
  return job;
}

export function recoverInterruptedJobs(jobs, options = {}) {
  return jobs.map(job => job.status === 'submitting'
    ? transitionJob(job, { type: 'transport_unknown', actor: '系统恢复', message: '上次进程在提交阶段中断，不能确定税局是否收到请求。请查询服务商任务或联系支持核实，不可重新提交。' }, options)
    : clone(job));
}

/** Validate persisted data before use; corrupt or tampered snapshots fail closed. */
export function validateJob(job) {
  requireThat(object(job) && job.schemaVersion === 1 && job.provider === 'qixiangyun', 'INVALID_STORE', '申报任务结构或版本无效。');
  text(job.id, '任务编号', 100); text(job.tenantId, '服务商主体编号', 200); text(job.taxpayerId, '纳税人识别号', 100);
  text(job.sourceBookId, '账本编号', 200); text(job.sourceFilingId, '底稿编号', 200); text(job.period, '所属期', 20);
  requireThat(['production', 'sandbox'].includes(job.environment) && TAX_KINDS.includes(job.taxKind) && JOB_STATUSES.includes(job.status), 'INVALID_STORE', '申报任务的环境、事项或状态无效。');
  requireThat(job.environment !== 'sandbox' || job.taxKind.startsWith('pit_business_'), 'INVALID_STORE', '企业税不能使用个税沙箱。');
  requireThat(object(job.payload) && object(job.snapshot), 'INVALID_STORE', '申报表或账务快照无效。');
  revision(job.financialRevision); minor(job.expectedTaxMinor, '预计税额');
  requireThat(job.formHash === hashJson(job.payload) && job.idempotencyKey === computeIdempotencyKey(job) && job.submissionScopeKey === computeSubmissionScopeKey(job), 'INVALID_STORE', '申报表摘要或幂等绑定已损坏。');
  requireThat(Number.isInteger(job.attempts) && job.attempts >= 0 && job.attempts <= 1, 'INVALID_STORE', '申报提交次数无效。');
  requireThat(object(job.payment) && ['unknown', 'not_required', 'due', 'paid'].includes(job.payment.status), 'INVALID_STORE', '申报缴款状态无效。');
  minor(job.payment.dueMinor, '税局待缴金额', true); minor(job.payment.paidMinor, '实际缴款金额', true);
  for (const field of ['createdAt', 'updatedAt']) timestamp(job[field]);
  requireThat(Array.isArray(job.receipts) && Array.isArray(job.events) && job.events.length > 0 && Array.isArray(job.followUps), 'INVALID_STORE', '申报审计记录缺失。');
  for (const item of job.receipts) requireThat(object(item) && object(item.data) && item.sha256 === hashJson(item.data) && ['provider', 'official_manual'].includes(item.source), 'INVALID_STORE', '申报凭证摘要校验失败。');
  const officialSeen = new Map(), officialReplaced = new Set();
  for (const item of job.receipts.filter(receipt => receipt.kind === 'official_evidence')) {
    text(item.id, '官方证明记录编号', 100); timestamp(item.obtainedAt);
    requireThat(item.source === 'official_manual' && !officialSeen.has(item.id), 'INVALID_STORE', '独立官方证明的来源或编号无效。');
    const normalized = normalizeOfficialEvidence({ ...item.data, confirmation: job.taxpayerId }, job, validateEvidenceFile);
    requireThat(hashJson(normalized) === item.sha256 && item.reference === normalized.reference, 'INVALID_STORE', '独立官方证明的内容或编号不一致。');
    if (normalized.replacesReceiptId) {
      const previous = officialSeen.get(normalized.replacesReceiptId);
      requireThat(previous && !officialReplaced.has(previous.id) && previous.data.kind === normalized.kind, 'INVALID_STORE', '独立官方证明的补充或更正链不完整。');
      officialReplaced.add(previous.id);
    }
    officialSeen.set(item.id, item);
  }
  const activeOfficial = activeOfficialReceipts(job);
  for (let index = 0; index < activeOfficial.length; index++) requireThat(!activeOfficial.slice(index + 1).some(item => sameOfficialDocument(activeOfficial[index].data, item.data)), 'INVALID_STORE', '同一官方证明存在重复有效记录。');
  let prior = '';
  for (const entry of job.events) {
    requireThat(object(entry) && entry.from === prior && JOB_STATUSES.includes(entry.to) && typeof entry.message === 'string', 'INVALID_STORE', '申报审计状态链不完整。');
    timestamp(entry.at); prior = entry.to;
  }
  requireThat(prior === job.status, 'INVALID_STORE', '申报状态与审计记录不一致。');
  if (SUBMITTED.has(job.status) || job.providerTaskId) requireThat(job.attempts === 1 && !!job.submittedAt, 'INVALID_STORE', '已提交状态缺少持久化提交记录。');
  if (['processing', 'succeeded', 'payment_due', 'paid', 'archived'].includes(job.status) && job.feedback?.source !== 'official_manual') text(job.providerTaskId, '服务商任务编号', 500);
  if (job.status === 'archived') requireThat(!!job.archivedAt && ['not_required', 'paid'].includes(job.payment.status) && job.receipts.some(item => item.kind === (job.feedback?.outcome === 'cancelled' ? 'cancellation' : 'declaration')), 'INVALID_STORE', '归档记录缺少申报或缴款凭据。');
  return job;
}

export function validateTaxStoreState(state) {
  requireThat(object(state) && state.schemaVersion === 1 && Array.isArray(state.jobs), 'INVALID_STORE', '申报任务库结构或版本无效。');
  revision(state.revision); timestamp(state.createdAt); timestamp(state.updatedAt);
  const ids = new Set();
  for (const job of state.jobs) { validateJob(job); requireThat(!ids.has(job.id), 'INVALID_STORE', '申报任务编号重复。'); ids.add(job.id); }
  for (const job of state.jobs) for (const item of activeOfficialReceipts(job)) assertOfficialEvidenceNotReused(state.jobs, job, item.data);
  const active = state.jobs.filter(blocksSubmission);
  // Keep the v1 persisted-store invariant. Older stores may already contain
  // conflicting filings under different accounts; they must remain readable
  // so each original request can be queried and independently resolved. The
  // stronger business-scope guard above blocks every new prepare/send intent.
  for (const job of active) assertNoDuplicateChannelSubmission(active, job);
  return state;
}
