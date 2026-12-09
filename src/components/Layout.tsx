import { useEffect, useRef, type ReactNode } from 'react';
import { Activity, ChevronRight, Database, HelpCircle, ShieldCheck } from 'lucide-react';
import { BarChart3, getNavItem, navGroups, type PageKey } from '../navigation';

export function Layout({ page, onNavigate, children }: { page: PageKey; onNavigate: (p: PageKey) => void; children: ReactNode }) {
  const active = getNavItem(page);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, [page]);

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="主功能菜单">
        <div className="sidebar-brand">
          <div className="brand">
            <div className="brand-mark"><BarChart3 size={20} /></div>
            <div className="brand-copy">
              <div className="brand-title">个体管家</div>
              <div className="brand-subtitle">本地经营账套</div>
            </div>
          </div>
        </div>

        <nav className="sidebar-nav">
          {navGroups.map((group) => (
            <section className="nav-group" key={group.title}>
              <div className="nav-title">{group.title}</div>
              {group.items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={page === item.key ? 'nav-item active' : 'nav-item'}
                  onClick={() => onNavigate(item.key)}
                  title={item.description}
                >
                  <span className="nav-icon">{item.icon}</span>
                  <span className="nav-copy">
                    <span className="nav-label">{item.label}</span>
                    <span className="nav-desc">{item.description}</span>
                  </span>
                </button>
              ))}
            </section>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="status-chip"><Database size={14} /> SQLite</div>
          <div className="status-chip"><ShieldCheck size={14} /> 本地备份</div>
        </div>
      </aside>

      <main className="main-panel" tabIndex={-1}>
        <header className="main-toolbar">
          <div className="toolbar-title">
            <div className="breadcrumb"><span>个体管家</span><ChevronRight size={14} /><span>{active.label}</span></div>
            <h2>{active.label}</h2>
          </div>
          <div className="toolbar-actions">
            <button type="button" className="ghost-button" onClick={() => onNavigate('workflow')}><Activity size={16} /> 业务闭环</button>
            <button type="button" className="ghost-button" onClick={() => onNavigate('help')}><HelpCircle size={16} /> 帮助</button>
            <button type="button" className="ghost-button" onClick={() => onNavigate('settings')}>备份/迁移</button>
          </div>
        </header>
        <div ref={contentRef} className="content-scroll" role="region" aria-label={`${active.label}内容区`}>
          {children}
        </div>
      </main>
    </div>
  );
}
