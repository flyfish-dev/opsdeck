import { useEffect, useMemo, useState } from 'react';
import { Api } from '../lib/api';
import type { DashboardSummary, ProfessionalHealthSummary } from '../lib/types';
import type { PageKey } from '../navigation';
import { yuan } from '../lib/format';
import { Card } from '../components/Card';

export function Dashboard({ onNavigate }: { onNavigate?: (page: PageKey) => void }) {
  const [data, setData] = useState<DashboardSummary | null>(null);
  const [health, setHealth] = useState<ProfessionalHealthSummary | null>(null);

  useEffect(() => {
    Api.dashboard().then(setData);
    Api.professionalHealth().then(setHealth).catch(() => undefined);
  }, []);

  const nextAction = useMemo(() => {
    if (!data) return { label: '进入专业方案', page: 'best' as PageKey };
    if (data.pendingOcrDrafts > 0) return { label: '确认发票 OCR', page: 'documents' as PageKey };
    if (data.unmatchedTransactions > 0) return { label: '处理自动匹配', page: 'ledger' as PageKey };
    if (data.pendingInvoices > 0) return { label: '核对发票状态', page: 'invoices' as PageKey };
    if (data.openContracts > 0) return { label: '跟进合同回款', page: 'contracts' as PageKey };
    return { label: '进入专业方案', page: 'best' as PageKey };
  }, [data]);

  if (!data) return <div className="page"><h1>总览</h1><p>加载中...</p></div>;

  return (
    <div className="page">
      <header className="page-head hero-head">
        <div>
          <span className="eyebrow">经营健康 · 本地账套</span>
          <h1>经营总览</h1>
        </div>
        <div className="button-row">
          <button onClick={() => onNavigate?.(nextAction.page)}>{nextAction.label}</button>
          <button className="secondary" onClick={() => onNavigate?.('best')}>查看完整链路</button>
        </div>
      </header>

      <div className="metric-grid metric-grid-7">
        <Card title="未完成待办" value={data.todoCount} hint="开办、税务、银行、年报" />
        <Card title="本月收入" value={yuan(data.monthlyIncome)} hint="按收款流水统计" />
        <Card title="本月支出" value={yuan(data.monthlyExpense)} hint="成本、费用、服务费" />
        <Card title="未结合同" value={data.openContracts} hint="未完成/未收款" />
        <Card title="待核对发票" value={data.pendingInvoices} hint="未验真或未关联" />
        <Card title="未匹配流水" value={data.unmatchedTransactions} hint="需关联合同/发票" />
        <Card title="OCR 待确认" value={data.pendingOcrDrafts} hint="发票草稿" />
      </div>

      <section className="split-card dashboard-split">
        <div className="card">
          <div className="section-title">今日优先级</div>
          {health?.recommendations.length ? (
            <ol className="compact-list">{health.recommendations.slice(0, 4).map((x) => <li key={x}>{x}</li>)}</ol>
          ) : <p>暂无高优先级风险。建议按月导入流水、生成凭证、对账和备份。</p>}
        </div>
        <div className="card health-mini-card">
          <div>
            <div className="section-title">健康度</div>
          </div>
          <div className="health-score small"><b>{health?.score ?? '-'}</b><span>{health?.grade ?? '未计算'}</span></div>
        </div>
      </section>

      <section className="card">
        <div className="section-title">最近要处理</div>
        <div className="task-list">
          {data.dueTasks.length ? data.dueTasks.map((task) => (
            <div className="task-row" key={task.id}>
              <span className={`pill ${task.priority}`}>{task.priority}</span>
              <div>
                <b>{task.title}</b>
                <p>{task.notes}</p>
              </div>
            </div>
          )) : <p>暂无待办。建议保持每周对账、每月备份、每季度申报前核对。</p>}
        </div>
      </section>
    </div>
  );
}
