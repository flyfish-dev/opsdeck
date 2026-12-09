import { useState } from 'react';
import { Api } from '../lib/api';
import { yuan } from '../lib/format';
import type { QuarterlyTaxPackage } from '../lib/types';

export function TaxQuarter() {
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [quarter, setQuarter] = useState(Math.floor(now.getMonth() / 3) + 1);
  const [pkg, setPkg] = useState<QuarterlyTaxPackage | null>(null);

  async function generate() {
    setPkg(await Api.quarterlyTaxPackage(year, quarter));
  }

  return (
    <div className="page">
      <header className="page-head"><div><h1>季度申报包</h1></div></header>
      <section className="card inline-form">
        <input type="number" value={year} onChange={(e) => setYear(Number(e.target.value))}/>
        <select value={quarter} onChange={(e) => setQuarter(Number(e.target.value))}>
          <option value={1}>第 1 季度</option><option value={2}>第 2 季度</option><option value={3}>第 3 季度</option><option value={4}>第 4 季度</option>
        </select>
        <button onClick={generate}>生成季度申报包</button>
        <button className="secondary" onClick={() => Api.openOfficial('https://etax.chinatax.gov.cn/')}>打开电子税务局</button>
      </section>
      {pkg ? <>
        <section className="metric-grid compact">
          <div className="card mini-metric"><span>收入流水</span><b>{yuan(pkg.incomeTotal)}</b></div>
          <div className="card mini-metric"><span>支出流水</span><b>{yuan(pkg.expenseTotal)}</b></div>
          <div className="card mini-metric"><span>销项发票</span><b>{yuan(pkg.salesInvoiceTotal)}</b></div>
          <div className="card mini-metric"><span>成本发票</span><b>{yuan(pkg.purchaseInvoiceTotal)}</b></div>
          <div className="card mini-metric"><span>增值税估算</span><b>{yuan(pkg.estimatedVat)}</b></div>
        </section>
        <section className="card">
          <div className="section-title">{pkg.period} 核对结果</div>
          <p>附加税费估算：{yuan(pkg.estimatedSurcharge)}；经营所得参考：{yuan(pkg.estimatedOperatingIncome)}。</p>
          {pkg.warnings.length ? <ul>{pkg.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : <p>暂无明显异常。</p>}
          <details><summary>查看申报包 JSON</summary><textarea readOnly value={pkg.payloadJson}/></details>
        </section>
      </> : null}
    </div>
  );
}
