import { useEffect, useState } from 'react';
import { Api, pickFile, pickSavePath } from '../lib/api';
import type { BusinessProfile } from '../lib/types';

const emptyProfile: Omit<BusinessProfile, 'id'> = {
  name: '',
  creditCode: '',
  operatorName: '',
  phone: '',
  address: '',
  registerDate: '',
  taxpayerType: 'small_scale',
  taxPeriod: 'quarterly',
  taxOffice: '',
  bankName: '',
  bankAccountNo: '',
};

export function Settings() {
  const [profile, setProfile] = useState<Omit<BusinessProfile, 'id'>>(emptyProfile);
  const [path, setPath] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    Api.profile()
      .then((p) => setProfile({
        name: p.name ?? '',
        creditCode: p.creditCode ?? '',
        operatorName: p.operatorName ?? '',
        phone: p.phone ?? '',
        address: p.address ?? '',
        registerDate: p.registerDate ?? '',
        taxpayerType: p.taxpayerType ?? 'small_scale',
        taxPeriod: p.taxPeriod ?? 'quarterly',
        taxOffice: p.taxOffice ?? '',
        bankName: p.bankName ?? '',
        bankAccountNo: p.bankAccountNo ?? '',
      }))
      .catch((err) => setMessage(String(err)));
  }, []);

  function setField<K extends keyof Omit<BusinessProfile, 'id'>>(key: K, value: Omit<BusinessProfile, 'id'>[K]) {
    setProfile((old) => ({ ...old, [key]: value }));
  }

  async function saveProfile() {
    await Api.saveProfile(profile);
    setMessage('主体档案已保存；专业方案页的健康度会据此更新。');
  }

  async function chooseExportPath(encrypted: boolean) {
    const p = await pickSavePath(encrypted ? 'indiebiz-backup.ibizenc' : 'indiebiz-backup.ibizbak');
    if (p) setPath(p);
  }
  async function chooseImportPath() {
    const p = await pickFile([{ name: '个体管家备份', extensions: ['ibizbak', 'ibizenc'] }]);
    if (p) setPath(p);
  }
  async function exportBackup() {
    if (!path) return setMessage('请填写或选择备份文件路径。');
    const p = await Api.exportBackup(path);
    setMessage(`已导出普通备份：${p}`);
  }
  async function importBackup() {
    if (!path) return setMessage('请填写要导入的 .ibizbak 路径。');
    await Api.importBackup(path);
    setMessage('已导入普通备份，建议重启应用。');
  }
  async function exportEncrypted() {
    if (!path) return setMessage('请填写或选择 .ibizenc 备份文件路径。');
    if (password.length < 8) return setMessage('加密备份密码至少 8 位。');
    const p = await Api.exportEncryptedBackup(path, password);
    setMessage(`已导出加密备份：${p}`);
  }
  async function importEncrypted() {
    if (!path) return setMessage('请填写要导入的 .ibizenc 路径。');
    if (password.length < 8) return setMessage('请输入加密备份密码。');
    await Api.importEncryptedBackup(path, password);
    setMessage('已导入加密备份，建议重启应用。');
  }

  return (
    <div className="page">
      <header className="page-head"><div><h1>设置与备份</h1></div></header>

      <section className="card form-card">
        <div className="section-title">主体档案</div>
        <div className="form-grid">
          <label>个体工商户名称<input value={profile.name ?? ''} onChange={(e) => setField('name', e.target.value)} placeholder="XX市XX区XX软件开发工作室" /></label>
          <label>统一社会信用代码<input value={profile.creditCode ?? ''} onChange={(e) => setField('creditCode', e.target.value)} placeholder="营业执照上的统一社会信用代码" /></label>
          <label>经营者<input value={profile.operatorName ?? ''} onChange={(e) => setField('operatorName', e.target.value)} placeholder="经营者姓名" /></label>
          <label>联系电话<input value={profile.phone ?? ''} onChange={(e) => setField('phone', e.target.value)} placeholder="税务/银行预留手机号" /></label>
          <label>注册地址<input value={profile.address ?? ''} onChange={(e) => setField('address', e.target.value)} placeholder="营业执照经营场所" /></label>
          <label>注册日期<input type="date" value={profile.registerDate ?? ''} onChange={(e) => setField('registerDate', e.target.value)} /></label>
          <label>纳税人身份<select value={profile.taxpayerType ?? 'small_scale'} onChange={(e) => setField('taxpayerType', e.target.value)}><option value="small_scale">小规模纳税人</option><option value="general">一般纳税人</option></select></label>
          <label>申报周期<select value={profile.taxPeriod ?? 'quarterly'} onChange={(e) => setField('taxPeriod', e.target.value)}><option value="quarterly">按季</option><option value="monthly">按月</option></select></label>
          <label>主管税务机关<input value={profile.taxOffice ?? ''} onChange={(e) => setField('taxOffice', e.target.value)} placeholder="电子税务局显示的主管税务机关" /></label>
        </div>
        <div className="section-title small-title">银行账户</div>
        <div className="form-grid two">
          <label>开户行<input value={profile.bankName ?? ''} onChange={(e) => setField('bankName', e.target.value)} placeholder="中国工商银行XX支行" /></label>
          <label>银行账号<input value={profile.bankAccountNo ?? ''} onChange={(e) => setField('bankAccountNo', e.target.value)} placeholder="个体户银行结算账户账号" /></label>
        </div>
        <div className="button-row"><button onClick={saveProfile}>保存主体档案</button></div>
      </section>

      <section className="card form-card">
        <div className="section-title">备份与迁移</div>
        <label>备份文件路径</label>
        <div className="inline-form">
          <input className="wide" placeholder="D:/backup/indiebiz.ibizenc" value={path} onChange={(e) => setPath(e.target.value)}/>
          <button className="secondary" onClick={() => chooseExportPath(true)}>选择导出位置</button>
          <button className="secondary" onClick={chooseImportPath}>选择导入文件</button>
        </div>
        <label>加密密码</label>
        <div className="inline-form">
          <input className="wide" type="password" placeholder="加密备份密码，至少 8 位" value={password} onChange={(e) => setPassword(e.target.value)}/>
        </div>
        <div className="button-row">
          <button onClick={exportEncrypted}>导出加密备份</button>
          <button className="secondary" onClick={importEncrypted}>导入加密备份</button>
          <button className="secondary" onClick={exportBackup}>导出普通备份</button>
          <button className="secondary" onClick={importBackup}>导入普通备份</button>
        </div>
        {message ? <p className="hint">{message}</p> : null}
      </section>

      <section className="card">
        <div className="section-title">安全建议</div>
        <ul>
          <li>日常使用优先导出加密备份，密码遗失后无法恢复。</li>
          <li>完成季度申报、年报提交、月末结账后，立即导出一份新备份。</li>
          <li>导入备份后建议重启应用，避免页面缓存旧数据。</li>
        </ul>
      </section>
    </div>
  );
}
