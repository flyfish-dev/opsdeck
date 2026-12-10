import { gate } from './forms.mjs';

const identifier = value => typeof value === 'string' && value.trim() && value.length <= 200 ? value
  : typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : null;

/** The published contract confirms Y only. Unknown values never establish old-form compatibility. */
export function parseVatVersion(raw, { tenantId, taskId }) {
  gate(raw?.success === true && String(raw?.code) === '2000', 'VAT_VERSION_UNKNOWN', '表版查询公共响应未明确成功。');
  const data = raw?.data;
  gate(data && typeof data === 'object' && !Array.isArray(data), 'VAT_VERSION_UNKNOWN', '服务商没有返回可核验的增值税表版结果。');
  gate(identifier(data.aggOrgId) === tenantId && identifier(data.taskId) === taskId, 'VAT_VERSION_BINDING', '增值税表版查询结果的主体或任务编号不匹配。');
  gate(data.serviceCode === 'vat-version-upgrade', 'VAT_VERSION_UNKNOWN', '表版响应的业务类型未核实，不能套用旧表。');
  gate(String(data.businessStatus) === '3' && String(data.code) === '2000', 'VAT_VERSION_PENDING', '服务商尚未给出明确完成的增值税表版结果，请稍后查询同一任务。');
  gate(data.result?.isNewVat === 'Y' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(data.result?.upgradeDate || ''),
    'VAT_VERSION_UNKNOWN', '当前返回值不能按已核验契约判定表版；不得把 N、空值或未知码直接当作仍可使用旧表。');
  return { status: 'upgraded', upgradeMonth: data.result.upgradeDate, taskId, tenantId, raw };
}
