import { useEffect, useState } from 'react';
import { Api } from '../lib/api';
import { yuan } from '../lib/format';
import type { ReconciliationSummary, TaxRiskCheck } from '../lib/types';

function currentPeriod() { return new Date().toISOString().slice(0, 7); }

export function Reconciliation() {
  const [period, setPeriod] = useState(currentPeriod());
  const [summary, setSummary] = useState<ReconciliationSummary | null>(null);
  const [risks, setRisks] = useState<TaxRiskCheck[]>([]);

  async function run() {
    setSummary(await Api.reconciliationSummary(period));
    setRisks(await Api.taxRiskChecks(period));
  }
  useEffect(() => { run(); }, [period]);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>对账与风控</h1>
        </div>
        <div className="inline-form"><input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} /><button onClick={run}>重新检查</button></div>
      </header>

      {summary ? <>
        <section className="metric-grid compact">
          <div className="card mini-metric"><span>银行净流入</span><b>{yuan(summary.bankStatementTotal)}</b></div>
          <div className="card mini-metric"><span>账簿银行发生额</span><b>{yuan(summary.ledgerCashTotal)}</b></div>
          <div className="card mini-metric"><span>差异</span><b>{yuan(summary.difference)}</b></div>
          <div className="card mini-metric"><span>未匹配流水</span><b>{summary.unmatchedTransactions}</b></div>
          <div className="card mini-metric"><span>未过账凭证</span><b>{summary.unpostedVouchers}</b></div>
        </section>
        <section className="card">
          <div className="section-title">对账结论：{summary.status}</div>
          <ul>{summary.recommendations.map((r) => <li key={r}>{r}</li>)}</ul>
        </section>
      </> : null}

      <section className="card table-card">
        <div className="section-title">税务风险检查</div>
        <table><thead><tr><th>风险码</th><th>级别</th><th>事项</th><th>状态</th><th>说明</th><th>建议</th></tr></thead>
          <tbody>{risks.map((r) => <tr key={r.id}><td>{r.riskCode}</td><td><span className={`pill ${r.severity}`}>{r.severity}</span></td><td>{r.title}</td><td>{r.status}</td><td>{r.detail}</td><td>{r.actionHint}</td></tr>)}</tbody></table>
      </section>

      <section className="steps">
        {['流水对账：银行流水必须完整导入', '票账对账：发票与合同/流水要关联', '凭证对账：借贷平衡并过账', '税务核对：生成申报包前处理风险'].map((title, i) => (
          <section className="card step" key={title}><div className="step-no">{i + 1}</div><div><h3>{title}</h3><p>保留差异原因和附件证据，避免年底临时补账。</p></div></section>
        ))}
      </section>
    </div>
  );
}
