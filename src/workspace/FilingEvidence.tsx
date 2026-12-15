import { useRef, useState } from 'react';
import { FileCheck2, Plus, Pencil, X } from 'lucide-react';
import {
  activeFilingEvidence, defaultFilingEvidenceReferenceType, filingEvidenceDocumentLabels, filingEvidenceDocumentTypes,
  filingEvidenceEstimate, filingEvidenceReferenceLabels, filingEvidenceReferenceTypes, filingEvidenceSummary,
  filingEvidenceTaxKindLabels, filingEvidenceTaxKinds,
} from '../core/filing-evidence';
import type {
  Filing, FilingOfficialEvidence, FilingOfficialEvidenceDocumentType, FilingOfficialEvidenceInput,
  FilingOfficialEvidenceReferenceType, FilingOfficialEvidenceTaxKind, PlatformAction, PlatformState,
} from '../core/types';
import { AttachmentList, AttachmentPicker } from './fields';
import type { WorkspaceServices } from './types';
import { Badge, DetailList, Field, Form, money, minor, Notice, Select, str, SubmitButton } from './ui';

interface EvidenceProps {
  state: PlatformState; filing: Filing; services: WorkspaceServices; busy: boolean;
  onAction: (action: PlatformAction) => Promise<void>; notify: (message: string, error?: boolean) => void;
}
const amountText = (value: number | null | undefined) => value == null ? '' : (value / 100).toFixed(2);
const signedMoney = (value: number) => `${value > 0 ? '+' : ''}${money(value)}`;

export function FilingOfficialEvidenceForm({ state, filing, services, busy, onAction, notify, kind, initialEvidence, onClose }: EvidenceProps & {
  kind: FilingOfficialEvidence['kind']; initialEvidence?: FilingOfficialEvidence; onClose: () => void;
}) {
  const identity = useRef({ bookId: state.id, taxpayerId: state.profile.creditCode, filingId: filing.id });
  const [taxKind, setTaxKind] = useState<FilingOfficialEvidenceTaxKind | ''>(initialEvidence?.taxKind ?? '');
  const [documentType, setDocumentType] = useState<FilingOfficialEvidenceDocumentType>(initialEvidence?.documentType ?? (kind === 'payment' ? 'tax_certificate_table' : 'declaration_query'));
  const [referenceType, setReferenceType] = useState<FilingOfficialEvidenceReferenceType>(initialEvidence?.referenceType ?? defaultFilingEvidenceReferenceType(documentType));
  const [reference, setReference] = useState(initialEvidence?.reference ?? '');
  const [attachmentIds, setAttachmentIds] = useState(initialEvidence?.attachmentIds ?? []);
  const [scopeConfirmed, setScopeConfirmed] = useState(initialEvidence?.scopeConfirmed ?? false);
  const [paid, setPaid] = useState(amountText(initialEvidence?.kind === 'payment' ? initialEvidence.paidMinor : null));
  const [principal, setPrincipal] = useState(amountText(initialEvidence?.kind === 'payment' ? initialEvidence.principalMinor : null));
  const [due, setDue] = useState(amountText(initialEvidence?.officialDueMinor));
  const [noPaymentRequired, setNoPaymentRequired] = useState(initialEvidence?.kind === 'declaration' && initialEvidence.noPaymentRequired || false);
  const [occurredOn, setOccurredOn] = useState(initialEvidence?.occurredOn ?? '');
  const correction = !!initialEvidence;
  const estimate = taxKind ? filingEvidenceEstimate(filing, taxKind) : null;
  let paidDifference: number | null = null;
  try { if (kind === 'payment' && paid && estimate !== null) paidDifference = minor(paid) - estimate; } catch { /* Form validation explains invalid amounts. */ }
  const selectDocument = (value: FilingOfficialEvidenceDocumentType) => {
    setDocumentType(value); setReferenceType(defaultFilingEvidenceReferenceType(value)); setReference('');
  };
  return <section className="ws-detail-section">
    <div className="ws-inline-line"><h3>{correction ? '补充 / 更正原证明' : kind === 'payment' ? '保存完税 / 缴款证明' : '保存申报证明'}</h3><button type="button" className="ws-text-button" onClick={onClose}><X size={14}/>关闭</button></div>
    <Notice>{kind === 'payment'
      ? '只有完税证明也可以先保存。完税证明号码填在对应的凭证编号中，申报结果需要后续补充申报表或官方申报结果材料。'
      : '按实际材料保存本税种的申报结果。正式申报表、申报结果查询材料或回执均可登记；无需编造原件上没有的编号。'}</Notice>
    {correction && <Notice tone="warning">本次保存会追加一条补充或更正记录。原来的编号、金额、说明和附件全部保留，历史实缴不会被直接删除。</Notice>}
    <Form onSubmit={async data => {
      if (identity.current.bookId !== state.id || identity.current.taxpayerId !== state.profile.creditCode || identity.current.filingId !== filing.id) throw new Error('账套、纳税主体或底稿已变化，请关闭表单后在目标记录重新登记。');
      if (!taxKind) throw new Error('请选择本条材料对应的税种。');
      if (!attachmentIds.length) throw new Error('请先上传或关联非空的官方证明原件。');
      const common = {
        taxKind, documentType, referenceType, reference: referenceType === 'none' ? '' : reference.trim(),
        noReferenceReason: referenceType === 'none' ? str(data, 'noReferenceReason') : '', attachmentIds,
        scopeConfirmed, occurredOn, officialDueMinor: scopeConfirmed && due.trim() ? minor(due) : null,
        note: str(data, 'note'),
        ...(initialEvidence ? { replacesEvidenceId: initialEvidence.id, correctionReason: str(data, 'correctionReason') } : {}),
      };
      const evidence: FilingOfficialEvidenceInput = kind === 'payment'
        ? { ...common, kind, paidMinor: minor(paid), principalMinor: scopeConfirmed && principal.trim() ? minor(principal) : null }
        : { ...common, kind, noPaymentRequired: scopeConfirmed && noPaymentRequired };
      await onAction({ type: 'record_filing_evidence', id: filing.id, evidence });
      notify(kind === 'payment' ? '已保存实际缴款证明和金额。申报证明可继续补充，银行出款仍按真实流水单独核对。' : '已保存本税种的申报证明，其他税种与缴款情况继续分别核对。');
      onClose();
    }}>
      <div className="ws-form-grid">
        <Field className="full" label="本条对应税种" required hint="一条记录只确认一个税种；汇总材料可先保存为范围待核实。"><Select name="taxKind" required value={taxKind} onChange={event => { setTaxKind(event.target.value as FilingOfficialEvidenceTaxKind); setScopeConfirmed(false); setPrincipal(''); setDue(''); setNoPaymentRequired(false); }}><option value="">请选择原件对应税种…</option>{filingEvidenceTaxKinds(filing).filter(value => kind !== 'payment' || value !== 'financial_statements').map(value => <option key={value} value={value}>{filingEvidenceTaxKindLabels[value]}</option>)}</Select></Field>
        <Field label="本条所属期"><input readOnly value={filing.period}/></Field>
        <Field label="纳税人识别号"><input readOnly value={state.profile.creditCode}/></Field>
        <Field className="full" label="证明类型" required><Select name="documentType" value={documentType} onChange={event => selectDocument(event.target.value as FilingOfficialEvidenceDocumentType)}>{filingEvidenceDocumentTypes(kind).map(value => <option key={value} value={value}>{filingEvidenceDocumentLabels[value]}</option>)}</Select></Field>
        <Field label="原件编号类型" required hint={kind === 'payment' ? '缴款凭证号仅填写原件列明的逐笔官方缴款号；证书号请选完税证明号码。' : `按原件选择${documentType === 'declaration_query' ? '官方查询记录编号' : documentType === 'tax_record' ? '纳税记录编号' : documentType === 'other_official' ? '相应官方编号' : '官方申报编号'}；原件没有独立编号时选择“原件无独立编号”。`}><Select name="referenceType" value={referenceType} onChange={event => { const value = event.target.value as FilingOfficialEvidenceReferenceType; setReferenceType(value); if (value === 'none') setReference(''); }}>{filingEvidenceReferenceTypes(documentType).map(value => <option key={value} value={value}>{filingEvidenceReferenceLabels[value]}</option>)}</Select></Field>
        {referenceType !== 'none' && <Field label={filingEvidenceReferenceLabels[referenceType]} required hint={kind === 'payment' ? '按缴款材料填写，不填入申报编号字段。' : '按原件填写，无独立编号时切换左侧选项。'}><input name="reference" required maxLength={500} value={reference} onChange={event => setReference(event.target.value)}/></Field>}
        {referenceType === 'none' && <Field className="full" label="原件无编号说明" required hint="说明材料名称、查询日期等识别信息；本地记录号会由系统另外保存。"><textarea name="noReferenceReason" required minLength={4} maxLength={2000} defaultValue={initialEvidence?.noReferenceReason ?? ''} placeholder="例如：官方查询页面未显示独立编号，截图含主体、税种、所属期与结果。"/></Field>}
        <Field label={kind === 'payment' ? '实际缴款日期' : '实际申报日期'} required hint="按官方材料中的实际日期填写。"><input name="occurredOn" type="date" required value={occurredOn} onChange={event => setOccurredOn(event.target.value)}/></Field>
        {kind === 'payment' && <Field label="原件实际缴款金额（元）" required hint="填写这一笔实际金额；分次缴款按每张独立凭证逐笔登记。"><input name="paidMinor" type="number" min="0.01" step="0.01" required value={paid} onChange={event => setPaid(event.target.value)} placeholder="如实保留到分"/></Field>}
        <label className="ws-action-row full" style={{ alignItems: 'flex-start', fontSize: 12 }}><input name="scopeConfirmed" type="checkbox" checked={scopeConfirmed} onChange={event => { setScopeConfirmed(event.target.checked); if (!event.target.checked) { setPrincipal(''); setDue(''); setNoPaymentRequired(false); } }}/><span>已逐项核对：原件中的本条{kind === 'payment' ? '缴款金额' : '申报结果'}仅归属于上述纳税主体、税种及所属期。<small style={{ display: 'block', marginTop: 5, color: 'var(--ws-muted)' }}>跨税种、跨属期汇总或范围不清的材料先不要勾选。取得逐项明细后，再通过“补充 / 更正”确认；同一全额不能重复归入多个期间。</small></span></label>
        {kind === 'payment' && <Field label="其中已核实税款本金（元）" hint="可留空待核实。仅填本税种本期本金，不含滞纳金、罚款或其他款项；保存证明不会自动记账。"><input name="principalMinor" type="number" min="0" step="0.01" disabled={!scopeConfirmed} value={principal} onChange={event => setPrincipal(event.target.value)} placeholder={scopeConfirmed ? '尚未核实可留空' : '先核对税种与属期'}/></Field>}
        <Field label="官方本税种本期应缴合计（元）" hint="可留空。按官方结果填写本期合计，不是本次分期付款额，也不是本地测算额。"><input name="officialDueMinor" type="number" min="0" step="0.01" disabled={!scopeConfirmed} readOnly={kind === 'declaration' && noPaymentRequired} value={due} onChange={event => setDue(event.target.value)} placeholder="尚未取得可留空"/></Field>
        {kind === 'declaration' && <label className="ws-action-row full" style={{ fontSize: 12 }}><input name="noPaymentRequired" type="checkbox" disabled={!scopeConfirmed} checked={noPaymentRequired} onChange={event => { setNoPaymentRequired(event.target.checked); if (event.target.checked) setDue('0.00'); }}/><span>已从官方结果明确核实本税种本期无需缴款（应缴为零）。</span></label>}
        <Field className="full" label="材料与核对说明" required={documentType === 'other_official'}><textarea name="note" required={documentType === 'other_official'} minLength={documentType === 'other_official' ? 4 : undefined} maxLength={5000} defaultValue={initialEvidence?.note ?? ''} placeholder="说明材料来源、尚待补充的事项，或实际金额与底稿的差异。"/></Field>
        {correction && <Field className="full" label="本次补充 / 更正原因" required><textarea name="correctionReason" required minLength={4} maxLength={5000} placeholder="说明新增了哪些材料，或为何更正原金额、编号、税种等信息。"/></Field>}
      </div>
      <AttachmentPicker state={state} services={services} value={attachmentIds} onChange={setAttachmentIds} label={kind === 'payment' ? '完税 / 缴款证明原件（必填）' : '官方申报结果原件（必填）'}/>
      {!scopeConfirmed && <Notice>材料可以先保存为“范围待核实”。本条不会确认该税种已申报或已缴完，也不会作为已核实预缴本金。</Notice>}
      {documentType === 'tax_certificate_document' && <Notice>文书式完税证明可能汇总多个税种或期间，不能直接作为记账或抵扣凭证。请核对逐项明细，银行出款和税款本金分别确认。</Notice>}
      {documentType === 'tax_record' && <Notice>纳税记录可能包含未实际缴款的情况。请以记录中的具体申报、缴退税项目和金额为准。</Notice>}
      {estimate !== null && <p style={{ fontSize: 12, color: 'var(--ws-muted)' }}>原底稿该税种测算：{money(estimate)}。原测算保留，官方材料和实际金额单独登记。</p>}
      {paidDifference !== null && paidDifference !== 0 && <Notice tone="warning">本笔实际缴款与原底稿该税种合计相差 {signedMoney(paidDifference)}。分次缴款请逐笔登记；真实分差会原样保留，核对本金、滞纳金、罚款或退抵税情况后再处理。</Notice>}
      <div className="ws-action-row"><SubmitButton busy={busy}>{correction ? '追加补充 / 更正记录' : kind === 'payment' ? '保存缴款证明' : '保存申报证明'}</SubmitButton><button type="button" className="ws-button" onClick={onClose}>取消</button></div>
    </Form>
  </section>;
}

export function FilingOfficialEvidencePanel(props: EvidenceProps) {
  const { filing, state, services, busy } = props;
  const [form, setForm] = useState<{ kind: FilingOfficialEvidence['kind']; evidence?: FilingOfficialEvidence } | null>(null);
  const records = filing.officialEvidence ?? [], active = activeFilingEvidence(filing), summaries = filingEvidenceSummary(filing);
  const activeIds = new Set(active.map(record => record.id));
  return <section className="ws-detail-section">
    <h3>官方证明与实际缴款</h3>
    <p style={{ fontSize: 12, color: 'var(--ws-muted)' }}>按税种保存已经发生的事实。申报证明与缴款证明分别登记，可以先保存完税证明，再补申报材料；此处不会发起申报、扣款或生成银行流水。</p>
    <div className="ws-action-row"><button type="button" className="ws-button primary" disabled={busy} onClick={() => setForm({ kind: 'payment' })}><Plus size={14}/>只有完税 / 缴款证明，先保存</button><button type="button" className="ws-button" disabled={busy} onClick={() => setForm({ kind: 'declaration' })}><FileCheck2 size={14}/>登记或补充申报证明</button></div>
    {form && <FilingOfficialEvidenceForm key={`${filing.id}:${form.kind}:${form.evidence?.id ?? 'new'}`} {...props} kind={form.kind} initialEvidence={form.evidence} onClose={() => setForm(null)}/>}
    {!!summaries.length && <>
      <h4 style={{ marginTop: 20 }}>已登记税种的核对进度</h4>
      <p style={{ fontSize: 12, color: 'var(--ws-muted)' }}>一份证明只确认已核对的范围。其他税种是否需要申报、是否完成，仍以官方认定和对应证明为准。</p>
      {summaries.map(summary => <div className="ws-detail-section" key={summary.taxKind}>
        <div className="ws-inline-line"><strong>{filingEvidenceTaxKindLabels[summary.taxKind]}</strong><Badge tone={summary.complete ? 'good' : 'warn'}>{summary.complete ? '该税种证据齐备' : summary.unverifiedCount ? '材料范围待核实' : !summary.declarationConfirmed ? '待补申报证明' : '缴款或金额待核对'}</Badge></div>
        <DetailList items={[
          ['申报证明', summary.declarationConfirmed ? '已核对本税种本期结果' : '尚未确认，缴款材料不代替申报证明'],
          ['官方应缴合计', summary.dueConflict ? '已保存材料的应缴额不一致，待核实' : summary.officialDueMinor === null ? '尚未核实' : money(summary.officialDueMinor)],
          ['已核对范围的实际缴款', summary.paymentConflict ? '多份证明可能对应同一缴款，尚未合并' : money(summary.paidMinor)],
          ['其中已核实税款本金', summary.paymentConflict ? '请先核实凭证是否重复，再确认累计本金' : `${money(summary.principalMinor)}${summary.unknownPrincipalCount ? `；另有 ${summary.unknownPrincipalCount} 笔本金待核实` : ''}`],
          ...(summary.noPaymentRequired ? [['官方无需缴款结论', '已独立核实'] as [string, string]] : []),
          ...(summary.remainingMinor !== null && summary.remainingMinor > 0 ? [['按已核实本金尚差', money(summary.remainingMinor)] as [string, string]] : []),
          ...(summary.overpaidMinor !== null && summary.overpaidMinor > 0 ? [['本金超过官方应缴', `${money(summary.overpaidMinor)}，需核对退抵税处理`] as [string, string]] : []),
          ...(summary.estimateDifferenceMinor !== null && summary.estimateDifferenceMinor !== 0 ? [['实缴与原测算差额', `${signedMoney(summary.estimateDifferenceMinor)}，原金额均保留`] as [string, string]] : []),
        ]}/>
        {summary.paymentConflict && <Notice tone="warning">缴款书、完税证明或补打件可能证明同一笔付款。同一付款的更多材料请补充到原记录；分次缴款请使用各笔真实的官方缴款凭证号，核对前不把多份证明直接相加。</Notice>}
      </div>)}
    </>}
    {!records.length && <p style={{ fontSize: 12, color: 'var(--ws-muted)' }}>尚未登记独立的官方证明。底稿尚未导出或已过期，也可以在这里保存真实历史材料。</p>}
    {records.slice().reverse().map(record => {
      const current = activeIds.has(record.id);
      return <div className="ws-detail-section" key={record.id}>
        <div className="ws-inline-line"><strong>{filingEvidenceDocumentLabels[record.documentType]}</strong><Badge tone={!current ? 'neutral' : record.scopeConfirmed ? 'good' : 'warn'}>{!current ? '已补充 / 更正，原件保留' : record.scopeConfirmed ? '已核对单一范围' : '范围待核实'}</Badge></div>
        <DetailList items={[
          ['对应税种 / 属期', `${filingEvidenceTaxKindLabels[record.taxKind]} · ${record.period}`],
          [filingEvidenceReferenceLabels[record.referenceType], record.referenceType === 'none' ? record.noReferenceReason : record.reference],
          [record.kind === 'payment' ? '实际缴款日期' : '实际申报日期', record.occurredOn],
          ...(record.kind === 'payment' ? [['原件实际缴款', money(record.paidMinor)] as [string, string], ['已核实税款本金', record.principalMinor === null ? '尚未核实' : money(record.principalMinor)] as [string, string]] : []),
          ['核对说明', record.note || '—'],
          ...(record.correctionReason ? [['补充 / 更正原因', record.correctionReason] as [string, string]] : []),
        ]}/>
        <AttachmentList state={state} services={services} ids={record.attachmentIds}/>
        {current && <button type="button" className="ws-text-button" disabled={busy} onClick={() => setForm({ kind: record.kind, evidence: record })}><Pencil size={13}/>补充 / 更正这份证明</button>}
      </div>;
    })}
  </section>;
}
