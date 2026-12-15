import type { PlatformState, FilingEvidenceDocumentType, FilingEvidenceReferenceType } from '../core/types';

/** These types cross the local gateway boundary. They never contain API credentials. */
export type TaxEnvironment = 'production' | 'sandbox';
export type TaxKind = 'vat_small' | 'pit_business_a' | 'pit_business_b' | 'pit_business_c' | 'stamp' | 'financial_statements';
export type TaxJobStatus = 'draft' | 'reviewed' | 'submitting' | 'processing' | 'unknown' | 'succeeded' | 'payment_due' | 'paid' | 'failed' | 'cancelled' | 'archived';
export type TaxPaymentStatus = 'unknown' | 'not_required' | 'due' | 'paid';
export interface TaxDiagnosticCheck {
  id: string;
  status: 'passed' | 'blocked' | 'failed' | 'not_checked';
  message: string;
  action?: string;
  code?: string;
  requestId?: string;
  category?: string;
  retryable?: boolean;
}
export interface TaxDiagnosticInput {
  mode: 'configuration' | 'connection' | 'subject';
  taxKind?: TaxKind;
  book?: PlatformState;
  filingId?: string;
}
export interface TaxDiagnosticReport {
  checkedAt: string;
  mode: TaxDiagnosticInput['mode'];
  environment: TaxEnvironment;
  readOnly: true;
  /** All checks requested in this report passed; never permission to submit. */
  ready: boolean;
  taxKind?: TaxKind;
  checks: TaxDiagnosticCheck[];
  limitations: string[];
}
export interface TaxCapability {
  taxKind: TaxKind;
  implemented: boolean;
  enabled: boolean;
  submit: boolean;
  query: boolean;
  correction: boolean;
  cancellation: boolean;
  payment: boolean;
  refund: boolean;
  note: string;
}
export interface ProviderStatus {
  available: boolean;
  provider: 'qixiangyun';
  credentialsConfigured: boolean;
  environment: TaxEnvironment;
  enabledTaxKinds: TaxKind[];
  taxpayerId: string;
  taxpayerName: string;
  tenantId: string;
  message: string;
  capabilities: TaxCapability[];
  documentationUrl?: string;
  policyCheckedAt?: string;
  submissionEnabled?: boolean;
  authorizationExpiresAt?: string;
  authorizationValid?: boolean;
  configurationChecks?: TaxDiagnosticCheck[];
  connectionStatus?: 'not_checked' | 'verified' | 'failed';
  subjectStatus?: 'not_checked' | 'verified' | 'partial' | 'failed';
  diagnosticsCurrent?: boolean;
  lastDiagnostics?: TaxDiagnosticReport | null;
}
export interface TaxEvent {
  id: string;
  at: string;
  type: string;
  actor: string;
  from: TaxJobStatus | '';
  to: TaxJobStatus;
  message: string;
  requestId?: string;
  details?: Record<string, unknown>;
}
export interface TaxReceipt {
  id: string;
  kind: 'declaration' | 'payment' | 'cancellation' | 'tax_certificate' | 'official_evidence';
  source: 'provider' | 'official_manual';
  reference: string;
  obtainedAt: string;
  sha256: string;
  data: Record<string, unknown>;
}
export interface TaxPayment {
  status: TaxPaymentStatus;
  dueMinor: number | null;
  paidMinor: number | null;
  reference: string;
  updatedAt: string;
}
export interface TaxFeedback {
  source: 'provider' | 'official_manual';
  outcome: 'processing' | 'unknown' | 'rejected' | 'succeeded' | 'payment_due' | 'paid' | 'cancelled';
  taskId: string;
  requestId?: string;
  code?: string;
  reference?: string;
  message: string;
  receivedAt: string;
  noPaymentRequired?: boolean;
  dueMinor?: number | null;
  paidMinor?: number | null;
  paymentReference?: string;
  raw: Record<string, unknown>;
}
export interface TaxEvidenceFile { name: string; sha256: string; base64: string; mime: string; }
/** An independently retained document; does not imply provider filing or payment success. */
export interface TaxManualEvidence {
  kind: 'declaration' | 'payment';
  taxKind: TaxKind;
  period: string;
  taxpayerId: string;
  documentType: FilingEvidenceDocumentType;
  referenceType: FilingEvidenceReferenceType;
  reference: string;
  noReferenceReason: string;
  occurredOn: string;
  officialDueMinor: number | null;
  note: string;
  scopeConfirmed: boolean;
  noPaymentRequired?: boolean;
  paidMinor?: number;
  principalMinor?: number | null;
  replacesReceiptId?: string;
  correctionReason?: string;
  confirmation: string;
  evidence: TaxEvidenceFile;
}
export interface TaxCertificateFile extends TaxEvidenceFile {
  id: string;
  byteLength: number;
  source: 'provider';
  provider: 'qixiangyun';
  operation: 'pitTaxCertificate';
  requestId: string;
  jobId: string;
  requestedPeriod: { startDate: string; endDate: string };
  periodVerification: 'request_context_only';
}
/** Records an independently completed official action; never invokes a filing or a payment. */
export interface TaxManualResolution {
  outcome: 'succeeded' | 'payment_due' | 'paid' | 'cancelled';
  externalReference: string;
  dueMinor: number;
  paidMinor?: number;
  paymentReference?: string;
  noPaymentRequired?: boolean;
  reason: string;
  confirmation: string;
  declarationEvidence: TaxEvidenceFile;
  paymentEvidence?: TaxEvidenceFile;
}
export interface TaxFollowUp {
  id: string;
  kind: 'correction' | 'cancellation' | 'refund' | 'payment' | 'support';
  status: 'open' | 'completed';
  note: string;
  externalReference: string;
  evidence?: TaxEvidenceFile;
  createdAt: string;
  completedAt: string;
}
export interface TaxJob {
  schemaVersion: 1;
  id: string;
  provider: 'qixiangyun';
  environment: TaxEnvironment;
  tenantId: string;
  taxpayerId: string;
  taxpayerName: string;
  taxKind: TaxKind;
  period: string;
  sourceBookId: string;
  sourceFilingId: string;
  financialRevision: number;
  snapshot: Record<string, unknown>;
  payload: Record<string, unknown>;
  formHash: string;
  idempotencyKey: string;
  submissionScopeKey: string;
  expectedTaxMinor: number;
  status: TaxJobStatus;
  providerTaskId: string;
  externalReference: string;
  attempts: number;
  lastError: string;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string;
  submittedAt: string;
  completedAt: string;
  archivedAt: string;
  payment: TaxPayment;
  feedback: TaxFeedback | null;
  receipts: TaxReceipt[];
  events: TaxEvent[];
  followUps: TaxFollowUp[];
}
export interface TaxDraftInput {
  book: PlatformState;
  filingId: string;
  taxKind: TaxKind;
  providerPayload?: Record<string, unknown>;
}
export interface TaxObligation {
  taxKind: TaxKind;
  label: string;
  period: string;
  required: boolean | null;
  dueDate: string | null;
  status: string;
  supported: boolean;
  note: string;
}
export interface TaxDiscovery {
  checkedAt: string;
  period: string;
  taxpayerId: string;
  tenantId: string;
  items: TaxObligation[];
  warnings: string[];
  raw?: Record<string, unknown>;
}
export interface TaxGatewayClient {
  status(): Promise<ProviderStatus>;
  diagnose?(input: TaxDiagnosticInput): Promise<TaxDiagnosticReport>;
  listJobs(bookId?: string): Promise<TaxJob[]>;
  discover(input: { book: PlatformState; filingId: string }): Promise<TaxDiscovery>;
  prepare(input: TaxDraftInput): Promise<TaxJob>;
  review(id: string, input: { book: PlatformState; formHash: string; acknowledged: true }): Promise<TaxJob>;
  submit(id: string, input: { book: PlatformState; formHash: string; confirmation: string }): Promise<TaxJob>;
  refresh(id: string): Promise<TaxJob>;
  archive(id: string): Promise<TaxJob>;
  fetchTaxCertificates?(id: string): Promise<TaxJob>;
  downloadTaxCertificate?(id: string, receiptId: string): Promise<void>;
  cancelDraft?(id: string, reason: string): Promise<TaxJob>;
  downloadEvidence(id: string): Promise<void>;
  recordManualResolution?(id: string, input: TaxManualResolution): Promise<TaxJob>;
  recordManualEvidence?(id: string, input: TaxManualEvidence): Promise<TaxJob>;
  recordFollowUp?(id: string, input: { kind: TaxFollowUp['kind']; note: string; externalReference?: string; evidence?: TaxFollowUp['evidence']; followUpId?: string }): Promise<TaxJob>;
}
