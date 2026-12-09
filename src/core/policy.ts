import type {Account, PolicySource, TransactionKind} from './types';
export const POLICY_AS_OF='2026-12-09';
export const POLICY_SOURCES: PolicySource[]=[
 {id:'pit-annual-2026',title:'经营所得个人所得税年度申报办税指南',url:'https://shanxi.chinatax.gov.cn/web/bszn/sx-11400-11-782',effectiveFrom:'2019-01-01'},
 {id:'pit-bands',title:'经营所得五级超额累进税率',url:'https://jiangsu.chinatax.gov.cn/art/2024/3/15/art_8353_453334.html',effectiveFrom:'2019-01-01'},
 {id:'vat-2026-10',title:'财政部 税务总局公告2026年第10号：增值税起征点',url:'https://fgk.chinatax.gov.cn/zcfgk/c102416/c5247434/content.html',effectiveFrom:'2026-01-01',effectiveTo:'2027-12-31'},
 {id:'vat-2026-4',title:'国家税务总局公告2026年第4号：起征点标准等增值税征管事项',url:'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5247426/content.html',effectiveFrom:'2026-01-01',effectiveTo:'2027-12-31'},
 {id:'vat-form-2026-6',title:'国家税务总局公告2026年第6号：调整增值税申报部分栏次填报要求',url:'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5247507/content.html',effectiveFrom:'2026-02-01'},
 {id:'vat-form-2027-24',title:'国家税务总局公告2026年第24号：2027年所属期启用增值税及附加税费新表',url:'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5254020/content.html',effectiveFrom:'2027-01-01'},
 {id:'six-taxes-2023-12',title:'财政部 税务总局公告2023年第12号：小微企业与个体工商户税费优惠',url:'https://shanghai.chinatax.gov.cn/zcfw/zcfgk/grsds/202308/t468162.html',effectiveFrom:'2023-01-01',effectiveTo:'2027-12-31'},
 {id:'education-2016-12',title:'财税〔2016〕12号：教育费附加和地方教育附加免征范围',url:'https://shanghai.chinatax.gov.cn/zcfw/zcfgk/ykgf/201608/t426127.html',effectiveFrom:'2016-02-01'},
 {id:'pit-2023-12',title:'国家税务总局公告2023年第12号：个体工商户经营所得减半征税',url:'https://www.chinatax.gov.cn/chinatax/n810356/n3010387/c5220492/content.html',effectiveFrom:'2023-01-01',effectiveTo:'2027-12-31'},
 {id:'deduction-election',title:'综合所得与经营所得扣除不得重复享受',url:'https://tianjin.chinatax.gov.cn/11200000000/0300/030005/20260506101227073.shtml',effectiveFrom:'2019-01-01'},
 {id:'calendar-2026',title:'税总办征科函〔2025〕64号：2026年度申报纳税期限',url:'https://shanxi.chinatax.gov.cn/zdgk/detail/sx-11400-545-1815896',effectiveFrom:'2026-01-01',effectiveTo:'2026-12-31'},
 {id:'stamp-law',title:'国税地字〔1989〕34号：技术合同征收印花税问题',url:'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5193073/content.html',effectiveFrom:'1989-04-12'},
 {id:'accounting-2024-12',title:'财会〔2024〕12号：会计软件基本功能和服务规范',url:'https://m.mof.gov.cn/czxw/202408/P020240805635126967297.pdf',effectiveFrom:'2025-01-01'},
];
export const DEADLINES_2026=[20,24,16,20,22,15,15,17,15,26,16,15] as const;
export const ACCOUNTS: Account[]=[
 {code:'1001',name:'库存现金',category:'asset',normalBalance:'debit'},
 {code:'1002',name:'银行存款',category:'asset',normalBalance:'debit'},
 {code:'1122',name:'应收账款',category:'asset',normalBalance:'debit'},
 {code:'1123',name:'预付账款',category:'asset',normalBalance:'debit'},
 {code:'1221',name:'其他应收款',category:'asset',normalBalance:'debit'},
 {code:'1405',name:'库存商品',category:'asset',normalBalance:'debit'},
 {code:'1601',name:'固定资产',category:'asset',normalBalance:'debit'},
 {code:'1602',name:'累计折旧',category:'asset',normalBalance:'credit'},
 {code:'2001',name:'短期借款',category:'liability',normalBalance:'credit'},
 {code:'2202',name:'应付账款',category:'liability',normalBalance:'credit'},
 {code:'2203',name:'预收账款',category:'liability',normalBalance:'credit'},
 {code:'2221',name:'应交税费',category:'liability',normalBalance:'credit'},
 {code:'2241',name:'其他应付款',category:'liability',normalBalance:'credit'},
 {code:'3001',name:'业主投入',category:'equity',normalBalance:'credit'},
 {code:'3002',name:'业主提款',category:'equity',normalBalance:'debit'},
 {code:'3103',name:'本年利润',category:'equity',normalBalance:'credit'},
 {code:'3104',name:'利润分配',category:'equity',normalBalance:'credit'},
 {code:'5001',name:'主营业务收入',category:'income',normalBalance:'credit'},
 {code:'5051',name:'其他业务收入',category:'income',normalBalance:'credit'},
 {code:'5301',name:'营业外收入',category:'income',normalBalance:'credit'},
 {code:'5401',name:'主营业务成本',category:'expense',normalBalance:'debit'},
 {code:'5403',name:'税金及附加',category:'expense',normalBalance:'debit'},
 {code:'5601',name:'销售费用',category:'expense',normalBalance:'debit'},
 {code:'5602',name:'管理费用',category:'expense',normalBalance:'debit'},
 {code:'5603',name:'财务费用',category:'expense',normalBalance:'debit'},
];
export const TRANSACTION_KINDS: {value:TransactionKind;label:string;direction:'in'|'out'|'unknown'}[]=[
 {value:'unclassified',label:'待确认往来',direction:'unknown'},
 {value:'business_income',label:'经营收款',direction:'in'}, {value:'business_expense',label:'经营付款',direction:'out'},
 {value:'customer_advance',label:'客户预收款',direction:'in'}, {value:'owner_contribution',label:'业主投入',direction:'in'},
 {value:'owner_draw',label:'业主提款',direction:'out'}, {value:'loan_received',label:'借款到账',direction:'in'},
 {value:'loan_repaid',label:'归还借款',direction:'out'}, {value:'tax_payment',label:'缴纳税款',direction:'out'},
 {value:'customer_refund',label:'退还客户款',direction:'out'}, {value:'supplier_refund',label:'供应商退款',direction:'in'},
];
export function transactionDirection(kind:TransactionKind):'in'|'out'|'unknown' {return TRANSACTION_KINDS.find(x=>x.value===kind)!.direction;}
