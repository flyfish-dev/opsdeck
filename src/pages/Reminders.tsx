import type { FormEvent } from 'react';
import { useEffect, useState } from 'react';
import { Api } from '../lib/api';
import type { ReminderItem } from '../lib/types';

export function Reminders() {
  const [items, setItems] = useState<ReminderItem[]>([]);
  const [daysBefore, setDaysBefore] = useState(7);
  const [draft, setDraft] = useState({ title: '', module: '经营', dueDate: new Date().toISOString().slice(0, 10), priority: 'medium', notes: '' });
  const load = async () => setItems(await Api.reminders(daysBefore));
  useEffect(() => { load(); }, [daysBefore]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!draft.title) return;
    await Api.addReminderTask(draft.title, draft.module, draft.dueDate, draft.priority, draft.notes);
    setDraft({ title: '', module: '经营', dueDate: new Date().toISOString().slice(0, 10), priority: 'medium', notes: '' });
    load();
  }

  return (
    <div className="page">
      <header className="page-head"><div><h1>自动提醒</h1></div></header>
      <section className="card form-card">
        <div className="inline-form">
          <label>提前天数 <input type="number" value={daysBefore} onChange={(e) => setDaysBefore(Number(e.target.value))}/></label>
          <button onClick={load}>刷新提醒</button>
        </div>
      </section>
      <section className="card form-card">
        <form className="inline-form" onSubmit={submit}>
          <input placeholder="提醒事项" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })}/>
          <input placeholder="模块" value={draft.module} onChange={(e) => setDraft({ ...draft, module: e.target.value })}/>
          <input type="date" value={draft.dueDate} onChange={(e) => setDraft({ ...draft, dueDate: e.target.value })}/>
          <select value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })}><option value="high">高</option><option value="medium">中</option><option value="low">低</option></select>
          <input placeholder="备注" value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })}/>
          <button>新增提醒</button>
        </form>
      </section>
      <section className="card table-card">
        <table><thead><tr><th>模块</th><th>事项</th><th>截止日</th><th>剩余</th><th>优先级</th><th>说明</th></tr></thead>
          <tbody>{items.map((x) => <tr key={x.id}><td>{x.module}</td><td><b>{x.title}</b></td><td>{x.dueDate}</td><td>{x.daysLeft == null ? '-' : x.daysLeft < 0 ? `逾期 ${Math.abs(x.daysLeft)} 天` : `${x.daysLeft} 天`}</td><td><span className={`pill ${x.priority}`}>{x.priority}</span></td><td>{x.notes}</td></tr>)}</tbody></table>
      </section>
    </div>
  );
}
