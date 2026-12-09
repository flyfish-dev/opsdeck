import { useEffect, useMemo, useState } from 'react';
import { Api } from '../lib/api';
import { yuan } from '../lib/format';
import type { TaxIntegrationMode, TaxIntegrationOption, TaxIntegrationReadiness, TaxSubmissionBundle } from '../lib/types';

function modeLabel(mode: TaxIntegrationMode | string) {
  const map: Record<string, string> = {
    official_assisted: '官方入口辅助申报',
    leqi_direct: '乐企直连',
    third_party_api: '授权第三方申报 API',
    tax_agent: '代理记账/涉税服务协同',
  };
  return map[mode] ?? mode;
}

function nowQuarter() {
  const d = new Date();
  return Math.floor(d.getMonth() / 3) + 1;
}

export function TaxIntegration() {
  const [readiness, setReadiness] = useState<TaxIntegrationReadiness | null>(null);
  const [options, setOptions] = useState<TaxIntegrationOption[]>([]);
  const [mode, setMode] = useState<TaxIntegrationMode>('official_assisted');
  const [year, setYear] = useState(new Date().getFullYear());
  const [quarter, setQuarter] = useState(nowQuarter());
  const [bundle, setBundle] = useState<TaxSubmissionBundle | null>(null);
  const [message, setMessage] = useState('');

  async function refresh() {
    const [nextOptions, nextReadiness] = await Promise.all([Api.taxIntegrationOptions(), Api.taxIntegrationReadiness()]);
    setOptions(nextOptions);
    setReadiness(nextReadiness);
    setMode(nextReadiness.recommendedMode);
  }

  async function generate() {
    setBundle(await Api.taxSubmissionBundle(year, quarter, mode));
    setMessage('已生成本地申报接口草稿包。正式提交前请处理阻断项，并在官方系统或授权服务商侧确认。');
  }

  useEffect(() => { refresh(); }, []);

  const selected = useMemo(() => options.find((x) => x.id === mode), [options, mode]);

  return (
    <div className="page page-wide">
      <header className="page-head">
        <div>
          <h1>一键报税方案</h1>
        </div>
        <div className="button-row">
          <button className="secondary" onClick={refresh}>重新检查</button>
          <button className="secondary" onClick={() => Api.openOfficial('https://etax.chinatax.gov.cn/')}>电子税务局</button>
          <button className="secondary" onClick={() => Api.openOfficial('https://etax.chinatax.gov.cn/wszx-web/bszm/apps/views/beforeLogin/indexBefore/pageIndex.html#/')}>自然人电子税务局</button>
        </div>
      </header>

      <section className="metric-grid four">
        <div className="card mini-metric"><span>推荐路径</span><b>{readiness ? readiness.recommendedModeName : '-'}</b></div>
        <div className="card mini-metric"><span>就绪度</span><b>{readiness ? `${readiness.score}%` : '-'}</b></div>
        <div className="card mini-metric"><span>当前模式</span><b>{modeLabel(mode)}</b></div>
        <div className="card mini-metric"><span>申报包状态</span><b>{bundle ? (bundle.readyToSubmit ? '可提交核对' : '需处理阻断') : '未生成'}</b></div>
      </section>

      <section className="split-card tax-integration-split">
        <div className="card">
          <div className="section-title">接入路径</div>
          <div className="integration-options">
            {options.map((opt) => (
              <button key={opt.id} className={`option-card ${mode === opt.id ? 'active' : ''}`} onClick={() => setMode(opt.id)}>
                <div className="workflow-step-head"><b>{opt.name}</b><span className={`pill ${opt.status === 'available' ? 'done' : opt.status === 'needs_setup' ? 'medium' : 'high'}`}>{opt.status}</span></div>
                <div className="muted">{opt.oneClickLevel}</div>
                <div className="fit-bar"><span style={{ width: `${opt.fitScore}%` }} /></div>
                <small>适配度 {opt.fitScore}%</small>
              </button>
            ))}
          </div>
        </div>
        <div className="card">
          <div className="section-title">申报就绪检查</div>
          <p>{readiness?.summary}</p>
          <div className="checklist-compact">
            {readiness?.checklist.map((item) => (
              <div className="check-row" key={item.code}>
                <span className={`pill ${item.status === 'passed' ? 'done' : item.severity}`}>{item.status === 'passed' ? '已通过' : item.severity}</span>
                <div><b>{item.title}</b><p>{item.detail}</p><small>{item.actionHint}</small></div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="card form-card">
        <div className="section-title">生成申报接口草稿包</div>
        <div className="grid-form compact">
          <label>年份<input type="number" value={year} onChange={(e) => setYear(Number(e.target.value))} /></label>
          <label>季度<select value={quarter} onChange={(e) => setQuarter(Number(e.target.value))}><option value={1}>第 1 季度</option><option value={2}>第 2 季度</option><option value={3}>第 3 季度</option><option value={4}>第 4 季度</option></select></label>
          <label>提交模式<select value={mode} onChange={(e) => setMode(e.target.value as TaxIntegrationMode)}>{options.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
          <button onClick={generate}>生成申报包</button>
          <button className="secondary" onClick={() => Api.openOfficial('https://inv-veri.chinatax.gov.cn/')}>发票查验</button>
        </div>
        {message ? <div className="notice">{message}</div> : null}
        {selected ? <div className="summary-box"><b>{selected.name}：</b>{selected.recommendedAction}</div> : null}
      </section>

      {bundle ? (
        <section className="split-card">
          <div className="card table-card">
            <div className="section-title">表单字段映射</div>
            <table>
              <thead><tr><th>字段</th><th>金额/值</th><th>来源</th><th>状态</th></tr></thead>
              <tbody>{bundle.formLines.map((line) => <tr key={line.code}><td>{line.label}<div className="mono">{line.code}</div></td><td>{typeof line.value === 'number' ? yuan(line.value) : String(line.value)}</td><td>{line.source}<p>{line.note}</p></td><td><span className={`pill ${line.verifyStatus === 'ok' ? 'done' : line.verifyStatus}`}>{line.verifyStatus}</span></td></tr>)}</tbody>
            </table>
          </div>
          <div className="card">
            <div className="section-title">阻断项与提示</div>
            {bundle.blockingIssues.length ? <ul>{bundle.blockingIssues.map((x) => <li key={x}>{x}</li>)}</ul> : <p>没有阻断项，可以进入正式系统核对。</p>}
            {bundle.warnings.length ? <><h3>提示</h3><ul>{bundle.warnings.map((x) => <li key={x}>{x}</li>)}</ul></> : null}
            <details><summary>查看 API 草稿 JSON</summary><pre>{bundle.payloadJson}</pre></details>
          </div>
        </section>
      ) : null}
    </div>
  );
}
