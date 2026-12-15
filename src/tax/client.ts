import type { ProviderStatus, TaxGatewayClient, TaxJob, TaxCertificateFile } from './types';
import { downloadBytes } from '../platform/exports';

const localOnlyMessage = 'API 报税需要本机网关。请在项目目录运行 npm run build 和 npm start，再打开 http://127.0.0.1:4173；离线 HTML 与桌面版可继续使用手工申报。';
function canUseGateway() {
  return typeof window !== 'undefined' && window.location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(window.location.hostname)
    && !('__TAURI_INTERNALS__' in window);
}

export class TaxGatewayError extends Error {
  constructor(message: string, public code: string, public status = 0, public requestId = '', public action = '') { super(message); this.name = 'TaxGatewayError'; }
}
let sessionToken = '';
let sessionRequest: Promise<string> | null = null;

async function request<T>(path: string, body?: unknown): Promise<T> {
  if (!canUseGateway()) throw new TaxGatewayError(localOnlyMessage, 'GATEWAY_NOT_AVAILABLE');
  const headers: Record<string, string> = { 'X-OpsDeck-Client': '1' };
  if (body !== undefined) {
    if (!sessionToken) {
      sessionRequest ??= request<{ csrfToken: string }>('session').then(result => { sessionToken = result.csrfToken; return sessionToken; }).finally(() => { sessionRequest = null; });
      await sessionRequest;
    }
    headers['Content-Type'] = 'application/json'; headers['X-OpsDeck-CSRF'] = sessionToken;
  }
  let response: Response;
  try { response = await fetch(`/api/tax/${path}`, { method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(65000) }); }
  catch { throw new TaxGatewayError('本机网关响应中断。提交可能已被受理，请刷新任务查询结果，不能重新创建或重复提交。', 'GATEWAY_TRANSPORT_UNKNOWN'); }
  let result: unknown;
  try { result = await response.json(); } catch { throw new TaxGatewayError(localOnlyMessage, 'GATEWAY_NOT_AVAILABLE', response.status); }
  if (!response.ok) {
    const error = (result as { error?: { code?: string; message?: string; requestId?: string; action?: string } })?.error;
    if (error?.code === 'SESSION_EXPIRED') sessionToken = '';
    throw new TaxGatewayError(error?.message || `本机网关返回 ${response.status}。`, error?.code || 'GATEWAY_ERROR', response.status, error?.requestId || '', error?.action || '');
  }
  return result as T;
}

export async function getTaxJob(id: string): Promise<TaxJob> { return request(`jobs/${encodeURIComponent(id)}`); }
export function canonicalEvidenceJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalEvidenceJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalEvidenceJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

export function createTaxGatewayClient(): TaxGatewayClient {
  return {
    async status() {
      try { return await request<ProviderStatus>('status'); }
      catch (error) {
        if (!(error instanceof TaxGatewayError) || !['GATEWAY_NOT_AVAILABLE', 'GATEWAY_TRANSPORT_UNKNOWN', 'NOT_FOUND'].includes(error.code)) throw error;
        return { available: false, provider: 'qixiangyun', credentialsConfigured: false, environment: 'production', enabledTaxKinds: [], taxpayerId: '', taxpayerName: '', tenantId: '', message: localOnlyMessage, capabilities: [] };
      }
    },
    diagnose: input => request('diagnostics', input),
    listJobs: bookId => request(`jobs${bookId ? `?bookId=${encodeURIComponent(bookId)}` : ''}`),
    discover: input => request('discover', input),
    prepare: input => request('jobs/prepare', input),
    review: (id, input) => request(`jobs/${encodeURIComponent(id)}/review`, input),
    submit: (id, input) => request(`jobs/${encodeURIComponent(id)}/submit`, input),
    refresh: id => request(`jobs/${encodeURIComponent(id)}/refresh`, {}),
    archive: id => request(`jobs/${encodeURIComponent(id)}/archive`, {}),
    fetchTaxCertificates: id => request(`jobs/${encodeURIComponent(id)}/tax-certificates`, {}),
    async downloadTaxCertificate(id, receiptId) {
      const file = await request<TaxCertificateFile>(`jobs/${encodeURIComponent(id)}/tax-certificates/${encodeURIComponent(receiptId)}`);
      if (file.jobId !== id || file.id !== receiptId || file.mime !== 'application/pdf' || file.source !== 'provider'
        || file.periodVerification !== 'request_context_only' || file.byteLength > 1024 * 1024 || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new TaxGatewayError('完税证明原件的任务或格式绑定无效。', 'CERTIFICATE_INVALID');
      const binary = atob(file.base64), bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if (bytes.byteLength !== file.byteLength || Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== file.sha256) throw new TaxGatewayError('完税证明原件摘要不匹配，已停止下载。', 'CERTIFICATE_INTEGRITY');
      await downloadBytes(bytes, file.name, 'application/pdf');
    },
    cancelDraft: (id, reason) => request(`jobs/${encodeURIComponent(id)}/cancel`, { reason }),
    recordFollowUp: (id, input) => request(`jobs/${encodeURIComponent(id)}/follow-up`, input),
    recordManualResolution: (id, input) => request(`jobs/${encodeURIComponent(id)}/resolve`, input),
    recordManualEvidence: (id, input) => request(`jobs/${encodeURIComponent(id)}/official-evidence`, input),
    async downloadEvidence(id) {
      const record = await request<{ job: TaxJob }>(`jobs/${encodeURIComponent(id)}/evidence`);
      await downloadBytes(new TextEncoder().encode(JSON.stringify(record, null, 2)), `OpsDeck-税务证据-${record.job.period}-${id.slice(0, 8)}.json`, 'application/json');
    },
  };
}
