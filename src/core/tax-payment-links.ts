import { activeFilingEvidence, resolveFilingEvidence } from './filing-evidence';
import type { FilingPaymentEvidence, PlatformState, Transaction } from './types';

interface PaymentOriginal { paymentReference: string; paymentAttachmentIds: string[]; }
export function paymentOriginalHashes(state: PlatformState, ids: string[]): Set<string> {
  return new Set(ids.map(id => state.attachments.find(item => item.id === id)?.sha256).filter((hash): hash is string => !!hash));
}
/** A certificate number is not assumed to be a payment number. Shared originals also establish identity. */
export function evidenceMatchesPayment(state: PlatformState, evidence: FilingPaymentEvidence, original: PaymentOriginal): boolean {
  if (evidence.referenceType === 'payment_number' && evidence.reference.trim() && evidence.reference.trim() === original.paymentReference.trim()) return true;
  const hashes = paymentOriginalHashes(state, original.paymentAttachmentIds);
  return [...paymentOriginalHashes(state, evidence.attachmentIds)].some(hash => hashes.has(hash));
}
export function evidencePaymentForTransaction(state: PlatformState, transaction: Transaction) {
  const result = transaction.filingEvidenceId ? resolveFilingEvidence(state, transaction.filingEvidenceId) : undefined;
  return result?.evidence.kind === 'payment' ? { filing: result.filing, evidence: result.evidence } : undefined;
}
export function transactionBooksEvidence(state: PlatformState, transaction: Transaction, evidence: FilingPaymentEvidence): boolean {
  if (evidencePaymentForTransaction(state, transaction)?.evidence.id === evidence.id) return true;
  const original = transaction.apiJobId ? state.apiTaxRecords?.find(item => item.jobId === transaction.apiJobId)
    : transaction.filingId ? state.filings.find(item => item.id === transaction.filingId) : undefined;
  return !!original && evidenceMatchesPayment(state, evidence, original);
}
export function activeBankPaymentEvidence(state: PlatformState) {
  return state.filings.flatMap(filing => activeFilingEvidence(filing)
    .filter((evidence): evidence is FilingPaymentEvidence => evidence.kind === 'payment' && evidence.scopeConfirmed
      && evidence.principalMinor !== null && evidence.principalMinor === evidence.paidMinor)
    .map(evidence => ({ filing, evidence })));
}
