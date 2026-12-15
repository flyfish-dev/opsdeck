/** Official documents are retained facts, separate from provider filing/payment results. */
export const OFFICIAL_DOCUMENT_TYPES = Object.freeze(['declaration_receipt', 'declaration_form', 'declaration_query', 'tax_payment', 'tax_certificate_table', 'tax_certificate_document', 'tax_record', 'other_official']);
export const OFFICIAL_REFERENCE_TYPES = Object.freeze(['declaration_number', 'query_reference', 'payment_number', 'certificate_number', 'tax_record_number', 'other_official_number', 'none']);
const DECLARATION_DOCUMENTS = new Set(['declaration_receipt', 'declaration_form', 'declaration_query', 'tax_record', 'other_official']);
const PAYMENT_DOCUMENTS = new Set(['tax_payment', 'tax_certificate_table', 'tax_certificate_document', 'tax_record', 'other_official']);
const DOCUMENT_REFERENCE = { declaration_receipt: 'declaration_number', declaration_form: 'declaration_number', declaration_query: 'query_reference', tax_payment: 'payment_number', tax_certificate_table: 'certificate_number', tax_certificate_document: 'certificate_number', tax_record: 'tax_record_number', other_official: 'other_official_number' };
const MAX_MINOR = 9_000_000_000_000;
function requireThat(value, code, message) {
  if (value) return;
  const error = new Error(message); error.name = 'TaxWorkflowError'; error.code = code; error.statusCode = 409; throw error;
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function text(value, label, limit = 500, optional = false) {
  requireThat(typeof value === 'string' && value.length <= limit && (optional || value.trim().length > 0), 'INVALID_OFFICIAL_EVIDENCE', `${label}无效。`);
  return value.trim();
}
function amount(value, label, nullable = false) {
  if (nullable && value === null) return null;
  requireThat(Number.isSafeInteger(value) && value >= 0 && value <= MAX_MINOR, 'INVALID_OFFICIAL_AMOUNT', `${label}必须为有效的非负整数分。`);
  return value;
}
function date(value) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'INVALID_OFFICIAL_DATE', '请填写原件记载的实际办理日期。');
  const parsed = new Date(`${value}T00:00:00Z`);
  requireThat(Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value, 'INVALID_OFFICIAL_DATE', '凭证实际办理日期无效。');
  return value;
}

/** No returned field changes declaration or payment state. */
export function normalizeOfficialEvidence(input, job, validateFile) {
  requireThat(object(input), 'INVALID_OFFICIAL_EVIDENCE', '官方证明登记内容无效。');
  const allowed = new Set(['kind', 'taxKind', 'period', 'taxpayerId', 'documentType', 'referenceType', 'reference', 'noReferenceReason', 'occurredOn', 'officialDueMinor', 'note', 'scopeConfirmed', 'noPaymentRequired', 'paidMinor', 'principalMinor', 'replacesReceiptId', 'correctionReason', 'confirmation', 'evidence']);
  requireThat(Object.keys(input).every(key => allowed.has(key)), 'INVALID_OFFICIAL_EVIDENCE', '官方证明登记含有不支持的字段。');
  requireThat(job.environment === 'production', 'OFFICIAL_EVIDENCE_ENVIRONMENT', '真实官方证明只能登记到正式环境任务。');
  requireThat(input.confirmation === job.taxpayerId && input.taxpayerId === job.taxpayerId && input.taxKind === job.taxKind && input.period === job.period,
    'OFFICIAL_EVIDENCE_SCOPE', '请核对本次证明的纳税人、税种和所属期，并输入完整税号确认。');
  requireThat(['declaration', 'payment'].includes(input.kind), 'INVALID_OFFICIAL_EVIDENCE', '请选择申报证明或缴款证明。');
  requireThat((input.kind === 'payment' ? PAYMENT_DOCUMENTS : DECLARATION_DOCUMENTS).has(input.documentType), 'OFFICIAL_DOCUMENT_KIND', '证明类型与登记事项不一致，请按原件选择。');
  requireThat(OFFICIAL_REFERENCE_TYPES.includes(input.referenceType), 'OFFICIAL_REFERENCE_TYPE', '请选择原件实际使用的编号类型。');
  requireThat([DOCUMENT_REFERENCE[input.documentType], ...(['tax_certificate_table', 'tax_certificate_document'].includes(input.documentType) ? ['payment_number'] : []), 'other_official_number', 'none'].includes(input.referenceType), 'OFFICIAL_REFERENCE_TYPE', '原件编号类型与证明类型不符，缴款证明号不能填入申报流水号。');
  requireThat(input.kind !== 'payment' || !['declaration_number', 'query_reference'].includes(input.referenceType), 'OFFICIAL_REFERENCE_TYPE', '缴款证明不能使用申报流水号替代其实际凭证号。');
  requireThat(input.kind !== 'declaration' || !['payment_number', 'certificate_number'].includes(input.referenceType), 'OFFICIAL_REFERENCE_TYPE', '完税证明号、缴款书号不能作为申报流水号。');
  const reference = text(input.reference, '原件编号', 500, input.referenceType === 'none');
  const noReferenceReason = text(input.noReferenceReason ?? '', '原件无编号说明', 2000, input.referenceType !== 'none');
  requireThat(input.referenceType !== 'none' || reference === '' && noReferenceReason.length >= 4, 'OFFICIAL_REFERENCE_REQUIRED', '原件确实没有编号时，请留空编号并说明如何核对；系统不会代造官方编号。');
  requireThat(typeof input.scopeConfirmed === 'boolean', 'OFFICIAL_SCOPE_REQUIRED', '请明确是否已逐项核对原件的税种和所属期。');
  const note = text(input.note, '核对说明', 5000);
  requireThat(note.length >= 4, 'OFFICIAL_NOTE_REQUIRED', '请补充原件来源及核对说明。');
  const value = { kind: input.kind, taxKind: job.taxKind, period: job.period, taxpayerId: job.taxpayerId,
    documentType: input.documentType, referenceType: input.referenceType, reference, noReferenceReason,
    occurredOn: date(input.occurredOn), officialDueMinor: amount(input.officialDueMinor, '官方应缴金额', true),
    note, scopeConfirmed: input.scopeConfirmed, evidence: validateFile(input.evidence) };
  requireThat(value.scopeConfirmed || value.officialDueMinor === null, 'OFFICIAL_EVIDENCE_SCOPE', '材料范围尚未核实时，请先保留原件，不将汇总金额认定为该税种该期应缴。');
  if (input.kind === 'payment') {
    requireThat(job.taxKind !== 'financial_statements', 'OFFICIAL_EVIDENCE_SCOPE', '财务报表报送不是缴税事项，不能在此记录缴款金额。');
    value.paidMinor = amount(input.paidMinor, '原件实际已缴金额');
    requireThat(value.paidMinor > 0, 'INVALID_OFFICIAL_AMOUNT', '缴款证明的实际已缴金额应大于零；零申报请登记申报证明。');
    value.principalMinor = amount(input.principalMinor, '已核实税款本金', true);
    requireThat(value.principalMinor === null || input.scopeConfirmed && value.principalMinor <= value.paidMinor, 'OFFICIAL_PRINCIPAL_UNVERIFIED', '只有核对税种和所属期后才能填写本金，本金不能大于实际缴款。');
    requireThat(input.noPaymentRequired === undefined || input.noPaymentRequired === false, 'OFFICIAL_EVIDENCE_CONFLICT', '缴款证明不能同时声明无需缴款。');
  } else {
    requireThat(typeof input.noPaymentRequired === 'boolean', 'INVALID_OFFICIAL_EVIDENCE', '请明确官方申报结果是否确认无需缴款。');
    requireThat(input.paidMinor === undefined && input.principalMinor === undefined, 'OFFICIAL_EVIDENCE_CONFLICT', '申报证明不能同时登记缴款金额。');
    value.noPaymentRequired = input.noPaymentRequired;
    requireThat(!value.noPaymentRequired || input.scopeConfirmed && value.officialDueMinor === 0, 'OFFICIAL_EVIDENCE_CONFLICT', '无需缴款必须有已核对的官方结果及零应缴金额，不能仅凭本地测算推断。');
  }
  if (input.replacesReceiptId !== undefined) {
    value.replacesReceiptId = text(input.replacesReceiptId, '被补充或更正的证明', 100);
    value.correctionReason = text(input.correctionReason, '补充或更正原因', 2000);
    requireThat(value.correctionReason.length >= 4, 'OFFICIAL_CORRECTION_REASON', '补充或更正需要完整说明，原件与历史记录会保留。');
  } else requireThat(input.correctionReason === undefined || input.correctionReason === '', 'OFFICIAL_CORRECTION_REASON', '请先选择需要补充或更正的原记录。');
  return value;
}

export function activeOfficialReceipts(job) {
  const entries = job.receipts.filter(item => item.kind === 'official_evidence');
  const replaced = new Set(entries.map(item => item.data.replacesReceiptId).filter(Boolean));
  return entries.filter(item => !replaced.has(item.id));
}

export function sameOfficialDocument(left, right) {
  return left.kind === right.kind && (left.evidence.sha256 === right.evidence.sha256
    || left.referenceType !== 'none' && right.referenceType !== 'none' && left.referenceType === right.referenceType && left.reference === right.reference);
}

/** A multi-tax/period certificate may be retained, but is never counted twice as a verified allocation. */
export function assertOfficialEvidenceNotReused(jobs, job, value) {
  if (!value.scopeConfirmed) return;
  for (const other of jobs) {
    if (other.id === job.id || other.environment !== 'production' || other.taxpayerId !== job.taxpayerId) continue;
    for (const prior of activeOfficialReceipts(other)) {
      if (prior.data.scopeConfirmed && sameOfficialDocument(prior.data, value)) {
        requireThat(false, 'OFFICIAL_EVIDENCE_ALREADY_ALLOCATED', '此原件或编号已在另一任务中核对。请先查看原记录；跨税种、跨期间的汇总证明可先保存为待核实，不可重复计入本金。');
      }
    }
  }
}
