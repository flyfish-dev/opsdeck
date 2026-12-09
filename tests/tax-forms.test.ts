import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyState, applyAction, calculateTax, validateState } from '../src/core/index';
import type { PlatformAction, PlatformState, BusinessProfile } from '../src/core/types';
import { bookContext, validateVatPayload, validatePitPayload, validatePitIdentity, fillPitTemplate, pitRange } from '../server/forms.mjs';

// Schema fixtures are independently constructed from the public provider docs:
// VAT: https://s.apifox.cn/apidoc/docs-site/2393904/doc-2220643
// PIT: api-286566700, api-286566702 and doc-9648182 in the same official docs.
// This is not a downloaded taxpayer initialization or proof of live integration.
const AT = '2026-12-09T03:00:00.000Z', PERIOD = '2026-11';
const TAXPAYER = '000000000000000000', NAME = '税表映射测试主体';
const PERSON = { xm: '测试经营者', zzlx: '居民身份证', zzhm: 'TEST-OPERATOR-ONLY' };
const CONFIG = { taxpayerId: TAXPAYER, taxpayerName: NAME, tenantId: 'TEST-AGG-ORG', orgId: 'TEST-ORG-ID', accountId: 'TEST-ACCOUNT',
  pitDeductionElection: 'comprehensive', pitDeductionCode: '2' };
const FILING_MONTH = { year: 2026, period: 12 };
const yuan = (minor: number) => (minor / 100).toFixed(2);
function act(book: PlatformState, action: PlatformAction, at = AT) { return applyAction(book, action, { at, actor: '测试操作员' }); }
function post(book: PlatformState, period: string, at = AT) {
  book = act(book, { type: 'generate_vouchers', period }, at);
  for (const v of book.vouchers.filter(v => v.status === 'draft')) {
    book = act(book, { type: 'review_voucher', id: v.id }, at);
    book = act(book, { type: 'post_voucher', id: v.id }, at);
  }
  return book;
}
function ledger(options: { profile?: Partial<BusinessProfile>; period?: string; at?: string; sales?: { date: string; net: number; red?: boolean }[] } = {}) {
  const at = options.at || AT, period = options.period || PERIOD;
  let book = act(createEmptyState({ at }), { type: 'save_profile', profile: {
    name: NAME, creditCode: TAXPAYER, operatorName: PERSON.xm, registrationDate: '2025-01-01', accountingStart: `${period.slice(0, 4)}-01`,
    taxPeriod: 'monthly', collectionMethod: 'accounting', taxIdentityConfirmed: true,
    ownerDeductionElection: 'comprehensive', deductionsConfirmed: true, taxAdjustmentYear: Number(period.slice(0, 4)), ...options.profile,
  } }, at);
  for (const item of options.sales || []) {
    const tax = item.net / 100; assert.ok(Number.isInteger(tax));
    book = act(book, { type: 'save_invoice', invoice: { number: `TEST-${book.invoices.length + 1}`, date: item.date, direction: 'sales',
      counterparty: '测试客户', netMinor: item.net, taxMinor: tax, grossMinor: item.net + tax,
      ...(item.red ? { redOf: book.invoices[0].id } : {}) } }, at);
    book = act(book, { type: 'confirm_invoice', id: book.invoices.at(-1)!.id }, at);
  }
  const periods = [...new Set([...(options.sales || []).map(item => item.date.slice(0, 7)), period])].sort();
  for (const current of periods) {
    book = post(book, current, at);
    if (calculateTax(book, current).adjustmentRequired) {
      book = act(book, { type: 'generate_tax_adjustment', period: current }, at); book = post(book, current, at);
    }
  }
  assert.equal(calculateTax(book, period).eligible, true);
  book = act(book, { type: 'generate_filing', period }, at);
  book = act(book, { type: 'review_filing', id: book.filings.at(-1)!.id }, at);
  validateState(book); return book;
}
function context(book = ledger(), taxKind = 'vat_small', at = AT) {
  return bookContext({ book, filingId: book.filings.at(-1)!.id, taxKind }, CONFIG, new Date(at));
}
function zeroColumn(column: string): Record<string, string> {
  return { ewblxh: column,
    yzzzsbhsxse: '0.00', swjgdkdzzszyfpbhsxse: '0.00', skqjkjdptfpbhsxse: '0.00',
    xsczbdcbhsxse: '0.00', swjgdkdzzszyfpbhsxse1: '0.00', skqjkjdptfpbhsxse2: '0.00',
    xssygdysgdzcbhsxse: '0.00', skqjkjdptfpbhsxse1: '0.00', msxse: '0.00', xwqymsxse: '0.00', wdqzdxse: '0.00', qtmsxse: '0.00',
    ckmsxse: '0.00', skqjkjdptfpxse1: '0.00', hdxse: '0.00', bqynse: '0.00', hdynse: '0.00', bqynsejze: '0.00',
    bqmse: '0.00', xwqymse: '0.00', wdqzdmse: '0.00', ynsehj: '0.00', bqyjse1: '0.00', bqybtse: '0.00',
    bqybtsecjs: '0.00', bqybtsejyfj: '0.00', bqybtsedfjyfj: '0.00', ...(column === '2' ? { bdcxse: '0.00' } : {}),
  };
}
function surcharge(zsxmDm: string, zsxmMc: string, zspmDm: string, sl1: string) {
  return { zsxmDm, zsxmMc, zspmDm, sl1, xgmzzs: '0.00', zzsxejmje: '0.00', bqynsfe: '0.00',
    jmxzDm: '', jmxzdmMc: '', swsxDm: '', swsxMc: '', jme: '0.00', phjzbl: '50.00', phjmse: '0.00', bqyjse: '0.00', bqybtse: '0.00' };
}
function zeroVatData(): any {
  return {
    zzssyyxgmnsr: {
      sbbhead: { nsrmc: NAME, nsrsbh: TAXPAYER, sbrq1: '2026-12-09', sbsxDm1: '11', skssqq: '2026-11-01', skssqz: '2026-11-30' },
      slxxForm: { blrysfzjhm: 'TEST-HANDLER-ONLY', blrysfzjlxDm: '201', bsrlxdh: '00000000000', bsrxm: '测试办税人',
        cwfzrxm: '测试财务负责人', fddbrxm: PERSON.xm, jbrxm: '测试经办人', sfzxsb: 'N', slswjgDm: 'TEST-TAX-OFFICE', dlrmc: '' },
      zzsxgmGrid: { zzsxgmGridlb: ['1', '2', '3', '4'].map(zeroColumn) },
    },
    zzsxgmflzl: { flzlForm: { qcye: '0.00', bqfse: '0.00', bqkce: '0.00', qmye: '0.00',
      ysfwxsqbhssr: '0.00', ysfwxsbqkce: '0.00', ysfwxshsxse: '0.00', ysfwxsbhsxse: '0.00',
      qcye5: '0.00', bqfse5: '0.00', bqkce5: '0.00', qmye5: '0.00',
      ysfwxsqbhssr5: '0.00', ysfwxsbqkce5: '0.00', ysfwxshsxse5: '0.00', ysfwxsbhsxse5: '0.00' } },
    fjssbb: {
      fjsnsrxxForm: { nsrmc: NAME, nsrsbh: TAXPAYER, sbrq1: '2026-12-09', skssqq: '2026-11-01', skssqz: '2026-11-30', bchssqq: '', bchssqz: '' },
      sbxxGrid: { sbxxGridlbVO: [surcharge('10109', '城市维护建设税', '101090101', '0.07'),
        surcharge('30203', '教育费附加', '302030100', '0.03'), surcharge('30216', '地方教育附加', '301260100', '0.02')] },
      hj: { bqynsehj: '0.00', bqjmsehj: '0.00', phjmsehj: '0.00', bqyjsehj: '0.00', bqybsehj: '0.00' },
    },
    zzsjmssbmxb: {
      zzsjmssbmxbjsxmGrid: { zzsjmssbmxbjsxmGridlbVO: [{ ewbhxh: '1', hmc: '合计', jmxzDm: '', swsxDm: '',
        qcye: '0.00', bqfse: '0.00', bqydjse: '0.00', bqsjdjse: '0.00', qmye: '0.00', jmbhmc: '' }] },
      zzsjmssbmxbmsxmGrid: { zzsjmssbmxbmsxmGridlbVO: ['合计', '出口免税', '其中：跨境服务'].map((hmc, index) => ({
        ewbhxh: String(index + 1), hmc, jmxzDm: '', swsxDm: '', mzzzsxmxse: '0.00', bqsjkcje: '0.00',
        kchmsxse: '0.00', msxsedyjxse: '0.00', mse: '0.00',
      })) },
    },
  };
}
function vatFixture(book = ledger()) {
  const initial = zeroVatData();
  const payload: any = { orgId: CONFIG.orgId, ...FILING_MONTH, isDirectDeclare: true, xgmData: structuredClone(initial) };
  const ctx = context(book);
  return { initial, payload, ctx, validate: () => validateVatPayload(payload, ctx, CONFIG, initial, FILING_MONTH) };
}
function pitFixture(book = ledger()) {
  const ctx = context(book, 'pit_business_a'), c = ctx.calculation;
  const identity: any = { zsfs: '查账征收', kyrq: book.profile.registrationDate.replaceAll('-', ''), tzzxxlb: [{ ...PERSON }] };
  const payload: any = { aggOrgId: CONFIG.tenantId, accountId: CONFIG.accountId, skssqq: '20260101', skssqz: c.endDate.replaceAll('-', ''),
    yjns: { sfrysb: '0', rylb: [], yjnssb: { zsfs: '1', srze: yuan(c.ytdRevenueMinor), cbfy: yuan(c.ytdExpenseMinor), mbyqndks: '0.00',
      tzzxxlb: [{ ...PERSON, fpbl: '1', sfjcfy: '2', tzzjcfy: yuan(c.ownerDeductionMinor), ynssde: yuan(c.taxableIncomeMinor), ybtse: yuan(c.pitDueMinor),
        jbylaobx: '0.00', jbylbx: '0.00', sybx: '0.00', zfgjj: '0.00', syjkbx: '0.00', syylbx: '0.00', qtkc: '0.00', zykcdjze: '0.00' }] } } };
  return { ctx, identity, payload, row: payload.yjns.yjnssb.tzzxxlb[0], table: payload.yjns.yjnssb,
    validate: () => validatePitPayload(payload, ctx, identity, CONFIG) };
}

test('VAT accepts a fully initialized zero-sales fixture with four columns and all zero annexes without mutating inputs', () => {
  const f = vatFixture(), original = JSON.stringify({ payload: f.payload, initial: f.initial });
  const result = f.validate();
  assert.deepEqual(result, f.payload); assert.notEqual(result, f.payload);
  assert.equal(JSON.stringify({ payload: f.payload, initial: f.initial }), original);
  assert.equal(result.xgmData.fjssbb.sbxxGrid.sbxxGridlbVO[0].sl1, '0.07', 'tax rates are not financial amounts to zero');
  assert.equal(result.xgmData.fjssbb.sbxxGrid.sbxxGridlbVO[0].phjzbl, '50.00');
  assert.doesNotThrow(() => validateVatPayload(f.payload, f.ctx, CONFIG, { xgmData: f.initial }, FILING_MONTH));
});

test('VAT requires every current and YTD column, declared amounts and actual handling identity', () => {
  for (const mutation of [
    (f: any) => f.payload.xgmData.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb.pop(),
    (f: any) => { f.payload.xgmData.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb[3].ewblxh = '3'; },
    (f: any) => { delete f.payload.xgmData.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb[0].yzzzsbhsxse; },
    (f: any) => { delete f.payload.xgmData.zzssyyxgmnsr.slxxForm.blrysfzjhm; },
  ]) { const f = vatFixture(); mutation(f); assert.throws(f.validate); }
});

test('VAT initialization itself must contain the complete four-column shape, including current-period fields', () => {
  for (const mutation of [
    (f: any) => { f.initial.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb = f.initial.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb.slice(2); },
    (f: any) => { delete f.initial.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb[0].yzzzsbhsxse; },
  ]) { const f = vatFixture(); mutation(f); assert.throws(f.validate, 'partial initialization cannot be repaired by an imported full payload'); }
  const f = vatFixture();
  assert.throws(() => validateVatPayload(f.payload, f.ctx, CONFIG, {}, FILING_MONTH), { code: 'INIT_SCHEMA_UNKNOWN' });
});

test('VAT nonzero current/YTD initialization cannot be silently cleared to obtain a zero return', () => {
  for (const column of [0, 1, 2, 3]) {
    const f = vatFixture(); f.initial.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb[column].yzzzsbhsxse = '1.00';
    assert.throws(f.validate);
  }
});

test('VAT rejects nonzero immovable-property, special-invoice and surcharge amounts in every main column', () => {
  for (const field of ['xsczbdcbhsxse', 'swjgdkdzzszyfpbhsxse1', 'skqjkjdptfpbhsxse2', 'skqjkjdptfpbhsxse1',
    'skqjkjdptfpxse1', 'bqybtsecjs', 'bqybtsejyfj', 'bqybtsedfjyfj', 'bdcxse']) {
    const f = vatFixture(); f.payload.xgmData.zzssyyxgmnsr.zzsxgmGrid.zzsxgmGridlb[1][field] = '0.01';
    assert.throws(f.validate);
  }
});

test('VAT decimal annex balances, deductible sales and relief amounts must remain zero in both source and payload', () => {
  for (const target of ['initial', 'payload']) for (const mutation of [
    (data: any) => { data.zzsxgmflzl.flzlForm.qcye = '1.00'; },
    (data: any) => { data.zzsxgmflzl.flzlForm.qmye5 = '1.00'; },
    (data: any) => { data.zzsjmssbmxb.zzsjmssbmxbjsxmGrid.zzsjmssbmxbjsxmGridlbVO[0].bqsjdjse = '1.00'; },
    (data: any) => { data.zzsjmssbmxb.zzsjmssbmxbmsxmGrid.zzsjmssbmxbmsxmGridlbVO[0].mzzzsxmxse = '1.00'; },
  ]) { const f = vatFixture(); mutation(target === 'initial' ? f.initial : f.payload.xgmData); assert.throws(f.validate); }
});

test('VAT cannot bypass zero-annex validation by encoding a nonzero amount as an integer or JSON number', () => {
  for (const value of [1, '1', '1.00']) for (const target of ['initial', 'payload']) for (const mutate of [
    (data: any) => { data.zzsxgmflzl.flzlForm.qcye5 = value; },
    (data: any) => { data.fjssbb.sbxxGrid.sbxxGridlbVO[0].bqynsfe = value; },
    (data: any) => { data.fjssbb.hj.phjmsehj = value; },
  ]) { const f = vatFixture(); mutate(target === 'initial' ? f.initial : f.payload.xgmData); assert.throws(f.validate, `nonzero ${target} annex amount ${JSON.stringify(value)}`); }
});

test('VAT rejects unsupported additional forms and cannot hide one by removing it from the imported payload', () => {
  const submitted = vatFixture(); submitted.payload.xgmData.dqdesbb = { dqdesbbGrid: [] };
  assert.throws(submitted.validate, { code: 'VAT_UNSUPPORTED_SUBFORM' });
  const initialized = vatFixture(); initialized.initial.dqdesbb = { dqdesbbGrid: [] };
  assert.throws(initialized.validate, 'an unadapted initialized fixed-quota form must not silently disappear');
  const operation = vatFixture(); operation.payload.payment = { enabled: true };
  assert.throws(operation.validate, { code: 'EXTRA_OPERATION' });
});

test('VAT requires valid mandatory filing dates in main and surcharge headers', () => {
  for (const section of ['zzssyyxgmnsr', 'fjssbb']) for (const date of [undefined, '2026-13-01', '2026-11-31']) {
    const f = vatFixture(), header = section === 'zzssyyxgmnsr' ? 'sbbhead' : 'fjsnsrxxForm';
    if (date === undefined) delete f.payload.xgmData[section][header].sbrq1;
    else f.payload.xgmData[section][header].sbrq1 = date;
    assert.throws(f.validate, `mandatory filing date: ${section} ${date}`);
  }
});

test('VAT initialization must belong to the same taxpayer and tax period as the reviewed payload', () => {
  for (const mutation of [
    (data: any) => { data.zzssyyxgmnsr.sbbhead.nsrsbh = 'ANOTHER-TAXPAYER'; },
    (data: any) => { data.zzssyyxgmnsr.sbbhead.skssqz = '2026-10-31'; },
    (data: any) => { data.fjssbb.fjsnsrxxForm.nsrsbh = 'ANOTHER-TAXPAYER'; },
  ]) { const f = vatFixture(); mutation(f.initial); assert.throws(f.validate, 'provider initialization identity cannot be inferred from imported fields'); }
});

test('VAT surcharge items, recognized rates and required tax-item codes cannot be omitted or overwritten', () => {
  for (const mutation of [
    (f: any) => { f.payload.xgmData.fjssbb.sbxxGrid.sbxxGridlbVO.pop(); },
    (f: any) => { f.payload.xgmData.fjssbb.sbxxGrid.sbxxGridlbVO[0].sl1 = '0.05'; },
    (f: any) => { f.payload.xgmData.fjssbb.sbxxGrid.sbxxGridlbVO[0].zsxmDm = 'UNRECOGNIZED'; },
    (f: any) => { delete f.initial.fjssbb; },
  ]) { const f = vatFixture(); mutation(f); assert.throws(f.validate); }
  for (const field of ['sl1', 'zspmDm']) {
    const f = vatFixture(); delete f.initial.fjssbb.sbxxGrid.sbxxGridlbVO[0][field]; delete f.payload.xgmData.fjssbb.sbxxGrid.sbxxGridlbVO[0][field];
    assert.throws(f.validate, `missing mandatory surcharge field ${field} in both documents is not a match`);
  }
});

test('VAT cannot submit nonzero annual revenue even when the selected month has no sales', () => {
  const book = ledger({ sales: [{ date: '2026-10-05', net: 100000 }] }), f = vatFixture(book);
  assert.equal(f.ctx.calculation.salesMinor, 0); assert.equal(f.ctx.calculation.ytdRevenueMinor, 101000);
  assert.throws(f.validate, { code: 'VAT_NONZERO_REQUIRES_INTEGRATION' });
});

test('fully offsetting blue and red invoices are not treated as a year with no sales', () => {
  const book = ledger({ sales: [{ date: '2026-11-05', net: 100000 }, { date: '2026-11-06', net: 100000, red: true }] }), f = vatFixture(book);
  assert.equal(f.ctx.calculation.salesMinor, 0); assert.equal(f.ctx.calculation.ytdRevenueMinor, 0);
  assert.ok(book.invoices.some(invoice => invoice.redOf));
  assert.throws(f.validate, { code: 'VAT_NONZERO_REQUIRES_INTEGRATION' });
});

test('VAT filing year/month and tax period are separate and dry-run upload flags are forbidden', () => {
  for (const change of [{ year: 2025 }, { period: 11 }, { period: 4 }, { orgId: CONFIG.tenantId }, { isDirectDeclare: false }]) {
    const f = vatFixture(); Object.assign(f.payload, change); assert.throws(f.validate);
  }
  const f = vatFixture(); f.payload.xgmData.zzssyyxgmnsr.sbbhead.skssqq = '2026-12-01'; assert.throws(f.validate);
});

test('2027 VAT forms cannot pass either the accounting context gate or direct old-form validation', () => {
  const at = '2027-02-09T03:00:00.000Z', book = ledger({ period: '2027-01', at });
  assert.throws(() => context(book, 'vat_small', at), { code: 'VAT_FORM_VERSION' });
  const c = context(book, 'pit_business_a', at), f = vatFixture();
  assert.throws(() => validateVatPayload({ ...f.payload, year: 2027, period: 2 }, c, CONFIG, f.initial, { year: 2027, period: 2 }), { code: 'VAT_FORM_VERSION' });
});

test('PIT approved template fill preserves inputs and maps cumulative ledger fields for the actual investor', () => {
  const f = pitFixture(ledger({ sales: [{ date: '2026-11-05', net: 100000 }] }));
  f.table.srze = '999.00'; f.table.cbfy = '222.00';
  const before = JSON.stringify(f.payload), filled = fillPitTemplate(f.ctx, f.payload, f.identity, CONFIG);
  assert.equal(JSON.stringify(f.payload), before);
  assert.equal(filled.skssqq, '20260101'); assert.equal(filled.skssqz, '20261130');
  assert.equal(filled.yjns.yjnssb.srze, 1010); assert.equal(filled.yjns.yjnssb.cbfy, 0);
  assert.equal(filled.yjns.yjnssb.tzzxxlb[0].ybtse, 25.25);
  assert.doesNotThrow(() => validatePitPayload(filled, f.ctx, f.identity, CONFIG));
});

test('PIT first-year non-month-start openings are blocked rather than guessed from the license date', () => {
  const f = pitFixture(ledger({ profile: { registrationDate: '2026-03-15', accountingStart: '2026-03' } }));
  assert.throws(() => pitRange(f.ctx), { code: 'FIRST_YEAR_PERIOD_REVIEW' });
  assert.throws(() => fillPitTemplate(f.ctx, f.payload, f.identity, CONFIG), { code: 'FIRST_YEAR_PERIOD_REVIEW' });
  const monthStart = pitFixture(ledger({ profile: { registrationDate: '2026-03-01', accountingStart: '2026-03' } }));
  assert.deepEqual(pitRange(monthStart.ctx), { skssqq: '20260301', skssqz: '20261130' });
  const old = pitFixture(ledger({ profile: { registrationDate: '2025-03-15' } }));
  assert.deepEqual(pitRange(old.ctx), { skssqq: '20260101', skssqz: '20261130' });
});

test('PIT cannot overwrite a reviewed prior-year-income levy template with actual-income levy code 1', () => {
  const f = pitFixture(); f.table.zsfs = '2'; const before = JSON.stringify(f.payload);
  assert.throws(() => fillPitTemplate(f.ctx, f.payload, f.identity, CONFIG), { code: 'FORM_MISMATCH' });
  assert.throws(f.validate, { code: 'FORM_MISMATCH' }); assert.equal(JSON.stringify(f.payload), before);
});

test('PIT deduction election and provider-reviewed code binding are both required and must agree with the ledger', () => {
  const f = pitFixture();
  for (const override of [{ pitDeductionElection: '' }, { pitDeductionCode: '' }, { pitDeductionCode: '3' }]) {
    assert.throws(() => validatePitPayload(f.payload, f.ctx, f.identity, { ...CONFIG, ...override }), { code: 'DEDUCTION_BINDING_REQUIRED' });
  }
  for (const override of [{ pitDeductionElection: 'business' }, { pitDeductionCode: '1' }]) {
    assert.throws(() => validatePitPayload(f.payload, f.ctx, f.identity, { ...CONFIG, ...override }), { code: 'FORM_MISMATCH' });
  }
  const business = pitFixture(ledger({ profile: { ownerDeductionElection: 'business' } }));
  business.row.sfjcfy = '1';
  const config = { ...CONFIG, pitDeductionElection: 'business', pitDeductionCode: '1' };
  const filled = fillPitTemplate(business.ctx, business.payload, business.identity, config);
  assert.equal(filled.yjns.yjnssb.tzzxxlb[0].tzzjcfy, 55000);
  assert.doesNotThrow(() => validatePitPayload(filled, business.ctx, business.identity, config));
});

test('PIT simplified template blocks additional deductions, losses and adjustment amounts instead of silently overwriting them', () => {
  for (const change of [(f: any) => { f.row.jbylbx = '1.00'; }, (f: any) => { f.table.mbyqndks = '1.00'; }]) {
    const f = pitFixture(); change(f);
    assert.throws(() => fillPitTemplate(f.ctx, f.payload, f.identity, CONFIG), { code: 'TEMPLATE_OTHER_DEDUCTIONS' });
  }
  const adjusted = pitFixture(ledger({ profile: { pitOtherDeductionMinor: 100 } }));
  assert.throws(() => fillPitTemplate(adjusted.ctx, adjusted.payload, adjusted.identity, CONFIG), { code: 'PIT_COMPLEX_ADJUSTMENTS' });
});

test('PIT full payload cannot hide an invalid negative deduction by netting it against another deduction', () => {
  const f = pitFixture(); f.row.jbylbx = '1.00'; f.row.sybx = '-1.00';
  assert.throws(f.validate, 'individual deduction fields must be nonnegative even when their sum matches the ledger');
});

test('PIT automatic scope rejects multiple live investors and multiple submitted investors independently', () => {
  const live = pitFixture(); live.identity.tzzxxlb.push({ ...PERSON, zzhm: 'SECOND-INVESTOR' });
  assert.throws(live.validate, { code: 'INVESTOR_SCOPE' });
  const payload = pitFixture(); payload.table.tzzxxlb.push({ ...payload.row, zzhm: 'SECOND-INVESTOR' });
  assert.throws(payload.validate, { code: 'INVESTOR_SCOPE' });
  assert.throws(() => fillPitTemplate(payload.ctx, payload.payload, payload.identity, CONFIG), { code: 'PIT_TEMPLATE_INVESTOR' });
});

test('PIT checks exact investor ID, name, document type and live opening date before accepting the payload', () => {
  for (const change of [{ zzhm: 'DIFFERENT-ID' }, { xm: '其他经营者' }, { zzlx: '护照' }]) {
    const f = pitFixture(); Object.assign(f.row, change);
    assert.throws(f.validate, { code: 'FORM_MISMATCH' });
    assert.throws(() => fillPitTemplate(f.ctx, f.payload, f.identity, CONFIG), { code: 'FORM_MISMATCH' });
  }
  const masked = pitFixture(); masked.identity.tzzxxlb[0].zzhm = '********';
  assert.throws(() => validatePitIdentity(masked.identity, masked.ctx), { code: 'INVESTOR_INCOMPLETE' });
  const differentDate = pitFixture(); differentDate.identity.kyrq = '20250102';
  assert.throws(differentDate.validate, { code: 'FORM_MISMATCH' });
});

test('PIT payload import cannot change cumulative period, tenant or include personnel reporting', () => {
  for (const change of [{ skssqq: '20261101' }, { aggOrgId: 'ANOTHER-ORG' }, { accountId: 'ANOTHER-ACCOUNT' }]) {
    const f = pitFixture(); Object.assign(f.payload, change); assert.throws(f.validate, { code: 'FORM_MISMATCH' });
  }
  const personnel = pitFixture(); personnel.payload.yjns.rylb = [{ ...PERSON }];
  assert.throws(personnel.validate, { code: 'PERSONNEL_REPORT_DISABLED' });
  const annual = pitFixture(); annual.payload.ndhj = {};
  assert.throws(annual.validate, { code: 'EXTRA_OPERATION' });
});
