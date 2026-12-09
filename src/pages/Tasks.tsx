import { useEffect, useState } from 'react';
import { Api } from '../lib/api';
import type { Task } from '../lib/types';

export function Tasks() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const load = () => Api.tasks().then(setTasks);
  useEffect(() => { load(); }, []);
  async function done(id: string) { await Api.completeTask(id); load(); }
  return (
    <div className="page">
      <header className="page-head"><div><h1>待办清单</h1></div></header>
      <section className="card table-card">
        <table>
          <thead><tr><th>状态</th><th>事项</th><th>模块</th><th>截止日</th><th>优先级</th><th>说明</th><th></th></tr></thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.id}>
                <td><span className="pill">{t.status}</span></td>
                <td><b>{t.title}</b></td>
                <td>{t.module}</td>
                <td>{t.dueDate || '-'}</td>
                <td><span className={`pill ${t.priority}`}>{t.priority}</span></td>
                <td>{t.notes}</td>
                <td>{t.status !== 'done' ? <button onClick={() => done(t.id)}>完成</button> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
