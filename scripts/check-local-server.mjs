// Exercise the actual built web/gateway entry point in an isolated test directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const probe = createServer();
await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
const port = probe.address().port;
await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
const data = await mkdtemp(join(tmpdir(), 'opsdeck-startup-'));
const child = spawn(process.execPath, ['scripts/serve.mjs'], {env: {...process.env,
  OPSDECK_PORT: String(port), OPSDECK_DATA_DIR: data, QXY_SUBMISSION_ENABLED: 'false', QXY_APP_KEY: '', QXY_APP_SECRET: '',
}, stdio: ['ignore', 'pipe', 'pipe']});
const exited = new Promise(resolve => child.once('exit', resolve));
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Local startup timed out')), 10000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Local server exited before readiness (${code})`)); });
    let output = '';
    child.stdout.on('data', buffer => {
      output += String(buffer);
      if (output.includes('已启动')) { clearTimeout(timer); resolve(); }
    });
    child.stderr.on('data', buffer => process.stderr.write(buffer));
  });
  const origin = `http://127.0.0.1:${port}`;
  const page = await fetch(origin + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') || '', /connect-src 'self'/);
  assert.match(await page.text(), /id="root"/);
  const headers = {'X-OpsDeck-Client': '1'};
  const status = await fetch(origin + '/api/tax/status', {headers});
  assert.equal(status.status, 200);
  const body = await status.json();
  assert.equal(body.submissionEnabled, false);
  assert.equal(body.credentialsConfigured, false);
  const missingClient = await fetch(origin + '/api/tax/status');
  assert.equal((await missingClient.json()).error.code, 'CLIENT_HEADER_REQUIRED');
  const crossOrigin = await fetch(origin + '/api/tax/status', {headers: {...headers, Origin: 'https://unrelated.example'}});
  assert.equal((await crossOrigin.json()).error.code, 'CROSS_ORIGIN');
  const missingCsrf = await fetch(origin + '/api/tax/discover', {method: 'POST', headers: {...headers, 'Content-Type': 'application/json'}, body: '{}'});
  assert.equal((await missingCsrf.json()).error.code, 'SESSION_EXPIRED');
  const jobs = await fetch(origin + '/api/tax/jobs', {headers});
  assert.equal(jobs.status, 200);
  assert.deepEqual(await jobs.json(), []);
  console.log('Built local web/gateway startup passed: UI HTTP, CSP, disabled submission, empty isolated store, client/origin/CSRF guards. No provider request sent.');
} finally {
  if (child.exitCode === null) child.kill('SIGTERM');
  await exited;
  await rm(data, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
}
