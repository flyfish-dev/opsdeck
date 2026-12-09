import { useEffect, useState } from 'react';
import { Api, pickFile } from '../lib/api';
import { yuan } from '../lib/format';
import type { FileAttachment, Invoice, InvoiceOcrDraft } from '../lib/types';

const docTypes = [
  ['contract_pdf', '合同 PDF'],
  ['invoice_pdf', '发票 PDF'],
  ['invoice_ofd', '发票 OFD'],
  ['invoice_xml', '发票 XML'],
  ['bank_receipt', '银行回单'],
  ['tax_receipt', '税务回执'],
  ['annual_report', '年报材料'],
  ['other', '其他资料'],
] as const;

function label(type: string) {
  return docTypes.find((x) => x[0] === type)?.[1] ?? type;
}

function invoiceFromDraft(d: InvoiceOcrDraft): Omit<Invoice, 'id'> {
  return {
    direction: 'purchase',
    invoiceType: d.invoiceType || '发票',
    invoiceNo: d.invoiceNo || '',
    invoiceCode: d.invoiceCode || null,
    invoiceDate: d.invoiceDate || new Date().toISOString().slice(0, 10),
    buyerName: d.buyerName || null,
    buyerTaxNo: d.buyerTaxNo || null,
    sellerName: d.sellerName || null,
    sellerTaxNo: d.sellerTaxNo || null,
    amountExclTax: d.amountExclTax || 0,
    totalAmount: d.totalAmount || 0,
    taxAmount: d.taxAmount || 0,
    status: 'draft',
    verifyStatus: 'unverified',
    contractId: null,
    fileId: d.fileId,
    ocrText: d.rawText || null,
  };
}

export function Documents() {
  const [documentType, setDocumentType] = useState('contract_pdf');
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const [drafts, setDrafts] = useState<InvoiceOcrDraft[]>([]);
  const [editing, setEditing] = useState<Record<string, Omit<Invoice, 'id'>>>({});
  const [message, setMessage] = useState('');

  const load = async () => {
    setFiles(await Api.attachments());
    const ocrs = await Api.ocrDrafts();
    setDrafts(ocrs);
    setEditing(Object.fromEntries(ocrs.map((d) => [d.id, invoiceFromDraft(d)])));
  };
  useEffect(() => { load(); }, []);

  async function upload() {
    const extensions = documentType.includes('invoice') ? ['pdf', 'ofd', 'xml'] : documentType.includes('bank') ? ['pdf', 'csv', 'xls', 'xlsx', 'png', 'jpg'] : ['pdf', 'docx', 'png', 'jpg', 'zip'];
    const selected = await pickFile([{ name: label(documentType), extensions }]);
    if (!selected) return;
    const result = await Api.uploadAttachment(selected, documentType);
    setMessage(result.ocrDraft ? `已上传 ${result.file.originalName}，并生成发票识别草稿。` : `已上传 ${result.file.originalName}。`);
    load();
  }

  async function confirm(id: string) {
    const invoice = editing[id];
    if (!invoice?.invoiceNo) return setMessage('请先补充发票号码。');
    await Api.confirmOcrDraft(id, invoice);
    setMessage('已确认发票识别结果并写入发票台账。');
    load();
  }

  return (
    <div className="page">
      <header className="page-head"><div><h1>附件与发票 OCR</h1></div></header>

      <section className="card form-card">
        <div className="inline-form">
          <select value={documentType} onChange={(e) => setDocumentType(e.target.value)}>
            {docTypes.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
          <button onClick={upload}>选择文件并归档</button>
          {message ? <span className="hint">{message}</span> : null}
        </div>
      </section>

      {drafts.length ? <section className="card">
        <div className="section-title">待人工确认的发票识别草稿</div>
        <div className="ocr-list">
          {drafts.map((d) => {
            const form = editing[d.id] || invoiceFromDraft(d);
            return <div className="ocr-card" key={d.id}>
              <div className="ocr-head"><div><b>{d.originalName}</b><div className="muted">置信度 {Math.round(d.confidence * 100)}%｜{d.status}</div></div><span className="pill">{d.invoiceNo || '待补充号码'}</span></div>
              <div className="grid-form compact">
                <label>方向<select value={form.direction} onChange={(e) => setEditing({ ...editing, [d.id]: { ...form, direction: e.target.value as Invoice['direction'] } })}><option value="sales">销项</option><option value="purchase">进项/成本</option></select></label>
                <label>发票类型<input value={form.invoiceType} onChange={(e) => setEditing({ ...editing, [d.id]: { ...form, invoiceType: e.target.value } })}/></label>
                <label>发票号码<input value={form.invoiceNo} onChange={(e) => setEditing({ ...editing, [d.id]: { ...form, invoiceNo: e.target.value } })}/></label>
                <label>开票日期<input type="date" value={form.invoiceDate} onChange={(e) => setEditing({ ...editing, [d.id]: { ...form, invoiceDate: e.target.value } })}/></label>
                <label>价税合计<input type="number" step="0.01" value={form.totalAmount} onChange={(e) => setEditing({ ...editing, [d.id]: { ...form, totalAmount: Number(e.target.value) } })}/></label>
              </div>
              <details><summary>识别原文</summary><div className="raw-text">{d.rawText || '无可显示文本'}</div></details>
              <div className="button-row"><button onClick={() => confirm(d.id)}>确认入账到发票台账</button></div>
            </div>;
          })}
        </div>
      </section> : null}

      <section className="card table-card">
        <div className="section-title">附件库</div>
        <table><thead><tr><th>类型</th><th>文件名</th><th>大小</th><th>关联对象</th><th>状态</th><th>路径</th></tr></thead>
          <tbody>{files.map((f) => <tr key={f.id}><td>{label(f.documentType)}</td><td><b>{f.originalName}</b><div className="muted">{f.extension}</div></td><td>{f.sizeBytes ? yuan(f.sizeBytes / 10000).replace('¥', '') + ' 万字节' : '-'}</td><td>{f.linkedEntityType || '-'} {f.linkedEntityId || ''}</td><td>{f.status}</td><td><code>{f.storagePath}</code></td></tr>)}</tbody></table>
      </section>
    </div>
  );
}
