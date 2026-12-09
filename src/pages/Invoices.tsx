import type { FormEvent } from 'react';
import { useEffect, useState } from 'react';
import { Api, pickFile } from '../lib/api';
import { today, yuan } from '../lib/format';
import type { Invoice } from '../lib/types';

export function Invoices() {
  const [items, setItems] = useState<Invoice[]>([]);
  const [message, setMessage] = useState('');
  const [draft, setDraft] = useState<Omit<Invoice, 'id'>>({ direction: 'sales', invoiceType: '数电普通发票', invoiceNo: '', invoiceDate: today(), totalAmount: 0, taxAmount: 0, amountExclTax: 0, status: 'draft', verifyStatus: 'unverified' });
  const load = () => Api.invoices().then(setItems);
  useEffect(() => { load(); }, []);
  async function submit(e: FormEvent) {
    e.preventDefault();
    await Api.saveInvoice({ ...draft, totalAmount: Number(draft.totalAmount), taxAmount: Number(draft.taxAmount ?? 0), amountExclTax: Number(draft.amountExclTax ?? 0) });
    setDraft({ direction: 'sales', invoiceType: '数电普通发票', invoiceNo: '', invoiceDate: today(), totalAmount: 0, taxAmount: 0, amountExclTax: 0, status: 'draft', verifyStatus: 'unverified' });
    load();
  }
  async function importInvoice() {
    const selected = await pickFile([{ name: '发票文件', extensions: ['pdf', 'ofd', 'xml'] }]);
    if (!selected) return;
    const ext = selected.split('.').pop()?.toLowerCase();
    const type = ext === 'xml' ? 'invoice_xml' : ext === 'ofd' ? 'invoice_ofd' : 'invoice_pdf';
    const res = await Api.uploadAttachment(selected, type);
    setMessage(res.ocrDraft ? '已生成识别草稿，请到“附件/OCR”确认。' : '已导入发票附件。');
    load();
  }
  return (
    <div className="page">
      <header className="page-head"><div><h1>发票管理</h1></div></header>
      <section className="card form-card">
        <form onSubmit={submit} className="inline-form">
          <select value={draft.direction} onChange={(e) => setDraft({ ...draft, direction: e.target.value as Invoice['direction'] })}><option value="sales">销项</option><option value="purchase">进项/成本</option></select>
          <input placeholder="发票类型" value={draft.invoiceType} onChange={(e) => setDraft({ ...draft, invoiceType: e.target.value })}/>
          <input placeholder="发票号码" value={draft.invoiceNo} onChange={(e) => setDraft({ ...draft, invoiceNo: e.target.value })}/>
          <input type="date" value={draft.invoiceDate} onChange={(e) => setDraft({ ...draft, invoiceDate: e.target.value })}/>
          <input type="number" step="0.01" placeholder="不含税金额" value={draft.amountExclTax ?? 0} onChange={(e) => setDraft({ ...draft, amountExclTax: Number(e.target.value) })}/>
          <input type="number" step="0.01" placeholder="税额" value={draft.taxAmount ?? 0} onChange={(e) => setDraft({ ...draft, taxAmount: Number(e.target.value) })}/>
          <input type="number" step="0.01" placeholder="价税合计" value={draft.totalAmount} onChange={(e) => setDraft({ ...draft, totalAmount: Number(e.target.value) })}/>
          <button>保存发票</button>
        </form>
      </section>
      <section className="card form-card">
        <div className="inline-form">
          <button onClick={importInvoice}>导入发票 PDF/OFD/XML 并识别</button>
          <button className="secondary" onClick={() => Api.openOfficial('https://inv-veri.chinatax.gov.cn/')}>打开官方发票查验平台</button>
          {message ? <span className="hint">{message}</span> : null}
        </div>
      </section>
      <section className="card table-card">
        <table><thead><tr><th>方向</th><th>类型</th><th>号码</th><th>日期</th><th>不含税</th><th>税额</th><th>价税合计</th><th>验真</th></tr></thead>
        <tbody>{items.map((x) => <tr key={x.id}><td>{x.direction}</td><td>{x.invoiceType}</td><td>{x.invoiceNo}</td><td>{x.invoiceDate}</td><td>{x.amountExclTax ? yuan(x.amountExclTax) : '-'}</td><td>{x.taxAmount ? yuan(x.taxAmount) : '-'}</td><td>{yuan(x.totalAmount)}</td><td>{x.verifyStatus}</td></tr>)}</tbody></table>
      </section>
    </div>
  );
}
