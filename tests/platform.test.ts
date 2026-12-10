import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createEmptyState, createDemoState, validateState, applyAction } from '../src/core';
import { encodeBackup, decodeBackup, sha256, toBase64, fromBase64, type BackupPayload } from '../src/platform/backup';
import { parseCsv, transactionRows, previewTransactionFile } from '../src/platform/imports';
import { csvCell, financialReportCsv } from '../src/platform/exports';
import { migrateLegacy, type LegacyData } from '../src/platform/migration';

const encoder=new TextEncoder();
async function fixture():Promise<BackupPayload>{
  const state=createEmptyState({at:'2026-12-09T03:00:00Z'}),bytes=encoder.encode('附件原件\n测试回单，不是真实申报回执。'),hash=await sha256(bytes);
  state.attachments.push({id:'test-document',name:'test-receipt.txt',size:bytes.length,mime:'text/plain',sha256:hash,storageKey:hash,createdAt:state.createdAt});
  return {schema:'indiebiz.backup.v9',createdAt:state.createdAt,state,blobs:[{hash,content:toBase64(bytes)}]};
}
test('complete plaintext backup retains exact document and attachment bytes',async()=>{
 const original=await fixture(),bytes=await encodeBackup(original),recovered=await decodeBackup(bytes);assert.deepEqual(recovered,original);validateState(recovered.state);assert.equal(await sha256(fromBase64(recovered.blobs[0].content)),original.blobs[0].hash);
});
test('encrypted backup decrypts only with correct password and rejects tampering',async()=>{
 const original=await fixture(),bytes=await encodeBackup(original,'Test-only-passphrase-2026');assert(!new TextDecoder().decode(bytes).includes('test-receipt.txt'));assert.deepEqual(await decodeBackup(bytes,'Test-only-passphrase-2026'),original);
 await assert.rejects(()=>decodeBackup(bytes,'wrong-password'),/密码/);await assert.rejects(()=>decodeBackup(bytes),/密码/);await assert.rejects(()=>encodeBackup(original,'short'),/至少/);
 const envelope=JSON.parse(new TextDecoder().decode(bytes));envelope.data=envelope.data.replace(/^./,envelope.data[0]==='A'?'B':'A');await assert.rejects(()=>decodeBackup(encoder.encode(JSON.stringify(envelope)),'Test-only-passphrase-2026'),/损坏/);
});
test('backup corruption, missing attachments and duplicate payloads cannot restore',async()=>{
 const original=await fixture(),envelope=JSON.parse(new TextDecoder().decode(await encodeBackup(original)));envelope.payload+=' ';await assert.rejects(()=>decodeBackup(encoder.encode(JSON.stringify(envelope))),/校验/);
 await assert.rejects(()=>encodeBackup({...original,blobs:[]}).then(bytes=>decodeBackup(bytes)),/缺少附件/);
 await assert.rejects(()=>encodeBackup({...original,blobs:[...original.blobs,...original.blobs]}).then(bytes=>decodeBackup(bytes)),/重复/);
 assert.throws(()=>fromBase64('evil-not-base64'),/编码/);
});
test('backup rejects attachment metadata that disguises missing or truncated original bytes',async()=>{
 const wrongSize=await fixture();wrongSize.state.attachments[0].size++;
 await assert.rejects(()=>encodeBackup(wrongSize).then(bytes=>decodeBackup(bytes)),/大小与原件不一致/);
 const emptyProof=await fixture(),empty=new Uint8Array(),hash=await sha256(empty);
 emptyProof.state.attachments[0].sha256=hash;emptyProof.state.attachments[0].storageKey=hash;emptyProof.state.attachments[0].size=1;emptyProof.blobs=[{hash,content:toBase64(empty)}];
 await assert.rejects(()=>encodeBackup(emptyProof).then(bytes=>decodeBackup(bytes)),/大小与原件不一致/);
 emptyProof.state.attachments[0].size=0;assert.deepEqual(await decodeBackup(await encodeBackup(emptyProof)),emptyProof);
 await assert.rejects(()=>decodeBackup(encoder.encode('null')),/不支持的备份格式/);
});
test('CSV parser preserves commas, escaped quotes and embedded line breaks',()=>{
 assert.deepEqual(parseCsv('\uFEFF日期,摘要\r\n2026-12-01,"含逗号, 和""引号""\n第二行"\r\n'),[['日期','摘要'],['2026-12-01','含逗号, 和"引号"\n第二行']]);assert.throws(()=>parseCsv('a,b\n1,"broken'),/未闭合/);assert.throws(()=>parseCsv('a,b\n1,"ok"evil'),/无效/);
});
test('transaction import validates dates and direction before any mutation',()=>{
 const header=['日期','业务类型','金额','交易对象','摘要','流水号'];const valid=transactionRows([header,['2026/2/3','业主投入','1,234.56','测试经营者','资本','TEST-1']],'hash');assert.equal(valid.rows[0].amountMinor,123456);assert.equal(valid.rows[0].date,'2026-02-03');assert.equal(valid.rows[0].kind,'owner_contribution');assert.equal(valid.rows[0].reconciled,false);
 assert.throws(()=>transactionRows([header,['2026-02-30','收入','10','客户','','']],'hash'),/日期/);assert.equal(transactionRows([header,['2026-02-03','','10','客户','','']],'hash').rows[0].kind,'unclassified');assert.throws(()=>transactionRows([header,['2026-02-03','收入','10','','','']],'hash'),/交易对象/);
 assert.throws(()=>transactionRows([['日期','收入','支出','交易对象'],['2026-12-01','10','20','客户']],'hash'),/同时/);
});
test('bank import rejects a known cash direction conflicting with its business classification',()=>{
 const basic=['日期','业务类型','金额','交易对象'];
 assert.throws(()=>transactionRows([basic,['2026-12-01','营业收入','-10','客户']],'hash'),/收支方向与业务类型不一致/);
 assert.equal(transactionRows([basic,['2026-12-01','经营支出','-10','供应商']],'hash').rows[0].amountMinor,1000);
 assert.equal(transactionRows([basic,['2026-12-01','经营支出','10','供应商']],'hash').rows[0].kind,'business_expense');
 const split=['日期','业务类型','收入','支出','交易对象'];
 assert.throws(()=>transactionRows([split,['2026-12-01','经营支出','10','','供应商']],'hash'),/收支方向与业务类型不一致/);
 assert.throws(()=>transactionRows([split,['2026-12-01','供应商退款','','10','供应商']],'hash'),/收支方向与业务类型不一致/);
 const uncertain=transactionRows([basic,['2026-12-01','收入','-10','待核对对象']],'hash');assert.equal(uncertain.rows[0].kind,'unclassified');assert.match(uncertain.rows[0].category??'',/银行流出/);
});
test('bank import accepts complete local timestamps but never truncates malformed dates',()=>{
 const header=['日期','业务类型','金额','交易对象'];
 for(const date of ['2026年2月3日','2026/2/3 8:30:01','2026-02-03T08:30:01.123+08:00'])assert.equal(transactionRows([header,[date,'业主投入','10','经营者']],'hash').rows[0].date,'2026-02-03');
 for(const date of ['2026-02-030','2026-02-03 garbage','2026-02-03 25:00:00'])assert.throws(()=>transactionRows([header,[date,'业主投入','10','经营者']],'hash'),/日期无效/);
});
test('CSV upload produces stable import identities and duplicate upload stays atomic',async()=>{
 const file=new File([encoder.encode('日期,业务类型,金额,交易对象\n2026-12-01,业主投入,20.00,测试经营者\n')],'sample.csv',{type:'text/csv'});const a=await previewTransactionFile(file),b=await previewTransactionFile(file);assert.equal(a.rows[0].bankReference,b.rows[0].bankReference);let s=createEmptyState();s=applyAction(s,{type:'import_transactions',transactions:a.rows});const before=JSON.stringify(s);assert.throws(()=>applyAction(s,{type:'import_transactions',transactions:b.rows}),/流水号/);assert.equal(JSON.stringify(s),before);
});
test('real XLSX fixture follows the same strict transaction pipeline',async()=>{
 const bytes=await readFile('tests/fixtures/import-valid.xlsx');const result=await previewTransactionFile(new File([bytes],'sample.xlsx'));assert.equal(result.rows.length,2);assert.equal(result.rows[0].amountMinor,123456);assert.equal(result.rows[0].kind,'owner_contribution');assert.equal(result.rows[1].date,'2026-12-02');
});
test('exports preserve report arithmetic and neutralize spreadsheet formulas',()=>{
 for(const value of ['=HYPERLINK("bad")',' +SUM(1,2)','\t@cmd','-2+3'])assert(csvCell(value).startsWith('"\''));assert.equal(csvCell('普通文本'),'"普通文本"');const state=createDemoState();const output=financialReportCsv(state,'cash',state.updatedAt.slice(0,7));assert(output.includes('筹资活动'));assert(output.includes('经营活动'));assert(!output.includes('[object Object]'));assert(financialReportCsv(state,'annual',state.updatedAt.slice(0,4)).includes('统一社会信用代码'));
});
test('legacy migration preserves transfer as unclassified and archives original tables',async()=>{
 const blobs=new Map<string,Uint8Array>();const original:LegacyData={profiles:[{name:'旧版测试账套'}],transactions:[{id:'old-transfer',txn_date:'2026-10-01',type:'transfer',amount:1200.01,counterparty:'测试往来',description:'旧转账'}]};const before=JSON.stringify(original);const migrated=await migrateLegacy(original,{putBlob:async(hash,bytes)=>{blobs.set(hash,bytes);},readLegacyFile:async()=>{throw new Error('not used');}});assert(migrated);validateState(migrated);assert.equal(migrated.transactions[0].kind,'unclassified');assert.equal(migrated.transactions[0].amountMinor,120001);assert.equal(JSON.stringify(original),before);const archived=JSON.parse(new TextDecoder().decode(blobs.get(migrated.attachments[0].sha256)));assert.deepEqual(archived.originalTables,original);assert(!migrated.profile.taxIdentityConfirmed);
});
test('legacy invalid financial dates stop migration instead of inventing today',async()=>{
 const original:LegacyData={transactions:[{id:'broken-date',txn_date:'2026-02-30',type:'income',amount:10}]};const before=JSON.stringify(original);await assert.rejects(()=>migrateLegacy(original,{putBlob:async()=>{},readLegacyFile:async()=>new Uint8Array()}),/broken-date/);assert.equal(JSON.stringify(original),before);
});
