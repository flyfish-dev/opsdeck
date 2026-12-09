export const MAX_MINOR = 9_000_000_000_000;
export class DomainError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.name = 'DomainError'; this.code = code; }
}
export function requireValue(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new DomainError(code, message);
}
export function assertMinor(value: unknown, label='金额', allowNegative=false): asserts value is number {
  requireValue(typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= MAX_MINOR && (allowNegative || value >= 0), 'INVALID_MONEY', `${label}必须是有效的整数分，且不能${allowNegative?'超出范围':'为负数'}。`);
}
export function parseMoney(value: string | number): number {
  const text = String(value).trim().replace(/[,，￥¥\s]/g, '');
  requireValue(/^-?\d+(\.\d{1,2})?$/.test(text), 'INVALID_MONEY', '金额最多保留两位小数，不支持科学计数法。');
  const negative=text.startsWith('-'); const [whole, fraction='']=text.replace('-','').split('.');
  const result=Number(BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0')))*(negative?-1:1);
  assertMinor(result,'金额',true); return result;
}
export function money(minor: number): string {
  return new Intl.NumberFormat('zh-CN', {style:'currency',currency:'CNY',minimumFractionDigits:2}).format(minor/100);
}
export function rateMinor(minor: number, numerator: number, denominator=10000): number {
  assertMinor(minor,'计税金额',true);
  requireValue(Number.isSafeInteger(numerator) && Number.isSafeInteger(denominator) && denominator>0,'INVALID_RATE','税率参数不正确。');
  const sign=minor<0?-1:1; const a=BigInt(Math.abs(minor))*BigInt(numerator); const d=BigInt(denominator);
  return Number((a+d/2n)/d)*sign;
}
export function uid(): string { return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`; }
export function validDate(value: unknown): value is string {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const d=new Date(`${value}T00:00:00Z`);return Number.isFinite(+d)&&d.toISOString().slice(0,10)===value;
}
export function dateRequired(value: string, label='日期'): void {requireValue(validDate(value),'INVALID_DATE',`${label}必须是真实有效的 YYYY-MM-DD 日期。`);}
export function periodRange(period: string): {startDate:string;endDate:string} {
  let year: number, month: number, months: number;
  const q=/^(\d{4})-Q([1-4])$/.exec(period), m=/^(\d{4})-(0[1-9]|1[0-2])$/.exec(period), y=/^(\d{4})$/.exec(period);
  requireValue(q||m||y,'INVALID_PERIOD','请选择有效月份、季度或年度。');
  if(q){year=+q[1];month=(+q[2]-1)*3+1;months=3;}else if(m){year=+m[1];month=+m[2];months=1;}else{year=+y![1];month=1;months=12;}
  requireValue(year>=2000 && year<=2100,'INVALID_PERIOD','账期年份须在 2000 至 2100 年之间。');
  const startDate=`${year}-${String(month).padStart(2,'0')}-01`; const endDate=new Date(Date.UTC(year,month-1+months,0)).toISOString().slice(0,10);
  return {startDate,endDate};
}
export function inPeriod(date: string, period: string): boolean {const r=periodRange(period);return date>=r.startDate&&date<=r.endDate;}
