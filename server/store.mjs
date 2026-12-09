import { constants } from 'node:fs';
import { open, mkdir, lstat, chmod, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { canonicalJson, hashJson, recoverInterruptedJobs, validateTaxStoreState, TaxWorkflowError } from './workflow.mjs';

const FORMAT = 'opsdeck-tax-ledger-v1';
const MAX_BYTES = 64 * 1024 * 1024;
function error(code, message) { return new TaxWorkflowError(code, message); }
async function readPrivateFile(file, maxBytes = MAX_BYTES) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw error('INVALID_STORE', '申报任务文件无效或超出大小限制。');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}
async function syncDirectory(directory) {
  // Windows does not implement fsync on directory handles; rename remains atomic there.
  if (process.platform === 'win32') return;
  const handle = await open(directory, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (cause) { return cause.code !== 'ESRCH'; }
}
async function createLock(file) {
  const handle = await open(file, 'wx', 0o600);
  const owner = { pid: process.pid, host: hostname(), token: randomUUID(), createdAt: new Date().toISOString() };
  try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); }
  catch (cause) { await handle.close(); await unlink(file).catch(() => {}); throw cause; }
  await handle.close(); return owner;
}
async function readLock(file) {
  let owner;
  try { owner = JSON.parse(await readPrivateFile(file, 4096)); }
  catch (cause) { if (cause.code === 'ENOENT') return null; throw error('STORE_LOCK_INVALID', '本机申报锁文件损坏；请确认网关已经停止后保留任务数据并处理锁文件。'); }
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.host !== 'string' || typeof owner.token !== 'string') throw error('STORE_LOCK_INVALID', '本机申报锁信息无效，请勿启动多个网关。');
  return owner;
}
async function releaseLock(file, owner) {
  const current = await readLock(file);
  if (current?.token === owner.token) await unlink(file);
}
async function acquireLock(file) {
  try { return await createLock(file); }
  catch (cause) { if (cause.code !== 'EEXIST') throw cause; }
  const prior = await readLock(file);
  if (!prior) return createLock(file);
  if (prior.host !== hostname() || processAlive(prior.pid)) throw error('STORE_LOCKED', '另一个网关正在使用申报任务库，请关闭它后再启动。');
  // A separate exclusive reclaim lock prevents two restarts from removing each other's lock.
  const reclaimFile = `${file}.reclaim`;
  let reclaim;
  try { reclaim = await createLock(reclaimFile); }
  catch (cause) { if (cause.code === 'EEXIST') throw error('STORE_LOCKED', '另一个进程正在恢复申报任务锁，请稍后重试。'); throw cause; }
  try {
    const latest = await readLock(file);
    if (latest && (latest.token !== prior.token || latest.host !== hostname() || processAlive(latest.pid))) throw error('STORE_LOCKED', '申报任务库锁已由其他进程接管。');
    if (latest) await unlink(file);
    // If another ordinary start wins this open, fail closed without touching its lock.
    try { return await createLock(file); }
    catch (cause) { if (cause.code === 'EEXIST') throw error('STORE_LOCKED', '另一个网关已启动并接管申报任务库。'); throw cause; }
  } finally { await releaseLock(reclaimFile, reclaim); }
}
async function atomicWrite(file, state) {
  const serialized = canonicalJson({ format: FORMAT, checksum: hashJson(state), state });
  if (Buffer.byteLength(serialized, 'utf8') > MAX_BYTES) throw error('STORE_TOO_LARGE', '申报任务库超过 64 MB，请先导出归档记录并由管理员处理；当前提交尚未发送。');
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(serialized, 'utf8');
    await handle.sync(); await handle.close(); handle = undefined;
    await rename(temporary, file);
    await chmod(file, 0o600);
    await syncDirectory(path.dirname(file));
  } finally {
    if (handle) await handle.close();
    await unlink(temporary).catch(cause => { if (cause.code !== 'ENOENT') throw cause; });
  }
}
function clone(value) { return JSON.parse(canonicalJson(value)); }

/**
 * Single-writer durable task store. It never silently resets damaged records.
 * transact mutators must not perform external calls: save begin_submit first,
 * then call the provider, then save the acknowledgement in a second transaction.
 */
export async function openTaxStore({ directory, filename = 'tax-jobs.json' }) {
  if (typeof directory !== 'string' || !directory.trim() || !/^[a-zA-Z0-9_.-]+\.json$/.test(filename)) throw error('INVALID_STORE_PATH', '申报任务库路径无效。');
  const folder = path.resolve(directory);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(folder);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw error('INVALID_STORE_PATH', '申报任务库必须是本机真实目录，不能是符号链接。');
  await chmod(folder, 0o700);
  const file = path.join(folder, filename), lockPath = `${file}.lock`;
  const lock = await acquireLock(lockPath);
  let state;
  try {
    let text;
    try { text = await readPrivateFile(file); }
    catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
      const at = new Date().toISOString();
      state = { schemaVersion: 1, revision: 0, createdAt: at, updatedAt: at, jobs: [] };
      await atomicWrite(file, state);
    }
    if (text !== undefined) {
      let envelope;
      try { envelope = JSON.parse(text); } catch { throw error('INVALID_STORE', '申报任务库无法解析，请从已核验的备份恢复；系统不会清空原有数据。'); }
      if (!envelope || envelope.format !== FORMAT || !envelope.state || hashJson(envelope.state) !== envelope.checksum) throw error('INVALID_STORE', '申报任务库摘要校验失败，已停止操作以保留原始记录。');
      validateTaxStoreState(envelope.state); state = envelope.state;
      await chmod(file, 0o600);
      const recovered = recoverInterruptedJobs(state.jobs);
      if (canonicalJson(recovered) !== canonicalJson(state.jobs)) {
        state = { ...state, jobs: recovered, revision: state.revision + 1, updatedAt: new Date().toISOString() };
        validateTaxStoreState(state); await atomicWrite(file, state);
      }
    }
  } catch (cause) { await releaseLock(lockPath, lock); throw cause; }
  let tail = Promise.resolve(), closing = false, fatal;
  function assertOpen() {
    if (closing) throw error('STORE_CLOSED', '申报任务库已关闭。');
    if (fatal) throw error('STORE_IO_FAILED', '申报任务写入出现异常，网关已停止继续操作。请重启并核查任务状态，不能直接重新提交。');
  }
  return {
    async read() { assertOpen(); await tail; assertOpen(); return clone(state); },
    transact(mutator, expectedRevision) {
      try { assertOpen(); if (typeof mutator !== 'function') throw error('INVALID_MUTATOR', '任务库操作无效。'); }
      catch (cause) { return Promise.reject(cause); }
      const task = tail.then(async () => {
        if (fatal) throw error('STORE_IO_FAILED', '申报任务库写入失败，已停止继续操作。');
        if (expectedRevision !== undefined && expectedRevision !== state.revision) throw error('STORE_CONFLICT', '申报任务库已更新，请重新读取后操作。');
        const draft = clone(state);
        const returned = await mutator(draft);
        const next = returned === undefined ? draft : returned;
        if (!next || next.schemaVersion !== 1 || next.createdAt !== state.createdAt) throw error('INVALID_STORE', '不可替换任务库标识或版本。');
        next.revision = state.revision + 1; next.updatedAt = new Date().toISOString();
        validateTaxStoreState(next);
        try { await atomicWrite(file, next); }
        catch (cause) { fatal = cause; throw cause; }
        state = clone(next);
        return clone(state);
      });
      tail = task.then(() => {}, () => {});
      return task;
    },
    async close() {
      if (closing) return;
      closing = true; await tail; await releaseLock(lockPath, lock);
    },
  };
}
