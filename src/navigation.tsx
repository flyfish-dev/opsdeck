import type { ReactNode } from 'react';
import {
  BarChart3,
  Bell,
  BookOpenCheck,
  Calculator,
  Cable,
  CheckSquare,
  ClipboardList,
  FileArchive,
  FileText,
  Home,
  Landmark,
  LayoutDashboard,
  LineChart,
  ReceiptText,
  Settings,
  ShieldCheck,
  Sparkles,
  WalletCards,
  Route,
  HelpCircle,
} from 'lucide-react';

export type PageKey =
  | 'dashboard'
  | 'workflow'
  | 'best'
  | 'onboarding'
  | 'tasks'
  | 'documents'
  | 'ledger'
  | 'contracts'
  | 'invoices'
  | 'accounting'
  | 'reconciliation'
  | 'taxCenter'
  | 'taxIntegration'
  | 'tax'
  | 'reports'
  | 'annual'
  | 'reminders'
  | 'settings'
  | 'help';

export interface NavItem {
  key: PageKey;
  label: string;
  description: string;
  icon: ReactNode;
}

export interface NavGroup {
  title: string;
  items: NavItem[];
}

export const navGroups: NavGroup[] = [
  {
    title: '工作台',
    items: [
      { key: 'dashboard', label: '经营总览', description: '关键指标、待处理事项和快速入口', icon: <Home size={18} /> },
      { key: 'workflow', label: '业务闭环', description: '按专业流程串起所有日常动作', icon: <LayoutDashboard size={18} /> },
      { key: 'best', label: '健康检查', description: '经营健康度、风险清单和下一步动作', icon: <Sparkles size={18} /> },
    ],
  },
  {
    title: '开办与资料',
    items: [
      { key: 'onboarding', label: '开办助手', description: '拿照后、刻章、开户、税务确认', icon: <ClipboardList size={18} /> },
      { key: 'tasks', label: '待办清单', description: '开办、申报、年报、备份待办', icon: <CheckSquare size={18} /> },
      { key: 'documents', label: '附件/OCR', description: '合同、发票、回单和 OCR 草稿', icon: <FileArchive size={18} /> },
    ],
  },
  {
    title: '业务与台账',
    items: [
      { key: 'ledger', label: '收支/流水', description: '手工记账、银行流水导入和匹配', icon: <WalletCards size={18} /> },
      { key: 'contracts', label: '合同', description: '项目、回款、验收和附件管理', icon: <FileText size={18} /> },
      { key: 'invoices', label: '发票', description: '进销项发票、验真状态和关联', icon: <ReceiptText size={18} /> },
    ],
  },
  {
    title: '账簿与税务',
    items: [
      { key: 'accounting', label: '凭证/账簿', description: '自动凭证、过账和月末结账', icon: <BookOpenCheck size={18} /> },
      { key: 'reconciliation', label: '对账/风控', description: '票账差异、流水差异和风险检查', icon: <ShieldCheck size={18} /> },
      { key: 'taxCenter', label: '税务中心', description: '税务日历、风险预检和官方入口', icon: <Calculator size={18} /> },
      { key: 'taxIntegration', label: '一键报税方案', description: '官方辅助、乐企直连、第三方 API 和代理协同', icon: <Cable size={18} /> },
      { key: 'tax', label: '季度申报', description: '季度申报包、收入成本和税费估算', icon: <Calculator size={18} /> },
      { key: 'reports', label: '经营分析', description: '利润、现金、应收应付和税费预留', icon: <LineChart size={18} /> },
      { key: 'annual', label: '年报', description: '年度经营信息整理和年报草稿', icon: <Landmark size={18} /> },
    ],
  },
  {
    title: '系统',
    items: [
      { key: 'reminders', label: '提醒', description: '申报、回款、年报和备份提醒', icon: <Bell size={18} /> },
      { key: 'settings', label: '备份设置', description: '普通/加密备份与迁移恢复', icon: <Settings size={18} /> },
      { key: 'help', label: '帮助中心', description: '使用指引、功能说明和合规边界', icon: <HelpCircle size={18} /> },
    ],
  },
];

export const navItems = navGroups.flatMap((group) => group.items);

export function getNavItem(page: PageKey): NavItem {
  return navItems.find((item) => item.key === page) ?? navItems[0];
}

export function getModulePage(moduleName?: string | null): PageKey {
  const m = moduleName ?? '';
  if (/附件|资料|OCR|原始/.test(m)) return 'documents';
  if (/合同|客户|项目|回款/.test(m)) return 'contracts';
  if (/发票|取票|销项|进项/.test(m)) return 'invoices';
  if (/流水|银行|收支|资金/.test(m)) return 'ledger';
  if (/凭证|账簿|结账|科目/.test(m)) return 'accounting';
  if (/对账|风控|风险|匹配/.test(m)) return 'reconciliation';
  if (/一键报税|直连|乐企|接口|API/.test(m)) return 'taxIntegration';
  if (/税务|报税|申报|日历/.test(m)) return 'taxCenter';
  if (/年报|公示/.test(m)) return 'annual';
  if (/备份|安全|迁移/.test(m)) return 'settings';
  if (/帮助|指引|说明/.test(m)) return 'help';
  if (/开办|初始化|主体|执照|开户|刻章/.test(m)) return 'onboarding';
  if (/待办|提醒/.test(m)) return 'tasks';
  if (/闭环|工作台|链路/.test(m)) return 'workflow';
  return 'dashboard';
}

export { BarChart3 };
