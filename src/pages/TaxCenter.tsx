import { useEffect, useState } from 'react';
import { Api } from '../lib/api';
import type { TaxCalendarItem, TaxRiskCheck } from '../lib/types';

function currentPeriod() { return new Date().toISOString().slice(0, 7); }

export function TaxCenter() {
  const [year, setYear] = useState(new Date().getFullYear());
  const [period, setPeriod] = useState(currentPeriod());
  const [items, setItems] = useState<TaxCalendarItem[]>([]);
  const [risks, setRisks] = useState<TaxRiskCheck[]>([]);
  const [message, setMessage] = useState('');

  async function build() {
    setItems(await Api.buildTaxCalendar(year));
    setMessage('已按本地规则生成税务日历。实际期限以电子税务局为准。');
  }
  async function check() { setRisks(await Api.taxRiskChecks(period)); }
  useEffect(() => { Api.taxCalendar(year).then(setItems); check(); }, [year, period]);

  return (
    <div className="page">
      <header className="page-head"><div><h1>税务中心</h1></div></header>
      <section className="card inline-form">
        <input type="number" value={year} onChange={(e) => setYear(Number(e.target.value))}/>
        <button onClick={build}>生成税务日历</button>
        <input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
        <button className="secondary" onClick={check}>运行本月风险检查</button>
        <button className="secondary" onClick={() => Api.openOfficial('https://etax.chinatax.gov.cn/')}>打开电子税务局</button>
      </section>
      {message ? <div className="notice">{message}</div> : null}
      <section className="split-card">
        <div className="card table-card">
          <div className="section-title">税务日历</div>
          <table><thead><tr><th>事项</th><th>期间</th><th>截止日</th><th>剩余</th><th>说明</th></tr></thead>
          <tbody>{items.map((x) => <tr key={x.id}><td>{x.title}</td><td>{x.period}</td><td>{x.dueDate}</td><td>{x.daysLeft ?? '-'}</td><td>{x.notes}</td></tr>)}</tbody></table>
        </div>
        <div className="card table-card">
          <div className="section-title">风险预检</div>
          <table><thead><tr><th>级别</th><th>事项</th><th>状态</th><th>处理建议</th></tr></thead>
          <tbody>{risks.map((r) => <tr key={r.id}><td><span className={`pill ${r.severity}`}>{r.severity}</span></td><td>{r.title}<p>{r.detail}</p></td><td>{r.status}</td><td>{r.actionHint}</td></tr>)}</tbody></table>
        </div>
      </section>
    </div>
  );
}
