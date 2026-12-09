import { useEffect, useMemo, useState } from 'react';
import { Api } from '../lib/api';
import { yuan } from '../lib/format';
import type { Account, MonthEndCheck, Voucher } from '../lib/types';

function currentPeriod() { return new Date().toISOString().slice(0, 7); }

export function Accounting() {
  const [period, setPeriod] = useState(currentPeriod());
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [vouchers, setVouchers] = useState<Voucher[]>([]);
  const [checks, setChecks] = useState<MonthEndCheck[]>([]);
  const [message, setMessage] = useState('');

  const totals = useMemo(() => ({
    vouchers: vouchers.length,
    draft: vouchers.filter((v) => v.status !== 'posted').length,
    debit: vouchers.reduce((s, v) => s + v.totalDebit, 0),
    credit: vouchers.reduce((s, v) => s + v.totalCredit, 0),
  }), [vouchers]);

  async function load() {
    setAccounts(await Api.accounts());
    setVouchers(await Api.vouchers(period));
  }

  useEffect(() => { load(); }, [period]);

  async function initAccounts() {
    setAccounts(await Api.ensureDefaultAccounts());
    setMessage('已初始化个体户轻量科目表和自动凭证规则。');
  }

  async function generate() {
    setVouchers(await Api.generateVouchers(period));
    setMessage('已按“流水/发票 → 凭证”的规则生成草稿凭证。');
  }

  async function post(id: string) {
    await Api.postVoucher(id);
    await load();
  }

  async function runChecks() {
    setChecks(await Api.monthEndChecks(period));
    setMessage('已完成月末检查。高风险项处理完再结账。');
  }

  async function close() {
    try {
      await Api.closePeriod(period);
      setMessage(`${period} 已执行结账锁定。`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>凭证与账簿</h1>
        </div>
        <div className="inline-form">
          <input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
          <button onClick={initAccounts}>初始化科目</button>
          <button className="secondary" onClick={generate}>生成凭证</button>
        </div>
      </header>

      <section className="metric-grid compact">
        <div className="card mini-metric"><span>本期凭证</span><b>{totals.vouchers}</b></div>
        <div className="card mini-metric"><span>未过账</span><b>{totals.draft}</b></div>
        <div className="card mini-metric"><span>借方合计</span><b>{yuan(totals.debit)}</b></div>
        <div className="card mini-metric"><span>贷方合计</span><b>{yuan(totals.credit)}</b></div>
        <div className="card mini-metric"><span>借贷差额</span><b>{yuan(totals.debit - totals.credit)}</b></div>
      </section>

      {message ? <div className="notice">{message}</div> : null}

      <section className="split-card">
        <div className="card">
          <div className="section-title">轻量科目表</div>
          <table><thead><tr><th>代码</th><th>科目</th><th>类别</th><th>方向</th></tr></thead>
            <tbody>{accounts.map((a) => <tr key={a.id}><td>{a.code}</td><td>{a.name}</td><td>{a.category}</td><td>{a.normalBalance}</td></tr>)}</tbody></table>
        </div>
        <div className="card">
          <div className="section-title">月末结账检查</div>
          <div className="button-row"><button onClick={runChecks}>运行检查</button><button className="secondary" onClick={close}>处理后结账</button></div>
          {checks.length ? <table><thead><tr><th>模块</th><th>级别</th><th>事项</th><th>状态</th><th>处理建议</th></tr></thead>
            <tbody>{checks.map((c) => <tr key={c.id}><td>{c.module}</td><td><span className={`pill ${c.severity}`}>{c.severity}</span></td><td>{c.title}<p>{c.detail}</p></td><td>{c.status}</td><td>{c.actionHint}</td></tr>)}</tbody></table> : <p>还没有运行检查。</p>}
        </div>
      </section>

      <section className="card table-card">
        <div className="section-title">凭证列表</div>
        {vouchers.length ? <table><thead><tr><th>凭证号</th><th>日期</th><th>摘要</th><th>来源</th><th>金额</th><th>状态</th><th>分录</th><th>操作</th></tr></thead>
          <tbody>{vouchers.map((v) => <tr key={v.id}><td>{v.voucherNo}</td><td>{v.voucherDate}</td><td>{v.summary}</td><td>{v.sourceType}</td><td>{yuan(v.totalDebit)}</td><td><span className="pill">{v.status}</span></td><td>{v.lines.map((line) => <div key={line.id} className="mono">{line.accountCode} {line.accountName} 借 {yuan(line.debit)} / 贷 {yuan(line.credit)}</div>)}</td><td>{v.status !== 'posted' ? <button className="secondary" onClick={() => post(v.id)}>过账</button> : '已过账'}</td></tr>)}</tbody></table> : <p>还没有凭证。先导入流水/发票，再点击“生成凭证”。</p>}
      </section>
    </div>
  );
}
