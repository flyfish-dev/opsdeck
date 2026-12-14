// A report is written only after every source gate succeeds on this exact checkout.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const tauri = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
const cargo = await readFile('src-tauri/Cargo.toml', 'utf8');
const cargoLock = await readFile('src-tauri/Cargo.lock', 'utf8');
if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || [lock.version, lock.packages[''].version, tauri.version,
  cargo.match(/\[package\][\s\S]*?\nversion = "([^"]+)"/)?.[1],
  cargoLock.match(/name = "indiebiz-manager"\r?\nversion = "([^"]+)"/)?.[1]].some(v => v !== pkg.version)) {
  throw new Error('Release versions disagree: package, npm lock, Tauri, Cargo and Cargo.lock must match.');
}
if (process.argv.includes('--versions-only')) process.exit(0);
const checks = {};
for (const [name, command, args] of [
  ['build-identity', process.platform === 'win32' ? 'python' : 'python3', ['scripts/build-identity.py', '--check']],
  ['native-updater-tests', 'cargo', ['test', '--locked', '--all-targets', '--manifest-path', 'native-updater/Cargo.toml']],
  ['native-cloud-tests', 'cargo', ['test', '--locked', '--all-targets', '--manifest-path', 'native-cloud/Cargo.toml']],
  ['typecheck', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']],
  ['business-tests', process.execPath, ['scripts/test.mjs']],
  ['release-tests', process.platform === 'win32' ? 'python' : 'python3', ['-m', 'unittest', 'discover', '-s', 'scripts/tests']],
  ['build', process.execPath, ['node_modules/typescript/bin/tsc']],
  ['frontend-build', process.execPath, ['node_modules/vite/bin/vite.js', 'build']],
  ['gateway-build', process.execPath, ['scripts/build-server.mjs']],
  ['local-server-startup', process.execPath, ['scripts/check-local-server.mjs']],
]) {
  const result = spawnSync(command, args, {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024});
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.error || result.status !== 0) throw result.error || new Error(`${name} failed (${result.status})`);
  const native = name.startsWith('native-');
  const count = native
    ? [...(result.stdout || '').matchAll(/test result: ok\. (\d+) passed;/g)].reduce((sum, match) => sum + Number(match[1]), 0)
    : result.stdout?.match(/(?:#|ℹ)\s*tests\s+(\d+)/)?.[1];
  checks[name] = {status: 'passed', detail: native
    ? `${count ?? 'Native'} tests passed on Rust`
    : name === 'build-identity' ? 'Build identity matches this checkout and workflow context'
    : count ? `${count} tests passed on Node ${process.version}` : `Passed on Node ${process.version}`};
}
await mkdir('artifacts/verification', {recursive: true});
await writeFile('artifacts/verification/source.json', JSON.stringify({schemaVersion: 1, version: pkg.version,
  sourceCommit: process.env.GITHUB_SHA || null, runId: process.env.GITHUB_RUN_ID || null, checks}, null, 2) + '\n');
