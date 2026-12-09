import type { Task } from '../lib/types';

export const defaultTasks: Task[] = [
  { id: 't1', title: '下载电子营业执照', module: '开办', status: 'todo', priority: 'high', notes: '微信/支付宝搜索“电子营业执照”。' },
  { id: 't2', title: '电子签平台完成个体户主体认证', module: '合同', status: 'todo', priority: 'high', notes: '用于网络合同签署。' },
  { id: 't3', title: '电子税务局做信息确认', module: '税务', status: 'todo', priority: 'high', notes: '确认主管税务机关、税费种、申报周期。' },
  { id: 't4', title: '问银行开户材料和费用', module: '银行', status: 'todo', priority: 'medium', notes: '先问目标网点是否需要公章、财务章、经营者名章。' },
  { id: 't5', title: '开个体工商户银行账户', module: '银行', status: 'todo', priority: 'high', notes: '第一笔企业/学校付款前完成。' },
  { id: 't6', title: '上传合同、发票、银行回单附件', module: '附件', status: 'todo', priority: 'high', notes: '合同 PDF、发票 PDF/OFD/XML、银行回单统一归档。' },
  { id: 't7', title: '导入第一份银行流水并自动匹配', module: '财务', status: 'todo', priority: 'high', notes: 'CSV/Excel 导入后匹配合同、发票、流水。' },
  { id: 't8', title: '客户要票前开通数电票/发票票种', module: '发票', status: 'todo', priority: 'medium', notes: '优先普通发票，客户要求抵扣再开专票。' },
  { id: 't9', title: '每季度生成申报包', module: '税务', status: 'todo', priority: 'high', notes: '按季度汇总收入、销项票、成本票和税费估算。' },
  { id: 't10', title: '每年 1 月 1 日至 6 月 30 日年报', module: '年报', status: 'todo', priority: 'high', notes: '本软件可自动生成草稿和核对清单，最终仍需在官方系统提交。' },
  { id: 't11', title: '定期导出加密备份', module: '备份', status: 'todo', priority: 'medium', notes: '换电脑前导出 .ibizenc，加密保存。' }
];
