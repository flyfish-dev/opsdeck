import { useEffect, useMemo, useState } from 'react';
import { Api } from '../lib/api';
import type { DashboardSummary, ProfessionalChecklistItem, ProfessionalHealthSummary } from '../lib/types';
import type { PageKey } from '../navigation';

type StepState = 'done' | 'todo' | 'warn';

type WorkflowStep = {
  id: string;
  title: string;
  owner: string;
  description: string;
  gate: string;
  page: PageKey;
  state: StepState;
  metrics: string[];
};

function currentQuarter() {
  const now = new Date();
  return `Q${Math.floor(now.getMonth() / 3) + 1}`;
}

function itemStatus(items: ProfessionalChecklistItem[], codes: string[]) {
  const found = items.filter((item) => codes.some((code) => item.code.startsWith(code)));
  if (!found.length) return 'todo' as StepState;
  if (found.some((item) => item.status === 'open' && item.severity === 'high')) return 'warn' as StepState;
  if (found.some((item) => item.status === 'open')) return 'todo' as StepState;
  return 'done' as StepState;
}

function stateLabel(state: StepState) {
  if (state === 'done') return '已就绪';
  if (state === 'warn') return '优先处理';
  return '待完善';
}

export function WorkflowCenter({ onNavigate }: { onNavigate: (page: PageKey) => void }) {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [health, setHealth] = useState<ProfessionalHealthSummary | null>(null);
  const [error, setError] = useState('');

  async function refresh() {
    setError('');
    try {
      const [dashboard, professionalHealth] = await Promise.all([Api.dashboard(), Api.professionalHealth()]);
      setSummary(dashboard);
      setHealth(professionalHealth);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => { refresh(); }, []);

  const steps = useMemo<WorkflowStep[]>(() => {
    const checklist = health?.checklist ?? [];
    return [
      {
        id: 'setup', title: '1. 主体建档', owner: '设置/开办', page: 'settings',
        description: '保存营业执照主体、统一社会信用代码、经营者、税务周期、银行账户。',
        gate: '没有主体档案，后续合同、发票、报表都会缺基础字段。',
        state: itemStatus(checklist, ['BASE']),
        metrics: [`健康度 ${health?.score ?? '-'} 分`, `阶段：${health?.stage ?? '加载中'}`],
      },
      {
        id: 'docs', title: '2. 原始资料入池', owner: '附件/OCR', page: 'documents',
        description: '合同、发票、银行回单、验收单先上传归档，系统按文件哈希去重。',
        gate: '所有账务动作必须能反查原始资料。',
        state: itemStatus(checklist, ['DOC', 'INV-001']),
        metrics: [`OCR 待确认 ${summary?.pendingOcrDrafts ?? '-'} 张`, `待核对发票 ${summary?.pendingInvoices ?? '-'} 张`],
      },
      {
        id: 'business', title: '3. 合同与收支', owner: '合同/流水', page: 'ledger',
        description: '合同定回款，银行流水导入，收支先进入现金台账。',
        gate: '走账时必须做到合同主体、收款账户、开票主体一致。',
        state: itemStatus(checklist, ['CON', 'BANK']),
        metrics: [`未结合同 ${summary?.openContracts ?? '-'} 份`, `未匹配流水 ${summary?.unmatchedTransactions ?? '-'} 条`],
      },
      {
        id: 'match', title: '4. 票账款自动匹配', owner: '对账/风控', page: 'reconciliation',
        description: '按金额、日期、对方名称、摘要关键词对合同、发票、流水联合打分。',
        gate: '低置信度只给建议，高风险不自动改账。',
        state: itemStatus(checklist, ['MATCH', 'INV-002']),
        metrics: [`待核对发票 ${summary?.pendingInvoices ?? '-'} 张`, `未匹配流水 ${summary?.unmatchedTransactions ?? '-'} 条`],
      },
      {
        id: 'books', title: '5. 凭证与结账', owner: '凭证/账簿', page: 'accounting',
        description: '从流水和发票生成凭证，人工核对后过账，月末检查通过后锁定期间。',
        gate: '未过账凭证和高风险月末检查会阻止结账。',
        state: itemStatus(checklist, ['ACC', 'CLOSE']),
        metrics: ['支持凭证生成', '支持月末检查'],
      },
      {
        id: 'tax', title: `6. ${currentQuarter()} 申报准备`, owner: '一键报税/税务中心', page: 'taxIntegration',
        description: '生成税务日历，运行风险预检，再生成可对接官方或授权服务商的申报草稿包。',
        gate: '不做模拟登录；正式提交只走官方入口、乐企直连或授权服务商。',
        state: itemStatus(checklist, ['TAX']),
        metrics: [`高风险 ${health?.urgentCount ?? '-'} 项`, `提醒 ${health?.warningCount ?? '-'} 项`],
      },
      {
        id: 'report', title: '7. 报表与年报', owner: '经营分析/年报', page: 'reports',
        description: '月度经营分析、税费预留、报表快照；年报自动整理生产经营信息。',
        gate: '年报前锁定年度资料，保留快照和回执。',
        state: itemStatus(checklist, ['RPT']),
        metrics: ['利润参考', '现金流参考'],
      },
      {
        id: 'safe', title: '8. 加密备份归档', owner: '设置/备份', page: 'settings',
        description: '数据库、附件、审计记录一起导出，换电脑时一键导入。',
        gate: '本地软件必须定期加密备份，密码遗失无法恢复。',
        state: itemStatus(checklist, ['SAFE']),
        metrics: ['普通备份', '加密备份'],
      },
    ];
  }, [health, summary]);

  const nextStep = steps.find((step) => step.state === 'warn') ?? steps.find((step) => step.state === 'todo') ?? steps[0];

  return (
    <div className="page page-wide">
      <header className="page-head hero-head">
        <div>
          <h1>链路中心</h1>
        </div>
        <div className="button-row no-wrap">
          <button className="secondary" onClick={refresh}>刷新状态</button>
          {nextStep ? <button onClick={() => onNavigate(nextStep.page)}>处理下一步</button> : null}
        </div>
      </header>

      {error ? <div className="notice danger">{error}</div> : null}

      <section className="command-card card">
        <div>
          <span className={`pill ${health?.urgentCount ? 'high' : health?.warningCount ? 'medium' : 'low'}`}>{health?.stage ?? '加载中'}</span>
          <h2>下一步：{nextStep?.title ?? '加载中'}</h2>
          <p>{nextStep?.gate ?? '正在读取本地账套状态。'}</p>
        </div>
        <div className="command-score">
          <b>{health?.score ?? '-'}</b>
          <span>健康度</span>
        </div>
      </section>

      <section className="workflow-grid">
        {steps.map((step) => (
          <article className={`workflow-step ${step.state}`} key={step.id}>
            <div className="workflow-step-head">
              <span className={`pill ${step.state === 'done' ? 'low' : step.state === 'warn' ? 'high' : 'medium'}`}>{stateLabel(step.state)}</span>
              <span className="muted">{step.owner}</span>
            </div>
            <h3>{step.title}</h3>
            <div className="workflow-gate">{step.gate}</div>
            <div className="metric-chips">
              {step.metrics.map((metric) => <span key={metric}>{metric}</span>)}
            </div>
            <button className="secondary" onClick={() => onNavigate(step.page)}>进入处理</button>
          </article>
        ))}
      </section>

      {health?.recommendations.length ? (
        <section className="card table-card">
          <div className="section-title">系统推荐优先级</div>
          <table>
            <thead><tr><th>顺序</th><th>建议</th></tr></thead>
            <tbody>{health.recommendations.map((rec, index) => <tr key={rec}><td>{index + 1}</td><td>{rec}</td></tr>)}</tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}
