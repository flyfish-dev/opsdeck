import type { FinancialReport, PlatformState } from '../core/types';
import { isClosing } from '../core/reports';

export interface ProfitReportRow { label: string; value: number; total?: boolean; }

/** Presentation only: keep the report's full income/profit totals, with operating income identified separately. */
export function profitReportRows(state: PlatformState, report: FinancialReport): ProfitReportRow[] {
  const closingIds = new Set(state.vouchers.filter(v => isClosing(state, v)).map(v => v.id));
  const netDebit = new Map<string, number>();
  for (const line of report.ledger) {
    if (closingIds.has(line.voucherId)) continue;
    netDebit.set(line.accountCode, (netDebit.get(line.accountCode) ?? 0) + line.debitMinor - line.creditMinor);
  }
  const income = report.trialBalance.filter(line => line.category === 'income');
  const operatingCodes = new Set(['5001', '5051']);
  const operatingIncome = income.filter(line => operatingCodes.has(line.code));
  const incomeValue = (code: string) => -(netDebit.get(code) ?? 0) || 0;
  return [
    { label: '一、收入合计', value: report.revenueMinor, total: true },
    { label: '　营业收入', value: operatingIncome.reduce((sum, line) => sum + incomeValue(line.code), 0) },
    ...operatingIncome.map(line => ({ label: `　　${line.name}`, value: incomeValue(line.code) })),
    ...income.filter(line => !operatingCodes.has(line.code)).map(line => ({ label: `　${line.name}`, value: incomeValue(line.code) })),
    { label: '二、成本费用合计', value: report.expenseMinor, total: true },
    ...report.trialBalance.filter(line => line.category === 'expense').map(line => ({ label: `　${line.name}`, value: netDebit.get(line.code) ?? 0 })),
    { label: '三、本期利润', value: report.profitMinor, total: true },
  ];
}
