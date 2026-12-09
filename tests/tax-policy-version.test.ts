import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyState, applyAction, calculateTax, calculateAnnualPit } from '../src/core/index';
import type { PlatformState, PlatformAction } from '../src/core/types';
const NOW = '2028-01-09T03:00:00.000Z';
function action(state: PlatformState, input: PlatformAction) { return applyAction(state, input, { at: NOW }); }
function taxedState(year: number, period: string) {
  let state = action(createEmptyState({ at: NOW }), { type: 'save_profile', profile: { name: '表版测试主体', creditCode: '000000000000000000', operatorName: '测试', accountingStart: `${year}-01`, registrationDate: `${year}-01-01`, taxPeriod: period.includes('Q') ? 'quarterly' : 'monthly', collectionMethod: 'accounting', taxIdentityConfirmed: true, taxAdjustmentYear: year, ownerDeductionElection: 'comprehensive', deductionsConfirmed: true } });
  const date = `${year}-${period.includes('Q') ? '11' : period.slice(5)}-05`;
  state = action(state, { type: 'save_invoice', invoice: { number: `TEST-FORM-${period}`, date, direction: 'sales', counterparty: '纯测试客户', netMinor: 40_000_000, taxMinor: 400_000, grossMinor: 40_400_000, taxTreatment: 'standard_1' } });
  state = action(state, { type: 'confirm_invoice', id: state.invoices[0].id });
  state = action(state, { type: 'generate_vouchers', period: date.slice(0, 7) });
  for (const voucher of state.vouchers) { state = action(state, { type: 'review_voucher', id: voucher.id }); state = action(state, { type: 'post_voucher', id: voucher.id }); }
  return state;
}

test('December publication does not prematurely apply 2027 VAT forms to 2026 Q4', () => {
  const result = calculateTax(taxedState(2026, '2026-Q4'), '2026-Q4');
  assert.equal(result.vatMinor, 400_000);
  assert(result.warnings.some(item => item.code === 'VAT_FORM_2026_6'));
  assert(!result.warnings.some(item => item.code === 'VAT_FORM_VERSION_2027'));
  const current = result.sources.find(item => item.id === 'vat-form-2026-6');
  const upcoming = result.sources.find(item => item.id === 'vat-form-2027-24');
  assert.equal(current?.effectiveFrom, '2026-02-01'); assert.equal(upcoming?.effectiveFrom, '2027-01-01');
});

test('2027 amount calculation remains available but explicitly requires upgraded official form mapping', () => {
  const result = calculateTax(taxedState(2027, '2027-01'), '2027-01');
  assert.equal(result.vatMinor, 400_000);
  assert(result.warnings.some(item => item.code === 'VAT_FORM_VERSION_2027' && item.severity === 'warning'));
  assert(!result.warnings.some(item => item.code === 'VAT_FORM_2026_6'));
  assert(!result.blockers.some(item => item.code === 'POLICY_OUT_OF_RANGE'));
});

test('business-income annual settlement does not inherit VAT form warnings or VAT sources', () => {
  const result = calculateAnnualPit(taxedState(2027, '2027-01'), '2027');
  assert(!result.warnings.some(item => item.code.startsWith('VAT_FORM')));
  assert(!result.sources.some(item => item.id.startsWith('vat-form')));
});
