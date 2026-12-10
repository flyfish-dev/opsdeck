import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDemoState, createEmptyState } from '../src/core';
import { assertEditUnchanged, captureProfileEdit, captureRecordEdit } from '../src/workspace/edit-snapshot';
import { attachmentRelations } from '../src/workspace/attachment-relations';

test('editing snapshots prevent stale forms from overwriting refreshed records', () => {
  for (const collection of ['contracts', 'invoices', 'transactions', 'vouchers'] as const) {
    const state = createDemoState(), original = state[collection][0];
    assert.ok(original, `${collection} fixture is present`);
    const snapshot = captureRecordEdit(collection, original);
    assert.doesNotThrow(() => assertEditUnchanged(state, snapshot));
    const reordered = Object.fromEntries(Object.entries(original).reverse());
    const same = { ...state, [collection]: [reordered, ...state[collection].slice(1)] };
    assert.doesNotThrow(() => assertEditUnchanged(same, snapshot), 'JSON key order is not an edit');
    const updated = { ...state, [collection]: [{ ...original, updatedAt: '2026-12-10T10:00:00.000Z' }, ...state[collection].slice(1)] };
    assert.throws(() => assertEditUnchanged(updated, snapshot), /这份资料已被更新/);
    const deleted = { ...state, [collection]: state[collection].slice(1) };
    assert.throws(() => assertEditUnchanged(deleted, snapshot), /本次未覆盖/);
    const otherRecordChanged = { ...state, revision: state.revision + 1, attachments: [] };
    assert.doesNotThrow(() => assertEditUnchanged(otherRecordChanged, snapshot), 'uploads or unrelated changes do not invalidate the edited record');
  }
  assert.equal(captureRecordEdit('invoices', { id: '' }), undefined, 'a new red-letter invoice is a new record');
});

test('profile updates use the profile displayed in the form as their concurrency guard', () => {
  const state = createEmptyState(), snapshot = captureProfileEdit(state.profile);
  assert.doesNotThrow(() => assertEditUnchanged(state, snapshot));
  assert.throws(() => assertEditUnchanged({ ...state, profile: { ...state.profile, taxPeriod: state.profile.taxPeriod === 'monthly' ? 'quarterly' : 'monthly' } }, snapshot), /本次未覆盖/);
});

test('document archive lists production tax receipts, cancellation and all refund evidence', () => {
  const state = createEmptyState();
  state.apiTaxRecords = [{
    jobId: 'test-job', environment: 'production', taxpayerId: 'test-taxpayer', taxKind: 'pit_business_a', period: '2026-Q3',
    sourceBookId: state.id, sourceFilingId: 'test-filing', sourceFinancialRevision: 1, status: 'paid', paymentStatus: 'paid',
    externalReference: 'test-declaration', paidMinor: 1000, paymentReference: 'test-payment', syncedAt: state.updatedAt,
    receiptAttachmentIds: ['declaration'], paymentAttachmentIds: ['payment'], cancellationAttachmentIds: ['cancellation'],
    refundAttachmentIds: ['latest-refund'], refunds: [
      { reference: 'refund-one', cumulativeMinor: 400, incrementMinor: 400, attachmentIds: ['earlier-refund'], reason: 'test', at: state.updatedAt },
      { reference: 'refund-two', cumulativeMinor: 1000, incrementMinor: 600, attachmentIds: ['latest-refund'], reason: 'test', at: state.updatedAt },
    ],
  }];
  for (const [id, label] of [['declaration', 'API 申报回执'], ['payment', 'API 缴款凭证'], ['cancellation', 'API 作废凭证'], ['latest-refund', 'API 退税凭证'], ['earlier-refund', 'API 退税凭证']]) {
    const relations = attachmentRelations(state, id);
    assert.equal(relations.length, 1);
    assert.ok(relations[0].startsWith(label));
    assert.ok(relations[0].includes('2026-Q3 · 经营所得预缴'));
  }
  assert.deepEqual(attachmentRelations(state, 'unrelated'), []);
});
