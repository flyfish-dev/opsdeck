import { Api } from '../lib/api';

const officialLinks = [
  { label: '全国增值税发票查验平台', url: 'https://inv-veri.chinatax.gov.cn/' },
  { label: '国家企业信用信息公示系统', url: 'https://www.gsxt.gov.cn/' },
  { label: '电子营业执照服务专区', url: 'https://zzapp.gsxt.gov.cn/' },
];

export function Onboarding() {
  return (
    <div className="page">
      <header className="page-head"><div><h1>开办助手</h1></div></header>
      <div className="steps">
        {[
          ['1', '主体资料', '录入营业执照、经营者、经营范围、税号、地址。'],
          ['2', '电子签', '以个体工商户主体完成认证，网络合同用可靠电子签名。'],
          ['3', '税务确认', '确认主管税务机关、税费种、申报周期、办税人员。'],
          ['4', '刻章开户', '要走企业/学校账时，刻公章、财务章、经营者名章并开银行账户。'],
          ['5', '发票能力', '客户要票前开通数电票/票种，优先普通发票。'],
          ['6', '日常台账', '合同、发票、收支、附件互相关联，季度生成申报包。'],
        ].map(([n, title, body]) => (
          <section className="card step" key={n}>
            <div className="step-no">{n}</div>
            <div><h3>{title}</h3><p>{body}</p></div>
          </section>
        ))}
      </div>
      <section className="card">
        <div className="section-title">官方入口快捷打开</div>
        <div className="button-row">
          {officialLinks.map((l) => <button className="secondary" key={l.url} onClick={() => Api.openOfficial(l.url)}>{l.label}</button>)}
        </div>
      </section>
    </div>
  );
}
