import type { TaxGatewayClient } from '../tax/types';
import type { Attachment, PlatformAction, PlatformState } from '../core/types';
import type { EditSnapshot } from './edit-snapshot';
import type { TransactionEntry, TransactionEntrySource } from './transaction-entry';
import type { WorkspaceUpdates } from './Updates';
import type { WorkspaceCloud } from './CloudSync';
export interface WorkspaceServices {
  taxGateway?: TaxGatewayClient;
  syncTaxJobToBook?: (id: string) => Promise<void>;
  syncTaxRefundToBook?: (id: string, input: { followUpId: string; refundedMinor: number; reason: string }) => Promise<void>;
  exportBackup: (password?: string) => Promise<void>;
  importBackup: (file: File, password?: string) => Promise<void>;
  restorePrevious?: () => Promise<void>;
  uploadAttachment: (file: File) => Promise<Attachment>;
  openAttachment: (id: string) => Promise<void>;
  exportReport: (kind: string, period: string) => Promise<void>;
  exportFiling: (id: string) => Promise<void>;
  loadDemo: () => Promise<void>;
  resetDemo: () => Promise<void>;
  exportData?: (kind: 'contracts'|'invoices'|'transactions'|'vouchers', period?: string) => Promise<void>;
  importTransactions?: (file: File) => Promise<void>;
}
export type Page = 'dashboard'|'contracts'|'invoices'|'transactions'|'accounting'|'tax'|'tax_api'|'reports'|'documents'|'settings'|'policy';
export interface WorkspaceProps { state: PlatformState; onAction: (action: PlatformAction, expected?: EditSnapshot) => Promise<void>; busy: boolean; services: WorkspaceServices; isDemo?: boolean; publicDemo?: boolean; storageLabel?: string; updates?: WorkspaceUpdates; cloud?: WorkspaceCloud; }
export interface PageProps extends WorkspaceProps { period: string; setPeriod: (period: string) => void; navigate: (page: Page) => void; notify: (message: string, error?: boolean) => void; beginTransaction: (source?: TransactionEntrySource) => void; transactionEntry?: TransactionEntry; }
