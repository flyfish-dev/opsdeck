import { useState } from 'react';
import { Api } from '../lib/api';
import { yuan } from '../lib/format';
import type { AnnualReportDraft } from '../lib/types';

export function AnnualReport() {
  const [year, setYear] = useState(new Date().getFullYear() - 1);
  const [draft, setDraft] = useState<AnnualReportDraft | null>(null);
  async function generate() { setDraft(await Api.annualReport(year)); }
  return (
    <div className="page">
      <header className="page-head"><div><h1>年报向导</h1></div></header>
      <section className="card inline-form">
        <input type="number" value={year} onChange={(e) => setYear(Number(e.target.value))}/>
        <button onClick={generate}>生成年报向导草稿</button>
        <button className="secondary" onClick={() => Api.openOfficial('https://www.gsxt.gov.cn/')}>打开国家企业信用信息公示系统</button>
      </section>
      {draft ? <>
        <section className="steps">
          {['核对合同/发票/流水是否齐全', '确认生产经营信息和联系方式', '确认网站/网店、行政许可', '登录官方系统提交并归档回执'].map((t, i) => (
            <section className="card step" key={t}><div className="step-no">{i + 1}</div><div><h3>{t}</h3><p>{i === 0 ? '先处理未匹配流水和未确认发票。' : i === 3 ? '软件生成草稿，不代替官方提交。' : '按官方表单逐项核对。'}</p></div></section>
          ))}
        </section>
        <section className="card report-card">
          <div className="section-title">{draft.year} 年度草稿</div>
          <dl className="report-grid">
            <dt>经营收入</dt><dd>{yuan(draft.revenue)}</dd>
            <dt>经营支出</dt><dd>{yuan(draft.expense)}</dd>
            <dt>净额参考</dt><dd>{yuan(draft.netIncome)}</dd>
            <dt>税费合计</dt><dd>{yuan(draft.taxPaid)}</dd>
            <dt>从业人数</dt><dd>{draft.employees}</dd>
            <dt>生产经营信息</dt><dd>{draft.productionInfo}</dd>
            <dt>网站/网店</dt><dd>{draft.websites.length ? draft.websites.join('、') : '无'}</dd>
            <dt>行政许可</dt><dd>{draft.licenses.length ? draft.licenses.join('、') : '无'}</dd>
          </dl>
        </section>
        <section className="card">
          <div className="section-title">提交前必须处理</div>
          {draft.pendingItems.length ? <ul>{draft.pendingItems.map((x) => <li key={x}>{x}</li>)}</ul> : <p>本地台账暂无明显待处理项。</p>}
        </section>
      </> : null}
    </div>
  );
}
