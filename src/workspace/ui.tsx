import { createContext, useContext, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Search, X, Inbox, LoaderCircle, Check, AlertCircle, ArrowUpDown } from 'lucide-react';
import { downloadText as saveExportText } from '../platform/exports';

export interface FormActivity { dirty: boolean; pending: boolean; }
export const FormActivityContext = createContext<((id: string, activity: FormActivity | null) => void) | null>(null);
export const EditingLockContext = createContext(false);

/** Tracks editable controls that are not wrapped in the shared Form component. */
export class InputEditTracker<T> {
  private originals = new Map<T, string>();
  private changed = new Set<T>();
  remember(key: T, value: string): void { if (!this.originals.has(key)) this.originals.set(key, value); }
  change(key: T, value: string, initialValue: string): void {
    this.remember(key, initialValue);
    if (value === this.originals.get(key)) this.changed.delete(key); else this.changed.add(key);
  }
  refresh(valueOf: (key: T) => string | null): void {
    for (const [key, original] of this.originals) {
      const value = valueOf(key);
      if (value === null) { this.originals.delete(key); this.changed.delete(key); }
      else if (value === original) this.changed.delete(key);
    }
  }
  get dirty(): boolean { return this.changed.size > 0; }
}
function controlValue(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, original = false): string {
  if (element.tagName === 'INPUT') {
    const input = element as HTMLInputElement;
    if (input.type === 'checkbox' || input.type === 'radio') return String(original ? input.defaultChecked : input.checked);
    if (input.type === 'file') return original ? '' : [...(input.files ?? [])].map(file => `${file.name}:${file.size}:${file.lastModified}`).join('|');
    return original ? input.defaultValue : input.value;
  }
  if (element.tagName === 'TEXTAREA') return original ? (element as HTMLTextAreaElement).defaultValue : element.value;
  const select = element as HTMLSelectElement;
  return [...select.options].filter(option => original ? option.defaultSelected : option.selected).map(option => option.value).join('|');
}

const drawerStack: string[] = [];

const currencyFormatter = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 2 });
const decimalFormatter = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const normalizedMinor = (value: number) => Object.is(value, -0) ? 0 : value;
export const money = (minor = 0) => currencyFormatter.format(normalizedMinor(minor) / 100);
export const amount = (minor = 0) => decimalFormatter.format(normalizedMinor(minor) / 100);
export const dateToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
export const minor = (value: FormDataEntryValue | null | string | number): number => { const text = String(value ?? '').trim(); if (!/^-?\d+(\.\d{1,2})?$/.test(text)) throw new Error('金额请输入有效数字，最多保留两位小数。'); const valueMinor = Math.round(Number(text) * 100); if (!Number.isSafeInteger(valueMinor)) throw new Error('金额超出可处理范围。'); return valueMinor; };
export const str = (data: FormData, name: string) => String(data.get(name) ?? '').trim();
export const uid = () => crypto.randomUUID();

const statusNames: Record<string, string> = { draft: '草稿', signed: '已签署', active: '履约中', in_progress: '履约中', accepted: '已验收', completed: '已完成', closed: '已关闭', cancelled: '已取消', issued: '有效', verified: '已核验', unverified: '待核验', failed: '核验不符', voided: '作废', red: '红字', red_issued: '已红冲', reviewed: '已审核', posted: '已过账', reversed: '已冲销', exported: '已导出', submitted: '已申报', paid: '已缴款', archived: '已归档', stale: '待重新核对', open: '未结账', locked: '已结账', sales: '销项', purchase: '进项', income: '收入', expense: '支出', receipt: '收款', payment: '付款', owner_in: '业主投入', owner_out: '业主提取', advance: '预收款', transfer: '账户转账', loan_in: '借款', loan_out: '还款', revenue: '营业收入', cost: '成本费用', ordinary: '普通发票', special: '专用发票', digital_ordinary: '数电普票', digital_special: '数电专票', pending: '待处理', matched: '已关联', unmatched: '未关联', balance: '资产负债表', profit: '利润表', cash: '现金收支表' };
export const statusLabel = (value?: string) => value ? statusNames[value] ?? value : '—';
export function Badge({ value, children, tone }: { value?: string; children?: ReactNode; tone?: string }) { const style = tone ?? (['paid','archived','posted','verified','accepted','completed','matched'].includes(value ?? '') ? 'good' : ['stale','draft','unverified','open','pending'].includes(value ?? '') ? 'warn' : ['failed','cancelled','voided','red','reversed'].includes(value ?? '') ? 'danger' : 'neutral'); return <span className={`ws-badge ${style}`}>{children ?? statusLabel(value)}</span>; }
export function IconButton({ label, onClick, children, disabled }: { label: string; onClick?: () => void; children: ReactNode; disabled?: boolean }) { return <button type="button" className="ws-icon-button" aria-label={label} title={label} onClick={onClick} disabled={disabled}>{children}</button>; }
export function Empty({ title = '这里还没有记录', description = '添加第一条记录，开始管理你的经营数据。', action }: { title?: string; description?: string; action?: ReactNode }) { return <div className="ws-empty"><span className="ws-empty-icon"><Inbox size={25} strokeWidth={1.4}/></span><h3>{title}</h3><p>{description}</p>{action}</div>; }
export function Field({ label, children, hint, required, className = '' }: { label: string; children: ReactNode; hint?: string; required?: boolean; className?: string }) { return <label className={`ws-field ${className}`}><span>{label}{required && <i aria-label="必填"> *</i>}</span>{children}{hint && <small>{hint}</small>}</label>; }
export function Select({ children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) { return <span className="ws-select"><select {...props}>{children}</select><ChevronDown size={14}/></span>; }
export function Stat({ label, value, detail, accent }: { label: string; value: ReactNode; detail?: ReactNode; accent?: boolean }) { return <div className={`ws-stat ${accent ? 'accent' : ''}`}><span>{label}</span><strong>{value}</strong>{detail && <small>{detail}</small>}</div>; }
export function SectionHead({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) { return <header className="ws-section-head"><div><h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div><div className="ws-head-actions">{children}</div></header>; }
export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'error' | 'success' | 'warning' }) { return <div className={`ws-notice ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>{tone === 'success' ? <Check size={17}/> : <AlertCircle size={17}/>}<div>{children}</div></div>; }

export function Drawer({ title, subtitle, onClose, children, footer, wide, trackChanges = true }: { title: string; subtitle?: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; trackChanges?: boolean }) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const report = useContext(FormActivityContext);
  const editingLocked = useContext(EditingLockContext);
  const inputs = useRef(new InputEditTracker<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>());
  closeRef.current = onClose;
  const publishInputActivity = () => { if (trackChanges) report?.(`${id}:drawer`, inputs.current.dirty ? { dirty: true, pending: false } : null); };
  const editable = (event: FormEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    return trackChanges && target.matches('input, select, textarea') && !target.closest('form') ? target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement : null;
  };
  const captureChange = (event: FormEvent<HTMLElement>) => {
    const element = editable(event);
    if (element) { inputs.current.change(element, controlValue(element), controlValue(element, true)); publishInputActivity(); }
  };
  useEffect(() => {
    if (!trackChanges || !ref.current) return;
    const prune = () => {
      inputs.current.refresh(element => ref.current?.contains(element) ? controlValue(element) : null);
      report?.(`${id}:drawer`, inputs.current.dirty ? { dirty: true, pending: false } : null);
    };
    const observer = new MutationObserver(prune);
    observer.observe(ref.current, { childList: true, subtree: true, attributes: true, attributeFilter: ['value', 'checked', 'selected'] });
    return () => { observer.disconnect(); report?.(`${id}:drawer`, null); };
  }, [id, report, trackChanges]);
  useEffect(() => {
    drawerStack.push(id);
    const previous = document.activeElement as HTMLElement | null;
    const current = ref.current;
    (current?.querySelector<HTMLElement>('input:not([type=hidden]), select, textarea') ?? current?.querySelector<HTMLElement>('button'))?.focus();
    const key = (event: KeyboardEvent) => {
      if (drawerStack[drawerStack.length - 1] !== id) return;
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); }
      if (event.key === 'Tab') {
        const nodes = [...(current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]') ?? [])].filter(node => node.offsetParent !== null);
        if (!nodes.length) return;
        const first = nodes[0], last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', key);
    return () => {
      const position = drawerStack.lastIndexOf(id); if (position !== -1) drawerStack.splice(position, 1);
      document.removeEventListener('keydown', key); previous?.focus();
    };
  }, [id]);
  return <div className="ws-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><div ref={ref} role="dialog" aria-modal="true" aria-labelledby={id} className={`ws-drawer ${wide ? 'wide' : ''}`} onChangeCapture={captureChange} onInputCapture={captureChange} onFocusCapture={event => { const element = editable(event); if (element) inputs.current.remember(element, controlValue(element)); }}><header><div><h2 id={id}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><IconButton label="关闭" onClick={onClose}><X size={20}/></IconButton></header><div className="ws-drawer-body"><fieldset disabled={editingLocked && trackChanges} style={{border:0,margin:0,padding:0,minWidth:0}}>{children}</fieldset></div>{footer && <footer>{footer}</footer>}</div></div>;
}

export type TableColumn<T> = { key: string; title: string; render: (row: T) => ReactNode; sortValue?: (row: T) => string | number; align?: 'right' | 'left'; className?: string };
export function DataTable<T extends { id: string }>({ rows, columns, searchText, filter, empty, onRowClick, selected, onSelect, searchPlaceholder = '搜索名称、编号或摘要' }: { rows: T[]; columns: TableColumn<T>[]; searchText?: (row: T) => string; filter?: ReactNode; empty?: ReactNode; onRowClick?: (row: T) => void; selected?: Set<string>; onSelect?: (ids: Set<string>) => void; searchPlaceholder?: string }) { const [query, setQuery] = useState(''); const deferredQuery = useDeferredValue(query); const [page, setPage] = useState(1); const [sort, setSort] = useState<{ key: string; dir: number } | null>(null); const pageSize = 15; const filtered = useMemo(() => { const data = rows.filter(row => !deferredQuery || (searchText?.(row) ?? JSON.stringify(row)).toLowerCase().includes(deferredQuery.toLowerCase())); const col = columns.find(column => column.key === sort?.key); if (col?.sortValue && sort) data.sort((a,b) => { const av = col.sortValue!(a), bv = col.sortValue!(b); return (typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), 'zh-CN')) * sort.dir; }); return data; }, [rows, deferredQuery, sort, columns, searchText]); useEffect(() => setPage(1), [query, rows.length]); const lastPage = Math.max(1, Math.ceil(filtered.length / pageSize)); const currentPage = Math.min(page, lastPage); const displayed = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize); return <section className="ws-table-panel"><div className="ws-table-toolbar"><label className="ws-search"><Search size={16}/><input aria-label="搜索记录" placeholder={searchPlaceholder} value={query} onChange={event => setQuery(event.target.value)}/>{query && <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={14}/></button>}</label><div className="ws-table-filters">{filter}<span className="ws-count">{filtered.length} 条记录</span></div></div><div className="ws-table-scroll"><table><thead><tr>{onSelect && <th className="ws-check-cell"><input type="checkbox" aria-label="选择当前页全部记录" checked={displayed.length > 0 && displayed.every(row => selected?.has(row.id))} onChange={event => { const next = new Set(selected); displayed.forEach(row => event.target.checked ? next.add(row.id) : next.delete(row.id)); onSelect(next); }}/></th>}{columns.map(col => <th key={col.key} className={`${col.align === 'right' ? 'numeric' : ''} ${col.className ?? ''}`}>{col.sortValue ? <button type="button" className="ws-sort" onClick={() => setSort({ key: col.key, dir: sort?.key === col.key ? sort.dir * -1 : 1 })}>{col.title}<ArrowUpDown size={12}/></button> : col.title}</th>)}</tr></thead><tbody>{displayed.map(row => <tr key={row.id} className={`${onRowClick ? 'clickable' : ''} ${selected?.has(row.id) ? 'selected' : ''}`} onClick={() => onRowClick?.(row)} onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onRowClick?.(row); } }} tabIndex={onRowClick ? 0 : undefined}>{onSelect && <td className="ws-check-cell" onClick={event => event.stopPropagation()}><input type="checkbox" aria-label={`选择第 ${rows.indexOf(row) + 1} 条记录`} checked={selected?.has(row.id) ?? false} onChange={event => { const next = new Set(selected); event.target.checked ? next.add(row.id) : next.delete(row.id); onSelect(next); }}/></td>}{columns.map(col => <td key={col.key} className={`${col.align === 'right' ? 'numeric' : ''} ${col.className ?? ''}`}>{col.render(row)}</td>)}</tr>)}</tbody></table>{!displayed.length && (empty ?? <Empty title={query ? '没有找到匹配记录' : undefined} description={query ? '换一个关键词，或清除筛选条件。' : undefined}/>)}</div><footer className="ws-table-footer"><span>{filtered.length ? `第 ${(currentPage - 1) * pageSize + 1}–${Math.min(currentPage * pageSize, filtered.length)} 条，共 ${filtered.length} 条` : '暂无记录'}</span><div><IconButton label="上一页" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={16}/></IconButton><span>{currentPage} / {lastPage}</span><IconButton label="下一页" disabled={currentPage >= lastPage} onClick={() => setPage(currentPage + 1)}><ChevronRight size={16}/></IconButton></div></footer></section>; }

export function SubmitButton({ busy, children = '保存' }: { busy: boolean; children?: ReactNode }) { return <button type="submit" className="ws-button primary" disabled={busy}>{busy && <LoaderCircle size={15} className="ws-spin"/>}{children}</button>; }
export function Form({ onSubmit, children, className = '' }: { onSubmit: (data: FormData) => void | Promise<void>; children: ReactNode; className?: string }) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const id = useId();
  const report = useContext(FormActivityContext);
  const editingLocked = useContext(EditingLockContext);
  const activity = useRef<FormActivity>({ dirty: false, pending: false });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; report?.(id, null); };
  }, [id, report]);
  const publishActivity = () => { if (alive.current) report?.(id, { ...activity.current }); };
  const changed = () => { if (!activity.current.dirty) { activity.current.dirty = true; publishActivity(); } };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (activity.current.pending) return;
    setError(''); setPending(true);
    activity.current.pending = true; publishActivity();
    const data = new FormData(event.currentTarget);
    try { await onSubmit(data); activity.current.dirty = false; }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setPending(false); activity.current.pending = false; publishActivity(); }
  }
  return <form className={`ws-form ${className}`} onSubmit={submit} onChangeCapture={changed} onInputCapture={changed} onReset={() => { activity.current.dirty = false; publishActivity(); }}>{error && <Notice tone="error">{error}</Notice>}<fieldset disabled={pending || editingLocked}>{children}</fieldset></form>;
}
export function DetailList({ items }: { items: [string, ReactNode][] }) { return <dl className="ws-details">{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || '—'}</dd></div>)}</dl>; }
export function Progress({ value }: { value: number }) { return <div className="ws-progress" aria-label={`完成度 ${Math.round(value)}%`}><span style={{ width: `${Math.max(0, Math.min(100, value))}%` }}/></div>; }
export const downloadText = (name: string, text: string, type = 'text/plain;charset=utf-8') => saveExportText(text, name, type);
export const csvText = (rows: unknown[][]) => '\uFEFF' + rows.map(row => row.map(cell => { let text = String(cell ?? ''); if (/^[=+@\-]/.test(text)) text = "'" + text; return '"' + text.replaceAll('"', '""') + '"'; }).join(',')).join('\r\n');
