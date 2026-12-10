import type { PlatformState } from '../core/types';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const MAX_BACKUP_BYTES=160*1024*1024;
const checkedSize=(bytes:Uint8Array)=>{if(bytes.byteLength>MAX_BACKUP_BYTES)throw new Error('备份包超过160 MB，未生成无法恢复的文件。请先整理归档资料。');return bytes;};
export interface BackupBlob { hash: string; content: string; }
export interface BackupPayload { schema: 'indiebiz.backup.v9'; createdAt: string; state: PlatformState; blobs: BackupBlob[]; }
interface PlainBackup { format: 'indiebiz-portable-v9'; sha256: string; payload: string; }
interface EncryptedBackup { format: 'indiebiz-encrypted-v9'; kdf: 'PBKDF2-SHA256'; iterations: number; salt: string; iv: string; data: string; }

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}
export function fromBase64(value: string): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw new Error('备份附件编码损坏。');
  return Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}
async function backupKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function encodeBackup(payload: BackupPayload, password?: string): Promise<Uint8Array> {
  const json = JSON.stringify(payload);
  const plain: PlainBackup = { format: 'indiebiz-portable-v9', sha256: await sha256(encoder.encode(json)), payload: json };
  const bytes = encoder.encode(JSON.stringify(plain));
  if (!password) return checkedSize(bytes);
  if (password.length < 8) throw new Error('备份密码至少需要8个字符。');
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const iterations = 310_000;
  const key = await backupKey(password, salt, iterations);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode('indiebiz.backup.v9') }, key, bytes));
  const envelope: EncryptedBackup = { format: 'indiebiz-encrypted-v9', kdf: 'PBKDF2-SHA256', iterations, salt: toBase64(salt), iv: toBase64(iv), data: toBase64(encrypted) };
  return checkedSize(encoder.encode(JSON.stringify(envelope)));
}
export async function decodeBackup(bytes: Uint8Array, password?: string): Promise<BackupPayload> {
  checkedSize(bytes);
  let envelope: PlainBackup | EncryptedBackup;
  try { envelope = JSON.parse(decoder.decode(bytes)); } catch { throw new Error('不是有效的v0.9备份文件；旧版.ibizbak请先使用旧版恢复后由桌面端迁移。'); }
  if (envelope?.format === 'indiebiz-encrypted-v9') {
    if (!password) throw new Error('这是加密备份，请填写备份密码。');
    if (envelope.kdf !== 'PBKDF2-SHA256' || envelope.iterations !== 310_000) throw new Error('不支持此备份的加密参数。');
    const salt = fromBase64(envelope.salt), iv = fromBase64(envelope.iv);
    if (salt.length !== 16 || iv.length !== 12) throw new Error('备份加密头损坏。');
    try {
      const key = await backupKey(password, salt, envelope.iterations);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode('indiebiz.backup.v9') }, key, fromBase64(envelope.data));
      envelope = JSON.parse(decoder.decode(plain));
    } catch { throw new Error('密码不正确，或备份文件已经损坏。原账套没有改变。'); }
  }
  if (envelope?.format !== 'indiebiz-portable-v9' || typeof envelope.payload !== 'string') throw new Error('不支持的备份格式。');
  if (await sha256(encoder.encode(envelope.payload)) !== envelope.sha256) throw new Error('备份校验失败，文件内容不完整。');
  const payload = JSON.parse(envelope.payload) as BackupPayload;
  if (payload?.schema !== 'indiebiz.backup.v9' || !Array.isArray(payload.blobs) || payload.state?.schemaVersion !== 9 || !Array.isArray(payload.state.attachments)) throw new Error('账套版本不匹配。');
  const sizes = new Map<string,number>();
  for (const blob of payload.blobs) {
    if (!blob || typeof blob.hash !== 'string' || typeof blob.content !== 'string' || sizes.has(blob.hash)) throw new Error('备份含重复或无效附件。');
    const content = fromBase64(blob.content);
    if (content.byteLength > 25 * 1024 * 1024 || await sha256(content) !== blob.hash) throw new Error('附件校验失败，停止恢复。');
    sizes.set(blob.hash,content.byteLength);
  }
  for (const attachment of payload.state.attachments) {
    if (!attachment || typeof attachment.sha256 !== 'string' || !sizes.has(attachment.sha256)) throw new Error(`备份缺少附件原件：${attachment?.name??'无效附件'}`);
    if (attachment.size !== sizes.get(attachment.sha256)) throw new Error(`附件大小与原件不一致，停止恢复：${attachment.name}`);
  }
  return payload;
}
