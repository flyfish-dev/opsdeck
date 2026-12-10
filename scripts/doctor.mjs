import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

function run(cmd, args = []) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch { return null; }
}
function ok(label, value) { console.log(`✅ ${label}: ${value}`); }
function warn(label, value) { console.log(`⚠️  ${label}: ${value}`); }
function fail(label, value) { console.log(`❌ ${label}: ${value}`); process.exitCode = 1; }
function mustContain(file, text, label) {
  const body = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (body.includes(text)) ok(label, text); else fail(label, `缺少 ${text}`);
}

const version=JSON.parse(readFileSync('package.json','utf8')).version;
console.log(`OpsDeck v${version} 环境检查（本机网关建议 Node.js 24+）`);
ok('Node', run('node', ['-v']) ?? 'not found');
ok('npm', run('npm', ['-v']) ?? 'not found');
const rustc = run('rustc', ['--version']);
const cargo = run('cargo', ['--version']);
if (rustc) ok('rustc', rustc); else warn('rustc', '未安装；仅构建原生桌面包时需要，本机网页与报税网关不需要 Rust。');
if (cargo) ok('cargo', cargo); else warn('cargo', '未安装；本机网页与报税网关可正常使用。');
const active = run('rustup', ['show', 'active-toolchain']);
if (active) ok('Rust toolchain', active); else warn('Rust toolchain', '未检测到 rustup，若 cargo 可用也可以继续。');
const rustflags = process.env.RUSTFLAGS ?? '';
if (rustflags) warn('RUSTFLAGS', rustflags); else ok('RUSTFLAGS', '未设置');

mustContain('src-tauri/Cargo.toml', 'tauri = { version = "=2.11.2"', 'Tauri Rust 主包');
mustContain('src-tauri/Cargo.toml', 'tauri-runtime = "=2.11.2"', 'Tauri runtime 锁定');
mustContain('package.json', '"@tauri-apps/api": "2.11.0"', 'Tauri JS API');
mustContain('package.json', '"@tauri-apps/cli": "2.11.2"', 'Tauri JS CLI');

const required = [
  'src-tauri/icons/icon.png',
  'src-tauri/icons/32x32.png',
  'src-tauri/icons/128x128.png',
  'src-tauri/icons/128x128@2x.png',
  'src-tauri/icons/icon.ico',
  'src-tauri/icons/icon.icns',
  'src-tauri/migrations/001_init.sql',
  'src/App.tsx',
  'src/components/Layout.tsx',
  'src/pages/HelpCenter.tsx',
  'src/pages/TaxIntegration.tsx',
  'src-tauri/src/tax_integration.rs',
];
for (const file of required) {
  if (existsSync(path.resolve(file))) ok('文件', file);
  else fail('缺少文件', file);
}
console.log('检查完成。使用网页与报税网关：npm ci && npm run build && npm start。原生开发还需安装 Rust 与系统图形依赖。');
