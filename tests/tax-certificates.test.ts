import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parsePitTaxCertificates, PIT_CERTIFICATE_LIMITS, PIT_CERTIFICATE_ENDPOINT } from '../server/certificates.mjs';

// Synthetic fixtures follow the official completed-payment response, not a real
// taxpayer record or an assertion that live integration has been completed:
// https://s.apifox.cn/apidoc/docs-site/2393904/api-280656266
const PERSON = { xm: '测试经营者', zzlx: '居民身份证', zzhm: 'TEST-INVESTOR-ONLY' };
const PERIOD = { startDate: '2026-01-01', endDate: '2026-11-30' };

function context(): any {
  return { jobId: 'test-paid-pit-job', investor: { ...PERSON }, requestedPeriod: { ...PERIOD } };
}

/** A minimal, valid, one-page PDF with xref offsets calculated independently. */
function pdf(label = 'SYNTHETIC TEST CERTIFICATE', options: { version?: string; newline?: string; size?: number } = {}) {
  const eol = options.newline ?? '\n';
  const chunks: Buffer[] = [Buffer.from(`%PDF-${options.version ?? '1.7'}${eol}% Test fixture only${eol}`, 'ascii')];
  const offsets = [0];
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(`BT /F1 8 Tf 10 50 Td (${label}) Tj ET`)} >>${eol}stream${eol}BT /F1 8 Tf 10 50 Td (${label}) Tj ET${eol}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let i = 0; i < bodies.length; i++) {
    offsets.push(chunks.reduce((sum, bytes) => sum + bytes.length, 0));
    chunks.push(Buffer.from(`${i + 1} 0 obj${eol}${bodies[i]}${eol}endobj${eol}`, 'ascii'));
  }
  const xrefOffset = chunks.reduce((sum, bytes) => sum + bytes.length, 0);
  chunks.push(Buffer.from(`xref${eol}0 6${eol}0000000000 65535 f ${eol}${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n ${eol}`).join('')}trailer${eol}<< /Size 6 /Root 1 0 R >>${eol}startxref${eol}${xrefOffset}${eol}%%EOF${eol}`, 'ascii'));
  const result = Buffer.concat(chunks);
  if (options.size === undefined) return result;
  assert.ok(options.size >= result.length);
  // Insert a legal PDF comment before xref; its offset is not evaluated by this
  // envelope parser. Large fixtures exercise resource bounds, not PDF rendering.
  const at = result.lastIndexOf(Buffer.from(`startxref${eol}`, 'ascii'));
  const padding = Buffer.from(`%${'x'.repeat(Math.max(0, options.size - result.length - 2))}${eol}`, 'ascii');
  assert.equal(padding.length, options.size - result.length);
  return Buffer.concat([result.subarray(0, at), padding, result.subarray(at)]);
}

function response(files = [pdf()]): any {
  return { code: '2000', success: true, reqId: 'test-provider-request-0001', data: {
    yjns: [{ ...PERSON, jkzt: '0', jksbyy: '成功', wszmlb: files.map(file => file.toString('base64')) }], ndhj: [],
  } };
}

function rejects(raw: any, ctx: any, code: string) {
  assert.throws(() => parsePitTaxCertificates(raw, ctx), { code, statusCode: 409 });
}

test('PIT certificate verifies the documented investor/status and preserves exact provider bytes with an honest request-period binding', () => {
  const bytes = pdf(), raw = response([bytes]), ctx = context();
  const before = JSON.stringify({ raw, ctx });
  const result = parsePitTaxCertificates(raw, ctx);
  assert.equal(result.source, 'qixiangyun');
  assert.equal(result.operation, 'pitTaxCertificate');
  assert.equal(result.sourceEndpoint, '/v2/scjy/payment/getWithheldVoucher');
  assert.equal(PIT_CERTIFICATE_ENDPOINT, result.sourceEndpoint);
  assert.equal(result.requestId, raw.reqId);
  assert.equal(result.jobId, ctx.jobId);
  assert.deepEqual(result.requestedPeriod, PERIOD);
  assert.equal(result.periodVerification, 'request_context_only');
  assert.equal(result.totalByteLength, bytes.length);
  assert.deepEqual(result.ignoredResults, []);
  assert.equal(result.certificates.length, 1);
  const file = result.certificates[0];
  assert.equal(file.mime, 'application/pdf');
  assert.equal(file.source, 'provider');
  assert.equal(file.provider, 'qixiangyun');
  assert.equal(file.operation, 'pitTaxCertificate');
  assert.equal(file.sourceEndpoint, result.sourceEndpoint);
  assert.equal(file.requestId, raw.reqId);
  assert.equal(file.jobId, ctx.jobId);
  assert.equal(file.byteLength, bytes.length);
  assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(Buffer.from(file.base64, 'base64'), bytes);
  assert.equal(file.periodVerification, 'request_context_only');
  assert.deepEqual(file.requestedPeriod, PERIOD);
  assert.match(file.name, /^opsdeck-pit-tax-certificate-2026-01-01_2026-11-30-[0-9a-f]{16}\.pdf$/);
  assert.match(file.id, /^qxy-pit-certificate-[0-9a-f]{32}$/);
  assert.equal('raw' in result, false);
  assert.equal('investor' in file, false, 'certificate names and metadata do not copy personal identifiers');
  assert.equal(JSON.stringify({ raw, ctx }), before, 'parser must not mutate inputs');
  result.requestedPeriod.startDate = '2026-02-01';
  assert.equal(file.requestedPeriod.startDate, PERIOD.startDate, 'returned period objects are not aliased');
  assert.equal(ctx.requestedPeriod.startDate, PERIOD.startDate);
});

test('PIT certificate ID is stable across repeated provider requests and changes across task, period, or bytes', () => {
  const raw = response(), ctx = context();
  const original = parsePitTaxCertificates(raw, ctx).certificates[0];
  raw.reqId = 'new-provider-request';
  const repeated = parsePitTaxCertificates(raw, ctx).certificates[0];
  assert.equal(repeated.id, original.id);
  assert.equal(repeated.sha256, original.sha256);
  assert.notEqual(repeated.requestId, original.requestId);
  const otherTask = context(); otherTask.jobId = 'other-paid-task';
  assert.notEqual(parsePitTaxCertificates(raw, otherTask).certificates[0].id, original.id);
  const otherPeriod = context(); otherPeriod.requestedPeriod.endDate = '2026-10-31';
  const rebound = parsePitTaxCertificates(raw, otherPeriod).certificates[0];
  assert.notEqual(rebound.id, original.id);
  assert.equal(rebound.periodVerification, 'request_context_only', 'a request binding does not verify the period inside a PDF');
  assert.notEqual(parsePitTaxCertificates(response([pdf('OTHER CONTENT')]), ctx).certificates[0].id, original.id);
});

test('PIT certificate rejects absent, masked, coerced, extra, or mismatched investor identities', () => {
  for (const key of ['xm', 'zzlx', 'zzhm']) {
    for (const value of [undefined, '', 'different', '***', 123, ` ${PERSON[key as keyof typeof PERSON]}`]) {
      const raw = response(); raw.data.yjns[0][key] = value;
      rejects(raw, context(), 'CERTIFICATE_INVESTOR_MISMATCH');
    }
  }
  for (const rows of [[], null, {}, [response().data.yjns[0], response().data.yjns[0]]]) {
    const raw = response(); raw.data.yjns = rows;
    rejects(raw, context(), 'CERTIFICATE_INVESTOR_SCOPE');
  }
  for (const invalid of ['', '***', '１２＊３', 'test\nname', 'test\u202ename']) {
    const ctx = context(); ctx.investor.zzhm = invalid;
    rejects(response(), ctx, 'CERTIFICATE_INVESTOR_INVALID');
  }
});

test('PIT certificate refuses unknown status, wrapper errors, and invented request IDs', () => {
  for (const value of ['1', '2', '成功', 0, null, undefined]) {
    const raw = response(); raw.data.yjns[0].jkzt = value;
    rejects(raw, context(), 'CERTIFICATE_STATUS_UNKNOWN');
  }
  for (const value of ['', '请先缴款', 'unknown', undefined]) {
    const raw = response(); raw.data.yjns[0].jksbyy = value;
    rejects(raw, context(), 'CERTIFICATE_STATUS_UNKNOWN');
  }
  for (const [key, value] of [['code', 'SUCCESS'], ['code', 2000], ['code', '504001'], ['success', false], ['success', 'true']]) {
    const raw = response(); raw[key as string] = value;
    rejects(raw, context(), 'CERTIFICATE_PROVIDER_REJECTED');
  }
  for (const value of [undefined, '', ' ', 'masked***', 'line\nbreak', 123]) {
    const raw = response(); raw.reqId = value;
    rejects(raw, context(), 'CERTIFICATE_REQUEST_ID_MISSING');
  }
  const withInventedId = context(); withInventedId.requestId = 'client-invented-id';
  rejects(response(), withInventedId, 'CERTIFICATE_CONTEXT_INVALID');
});

test('PIT A certificate rejects annual results, unknown envelopes, and unpaid bank-voucher response shapes', () => {
  for (const annual of [null, {}, [response().data.yjns[0]], [{ jkzt: '1', wszmlb: [] }]]) {
    const raw = response(); raw.data.ndhj = annual;
    rejects(raw, context(), 'CERTIFICATE_ANNUAL_UNSUPPORTED');
  }
  const noAnnualKey = response(); delete noAnnualKey.data.ndhj;
  assert.equal(parsePitTaxCertificates(noAnnualKey, context()).certificates.length, 1);
  for (const data of [null, [], { taskId: 'bank-slip-task' }, { result: { yjnslb: [{ fkzt: '0', file: 'JVBERi0=' }] } }, { yjns: response().data.yjns, ndhj: [], extra: true }]) {
    const raw = response(); raw.data = data;
    rejects(raw, context(), 'CERTIFICATE_SCHEMA_UNKNOWN');
  }
  const alienField = response(); alienField.data.yjns[0].bankVoucher = true;
  rejects(alienField, context(), 'CERTIFICATE_SCHEMA_UNKNOWN');
  const wrongOperation = response(); wrongOperation.taskTypeCode = 'gs-sfxyjk';
  rejects(wrongOperation, context(), 'CERTIFICATE_SCHEMA_UNKNOWN');
});

test('PIT A certificate accepts the complete official success shape with an explicitly unpaid, empty annual companion', () => {
  const raw = response();
  raw.data.ndhj = [{ ...PERSON, jkzt: '1', jksbyy: '请先进行申报缴款，才能开具完税证明', wszmlb: [] }];
  const before = JSON.stringify(raw);
  const result = parsePitTaxCertificates(raw, context());
  assert.equal(result.certificates.length, 1);
  assert.equal(result.certificates[0].base64, raw.data.yjns[0].wszmlb[0]);
  assert.equal(result.periodVerification, 'request_context_only');
  assert.deepEqual(result.ignoredResults.map(item => ({ branch: item.branch, code: item.code })), [
    { branch: 'ndhj', code: 'ANNUAL_UNPAID_NO_CERTIFICATE' },
  ]);
  assert.match(result.ignoredResults[0].reason, /未导入/);
  assert.equal(JSON.stringify(raw), before);
  assert.ok(!JSON.stringify(result.ignoredResults).includes(PERSON.zzhm), 'skip reasons must not echo identity documents');
  for (const mutate of [
    (annual: any) => { annual.xm = '其他经营者'; },
    (annual: any) => { annual.zzlx = '其他证件类型'; },
    (annual: any) => { annual.zzhm = 'OTHER-INVESTOR'; },
    (annual: any) => { annual.jkzt = '0'; annual.jksbyy = '成功'; },
    (annual: any) => { annual.jkzt = 1; },
    (annual: any) => { annual.jkzt = 'unknown'; },
    (annual: any) => { annual.jksbyy = '其他未知原因'; },
    (annual: any) => { annual.wszmlb = [pdf('ANNUAL CERTIFICATE').toString('base64')]; },
    (annual: any) => { annual.wszmlb = null; },
  ]) {
    const changed = structuredClone(raw); mutate(changed.data.ndhj[0]);
    rejects(changed, context(), 'CERTIFICATE_ANNUAL_UNSUPPORTED');
  }
  const multiple = structuredClone(raw); multiple.data.ndhj.push(structuredClone(multiple.data.ndhj[0]));
  rejects(multiple, context(), 'CERTIFICATE_ANNUAL_UNSUPPORTED');
});

test('PIT certificate request context rejects missing job and invalid/cross-year or reversed periods', () => {
  for (const jobId of [undefined, '', '../other-job', 'job\nvalue', 123]) {
    const ctx = context(); ctx.jobId = jobId;
    rejects(response(), ctx, 'CERTIFICATE_CONTEXT_INVALID');
  }
  for (const requestedPeriod of [null, {}, { startDate: '20260230', endDate: '20261130' },
    { startDate: '2026-02-30', endDate: '2026-11-30' }, { startDate: '2026-01-01', endDate: '2026-02-29' },
    { startDate: '2026-12-01', endDate: '2026-11-30' }, { startDate: '2025-12-01', endDate: '2026-01-31' },
    { startDate: '2026-00-01', endDate: '2026-11-30' }, { startDate: '2026-01-01', endDate: '2026-11-31' }]) {
    const ctx = context(); ctx.requestedPeriod = requestedPeriod;
    rejects(response(), ctx, 'CERTIFICATE_PERIOD_INVALID');
  }
  const leap = context(); leap.requestedPeriod = { startDate: '2024-01-01', endDate: '2024-02-29' };
  assert.doesNotThrow(() => parsePitTaxCertificates(response(), leap));
});

test('PIT certificate accepts standard PDF versions/newlines and requires exact head and complete EOF tail', () => {
  for (const version of ['1.0', '1.4', '1.7', '2.0']) for (const newline of ['\n', '\r\n', '\r']) {
    assert.doesNotThrow(() => parsePitTaxCertificates(response([pdf('VERSION TEST', { version, newline })]), context()));
  }
  const valid = pdf();
  const highBitHeader = Buffer.from(valid); highBitHeader[0] |= 0x80;
  const invalidFiles = [
    Buffer.concat([Buffer.from('MZ'), valid]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]),
    highBitHeader,
    Buffer.from(valid.toString('ascii').replace('%PDF-1.7', '%PDF-1.8')),
    Buffer.from(valid.toString('ascii').replace('%PDF-1.7\n', '%PDF-1.7x')),
    Buffer.from('<html>not a tax certificate</html>'), valid.subarray(0, valid.length - 8),
    Buffer.concat([valid, Buffer.from('<script>extra</script>')]), Buffer.concat([valid, Buffer.from([0])]),
    Buffer.concat([valid, Buffer.from(' '.repeat(1025))]),
  ];
  for (const file of invalidFiles) rejects(response([file]), context(), 'CERTIFICATE_PDF_INVALID');
  assert.doesNotThrow(() => parsePitTaxCertificates(response([Buffer.concat([valid, Buffer.from(' \t\r\n')])]), context()));
});

test('PIT certificate rejects forgiving Base64 forms, misplaced padding, and noncanonical pad bits', () => {
  const canonical = pdf().toString('base64');
  const invalidBase64: unknown[] = ['', null, {}, `data:application/pdf;base64,${canonical}`, `${canonical}\n`, ` ${canonical}`,
    canonical.slice(0, 8) + '=' + canonical.slice(9), canonical + '====', canonical.slice(0, -1), 'AAAA====', 'AA=A', 'A===', '%%%=', 'JVBE_==='];
  // Buffer.from would accept these unused pad bits; roundtrip must reject them.
  let paddedPdf = pdf('PAD BITS');
  while (paddedPdf.length % 3 !== 1) paddedPdf = Buffer.concat([paddedPdf, Buffer.from(' ')]);
  const padded = paddedPdf.toString('base64');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const index = alphabet.indexOf(padded[padded.length - 3]);
  assert.equal(index % 16, 0);
  invalidBase64.push(padded.slice(0, -3) + alphabet[index + 1] + '==');
  for (const base64 of invalidBase64) {
    const raw = response(); raw.data.yjns[0].wszmlb = [base64];
    rejects(raw, context(), 'CERTIFICATE_BASE64_INVALID');
  }
  assert.doesNotThrow(() => parsePitTaxCertificates(response([paddedPdf]), context()));
});

test('PIT certificate enforces independent count, single-file and aggregate bounds without silent truncation', () => {
  assert.deepEqual(PIT_CERTIFICATE_LIMITS, { maxFiles: 4, maxFileBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 });
  for (const files of [[], null, {}, ['not-base64', 'not-base64', 'not-base64', 'not-base64', 'not-base64']]) {
    const raw = response(); raw.data.yjns[0].wszmlb = files;
    rejects(raw, context(), 'CERTIFICATE_FILE_COUNT');
  }
  const oneMiB = 1024 * 1024;
  const first = pdf('MAXIMUM ONE', { size: oneMiB }), second = pdf('MAXIMUM TWO', { size: oneMiB });
  const atLimit = parsePitTaxCertificates(response([first, second]), context());
  assert.equal(atLimit.totalByteLength, 2 * oneMiB);
  assert.equal(atLimit.certificates.length, 2);
  rejects(response([pdf('OVERSIZED FILE', { size: oneMiB + 1 })]), context(), 'CERTIFICATE_FILE_TOO_LARGE');
  rejects(response([first, second, pdf('OVER TOTAL')]), context(), 'CERTIFICATE_TOTAL_TOO_LARGE');
  const four = ['A', 'B', 'C', 'D'].map(label => pdf(label));
  assert.equal(parsePitTaxCertificates(response(four), context()).certificates.length, 4);
  assert.throws(() => parsePitTaxCertificates(response([pdf('OFFICIAL FETCH FALLBACK', { size: oneMiB + 1 })]), context()),
    error => error.code === 'CERTIFICATE_FILE_TOO_LARGE' && /官方或服务商系统获取原件/.test(error.message) && /超限不代表/.test(error.message));
});

test('PIT certificate rejects byte-identical duplicates even when a response presents them as separate certificates', () => {
  const same = pdf();
  rejects(response([same, Buffer.from(same)]), context(), 'CERTIFICATE_DUPLICATE');
  const goodThenBad = response([pdf('FIRST OK'), pdf('SECOND BAD')]);
  goodThenBad.data.yjns[0].wszmlb[1] = 'not a PDF';
  rejects(goodThenBad, context(), 'CERTIFICATE_BASE64_INVALID');
  assert.equal(goodThenBad.data.yjns[0].wszmlb.length, 2, 'failure must not partially replace input files');
  const sparse = response(); sparse.data.yjns[0].wszmlb = new Array(1);
  rejects(sparse, context(), 'CERTIFICATE_BASE64_INVALID');
});
