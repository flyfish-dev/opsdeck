import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowRight, BadgeCheck, Check, CircleDot, ClipboardCheck, Clock3, Download, ExternalLink, FileCheck2, FileJson2, FileText, History, Info, Landmark, LoaderCircle, LockKeyhole, PlugZap, Plus, RefreshCw, Send, ShieldCheck } from 'lucide-react';
import type { ApiTaxRecord, Filing } from '../core/types';
import type { ProviderStatus, TaxDiscovery, TaxFollowUp, TaxGatewayClient, TaxJob, TaxJobStatus, TaxKind, TaxManualResolution, TaxEvidenceFile, TaxDiagnosticInput, TaxDiagnosticReport, TaxCertificateFile } from '../tax/types';
import type { PageProps } from './types';
import { manualResolutionMode } from '../tax/manual-resolution';
import { taxOfficialEvidenceIssues } from '../tax/evidence-consistency';
import { TaxApiEvidence } from './TaxApiEvidence';
import { Badge, DataTable, DetailList, Drawer, Empty, Field, Notice, SectionHead, Select, downloadText, money, minor } from './ui';
import './tax-api.css';

const kindNames: Record<TaxKind, string> = {
  vat_small: '小规模增值税及附加', pit_business_a: '经营所得预缴 · A 表', pit_business_b: '经营所得汇算 · B 表',
  pit_business_c: '多处经营所得汇总 · C 表', stamp: '印花税', financial_statements: '财务报表报送',
};
const stateNames: Record<TaxJobStatus, string> = {
  draft: '待复核', reviewed: '待提交', submitting: '正在提交', processing: '税局处理中', unknown: '结果待核实',
  succeeded: '申报成功', payment_due: '申报成功 · 待缴款', paid: '已缴款', failed: '申报失败', cancelled: '已作废', archived: '已归档',
};
const fieldNames: Record<string, string> = {
  orgId: '服务商企业 ID', aggOrgId: '生产经营主体 ID', accountId: '办税账户 ID', year: '申报年度', period: '申报期别',
  skssqq: '税款所属期起', skssqz: '税款所属期止', isDirectDeclare: '直接申报标记', yjns: '已缴税额', nsrsbh: '纳税人识别号',
  nsrmc: '纳税人名称', djxh: '登记序号', zspmDm: '征收品目代码', zsxmDm: '征收项目代码', pzxh: '申报凭证序号',
  bqsr: '本期收入', ljzje: '累计收入金额', ybtse: '应补退税额', ynssde: '应纳税所得额', ljynssde: '累计应纳税所得额',
  yjse: '已缴税额', sl: '税率', sskcs: '速算扣除数', jmsye: '减免税额', ljjmsye: '累计减免税额', xm: '姓名',
  zjhm: '证件号码', sfzjhm: '身份证件号码', sbbzlDm: '申报表种类代码', sbbzl: '申报表种类', taxAmount: '税额',
};
const completed = new Set<TaxJobStatus>(['succeeded', 'payment_due', 'paid', 'archived']);
const processing = new Set<TaxJobStatus>(['submitting', 'processing', 'unknown']);
const officialLinks = [
  { label: '山西省电子税务局', url: 'https://etax.shanxi.chinatax.gov.cn/' },
  { label: '自然人电子税务局', url: 'https://etax.chinatax.gov.cn/' },
];
const formatTime = (at: string) => at ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(at)) : '—';
const errorText = (error: unknown) => {
  if (!(error instanceof Error)) return String(error);
  const detail = error as Error & { action?: string; requestId?: string };
  return [detail.message, detail.action, detail.requestId ? `服务商请求编号：${detail.requestId}` : ''].filter(Boolean).join(' ');
};
const jobTone = (status: TaxJobStatus) => ['failed', 'cancelled'].includes(status) ? 'danger' : ['succeeded', 'paid', 'archived'].includes(status) ? 'good' : ['unknown', 'payment_due', 'draft'].includes(status) ? 'warn' : 'neutral';

const jobStatusName = (job: TaxJob) => job.status === 'cancelled' && job.attempts === 0 ? '草稿已关闭' : job.status === 'archived' && job.feedback?.outcome === 'cancelled' ? '作废记录已归档' : stateNames[job.status];
function JobBadge({ job }: { job: TaxJob }) {
  return <Badge tone={jobTone(job.status)}>{jobStatusName(job)}</Badge>;
}

function EnvironmentBadge({ environment }: { environment: 'production' | 'sandbox' }) {
  return <span className={`tax-api-environment ${environment}`}><CircleDot size={10}/>{environment === 'production' ? '正式环境' : '个税沙箱'}</span>;
}

function flattenFields(value: unknown, prefix = ''): { path: string; label: string; value: string }[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => flattenFields(item, `${prefix}[${index + 1}]`));
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => flattenFields(item, prefix ? `${prefix}.${key}` : key));
  const key = prefix.split('.').pop()?.replace(/\[\d+\]$/, '') ?? prefix;
  return [{ path: prefix, label: fieldNames[key] ?? prefix, value: value === null ? '空值' : typeof value === 'boolean' ? value ? '是' : '否' : String(value ?? '') }];
}

function FlowSteps({ job }: { job: TaxJob }) {
  const stage = job.status === 'draft' ? 1 : job.status === 'reviewed' ? 2 : ['submitting', 'processing', 'unknown', 'failed'].includes(job.status) ? 3 : job.status === 'archived' ? 5 : 4;
  return <ol className="tax-api-flow" aria-label="申报进度">{['生成申报表', '人工复核', '提交与反馈', '缴款与回执', '归档完成'].map((label, index) => <li key={label} className={stage > index + 1 ? 'done' : stage === index + 1 ? 'current' : ''}><span>{stage > index + 1 ? <Check size={12}/> : index + 1}</span>{label}</li>)}</ol>;
}

function JobPayload({ job }: { job: TaxJob }) {
  const [all, setAll] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const fields = useMemo(() => flattenFields(job.payload), [job.payload]);
  return <section className="tax-api-drawer-section"><h3>完整申报数据 · {fields.length} 个字段</h3><p className="tax-api-form-help" style={{ marginBottom: 12 }}>核对主体、所属期、收入、扣除、优惠及已缴税额。金额和代码按服务商申报表口径展示。</p>
    <div className="tax-api-review-fields">{(all ? fields : fields.slice(0, 24)).map((field, index) => <div className="tax-api-review-field" key={`${field.path}-${index}`}><span className="path" title={field.path}>{field.label}</span><span className="value">{field.value || '（空）'}</span></div>)}</div>
    {fields.length > 24 && <button type="button" className="ws-text-button" style={{ marginTop: 8 }} onClick={() => setAll(!all)}>{all ? '收起字段' : `展开其余 ${fields.length - 24} 个字段`}</button>}
    {downloadError && <Notice tone="error">{downloadError}</Notice>}<details className="tax-api-json"><summary>查看服务商原始申报数据</summary><pre>{JSON.stringify(job.payload, null, 2)}</pre></details>
    <button type="button" className="ws-text-button" style={{ marginTop: 8 }} onClick={() => { setDownloadError(''); downloadText(`OpsDeck-${job.taxKind}-${job.period}-review.json`, JSON.stringify({ taxpayerId: job.taxpayerId, period: job.period, environment: job.environment, formHash: job.formHash, payload: job.payload }, null, 2), 'application/json;charset=utf-8').catch(error => setDownloadError(errorText(error))); }}><Download size={12} style={{ verticalAlign: -2, marginRight: 5 }}/>下载待复核申报表</button>
  </section>;
}

export function TaxApi({ state, services, busy, navigate, notify }: PageProps) {
  const gateway = services.taxGateway;
  const [provider, setProvider] = useState<ProviderStatus | null>(null);
  const [jobs, setJobs] = useState<TaxJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState('');
  const pendingRef = useRef(false);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [drawerTab, setDrawerTab] = useState<'review' | 'records' | 'followup' | 'manual' | 'evidence'>('review');
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [autoPoll, setAutoPoll] = useState(false);
  const [uncertainSubmissions, setUncertainSubmissions] = useState<Set<string>>(new Set());
  const pollCounts = useRef(new Map<string, number>());
  const selected = jobs.find(job => job.id === selectedId);
  const syncedRecord = selected ? state.apiTaxRecords?.find(record => record.jobId === selected.id) : undefined;
  const activeGateway = (): TaxGatewayClient => { if (!gateway) throw new Error('当前运行方式没有连接本地报税网关。请使用 npm start 启动后，在本机地址打开。'); return gateway; };
  const updateJob = useCallback((job: TaxJob) => {
    setJobs(previous => [job, ...previous.filter(item => item.id !== job.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    if (!['draft', 'reviewed'].includes(job.status)) setUncertainSubmissions(previous => { const next = new Set(previous); next.delete(job.id); return next; });
  }, []);
  const run = useCallback(async <T,>(label: string, operation: () => Promise<T>): Promise<T | undefined> => {
    if (pendingRef.current) return undefined;
    pendingRef.current = true; setPending(label); setError('');
    try { return await operation(); }
    catch (failure) { const message = errorText(failure); setError(message); notify(message, true); return undefined; }
    finally { pendingRef.current = false; setPending(''); }
  }, [notify]);
  const refreshAll = useCallback(async () => {
    if (!gateway) { setLoading(false); return; }
    const status = await gateway.status();
    setProvider(status);
    if (!status.available) return;
    const records = await gateway.listJobs(state.id);
    setJobs(records.filter(job => job.sourceBookId === state.id));
  }, [gateway, state.id]);
  useEffect(() => {
    let live = true;
    setLoading(true); setError(''); setProvider(null); setJobs([]);
    if (!gateway) { setLoading(false); return; }
    (async () => {
      try {
        const status = await gateway.status();
        if (!live) return;
        setProvider(status);
        if (!status.available) return;
        const records = await gateway.listJobs(state.id);
        if (live) setJobs(records.filter(job => job.sourceBookId === state.id));
      } catch (failure) { if (live) setError(errorText(failure)); }
      finally { if (live) setLoading(false); }
    })();
    return () => { live = false; };
  }, [gateway, state.id]);
  useEffect(() => { setAcknowledged(false); setConfirmation(''); setCancelReason(''); setDrawerTab('review'); }, [selectedId]);
  useEffect(() => {
    const checkedAt = provider?.lastDiagnostics?.checkedAt;
    if (!checkedAt || !provider?.diagnosticsCurrent) return;
    const delay = Math.max(0, Date.parse(checkedAt) + 5 * 60000 - Date.now());
    const timer = window.setTimeout(() => setProvider(current => current?.lastDiagnostics?.checkedAt === checkedAt
      ? { ...current, connectionStatus: 'not_checked', subjectStatus: 'not_checked', diagnosticsCurrent: false } : current), delay);
    return () => window.clearTimeout(timer);
  }, [provider?.lastDiagnostics?.checkedAt, provider?.diagnosticsCurrent]);
  const pollingJobId = selected?.id ?? '';
  const pollingJobStatus = selected?.status;
  const pollingTaskId = selected?.providerTaskId ?? '';
  const pollingConnectionMatches = !!selected && !!provider && selected.environment === provider.environment && selected.tenantId === provider.tenantId && selected.taxpayerId === provider.taxpayerId;
  useEffect(() => {
    if (!autoPoll || !pollingJobId || !gateway || !pollingJobStatus || !processing.has(pollingJobStatus) || !pollingTaskId || !pollingConnectionMatches) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      if (cancelled) return;
      if ((pollCounts.current.get(pollingJobId) ?? 0) >= 12) { setAutoPoll(false); return; }
      if (pendingRef.current) { timer = window.setTimeout(poll, 1500); return; }
      pendingRef.current = true; setPending('查询最新反馈');
      pollCounts.current.set(pollingJobId, (pollCounts.current.get(pollingJobId) ?? 0) + 1);
      let shouldContinue = true;
      try {
        const job = await gateway.refresh(pollingJobId);
        if (!cancelled) { updateJob(job); shouldContinue = processing.has(job.status); if (!shouldContinue) setAutoPoll(false); }
      } catch (failure) {
        shouldContinue = false;
        if (!cancelled) { setError(errorText(failure)); setAutoPoll(false); }
      } finally {
        pendingRef.current = false; setPending('');
        if (!cancelled && shouldContinue) timer = window.setTimeout(poll, 8000);
      }
    };
    timer = window.setTimeout(poll, 8000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [autoPoll, pollingJobId, pollingJobStatus, pollingTaskId, pollingConnectionMatches, gateway, updateJob]);
  const working = busy || !!pending;
  const enabled = !!gateway && !!provider?.available && provider.credentialsConfigured;
  const configurationItems = provider?.configurationChecks?.filter(check => !['submission_switch', 'form_vat_small'].includes(check.id)) || [];
  const configurationComplete = configurationItems.length > 0 && configurationItems.every(check => check.status === 'passed');
  const mismatch = !!provider?.taxpayerId && !!state.profile.creditCode && provider.taxpayerId !== state.profile.creditCode;
  const canPrepare = enabled && provider?.authorizationValid !== false && !state.demo && !mismatch;
  const reviewableFilings = state.filings.filter(filing => ['reviewed', 'exported'].includes(filing.status) && filing.sourceRevision === state.financialRevision && filing.calculation.eligible);
  const filteredJobs = jobs.filter(job => statusFilter === 'all' || (statusFilter === 'attention' ? ['unknown', 'failed', 'payment_due'].includes(job.status) : statusFilter === 'active' ? !['paid', 'archived', 'cancelled'].includes(job.status) : job.status === statusFilter));
  const openJob = (id: string) => { setSelectedId(id); setAutoPoll(false); setError(''); };
  const jobStale = !!selected && selected.financialRevision !== state.financialRevision;
  const jobConnectionMatches = !!selected && !!provider && selected.environment === provider.environment && selected.tenantId === provider.tenantId && selected.taxpayerId === provider.taxpayerId;
  const canSubmit = !!selected && selected.status === 'reviewed' && !selected.receipts.some(item => item.kind === 'official_evidence') && !uncertainSubmissions.has(selected.id) && !jobStale && !state.demo && enabled && provider?.submissionEnabled === true && !mismatch && jobConnectionMatches && confirmation.trim() === selected.taxpayerId;
  const manualMode = selected ? manualResolutionMode(selected) : null;
  const manualResolutionAllowed = manualMode !== null && !!gateway?.recordManualResolution && jobConnectionMatches;
  const officialEvidenceAllowed = selected?.environment === 'production' && !!gateway?.recordManualEvidence;
  const evidenceIssues = selected ? taxOfficialEvidenceIssues(selected) : [];
  const archiveAllowed = !!selected && evidenceIssues.length === 0 && (['succeeded', 'paid'].includes(selected.status) || (selected.status === 'cancelled' && selected.feedback?.outcome === 'cancelled')) && ['not_required', 'paid'].includes(selected.payment.status) && selected.receipts.some(receipt => receipt.kind === (selected.feedback?.outcome === 'cancelled' ? 'cancellation' : 'declaration')) && !selected.followUps.some(item => item.status === 'open');
  const providerFailure = selected?.snapshot.lastProviderError as { code?: string; requestId?: string; action?: string; occurredAt?: string } | undefined;

  return <div className="tax-api-shell">
    <SectionHead title="API 报税中心" subtitle="逐税种准备申报表，提交后持续核对税局反馈、缴款和回执。">
      <button type="button" className="ws-button" disabled={working || loading || !gateway} onClick={() => run('刷新连接与任务', refreshAll)}><RefreshCw size={14} className={pending === '刷新连接与任务' ? 'ws-spin' : ''}/>刷新</button>
      <button type="button" className="ws-button primary" disabled={working || loading || !canPrepare} onClick={() => { setNewOpen(true); setError(''); }}><Plus size={14}/>新建申报任务</button>
    </SectionHead>
    {error && !selected && !newOpen && <div className="tax-api-error"><Notice tone="error">{error}</Notice></div>}
    {state.demo && <Notice tone="warning"><strong>当前为演示账套。</strong> 演示业务不能提交到正式税务系统。返回自己的账套并核对真实经营资料后，再办理申报。</Notice>}
    {mismatch && <Notice tone="error"><strong>主体不一致。</strong> 网关绑定的税号与当前账套不同，已阻止新建和提交。请核对账套的统一社会信用代码与网关绑定企业。</Notice>}
    {loading ? <div className="ws-panel tax-api-loading"><LoaderCircle size={18} className="ws-spin"/>正在读取本地网关和申报任务…</div> : <>
      <section className="ws-panel tax-api-connection">
        <div><div className="tax-api-connection-title"><span className="tax-api-connection-icon"><PlugZap size={19} strokeWidth={1.6}/></span><div><h2>{enabled ? '企享云报税网关已配置' : provider?.available ? '本地网关已就绪，等待接入授权' : '连接本地报税网关'} <span style={{ marginLeft: 7 }}>{provider && <EnvironmentBadge environment={provider.environment}/>}</span></h2><p>{provider?.message || '在本机启动包含报税网关的 OpsDeck，连接状态会显示在这里。'}</p></div></div>
          <div className="tax-api-connection-meta"><span><LockKeyhole size={12}/><strong>凭证由本机服务保管</strong></span><span>当前主体 <strong>{provider?.taxpayerName || state.profile.name || '尚未设置'}</strong></span><span>本机选择 <strong>{provider?.enabledTaxKinds.length ?? 0} 类税种</strong></span></div>
          <div className="tax-api-diagnostic-stages" aria-label="接入诊断状态"><span>本地配置 <Badge tone={configurationComplete ? 'good' : 'warn'}>{configurationComplete ? '已填写' : '待完善'}</Badge></span><span>应用认证 <Badge tone={provider?.connectionStatus === 'verified' ? 'good' : provider?.connectionStatus === 'failed' ? 'danger' : 'neutral'}>{provider?.connectionStatus === 'verified' ? '本次已验证' : provider?.connectionStatus === 'failed' ? '连接失败' : '尚未检查'}</Badge></span><span>主体信息 <Badge tone={provider?.subjectStatus === 'verified' ? 'good' : provider?.subjectStatus === 'failed' ? 'danger' : provider?.subjectStatus === 'partial' ? 'warn' : 'neutral'}>{provider?.subjectStatus === 'verified' ? '税号名称已匹配' : provider?.subjectStatus === 'partial' ? '部分已匹配' : provider?.subjectStatus === 'failed' ? '核验失败' : '尚未检查'}</Badge></span></div>
        </div>
        <div className="ws-action-row"><button type="button" className="ws-button" onClick={() => setSetupOpen(true)}><ShieldCheck size={14}/>接入与授权</button><button type="button" className="ws-text-button" onClick={() => navigate('tax')}>查看税务底稿 <ArrowRight size={12} style={{ verticalAlign: -2 }}/></button></div>
      </section>
      {!enabled && <section className="ws-panel tax-api-section tax-api-offline" style={{ padding: '12px 18px' }}><div className="ws-action-row" style={{ marginTop: 0 }}><p className="tax-api-form-help" style={{ flex: 1 }}>底稿整理与官方回执归档可继续使用。</p><button type="button" className="ws-button small" onClick={() => setSetupOpen(true)}>接入步骤</button><button type="button" className="ws-button small" onClick={() => navigate('tax')}>查看税务底稿</button></div></section>}
      <div className="tax-api-counters">
        <div className="tax-api-counter"><ClipboardCheck size={19}/><div><strong>{jobs.filter(job => ['draft', 'reviewed'].includes(job.status)).length}</strong><small>待复核 / 待提交</small></div></div>
        <div className="tax-api-counter"><Clock3 size={19}/><div><strong>{jobs.filter(job => processing.has(job.status)).length}</strong><small>处理中 / 待核实</small></div></div>
        <div className="tax-api-counter"><Landmark size={19}/><div><strong>{jobs.filter(job => job.status === 'payment_due').length}</strong><small>待办理缴款</small></div></div>
        <div className="tax-api-counter"><BadgeCheck size={19}/><div><strong>{jobs.filter(job => ['paid', 'archived'].includes(job.status)).length}</strong><small>已缴款 / 已归档</small></div></div>
      </div>
      <section className="tax-api-section"><header className="tax-api-inline-head"><div><h2>申报任务</h2><p>任务按税种、所属期和环境独立记录；申报成功后仍需确认缴款。</p></div>{pending && <span className="tax-api-status-note"><LoaderCircle size={13} className="ws-spin"/>{pending}</span>}</header>
        <DataTable rows={filteredJobs} searchPlaceholder="搜索税种、期间、申报编号" searchText={job => `${kindNames[job.taxKind]} ${job.period} ${job.taxpayerName} ${job.externalReference} ${job.providerTaskId}`} onRowClick={job => openJob(job.id)} filter={<Select aria-label="筛选申报状态" value={statusFilter} onChange={event => setStatusFilter(event.target.value)}><option value="all">全部状态</option><option value="attention">需要处理</option><option value="active">办理中</option><option value="archived">已归档</option></Select>}
          empty={<Empty title="还没有 API 申报任务" description={reviewableFilings.length ? `已找到 ${reviewableFilings.length} 份可用底稿。接入授权后，按税种创建任务。` : '先在税务底稿中完成记账检查和人工复核，再创建申报任务。'} action={<button type="button" className="ws-button" onClick={() => navigate('tax')}>查看税务底稿</button>}/>}
          columns={[
            { key: 'kind', title: '申报事项', render: job => <div className="tax-api-task-name"><FileText size={16}/><span><strong>{kindNames[job.taxKind]}</strong><small>{job.period} · {job.taxpayerName || job.taxpayerId}</small></span></div>, sortValue: job => job.period },
            { key: 'environment', title: '环境', render: job => <EnvironmentBadge environment={job.environment}/> },
            { key: 'amount', title: '底稿税额', align: 'right', render: job => money(job.expectedTaxMinor), sortValue: job => job.expectedTaxMinor },
            { key: 'status', title: '申报状态', render: job => <JobBadge job={job}/> },
            { key: 'reference', title: '外部编号', render: job => <span title={job.externalReference || job.providerTaskId}>{(job.externalReference || job.providerTaskId).slice(0, 20) || <span className="tax-api-zero">尚未提交</span>}</span> },
            { key: 'time', title: '最近更新', render: job => formatTime(job.updatedAt), sortValue: job => job.updatedAt },
          ]}/>
      </section>
      <Capabilities provider={provider}/>
    </>}
    {setupOpen && <Drawer title="接入与授权" subtitle="确认应用、主体、税种权限与办税授权后，开启 API 申报。" onClose={() => setSetupOpen(false)}>
      {error && <Notice tone="error">{error}</Notice>}
      <ConnectionDiagnostics key={state.id} provider={provider} gateway={gateway} state={state} filings={reviewableFilings} working={working} run={run} onStatus={setProvider} navigate={navigate}/>
      <hr className="tax-api-divider"/>
      <ul className="tax-api-checklist">
        <li><PlugZap size={17} className={provider?.available ? 'good' : 'warn'}/><div><strong>1. 启动本地报税网关</strong><p>在源码目录完成安装和构建后运行 npm start，通过启动信息中的本机地址访问。离线 HTML 和未连接网关的桌面窗口仍可处理本地账务。</p></div></li>
        <li><LockKeyhole size={17} className={provider?.credentialsConfigured ? 'good' : 'warn'}/><div><strong>2. 申请服务商应用与产品权限</strong><p>完成企享云合作方认证、应用开通与税务产品授权。将 AppKey、AppSecret 和主体绑定信息配置到本机服务；请勿粘贴到申报表、附件或代码仓库。</p><a className="tax-api-external-link" href={provider?.documentationUrl || 'https://openapi.qixiangyun.com/'} target="_blank" rel="noreferrer">企享云接入文档 <ExternalLink size={12}/></a></div></li>
        <li><ShieldCheck size={17} className={provider?.taxpayerId && !mismatch ? 'good' : 'warn'}/><div><strong>3. 完成企业订购与办税授权</strong><p>在服务商平台绑定企业、办税账户和相应税种，完成税局要求的登录、实名、密码或验证码授权。失效时重新授权，不会绕过税局验证。</p></div></li>
        <li><FileCheck2 size={17} className={reviewableFilings.length ? 'good' : 'warn'}/><div><strong>4. 核对税种、属期和最新税表</strong><p>账套税号必须与网关主体一致。准备已复核底稿，查询本期税种清册，逐张表核对收入、扣除、减免和已缴税额。</p><button type="button" className="ws-text-button" onClick={() => { setSetupOpen(false); navigate('settings'); }}>检查主体与税务设置</button></div></li>
        <li><Send size={17}/><div><strong>5. 先联调，再正式申报</strong><p>个税产品可使用服务商官方沙箱。企业税申报不套用个税沙箱；正式环境中的操作可能产生实际申报，提交前再次确认税号和内容。</p></div></li>
      </ul>
      <hr className="tax-api-divider"/>
      <DetailList items={[["服务状态", provider?.available ? '本地服务可用' : '未连接'], ["应用凭证", provider?.credentialsConfigured ? '已配置（未展示内容）' : '待配置'], ["绑定主体", provider?.taxpayerName || '待绑定'], ["纳税人识别号", provider?.taxpayerId || '待绑定'], ["规则核对日期", provider?.policyCheckedAt || '查看项目接入说明'], ["已开放税种", provider?.enabledTaxKinds.map(kind => kindNames[kind]).join('、') || '尚未开放']]}/>
      <Notice>本地字段齐备、应用认证成功和主体信息匹配是不同的检查结果。诊断不会开启提交开关，也不代表生产申报已经联调验收。</Notice>
      <button type="button" className="ws-button" disabled={working || !gateway} onClick={() => run('刷新连接与任务', refreshAll)}><RefreshCw size={14}/>刷新本地配置</button>
    </Drawer>}
    {newOpen && <NewJobDrawer provider={provider} filings={reviewableFilings} state={state} gateway={gateway} working={working} error={error} onClose={() => setNewOpen(false)} run={run} navigate={navigate} onCreated={job => { updateJob(job); setNewOpen(false); openJob(job.id); notify('申报表已生成。请核对全部字段后复核。'); }}/>}
    {selected && <Drawer wide title={`${kindNames[selected.taxKind]} · ${selected.period}`} subtitle={`${selected.taxpayerName || selected.taxpayerId} · ${selected.environment === 'production' ? '正式环境' : '个税沙箱'}`} onClose={() => { setSelectedId(''); setAutoPoll(false); }} footer={<><button type="button" className="ws-button" onClick={() => { setSelectedId(''); setAutoPoll(false); }}>关闭</button><button type="button" className="ws-button" disabled={working} onClick={() => run('下载任务与反馈', () => activeGateway().downloadEvidence(selected.id))}><Download size={14}/>导出任务与反馈</button>{services.syncTaxJobToBook && selected.environment === 'production' && selected.feedback?.outcome !== 'cancelled' && completed.has(selected.status) && <button type="button" className="ws-button" disabled={working || evidenceIssues.length > 0} onClick={() => run('同步真实回执到账套', async () => { await services.syncTaxJobToBook!(selected.id); notify('真实反馈、回执和税种记录已同步到账套；实际银行出款请到收支流水核对记录。'); })}><FileCheck2 size={14}/>{syncedRecord ? '更新账套回执' : '同步回执到账套'}</button>}{services.syncTaxJobToBook && (syncedRecord || selected.payment.status === 'paid' && selected.receipts.some(receipt => receipt.kind === 'declaration')) && selected.environment === 'production' && selected.feedback?.outcome === 'cancelled' && ['cancelled', 'archived'].includes(selected.status) && <button type="button" className="ws-button" disabled={working || evidenceIssues.length > 0} onClick={() => run('同步正式作废事实到账本', async () => { await services.syncTaxJobToBook!(selected.id); notify('正式作废事实已同步到账本；原缴款事实保留，退款需单独核验登记。'); })}><FileCheck2 size={14}/>{syncedRecord?.cancelledAt ? '更新作废事实' : '同步作废事实到账本'}</button>}{archiveAllowed && <button type="button" className="ws-button primary" disabled={working} onClick={() => run('归档申报', async () => { updateJob(await activeGateway().archive(selected.id)); notify('申报任务已归档。'); })}><Archive size={14}/>完成归档</button>}</>}>
      <FlowSteps job={selected}/>
      {error && <Notice tone="error">{error}</Notice>}
      {evidenceIssues.length > 0 && <Notice tone="warning"><strong>新增官方证明仍需核实。</strong> 原办理结果继续保留；核实一致前暂停最终归档和回写账套。{evidenceIssues.map(issue => <p key={issue}>{issue}</p>)}{officialEvidenceAllowed && <button type="button" className="ws-text-button" onClick={() => setDrawerTab('evidence')}>查看证明并补充或更正</button>}</Notice>}
      {syncedRecord && <div className="tax-api-status-note" style={{ marginBottom: 12 }}><Check size={14}/><span>已同步到账套 · {formatTime(syncedRecord.syncedAt)}。后续缴款状态变化后可更新回执记录。</span></div>}
      {syncedRecord?.cancelledAt && <Notice tone="warning"><strong>账本已登记正式作废事实。</strong> {syncedRecord.cancellationReference} · {formatTime(syncedRecord.cancelledAt)}。原实缴金额继续保留，退款按独立凭证和实际银行到账处理。</Notice>}
      <dl className="tax-api-snapshot"><div><dt>任务状态</dt><dd><JobBadge job={selected}/></dd></div><div><dt>底稿税额</dt><dd className="numeric" style={{ textAlign: 'left' }}>{money(selected.expectedTaxMinor)}</dd></div><div><dt>纳税人识别号</dt><dd>{selected.taxpayerId}</dd></div><div><dt>所属期 / 环境</dt><dd>{selected.period} / {selected.environment === 'production' ? '正式环境' : '个税沙箱'}</dd></div><div><dt>服务商任务编号</dt><dd>{selected.providerTaskId || '尚未取得'}</dd></div><div><dt>税局申报编号</dt><dd>{selected.externalReference || '尚未取得'}</dd></div></dl>
      {provider && !jobConnectionMatches && <Notice tone="warning">当前网关绑定的环境或主体与这份历史任务不同。请恢复对应的连接配置后查询或提交；原记录仍可查看。</Notice>}
      {jobStale && ['draft', 'reviewed'].includes(selected.status) && <Notice tone="warning"><strong>账务已有变更。</strong> 此任务引用第 {selected.financialRevision} 版账务，当前为第 {state.financialRevision} 版。请重新生成并复核底稿，再创建申报任务。</Notice>}
      {uncertainSubmissions.has(selected.id) && ['draft', 'reviewed'].includes(selected.status) && <Notice tone="warning"><strong>提交请求的响应未能确认，暂时停止再次提交。</strong> 请刷新任务记录，先核实服务商或税局是否已受理。<button type="button" className="ws-text-button" style={{ marginLeft: 8 }} disabled={working} onClick={() => run('核实任务记录', async () => { const latest = (await activeGateway().listJobs(state.id)).find(job => job.id === selected.id); if (latest) updateJob(latest); })}>刷新任务记录</button></Notice>}
      {selected.status === 'unknown' && <Notice tone="warning"><strong>申报结果尚不能确认。</strong> {selected.providerTaskId ? '请继续查询同一个任务，不要重复提交。' : '此次请求没有取得可查询任务号，请先在服务商或官方系统核实，再联系服务支持。'} {selected.lastError} {manualResolutionAllowed && <button type="button" className="ws-text-button" onClick={() => { setAutoPoll(false); setDrawerTab('manual'); }}>登记官方核验结果</button>}</Notice>}
      {selected.status === 'cancelled' && selected.attempts === 0 && <Notice>本地草稿已关闭，原数据和操作记录保留。这不是向税局发送作废申请。</Notice>}
      {selected.status === 'failed' && <Notice tone="error"><strong>本次申报失败。</strong> {selected.feedback?.message || selected.lastError || '查看真实反馈，核对原因后再处理。'} 原任务保留审计记录。</Notice>}
      {selected.lastError && providerFailure && <Notice tone="warning"><strong>{providerFailure.code || '服务商异常'}</strong> {providerFailure.action}{providerFailure.requestId && <p>服务商请求编号：{providerFailure.requestId}</p>}</Notice>}
      {completed.has(selected.status) && <Notice tone={selected.payment.status === 'due' ? 'warning' : 'success'}><strong>{selected.environment === 'sandbox' ? '沙箱反馈：' : ''}{jobStatusName(selected)}。</strong> {selected.feedback?.source === 'official_manual' && <strong>来源：人工核验官方凭证。 </strong>}{selected.feedback?.message || '已取得真实业务反馈。'} {selected.payment.status === 'unknown' && '缴款状态仍待确认，请继续核实。'}</Notice>}
      {selected.status === 'cancelled' && selected.attempts > 0 && selected.feedback?.source === 'official_manual' && <Notice>已按上传的官方作废凭证人工核验并登记结果。本平台没有发送作废请求，原申报和核验轨迹继续保留。</Notice>}
      {selected.receipts.some(item => item.kind === "official_evidence") && <Notice>已有独立保存的官方证明。请先核对原申报、所属期和实际缴款；本地状态尚未更新不能作为重复申报的依据。<button type="button" className="ws-text-button" onClick={() => { setAutoPoll(false); setDrawerTab("evidence"); }}>查看已保存证明</button></Notice>}
      <div className="ws-tabs"><button type="button" className={drawerTab === 'review' ? 'active' : ''} onClick={() => setDrawerTab('review')}>申报表与办理</button><button type="button" className={drawerTab === 'records' ? 'active' : ''} onClick={() => setDrawerTab('records')}>反馈与审计</button><button type="button" className={drawerTab === 'followup' ? 'active' : ''} onClick={() => setDrawerTab('followup')}>后续事项</button>{officialEvidenceAllowed && <button type="button" className={drawerTab === 'evidence' ? 'active' : ''} onClick={() => { setAutoPoll(false); setDrawerTab('evidence'); }}>保存现有证明</button>}{manualResolutionAllowed && <button type="button" className={drawerTab === 'manual' ? 'active' : ''} onClick={() => { setAutoPoll(false); setDrawerTab('manual'); }}>人工核验</button>}</div>
      {drawerTab === 'review' && <>
        {selected.status === 'draft' && <Notice>这份数据尚未提交。核对完整申报表后确认复核，下一步会单独确认正式提交。</Notice>}
        <JobPayload job={selected}/>
        {selected.status === 'draft' && <><label className="tax-api-review-check"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} disabled={working || jobStale}/><span><strong>我已核对完整申报表</strong>包括主体、所属期、税种、收入、扣除、优惠和已缴税额，并确认与本期账务及税局认定一致。</span></label><button type="button" className="ws-button primary" disabled={working || jobStale || !acknowledged || state.demo || !jobConnectionMatches} onClick={() => run('复核申报表', async () => { const job = await activeGateway().review(selected.id, { book: state, formHash: selected.formHash, acknowledged: true }); updateJob(job); setAcknowledged(false); notify('申报表已复核，可以继续确认提交。'); })}><ClipboardCheck size={14}/>确认复核</button></>}
        {selected.status === 'reviewed' && <section className="tax-api-drawer-section"><div className="tax-api-submit-summary"><h3>确认提交给税务系统</h3><p>{selected.taxpayerName || selected.taxpayerId} · {kindNames[selected.taxKind]} · {selected.period} · 底稿税额 {money(selected.expectedTaxMinor)}</p><p style={{ marginTop: 4 }}>{selected.environment === 'production' ? '本次将通过企享云正式环境发送申报。提交后按同一任务查询反馈。' : '本次只发送到企享云个税沙箱，不作为真实纳税申报。'}</p></div><Field label="输入纳税人识别号，确认本次提交" hint={`请核对：${selected.taxpayerId}`}><input value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" spellCheck={false} placeholder="填写本次申报主体的税号" disabled={working || jobStale}/></Field><button type="button" className="ws-button primary" style={{ marginTop: 14 }} disabled={working || !canSubmit} onClick={() => run('提交申报', async () => { setUncertainSubmissions(previous => new Set(previous).add(selected.id)); try { const job = await activeGateway().submit(selected.id, { book: state, formHash: selected.formHash, confirmation: confirmation.trim() }); updateJob(job); setConfirmation(''); pollCounts.current.set(job.id, 0); setAutoPoll(true); notify(job.status === 'unknown' ? '请求结果待核实，请查看任务说明并查询。' : '已处理提交请求，正在跟踪真实反馈。'); } catch (failure) { try { const latest = (await activeGateway().listJobs(state.id)).find(job => job.id === selected.id); if (latest) updateJob(latest); } catch { /* Keep submission locked until an authoritative result is recovered. */ } throw failure; } })}>{pending === '提交申报' ? <LoaderCircle size={14} className="ws-spin"/> : <Send size={14}/>}一键提交并跟踪</button></section>}
        {processing.has(selected.status) && <section className="tax-api-drawer-section"><h3>跟踪税局处理结果</h3><p className="tax-api-form-help">受理和任务完成不等于申报成功。系统依据逐项申报反馈更新结果；结果不明时保留当前任务。</p><div className="ws-action-row" style={{ marginTop: 12 }}><button type="button" className="ws-button" disabled={working || !selected.providerTaskId || !jobConnectionMatches} onClick={() => run('查询最新反馈', async () => updateJob(await activeGateway().refresh(selected.id)))}><RefreshCw size={14} className={pending === '查询最新反馈' ? 'ws-spin' : ''}/>查询最新反馈</button>{selected.providerTaskId && <label className="tax-api-status-note"><input type="checkbox" checked={autoPoll} onChange={event => { pollCounts.current.set(selected.id, 0); setAutoPoll(event.target.checked); }}/>自动查询 · 最多持续约 2 分钟</label>}</div></section>}
        {['draft', 'reviewed'].includes(selected.status) && gateway?.cancelDraft && <details className="tax-api-json"><summary>关闭这份未提交草稿</summary><div style={{ padding: 14 }}><p className="tax-api-form-help" style={{ marginBottom: 10 }}>适用于选错期间、重新生成表单或不再需要的本地任务。已经发送的申报不能通过此操作作废。</p><Field label="关闭原因"><input value={cancelReason} onChange={event => setCancelReason(event.target.value)} maxLength={500} disabled={working} placeholder="例如：账务更新后重新生成申报表"/></Field><button type="button" className="ws-button danger" style={{ marginTop: 12 }} disabled={working || !cancelReason.trim()} onClick={() => run('关闭本地草稿', async () => { const client = activeGateway(); if (!client.cancelDraft) throw new Error('当前网关不支持关闭草稿。'); updateJob(await client.cancelDraft(selected.id, cancelReason.trim())); setCancelReason(''); notify('未提交草稿已关闭，审计记录保留。'); })}>关闭本地草稿</button></div></details>}
        {completed.has(selected.status) && <PaymentPanel job={selected} working={working || !jobConnectionMatches} onRefresh={() => run('查询缴款状态', async () => updateJob(await activeGateway().refresh(selected.id)))} onFollowUp={() => setDrawerTab('followup')}/>}
      </>}
      {drawerTab === 'records' && <>
        <section className="tax-api-drawer-section"><h3>真实业务反馈</h3>{selected.feedback ? <><DetailList items={[["结果来源", selected.feedback.source === 'official_manual' ? '人工核验官方凭证' : '服务商接口返回'],["反馈时间", formatTime(selected.feedback.receivedAt)], ["业务状态", selected.feedback.outcome], ["外部编号", selected.feedback.reference || '尚未取得'], ["反馈说明", selected.feedback.message]]}/><details className="tax-api-json"><summary>{selected.feedback.source === 'official_manual' ? '查看官方凭证核验记录' : '查看服务商返回原文'}</summary><pre>{JSON.stringify(selected.feedback.raw, (key, value) => key === 'base64' ? '[文件内容已保存，请通过任务导出获取]' : value, 2)}</pre></details></> : <p className="tax-api-form-help">尚未收到申报业务反馈。复核或准备申报表不会产生成功回执。</p>}</section>
        <section className="tax-api-drawer-section"><h3>申报与缴款证据</h3>{selected.receipts.filter(receipt => !['tax_certificate', 'official_evidence'].includes(receipt.kind)).map(receipt => <div className="ws-inline-line" key={receipt.id}><span><FileCheck2 size={13} style={{ verticalAlign: -2, marginRight: 6 }}/>{receipt.kind === 'declaration' ? '申报反馈证据' : receipt.kind === 'payment' ? '缴款反馈证据' : '作废反馈证据'}<small className="muted" style={{ display: 'block', marginTop: 2 }}>{receipt.reference} · {formatTime(receipt.obtainedAt)}</small></span><Badge tone="neutral">{receipt.source === 'provider' ? '接口返回' : '人工核验官方凭证'}</Badge></div>)}{!selected.receipts.length && <p className="tax-api-form-help">还没有可归档的申报或缴款证据。</p>}<p className="tax-api-form-help" style={{ marginTop: 10 }}>接口反馈与业务审计可整体导出。JSON 反馈与完税证明 PDF 分别保存。</p></section>
        {selected.taxKind === 'pit_business_a' && <TaxCertificates job={selected} gateway={gateway} working={working} canFetch={jobConnectionMatches && provider?.authorizationValid === true} run={run} onUpdated={updateJob}/>}
        <section className="tax-api-drawer-section"><h3>操作轨迹</h3><ol className="tax-api-event-list">{[...selected.events].reverse().map(event => <li key={event.id}><strong>{event.message || event.type}</strong><p>{event.actor} · {event.from ? `${stateNames[event.from]} → ` : ''}{event.to === 'cancelled' && selected.attempts === 0 ? '草稿已关闭' : stateNames[event.to]}{event.requestId ? ` · 请求 ${event.requestId}` : ''}</p><time dateTime={event.at}>{formatTime(event.at)}</time></li>)}</ol></section>
        <details className="tax-api-json"><summary>查看任务版本与数据校验标识</summary><pre>{JSON.stringify({ id: selected.id, sourceBookId: selected.sourceBookId, sourceFilingId: selected.sourceFilingId, financialRevision: selected.financialRevision, formHash: selected.formHash, idempotencyKey: selected.idempotencyKey, attempts: selected.attempts }, null, 2)}</pre></details>
      </>}
      {drawerTab === 'evidence' && officialEvidenceAllowed && gateway && <TaxApiEvidence key={selected.id} job={selected} gateway={gateway} working={working} run={run} readEvidence={readOfficialEvidence} onUpdated={job => { updateJob(job); notify('官方原件已保存，申报与缴款结果仍分别核实。'); }}/> }
      {drawerTab === 'manual' && officialEvidenceAllowed && <Notice>只有完税证明、原件没有独立编号，或实际金额与测算有差异时，可以先<button type="button" className="ws-text-button" onClick={() => setDrawerTab('evidence')}>保存现有证明</button>，再补充办理结果。</Notice>}
      {drawerTab === 'manual' && manualResolutionAllowed && <ManualResolution key={`${selected.id}:${manualMode}`} job={selected} gateway={gateway} working={working} run={run} onUpdated={job => { updateJob(job); setDrawerTab('records'); notify('已保存人工核验的官方结果与凭证，未向税局发送操作。'); }}/>}
      {drawerTab === 'followup' && <FollowUps job={selected} gateway={gateway} working={working} run={run} onUpdated={updateJob} apiRecord={syncedRecord} syncTaxRefundToBook={services.syncTaxRefundToBook}/>}
    </Drawer>}
  </div>;
}

function ConnectionDiagnostics({ provider, gateway, state, filings, working, run, onStatus, navigate }: {
  provider: ProviderStatus | null; gateway?: TaxGatewayClient; state: PageProps['state']; filings: Filing[]; working: boolean;
  run: <T>(label: string, operation: () => Promise<T>) => Promise<T | undefined>;
  onStatus: (status: ProviderStatus) => void; navigate: PageProps['navigate'];
}) {
  const [report, setReport] = useState<TaxDiagnosticReport | null>(provider?.lastDiagnostics || null);
  const [taxKind, setTaxKind] = useState<TaxKind>(provider?.enabledTaxKinds.includes('pit_business_a') ? 'pit_business_a' : 'vat_small');
  const [filingId, setFilingId] = useState(filings[0]?.id || '');
  const names: Record<string, string> = { environment: '服务环境', credentials: '应用凭证', taxpayer: '本机主体', authorization: '授权登记', products: '本机税种范围', submission_switch: '提交开关', account_pit_business_a: '个税办税账户', account_vat_small: '企业税账户', form_vat_small: '增值税自动写入范围', vat_form_version: '增值税实际表版', oauth: '应用认证', product_access: '产品访问条件', book_binding: '账套与所属期', investor: '经营者信息', prepayment: '累计预缴', taxpayer_remote: '企业税号与名称', subject_query: '主体查询' };
  const checks = report?.checks || provider?.configurationChecks || [];
  const historical = !!report && (!provider?.diagnosticsCurrent || provider.lastDiagnostics?.checkedAt !== report.checkedAt);
  const check = (mode: TaxDiagnosticInput['mode']) => run(mode === 'configuration' ? '检查本机配置' : mode === 'connection' ? '只读验证应用连接' : '只读核对主体与预缴', async () => {
    if (!gateway?.diagnose) throw new Error('当前网关版本没有诊断接口，请先更新并重启本机服务。');
    const result = await gateway.diagnose({ mode, ...(mode === 'subject' ? { taxKind, book: state, filingId } : {}) });
    setReport(result); onStatus(await gateway.status());
  });
  return <section className="tax-api-diagnostics" aria-label="只读接入诊断">
    <header className="tax-api-inline-head"><div><h2>只读接入诊断</h2><p>先检查配置，再验证连接和主体。这里不会发送申报或扣款。</p></div><ShieldCheck size={18}/></header>
    <div className="ws-action-row tax-api-diagnostic-actions"><button type="button" className="ws-button" disabled={working || !provider?.available || !gateway?.diagnose} onClick={() => check('configuration')}><ClipboardCheck size={14}/>1. 检查配置</button><button type="button" className="ws-button" disabled={working || !provider?.available || !gateway?.diagnose} onClick={() => check('connection')}><PlugZap size={14}/>2. 验证应用连接</button></div>
    <p className="tax-api-form-help">没有服务商凭据也可检查本机配置。连接验证只取得或复用应用令牌，不读取税表，不开启提交。</p>
    <div className="tax-api-diagnostic-subject"><Field label="核对税种"><Select value={taxKind} disabled={working} onChange={event => { setTaxKind(event.target.value as TaxKind); setReport(null); }}><option value="pit_business_a">经营所得 A 表</option><option value="vat_small">小规模增值税及附加</option></Select></Field><Field label="已复核底稿"><Select value={filingId} disabled={working} onChange={event => { setFilingId(event.target.value); setReport(null); }}><option value="">选择本期底稿</option>{filings.filter(filing => filing.kind === 'periodic').map(filing => <option key={filing.id} value={filing.id}>{filing.period}</option>)}</Select></Field><button type="button" className="ws-button" disabled={working || !provider?.available || !gateway?.diagnose || state.demo || !filings.some(filing => filing.id === filingId && filing.kind === 'periodic')} onClick={() => check('subject')}><FileCheck2 size={14}/>3. 核对主体</button></div>
    {!filings.some(filing => filing.kind === 'periodic') && <p className="tax-api-form-help">主体检查需要本期已复核底稿，以确定查询期间。<button type="button" className="ws-text-button" onClick={() => navigate('tax')}>前往税务底稿</button></p>}
    {report && <div className="tax-api-diagnostic-summary" role="status"><EnvironmentBadge environment={report.environment}/><span>{formatTime(report.checkedAt)} · {historical ? '历史诊断记录，请重新检查当前配置' : report.ready ? '本次所选检查已通过' : '仍有待处理或尚未核验的项目'}</span><button type="button" className="ws-text-button" disabled={working} onClick={() => run('导出诊断', () => downloadText(`OpsDeck-接入诊断-${report.checkedAt.slice(0, 10)}.json`, JSON.stringify(report, null, 2), 'application/json;charset=utf-8'))}><Download size={12}/>导出诊断</button></div>}
    <ul className="tax-api-diagnostic-results" aria-live="polite">{checks.map((item, index) => <li key={`${item.id}-${index}`}><div><strong>{names[item.id] || item.id}</strong><Badge tone={item.status === 'passed' ? 'good' : item.status === 'failed' ? 'danger' : item.status === 'blocked' ? 'warn' : 'neutral'}>{{ passed: '已核对', blocked: '需处理', failed: '失败', not_checked: '未核验' }[item.status]}</Badge></div><p>{item.message}</p>{item.action && <p className="tax-api-diagnostic-action">处理建议：{item.action}</p>}{(item.code || item.requestId) && <small>{item.code && <span>错误码 {item.code}</span>}{item.requestId && <span>请求编号 {item.requestId}</span>}</small>}</li>)}</ul>
    {report && <p className="tax-api-form-help">{report.limitations.join(' ')}</p>}
  </section>;
}

function TaxCertificates({ job, gateway, working, canFetch, run, onUpdated }: {
  job: TaxJob; gateway?: TaxGatewayClient; working: boolean; canFetch: boolean;
  run: <T>(label: string, operation: () => Promise<T>) => Promise<T | undefined>; onUpdated: (job: TaxJob) => void;
}) {
  const files = job.receipts.filter(receipt => receipt.kind === 'tax_certificate');
  const paid = job.environment === 'production' && ['paid', 'archived'].includes(job.status) && job.feedback?.outcome !== 'cancelled'
    && job.payment.status === 'paid' && (job.payment.paidMinor || 0) > 0 && !!job.snapshot.connectionBinding;
  return <section className="tax-api-drawer-section"><div className="tax-api-inline-head"><h3>完税证明 PDF · {files.length} 份</h3><button type="button" className="ws-button small" disabled={working || !paid || !canFetch || !gateway?.fetchTaxCertificates} onClick={() => run('获取已缴完税证明', async () => { if (!gateway?.fetchTaxCertificates) return; onUpdated(await gateway.fetchTaxCertificates(job.id)); })}><Download size={13}/>从服务商获取原件</button></div>
    <p className="tax-api-form-help">仅对已核验实际缴款的正式经营所得 A 表获取。此操作不会缴款、补缴或更改申报结果。</p>
    {!paid && !files.length && <p className="tax-api-form-help">先取得实际缴款金额及申报、缴款证据。沙箱、无需缴款、未缴和已作废任务不使用此接口。</p>}
    {files.map(receipt => { const file = receipt.data as unknown as TaxCertificateFile; return <div className="tax-api-certificate" key={receipt.id}><div><strong>{file.name}</strong><p>请求绑定所属期 {file.requestedPeriod.startDate} 至 {file.requestedPeriod.endDate} · {(file.byteLength / 1024).toFixed(1)} KiB</p><small>SHA-256 {file.sha256}</small></div><button type="button" className="ws-button small" disabled={working || !gateway?.downloadTaxCertificate} onClick={() => run('下载完税证明原件', async () => { await gateway?.downloadTaxCertificate?.(job.id, receipt.id); })}><Download size={13}/>下载 PDF</button></div>; })}
    {!!files.length && <Notice>原件已随任务证据保存，文件摘要和格式已校验。接口没有独立返回所属期字段；请打开 PDF 核对正文税号、税款期间、金额和数字签名，不能仅凭请求参数认定文件内容一致。</Notice>}
  </section>;
}

function NewJobDrawer({ provider, filings, state, gateway, working, error, onClose, run, navigate, onCreated }: {
  provider: ProviderStatus | null; filings: Filing[]; state: PageProps['state']; gateway?: TaxGatewayClient; working: boolean; error: string; onClose: () => void;
  run: <T>(label: string, operation: () => Promise<T>) => Promise<T | undefined>; navigate: PageProps['navigate']; onCreated: (job: TaxJob) => void;
}) {
  const [filingId, setFilingId] = useState([...filings].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.id ?? '');
  const [taxKind, setTaxKind] = useState<TaxKind>(provider?.enabledTaxKinds[0] ?? 'pit_business_a');
  const [discovery, setDiscovery] = useState<TaxDiscovery | null>(null);
  const [payloadText, setPayloadText] = useState('');
  const [useImport, setUseImport] = useState(false);
  const [importError, setImportError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const filing = filings.find(item => item.id === filingId);
  const optionKinds = provider?.capabilities.filter(capability => capability.implemented && capability.enabled && capability.submit).map(capability => capability.taxKind) ?? [];
  const compatible = (kind: TaxKind) => filing?.kind === 'annual_pit' ? ['pit_business_b', 'pit_business_c'].includes(kind) : !['pit_business_b', 'pit_business_c'].includes(kind);
  const capable = optionKinds.includes(taxKind) && compatible(taxKind);
  useEffect(() => { setDiscovery(null); }, [filingId]);
  const discover = () => run('查询本期税种清册', async () => { if (!gateway || !filing) throw new Error('请先选择已复核的有效底稿。'); setDiscovery(await gateway.discover({ book: state, filingId })); });
  const create = () => run('校验并生成申报表', async () => {
    if (!gateway || !filing) throw new Error('请先选择已复核的有效底稿。');
    let providerPayload: Record<string, unknown> | undefined;
    if (useImport) {
      try { const parsed: unknown = JSON.parse(payloadText); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(); providerPayload = parsed as Record<string, unknown>; }
      catch { throw new Error('请导入有效的完整 JSON 对象。底稿资料包不能直接作为服务商申报表。'); }
    }
    const job = await gateway.prepare({ book: state, filingId, taxKind, providerPayload }); onCreated(job);
  });
  return <Drawer wide title="新建申报任务" subtitle="选择已复核底稿，确认本期应办税种，生成完整申报表。" onClose={onClose} footer={<><button type="button" className="ws-button" onClick={onClose}>取消</button><button type="button" className="ws-button primary" disabled={working || !filing || !capable || state.demo} onClick={create}><FileCheck2 size={14}/>校验并生成申报表</button></>}>
    {error && <Notice tone="error">{error}</Notice>}
    {!filings.length ? <Empty title="还没有可用的已复核底稿" description="账务检查通过并复核后，底稿会出现在这里。账务更新后的旧底稿需要重新生成。" action={<button type="button" className="ws-button" onClick={() => { onClose(); navigate('tax'); }}>前往税务底稿</button>}/> : <>
      <div className="ws-form-grid"><Field label="选择已复核底稿" required><select value={filingId} disabled={working} onChange={event => setFilingId(event.target.value)}>{[...filings].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(item => <option key={item.id} value={item.id}>{item.period} · {item.kind === 'annual_pit' ? '年度经营所得' : '按期税费'} · {formatTime(item.createdAt)}</option>)}</select></Field><Field label="本次申报税种" required><select value={taxKind} disabled={working} onChange={event => setTaxKind(event.target.value as TaxKind)}>{Object.entries(kindNames).map(([kind, label]) => <option key={kind} value={kind} disabled={!optionKinds.includes(kind as TaxKind) || !compatible(kind as TaxKind)}>{label}{!optionKinds.includes(kind as TaxKind) ? ' · 未开放自动申报' : !compatible(kind as TaxKind) ? ' · 与当前底稿不匹配' : ''}</option>)}</select></Field></div>
      {filing?.kind === 'annual_pit' && !optionKinds.some(kind => ['pit_business_b', 'pit_business_c'].includes(kind)) && <Notice>当前连接尚未开放年度汇算表。请保留年度底稿，到自然人电子税务局办理 B / C 表并归档正式回执。</Notice>}
      {filing && <dl className="tax-api-snapshot" style={{ marginTop: 17 }}><div><dt>经营主体</dt><dd>{state.profile.name}</dd></div><div><dt>纳税人识别号</dt><dd>{state.profile.creditCode}</dd></div><div><dt>税款所属期间</dt><dd>{filing.calculation.startDate} 至 {filing.calculation.endDate}</dd></div><div><dt>当前账务版本</dt><dd>第 {state.financialRevision} 版 · 已复核底稿</dd></div></dl>}
      <section className="tax-api-drawer-section"><div className="tax-api-inline-head"><div><h3>本期税种清册</h3><p>以已授权主体的税局认定与应申报信息核对。</p></div><button type="button" className="ws-button small" disabled={working || !filing} onClick={discover}><RefreshCw size={12}/>查询清册</button></div>
        {discovery ? <><ul className="tax-api-checklist">{discovery.items.map((item, index) => <li key={`${item.taxKind}-${index}`}><CircleDot size={15} className={item.supported ? 'good' : 'warn'}/><div><strong>{item.label} <Badge tone={item.required === true ? 'warn' : 'neutral'}>{item.required === true ? '本期应办' : item.required === false ? '本期无需办理' : '需核对认定'}</Badge></strong><p>{item.period} · {item.dueDate ? `期限 ${item.dueDate}` : '期限待核对'} · {item.note}</p></div></li>)}</ul>{discovery.warnings.map((warning, index) => <Notice key={index} tone="warning">{warning}</Notice>)}</> : <Notice>点击查询清册，检查当期需要办理的税种。未查到的事项仍需在官方系统核对，不能据此认定无需申报。</Notice>}
      </section>
      <hr className="tax-api-divider"/>
      <Field label="申报表准备方式"><select value={useImport ? 'import' : 'automatic'} onChange={event => setUseImport(event.target.value === 'import')} disabled={working}><option value="automatic">按已支持规则生成并校验</option><option value="import">导入已核对的服务商完整申报数据</option></select></Field>
      {!useImport && <p className="tax-api-form-help" style={{ marginTop: 9 }}>经营所得 A 表需要服务器配置已审核模板，并匹配当前投资者、属期和底稿金额。增值税目前只提供资料及表版查询，尚未开放自动提交。表版、人员或口径不满足时会暂停。</p>}
      {useImport && <div className="tax-api-drawer-section"><Notice tone="warning">导入数据必须符合当前税种、属期和服务商表版。系统仍会校验主体和关键金额，导入后还需人工复核。</Notice><div className="ws-action-row" style={{ marginBottom: 10 }}><button type="button" className="ws-button small" disabled={working} onClick={() => fileInput.current?.click()}><FileJson2 size={13}/>读取 JSON 文件</button></div><input type="file" ref={fileInput} accept="application/json,.json" className="ws-file-input" onChange={async event => { const file = event.target.files?.[0]; if (!file) return; setImportError(''); try { if (file.size > 1_000_000) throw new Error('申报表文件不能超过 1 MB。'); const text = await file.text(); JSON.parse(text); setPayloadText(text); } catch (failure) { setImportError(`无法读取文件：${errorText(failure)}`); } finally { event.target.value = ''; } }}/><Field label="完整申报数据（JSON）"><textarea className="tax-api-import" value={payloadText} onChange={event => setPayloadText(event.target.value)} spellCheck={false} placeholder="粘贴经核对的服务商申报表 JSON；请勿填写应用密钥或办税密码"/></Field>{importError && <p className="negative" style={{ marginTop: 8, fontSize: 12 }}>{importError}</p>}</div>}
      <div className="tax-api-status-note" style={{ marginTop: 18 }}><Info size={14}/><span>此步骤只准备申报表。复核和正式提交将在下一步分别确认。</span></div>
    </>}
  </Drawer>;
}

async function readOfficialEvidence(file: File): Promise<TaxEvidenceFile> {
  if (file.size === 0 || file.size > 5_000_000) throw new Error('请上传 5 MB 以内的非空官方凭证文件。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return { name: file.name, mime: file.type || 'application/octet-stream', sha256: Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(''), base64: btoa(binary) };
}

export function ManualResolution({ job, gateway, working, run, onUpdated }: {
  job: TaxJob; gateway?: TaxGatewayClient; working: boolean;
  run: <T>(label: string, operation: () => Promise<T>) => Promise<T | undefined>; onUpdated: (job: TaxJob) => void;
}) {
  const cancellationOnly = manualResolutionMode(job) === 'cancellation';
  const [selectedOutcome, setOutcome] = useState<TaxManualResolution['outcome']>(job.expectedTaxMinor > 0 ? 'payment_due' : 'succeeded');
  const outcome = cancellationOnly ? 'cancelled' : selectedOutcome;
  const [reference, setReference] = useState(cancellationOnly ? '' : job.externalReference);
  const [due, setDue] = useState((job.expectedTaxMinor / 100).toFixed(2));
  const [paid, setPaid] = useState('');
  const [paymentReference, setPaymentReference] = useState('');
  const [reason, setReason] = useState('');
  const [taxpayerConfirmation, setTaxpayerConfirmation] = useState('');
  const [declarationEvidence, setDeclarationEvidence] = useState<TaxEvidenceFile>();
  const [paymentEvidence, setPaymentEvidence] = useState<TaxEvidenceFile>();
  const [fileError, setFileError] = useState('');
  const [reading, setReading] = useState(false);
  const readingRef = useRef(false);
  const noDue = outcome === 'succeeded' || outcome === 'cancelled';
  const dueValue = noDue ? '0.00' : due;
  let dueMinor: number | null = null;
  try { dueMinor = minor(dueValue); } catch { /* Show field validation when saving. */ }
  const amountDiffers = dueMinor !== null && dueMinor !== job.expectedTaxMinor && outcome !== 'cancelled';
  const importFile = async (file: File | undefined, field: 'declaration' | 'payment') => {
    if (!file || readingRef.current) return;
    readingRef.current = true; setReading(true); setFileError('');
    try { const evidence = await readOfficialEvidence(file); if (field === 'declaration') setDeclarationEvidence(evidence); else setPaymentEvidence(evidence); }
    catch (failure) { setFileError(errorText(failure)); }
    finally { readingRef.current = false; setReading(false); }
  };
  const canSave = !working && !reading && reference.trim().length >= 3 && reason.trim().length >= 4 && taxpayerConfirmation.trim() === job.taxpayerId && !!declarationEvidence && (outcome !== 'paid' || (!!paymentEvidence && !!paymentReference.trim() && !!paid.trim()));
  const save = () => run('登记人工核验结果', async () => {
    if (!gateway?.recordManualResolution || !declarationEvidence) throw new Error('请先上传真实官方申报或作废凭证。');
    const dueAmount = minor(dueValue);
    if (dueAmount < 0) throw new Error('应缴金额不能为负数；退税请登记独立后续事项。');
    const paidAmount = outcome === 'paid' ? minor(paid) : undefined;
    if (outcome === 'paid' && (paidAmount === undefined || paidAmount <= 0 || paidAmount !== dueAmount)) throw new Error('请核对实际缴款金额。本次核验要求已缴金额与该申报的实际应缴额一致；分次、合并或差异缴款先核实明细。');
    if (outcome === 'payment_due' && dueAmount <= 0) throw new Error('待缴款结果需要明确的正数应缴金额。');
    const input: TaxManualResolution = {
      outcome, externalReference: reference.trim(), dueMinor: dueAmount, reason: reason.trim(), confirmation: taxpayerConfirmation.trim(), declarationEvidence,
      ...(outcome === 'succeeded' ? { noPaymentRequired: true } : {}),
      ...(outcome === 'paid' ? { paidMinor: paidAmount, paymentReference: paymentReference.trim(), paymentEvidence } : {}),
    };
    onUpdated(await gateway.recordManualResolution(job.id, input));
  });
  return <section className="tax-api-drawer-section">
    <h3>登记官方核验结果</h3>
    <Notice><strong>这是人工核验记录。</strong> 请先在税局或服务商核实这一次已发送申报，上传真实官方凭证。本操作只保存已发生的事实，不发送申报、缴款或作废请求。</Notice>
    {cancellationOnly && <Notice tone="warning">此任务已有实际缴款记录，本页仅登记已取得的正式作废结果。原缴款金额和凭证继续保留，退款须另行核验本金、官方凭证和银行到账。</Notice>}
    {job.taxKind === 'vat_small' && <p className="tax-api-form-help" style={{ marginBottom: 16 }}>当前企业税返回表版尚未完成自动结果判定。取得正式结果后，可在此保留官方证据并完成后续归档；不能仅凭任务受理状态填写成功。</p>}
    <div className="ws-form-grid">
      <Field label="已在官方系统核实的结果" required className="full"><select value={outcome} disabled={working || reading || cancellationOnly} onChange={event => { setOutcome(event.target.value as TaxManualResolution['outcome']); setPaid(''); setPaymentReference(''); setPaymentEvidence(undefined); }}>{!cancellationOnly && <><option value="succeeded">申报成功，官方确认无需缴款</option><option value="payment_due">申报成功，尚有税款待缴</option><option value="paid">申报成功，已完成实际缴款</option></>}<option value="cancelled">已经取得正式作废结果</option></select></Field>
      <Field label={outcome === 'cancelled' ? '官方作废办理编号' : '官方申报流水号'} required className="full"><input value={reference} onChange={event => setReference(event.target.value)} disabled={working} maxLength={500} placeholder="从真实官方回执核对后填写"/></Field>
      <Field label="实际应缴金额（元）" required hint={noDue ? outcome === 'cancelled' ? '记录已作废结果，应缴填零；原申报快照保留。' : '官方明确无需缴款，应缴填零。' : '按本次官方申报结果填写，不推测尚未同步的税额。'}><input type="number" min="0" step="0.01" value={dueValue} readOnly={noDue} disabled={working} onChange={event => setDue(event.target.value)}/></Field>
      {outcome === 'paid' && <Field label="实际已缴金额（元）" required><input type="number" min="0.01" step="0.01" value={paid} onChange={event => setPaid(event.target.value)} disabled={working} placeholder="按缴款凭证填写"/></Field>}
      {outcome === 'paid' && <Field label="官方缴款凭证号" required className="full"><input value={paymentReference} onChange={event => setPaymentReference(event.target.value)} maxLength={500} disabled={working}/></Field>}
      <Field label={outcome === 'cancelled' ? '官方作废凭证' : '官方申报回执'} required hint="上传本次主体、税种和所属期的真实材料，5 MB 以内。" className="full"><input type="file" accept="application/pdf,image/png,image/jpeg,application/json,.pdf,.png,.jpg,.jpeg,.json" disabled={working || reading} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void importFile(file, 'declaration'); }}/>{declarationEvidence && <small>已选择：{declarationEvidence.name}</small>}</Field>
      {outcome === 'paid' && <Field label="实际缴款凭证" required hint="已缴结果必须另附正式缴款证据。银行出款在账套中单独核对。" className="full"><input type="file" accept="application/pdf,image/png,image/jpeg,application/json,.pdf,.png,.jpg,.jpeg,.json" disabled={working || reading} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void importFile(file, 'payment'); }}/>{paymentEvidence && <small>已选择：{paymentEvidence.name}</small>}</Field>}
      <Field label="核验说明" required className="full"><textarea value={reason} onChange={event => setReason(event.target.value)} maxLength={5000} disabled={working} placeholder="说明在哪个官方渠道、何时核实了哪次申报，以及异常或金额差异的处理情况。"/></Field>
      <Field label="输入本次纳税人识别号确认" required hint={job.taxpayerId} className="full"><input value={taxpayerConfirmation} onChange={event => setTaxpayerConfirmation(event.target.value)} disabled={working} autoComplete="off" spellCheck={false}/></Field>
    </div>
    {fileError && <Notice tone="error">{fileError}</Notice>}
    {amountDiffers && <Notice tone="warning">官方应缴金额与原底稿 {money(job.expectedTaxMinor)} 不同。系统会保留原始快照与差异，不将这份结果自动同步成一致账务；请核查更正、补缴或退抵税。</Notice>}
    <div className="ws-action-row" style={{ marginTop: 18 }}><button type="button" className="ws-button primary" disabled={!canSave} onClick={save}>{reading ? <LoaderCircle size={14} className="ws-spin"/> : <FileCheck2 size={14}/>}保存人工核验结果</button><span className="tax-api-form-help">结果来源将明确标记为“人工核验官方凭证”。</span></div>
  </section>;
}

function PaymentPanel({ job, working, onRefresh, onFollowUp }: { job: TaxJob; working: boolean; onRefresh: () => unknown; onFollowUp: () => void }) {
  const paymentNames = { unknown: '待核实缴款状态', not_required: '反馈确认无需缴款', due: '存在待缴税款', paid: '已取得缴款反馈' };
  return <section className="tax-api-drawer-section"><h3>缴款与归档</h3><DetailList items={[["缴款状态", paymentNames[job.payment.status]], ["反馈待缴金额", job.payment.dueMinor === null ? '尚未确认' : money(job.payment.dueMinor)], ["反馈已缴金额", job.payment.paidMinor === null ? '尚未确认' : money(job.payment.paidMinor)], [job.payment.reference?.startsWith('QXY-QUERY:') ? "缴款查询证据编号" : "缴款凭证编号", job.payment.reference || '尚未取得']]}/>{job.payment.status === 'due' && <Notice tone="warning">在官方系统核对税款、银行账户和缴款结果。平台不会因申报成功自动发起扣款；缴款后重新查询并归档凭证。</Notice>}{job.payment.status === 'unknown' && <Notice>服务商尚未提供确定的缴款结论。应缴金额为零的中间结果也不能直接当作已完结。</Notice>}<div className="ws-action-row"><button type="button" className="ws-button" disabled={working || job.status === 'archived' || !job.providerTaskId} onClick={onRefresh}><RefreshCw size={13}/>核实缴款状态</button><button type="button" className="ws-button" onClick={onFollowUp}>登记后续办理</button>{officialLinks.map(link => <a className="tax-api-external-link" key={link.url} href={link.url} target="_blank" rel="noreferrer">{link.label}<ExternalLink size={11}/></a>)}</div></section>;
}

function FollowUps({ job, gateway, working, run, onUpdated, apiRecord, syncTaxRefundToBook }: { job: TaxJob; gateway?: TaxGatewayClient; working: boolean; run: <T>(label: string, operation: () => Promise<T>) => Promise<T | undefined>; onUpdated: (job: TaxJob) => void; apiRecord?: ApiTaxRecord; syncTaxRefundToBook?: PageProps['services']['syncTaxRefundToBook'] }) {
  const [refundId, setRefundId] = useState('');
  const [kind, setKind] = useState<TaxFollowUp['kind']>('support');
  const [note, setNote] = useState('');
  const [reference, setReference] = useState('');
  const [evidence, setEvidence] = useState<TaxFollowUp['evidence']>();
  const [followUpId, setFollowUpId] = useState('');
  const [fileError, setFileError] = useState('');
  const [reading, setReading] = useState(false);
  const canRecordRefund = !!syncTaxRefundToBook && !!apiRecord && apiRecord.environment === 'production' && apiRecord.paymentStatus === 'paid' && apiRecord.paidMinor !== null && apiRecord.paidMinor > 0;
  const refundItem = job.followUps.find(item => item.id === refundId && item.kind === 'refund' && item.status === 'completed' && !!item.evidence && !!item.externalReference);
  const names: Record<TaxFollowUp['kind'], string> = { correction: '更正申报', cancellation: '作废申报', refund: '退税 / 抵缴', payment: '缴款处理', support: '异常核实 / 服务支持' };
  const save = () => run('保存后续事项', async () => {
    if (!gateway?.recordFollowUp) throw new Error('当前网关不支持登记后续事项，请在官方系统办理并保留证据。');
    if (!note.trim()) throw new Error('请填写办理说明。');
    onUpdated(await gateway.recordFollowUp(job.id, { kind, note: note.trim(), externalReference: reference.trim(), evidence, followUpId: followUpId || undefined }));
    setNote(''); setReference(''); setEvidence(undefined); setFollowUpId('');
  });
  return <><section className="tax-api-drawer-section"><h3>更正、作废与退补税</h3><p className="tax-api-form-help">先在税局或服务商确认当前申报、缴款状态，再选择适用处理。已缴款更正可能涉及补缴、滞纳金或退抵税；完成一个操作不代表其他事项自动完成。</p><div className="ws-action-row" style={{ marginTop: 12 }}>{officialLinks.map(link => <a className="tax-api-external-link" key={link.url} href={link.url} target="_blank" rel="noreferrer">{link.label}<ExternalLink size={11}/></a>)}</div></section>
    <Notice>后续事项登记用于留痕，不会改写原始申报结果，也不会自动向税局发送更正、作废或退款请求。</Notice>
    {apiRecord?.paymentStatus === 'paid' && apiRecord.paidMinor !== null && <div className="tax-api-drawer-section"><DetailList items={[["原实缴税款本金", money(apiRecord.paidMinor)], ["累计已退回本金", money(apiRecord.refundedMinor ?? 0)], [apiRecord.taxKind === 'pit_business_a' ? '净预缴本金' : '净实缴本金', money(apiRecord.paidMinor - (apiRecord.refundedMinor ?? 0))]]}/><p className="tax-api-form-help">金额来自账套已核验记录。退款本金影响后续预缴抵扣；银行回款仍需按实际到账单独记账。</p></div>}
    <section className="tax-api-drawer-section"><h3>办理记录</h3>{job.followUps.length ? <ul className="tax-api-checklist">{job.followUps.map(item => <li key={item.id}><History size={15}/><div><strong>{names[item.kind]} <Badge tone={item.status === 'completed' ? 'good' : 'warn'}>{item.status === 'completed' ? '已登记办理结果' : '待跟进'}</Badge></strong><p>{item.note}</p>{item.externalReference && <p>外部编号：{item.externalReference}</p>}{item.evidence && <p>材料：{item.evidence.name}</p>}<p>{formatTime(item.createdAt)}</p>{canRecordRefund && item.kind === 'refund' && item.status === 'completed' && item.evidence && item.externalReference && <button type="button" className="ws-text-button" disabled={working} onClick={() => setRefundId(item.id)}>登记退回本金到账本</button>}{item.status === 'open' && gateway?.recordFollowUp && <button type="button" className="ws-text-button" disabled={working} onClick={() => { setFollowUpId(item.id); setKind(item.kind); setNote(item.note); setReference(item.externalReference); setEvidence(item.evidence); }}>补充办理结果与证据</button>}</div></li>)}</ul> : <p className="tax-api-form-help">暂未登记后续事项。</p>}</section>
    {canRecordRefund && refundItem && apiRecord && syncTaxRefundToBook && <RefundToBook key={refundItem.id} job={job} record={apiRecord} followUp={refundItem} working={working} run={run} syncTaxRefundToBook={syncTaxRefundToBook} onClose={() => setRefundId('')}/>}
    {gateway?.recordFollowUp && <section className="tax-api-drawer-section"><h3>{followUpId ? '补充办理结果' : '登记待办事项'}</h3><div className="ws-form-grid"><Field label="事项类型"><select value={kind} onChange={event => setKind(event.target.value as TaxFollowUp['kind'])} disabled={working || !!followUpId}>{Object.entries(names).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field><Field label="官方办理编号" hint="已有结果时填写，可用于核对"><input value={reference} onChange={event => setReference(event.target.value)} disabled={working}/></Field><Field label="办理说明" required className="full"><textarea value={note} onChange={event => setNote(event.target.value)} disabled={working} maxLength={4000} placeholder="记录原因、官方系统状态和需要跟进的处理"/></Field><Field label="官方办理材料" hint="支持 PDF、图片或 JSON，文件不超过 5 MB" className="full"><input type="file" accept="application/pdf,image/png,image/jpeg,application/json,.pdf,.png,.jpg,.jpeg,.json" disabled={working || reading} onChange={async event => { const file = event.target.files?.[0]; if (!file) return; setReading(true); setFileError(''); try { if (file.size > 5_000_000) throw new Error('材料不能超过 5 MB。'); const bytes = new Uint8Array(await file.arrayBuffer()); const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); let binary = ''; for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192)); setEvidence({ name: file.name, mime: file.type || 'application/octet-stream', sha256: Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(''), base64: btoa(binary) }); } catch (failure) { setFileError(errorText(failure)); } finally { setReading(false); event.target.value = ''; } }}/></Field></div>{evidence && <p className="tax-api-form-help">已选择：{evidence.name} <button type="button" className="ws-text-button" disabled={working} onClick={() => setEvidence(undefined)}>移除</button></p>}{fileError && <p className="negative" style={{ fontSize: 12, marginTop: 8 }}>{fileError}</p>}<div className="ws-action-row" style={{ marginTop: 15 }}><button type="button" className="ws-button primary" disabled={working || reading || !note.trim()} onClick={save}><Check size={13}/>保存办理记录</button>{followUpId && <button type="button" className="ws-button" onClick={() => { setFollowUpId(''); setNote(''); setReference(''); setEvidence(undefined); }}>取消补充</button>}</div></section>}
  </>;
}

function RefundToBook({ job, record, followUp, working, run, syncTaxRefundToBook, onClose }: {
  job: TaxJob; record: ApiTaxRecord; followUp: TaxFollowUp; working: boolean;
  run: <T>(label: string, operation: () => Promise<T>) => Promise<T | undefined>;
  syncTaxRefundToBook: NonNullable<PageProps['services']['syncTaxRefundToBook']>; onClose: () => void;
}) {
  const [total, setTotal] = useState('');
  const [reason, setReason] = useState('');
  const [saved, setSaved] = useState(false);
  const currentRefunded = record.refundedMinor ?? 0;
  const originalPaid = record.paidMinor ?? 0;
  let nextRefunded: number | null = null;
  try { nextRefunded = minor(total); } catch { /* Keep the amount field editable until valid. */ }
  const validAmount = nextRefunded !== null && nextRefunded > currentRefunded && nextRefunded <= originalPaid;
  const save = () => run('登记已核验退款本金', async () => {
    const refundedMinor = minor(total);
    if (refundedMinor <= currentRefunded || refundedMinor > originalPaid) throw new Error('累计退回本金必须高于已登记金额，并且不能超过原实缴税款本金。');
    if (reason.trim().length < 4) throw new Error('请填写完整的退款本金核验说明。');
    await syncTaxRefundToBook(job.id, { followUpId: followUp.id, refundedMinor, reason: reason.trim() });
    setSaved(true); setTotal(''); setReason('');
  });
  return <section className="tax-api-drawer-section" style={{ border: '1px solid var(--ws-line)', borderRadius: 7, padding: 16 }}>
    <h3>登记退回本金到账本</h3>
    <p className="tax-api-form-help" style={{ marginBottom: 12 }}>关联已办结退款事项 {followUp.externalReference}，凭证：{followUp.evidence?.name}。登记累计已实际退回的税款本金，保留原缴款事实。</p>
    {saved && <Notice tone="success">退款本金事实已同步到账本。尚未生成银行收款，请按实际银行到账核对流水并使用相应手工凭证记账。</Notice>}
    <DetailList items={[["原实缴本金", money(originalPaid)], ["账本已登记累计退款", money(currentRefunded)], [record.taxKind === 'pit_business_a' ? '当前净预缴本金' : '当前净实缴本金', money(originalPaid - currentRefunded)]]}/>
    <Field label="累计退回税款本金（元）" required hint="填写包含之前退款在内的累计金额，不填本次增量，不计入利息或其他补偿。"><input type="number" value={total} min={((currentRefunded + 1) / 100).toFixed(2)} max={(originalPaid / 100).toFixed(2)} step="0.01" onChange={event => { setTotal(event.target.value); setSaved(false); }} disabled={working || currentRefunded >= originalPaid} placeholder="按真实退款明细核对累计本金"/></Field>
    {validAmount && nextRefunded !== null && <p className="tax-api-form-help" style={{ marginTop: 8 }}>本次新增登记 {money(nextRefunded - currentRefunded)}；登记后{record.taxKind === 'pit_business_a' ? '净预缴' : '净实缴'}本金 {money(originalPaid - nextRefunded)}。</p>}
    <Field label="退款本金核验说明" required className="full"><textarea value={reason} onChange={event => setReason(event.target.value)} maxLength={5000} disabled={working || currentRefunded >= originalPaid} placeholder="说明退款凭证、税款本金范围和累计金额如何核对；银行到账另行确认。"/></Field>
    <p className="tax-api-form-help" style={{ marginTop: 10 }}>此操作仅更新退款事实和后续预缴抵扣依据，不调用退款 API，不自动生成银行收款或冲回分录。银行到账须按真实流水核对，再使用适当的手工凭证处理。</p>
    <div className="ws-action-row" style={{ marginTop: 14 }}><button type="button" className="ws-button primary" disabled={working || !validAmount || reason.trim().length < 4} onClick={save}><Check size={13}/>保存累计退回本金</button><button type="button" className="ws-button" disabled={working} onClick={onClose}>关闭</button></div>
  </section>;
}

function Capabilities({ provider }: { provider: ProviderStatus | null }) {
  const manualCases = [
    { name: '零申报与免税', flow: '先核对税局应申报清册；无应纳税额仍可能需要申报。不得把没有流水直接视为零申报。' },
    { name: '年度汇算 · B / C 表', flow: '核对全年所得、预缴、扣除归属、多处经营与汇总地。未开放的表种转自然人电子税务局办理。' },
    { name: '逾期申报', flow: '核对可办理属期、补报要求、税款和滞纳金；如接口不支持，在官方系统办理并保留材料。' },
    { name: '更正与作废', flow: '核实原申报、缴款及税种能力。更正、作废后继续核实实际税款，保留原记录与后续证据。' },
    { name: '退税与抵缴', flow: '按税局要求单独申请并跟踪审核、到账或抵缴情形；不能根据负数税额自动视为退款成功。' },
  ];
  return <section className="tax-api-section"><header className="tax-api-inline-head"><div><h2>税种能力与完整办理范围</h2><p>系统支持范围和已订购权限共同决定可用操作；按每个税种分别确认结果。</p></div></header>
    <div className="ws-panel"><div className="ws-table-scroll"><table className="tax-api-capability-table"><thead><tr><th>税种 / 事项</th><th>当前办理方式</th><th>范围与前置条件</th></tr></thead><tbody>{(Object.keys(kindNames) as TaxKind[]).map(kind => { const capability = provider?.capabilities.find(item => item.taxKind === kind); return <tr key={kind}><td><strong>{kindNames[kind]}</strong></td><td><Badge tone={capability?.enabled && capability.implemented && capability.submit ? 'good' : 'neutral'}>{capability?.enabled && capability.implemented && capability.submit ? '可准备 API 申报' : capability?.implemented ? '待开通授权' : '官方系统办理'}</Badge></td><td>{capability?.note || (kind === 'pit_business_b' || kind === 'pit_business_c' ? '年度与多处经营单独处理，核对汇总范围和已预缴税款。' : '以服务商权限、税局税种认定和当前支持表版为准。')}</td></tr>; })}</tbody></table></div></div>
    <details className="tax-api-json" style={{ marginTop: 14 }}><summary>展开零申报、年度汇算、逾期、更正和退补税办理说明</summary><div style={{ padding: '8px 18px 17px' }}><ul className="tax-api-checklist">{manualCases.map(item => <li key={item.name}><Info size={14}/><div><strong>{item.name}</strong><p>{item.flow}</p></div></li>)}</ul></div></details>
  </section>;
}
