import type { TaxJob } from './types';

/** Existing paid facts may only acquire an independently evidenced cancellation. */
export function manualResolutionMode(job: TaxJob): 'result' | 'cancellation' | null {
  if (job.environment !== 'production' || job.attempts <= 0) return null;
  if (['unknown', 'processing', 'succeeded', 'payment_due'].includes(job.status)) return 'result';
  if (['paid', 'archived'].includes(job.status) && job.payment.status === 'paid' && job.feedback?.outcome !== 'cancelled') return 'cancellation';
  return null;
}
