/** Real native client ↔ local HTTP ↔ workerd/SQLite DO/R2 acceptance.
 * Synthetic invitations exist only in an owner-only temporary file. The Worker
 * is unmodified; this test-only HTTP bridge sends it its fixed production URL.
 */
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://sync.opsdeck.flyfish.group';
const testName = 'cloud_engine::tests::real_workerd_roundtrip';
const directory = await mkdtemp(join(tmpdir(), 'opsdeck-cloud-native-'));
await chmod(directory, 0o700);
const fixture = join(directory, 'fixture.json'), privateLog = join(directory, 'native-test.log');
const id = randomBytes(16).toString('hex'), token = randomBytes(32).toString('base64url');
const registry = { schema: 1, vaults: { [id]: { invitationHash: createHash('sha256').update(token).digest('hex'), quotaBytes: 20 * 1024 * 1024 } } };
let mf, server, passed = false;
const stats = { requests: 0, acceptedObjectUploads: 0, successfulObjectReads: 0, acceptedSnapshots: 0, conflicts: 0 };
try {
  const bundled = await build({ entryPoints: [fileURLToPath(new URL('../worker/index.mjs', import.meta.url))], bundle: true,
    format: 'esm', platform: 'browser', write: false, external: ['cloudflare:workers'],
    plugins: [{ name: 'isolated-native-fixture', setup(builder) {
      builder.onLoad({ filter: /vaults\.json$/ }, () => ({ contents: JSON.stringify(registry), loader: 'json' }));
    } }] });
  mf = new Miniflare(convertV4MiniflareOptions({ name: 'opsdeck-cloud-native-test', script: bundled.outputFiles[0].text,
    modules: true, compatibilityDate: '2026-12-12', durableObjects: { VAULTS: { className: 'CloudVault', useSQLite: true } },
    r2Buckets: ['CLOUD_DATA'], cf: false }));
  await mf.ready;
  server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://127.0.0.1').pathname + new URL(request.url, 'http://127.0.0.1').search;
      const headers = {};
      for (const key of ['authorization', 'content-type', 'content-length']) if (request.headers[key]) headers[key] = request.headers[key];
      const hasBody = !['GET', 'HEAD'].includes(request.method);
      const result = await mf.dispatchFetch(origin + path, { method: request.method, headers,
        ...(hasBody ? { body: Readable.toWeb(request), duplex: 'half' } : {}) });
      stats.requests++;
      if (/\/objects\/[0-9a-f]{64}$/.test(path) && result.ok) {
        if (request.method === 'PUT') stats.acceptedObjectUploads++;
        if (request.method === 'GET') stats.successfulObjectReads++;
      }
      if (path.endsWith('/snapshots') && request.method === 'POST' && result.status === 201) stats.acceptedSnapshots++;
      if (result.status === 409) stats.conflicts++;
      response.writeHead(result.status, Object.fromEntries(result.headers));
      if (result.body) Readable.fromWeb(result.body).on('error', () => response.destroy()).pipe(response);
      else response.end();
    } catch {
      if (!response.headersSent) response.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end('{"code":"LOCAL_TEST_BRIDGE_FAILURE"}');
    }
  });
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', accept); });
  const address = server.address();
  await writeFile(fixture, JSON.stringify({ origin: `http://127.0.0.1:${address.port}/v1`, invitation: `ODI1.${id}.${token}` }), { mode: 0o600, flag: 'wx' });
  const env = { ...process.env, OPSDECK_CLOUD_TEST_FIXTURE: fixture };
  for (const key of Object.keys(env)) if (key.startsWith('CLOUDFLARE_') || key.startsWith('R2_') || key === 'OPSDECK_R2_API_TOKEN') delete env[key];
  const output = [];
  const exitCode = await new Promise((accept, reject) => {
    const child = spawn('cargo', ['test', '--locked', '--manifest-path', 'native-cloud/Cargo.toml', testName,
      '--', '--ignored', '--exact', '--nocapture'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 1200000 });
    child.stdout.on('data', bytes => output.push(bytes)); child.stderr.on('data', bytes => output.push(bytes));
    child.once('error', reject); child.once('exit', accept);
  });
  const text = Buffer.concat(output).toString('utf8');
  await writeFile(privateLog, text, { mode: 0o600, flag: 'wx' });
  passed = exitCode === 0 && /test result: ok\. 1 passed; 0 failed;/.test(text)
    && text.includes(testName) && stats.acceptedObjectUploads > 0 && stats.successfulObjectReads > 0 && stats.acceptedSnapshots > 0;
  const receipt = { schemaVersion: 1, success: passed, mode: 'synthetic-native-workerd-roundtrip', nativeTest: testName,
    actualRuntime: 'workerd + SQLite Durable Object + R2', productionNetwork: false, ...stats };
  if (process.env.OPSDECK_CLOUD_TEST_RESULT) await writeFile(resolve(process.env.OPSDECK_CLOUD_TEST_RESULT), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(receipt));
  if (!passed) throw new Error('Exact native cloud roundtrip did not pass; private diagnostics: ' + privateLog);
} catch (error) {
  // Never print captured test output: a failing assertion might contain a
  // fixture authorization header. Only an owner-only log is retained on error.
  const safe = error instanceof Error && error.message.startsWith('Exact native cloud roundtrip did not pass;')
    ? error.message : 'Native cloud acceptance could not run; no fixture values were emitted.';
  console.error(safe); process.exitCode = 1;
} finally {
  await rm(fixture, { force: true });
  if (server) { server.closeAllConnections(); await new Promise(accept => server.close(accept)); }
  await mf?.dispose();
  if (passed) await rm(directory, { recursive: true, force: true });
}
