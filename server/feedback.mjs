import { amount, gate } from './forms.mjs';

function base(raw, job, now) {
  return { source: 'provider', outcome: 'unknown', taskId: job.providerTaskId, requestId: String(raw.reqId || ''),
    code: String(raw.code || ''), receivedAt: now.toISOString(), message: '已取得原始反馈，税局最终状态尚需确认。', raw };
}
function safeAmount(value) { try { const n = amount(value, '税局金额'); return n >= 0 ? n : null; } catch { return null; } }
function safeIdentifier(value, limit = 200) {
  if ((typeof value === 'string' && value.trim().length > 0 && value.length <= limit)
    || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)) return String(value);
  return null;
}
function detailObject(value) {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return null; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** Explicit PIT codes are verified against the provider's published business code table. */
export function parsePitFeedback(raw, job, now = new Date()) {
  const out = base(raw, job, now), result = raw.data?.result;
  if (!result || typeof result !== 'object') return out;
  if (typeof result.taskId === 'number' && !Number.isSafeInteger(result.taskId)) return { ...out, message: '任务号发生数值精度丢失，不能匹配此次申报。' };
  const taskId = safeIdentifier(result.taskId);
  if (!taskId || taskId !== job.providerTaskId) return { ...out, message: '服务商反馈缺少有效任务号或任务号不匹配，已保留原始响应供核对。' };
  if (String(result.taskStatus) !== '3') {
    // Only documented pending values are displayed as processing; unfamiliar codes remain unknown.
    return { ...out, outcome: ['0','1','2'].includes(String(result.taskStatus)) ? 'processing' : 'unknown', message: String(result.message || result.taskStatusName || out.message).slice(0, 500) };
  }
  if (String(result.code) !== '2000') return { ...out, message: '内部任务业务码未确认成功，不能只凭执行完成或单行状态判定申报成功。' };
  const expected = job.payload.yjns?.yjnssb?.tzzxxlb;
  if (!Array.isArray(expected) || expected.length !== 1 || !Array.isArray(result.sbqklb) || result.sbqklb.length !== 1) return { ...out, message: '反馈未覆盖唯一经营者，不能将整个任务视为申报成功。' };
  const row = result.sbqklb[0], person = expected[0];
  if (String(row.zzhm) !== String(person.zzhm) || row.xm !== person.xm || row.zzlx !== person.zzlx) return { ...out, message: '申报反馈的经营者与已复核申报表不一致。' };
  const status = String(row.sbztbj), feedbackStatus = String(row.fkztbj);
  if (status === '3' && feedbackStatus === '4') return { ...out, outcome: 'rejected', message: String(row.fkzt || row.sbzt || '税局明确反馈申报失败。').slice(0, 500) };
  const details = detailObject(row.fknr), reference = safeIdentifier(details?.sblsh || details?.sbxh, 500);
  if (!reference) return { ...out, message: '返回了状态但缺少真实申报流水号，需继续核对回执。' };
  const due = safeAmount(row.ybtse);
  if (due === null || due !== job.expectedTaxMinor) return { ...out, reference, message: '税局反馈金额与复核金额不同或不完整，需人工核对，不能自动结案。' };
  const common = { ...out, reference, dueMinor: due, message: String(row.fkzt || row.sbzt || '').slice(0, 500) };
  if (status === '5' && feedbackStatus === '1' && due === 0) return { ...common, outcome: 'succeeded', noPaymentRequired: true };
  if (status === '6' && feedbackStatus === '2') return { ...common, outcome: 'payment_due' };
  if (status === '7' && feedbackStatus === '5') return { ...common, outcome: 'succeeded', noPaymentRequired: false, message: '申报反馈称已缴款，正在等待独立缴款查询与金额核对。' };
  return { ...common, outcome: 'unknown', message: '申报状态码与缴款反馈码不一致，需核查服务商原始反馈。' };
}

export function parsePitPayment(raw, job, now = new Date()) {
  const out = base(raw, job, now), rows = raw.data, person = job.payload.yjns?.yjnssb?.tzzxxlb?.[0];
  if (!person || !Array.isArray(rows)) return { ...out, message: '缴款查询未返回可核验的逐经营者结果。' };
  const matched = rows.filter(row => row.xm === person.xm && row.zzlx === person.zzlx && String(row.zzhm) === String(person.zzhm));
  if (matched.length !== 1 || rows.length !== 1) return { ...out, message: '缴款查询的人员范围与申报不一致。' };
  const row = matched[0];
  if (String(row.sbzt) !== '7') return { ...out, message: '税局尚未确认缴款成功，请在官方系统办理后刷新。' };
  const payments = row.kkfhlb;
  if (!Array.isArray(payments) || payments.length === 0 || payments.some(p => String(p.kkfhDm) !== '000')) return { ...out, message: '扣款反馈未全部成功，不能登记为已缴。' };
  const amounts = payments.map(p => safeAmount(p.sjse));
  if (amounts.some(x => x === null)) return { ...out, message: '扣款反馈缺少实际金额。' };
  const paidMinor = amounts.reduce((sum, n) => sum + n, 0);
  if (!Number.isSafeInteger(paidMinor) || paidMinor !== job.expectedTaxMinor) return { ...out, message: '实际缴款与申报税额不一致，需核对多笔、补缴或滞纳金。' };
  const queryId = safeIdentifier(raw.reqId, 500);
  if (!job.externalReference || !queryId) return { ...out, message: '缺少已确认申报流水或缴款查询请求标识。' };
  // The provider's read-only result proves payment, but does not expose a bank transaction number.
  // A clearly labelled query evidence reference is used; cash posting separately requires the real bank reference.
  return { ...out, outcome: 'paid', reference: job.externalReference, dueMinor: job.expectedTaxMinor, paidMinor,
    paymentReference: `QXY-QUERY:${queryId}`, message: '税局缴款查询成功，实际金额一致。该查询证据不是银行流水号，请单独核对实际出账。' };
}

/** Enterprise-task envelope success alone is not a tax-bureau declaration receipt. */
export function parseVatFeedback(raw, job, now = new Date()) {
  return { ...base(raw, job, now), message: '已保存企业税任务原始响应。本版尚未完成该返回表版的服务商联调，请在官方系统核实真实申报回执；禁止重复提交。' };
}

export function taskIdFromAcceptance(raw) {
  const id = safeIdentifier(raw?.data?.taskId);
  // The HTTP parser preserves int64 tokens as strings. A number that reaches
  // this boundary without its original token is still unsafe and must fail.
  gate(id !== null,
    'ACCEPTANCE_SCHEMA_UNKNOWN', '服务商已返回响应，但任务号结构未适配或数值精度不安全。请核对原始响应，不能再次提交。');
  return id;
}
