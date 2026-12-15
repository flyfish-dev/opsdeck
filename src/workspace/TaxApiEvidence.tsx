import { useRef, useState } from 'react';
import { Download, FileCheck2, LoaderCircle } from 'lucide-react';
import type { FilingEvidenceDocumentType, FilingEvidenceReferenceType } from '../core/types';
import { filingEvidenceDocumentLabels, filingEvidenceReferenceLabels, filingEvidenceTaxKindLabels, filingEvidenceDocumentTypes, filingEvidenceReferenceTypes, defaultFilingEvidenceReferenceType } from '../core/filing-evidence';
import type { TaxEvidenceFile, TaxGatewayClient, TaxJob, TaxManualEvidence } from '../tax/types';
import { taxOfficialEvidenceIssues } from '../tax/evidence-consistency';
import { downloadBytes } from '../platform/exports';
import { Badge, DetailList, Field, Notice, money, minor } from './ui';

type EvidenceData = Omit<TaxManualEvidence, 'confirmation'>;
type Props = {
  job: TaxJob; gateway: TaxGatewayClient; working: boolean;
  readEvidence: (file: File) => Promise<TaxEvidenceFile>;
  run: <T>(label: string, operation: () => Promise<T>) => Promise<T | undefined>;
  onUpdated: (job: TaxJob) => void;
};

export function TaxApiEvidence({ job, gateway, working, readEvidence, run, onUpdated }: Props) {
  const initialKind = job.taxKind === 'financial_statements' ? 'declaration' : 'payment';
  const [kind, setKind] = useState<TaxManualEvidence['kind']>(initialKind);
  const [documentType, setDocumentType] = useState<FilingEvidenceDocumentType>(initialKind === 'payment' ? 'tax_certificate_table' : 'declaration_query');
  const [referenceType, setReferenceType] = useState<FilingEvidenceReferenceType>(initialKind === 'payment' ? 'certificate_number' : 'query_reference');
  const [reference, setReference] = useState('');
  const [noReferenceReason, setNoReferenceReason] = useState('');
  const [occurredOn, setOccurredOn] = useState('');
  const [due, setDue] = useState('');
  const [paid, setPaid] = useState('');
  const [principal, setPrincipal] = useState('');
  const [scopeConfirmed, setScopeConfirmed] = useState(false);
  const [noPaymentRequired, setNoPaymentRequired] = useState(false);
  const [note, setNote] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [file, setFile] = useState<TaxEvidenceFile>();
  const [fileError, setFileError] = useState('');
  const [reading, setReading] = useState(false);
  const readingRef = useRef(false);
  const [replacement, setReplacement] = useState('');
  const [correctionReason, setCorrectionReason] = useState('');
  const entries = job.receipts.filter(item => item.kind === 'official_evidence');
  const superseded = new Set(entries.map(item => item.data.replacesReceiptId).filter(Boolean));
  const active = entries.filter(item => !superseded.has(item.id));
  const scopedPayments = active.filter(item => item.data.kind === 'payment' && item.data.scopeConfirmed);
  const recordedPaid = scopedPayments.reduce((sum, item) => sum + Number(item.data.paidMinor), 0);
  const paymentsDistinct = scopedPayments.length < 2 || scopedPayments.every(item => item.data.referenceType === 'payment_number') && new Set(scopedPayments.map(item => item.data.reference)).size === scopedPayments.length;
  const evidenceIssues = taxOfficialEvidenceIssues(job);
  const selectDocument = (value: FilingEvidenceDocumentType) => { setDocumentType(value); setReferenceType(defaultFilingEvidenceReferenceType(value)); setReference(''); setNoReferenceReason(''); };
  const changeKind = (value: TaxManualEvidence['kind']) => {
    setKind(value); selectDocument(value === 'payment' ? 'tax_certificate_table' : 'declaration_query');
    setPaid(''); setPrincipal(''); setDue(''); setNoPaymentRequired(false); setScopeConfirmed(false); setFile(undefined);
  };
  const replace = (id: string) => {
    setReplacement(id); setCorrectionReason(''); setConfirmation(''); setFileError('');
    const original = active.find(item => item.id === id);
    if (!original) { changeKind(initialKind); setDue(''); setNote(''); setOccurredOn(''); return; }
    const value = original.data as unknown as EvidenceData;
    setKind(value.kind); setDocumentType(value.documentType); setReferenceType(value.referenceType); setReference(value.reference);
    setNoReferenceReason(value.noReferenceReason); setOccurredOn(value.occurredOn); setDue(value.officialDueMinor === null ? '' : (value.officialDueMinor / 100).toFixed(2));
    setPaid(value.paidMinor === undefined ? '' : (value.paidMinor / 100).toFixed(2)); setPrincipal(value.principalMinor == null ? '' : (value.principalMinor / 100).toFixed(2));
    setScopeConfirmed(value.scopeConfirmed); setNoPaymentRequired(value.noPaymentRequired === true); setNote(value.note); setFile(value.evidence);
  };
  const selectFile = async (selected?: File) => {
    if (!selected || readingRef.current) return;
    readingRef.current = true; setReading(true); setFileError('');
    try { setFile(await readEvidence(selected)); } catch (failure) { setFileError(failure instanceof Error ? failure.message : String(failure)); }
    finally { readingRef.current = false; setReading(false); }
  };
  const save = () => run('保存现有官方证明', async () => {
    if (!gateway.recordManualEvidence || !file) throw new Error('请先选择并上传真实官方原件。');
    const value: TaxManualEvidence = { kind, taxKind: job.taxKind, taxpayerId: job.taxpayerId, period: job.period,
      documentType, referenceType, reference: referenceType === 'none' ? '' : reference.trim(), noReferenceReason: noReferenceReason.trim(), occurredOn,
      officialDueMinor: due.trim() ? minor(due) : null, note: note.trim(), scopeConfirmed, confirmation: confirmation.trim(), evidence: file,
      ...(kind === 'payment' ? { paidMinor: minor(paid), principalMinor: principal.trim() ? minor(principal) : null } : { noPaymentRequired }),
      ...(replacement ? { replacesReceiptId: replacement, correctionReason: correctionReason.trim() } : {}) };
    const updated = await gateway.recordManualEvidence(job.id, value);
    replace(''); onUpdated(updated);
  });
  const download = (value: EvidenceData) => run('下载官方证明原件', async () => {
    const bytes = Uint8Array.from(atob(value.evidence.base64), char => char.charCodeAt(0));
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== value.evidence.sha256) throw new Error('原件摘要不一致，已停止下载。请保留任务记录并核查备份。');
    await downloadBytes(bytes, value.evidence.name, value.evidence.mime);
  });
  const disabled = working || reading;
  const canSave = !disabled && !!file && !!occurredOn && note.trim().length >= 4 && confirmation.trim() === job.taxpayerId
    && (referenceType === 'none' ? noReferenceReason.trim().length >= 4 : !!reference.trim()) && (kind !== 'payment' || !!paid.trim())
    && (!replacement || correctionReason.trim().length >= 4);
  return <section className="tax-api-drawer-section">
    <h3>保存现有官方证明</h3>
    <Notice>只有完税证明也可以先保存。完税证明号填在对应的凭证编号栏；原件没有独立编号时选择“无编号”并写明核对方式。申报结果、缴款事实分别记录。</Notice>
    <p className="tax-api-form-help">此处随本机 API 任务保存与导出，暂不自动同步账套或计入预缴。需要进入账套备份和云端同步时，请在“税务底稿 → 官方证明”登记并核对，避免同一笔重复录入。</p>
    {evidenceIssues.length > 0 && <p className="tax-api-form-help">已保存的原件仍可继续补充。范围、本金、分笔关系及金额与原办理结果核实一致后，才恢复最终归档和回写账套。</p>}
    {!!scopedPayments.length && (paymentsDistinct ? <DetailList items={[["本页登记的实际已缴合计", money(recordedPaid)], ["本地底稿测算", money(job.expectedTaxMinor)], ["本页已缴与测算差额", money(recordedPaid - job.expectedTaxMinor)]]}/> : <Notice tone="warning">同一笔付款可能同时有缴款书和完税证明。已保留全部原件；取得能区分每一笔的官方缴款凭证号前，不把多张证明直接相加。补充同一笔的材料请使用原记录的“补充或更正”。</Notice>)}
    {!!entries.length && <div className="tax-api-drawer-section"><h3>已保存的证明 · {active.length} 条有效记录</h3>{entries.map(item => {
      const value = item.data as unknown as EvidenceData, old = superseded.has(item.id);
      return <article className="ws-panel" style={{ padding: 16, marginBottom: 12 }} key={item.id}>
        <div className="tax-api-inline-head"><strong>{filingEvidenceDocumentLabels[value.documentType]}</strong><Badge tone={old ? 'neutral' : value.scopeConfirmed ? 'good' : 'warning'}>{old ? '历史记录 · 已补充或更正' : value.scopeConfirmed ? '范围已核对' : '范围待核实'}</Badge></div>
        <DetailList items={[["登记事项", value.kind === 'payment' ? '缴款证明' : '申报证明'], ["税种 / 所属期", `${filingEvidenceTaxKindLabels[value.taxKind]} · ${value.period}`], [filingEvidenceReferenceLabels[value.referenceType], value.reference || value.noReferenceReason], ["办理日期", value.occurredOn], ["官方应缴", value.officialDueMinor === null ? '未取得' : money(value.officialDueMinor)], ...(value.kind === 'payment' ? [["原件实际已缴", money(value.paidMinor!)], ["已核实本金", value.principalMinor === null ? '未核实' : money(value.principalMinor!)], ["与本地测算差额", value.scopeConfirmed ? money(value.paidMinor! - job.expectedTaxMinor) : '范围未核对，不作比较']] as [string, string][] : [])]}/>
        <p className="tax-api-form-help">{value.note}</p>{value.correctionReason && <p className="tax-api-form-help">补充或更正：{value.correctionReason}</p>}
        <div className="ws-action-row"><button type="button" className="ws-button small" disabled={working} onClick={() => download(value)}><Download size={13}/>下载原件</button>{!old && <button type="button" className="ws-button small" disabled={disabled} onClick={() => replace(item.id)}>补充或更正</button>}</div>
      </article>;
    })}</div>}
    <div className="ws-form-grid">
      <Field label="本次登记" className="full"><select value={replacement} disabled={disabled} onChange={event => replace(event.target.value)}><option value="">新增独立证明</option>{active.map(item => <option key={item.id} value={item.id}>补充或更正：{String(item.data.reference || item.data.occurredOn)} · {item.data.kind === 'payment' ? '缴款' : '申报'}</option>)}</select></Field>
      <Field label="手里有什么证明" required><select value={kind} disabled={disabled || !!replacement} onChange={event => changeKind(event.target.value as TaxManualEvidence['kind'])}><option value="declaration">申报表 / 申报结果</option>{job.taxKind !== 'financial_statements' && <option value="payment">完税证明 / 缴款凭证</option>}</select></Field>
      <Field label="原件类型" required><select value={documentType} disabled={disabled} onChange={event => selectDocument(event.target.value as FilingEvidenceDocumentType)}>{filingEvidenceDocumentTypes(kind).map(type => <option key={type} value={type}>{filingEvidenceDocumentLabels[type]}</option>)}</select></Field>
      <Field label="原件编号类型" required hint={kind === 'payment' ? '缴款凭证号仅填写原件列明的逐笔官方缴款号；证书号请选完税证明号码。' : `按原件选择${documentType === 'declaration_query' ? '官方查询记录编号' : documentType === 'tax_record' ? '纳税记录编号' : documentType === 'other_official' ? '相应官方编号' : '官方申报编号'}；原件没有独立编号时选择“原件无独立编号”。`}><select value={referenceType} disabled={disabled} onChange={event => { setReferenceType(event.target.value as FilingEvidenceReferenceType); setReference(''); }}>{filingEvidenceReferenceTypes(documentType).map(type => <option key={type} value={type}>{filingEvidenceReferenceLabels[type]}</option>)}</select></Field>
      {referenceType !== 'none' ? <Field label={filingEvidenceReferenceLabels[referenceType]} required><input value={reference} disabled={disabled} maxLength={500} onChange={event => setReference(event.target.value)} placeholder="按原件照实填写"/></Field> : <Field label="原件无编号的核对说明" required><input value={noReferenceReason} disabled={disabled} maxLength={2000} onChange={event => setNoReferenceReason(event.target.value)} placeholder="例如：官方查询截图无独立编号，已核对税号和属期"/></Field>}
      <Field label="原件办理日期" required><input type="date" value={occurredOn} disabled={disabled} onChange={event => setOccurredOn(event.target.value)}/></Field>
      <Field label="官方应缴金额（元，可稍后补充）" hint="只填写原件明确记载的官方应缴；不自动代入本地测算。"><input inputMode="decimal" value={due} disabled={disabled || !scopeConfirmed} onChange={event => setDue(event.target.value)} placeholder="未取得可留空"/></Field>
      {kind === 'payment' && <><Field label="本次原件实际已缴金额（元）" required hint="分次缴款逐笔登记，保留每一笔的真实金额。"><input inputMode="decimal" value={paid} disabled={disabled} onChange={event => setPaid(event.target.value)} placeholder="例如 100.04"/></Field><Field label="其中已核实的税款本金（元）" hint="滞纳金、罚款等不计入本金；尚未拆清时留空。"><input inputMode="decimal" value={principal} disabled={disabled || !scopeConfirmed} onChange={event => setPrincipal(event.target.value)} placeholder="未核实可留空"/></Field></>}
      <Field label="逐项核对原件范围" className="full"><label className="tax-api-review-check"><input type="checkbox" checked={scopeConfirmed} disabled={disabled} onChange={event => { setScopeConfirmed(event.target.checked); if (!event.target.checked) { setPrincipal(''); setDue(''); setNoPaymentRequired(false); } }}/><span>原件中的本条金额 / 结果仅对应 {job.taxpayerId}、{filingEvidenceTaxKindLabels[job.taxKind]}、{job.period}，我已逐项核对。</span></label><small>跨税种或跨期间汇总证明可以先保存为待核实；取得明细前不分配本金。</small></Field>
      {kind === 'declaration' && <Field label="官方缴款结论" className="full"><label className="tax-api-review-check"><input type="checkbox" checked={noPaymentRequired} disabled={disabled || !scopeConfirmed} onChange={event => { setNoPaymentRequired(event.target.checked); if (event.target.checked) setDue('0.00'); }}/><span>已核对官方结果，明确无需缴款</span></label></Field>}
      <Field label="官方原件" required className="full" hint="支持 PDF、PNG、JPEG、JSON；5 MB 以内。"><input type="file" accept="application/pdf,image/png,image/jpeg,application/json,.pdf,.png,.jpg,.jpeg,.json" disabled={disabled} onChange={event => { const selected = event.target.files?.[0]; event.target.value = ''; void selectFile(selected); }}/>{file && <small>已选择：{file.name}</small>}</Field>
      <Field label="来源与核对说明" required className="full"><textarea value={note} disabled={disabled} maxLength={5000} onChange={event => setNote(event.target.value)} placeholder="说明官方渠道、已核实的事项，以及金额差异或待补充材料。"/></Field>
      {replacement && <Field label="补充或更正原因" required className="full"><textarea value={correctionReason} disabled={disabled} maxLength={2000} onChange={event => setCorrectionReason(event.target.value)} placeholder="说明修改了什么及依据，原件与原记录会保留。"/></Field>}
      <Field label="输入本次纳税人识别号确认" required hint={job.taxpayerId} className="full"><input value={confirmation} disabled={disabled} autoComplete="off" spellCheck={false} onChange={event => setConfirmation(event.target.value)}/></Field>
    </div>
    {fileError && <Notice tone="error">{fileError}</Notice>}
    <div className="ws-action-row" style={{ marginTop: 18 }}><button type="button" className="ws-button primary" disabled={!canSave} onClick={save}>{reading ? <LoaderCircle size={14} className="ws-spin"/> : <FileCheck2 size={14}/>}保存现有证明</button><span className="tax-api-form-help">只保存事实；申报、缴款结论继续分别核实。</span></div>
  </section>;
}
