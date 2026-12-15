import { assertMinor, dateRequired, periodRange, requireValue, uid } from './money';
import type {
  Filing, FilingOfficialEvidence, FilingOfficialEvidenceDocumentType, FilingOfficialEvidenceInput,
  FilingOfficialEvidenceReferenceType, FilingOfficialEvidenceTaxKind, FilingPaymentEvidence, PlatformState,
} from './types';

export const filingEvidenceTaxKindLabels: Record<FilingOfficialEvidenceTaxKind, string> = {
  vat_small: '小规模增值税及附加', pit_business_a: '经营所得预缴 A 表',
  pit_business_b: '经营所得年度汇算 B 表', pit_business_c: '多处经营汇总 C 表',
  stamp: '印花税', financial_statements: '财务报表',
};
export const filingEvidenceDocumentLabels: Record<FilingOfficialEvidenceDocumentType, string> = {
  declaration_receipt: '官方申报回执', declaration_form: '已申报的正式申报表', declaration_query: '官方申报结果查询材料',
  tax_payment: '税收缴款书 / 官方缴款凭证', tax_certificate_table: '税收完税证明（表格式）',
  tax_certificate_document: '税收完税证明（文书式）', tax_record: '个人所得税纳税记录', other_official: '其他官方办理证明',
};
export const filingEvidenceReferenceLabels: Record<FilingOfficialEvidenceReferenceType, string> = {
  declaration_number: '官方申报编号', query_reference: '官方查询记录编号', payment_number: '官方缴款凭证号',
  certificate_number: '完税证明号码', tax_record_number: '纳税记录编号', other_official_number: '原件上的其他官方编号', none: '原件无独立编号',
};

const documents: Record<FilingOfficialEvidence['kind'], readonly FilingOfficialEvidenceDocumentType[]> = {
  declaration: ['declaration_receipt', 'declaration_form', 'declaration_query', 'tax_record', 'other_official'],
  payment: ['tax_payment', 'tax_certificate_table', 'tax_certificate_document', 'tax_record', 'other_official'],
};
const references: Record<FilingOfficialEvidenceDocumentType, FilingOfficialEvidenceReferenceType> = {
  declaration_receipt: 'declaration_number', declaration_form: 'declaration_number', declaration_query: 'query_reference',
  tax_payment: 'payment_number', tax_certificate_table: 'certificate_number', tax_certificate_document: 'certificate_number',
  tax_record: 'tax_record_number', other_official: 'other_official_number',
};
export const filingEvidenceDocumentTypes = (kind: FilingOfficialEvidence['kind']) => documents[kind];
export const defaultFilingEvidenceReferenceType = (type: FilingOfficialEvidenceDocumentType) => references[type];
export function filingEvidenceReferenceTypes(type: FilingOfficialEvidenceDocumentType): readonly FilingOfficialEvidenceReferenceType[] {
  return [references[type], ...(['tax_certificate_table', 'tax_certificate_document'].includes(type) ? ['payment_number' as const] : []),
    ...(references[type] === 'other_official_number' ? [] : ['other_official_number' as const]), 'none'];
}
export function filingEvidenceTaxKinds(filing: Pick<Filing, 'kind'>): FilingOfficialEvidenceTaxKind[] {
  return filing.kind === 'annual_pit' ? ['pit_business_b', 'pit_business_c'] : ['vat_small', 'pit_business_a', 'stamp', 'financial_statements'];
}

/** A correction adds a successor. Neither the replaced record nor its original files are deleted. */
export function activeFilingEvidence(filing: Pick<Filing, 'officialEvidence'>): FilingOfficialEvidence[] {
  const records = filing.officialEvidence ?? [];
  const replaced = new Set(records.map(record => record.replacesEvidenceId).filter(Boolean));
  return records.filter(record => !replaced.has(record.id));
}

/** Bank links keep their original evidence ID while a same-fact supplement remains traceable. */
export function resolveFilingEvidence(state: Pick<PlatformState, 'filings'>, id: string): { filing: Filing; evidence: FilingOfficialEvidence } | undefined {
  const filing = state.filings.find(item => item.officialEvidence?.some(record => record.id === id));
  if (!filing) return undefined;
  const records = filing.officialEvidence ?? [];
  let evidence = records.find(record => record.id === id)!;
  const visited = new Set<string>();
  while (!visited.has(evidence.id)) {
    visited.add(evidence.id);
    const successor = records.find(record => record.replacesEvidenceId === evidence.id);
    if (!successor) return { filing, evidence };
    evidence = successor;
  }
  return undefined;
}

/** PIT A forms with the same cumulative end date describe the same filing scope. */
export function filingEvidenceScope(record: Pick<FilingOfficialEvidence, 'taxpayerId' | 'taxKind' | 'period'>): string {
  const period = record.taxKind === 'pit_business_a' ? periodRange(record.period).endDate : record.period;
  return `${record.taxpayerId}|${record.taxKind}|${period}`;
}

export type VerifiedFilingPayment = FilingPaymentEvidence & { filingId: string };
/** These are manually checked principal facts, not bank entries or permission to deduct tax. */
export function verifiedFilingPayments(state: Pick<PlatformState, 'filings' | 'demo'>): VerifiedFilingPayment[] {
  if (state.demo) return [];
  return state.filings.flatMap(filing => activeFilingEvidence(filing)
    .filter((record): record is FilingPaymentEvidence => record.kind === 'payment' && record.scopeConfirmed && record.principalMinor !== null)
    .map(record => ({ ...record, filingId: filing.id })));
}

function total(values: number[], label: string): number {
  const result = values.reduce((sum, value) => sum + BigInt(value), 0n);
  const amount = Number(result); assertMinor(amount, label); return amount;
}
export function filingEvidenceEstimate(filing: Filing, taxKind: FilingOfficialEvidenceTaxKind): number {
  return taxKind === 'vat_small' ? filing.calculation.vatMinor + filing.calculation.surchargeMinor
    : taxKind === 'stamp' ? filing.calculation.stampMinor : taxKind === 'financial_statements' ? 0 : filing.calculation.pitDueMinor;
}
export interface FilingEvidenceSummary {
  taxKind: FilingOfficialEvidenceTaxKind; declarationConfirmed: boolean; noPaymentRequired: boolean;
  paidMinor: number; principalMinor: number; unverifiedCount: number; unknownPrincipalCount: number;
  officialDueMinor: number | null; dueConflict: boolean; paymentConflict: boolean; estimatedMinor: number;
  remainingMinor: number | null; overpaidMinor: number | null; estimateDifferenceMinor: number | null; complete: boolean;
}
export function filingEvidenceSummary(filing: Filing): FilingEvidenceSummary[] {
  const active = activeFilingEvidence(filing);
  return filingEvidenceTaxKinds(filing).filter(taxKind => active.some(record => record.taxKind === taxKind)).map(taxKind => {
    const records = active.filter(record => record.taxKind === taxKind), confirmed = records.filter(record => record.scopeConfirmed);
    const declarations = confirmed.filter(record => record.kind === 'declaration');
    const payments = confirmed.filter((record): record is FilingPaymentEvidence => record.kind === 'payment');
    const dues = [...new Set(confirmed.map(record => record.officialDueMinor).filter((amount): amount is number => amount !== null))];
    const dueConflict = dues.length > 1, officialDueMinor = dues.length === 1 ? dues[0] : null;
    const paidMinor = total(payments.map(record => record.paidMinor), '已核对范围的实缴合计');
    const principalMinor = total(payments.map(record => record.principalMinor ?? 0), '已核实税款本金合计');
    // A certificate and a payment slip can describe the same payment. Only
    // distinct official payment numbers establish separate installments here.
    const paymentConflict = payments.length > 1 && !payments.every(record => record.referenceType === 'payment_number');
    const unknownPrincipalCount = payments.filter(record => record.principalMinor === null).length;
    const unverifiedCount = records.filter(record => !record.scopeConfirmed).length;
    const declarationConfirmed = declarations.length > 0;
    const noPaymentRequired = declarations.some(record => record.kind === 'declaration' && record.noPaymentRequired);
    const settled = !dueConflict && !paymentConflict && !unverifiedCount && !unknownPrincipalCount && officialDueMinor !== null
      && (noPaymentRequired ? officialDueMinor === 0 && paidMinor === 0 : officialDueMinor > 0 && principalMinor === officialDueMinor && paidMinor === principalMinor);
    return { taxKind, declarationConfirmed, noPaymentRequired, paidMinor, principalMinor, unverifiedCount, unknownPrincipalCount,
      officialDueMinor, dueConflict, paymentConflict, estimatedMinor: filingEvidenceEstimate(filing, taxKind),
      remainingMinor: officialDueMinor === null || unknownPrincipalCount || paymentConflict ? null : Math.max(0, officialDueMinor - principalMinor),
      overpaidMinor: officialDueMinor === null || unknownPrincipalCount || paymentConflict ? null : Math.max(0, principalMinor - officialDueMinor),
      estimateDifferenceMinor: payments.length && !paymentConflict ? paidMinor - filingEvidenceEstimate(filing, taxKind) : null,
      complete: declarationConfirmed && (taxKind === 'financial_statements' ? !unverifiedCount : settled),
    };
  });
}

function text(value: unknown, label: string, limit: number, minimum = 0): asserts value is string {
  requireValue(typeof value === 'string' && value.length <= limit && value.trim().length >= minimum,
    'INVALID_FILING_EVIDENCE', `${label}缺失或超过长度限制。`);
}
function validateRecord(state: PlatformState, filing: Filing, record: FilingOfficialEvidence): void {
  requireValue(record && typeof record === 'object' && ['declaration', 'payment'].includes(record.kind), 'INVALID_FILING_EVIDENCE', '官方证明类型无效。');
  text(record.id, '证明记录编号', 200, 1); text(record.recordedAt, '证明登记时间', 100, 1);
  requireValue(Number.isFinite(Date.parse(record.recordedAt)), 'INVALID_FILING_EVIDENCE', '证明登记时间无效。');
  requireValue(typeof record.taxpayerId === 'string' && record.taxpayerId.length > 0 && record.taxpayerId === state.profile.creditCode,
    'FILING_EVIDENCE_IDENTITY', '官方证明的纳税主体与当前账套不符，请核对主体后保存。');
  requireValue(record.period === filing.period && filingEvidenceTaxKinds(filing).includes(record.taxKind),
    'FILING_EVIDENCE_SCOPE', '官方证明的税种或所属期与所选底稿不符。');
  requireValue(documents[record.kind].includes(record.documentType), 'FILING_EVIDENCE_DOCUMENT', '该材料类型不能作为所选事项的证明。完税证明用于缴款，申报结果请另附正式申报材料。');
  requireValue(filingEvidenceReferenceTypes(record.documentType).includes(record.referenceType), 'FILING_EVIDENCE_REFERENCE', '官方编号类型与凭证类型不符。');
  text(record.reference, '原件官方编号', 500); text(record.noReferenceReason, '原件无编号说明', 2000); text(record.note, '核对说明', 5000);
  if (record.referenceType === 'none') {
    requireValue(!record.reference.trim() && record.noReferenceReason.trim().length >= 4, 'FILING_EVIDENCE_REFERENCE', '原件没有独立编号时，请留空编号并说明原件的识别信息，不要编造申报号。');
  } else requireValue(record.reference.trim().length > 0, 'FILING_EVIDENCE_REFERENCE', '请按原件填写相应的官方编号；没有编号时请选择“原件无独立编号”。');
  requireValue(typeof record.scopeConfirmed === 'boolean', 'FILING_EVIDENCE_SCOPE', '请明确是否已核对单一税种和所属期。');
  if (record.documentType === 'other_official') requireValue(record.note.trim().length >= 4, 'FILING_EVIDENCE_DOCUMENT', '其他官方证明请说明材料名称及已核对的事实。');
  dateRequired(record.occurredOn, '证明中的实际办理日期');
  requireValue(Array.isArray(record.attachmentIds) && record.attachmentIds.length > 0 && record.attachmentIds.length <= 20
    && new Set(record.attachmentIds).size === record.attachmentIds.length, 'FILING_EVIDENCE_ATTACHMENT', '请关联非空的官方原件，单条最多 20 个文件，不能重复关联。');
  for (const id of record.attachmentIds) {
    const attachment = state.attachments.find(item => item.id === id);
    requireValue(attachment && attachment.size > 0, 'FILING_EVIDENCE_ATTACHMENT', '官方证明原件不存在或为空，请重新上传原件。');
  }
  if (record.officialDueMinor !== null) assertMinor(record.officialDueMinor, '该税种该期官方应缴合计');
  requireValue(record.scopeConfirmed || record.officialDueMinor === null, 'FILING_EVIDENCE_SCOPE', '材料范围尚未核实时，请先保留原件，不把汇总金额认定为该税种该期的应缴税额。');
  if (record.kind === 'payment') {
    requireValue(record.taxKind !== 'financial_statements', 'FILING_EVIDENCE_SCOPE', '财务报表不是缴款税种，请选择原件对应的实际税种。');
    assertMinor(record.paidMinor, '原件实际缴款金额');
    requireValue(record.paidMinor > 0, 'FILING_EVIDENCE_AMOUNT', '实际缴款须为正数；零申报或官方无需缴款请登记申报证明。');
    if (record.principalMinor !== null) {
      assertMinor(record.principalMinor, '已核实税款本金');
      requireValue(record.scopeConfirmed && record.principalMinor <= record.paidMinor, 'FILING_EVIDENCE_PRINCIPAL', '核实本金不能超过实际缴款，也不能从未确认范围的汇总证明推算。');
    }
  } else {
    requireValue(typeof record.noPaymentRequired === 'boolean', 'FILING_EVIDENCE_AMOUNT', '请明确是否有官方无需缴款结论。');
    requireValue(!record.noPaymentRequired || record.scopeConfirmed && record.officialDueMinor === 0, 'FILING_EVIDENCE_AMOUNT', '官方无需缴款须同时核实本税种本期范围和零应缴，测算为零本身不是结论。');
  }
  if (record.replacesEvidenceId !== undefined) {
    text(record.replacesEvidenceId, '被补充或更正的记录', 200, 1);
    text(record.correctionReason, '补充或更正说明', 5000, 4);
    requireValue(record.replacesEvidenceId !== record.id, 'FILING_EVIDENCE_CORRECTION', '补充或更正不能指向自身。');
  } else requireValue(record.correctionReason === undefined || record.correctionReason === '', 'FILING_EVIDENCE_CORRECTION', '补充或更正须明确对应的原证明记录。');
}

function originalHashes(state: PlatformState, record: FilingOfficialEvidence): Set<string> {
  return new Set(record.attachmentIds.map(id => state.attachments.find(item => item.id === id)!.sha256));
}
function sameOriginal(state: PlatformState, a: FilingOfficialEvidence, b: FilingOfficialEvidence): boolean {
  if (a.kind !== b.kind || a.taxpayerId !== b.taxpayerId) return false;
  if (a.referenceType !== 'none' && a.referenceType === b.referenceType && a.reference.trim() === b.reference.trim()) return true;
  const hashes = originalHashes(state, a);
  return [...originalHashes(state, b)].some(hash => hashes.has(hash));
}
function sameContent(state: PlatformState, a: FilingOfficialEvidence, b: FilingOfficialEvidence): boolean {
  const comparable = (record: FilingOfficialEvidence) => {
    const { id: _id, recordedAt: _at, attachmentIds: _attachments, replacesEvidenceId: _replaces, correctionReason: _reason, ...facts } = record;
    return JSON.stringify(Object.fromEntries(Object.entries({ ...facts, originalHashes: [...originalHashes(state, record)].sort() }).sort(([a], [b]) => a.localeCompare(b))));
  };
  return comparable(a) === comparable(b);
}

function samePaymentFacts(a: FilingOfficialEvidence, b: FilingOfficialEvidence): boolean {
  return a.kind === 'payment' && b.kind === 'payment' && a.taxpayerId === b.taxpayerId && a.period === b.period
    && a.taxKind === b.taxKind && a.scopeConfirmed === b.scopeConfirmed && a.occurredOn === b.occurredOn
    && a.paidMinor === b.paidMinor && a.principalMinor === b.principalMinor;
}
function assertLinkedPaymentFacts(state: PlatformState, current: FilingOfficialEvidence, successor: FilingOfficialEvidence): void {
  const linked = state.transactions.some(transaction => transaction.filingEvidenceId
    && resolveFilingEvidence(state, transaction.filingEvidenceId)?.evidence.id === current.id);
  requireValue(!linked || samePaymentFacts(current, successor), 'FILING_EVIDENCE_PAYMENT_LINKED',
    '这份证明已关联银行流水，只能补充同一付款事实的原件或说明，不能直接修改金额、本金、税种、属期或实际日期。请先按原流水及凭证的更正流程核对；原证明继续保留。');
}

/** Validate new fields on load and restore as well as through the normal action path. */
export function validateFilingEvidenceState(state: PlatformState): void {
  const ids = new Set<string>();
  const active: { filing: Filing; record: FilingOfficialEvidence }[] = [];
  for (const filing of state.filings) {
    requireValue(filing.officialEvidence === undefined || Array.isArray(filing.officialEvidence), 'INVALID_FILING_EVIDENCE', '官方证明集合无效。');
    const seen = new Map<string, FilingOfficialEvidence>(), replaced = new Set<string>();
    for (const record of filing.officialEvidence ?? []) {
      validateRecord(state, filing, record);
      requireValue(!ids.has(record.id), 'FILING_EVIDENCE_DUPLICATE', '官方证明记录编号重复。'); ids.add(record.id);
      if (record.replacesEvidenceId) {
        const previous = seen.get(record.replacesEvidenceId);
        requireValue(previous && !replaced.has(previous.id) && previous.kind === record.kind,
          'FILING_EVIDENCE_CORRECTION', '补充或更正须关联本底稿内尚未被替代的同类原记录，历史链不能分叉。');
        replaced.add(previous.id);
      }
      seen.set(record.id, record);
    }
    for (const record of activeFilingEvidence(filing)) active.push({ filing, record });
    filingEvidenceSummary(filing); // Also bounds every displayed monetary sum.
  }
  total(active.filter(item => item.record.kind === 'payment').map(item => (item.record as FilingPaymentEvidence).paidMinor), '账套官方证明实际缴款合计');
  for (let i = 0; i < active.length; i++) for (let j = 0; j < i; j++) {
    const a = active[i].record, b = active[j].record;
    if (!sameOriginal(state, a, b)) continue;
    requireValue(filingEvidenceScope(a) !== filingEvidenceScope(b), 'FILING_EVIDENCE_DUPLICATE', '同一税种所属期的官方编号或原件重复，请通过原记录补充或更正。');
    requireValue(!(a.scopeConfirmed && b.scopeConfirmed), 'FILING_EVIDENCE_ALLOCATION', '同一原件或编号已核实用于另一税种或所属期。汇总证明请先保存为范围待核实，取得逐项明细后再分别确认，不能把全额重复使用。');
  }
  for (const transaction of state.transactions) {
    if (!transaction.filingEvidenceId) continue;
    const resolved = resolveFilingEvidence(state, transaction.filingEvidenceId);
    if (!resolved) continue; // The transaction validator reports missing links.
    const original = resolved.filing.officialEvidence!.find(record => record.id === transaction.filingEvidenceId)!;
    requireValue(samePaymentFacts(original, resolved.evidence), 'FILING_EVIDENCE_PAYMENT_LINKED', '银行流水关联的证明更正改变了原付款事实，请保留原件并核对原流水及凭证。');
  }
}

/** Add a checked, immutable fact. This deliberately does not change the legacy aggregate filing status. */
export function recordFilingEvidence(state: PlatformState, filing: Filing, input: FilingOfficialEvidenceInput, at: string): {
  evidence: FilingOfficialEvidence; duplicate: boolean; financialImpact: boolean;
} {
  requireValue(input && typeof input === 'object', 'INVALID_FILING_EVIDENCE', '官方证明内容无效。');
  const common = {
    id: uid(), recordedAt: at, period: filing.period, taxpayerId: state.profile.creditCode,
    taxKind: input.taxKind, documentType: input.documentType, referenceType: input.referenceType,
    reference: typeof input.reference === 'string' ? input.reference.trim() : input.reference,
    noReferenceReason: typeof input.noReferenceReason === 'string' ? input.noReferenceReason.trim() : input.noReferenceReason,
    attachmentIds: Array.isArray(input.attachmentIds) ? [...input.attachmentIds] : input.attachmentIds,
    scopeConfirmed: input.scopeConfirmed, occurredOn: input.occurredOn, officialDueMinor: input.officialDueMinor,
    note: typeof input.note === 'string' ? input.note.trim() : input.note,
    ...(input.replacesEvidenceId ? { replacesEvidenceId: input.replacesEvidenceId, correctionReason: input.correctionReason?.trim() } : {}),
  };
  const evidence = (input.kind === 'declaration'
    ? { ...common, kind: 'declaration', noPaymentRequired: input.noPaymentRequired }
    : { ...common, kind: input.kind, paidMinor: input.paidMinor, principalMinor: input.principalMinor }) as FilingOfficialEvidence;
  validateRecord(state, filing, evidence);
  const current = activeFilingEvidence(filing);
  if (evidence.replacesEvidenceId) {
    const previous = current.find(record => record.id === evidence.replacesEvidenceId && record.kind === evidence.kind);
    requireValue(previous, 'FILING_EVIDENCE_CORRECTION', '原记录不存在或已有更新，请重新打开最新证明后补充或更正。');
    assertLinkedPaymentFacts(state, previous, evidence);
  }
  for (const otherFiling of state.filings) for (const other of activeFilingEvidence(otherFiling)) {
    if (other.id === evidence.replacesEvidenceId || !sameOriginal(state, evidence, other)) continue;
    if (filingEvidenceScope(evidence) === filingEvidenceScope(other)) {
      if (otherFiling.id === filing.id && !evidence.replacesEvidenceId && sameContent(state, evidence, other)) return { evidence: other, duplicate: true, financialImpact: false };
      requireValue(false, 'FILING_EVIDENCE_CONFLICT', otherFiling.id === filing.id
        ? '该官方编号或原件已登记，金额或核对信息有变化时请打开原记录“补充 / 更正”，不能新增一笔重复缴款。'
        : '该税种及所属期的官方编号或原件已在另一份底稿登记，请回到原记录补充，不能通过新底稿重复累计。');
    }
    requireValue(!(evidence.scopeConfirmed && other.scopeConfirmed), 'FILING_EVIDENCE_ALLOCATION', '同一原件或编号已用于另一税种或所属期。请保存为范围待核实，取得逐项明细后再确认，不能将汇总全额重复计入。');
  }
  const financialImpact = evidence.kind === 'payment' && (evidence.taxKind === 'pit_business_a'
    || current.some(record => record.id === evidence.replacesEvidenceId && record.taxKind === 'pit_business_a'));
  filing.officialEvidence = [...(filing.officialEvidence ?? []), evidence];
  validateFilingEvidenceState(state);
  return { evidence, duplicate: false, financialImpact };
}
