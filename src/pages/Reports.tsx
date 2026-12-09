import { useState } from 'react';
import { Api } from '../lib/api';
import { yuan } from '../lib/format';
import type { FinancialReport } from '../lib/types';

function currentPeriod() { return new Date().toISOString().slice(0, 7); }

export function Reports() {
  const [period, setPeriod] = useState(currentPeriod());
  const [report, setReport] = useState<FinancialReport | null>(null);

  async function generate() {
    setReport(await Api.financialReport(period));
  }

  return (
    <div className="page">
      <header className="page-head"><div><h1>经营分析</h1></div></header>
      <section className="card inline-form">
        <input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
        <button onClick={generate}>生成经营报表</button>
      </section>
      {report ? <>
        <section className="metric-grid compact">
          <div className="card mini-metric"><span>收入</span><b>{yuan(report.revenue)}</b></div>
          <div className="card mini-metric"><span>支出</span><b>{yuan(report.expense)}</b></div>
          <div className="card mini-metric"><span>利润参考</span><b>{yuan(report.profit)}</b></div>
          <div className="card mini-metric"><span>现金净额</span><b>{yuan(report.cashBalance)}</b></div>
          <div className="card mini-metric"><span>税费预留</span><b>{yuan(report.taxReserve)}</b></div>
        </section>
        <section className="metric-grid four">
          <div className="card mini-metric"><span>应收合同</span><b>{yuan(report.receivable)}</b></div>
          <div className="card mini-metric"><span>应付/成本票</span><b>{yuan(report.payable)}</b></div>
          <div className="card mini-metric"><span>凭证数</span><b>{report.voucherCount}</b></div>
          <div className="card mini-metric"><span>未过账凭证</span><b>{report.unpostedVoucherCount}</b></div>
        </section>
        <section className="card">
          <div className="section-title">报表提示</div>
          {report.warnings.length ? <ul>{report.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : <p>暂无明显异常。</p>}
          <details><summary>查看报表 JSON 快照</summary><textarea readOnly value={report.payloadJson} /></details>
        </section>
      </> : <section className="card"><p>先生成凭证并过账，再生成报表会更准确。</p></section>}
    </div>
  );
}
