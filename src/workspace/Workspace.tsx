import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { LayoutDashboard, FileText, Receipt, ArrowLeftRight, BookOpen, Landmark, ChartNoAxesCombined, FolderClosed, Settings2, Search, ChevronRight, ChevronDown, Menu, X, ShieldCheck, CircleHelp, Check, AlertCircle, Database, BriefcaseBusiness, LogOut, Radio } from 'lucide-react';
import type { Page, WorkspaceProps, PageProps } from './types';
import type { LucideIcon } from 'lucide-react';
import { dateToday, IconButton } from './ui';
import { Dashboard } from './Dashboard';
import { Contracts } from './Contracts';
import { Invoices } from './Invoices';
import { Transactions } from './Transactions';
import { Accounting } from './Accounting';
import { Tax } from './Tax';
const TaxApi = lazy(() => import('./TaxApi').then(module => ({ default: module.TaxApi })));
import { Reports } from './Reports';
import { Documents, Settings, Policy } from './Settings';
import { version } from '../../package.json';
import { prepareTransactionEntry, type TransactionEntry, type TransactionEntrySource } from './transaction-entry';
import { UpdateIndicator } from './Updates';
import { CloudIndicator } from './CloudSync';
import './workspace.css';
export type { WorkspaceProps, WorkspaceServices } from './types';

const menu: { group: string; items: { id: Page; label: string; icon: LucideIcon }[] }[] = [
  { group: '经营工作台', items: [{ id: 'dashboard', label: '经营总览', icon: LayoutDashboard }, { id: 'contracts', label: '合同与回款', icon: FileText }, { id: 'invoices', label: '发票管理', icon: Receipt }, { id: 'transactions', label: '收支流水', icon: ArrowLeftRight }] },
  { group: '财务与税务', items: [{ id: 'accounting', label: '凭证与账簿', icon: BookOpen }, { id: 'tax', label: '税务底稿', icon: Landmark }, { id: 'tax_api', label: 'API 报税中心', icon: Radio }, { id: 'reports', label: '财务报表', icon: ChartNoAxesCombined }] },
  { group: '资料与管理', items: [{ id: 'documents', label: '资料档案', icon: FolderClosed }, { id: 'policy', label: '政策与使用说明', icon: CircleHelp }] },
];
const flatMenu = [...menu.flatMap(group => group.items), { id: 'settings' as const, label: '账套设置', icon: Settings2 }];

export function Workspace(props: WorkspaceProps) {
  const { state, services, busy } = props;
  const [page, setPage] = useState<Page>(() => { try { const saved = sessionStorage.getItem('indiebiz.workspace.page'); return flatMenu.some(item => item.id === saved) ? saved as Page : 'dashboard'; } catch { return 'dashboard'; } });
  const [period, setPeriodValue] = useState(dateToday().slice(0, 7));
  const [transactionRequest, setTransactionRequest] = useState<{ bookId: string; key: string; entry: TransactionEntry } | null>(null);
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandQuery, setCommandQuery] = useState('');
  const [commandIndex, setCommandIndex] = useState(0);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const commandRef = useRef<HTMLInputElement>(null);
  const navigate = useCallback((next: Page) => { setTransactionRequest(null); setPage(next); setMobileOpen(false); try { sessionStorage.setItem('indiebiz.workspace.page', next); } catch { /* Navigation remains available when browser preferences are blocked. */ } content.current?.scrollTo(0, 0); }, []);
  const notify = useCallback((message: string, error = false) => setToast({ message, error }), []);
  const setPeriod = useCallback((value: string) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value) || Number(value.slice(0,4)) < 2000 || Number(value.slice(0,4)) > 2100) { notify('请选择 2000 至 2100 年内的完整月份，当前期间已保留。', true); return; }
    setPeriodValue(value);
  }, [notify]);
  const beginTransaction = useCallback((source: TransactionEntrySource = { type: 'new' }) => {
    try {
      const entry = prepareTransactionEntry(state, source);
      navigate('transactions');
      setTransactionRequest({ bookId: state.id, key: crypto.randomUUID(), entry });
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [navigate, notify, state]);
  const safeAction: WorkspaceProps['onAction'] = useCallback(async (action, expected) => { await props.onAction(action, expected); }, [props.onAction]);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(null), toast.error ? 7500 : 3600); return () => clearTimeout(timer); }, [toast]);
  useEffect(() => { const handler = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') { event.preventDefault(); setCommandOpen(open => !open); setCommandQuery(''); setCommandIndex(0); } if (event.key === 'Escape') { setCommandOpen(false); setMobileOpen(false); } }; window.addEventListener('keydown', handler); return () => window.removeEventListener('keydown', handler); }, []);
  useEffect(() => { if (!commandOpen) return; const previous = document.activeElement as HTMLElement | null; commandRef.current?.focus(); return () => previous?.focus(); }, [commandOpen]);
  const current = flatMenu.find(item => item.id === page)!;
  const commandItems = flatMenu.filter(item => item.label.includes(commandQuery));
  const request = transactionRequest?.bookId === state.id ? transactionRequest : null;
  const pageProps: PageProps = { ...props, onAction: safeAction, period, setPeriod, navigate, notify, beginTransaction, transactionEntry: page === 'transactions' ? request?.entry : undefined };
  const views = { dashboard: Dashboard, contracts: Contracts, invoices: Invoices, transactions: Transactions, accounting: Accounting, tax: Tax, tax_api: TaxApi, reports: Reports, documents: Documents, settings: Settings, policy: Policy };
  const View = views[page];
  const demo = props.isDemo ?? state.demo;
  const usesCommandKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
  const searchShortcut = usesCommandKey ? 'Command K' : 'Ctrl K';
  return <div className="workspace-root">
    {mobileOpen && <div className="ws-mobile-backdrop" onClick={() => setMobileOpen(false)}/>}
    <aside className={`ws-sidebar ${mobileOpen ? 'is-open' : ''}`} aria-label="主导航">
      <div className="ws-brand"><div className="ws-brand-mark"><BookOpen size={19} strokeWidth={1.6}/></div><div><strong>OpsDeck</strong><small>个体管家 · 经营与税务</small></div></div>
      <button className="ws-ledger-switch" onClick={() => navigate('settings')} title="管理账套与主体资料"><span className="ws-avatar"><BriefcaseBusiness size={16}/></span><span><strong>{state.profile.name || '我的经营账套'}</strong><small>{demo ? '独立演示账套' : state.profile.taxpayerType === 'small_scale' ? '小规模纳税人' : '一般纳税人'}</small></span><ChevronDown size={13}/></button>
      <nav className="ws-nav">{menu.map(group => <section className="ws-nav-group" key={group.group}><div className="ws-nav-heading">{group.group}</div>{group.items.map(item => <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined} className={`ws-nav-item ${page === item.id ? 'active' : ''}`} onClick={() => navigate(item.id)}><item.icon size={17}/><span>{item.label}</span>{item.id === 'invoices' && state.invoices.some(i => i.status === 'draft') && <span className="ws-nav-count">{state.invoices.filter(i => i.status === 'draft').length}</span>}{item.id === 'accounting' && state.vouchers.some(v => v.status !== 'posted') && <span className="ws-nav-count">{state.vouchers.filter(v => v.status !== 'posted').length}</span>}</button>)}</section>)}</nav>
      <div className="ws-sidebar-foot"><button className={`ws-nav-item ${page === 'settings' ? 'active' : ''}`} onClick={() => navigate('settings')}><Settings2 size={17}/><span>账套设置</span></button>{props.updates && <UpdateIndicator updates={props.updates}/>}{props.cloud && <CloudIndicator cloud={props.cloud}/>}<div className="ws-store-note"><ShieldCheck size={12}/>{props.storageLabel || '数据保存在本机'}{!props.updates && <span style={{ marginLeft: 'auto' }}>v{version}</span>}</div></div>
    </aside>
    <main className="ws-main">
      <header className="ws-topbar"><div className="ws-breadcrumb"><IconButton label="展开菜单" onClick={() => setMobileOpen(!mobileOpen)}><Menu size={17}/></IconButton><span>经营管理</span><ChevronRight size={12}/><strong>{current.label}</strong></div><div className="ws-top-actions">{demo && <><span className="ws-demo-tag">{props.publicDemo ? '在线演示 · 虚构资料' : '演示账套'}</span>{props.publicDemo ? <a className="ws-text-button" href="/download">下载桌面版</a> : <button className="ws-text-button" disabled={busy} onClick={() => services.resetDemo().catch(error => notify(String(error), true))}>返回我的账套</button>}</>}<button className="ws-global-search" onClick={() => { setCommandOpen(true); setCommandQuery(''); setCommandIndex(0); }} aria-label={`搜索功能，快捷键 ${searchShortcut}`} aria-keyshortcuts={usesCommandKey ? 'Meta+K' : 'Control+K'}><Search size={15}/><span>搜索功能</span><kbd className="ws-key">{usesCommandKey ? '⌘ K' : 'Ctrl K'}</kbd></button><span className="ws-top-date">{new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', weekday: 'short' }).format(new Date())}</span><IconButton label="资料档案" onClick={() => navigate('documents')}><FolderClosed size={17}/></IconButton></div></header>
      <div className="ws-content" ref={content}>{props.publicDemo && <div className="ws-notice" role="note" style={{marginBottom:16}}>使用虚构资料练习操作。演示账套只保存在当前浏览器，请勿录入真实业务。<a href="/guide" style={{marginLeft:12}}>查看使用指南</a></div>}<div className="ws-view" key={page}><Suspense fallback={<div className="ws-panel ws-panel-body" role="status">正在打开工作台…</div>}><View key={`${state.id}-${page}-${page === 'transactions' ? request?.key ?? 'list' : ''}`} {...pageProps}/></Suspense></div></div>
    </main>
    {toast && <div role={toast.error ? 'alert' : 'status'} className={`ws-toast ${toast.error ? 'error' : ''}`}>{toast.error ? <AlertCircle size={17}/> : <Check size={17}/>}<span>{toast.message}</span><button aria-label="关闭提示" onClick={() => setToast(null)}><X size={14}/></button></div>}
    {commandOpen && <div className="ws-overlay ws-command-overlay" onMouseDown={event => { if (event.target === event.currentTarget) setCommandOpen(false); }}><section onKeyDown={event => { if (event.key !== 'Tab') return; const nodes = [...event.currentTarget.querySelectorAll<HTMLElement>('input, button')]; const first = nodes[0], last = nodes[nodes.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); } }} className="ws-command" role="dialog" aria-modal="true" aria-label="快速跳转"><div className="ws-command-search"><Search size={18}/><input ref={commandRef} placeholder="输入功能名称，快速跳转…" value={commandQuery} aria-label="搜索功能名称" onChange={event => { setCommandQuery(event.target.value); setCommandIndex(0); }} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setCommandIndex(i => Math.min(commandItems.length - 1, i + 1)); } if (event.key === 'ArrowUp') { event.preventDefault(); setCommandIndex(i => Math.max(0, i - 1)); } if (event.key === 'Enter' && commandItems[commandIndex]) { navigate(commandItems[commandIndex].id); setCommandOpen(false); } }}/><IconButton label="关闭搜索" onClick={() => setCommandOpen(false)}><X size={17}/></IconButton></div><div className="ws-command-list">{commandItems.map((item, i) => <button key={item.id} className={i === commandIndex ? 'selected' : ''} onClick={() => { navigate(item.id); setCommandOpen(false); }}><item.icon size={17}/><span>{item.label}</span><span>进入模块</span></button>)}{!commandItems.length && <p style={{ padding: 20, fontSize: 13 }}>没有找到相关功能。</p>}</div><footer className="ws-command-foot">↑ ↓ 选择　Enter 打开　Esc 关闭</footer></section></div>}
  </div>;
}
