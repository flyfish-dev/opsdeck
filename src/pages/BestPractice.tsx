import { useEffect, useMemo, useState } from 'react';
import { Api } from '../lib/api';
import type { ProfessionalChecklistItem, ProfessionalHealthSummary } from '../lib/types';

function badgeClass(item: ProfessionalChecklistItem) {
  if (item.status === 'passed') return 'low';
  if (item.severity === 'high') return 'high';
  if (item.severity === 'medium') return 'medium';
  return 'info';
}

export function BestPractice() {
  const [health, setHealth] = useState<ProfessionalHealthSummary | null>(null);
  const [error, setError] = useState('');

  async function refresh() {
    setError('');
    try { setHealth(await Api.professionalHealth()); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }

  useEffect(() => { refresh(); }, []);

  const groups = useMemo(() => {
    const map = new Map<string, ProfessionalChecklistItem[]>();
    for (const item of health?.checklist ?? []) {
      const list = map.get(item.module) ?? [];
      list.push(item);
      map.set(item.module, list);
    }
    return Array.from(map.entries());
  }, [health]);

  return (
    <div className="page page-wide">
      <header className="page-head hero-head">
        <div><h1>健康检查</h1></div>
        <div className="button-row no-wrap"><button className="secondary" onClick={refresh}>重新检查</button></div>
      </header>

      {error ? <div className="notice danger">{error}</div> : null}

      <section className="health-card card">
        <div>
          <span className={`pill ${health?.urgentCount ? 'high' : health?.warningCount ? 'medium' : 'low'}`}>{health?.stage ?? '读取中'}</span>
          <h2>当前账套评分：{health?.grade ?? '-'}</h2>
          <div className="metric-chips">
            <span>高风险 {health?.urgentCount ?? 0}</span>
            <span>提醒项 {health?.warningCount ?? 0}</span>
            <span>检查项 {health?.checklist.length ?? 0}</span>
          </div>
        </div>
        <div className="health-score"><b>{health?.score ?? '-'}</b><span>健康度</span></div>
      </section>

      {health?.recommendations.length ? (
        <section className="card table-card">
          <div className="section-title">下一步动作</div>
          <table>
            <thead><tr><th>顺序</th><th>系统建议</th></tr></thead>
            <tbody>{health.recommendations.map((r, i) => <tr key={r}><td>{i + 1}</td><td>{r}</td></tr>)}</tbody>
          </table>
        </section>
      ) : null}

      <section className="checklist-grid">
        {groups.map(([module, items]) => (
          <section className="card" key={module}>
            <div className="section-title">{module}</div>
            <div className="check-list">
              {items.map((item) => (
                <div className="check-row" key={item.code}>
                  <span className={`pill ${badgeClass(item)}`}>{item.status === 'passed' ? '通过' : item.severity}</span>
                  <div>
                    <b>{item.title}</b>
                    <div className="muted">{item.detail}</div>
                    {item.status !== 'passed' ? <div className="hint">下一步：{item.actionHint}</div> : null}
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}
      </section>
    </div>
  );
}
