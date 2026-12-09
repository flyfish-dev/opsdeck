import type { FormEvent } from 'react';
import { useEffect, useState } from 'react';
import { Api, pickFile } from '../lib/api';
import { yuan } from '../lib/format';
import type { Contract } from '../lib/types';

export function Contracts() {
  const [items, setItems] = useState<Contract[]>([]);
  const [fileName, setFileName] = useState('');
  const [message, setMessage] = useState('');
  const [draft, setDraft] = useState<Omit<Contract, 'id'>>({ customerName: '', title: '', amount: 0, status: 'draft', signDate: '', receivableDueDate: '', fileId: null });
  const load = () => Api.contracts().then(setItems);
  useEffect(() => { load(); }, []);
  async function chooseContractPdf() {
    const selected = await pickFile([{ name: '合同 PDF', extensions: ['pdf'] }]);
    if (!selected) return;
    const res = await Api.uploadAttachment(selected, 'contract_pdf');
    setDraft({ ...draft, fileId: res.file.id });
    setFileName(res.file.originalName);
    setMessage('合同 PDF 已归档，保存合同时会关联。');
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    await Api.saveContract({ ...draft, amount: Number(draft.amount), signDate: draft.signDate || null, receivableDueDate: draft.receivableDueDate || null });
    setDraft({ customerName: '', title: '', amount: 0, status: 'draft', signDate: '', receivableDueDate: '', fileId: null });
    setFileName('');
    setMessage('已保存合同。');
    load();
  }
  return (
    <div className="page">
      <header className="page-head"><div><h1>合同管理</h1></div></header>
      <section className="card form-card">
        <form onSubmit={submit} className="inline-form">
          <input placeholder="客户名称" value={draft.customerName} onChange={(e) => setDraft({ ...draft, customerName: e.target.value })}/>
          <input placeholder="合同/项目名称" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })}/>
          <input type="number" step="0.01" placeholder="金额" value={draft.amount} onChange={(e) => setDraft({ ...draft, amount: Number(e.target.value) })}/>
          <input type="date" value={draft.signDate ?? ''} onChange={(e) => setDraft({ ...draft, signDate: e.target.value })}/>
          <input type="date" value={draft.receivableDueDate ?? ''} onChange={(e) => setDraft({ ...draft, receivableDueDate: e.target.value })}/>
          <select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as Contract['status'] })}>
            <option value="draft">草稿</option><option value="signed">已签</option><option value="in_progress">进行中</option><option value="accepted">已验收</option><option value="paid">已收款</option><option value="closed">关闭</option>
          </select>
          <button type="button" className="secondary" onClick={chooseContractPdf}>关联 PDF</button>
          <button>保存合同</button>
        </form>
        {fileName ? <p className="hint">已关联：{fileName}</p> : null}
        {message ? <p className="hint">{message}</p> : null}
      </section>
      <section className="card table-card">
        <table><thead><tr><th>客户</th><th>合同</th><th>金额</th><th>状态</th><th>签署日</th><th>回款日</th><th>附件</th></tr></thead>
        <tbody>{items.map((x) => <tr key={x.id}><td>{x.customerName}</td><td><b>{x.title}</b></td><td>{yuan(x.amount)}</td><td>{x.status}</td><td>{x.signDate}</td><td>{x.receivableDueDate}</td><td>{x.fileId ? '已归档' : '-'}</td></tr>)}</tbody></table>
      </section>
    </div>
  );
}
