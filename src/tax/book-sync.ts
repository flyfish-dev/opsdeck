import { applyAction, validateState } from '../core';
import type { Attachment, PlatformState } from '../core/types';
import { fromBase64, sha256, toBase64 } from '../platform/backup';
import { assertWorkspaceUnchanged, captureWorkspace, type WorkspaceKey } from '../platform/storage';
import { canonicalEvidenceJson } from './client';
import type { TaxCertificateFile, TaxEvidenceFile, TaxJob, TaxReceipt } from './types';
import { taxOfficialEvidenceIssues } from './evidence-consistency';

interface TaxBookSyncDependencies {
  currentWorkspace(): { key: WorkspaceKey; document: PlatformState };
  getJob(id: string): Promise<TaxJob>;
  putBlob(hash: string, bytes: Uint8Array): Promise<void>;
  /** The existing workspace CAS save must complete before publishing the document. */
  persist(document: PlatformState, expectedRevision: number): Promise<void>;
}

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_CERTIFICATE_BYTES = 1024 * 1024;
const CERTIFICATE_ENDPOINT = '/v2/scjy/payment/getWithheldVoucher';
const certificateError = () => new Error('完税证明的来源、任务、请求属期或原件校验失败，未同步到账套。请重新获取并核对原件后重试。');

function requestDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) throw certificateError();
  const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) throw certificateError();
  return date;
}

async function certificateBytes(job: TaxJob, receipt: TaxReceipt): Promise<Uint8Array> {
  if (!receipt.data || typeof receipt.data !== 'object' || Array.isArray(receipt.data)) throw certificateError();
  const file = receipt.data as unknown as TaxCertificateFile;
  if (typeof file.byteLength === 'number' && file.byteLength > MAX_CERTIFICATE_BYTES
    || typeof file.base64 === 'string' && file.base64.length > 4 * Math.ceil(MAX_CERTIFICATE_BYTES / 3)) {
    throw new Error('完税证明超过本应用自动归档的 1 MiB 单文件限额，未同步。请从官方渠道获取原件并核对后手工关联；超限不代表没有凭证。');
  }
  const startDate = requestDate(job.payload.skssqq), endDate = requestDate(job.payload.skssqz);
  if (job.provider !== 'qixiangyun' || job.taxKind !== 'pit_business_a' || job.attempts !== 1
    || job.payment.status !== 'paid' || !Number.isSafeInteger(job.payment.paidMinor) || (job.payment.paidMinor ?? 0) <= 0
    || job.payment.paidMinor !== job.expectedTaxMinor
    || !job.receipts.some(item => item.kind === 'declaration') || !job.receipts.some(item => item.kind === 'payment')
    || receipt.source !== 'provider' || file.source !== 'provider' || file.provider !== 'qixiangyun'
    || file.operation !== 'pitTaxCertificate' || receipt.data.sourceEndpoint !== CERTIFICATE_ENDPOINT
    || file.jobId !== job.id || file.id !== receipt.id || file.requestId !== receipt.reference
    || typeof file.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(file.requestId)
    || file.periodVerification !== 'request_context_only'
    || !file.requestedPeriod || file.requestedPeriod.startDate !== startDate || file.requestedPeriod.endDate !== endDate
    || startDate > endDate || startDate.slice(0, 4) !== endDate.slice(0, 4)
    || file.mime !== 'application/pdf' || typeof file.name !== 'string' || file.name.length > 240
    || !/\.pdf$/i.test(file.name) || /[\\/\u0000-\u001f\u007f]/.test(file.name)
    || !Number.isSafeInteger(file.byteLength) || file.byteLength < 1 || file.byteLength > MAX_CERTIFICATE_BYTES
    || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)
    || typeof file.base64 !== 'string' || file.base64.length > 4 * Math.ceil(MAX_CERTIFICATE_BYTES / 3)) throw certificateError();
  let bytes: Uint8Array;
  try { bytes = fromBase64(file.base64); } catch { throw certificateError(); }
  if (bytes.byteLength !== file.byteLength || toBase64(bytes) !== file.base64 || await sha256(bytes) !== file.sha256) throw certificateError();
  // This is a bounded file-format check, not a verification of the PDF's text,
  // taxpayer, period, amount or digital signature. Preserve that distinction.
  const header = String.fromCharCode(...bytes.subarray(0, 9));
  const tail = String.fromCharCode(...bytes.subarray(Math.max(0, bytes.length - 1032)));
  if (!/^%PDF-(?:1\.[0-7]|2\.0)(?:\r|\n)/.test(header) || !/(?:\r\n|\r|\n)%%EOF[\t\n\f\r ]{0,1024}$/.test(tail)) throw certificateError();
  return bytes;
}

/**
 * Import verified gateway evidence through the normal content-addressed blob
 * store. Stage every attachment and tax action before writing any bytes, then
 * write originals before the single compare-and-swap document save. A failed
 * import can leave unreferenced blobs, but never a saved reference to a missing
 * original. This function neither submits a return nor changes a gateway job.
 */
export async function syncTaxJobToBook(id: string, dependencies: TaxBookSyncDependencies): Promise<void> {
  const workspace = dependencies.currentWorkspace(), before = workspace.document;
  const snapshot = captureWorkspace(workspace.key, before);
  const assertCurrent = () => {
    const current = dependencies.currentWorkspace();
    try { assertWorkspaceUnchanged(snapshot, current.key, current.document); }
    catch { throw new Error('账套身份或版本已变化，本次税务回执未同步。请在目标账套刷新后重试。'); }
  };
  const job = structuredClone(await dependencies.getJob(id));
  assertCurrent();
  if (job.id !== id || before.demo || job.environment !== 'production' || job.sourceBookId !== before.id || job.taxpayerId !== before.profile.creditCode.toUpperCase()) throw new Error('只有当前真实账套对应的生产申报回执可以同步。');
  for (const receipt of job.receipts.filter(item => item.kind === 'official_evidence')) {
    const bytes = new TextEncoder().encode(canonicalEvidenceJson(receipt.data));
    if (bytes.length > MAX_ATTACHMENT_BYTES || await sha256(bytes) !== receipt.sha256) throw new Error('独立官方证明的完整性校验失败，未同步任何账务记录。');
    const original = receipt.data.evidence as TaxEvidenceFile | undefined;
    if (!original || typeof original.base64 !== 'string' || original.base64.length > 8_400_000) throw new Error('独立官方证明原件缺失或超限，未同步。');
    let originalBytes: Uint8Array;
    try { originalBytes = fromBase64(original.base64); }
    catch { throw new Error('独立官方证明原件编码校验失败，未同步。'); }
    if (!originalBytes.length || originalBytes.length > 6_000_000 || toBase64(originalBytes) !== original.base64 || await sha256(originalBytes) !== original.sha256) throw new Error('独立官方证明原件摘要校验失败，未同步。');
  }
  const evidenceIssues = taxOfficialEvidenceIssues(job);
  if (evidenceIssues.length) throw new Error(`新增官方证明仍需核实，本次未更新账套。${evidenceIssues.join(' ')}`);
  const existing = before.apiTaxRecords?.find(record => record.jobId === job.id);
  if (existing && (existing.taxKind !== job.taxKind || existing.period !== job.period || existing.sourceFilingId !== job.sourceFilingId
    || existing.sourceFinancialRevision !== job.financialRevision || existing.taxpayerId !== job.taxpayerId || existing.sourceBookId !== job.sourceBookId)) {
    throw new Error('网关任务与已保存税种记录的主体、期间或来源版本不一致，未同步。请核对原任务后重试。');
  }
  const cancelled = job.feedback?.outcome === 'cancelled';
  if (!(cancelled ? ['cancelled', 'archived'] : ['succeeded', 'payment_due', 'paid', 'archived']).includes(job.status) || !job.externalReference) throw new Error('尚未取得有效官方结果和真实外部编号，不能登记到账本。');
  if (!cancelled && job.payment.status === 'paid' && job.payment.paidMinor !== job.expectedTaxMinor) throw new Error('实际缴款与原申报本金不同，请核实补缴、滞纳金和罚款，拆分税款本金后再登记，不能全部作为预缴抵扣。');
  let next = before;
  const receipts: string[] = [], payments: string[] = [], cancellations: string[] = [];
  const blobs = new Map<string, Uint8Array>();
  const certificateHashes = new Set<string>();
  let certificateCount = 0, certificateTotal = 0;
  const append = async (bytes: Uint8Array, name: string, mime: string, expectedHash?: string): Promise<string> => {
    if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('税务凭证必须是 25 MB 以内的非空文件。');
    const hash = await sha256(bytes);
    if (expectedHash && hash !== expectedHash) throw new Error('税务凭证原件摘要校验失败，未更新账本。');
    // Include existing blobs so a verified re-sync repairs missing originals.
    blobs.set(hash, bytes);
    const existing = next.attachments.find(item => item.sha256 === hash);
    if (existing) {
      if (existing.size !== bytes.length) throw new Error('现有附件大小与原件不一致，请先核对账套备份后重试。');
      return existing.id;
    }
    const attachment: Attachment = { id: crypto.randomUUID(), name: name.replace(/[\\/]/g, '_'), mime, size: bytes.length, sha256: hash, storageKey: hash, createdAt: new Date().toISOString() };
    next = applyAction(next, { type: 'add_attachment', attachment });
    return attachment.id;
  };
  for (const receipt of job.receipts) {
    if (!['declaration', 'payment', 'cancellation', 'tax_certificate'].includes(receipt.kind)) continue;
    const bytes = new TextEncoder().encode(canonicalEvidenceJson(receipt.data));
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('回执超过单文件限制，请拆分保存官方原件。');
    const hash = await sha256(bytes);
    if (hash !== receipt.sha256) throw new Error('网关回执完整性校验失败，未同步任何账务记录。');
    if (receipt.kind === 'tax_certificate') {
      const original = receipt.data as unknown as TaxCertificateFile;
      const pdf = await certificateBytes(job, receipt);
      certificateCount++; certificateTotal += pdf.byteLength;
      // These are the task-store limits, not the per-request response limits.
      if (certificateCount > 8 || certificateTotal > 4 * 1024 * 1024) throw new Error('完税证明超过本应用单任务归档限额，未同步。请从官方渠道获取原件并核对后手工关联。');
      if (certificateHashes.has(original.sha256)) continue;
      certificateHashes.add(original.sha256);
      payments.push(await append(pdf, original.name, original.mime, original.sha256));
      // The JSON retains endpoint, query requestId and request-only period
      // binding. Its identifier is never used as a return or bank reference.
      payments.push(await append(bytes, `OpsDeck-${job.taxKind}-${job.period}-tax_certificate-${hash.slice(0, 8)}.json`, 'application/json', receipt.sha256));
      continue;
    }
    const ids = receipt.kind === 'declaration' ? receipts : receipt.kind === 'payment' ? payments : cancellations;
    const original = receipt.data.evidence as TaxEvidenceFile | undefined;
    if (receipt.source === 'official_manual' && original) ids.push(await append(fromBase64(original.base64), original.name, original.mime, original.sha256));
    ids.push(await append(bytes, `OpsDeck-${job.taxKind}-${job.period}-${receipt.kind}-${hash.slice(0, 8)}.json`, 'application/json', receipt.sha256));
  }
  if (cancelled) {
    if (job.payment.status === 'paid' && existing?.paymentStatus !== 'paid') {
      // Preserve a proven original payment before recording later cancellation.
      const originalDeclaration = job.receipts.filter(receipt => receipt.kind === 'declaration').at(-1);
      if (!originalDeclaration?.reference || job.payment.paidMinor !== job.expectedTaxMinor) throw new Error('原申报及实缴本金尚未核实，不能由作废凭证补造原付款事实。请先核对原申报和缴款原件。');
      next = applyAction(next, { type: 'record_api_tax_result', record: {
        jobId: job.id, environment: 'production', taxpayerId: job.taxpayerId, taxKind: job.taxKind, period: job.period,
        sourceBookId: job.sourceBookId, sourceFilingId: job.sourceFilingId, sourceFinancialRevision: job.financialRevision,
        status: 'paid', paymentStatus: 'paid', resultSource: originalDeclaration.source, externalReference: originalDeclaration.reference,
        paidMinor: job.payment.paidMinor, paymentReference: job.payment.reference,
        receiptAttachmentIds: [...new Set(receipts)], paymentAttachmentIds: [...new Set(payments)],
      } });
    } else if (existing && certificateHashes.size) {
      // A certificate obtained before cancellation remains historical evidence.
      // Append it using the saved payment facts, never the cancellation's ID.
      if (existing.paymentStatus !== 'paid' || existing.paidMinor !== job.payment.paidMinor) throw new Error('已保存实缴与完税证明所属任务的实缴金额不一致，未追加原件。请先核对原缴款事实后重试。');
      next = applyAction(next, { type: 'record_api_tax_result', record: {
        jobId: existing.jobId, environment: existing.environment, taxpayerId: existing.taxpayerId, taxKind: existing.taxKind, period: existing.period,
        sourceBookId: existing.sourceBookId, sourceFilingId: existing.sourceFilingId, sourceFinancialRevision: existing.sourceFinancialRevision,
        status: existing.status, paymentStatus: existing.paymentStatus, resultSource: existing.resultSource, externalReference: existing.externalReference,
        paidMinor: existing.paidMinor, paymentReference: existing.paymentReference,
        receiptAttachmentIds: existing.receiptAttachmentIds, paymentAttachmentIds: [...new Set([...existing.paymentAttachmentIds, ...payments])],
      } });
    }
    next = applyAction(next, { type: 'record_api_tax_cancellation', jobId: job.id, reference: job.externalReference, attachmentIds: [...new Set(cancellations)], reason: job.feedback?.message || '已根据真实官方作废凭证核验。' });
  } else {
    next = applyAction(next, { type: 'record_api_tax_result', record: {
      jobId: job.id, environment: 'production', taxpayerId: job.taxpayerId, taxKind: job.taxKind, period: job.period,
      sourceBookId: job.sourceBookId, sourceFilingId: job.sourceFilingId, sourceFinancialRevision: job.financialRevision,
      status: job.status as 'succeeded' | 'payment_due' | 'paid' | 'archived', paymentStatus: job.payment.status,
      resultSource: job.feedback?.source ?? 'provider', externalReference: job.externalReference,
      paidMinor: job.payment.paidMinor, paymentReference: job.payment.reference,
      receiptAttachmentIds: [...new Set(receipts)], paymentAttachmentIds: [...new Set(payments)],
    } });
  }
  next = { ...next, revision: before.revision + 1 };
  validateState(next);
  assertCurrent();
  for (const [hash, bytes] of blobs) {
    try { await dependencies.putBlob(hash, bytes); }
    catch (error) { throw new Error(`税务原件保存失败，本次未同步到账套。请检查本机存储后重试。${error instanceof Error ? ` ${error.message}` : ''}`); }
    assertCurrent();
  }
  // App's existing persist performs the cross-window compare-and-swap and
  // publishes only after success. No evidence state is published before here.
  try { await dependencies.persist(next, before.revision); }
  catch (error) { throw new Error(`${error instanceof Error ? error.message : '账套保存失败。'} 请刷新账套后重试同步；不会重新申报或缴款。`); }
}
