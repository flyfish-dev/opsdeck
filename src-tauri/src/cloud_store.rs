//! SQLite cloud outbox and immutable, verified snapshot inputs. No networking or keys.
//! Financial saves queue only a local revision, atomically with the financial document.
//! Encrypted chunk caching uses a separate SQLite connection/database supplied by the
//! native service, so large cache transactions do not lock the main financial database.
use crate::cloud_crypto::{self, DerivedKeys};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{self, Write},
};
use uuid::Uuid;
use zeroize::Zeroizing;
#[path = "cloud_queue.rs"]
mod cloud_queue;

pub const MAX_BACKUP_BYTES: usize = 160 * 1024 * 1024;
pub const MAX_DOCUMENT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
const MAX_REVISION: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudState {
    pub vault_id: Option<String>,
    pub enabled: bool,
    pub paused: bool,
    pub binding_id: Option<String>,
    pub head_snapshot_id: Option<String>,
    pub last_synced_revision: Option<i64>,
    pub last_synced_at: Option<String>,
    pub last_synced_content_sha256: Option<String>,
    pub pending_revision: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadTicket {
    pub vault_id: String,
    pub binding_id: String,
    pub snapshot_id: String,
    pub revision: i64,
    pub base_snapshot_id: Option<String>,
    pub content_sha256: String,
    pub created_at: String,
}

/// Plaintext exists in memory only; do not serialize this structure into a spool/log.
pub struct SnapshotBlob {
    pub hash: String,
    pub bytes: Vec<u8>,
}
pub struct SnapshotData {
    pub revision: i64,
    pub created_at: String,
    pub document_json: String,
    pub blobs: Vec<SnapshotBlob>,
    pub content_sha256: String,
}
pub struct CachedChunk {
    pub plaintext_sha256: String,
    pub plaintext_size: usize,
    pub cipher_sha256: String,
    pub ciphertext: Vec<u8>,
}

pub fn init(conn: &Connection) -> Result<(), String> {
    cloud_queue::init(conn)
}

fn valid_revision(revision: i64) -> Result<(), String> {
    if !(1..=MAX_REVISION).contains(&revision) {
        return Err("云备份的本地版本无效。".into());
    }
    Ok(())
}
fn valid_head(head: Option<&str>) -> Result<(), String> {
    if head.is_some_and(|value| !cloud_crypto::valid_hex(value, 32)) {
        return Err("云备份快照标识无效。".into());
    }
    Ok(())
}

/// Called inside the SAME save transaction, including explicit recovery/restore.
/// Queueing before opt-in is purely local; the service must require enabled && !paused.
pub fn queue_saved_revision(tx: &Transaction<'_>, key: &str, revision: i64) -> Result<(), String> {
    cloud_queue::queue_saved_revision(tx, key, revision)
}

fn state_row(conn: &Connection) -> Result<CloudState, String> {
    let result = conn.query_row("SELECT vault_id,enabled,paused,binding_id,head_snapshot_id,last_synced_revision,last_synced_at,last_synced_content_sha256,
        (SELECT revision FROM cloud_outbox WHERE workspace_key='main') FROM cloud_state WHERE workspace_key='main'", [], |row| {
        Ok(CloudState { vault_id:row.get(0)?,enabled:row.get(1)?,paused:row.get(2)?,binding_id:row.get(3)?,head_snapshot_id:row.get(4)?,
            last_synced_revision:row.get(5)?,last_synced_at:row.get(6)?,last_synced_content_sha256:row.get(7)?,pending_revision:row.get(8)? })
    }).map_err(|e| format!("无法读取本机云备份状态：{e}"))?;
    if let Some(vault) = &result.vault_id {
        cloud_crypto::validate_vault_id(vault)?;
    }
    valid_head(result.binding_id.as_deref())?;
    valid_head(result.head_snapshot_id.as_deref())?;
    if result.vault_id.is_some() != result.binding_id.is_some()
        || (result.enabled && result.vault_id.is_none())
    {
        return Err("本机云备份绑定信息不完整，未启动同步。".into());
    }
    if let Some(revision) = result.pending_revision {
        valid_revision(revision)?;
    }
    if let Some(revision) = result.last_synced_revision {
        valid_revision(revision)?;
    }
    if result
        .last_synced_content_sha256
        .as_ref()
        .is_some_and(|hash| !cloud_crypto::valid_hex(hash, 64))
    {
        return Err("本机云备份确认记录已损坏。".into());
    }
    Ok(result)
}
pub fn status(conn: &Connection) -> Result<CloudState, String> {
    init(conn)?;
    state_row(conn)
}

/// Bind once, without trusting a remote head or resetting any prior acknowledgement.
/// Restoring an existing vault is a separate explicitly verified operation.
pub fn enable(conn: &mut Connection, vault_id: &str) -> Result<CloudState, String> {
    cloud_crypto::validate_vault_id(vault_id)?;
    crate::platform_store::init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let prior = state_row(&tx)?;
    if prior.vault_id.as_deref().is_some_and(|old| old != vault_id) {
        return Err("本机账套已经绑定另一云端仓库；不能自动重置绑定或云端版本。".into());
    }
    let newly_enabled = prior.vault_id.is_none() || !prior.enabled;
    let binding = prior
        .binding_id
        .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
    tx.execute(
        "UPDATE cloud_state SET vault_id=?1,binding_id=?2,enabled=1 WHERE workspace_key='main'",
        params![vault_id, binding],
    )
    .map_err(|e| e.to_string())?;
    if newly_enabled {
        let revision: Option<i64> = tx
            .query_row(
                "SELECT revision FROM platform_documents WHERE workspace_key='main'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(revision) = revision {
            if prior.last_synced_revision != Some(revision) {
                queue_saved_revision(&tx, "main", revision)?;
            }
        }
    }
    let state = state_row(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(state)
}

pub fn disable(conn: &mut Connection) -> Result<CloudState, String> {
    init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE cloud_state SET enabled=0 WHERE workspace_key='main'",
        [],
    )
    .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(state)
}
pub fn set_paused(conn: &mut Connection, paused: bool) -> Result<CloudState, String> {
    init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE cloud_state SET paused=?1 WHERE workspace_key='main'",
        [paused],
    )
    .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(state)
}

fn upload_row(conn: &Connection) -> Result<Option<UploadTicket>, String> {
    conn.query_row("SELECT vault_id,binding_id,snapshot_id,revision,base_snapshot_id,content_sha256,created_at FROM cloud_uploads WHERE workspace_key='main'",[],|r|
        Ok(UploadTicket{vault_id:r.get(0)?,binding_id:r.get(1)?,snapshot_id:r.get(2)?,revision:r.get(3)?,base_snapshot_id:r.get(4)?,content_sha256:r.get(5)?,created_at:r.get(6)?}))
        .optional().map_err(|e|e.to_string())
}
pub fn pending_upload(conn: &Connection) -> Result<Option<UploadTicket>, String> {
    init(conn)?;
    upload_row(conn)
}

/// Register only after the encrypted manifest/objects have been durably spooled.
/// The ticket's revision is local to this binding, never a revision received from a peer.
pub fn begin_upload(
    conn: &mut Connection,
    vault_id: &str,
    snapshot_id: &str,
    revision: i64,
    base_snapshot_id: Option<&str>,
    content_sha256: &str,
) -> Result<UploadTicket, String> {
    cloud_crypto::validate_vault_id(vault_id)?;
    valid_head(Some(snapshot_id))?;
    valid_head(base_snapshot_id)?;
    valid_revision(revision)?;
    if !cloud_crypto::valid_hex(content_sha256, 64) {
        return Err("云备份内容校验值无效。".into());
    }
    crate::platform_store::init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    if !state.enabled || state.paused || state.vault_id.as_deref() != Some(vault_id) {
        return Err("云备份未启用、已暂停或仓库绑定不一致。".into());
    }
    if state.head_snapshot_id.as_deref() != base_snapshot_id {
        return Err("本机已确认的云端版本发生变化，请重新核验。".into());
    }
    if state
        .pending_revision
        .is_none_or(|pending| pending < revision)
    {
        return Err("该本地版本没有待同步记录。".into());
    }
    let current: i64 = tx
        .query_row(
            "SELECT revision FROM platform_documents WHERE workspace_key='main'",
            [],
            |r| r.get(0),
        )
        .map_err(|_| "正式账套尚未保存。")?;
    if current < revision {
        return Err("云备份版本超过本机账套当前版本。".into());
    }
    let ticket = UploadTicket {
        vault_id: vault_id.into(),
        binding_id: state.binding_id.ok_or("云备份绑定记录缺失。")?,
        snapshot_id: snapshot_id.into(),
        revision,
        base_snapshot_id: base_snapshot_id.map(str::to_owned),
        content_sha256: content_sha256.into(),
        created_at: Utc::now().to_rfc3339(),
    };
    if let Some(existing) = upload_row(&tx)? {
        if existing.vault_id == ticket.vault_id
            && existing.binding_id == ticket.binding_id
            && existing.snapshot_id == ticket.snapshot_id
            && existing.revision == ticket.revision
            && existing.base_snapshot_id == ticket.base_snapshot_id
            && existing.content_sha256 == ticket.content_sha256
        {
            return Ok(existing);
        }
        return Err("已有云备份结果尚未确认，请先核验该任务，不能覆盖待确认任务。".into());
    }
    tx.execute("INSERT INTO cloud_uploads(workspace_key,vault_id,binding_id,snapshot_id,revision,base_snapshot_id,content_sha256,created_at) VALUES('main',?1,?2,?3,?4,?5,?6,?7)",
        params![ticket.vault_id,ticket.binding_id,ticket.snapshot_id,ticket.revision,ticket.base_snapshot_id,ticket.content_sha256,ticket.created_at]).map_err(|e|e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(ticket)
}

fn same_binding(state: &CloudState, ticket: &UploadTicket) -> bool {
    state.vault_id.as_deref() == Some(&ticket.vault_id)
        && state.binding_id.as_deref() == Some(&ticket.binding_id)
}
pub fn ack_upload(conn: &mut Connection, ticket: &UploadTicket) -> Result<CloudState, String> {
    init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    if !same_binding(&state, ticket) {
        return Err("云备份确认属于另一仓库或绑定，未改变本机队列。".into());
    }
    let current = upload_row(&tx)?;
    if current.is_none()
        && state.head_snapshot_id.as_deref() == Some(&ticket.snapshot_id)
        && state.last_synced_revision == Some(ticket.revision)
        && state.last_synced_content_sha256.as_deref() == Some(&ticket.content_sha256)
    {
        return Ok(state);
    }
    if current.as_ref() != Some(ticket) || state.head_snapshot_id != ticket.base_snapshot_id {
        return Err("云备份确认与当前待确认任务不一致，未改变本机队列。".into());
    }
    tx.execute("UPDATE cloud_state SET head_snapshot_id=?1,last_synced_revision=?2,last_synced_at=?3,last_synced_content_sha256=?4 WHERE workspace_key='main'",
        params![ticket.snapshot_id,ticket.revision,Utc::now().to_rfc3339(),ticket.content_sha256]).map_err(|e|e.to_string())?;
    tx.execute(
        "DELETE FROM cloud_uploads WHERE workspace_key='main' AND snapshot_id=?1",
        [&ticket.snapshot_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM cloud_outbox WHERE workspace_key='main' AND revision<=?1",
        [ticket.revision],
    )
    .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(state)
}

/// Only after an explicit server conflict/failure is resolved; NEVER on a timeout
/// with an unknown commit result. Retains the pending document revision and ciphertext.
pub fn abandon_upload(conn: &mut Connection, ticket: &UploadTicket) -> Result<CloudState, String> {
    init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    if !same_binding(&state, ticket) || upload_row(&tx)?.as_ref() != Some(ticket) {
        return Err("待确认任务已变化，未清除任何队列。".into());
    }
    tx.execute(
        "DELETE FROM cloud_uploads WHERE workspace_key='main' AND snapshot_id=?1",
        [&ticket.snapshot_id],
    )
    .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(state)
}

/// Call only after a user-approved, fully decrypted/verified cloud restore. This sets
/// the CAS base, not an upload acknowledgement; the restore's own pending save remains.
pub fn set_base_head(
    conn: &mut Connection,
    vault_id: &str,
    head_snapshot_id: Option<&str>,
    expected_local_revision: i64,
) -> Result<CloudState, String> {
    cloud_crypto::validate_vault_id(vault_id)?;
    valid_head(head_snapshot_id)?;
    valid_revision(expected_local_revision)?;
    crate::platform_store::init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let state = state_row(&tx)?;
    if state.vault_id.as_deref() != Some(vault_id) || upload_row(&tx)?.is_some() {
        return Err("云备份绑定不一致或仍有待确认上传，未改变云端基准。".into());
    }
    let current: i64 = tx
        .query_row(
            "SELECT revision FROM platform_documents WHERE workspace_key='main'",
            [],
            |r| r.get(0),
        )
        .map_err(|_| "正式账套尚未保存。")?;
    if current != expected_local_revision {
        return Err("恢复后本机账套已变化，请重新核验云端基准。".into());
    }
    tx.execute("UPDATE cloud_state SET head_snapshot_id=?1,last_synced_revision=NULL,last_synced_at=NULL,last_synced_content_sha256=NULL WHERE workspace_key='main'",[head_snapshot_id]).map_err(|e|e.to_string())?;
    let state = state_row(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(state)
}

fn document_parts(document_json: &str) -> Result<(Value, i64, BTreeMap<String, usize>), String> {
    if document_json.len() > MAX_DOCUMENT_BYTES {
        return Err("账套数据超过64 MiB，未创建云备份。".into());
    }
    let document: Value = serde_json::from_str(document_json)
        .map_err(|_| "账套内容无法解析，未将损坏数据备份为新版本。")?;
    let revision = document
        .get("revision")
        .and_then(Value::as_i64)
        .ok_or("账套版本缺失。")?;
    valid_revision(revision)?;
    if document.get("schemaVersion").and_then(Value::as_i64) != Some(9)
        || document.get("demo").and_then(Value::as_bool) != Some(false)
    {
        return Err("云备份只接受 v0.9 格式的正式账套。".into());
    }
    for field in [
        "contracts",
        "invoices",
        "transactions",
        "vouchers",
        "filings",
        "periods",
        "attachments",
        "auditLog",
    ] {
        if !document.get(field).is_some_and(Value::is_array) {
            return Err(format!("账套缺少{field}数据，未创建云备份。"));
        }
    }
    let mut refs = BTreeMap::new();
    let mut attachment_ids = std::collections::HashSet::new();
    for attachment in document["attachments"]
        .as_array()
        .ok_or("账套附件列表无效。")?
    {
        let id = attachment
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or("账套附件标识无效。")?;
        if !attachment_ids.insert(id) {
            return Err("账套含重复附件标识，未创建云备份。".into());
        }
        let hash = attachment
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|v| cloud_crypto::valid_hex(v, 64))
            .ok_or("账套附件 SHA-256 标识无效。")?;
        let size = attachment
            .get("size")
            .and_then(Value::as_u64)
            .filter(|size| *size <= MAX_ATTACHMENT_BYTES as u64)
            .ok_or("账套附件大小无效或超过25 MiB。")? as usize;
        if let Some(prior) = refs.insert(hash.to_owned(), size) {
            if prior != size {
                return Err("相同附件校验值对应了不同大小。".into());
            }
        }
    }
    Ok((document, revision, refs))
}

/// A single deferred transaction pins the financial document and every referenced
/// blob to one SQLite snapshot, including committed WAL data not yet checkpointed.
pub fn snapshot_main(conn: &mut Connection) -> Result<SnapshotData, String> {
    snapshot_main_inner(conn, || {})
}
fn snapshot_main_inner(
    conn: &mut Connection,
    after_document: impl FnOnce(),
) -> Result<SnapshotData, String> {
    crate::platform_store::init(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(|e| e.to_string())?;
    let stored:Option<(i64,i64)>=tx.query_row("SELECT revision,length(CAST(document_json AS BLOB)) FROM platform_documents WHERE workspace_key='main'",[],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(|e|e.to_string())?;
    let (stored_revision, size) = stored.ok_or("正式账套尚未保存，未创建空白云备份。")?;
    if size < 0 || size as u64 > MAX_DOCUMENT_BYTES as u64 {
        return Err("账套数据大小无效或超过64 MiB。".into());
    }
    let document_json: String = tx
        .query_row(
            "SELECT document_json FROM platform_documents WHERE workspace_key='main'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let (_, revision, refs) = document_parts(&document_json)?;
    if revision != stored_revision {
        return Err("账套文档与存储版本不一致，未创建云备份。".into());
    }
    after_document();
    let mut blobs = Vec::with_capacity(refs.len());
    let mut encoded_budget = document_json.len();
    for (hash, expected_size) in refs {
        // Refuse oversize/corrupt rows before asking SQLite to allocate the blob.
        let size: Option<i64> = tx
            .query_row(
                "SELECT length(content) FROM platform_blobs WHERE hash=?1",
                [&hash],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if size != Some(expected_size as i64) {
            return Err("云备份缺少附件原件，或原件大小与账套记录不一致。".into());
        }
        encoded_budget = encoded_budget
            .checked_add(expected_size.div_ceil(3) * 4 + 128)
            .ok_or("云备份大小溢出。")?;
        if encoded_budget > MAX_BACKUP_BYTES {
            return Err("完整备份超过160 MiB，请先整理归档资料。".into());
        }
        let bytes: Vec<u8> = tx
            .query_row(
                "SELECT content FROM platform_blobs WHERE hash=?1",
                [&hash],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if bytes.len() != expected_size || cloud_crypto::sha256(&bytes) != hash {
            return Err("云备份附件 SHA-256 核验失败，未上传损坏原件。".into());
        }
        blobs.push(SnapshotBlob { hash, bytes });
    }
    tx.commit().map_err(|e| e.to_string())?;
    snapshot_from_parts(document_json, blobs, Utc::now().to_rfc3339())
}

/// Construct decrypted remote snapshot input with exactly the same local validation.
/// This does not write any local financial state or compare revisions between devices.
pub fn snapshot_from_parts(
    document_json: String,
    mut blobs: Vec<SnapshotBlob>,
    created_at: String,
) -> Result<SnapshotData, String> {
    blobs.sort_by(|a, b| a.hash.cmp(&b.hash));
    let (revision, content_sha256) =
        validate_snapshot_content(&document_json, &blobs, &created_at)?;
    let snapshot = SnapshotData {
        revision,
        created_at,
        document_json,
        blobs,
        content_sha256,
    };
    // Account for JSON string escaping and Base64 overhead, not just raw blob sizes.
    snapshot.encode_plain(false)?;
    Ok(snapshot)
}
fn validate_snapshot_content(
    document_json: &str,
    blobs: &[SnapshotBlob],
    created_at: &str,
) -> Result<(i64, String), String> {
    let (_, revision, refs) = document_parts(&document_json)?;
    if chrono::DateTime::parse_from_rfc3339(&created_at).is_err() {
        return Err("云备份创建时间无效。".into());
    }
    let mut found = BTreeMap::new();
    let mut budget = document_json.len();
    let mut digest = Sha256::new();
    digest.update(b"opsdeck.cloud.v1.snapshot-content|");
    digest.update((document_json.len() as u64).to_be_bytes());
    digest.update(document_json.as_bytes());
    for blob in blobs {
        if !cloud_crypto::valid_hex(&blob.hash, 64)
            || found.insert(&blob.hash, blob.bytes.len()).is_some()
        {
            return Err("云备份包含重复或无效附件。".into());
        }
        if blob.bytes.len() > MAX_ATTACHMENT_BYTES
            || refs.get(&blob.hash) != Some(&blob.bytes.len())
            || cloud_crypto::sha256(&blob.bytes) != blob.hash
        {
            return Err("云备份附件缺少引用、大小不符或校验失败。".into());
        }
        budget = budget
            .checked_add(blob.bytes.len().div_ceil(3) * 4 + 128)
            .ok_or("云备份大小溢出。")?;
        if budget > MAX_BACKUP_BYTES {
            return Err("完整备份超过160 MiB，请先整理归档资料。".into());
        }
    }
    if refs.len() != blobs.len() {
        return Err("云备份缺少账套引用的附件原件。".into());
    }
    for (hash, size) in found {
        digest.update(hash.as_bytes());
        digest.update((size as u64).to_be_bytes());
    }
    Ok((revision, format!("{:x}", digest.finalize())))
}

struct LimitedWriter {
    bytes: Option<Vec<u8>>,
    count: usize,
}
impl Write for LimitedWriter {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        let next = self
            .count
            .checked_add(input.len())
            .filter(|v| *v <= MAX_BACKUP_BYTES)
            .ok_or_else(|| io::Error::other("完整备份超过160 MiB。"))?;
        if let Some(bytes) = &mut self.bytes {
            bytes.extend_from_slice(input);
        }
        self.count = next;
        Ok(input.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl SnapshotData {
    /// Exact v9 portable envelope (plain .ibiz9), for the existing validated importer.
    pub fn to_plain_backup_bytes(&self) -> Result<Vec<u8>, String> {
        // Public fields support the native service; distrust mutations before export.
        let (revision, content_sha256) =
            validate_snapshot_content(&self.document_json, &self.blobs, &self.created_at)?;
        if revision != self.revision || content_sha256 != self.content_sha256 {
            return Err("云备份快照内容已变化，未生成恢复文件。".into());
        }
        self.encode_plain(true)
    }
    fn encode_plain(&self, retain: bool) -> Result<Vec<u8>, String> {
        #[derive(Serialize)]
        struct Blob<'a> {
            hash: &'a str,
            content: String,
        }
        #[derive(Serialize)]
        struct Payload<'a> {
            schema: &'static str,
            #[serde(rename = "createdAt")]
            created_at: &'a str,
            state: Value,
            blobs: Vec<Blob<'a>>,
        }
        #[derive(Serialize)]
        struct Plain<'a> {
            format: &'static str,
            sha256: String,
            payload: &'a str,
        }
        let payload = {
            let state: Value =
                serde_json::from_str(&self.document_json).map_err(|_| "云备份账套内容无效。")?;
            let blobs: Vec<_> = self
                .blobs
                .iter()
                .map(|blob| Blob {
                    hash: &blob.hash,
                    content: STANDARD.encode(&blob.bytes),
                })
                .collect();
            let payload = Payload {
                schema: "indiebiz.backup.v9",
                created_at: &self.created_at,
                state,
                blobs,
            };
            let mut payload_writer = LimitedWriter {
                bytes: Some(Vec::new()),
                count: 0,
            };
            serde_json::to_writer(&mut payload_writer, &payload)
                .map_err(|_| "完整备份超过160 MiB或无法编码。")?;
            String::from_utf8(payload_writer.bytes.ok_or("云备份编码失败。")?)
                .map_err(|_| "云备份编码不是 UTF-8。")?
        }; // Release the parsed document/Base64 allocations before creating the envelope.
        let plain = Plain {
            format: "indiebiz-portable-v9",
            sha256: cloud_crypto::sha256(payload.as_bytes()),
            payload: &payload,
        };
        let mut writer = LimitedWriter {
            bytes: retain.then(Vec::new),
            count: 0,
        };
        serde_json::to_writer(&mut writer, &plain)
            .map_err(|_| "完整备份超过160 MiB或无法编码。")?;
        Ok(writer.bytes.unwrap_or_default())
    }
}

/// Initialize only in the independent encrypted spool database. No plaintext data,
/// recovery code, encryption key or bearer is ever accepted by this schema.
pub fn init_spool(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS cloud_cipher_cache (
      vault_id TEXT NOT NULL, key_fingerprint TEXT NOT NULL, plaintext_sha256 TEXT NOT NULL,
      plaintext_size INTEGER NOT NULL CHECK(plaintext_size>=0 AND plaintext_size<=4194304),
      cipher_sha256 TEXT NOT NULL, ciphertext BLOB NOT NULL CHECK(length(ciphertext)>=28 AND length(ciphertext)<=4194332),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(vault_id,key_fingerprint,plaintext_sha256), UNIQUE(vault_id,key_fingerprint,cipher_sha256));")
      .map_err(|e|format!("无法初始化加密重试缓存：{e}"))
}

fn cached_row(
    conn: &Connection,
    keys: &DerivedKeys,
    hash: &str,
    by_cipher: bool,
) -> Result<Option<CachedChunk>, String> {
    let query = if by_cipher {
        "SELECT plaintext_sha256,plaintext_size,cipher_sha256,CASE WHEN length(ciphertext) BETWEEN 28 AND 4194332 THEN ciphertext ELSE NULL END FROM cloud_cipher_cache WHERE vault_id=?1 AND key_fingerprint=?2 AND cipher_sha256=?3"
    } else {
        "SELECT plaintext_sha256,plaintext_size,cipher_sha256,CASE WHEN length(ciphertext) BETWEEN 28 AND 4194332 THEN ciphertext ELSE NULL END FROM cloud_cipher_cache WHERE vault_id=?1 AND key_fingerprint=?2 AND plaintext_sha256=?3"
    };
    let row: Option<(String, i64, String, Option<Vec<u8>>)> = conn
        .query_row(
            query,
            params![keys.vault_id(), keys.key_fingerprint(), hash],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((plain_hash, size, cipher_hash, cipher)) = row else {
        return Ok(None);
    };
    if !cloud_crypto::valid_hex(&plain_hash, 64)
        || !cloud_crypto::valid_hex(&cipher_hash, 64)
        || size < 0
        || size as usize > cloud_crypto::MAX_PLAINTEXT_CHUNK_BYTES
    {
        return Err("加密重试缓存元数据损坏。".into());
    }
    let cipher = cipher.ok_or("加密重试缓存长度损坏。")?;
    if cloud_crypto::sha256(&cipher) != cipher_hash {
        return Err("加密重试缓存校验失败；本机账套与待同步记录已保留。".into());
    }
    let plain = Zeroizing::new(cloud_crypto::decrypt_chunk(keys, &cipher)?);
    if plain.len() != size as usize || cloud_crypto::sha256(&plain) != plain_hash {
        return Err("加密重试缓存与原内容不一致。".into());
    }
    Ok(Some(CachedChunk {
        plaintext_sha256: plain_hash,
        plaintext_size: size as usize,
        cipher_sha256: cipher_hash,
        ciphertext: cipher,
    }))
}

pub fn cache_encrypt_chunk(
    conn: &Connection,
    keys: &DerivedKeys,
    plain: &[u8],
) -> Result<CachedChunk, String> {
    if plain.len() > cloud_crypto::MAX_PLAINTEXT_CHUNK_BYTES {
        return Err("云备份单块明文超过4 MiB。".into());
    }
    init_spool(conn)?;
    let hash = cloud_crypto::sha256(plain);
    if let Some(chunk) = cached_row(conn, keys, &hash, false)? {
        if chunk.plaintext_size != plain.len() {
            return Err("加密重试缓存的原始长度不一致。".into());
        }
        return Ok(chunk);
    }
    let cipher = cloud_crypto::encrypt_chunk(keys, plain)?;
    let cipher_hash = cloud_crypto::sha256(&cipher);
    conn.execute("INSERT OR IGNORE INTO cloud_cipher_cache(vault_id,key_fingerprint,plaintext_sha256,plaintext_size,cipher_sha256,ciphertext) VALUES(?1,?2,?3,?4,?5,?6)",
        params![keys.vault_id(),keys.key_fingerprint(),hash,plain.len() as i64,cipher_hash,cipher]).map_err(|e|format!("无法保存加密重试缓存：{e}"))?;
    // Concurrent encryption of an identical chunk can choose a different nonce.
    // Always return the committed winner, so all retries use the same cipher object.
    cached_row(conn, keys, &hash, false)?.ok_or_else(|| "加密重试缓存未能持久保存。".into())
}

pub fn load_cipher_chunk(
    conn: &Connection,
    keys: &DerivedKeys,
    cipher_sha256: &str,
) -> Result<Vec<u8>, String> {
    if !cloud_crypto::valid_hex(cipher_sha256, 64) {
        return Err("云备份密文校验值无效。".into());
    }
    init_spool(conn)?;
    cached_row(conn, keys, cipher_sha256, true)?
        .map(|chunk| chunk.ciphertext)
        .ok_or_else(|| "加密缓存不存在；未改变本机账套或同步队列。".into())
}

/// Cache an authenticated downloaded object. A prior object for identical plaintext
/// wins deterministically, even if the peer encrypted it with another random nonce.
pub fn cache_import_cipher(
    conn: &Connection,
    keys: &DerivedKeys,
    expected_cipher_sha256: &str,
    cipher: &[u8],
) -> Result<CachedChunk, String> {
    if !cloud_crypto::valid_hex(expected_cipher_sha256, 64)
        || cipher.len() > cloud_crypto::MAX_CIPHER_CHUNK_BYTES
        || cloud_crypto::sha256(cipher) != expected_cipher_sha256
    {
        return Err("下载的云备份对象 SHA-256 或长度核验失败。".into());
    }
    let plain = Zeroizing::new(cloud_crypto::decrypt_chunk(keys, cipher)?);
    let hash = cloud_crypto::sha256(&plain);
    init_spool(conn)?;
    conn.execute("INSERT OR IGNORE INTO cloud_cipher_cache(vault_id,key_fingerprint,plaintext_sha256,plaintext_size,cipher_sha256,ciphertext) VALUES(?1,?2,?3,?4,?5,?6)",
        params![keys.vault_id(),keys.key_fingerprint(),hash,plain.len() as i64,expected_cipher_sha256,cipher]).map_err(|e|format!("无法保存已核验的云备份缓存：{e}"))?;
    cached_row(conn, keys, &hash, false)?.ok_or_else(|| "已核验的云备份缓存未能持久保存。".into())
}

/// Service-owned cleanup after an exact upload acknowledgement. Keep all objects of
/// the current manifest. This never touches financial data or vacuums either database.
pub fn prune_cache(
    conn: &Connection,
    vault_id: &str,
    keep_cipher_hashes: &[String],
) -> Result<usize, String> {
    cloud_crypto::validate_vault_id(vault_id)?;
    if keep_cipher_hashes
        .iter()
        .any(|hash| !cloud_crypto::valid_hex(hash, 64))
    {
        return Err("加密缓存保留清单无效。".into());
    }
    init_spool(conn)?;
    let keep: std::collections::HashSet<_> = keep_cipher_hashes.iter().collect();
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let hashes = {
        let mut stmt = tx
            .prepare("SELECT cipher_sha256 FROM cloud_cipher_cache WHERE vault_id=?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([vault_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let mut deleted = 0;
    for hash in hashes {
        if !keep.contains(&hash) {
            deleted += tx
                .execute(
                    "DELETE FROM cloud_cipher_cache WHERE vault_id=?1 AND cipher_sha256=?2",
                    params![vault_id, hash],
                )
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform_store;
    use serde_json::json;
    use std::{
        fs,
        path::{Path, PathBuf},
        sync::{Arc, Barrier},
        thread,
    };
    const VAULT: &str = "0123456789abcdef0123456789abcdef";
    const SNAPSHOT: &str = "11111111111111111111111111111111";
    const NOW: &str = "2026-12-12T12:00:00Z";
    struct Database {
        dir: PathBuf,
    }
    impl Database {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("opsdeck-cloud-store-test-{}", Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            Self {
                dir: dir.canonicalize().unwrap(),
            }
        }
        fn path(&self) -> PathBuf {
            self.dir.join("app.sqlite3")
        }
        fn connect(&self) -> Connection {
            connect(&self.path())
        }
    }
    impl Drop for Database {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
    fn connect(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=5000;").unwrap();
        platform_store::init(&conn).unwrap();
        conn
    }
    fn doc(revision: i64) -> Value {
        json!({"schemaVersion":9,"revision":revision,"demo":false,"contracts":[],"invoices":[],"transactions":[],"vouchers":[],"filings":[],"periods":[],"attachments":[],"auditLog":[]})
    }
    fn attachment(id: &str, bytes: &[u8]) -> Value {
        json!({"id":id,"name":"fixture.pdf","sha256":cloud_crypto::sha256(bytes),"size":bytes.len(),"mime":"application/pdf","createdAt":NOW})
    }
    fn setup(conn: &mut Connection) -> UploadTicket {
        platform_store::save(conn, "main", &doc(1), 0, false).unwrap();
        enable(conn, VAULT).unwrap();
        let snapshot = snapshot_main(conn).unwrap();
        begin_upload(conn, VAULT, SNAPSHOT, 1, None, &snapshot.content_sha256).unwrap()
    }

    #[test]
    fn coalescing_before_opt_in_and_demo_isolation() {
        let db = Database::new();
        let mut conn = db.connect();
        platform_store::save(&mut conn, "main", &doc(1), 0, false).unwrap();
        let state = status(&conn).unwrap();
        assert!(!state.enabled);
        assert_eq!(state.pending_revision, Some(1));
        platform_store::save(&mut conn, "main", &doc(2), 1, false).unwrap();
        let mut demo = doc(1);
        demo["demo"] = json!(true);
        platform_store::save(&mut conn, "demo", &demo, 0, false).unwrap();
        assert_eq!(status(&conn).unwrap().pending_revision, Some(2));
        assert_eq!(enable(&mut conn, VAULT).unwrap().pending_revision, Some(2));
        disable(&mut conn).unwrap();
        platform_store::save(&mut conn, "main", &doc(3), 2, false).unwrap();
        assert_eq!(status(&conn).unwrap().pending_revision, Some(3));
        assert!(begin_upload(&mut conn, VAULT, SNAPSHOT, 3, None, &"a".repeat(64)).is_err());
    }

    #[test]
    fn enabling_existing_book_and_reunlock_preserves_pause_head_and_queue() {
        let db = Database::new();
        let mut conn = db.connect();
        // An existing pre-cloud installation has no outbox row yet.
        conn.execute("INSERT INTO platform_documents(workspace_key,revision,document_json) VALUES('main',7,?1)",[doc(7).to_string()]).unwrap();
        assert_eq!(status(&conn).unwrap().pending_revision, None);
        assert_eq!(enable(&mut conn, VAULT).unwrap().pending_revision, Some(7));
        let ticket = begin_upload(&mut conn, VAULT, SNAPSHOT, 7, None, &"b".repeat(64)).unwrap();
        let acked = ack_upload(&mut conn, &ticket).unwrap();
        assert_eq!(acked.pending_revision, None);
        set_paused(&mut conn, true).unwrap();
        let again = enable(&mut conn, VAULT).unwrap();
        assert!(again.paused);
        assert_eq!(again.pending_revision, None);
        assert_eq!(again.head_snapshot_id, Some(SNAPSHOT.into()));
        disable(&mut conn).unwrap();
        let again = enable(&mut conn, VAULT).unwrap();
        assert!(again.paused);
        assert_eq!(again.pending_revision, None);
        assert!(enable(&mut conn, "abcdef0123456789abcdef0123456789").is_err());
        assert_eq!(status(&conn).unwrap(), again);
    }

    #[test]
    fn a_failed_outbox_write_rolls_back_document_and_recovery_snapshot() {
        let db = Database::new();
        let mut conn = db.connect();
        platform_store::save(&mut conn, "main", &doc(1), 0, false).unwrap();
        conn.execute_batch("CREATE TRIGGER reject_queue BEFORE UPDATE ON cloud_outbox BEGIN SELECT RAISE(ABORT,'fixture queue failure'); END;").unwrap();
        assert!(platform_store::save(&mut conn, "main", &doc(2), 1, true).is_err());
        assert_eq!(platform_store::load(&conn, "main").unwrap(), Some(doc(1)));
        assert_eq!(status(&conn).unwrap().pending_revision, Some(1));
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM platform_recovery", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn interrupted_transaction_child() {
        let Some(path) = std::env::var_os("OPSDECK_CLOUD_CRASH_FIXTURE") else {
            return;
        };
        let path = PathBuf::from(path);
        assert!(path
            .parent()
            .unwrap()
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("opsdeck-cloud-store-test-"));
        let mut conn = connect(&path);
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        tx.execute(
            "UPDATE platform_documents SET revision=2,document_json=?1 WHERE workspace_key='main'",
            [doc(2).to_string()],
        )
        .unwrap();
        queue_saved_revision(&tx, "main", 2).unwrap();
        // Exit without running Rust destructors or committing SQLite's transaction.
        std::process::exit(93);
    }

    #[test]
    fn abruptly_interrupted_sqlite_transaction_keeps_document_and_outbox_together() {
        let db = Database::new();
        {
            let mut conn = db.connect();
            platform_store::save(&mut conn, "main", &doc(1), 0, false).unwrap();
        }
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "cloud_store::tests::interrupted_transaction_child",
                "--nocapture",
            ])
            .env("OPSDECK_CLOUD_CRASH_FIXTURE", db.path())
            .status()
            .unwrap();
        assert_eq!(result.code(), Some(93));
        let conn = db.connect();
        assert_eq!(platform_store::load(&conn, "main").unwrap(), Some(doc(1)));
        assert_eq!(status(&conn).unwrap().pending_revision, Some(1));
        assert_eq!(
            conn.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
    }

    #[test]
    fn concurrent_save_and_ack_never_drop_the_newer_revision() {
        let db = Database::new();
        let mut conn = db.connect();
        let ticket = setup(&mut conn);
        let barrier = Arc::new(Barrier::new(3));
        let path = db.path();
        let gate = barrier.clone();
        let writer = thread::spawn(move || {
            let mut conn = connect(&path);
            gate.wait();
            platform_store::save(&mut conn, "main", &doc(2), 1, true)
        });
        let path = db.path();
        let gate = barrier.clone();
        let old = ticket.clone();
        let acknowledger = thread::spawn(move || {
            let mut conn = connect(&path);
            gate.wait();
            ack_upload(&mut conn, &old)
        });
        barrier.wait();
        writer.join().unwrap().unwrap();
        acknowledger.join().unwrap().unwrap();
        let state = status(&conn).unwrap();
        assert_eq!(state.pending_revision, Some(2));
        assert_eq!(state.last_synced_revision, Some(1));
        assert_eq!(state.head_snapshot_id, Some(SNAPSHOT.into()));
        assert_eq!(
            ack_upload(&mut conn, &ticket).unwrap().pending_revision,
            Some(2)
        );
        assert_eq!(platform_store::load(&conn, "main").unwrap(), Some(doc(2)));
        assert_eq!(
            platform_store::load_recovery(&conn, "main").unwrap(),
            Some(doc(1))
        );
    }

    #[test]
    fn snapshot_captured_before_new_save_can_be_registered_without_losing_new_pending() {
        let db = Database::new();
        let mut conn = db.connect();
        platform_store::save(&mut conn, "main", &doc(1), 0, false).unwrap();
        enable(&mut conn, VAULT).unwrap();
        let snapshot = snapshot_main(&mut conn).unwrap();
        platform_store::save(&mut conn, "main", &doc(2), 1, false).unwrap();
        let ticket = begin_upload(
            &mut conn,
            VAULT,
            SNAPSHOT,
            1,
            None,
            &snapshot.content_sha256,
        )
        .unwrap();
        assert_eq!(
            ack_upload(&mut conn, &ticket).unwrap().pending_revision,
            Some(2)
        );
    }

    #[test]
    fn ack_requires_the_exact_ticket_and_is_atomic_even_if_queue_delete_fails() {
        let db = Database::new();
        let mut conn = db.connect();
        let ticket = setup(&mut conn);
        let original = status(&conn).unwrap();
        let mut wrong = ticket.clone();
        wrong.content_sha256 = "0".repeat(64);
        assert!(ack_upload(&mut conn, &wrong).is_err());
        let mut wrong = ticket.clone();
        wrong.revision = 2;
        assert!(ack_upload(&mut conn, &wrong).is_err());
        let mut wrong = ticket.clone();
        wrong.vault_id = "f".repeat(32);
        assert!(ack_upload(&mut conn, &wrong).is_err());
        conn.execute_batch("CREATE TRIGGER reject_ack BEFORE DELETE ON cloud_outbox BEGIN SELECT RAISE(ABORT,'fixture acknowledgement failure'); END;").unwrap();
        assert!(ack_upload(&mut conn, &ticket).is_err());
        assert_eq!(status(&conn).unwrap(), original);
        assert_eq!(pending_upload(&conn).unwrap(), Some(ticket));
    }

    #[test]
    fn offline_attempt_survives_reopen_pause_and_requires_explicit_conflict_resolution() {
        let db = Database::new();
        let ticket;
        {
            let mut conn = db.connect();
            ticket = setup(&mut conn);
            set_paused(&mut conn, true).unwrap();
        }
        let mut conn = db.connect();
        assert_eq!(pending_upload(&conn).unwrap(), Some(ticket.clone()));
        assert!(status(&conn).unwrap().paused);
        assert!(set_base_head(&mut conn, VAULT, Some(&"2".repeat(32)), 1).is_err());
        let state = abandon_upload(&mut conn, &ticket).unwrap();
        assert_eq!(state.pending_revision, Some(1));
        let state = set_base_head(&mut conn, VAULT, Some(&"2".repeat(32)), 1).unwrap();
        assert_eq!(state.pending_revision, Some(1));
        assert!(set_base_head(&mut conn, VAULT, None, 2).is_err());
        assert_eq!(
            set_base_head(&mut conn, VAULT, None, 1)
                .unwrap()
                .head_snapshot_id,
            None
        );
    }

    #[test]
    fn snapshot_holds_document_and_blob_at_one_wal_revision_during_concurrent_commit() {
        let db = Database::new();
        let mut writer = db.connect();
        let bytes = b"uncheckpointed receipt fixture";
        let hash = cloud_crypto::sha256(bytes);
        platform_store::put_blob(&writer, &hash, bytes).unwrap();
        let mut first = doc(1);
        first["attachments"] = json!([attachment("a1", bytes)]);
        platform_store::save(&mut writer, "main", &first, 0, false).unwrap();
        let mut reader = db.connect();
        let snapshot = snapshot_main_inner(&mut reader, || {
            let mut second = first.clone();
            second["revision"] = json!(2);
            second["memo"] = json!("new committed document");
            platform_store::save(&mut writer, "main", &second, 1, false).unwrap();
            writer
                .execute(
                    "UPDATE platform_blobs SET content=?1 WHERE hash=?2",
                    params![b"corrupt new bytes".as_slice(), hash],
                )
                .unwrap();
        })
        .unwrap();
        assert_eq!(snapshot.revision, 1);
        assert_eq!(snapshot.blobs[0].bytes, bytes);
        assert_eq!(
            serde_json::from_str::<Value>(&snapshot.document_json).unwrap(),
            first
        );
        assert_eq!(status(&reader).unwrap().pending_revision, Some(2));
        assert!(snapshot_main(&mut reader).is_err());
    }

    #[test]
    fn missing_corrupt_mismatched_duplicate_or_unreferenced_blobs_fail_closed() {
        let db = Database::new();
        let mut conn = db.connect();
        let bytes = b"original fixture";
        let hash = cloud_crypto::sha256(bytes);
        let mut document = doc(1);
        document["attachments"] = json!([attachment("a1", bytes)]);
        platform_store::save(&mut conn, "main", &document, 0, false).unwrap();
        assert!(snapshot_main(&mut conn).is_err());
        assert_eq!(status(&conn).unwrap().pending_revision, Some(1));
        platform_store::put_blob(&conn, &hash, bytes).unwrap();
        snapshot_main(&mut conn).unwrap();
        conn.execute(
            "UPDATE platform_blobs SET content=?1",
            [vec![0; bytes.len()]],
        )
        .unwrap();
        assert!(snapshot_main(&mut conn).is_err());
        let make = || SnapshotBlob {
            hash: hash.clone(),
            bytes: bytes.to_vec(),
        };
        assert!(
            snapshot_from_parts(document.to_string(), vec![make(), make()], NOW.into()).is_err()
        );
        assert!(snapshot_from_parts(doc(1).to_string(), vec![make()], NOW.into()).is_err());
        assert!(snapshot_from_parts(document.to_string(), vec![], NOW.into()).is_err());
        document["attachments"][0]["size"] = json!(bytes.len() + 1);
        assert!(snapshot_from_parts(document.to_string(), vec![make()], NOW.into()).is_err());
        let mut duplicate = doc(1);
        duplicate["attachments"] = json!([attachment("a1", bytes), attachment("a1", bytes)]);
        assert!(snapshot_from_parts(duplicate.to_string(), vec![make()], NOW.into()).is_err());
    }

    #[test]
    fn portable_backup_matches_existing_v9_schema_base64_and_payload_digest() {
        let bytes = b"fixture \0 invoice \xff";
        let hash = cloud_crypto::sha256(bytes);
        let mut document = doc(3);
        document["attachments"] = json!([attachment("one", bytes), attachment("two", bytes)]);
        let snapshot = snapshot_from_parts(
            document.to_string(),
            vec![SnapshotBlob {
                hash: hash.clone(),
                bytes: bytes.to_vec(),
            }],
            NOW.into(),
        )
        .unwrap();
        assert_eq!(snapshot.blobs.len(), 1);
        let encoded = snapshot.to_plain_backup_bytes().unwrap();
        let envelope: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(envelope["format"], "indiebiz-portable-v9");
        let payload_text = envelope["payload"].as_str().unwrap();
        assert_eq!(
            envelope["sha256"],
            cloud_crypto::sha256(payload_text.as_bytes())
        );
        let payload: Value = serde_json::from_str(payload_text).unwrap();
        assert_eq!(payload["schema"], "indiebiz.backup.v9");
        assert_eq!(payload["state"], document);
        assert_eq!(payload["createdAt"], NOW);
        assert_eq!(
            STANDARD
                .decode(payload["blobs"][0]["content"].as_str().unwrap())
                .unwrap(),
            bytes
        );
        let restored = snapshot_from_parts(
            payload["state"].to_string(),
            vec![SnapshotBlob {
                hash,
                bytes: bytes.to_vec(),
            }],
            NOW.into(),
        )
        .unwrap();
        assert_eq!(restored.content_sha256, snapshot.content_sha256);
    }

    #[test]
    fn document_attachment_and_total_backup_budgets_are_enforced() {
        assert!(
            snapshot_from_parts(" ".repeat(MAX_DOCUMENT_BYTES + 1), vec![], NOW.into()).is_err()
        );
        let oversized = vec![0; MAX_ATTACHMENT_BYTES + 1];
        let mut document = doc(1);
        document["attachments"] = json!([attachment("large", &oversized)]);
        assert!(snapshot_from_parts(
            document.to_string(),
            vec![SnapshotBlob {
                hash: cloud_crypto::sha256(&oversized),
                bytes: oversized
            }],
            NOW.into()
        )
        .is_err());
        let mut document = doc(1);
        let mut blobs = Vec::new();
        let mut attachments = Vec::new();
        for id in 0..5 {
            let bytes = vec![id; MAX_ATTACHMENT_BYTES];
            let hash = cloud_crypto::sha256(&bytes);
            attachments.push(json!({"id":format!("b{id}"),"sha256":hash,"size":bytes.len()}));
            blobs.push(SnapshotBlob { hash, bytes });
        }
        document["attachments"] = json!(attachments);
        assert!(snapshot_from_parts(document.to_string(), blobs, NOW.into()).is_err());
        let mut counter = LimitedWriter {
            bytes: None,
            count: MAX_BACKUP_BYTES - 1,
        };
        counter.write_all(&[0]).unwrap();
        assert!(counter.write_all(&[1]).is_err());
        assert_eq!(counter.count, MAX_BACKUP_BYTES);
    }

    #[test]
    fn ciphertext_cache_is_persistent_reused_and_never_contains_plaintext_or_keys() {
        let db = Database::new();
        let recovery = cloud_crypto::generate_recovery(VAULT).unwrap();
        let keys = recovery.derive_keys().unwrap();
        let plain = b"unique confidential invoice fixture, never a real customer's data";
        let first;
        {
            let conn = connect(&db.path());
            first = cache_encrypt_chunk(&conn, &keys, plain).unwrap();
        }
        let conn = connect(&db.path());
        let second = cache_encrypt_chunk(&conn, &keys, plain).unwrap();
        assert_eq!(first.cipher_sha256, second.cipher_sha256);
        assert_eq!(first.ciphertext, second.ciphertext);
        assert_eq!(
            load_cipher_chunk(&conn, &keys, &first.cipher_sha256).unwrap(),
            first.ciphertext
        );
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .unwrap();
        let stored = fs::read(db.path()).unwrap();
        for forbidden in [
            plain.as_slice(),
            recovery.encoded().as_bytes(),
            keys.auth_bearer().as_bytes(),
        ] {
            assert!(!stored
                .windows(forbidden.len())
                .any(|window| window == forbidden));
        }
        let other = cloud_crypto::derive_keys(VAULT, &[9; 32]).unwrap();
        assert!(load_cipher_chunk(&conn, &other, &first.cipher_sha256).is_err());
    }

    #[test]
    fn imported_cipher_is_authenticated_before_cache_and_pruning_is_vault_scoped() {
        let db = Database::new();
        let conn = db.connect();
        let keys = cloud_crypto::derive_keys(VAULT, &[8; 32]).unwrap();
        let cipher = cloud_crypto::encrypt_chunk(&keys, b"downloaded fixture").unwrap();
        let hash = cloud_crypto::sha256(&cipher);
        let imported = cache_import_cipher(&conn, &keys, &hash, &cipher).unwrap();
        assert_eq!(imported.ciphertext, cipher);
        assert_eq!(
            cache_encrypt_chunk(&conn, &keys, b"downloaded fixture")
                .unwrap()
                .cipher_sha256,
            hash
        );
        let mut bad = cipher.clone();
        bad[12] ^= 0x40;
        assert!(cache_import_cipher(&conn, &keys, &cloud_crypto::sha256(&bad), &bad).is_err());
        assert!(cache_import_cipher(&conn, &keys, &"0".repeat(64), &cipher).is_err());
        let discard = cache_encrypt_chunk(&conn, &keys, b"older fixture").unwrap();
        let other =
            cloud_crypto::derive_keys("abcdef0123456789abcdef0123456789", &[8; 32]).unwrap();
        let other_chunk = cache_encrypt_chunk(&conn, &other, b"other vault").unwrap();
        assert_eq!(
            prune_cache(&conn, VAULT, std::slice::from_ref(&hash)).unwrap(),
            1
        );
        assert!(load_cipher_chunk(&conn, &keys, &discard.cipher_sha256).is_err());
        assert_eq!(
            load_cipher_chunk(&conn, &other, &other_chunk.cipher_sha256).unwrap(),
            other_chunk.ciphertext
        );
        conn.execute(
            "UPDATE cloud_cipher_cache SET ciphertext=?1,cipher_sha256=?2 WHERE vault_id=?3",
            params![bad, cloud_crypto::sha256(&bad), VAULT],
        )
        .unwrap();
        assert!(cache_encrypt_chunk(&conn, &keys, b"downloaded fixture").is_err());
    }

    #[test]
    fn simultaneous_cache_writers_return_the_same_committed_nonce_and_cipher() {
        let db = Database::new();
        {
            let conn = db.connect();
            init_spool(&conn).unwrap();
        }
        let barrier = Arc::new(Barrier::new(3));
        let mut threads = Vec::new();
        for _ in 0..2 {
            let path = db.path();
            let gate = barrier.clone();
            threads.push(thread::spawn(move || {
                let conn = connect(&path);
                let keys = cloud_crypto::derive_keys(VAULT, &[7; 32]).unwrap();
                gate.wait();
                cache_encrypt_chunk(&conn, &keys, b"shared unchanged attachment")
                    .unwrap()
                    .ciphertext
            }));
        }
        barrier.wait();
        let first = threads.remove(0).join().unwrap();
        let second = threads.remove(0).join().unwrap();
        assert_eq!(first, second);
        let conn = db.connect();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM cloud_cipher_cache", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
}
