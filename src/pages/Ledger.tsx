import type { FormEvent } from 'react';
import { useEffect, useState } from 'react';
import { Api, pickFile } from '../lib/api';
import { today, yuan } from '../lib/format';
import type { BankImportPreview, MatchSuggestion, Transaction } from '../lib/types';

export function Ledger() {
  const [items, setItems] = useState<Transaction[]>([]);
  const [preview, setPreview] = useState<BankImportPreview | null>(null);
  const [matches, setMatches] = useState<MatchSuggestion[]>([]);
  const [message, setMessage] = useState('');
  const [draft, setDraft] = useState<Omit<Transaction, 'id'>>({ txnDate: today(), type: 'income', category: '技术服务费', amount: 0, description: '', counterparty: '' });
  const load = async () => {
    setItems(await Api.transactions());
    setMatches(await Api.matchSuggestions());
  };
  useEffect(() => { load(); }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    await Api.addTransaction({ ...draft, amount: Number(draft.amount) });
    setDraft({ txnDate: today(), type: 'income', category: '技术服务费', amount: 0, description: '', counterparty: '' });
    load();
  }

  async function importStatement() {
    const selected = await pickFile([{ name: '银行流水', extensions: ['csv', 'xls', 'xlsx'] }]);
    if (!selected) return;
    setMessage('正在解析银行流水...');
    const p = await Api.importBankStatement(selected);
    setPreview(p);
    setMessage(`已解析 ${p.totalRows} 行，请确认后导入台账。`);
  }

  async function commitImport() {
    if (!preview) return;
    const ids = preview.rows.filter((r) => r.selected && r.txnDate && r.amount).map((r) => r.id);
    const result = await Api.commitBankImport(preview.importId, ids);
    setMessage(`已导入 ${result.importedCount} 条流水，自动匹配 ${result.matchCount} 条。`);
    setPreview(null);
    load();
  }

  async function runMatch() {
    const result = await Api.runAutoMatch();
    setMessage(`已生成 ${result.length} 条匹配建议，其中 ${result.filter((x) => x.applied).length} 条已自动应用。`);
    load();
  }

  function toggleRow(id: string) {
    if (!preview) return;
    setPreview({ ...preview, rows: preview.rows.map((r) => r.id === id ? { ...r, selected: !r.selected } : r) });
  }

  return (
    <div className="page">
      <header className="page-head"><div><h1>收支与银行流水</h1></div></header>

      <section className="card form-card">
        <form onSubmit={submit} className="inline-form">
          <input type="date" value={draft.txnDate} onChange={(e) => setDraft({ ...draft, txnDate: e.target.value })}/>
          <select value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as Transaction['type'] })}>
            <option value="income">收入</option><option value="expense">支出</option><option value="transfer">转账</option>
          </select>
          <input placeholder="分类" value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}/>
          <input type="number" step="0.01" placeholder="金额" value={draft.amount} onChange={(e) => setDraft({ ...draft, amount: Number(e.target.value) })}/>
          <input placeholder="对方" value={draft.counterparty ?? ''} onChange={(e) => setDraft({ ...draft, counterparty: e.target.value })}/>
          <input placeholder="备注" value={draft.description ?? ''} onChange={(e) => setDraft({ ...draft, description: e.target.value })}/>
          <button>记一笔</button>
        </form>
      </section>

      <section className="card form-card">
        <div className="inline-form">
          <button onClick={importStatement}>导入银行流水 CSV/Excel</button>
          <button className="secondary" onClick={runMatch}>重新自动匹配</button>
          {message ? <span className="hint">{message}</span> : null}
        </div>
      </section>

      {preview ? <section className="card table-card">
        <div className="section-title">导入预览：{preview.sourceName}</div>
        <table><thead><tr><th>导入</th><th>日期</th><th>类型</th><th>金额</th><th>对方</th><th>摘要</th><th>余额</th></tr></thead>
          <tbody>{preview.rows.map((r) => <tr key={r.id}>
            <td><input type="checkbox" checked={r.selected} onChange={() => toggleRow(r.id)}/></td>
            <td>{r.txnDate}</td><td>{r.type}</td><td>{r.amount ? yuan(r.amount) : '-'}</td><td>{r.counterparty}</td><td>{r.description}</td><td>{r.balance ? yuan(r.balance) : '-'}</td>
          </tr>)}</tbody></table>
        <div className="button-row"><button onClick={commitImport}>确认导入选中流水</button></div>
      </section> : null}

      {matches.length ? <section className="card table-card">
        <div className="section-title">最近匹配建议</div>
        <table><thead><tr><th>类型</th><th>分数</th><th>理由</th><th>状态</th></tr></thead>
          <tbody>{matches.slice(0, 8).map((m) => <tr key={m.id}><td>{m.matchType}</td><td>{Math.round(m.score * 100)}%</td><td>{m.reason}</td><td>{m.applied ? '已应用' : '待人工确认'}</td></tr>)}</tbody></table>
      </section> : null}

      <section className="card table-card">
        <div className="section-title">收支流水</div>
        <table><thead><tr><th>日期</th><th>类型</th><th>分类</th><th>金额</th><th>对方</th><th>匹配</th><th>备注</th></tr></thead>
        <tbody>{items.map((x) => <tr key={x.id}><td>{x.txnDate}</td><td>{x.type}</td><td>{x.category}</td><td>{yuan(x.amount)}</td><td>{x.counterparty}</td><td><span className="pill">{x.matchStatus || 'unmatched'}</span></td><td>{x.description}</td></tr>)}</tbody></table>
      </section>
    </div>
  );
}
