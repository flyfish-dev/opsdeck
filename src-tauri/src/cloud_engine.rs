//! Private cloud orchestration. Financial commits remain local and atomic;
//! this worker consumes their durable outbox and never invents an acknowledgement.
use crate::{cloud_crypto as crypto, cloud_store as store};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use reqwest::blocking::{Client, Response};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap},
    fs::{self, File, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use uuid::Uuid;

pub const ORIGIN: &str = "https://sync.opsdeck.flyfish.group/v1";
const MAX_MANIFEST: usize = 512 * 1024;
const MAX_OBJECTS: usize = 512;
type Result<T> = std::result::Result<T, String>;
type StatusSink = Arc<dyn Fn(CloudStatus) + Send + Sync>;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    pub sequence: u64,
    pub supported: bool,
    pub enabled: bool,
    pub vault_id: Option<String>,
    pub key_stored: bool,
    pub phase: String,
    pub local_revision: Option<i64>,
    pub pending_revision: Option<i64>,
    pub synced_revision: Option<i64>,
    pub last_synced_at: Option<String>,
    pub next_retry_at: Option<String>,
    pub head_snapshot_id: Option<String>,
    pub remote_snapshot_id: Option<String>,
    pub uploaded_bytes: u64,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub quota_bytes: u64,
    pub error_code: Option<String>,
    pub message: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotRequest {
    pub id: String,
    pub base_snapshot_id: Option<String>,
    pub manifest_hash: String,
    pub object_hashes: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotDescriptor {
    pub id: String,
    pub base_snapshot_id: Option<String>,
    pub manifest_hash: String,
    pub object_hashes: Vec<String>,
    pub created_at: String,
    pub head: bool,
}
impl SnapshotDescriptor {
    fn request(&self) -> SnapshotRequest {
        SnapshotRequest {
            id: self.id.clone(),
            base_snapshot_id: self.base_snapshot_id.clone(),
            manifest_hash: self.manifest_hash.clone(),
            object_hashes: self.object_hashes.clone(),
        }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub snapshots: Vec<SnapshotDescriptor>,
    pub cursor: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Head {
    snapshot: Option<SnapshotDescriptor>,
    used_bytes: u64,
    quota_bytes: u64,
    snapshot_count: u64,
}
impl Head {
    fn id(&self) -> Option<String> {
        self.snapshot.as_ref().map(|s| s.id.clone())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Chunk {
    hash: String,
    size: usize,
    cipher_size: usize,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EncryptedFile {
    sha256: String,
    size: usize,
    chunks: Vec<Chunk>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BlobFile {
    hash: String,
    file: EncryptedFile,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema: String,
    vault_id: String,
    snapshot_id: String,
    revision: i64,
    created_at: String,
    content_sha256: String,
    document: EncryptedFile,
    blobs: Vec<BlobFile>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attempt {
    request: SnapshotRequest,
    revision: i64,
    content_sha256: String,
    total_bytes: u64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Metadata {
    phase: String,
    key_stored: bool,
    failures: u32,
    next_retry_at: Option<String>,
    error_code: Option<String>,
    message: Option<String>,
    remote_head: Option<String>,
    used_bytes: u64,
    quota_bytes: u64,
    attempt: Option<Attempt>,
    restore_pending: bool,
    last_head_checked_at: Option<String>,
}
impl Default for Metadata {
    fn default() -> Self {
        Self {
            phase: "idle".into(),
            key_stored: false,
            failures: 0,
            next_retry_at: None,
            error_code: None,
            message: None,
            remote_head: None,
            used_bytes: 0,
            quota_bytes: 0,
            attempt: None,
            restore_pending: false,
            last_head_checked_at: None,
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedRecovery {
    pub vault_id: String,
    pub recovery_key: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreview {
    pub token: String,
    pub snapshot_id: String,
    pub head_snapshot_id: Option<String>,
    pub expected_revision: i64,
    pub bytes: Vec<u8>,
}
struct RestoreSession {
    token: String,
    head: Option<String>,
    expected_revision: i64,
    normalized_document_hash: String,
    source_audit_log: Value,
    was_paused: bool,
}

/// Native OS credential stores are the sole optional persistent secret location.
/// The trait also permits deterministic tests without reading real credentials.
pub trait KeyStore: Send + Sync {
    fn get(&self, vault: &str) -> Result<Option<String>>;
    fn set(&self, vault: &str, recovery: &str) -> Result<()>;
    fn remove(&self, vault: &str) -> Result<()>;
}
pub struct NativeKeyStore;
impl KeyStore for NativeKeyStore {
    fn get(&self, vault: &str) -> Result<Option<String>> {
        let entry =
            keyring::Entry::new("OpsDeck.Cloud.v1", vault).map_err(|_| "系统凭据库不可用。")?;
        match entry.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("系统凭据库尚未解锁，请输入恢复密钥。".into()),
        }
    }
    fn set(&self, vault: &str, recovery: &str) -> Result<()> {
        let entry =
            keyring::Entry::new("OpsDeck.Cloud.v1", vault).map_err(|_| "系统凭据库不可用。")?;
        entry
            .set_password(recovery)
            .map_err(|_| "密钥未能保存到系统凭据库，下次启动需要重新解锁。".to_string())?;
        let saved = entry
            .get_password()
            .map_err(|_| "系统凭据库读回失败，下次启动需要重新解锁。")?;
        if saved != recovery {
            return Err("系统凭据库校验失败，下次启动需要重新解锁。".into());
        }
        Ok(())
    }
    fn remove(&self, vault: &str) -> Result<()> {
        let entry =
            keyring::Entry::new("OpsDeck.Cloud.v1", vault).map_err(|_| "系统凭据库不可用。")?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("系统凭据库中的旧密钥未能移除，请在系统凭据管理器中处理。".into()),
        }
    }
}

// Explicit unlock ends the operation even if an unrelated child temporarily
// inherited a duplicate descriptor between fork and exec. Closing only this
// File would leave the flock held until every duplicate descriptor is closed.
struct ProcessLock(File);
impl Drop for ProcessLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

pub struct Engine {
    root: PathBuf,
    origin: String,
    client: Client,
    sink: StatusSink,
    key_store: Arc<dyn KeyStore>,
    keys: Mutex<Option<Arc<crypto::DerivedKeys>>>,
    operation: Mutex<()>,
    view: Mutex<CloudStatus>,
    restore: Mutex<Option<RestoreSession>>,
    tried_keychain: AtomicBool,
}
impl Engine {
    pub fn new(root: PathBuf, key_store: Arc<dyn KeyStore>, sink: StatusSink) -> Result<Arc<Self>> {
        let root = root.canonicalize().map_err(|_| "本机资料目录不可用。")?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(45))
            .user_agent(concat!(
                "OpsDeck/",
                env!("CARGO_PKG_VERSION"),
                " private-cloud"
            ))
            .build()
            .map_err(|_| "云同步网络组件无法初始化。")?;
        let view = CloudStatus {
            sequence: 0,
            supported: true,
            enabled: false,
            vault_id: None,
            key_stored: false,
            phase: "unconfigured".into(),
            local_revision: None,
            pending_revision: None,
            synced_revision: None,
            last_synced_at: None,
            next_retry_at: None,
            head_snapshot_id: None,
            remote_snapshot_id: None,
            uploaded_bytes: 0,
            total_bytes: 0,
            used_bytes: 0,
            quota_bytes: 0,
            error_code: None,
            message: None,
        };
        let engine = Arc::new(Self {
            root,
            origin: ORIGIN.into(),
            client,
            sink,
            key_store,
            keys: Mutex::new(None),
            operation: Mutex::new(()),
            view: Mutex::new(view),
            restore: Mutex::new(None),
            tried_keychain: AtomicBool::new(false),
        });
        engine.connection()?;
        engine.refresh(None)?;
        Ok(engine)
    }
    pub fn start(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(2));
            let Some(engine) = weak.upgrade() else { break };
            engine.load_saved_key();
            if let Err(message) = engine.tick(false) {
                // No raw request, URL, credential or financial record is logged.
                let _ = engine.record_failure("LOCAL", &message, false);
            }
        });
    }
    fn connection(&self) -> Result<Connection> {
        let path = self.root.join("app.sqlite3");
        reject_link(&path)?;
        let conn = Connection::open(path).map_err(|_| "本机账套数据库无法打开。")?;
        conn.execute_batch(
            "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
        )
        .map_err(|_| "本机持久化设置失败。")?;
        crate::platform_store::init(&conn)?;
        conn.execute_batch("CREATE TABLE IF NOT EXISTS cloud_engine_meta (id INTEGER PRIMARY KEY CHECK(id=1), document TEXT NOT NULL);")
            .map_err(|_| "云同步状态表不可用。")?;
        Ok(conn)
    }
    fn spool(&self) -> Result<Connection> {
        let path = self.root.join("cloud-spool.sqlite3");
        reject_link(&path)?;
        let conn = Connection::open(&path).map_err(|_| "加密同步缓存无法打开。")?;
        conn.execute_batch(
            "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
        )
        .map_err(|_| "加密同步缓存持久化设置失败。")?;
        private_permissions(&path)?;
        Ok(conn)
    }
    fn process_lock(&self) -> Result<ProcessLock> {
        let path = self.root.join("cloud-sync.lock");
        reject_link(&path)?;
        let mut options = OpenOptions::new();
        options.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(path).map_err(|_| "云同步进程锁不可用。")?;
        fs2::FileExt::try_lock_exclusive(&file)
            .map_err(|_| "另一个 OpsDeck 窗口正在同步，请稍后重试。")?;
        Ok(ProcessLock(file))
    }
    fn metadata(&self, conn: &Connection) -> Result<Metadata> {
        let value: Option<String> = conn
            .query_row(
                "SELECT document FROM cloud_engine_meta WHERE id=1",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "云同步状态无法读取。")?;
        value
            .map(|s| {
                serde_json::from_str(&s)
                    .map_err(|_| "云同步状态损坏，请保留本机资料并联系支持。".into())
            })
            .unwrap_or_else(|| Ok(Metadata::default()))
    }
    fn save_metadata(&self, conn: &Connection, meta: &Metadata) -> Result<()> {
        let json = serde_json::to_string(meta).map_err(|_| "云同步状态无法编码。")?;
        conn.execute("INSERT INTO cloud_engine_meta(id,document) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET document=excluded.document", params![json])
            .map_err(|_| "云同步状态尚未安全保存。")?;
        Ok(())
    }
    pub fn status(&self) -> Result<CloudStatus> {
        self.refresh(None)
    }
    fn refresh(&self, phase: Option<&str>) -> Result<CloudStatus> {
        let conn = self.connection()?;
        let state = store::status(&conn)?;
        let meta = self.metadata(&conn)?;
        let local_revision = local_revision(&conn)?;
        let unlocked = self
            .keys
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|k| Some(k.vault_id()) == state.vault_id.as_deref());
        let phase = if !state.enabled {
            "unconfigured"
        } else if !unlocked {
            "locked"
        } else if let Some(phase) = phase {
            phase
        } else if meta.restore_pending {
            if meta.phase == "conflict" {
                "conflict"
            } else {
                "restoring"
            }
        } else if matches!(
            meta.phase.as_str(),
            "conflict" | "quota" | "error" | "retrying"
        ) {
            &meta.phase
        } else if state.paused {
            "paused"
        } else if state.pending_revision.is_some() {
            "pending"
        } else if state.last_synced_revision.is_some() {
            "synced"
        } else {
            "idle"
        };
        let status = {
            let mut view = self.view.lock().unwrap();
            view.sequence = view.sequence.saturating_add(1);
            view.enabled = state.enabled;
            view.vault_id = state.vault_id;
            view.key_stored = meta.key_stored;
            view.phase = phase.into();
            view.local_revision = local_revision;
            view.pending_revision = state.pending_revision;
            view.synced_revision = state.last_synced_revision;
            view.last_synced_at = state.last_synced_at;
            view.next_retry_at = meta.next_retry_at;
            view.head_snapshot_id = state.head_snapshot_id;
            view.remote_snapshot_id = meta.remote_head;
            view.used_bytes = meta.used_bytes;
            view.quota_bytes = meta.quota_bytes;
            view.error_code = meta.error_code;
            view.message = meta.message;
            view.clone()
        };
        (self.sink)(status.clone());
        Ok(status)
    }
    fn progress(&self, uploaded: u64, total: u64) {
        let status = {
            let mut view = self.view.lock().unwrap();
            view.sequence = view.sequence.saturating_add(1);
            view.phase = "syncing".into();
            view.uploaded_bytes = uploaded;
            view.total_bytes = total;
            view.clone()
        };
        (self.sink)(status);
    }
    fn load_saved_key(&self) {
        if self.tried_keychain.swap(true, Ordering::AcqRel) {
            return;
        }
        let result = (|| -> Result<()> {
            let conn = self.connection()?;
            let state = store::status(&conn)?;
            let meta = self.metadata(&conn)?;
            if !state.enabled || !meta.key_stored {
                return Ok(());
            }
            let vault = state.vault_id.ok_or("云空间配置缺失。")?;
            if let Some(encoded) = self.key_store.get(&vault)? {
                let material = crypto::parse_recovery(&encoded)?;
                if material.vault_id() != vault {
                    return Err("系统凭据与当前云空间不一致，请重新解锁。".into());
                }
                *self.keys.lock().unwrap() = Some(Arc::new(material.derive_keys()?));
            }
            Ok(())
        })();
        if let Err(message) = result {
            let _ = self.record_failure("KEYCHAIN", &message, false);
        }
        let _ = self.refresh(None);
    }
    pub fn generate_recovery(&self, invitation: &str) -> Result<GeneratedRecovery> {
        let (vault, _) = parse_invitation(invitation)?;
        let material = crypto::generate_recovery(&vault)?;
        Ok(GeneratedRecovery {
            vault_id: vault,
            recovery_key: material.encoded(),
        })
    }
    pub fn connect(
        &self,
        recovery: &str,
        invitation: Option<&str>,
        confirmed: bool,
        remember: bool,
    ) -> Result<CloudStatus> {
        if !confirmed {
            return Err("请先将恢复密钥另存到安全位置并确认。".into());
        }
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "云同步正在处理上一项操作。")?;
        let _process = self.process_lock()?;
        let material = crypto::parse_recovery(recovery)?;
        let keys = Arc::new(material.derive_keys()?);
        let mut conn = self.connection()?;
        let old = store::status(&conn)?;
        if old
            .vault_id
            .as_deref()
            .is_some_and(|id| id != material.vault_id())
        {
            return Err("本机已绑定另一云空间，请先导出备份；不能直接替换绑定。".into());
        }
        if let Some(invitation) = invitation {
            let (vault, token) = parse_invitation(invitation)?;
            if vault != material.vault_id() {
                return Err("邀请码与恢复密钥属于不同的云空间。".into());
            }
            let response = self.client.post(self.url(keys.vault_id(), "/activate"))
                .json(&json!({"invitation":token,"authHash":crypto::sha256(keys.auth_bearer().as_bytes())})).send().map_err(|_| network_message())?;
            let body = response_json(response, 16 * 1024)?;
            if body.get("activated") != Some(&Value::Bool(true))
                || body.get("vaultId").and_then(Value::as_str) != Some(keys.vault_id())
            {
                return Err("云空间开通回执不完整，尚未开始同步。".into());
            }
        }
        let head = self.read_head(&keys)?;
        store::enable(&mut conn, keys.vault_id())?;
        let mut meta = self.metadata(&conn)?;
        meta.used_bytes = head.used_bytes;
        meta.quota_bytes = head.quota_bytes;
        meta.remote_head = head.id();
        meta.failures = 0;
        meta.next_retry_at = None;
        meta.error_code = None;
        meta.message = None;
        meta.phase = if head.id() != old.head_snapshot_id {
            "conflict"
        } else {
            "idle"
        }
        .into();
        if meta.phase == "conflict" {
            meta.error_code = Some("CONFLICT".into());
            meta.message = Some(
                "云端已有不同版本。请预览并恢复，或明确保留本机版本；双方历史都会保留。".into(),
            );
        }
        meta.key_stored = if remember {
            self.key_store
                .set(keys.vault_id(), &material.encoded())
                .is_ok()
        } else {
            self.key_store.remove(keys.vault_id())?;
            false
        };
        if remember && !meta.key_stored {
            meta.message =
                Some("云空间已连接；系统凭据库不可用，下次启动须输入恢复密钥才能继续同步。".into());
        }
        self.save_metadata(&conn, &meta)?;
        *self.keys.lock().unwrap() = Some(keys);
        self.tried_keychain.store(true, Ordering::Release);
        self.refresh(None)
    }
    pub fn unlock(&self, recovery: &str, remember: bool) -> Result<CloudStatus> {
        self.connect(recovery, None, true, remember)
    }
    pub fn pause(&self, paused: bool) -> Result<CloudStatus> {
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "同步正在完成当前请求，请稍后暂停。")?;
        let _process = self.process_lock()?;
        let mut conn = self.connection()?;
        let mut meta = self.metadata(&conn)?;
        if !paused && meta.restore_pending {
            return Err(
                "上次恢复尚未确认，请先核对本机资料并完成云端确认，或明确保留本机版本。".into(),
            );
        }
        store::set_paused(&mut conn, paused)?;
        if !matches!(meta.phase.as_str(), "conflict" | "quota") {
            meta.phase = "idle".into();
            meta.error_code = None;
            meta.message = None;
            meta.next_retry_at = None;
            self.save_metadata(&conn, &meta)?;
        }
        self.refresh(None)
    }
    fn keys(&self) -> Result<Arc<crypto::DerivedKeys>> {
        self.keys
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "云空间已锁定，请输入恢复密钥。".into())
    }
    fn url(&self, vault: &str, suffix: &str) -> String {
        format!("{}/vaults/{vault}{suffix}", self.origin)
    }
    fn read_head(&self, keys: &crypto::DerivedKeys) -> Result<Head> {
        let response = self
            .client
            .get(self.url(keys.vault_id(), "/head"))
            .bearer_auth(keys.auth_bearer())
            .send()
            .map_err(|_| network_message())?;
        let head: Head = serde_json::from_value(response_json(response, MAX_MANIFEST)?)
            .map_err(|_| "云端版本回执无法识别。")?;
        if head.used_bytes > head.quota_bytes || head.snapshot_count > 1000 {
            return Err("云端容量回执不符合协议。".into());
        }
        if let Some(snapshot) = &head.snapshot {
            validate_descriptor(snapshot)?;
        }
        Ok(head)
    }
    pub fn history(&self, cursor: Option<&str>) -> Result<History> {
        let keys = self.keys()?;
        let mut request = self
            .client
            .get(self.url(keys.vault_id(), "/snapshots"))
            .bearer_auth(keys.auth_bearer());
        if let Some(cursor) = cursor {
            if cursor.len() > 512 || cursor.chars().any(char::is_control) {
                return Err("历史分页标记无效。".into());
            }
            request = request.query(&[("cursor", cursor)]);
        }
        let response = request.send().map_err(|_| network_message())?;
        let history: History = serde_json::from_value(response_json(response, 4 * 1024 * 1024)?)
            .map_err(|_| "云端历史列表无法识别。")?;
        if history.snapshots.len() > 50 || history.cursor.as_ref().is_some_and(|v| v.len() > 512) {
            return Err("云端历史列表超出协议限制。".into());
        }
        for snapshot in &history.snapshots {
            validate_descriptor(snapshot)?;
        }
        Ok(history)
    }
    fn read_descriptor(&self, keys: &crypto::DerivedKeys, id: &str) -> Result<SnapshotDescriptor> {
        validate_id(id)?;
        let response = self
            .client
            .get(self.url(keys.vault_id(), &format!("/snapshots/{id}")))
            .bearer_auth(keys.auth_bearer())
            .send()
            .map_err(|_| network_message())?;
        let body = response_json(response, MAX_MANIFEST)?;
        let descriptor: SnapshotDescriptor =
            serde_json::from_value(body.get("snapshot").cloned().ok_or("云端快照回执缺失。")?)
                .map_err(|_| "云端快照回执无法识别。")?;
        validate_descriptor(&descriptor)?;
        if descriptor.id != id {
            return Err("云端快照身份不一致。".into());
        }
        Ok(descriptor)
    }
    fn read_object(&self, keys: &crypto::DerivedKeys, hash: &str) -> Result<Vec<u8>> {
        validate_hash(hash)?;
        let response = self
            .client
            .get(self.url(keys.vault_id(), &format!("/objects/{hash}")))
            .bearer_auth(keys.auth_bearer())
            .send()
            .map_err(|_| network_message())?;
        if !response.status().is_success() {
            return Err(http_error(response));
        }
        let bytes = limited_body(response, crypto::MAX_CIPHER_CHUNK_BYTES)?;
        if crypto::sha256(&bytes) != hash {
            return Err("云端加密文件校验失败，停止恢复且保留本机资料。".into());
        }
        Ok(bytes)
    }
    fn encrypt_file(
        &self,
        spool: &Connection,
        keys: &crypto::DerivedKeys,
        bytes: &[u8],
    ) -> Result<EncryptedFile> {
        let mut chunks = Vec::new();
        for part in bytes.chunks(crypto::MAX_PLAINTEXT_CHUNK_BYTES) {
            let cached = store::cache_encrypt_chunk(spool, keys, part)?;
            chunks.push(Chunk {
                hash: cached.cipher_sha256,
                size: part.len(),
                cipher_size: cached.ciphertext.len(),
            });
        }
        Ok(EncryptedFile {
            sha256: crypto::sha256(bytes),
            size: bytes.len(),
            chunks,
        })
    }
    fn prepare_attempt(
        &self,
        conn: &mut Connection,
        keys: &crypto::DerivedKeys,
        state: &store::CloudState,
    ) -> Result<Attempt> {
        let snapshot = store::snapshot_main(conn)?;
        // snapshot_main already validates the complete portable-envelope budget.
        let id = Uuid::new_v4().simple().to_string();
        let spool = self.spool()?;
        let document = self.encrypt_file(&spool, keys, snapshot.document_json.as_bytes())?;
        let mut blobs = Vec::new();
        for blob in &snapshot.blobs {
            blobs.push(BlobFile {
                hash: blob.hash.clone(),
                file: self.encrypt_file(&spool, keys, &blob.bytes)?,
            });
        }
        let manifest = Manifest {
            schema: "opsdeck.cloud.snapshot.v1".into(),
            vault_id: keys.vault_id().into(),
            snapshot_id: id.clone(),
            revision: snapshot.revision,
            created_at: snapshot.created_at,
            content_sha256: snapshot.content_sha256.clone(),
            document,
            blobs,
        };
        let manifest_bytes = serde_json::to_vec(&manifest).map_err(|_| "加密快照目录无法编码。")?;
        if manifest_bytes.len() > MAX_MANIFEST {
            return Err("快照附件目录超过上限，请先整理归档资料。".into());
        }
        let encrypted = store::cache_encrypt_chunk(&spool, keys, &manifest_bytes)?;
        let mut objects = BTreeSet::new();
        for file in
            std::iter::once(&manifest.document).chain(manifest.blobs.iter().map(|b| &b.file))
        {
            for chunk in &file.chunks {
                objects.insert(chunk.hash.clone());
            }
        }
        objects.insert(encrypted.cipher_sha256.clone());
        if objects.len() > MAX_OBJECTS {
            return Err("快照分片超过上限，请先整理归档资料。".into());
        }
        let mut total = 0_u64;
        for hash in &objects {
            total += store::load_cipher_chunk(&spool, keys, hash)?.len() as u64;
        }
        if total > store::MAX_BACKUP_BYTES as u64 {
            return Err("加密快照超过160 MB，请先整理归档资料。".into());
        }
        Ok(Attempt {
            request: SnapshotRequest {
                id,
                base_snapshot_id: state.head_snapshot_id.clone(),
                manifest_hash: encrypted.cipher_sha256,
                object_hashes: objects.into_iter().collect(),
            },
            revision: snapshot.revision,
            content_sha256: snapshot.content_sha256,
            total_bytes: total,
        })
    }
    pub fn sync(&self) -> Result<CloudStatus> {
        self.tick(true)?;
        self.refresh(None)
    }
    fn tick(&self, manual: bool) -> Result<()> {
        let Ok(_operation) = self.operation.try_lock() else {
            return if manual {
                Err("云同步正在处理上一项操作。".into())
            } else {
                Ok(())
            };
        };
        let _process = match self.process_lock() {
            Ok(lock) => lock,
            Err(error) => return if manual { Err(error) } else { Ok(()) },
        };
        let mut conn = self.connection()?;
        let state = store::status(&conn)?;
        let meta = self.metadata(&conn)?;
        if !state.enabled {
            if manual {
                return Err("请先连接云空间。".into());
            }
            return Ok(());
        }
        if state.paused || meta.restore_pending {
            if manual {
                return Err("同步已暂停，请先完成恢复确认或恢复同步。".into());
            }
            self.refresh(None)?;
            return Ok(());
        }
        let Some(keys) = self.keys.lock().unwrap().clone() else {
            self.refresh(None)?;
            return Ok(());
        };
        if meta.phase == "conflict" {
            self.refresh(None)?;
            return Ok(());
        }
        if !manual
            && (meta.phase == "quota"
                || meta.phase == "error"
                || meta
                    .next_retry_at
                    .as_ref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .is_some_and(|at| at > Utc::now()))
        {
            self.refresh(None)?;
            return Ok(());
        }
        if state.pending_revision.is_none() && meta.attempt.is_none() {
            let due = meta
                .last_head_checked_at
                .as_ref()
                .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                .is_none_or(|at| Utc::now().signed_duration_since(at).num_seconds() >= 60);
            if manual || due {
                match self.read_head(&keys) {
                    Ok(head) => {
                        let mut checked = meta.clone();
                        checked.last_head_checked_at = Some(Utc::now().to_rfc3339());
                        checked.remote_head = head.id();
                        checked.used_bytes = head.used_bytes;
                        checked.quota_bytes = head.quota_bytes;
                        checked.failures = 0;
                        checked.next_retry_at = None;
                        checked.error_code = None;
                        checked.message = None;
                        checked.phase = "idle".into();
                        if head.id() != state.head_snapshot_id {
                            self.set_conflict(
                                &conn,
                                checked,
                                "云端已有另一设备的新版本，请预览后选择恢复；本机资料保持不变。",
                            )?;
                        } else {
                            self.save_metadata(&conn, &checked)?;
                        }
                    }
                    Err(message) => {
                        self.record_failure(
                            if message.starts_with("AUTH:") {
                                "AUTH"
                            } else {
                                "NETWORK"
                            },
                            &message,
                            !message.starts_with("AUTH:"),
                        )?;
                    }
                }
            }
            self.refresh(None)?;
            return Ok(());
        }
        let result = self.upload_pending(&mut conn, &keys, state, meta);
        if let Err(message) = result {
            let (code, retry) = if message.starts_with("QUOTA:") {
                ("QUOTA", false)
            } else if message.starts_with("AUTH:") {
                ("AUTH", false)
            } else if message.starts_with("NETWORK:")
                || message.starts_with("HTTP:5")
                || message.starts_with("HTTP:429")
            {
                ("NETWORK", true)
            } else {
                ("LOCAL", false)
            };
            self.record_failure(code, &message, retry)?;
        }
        self.refresh(None)?;
        Ok(())
    }
    fn upload_pending(
        &self,
        conn: &mut Connection,
        keys: &crypto::DerivedKeys,
        state: store::CloudState,
        mut meta: Metadata,
    ) -> Result<()> {
        if state.vault_id.as_deref() != Some(keys.vault_id()) {
            return Err("解锁密钥与云空间绑定不一致。".into());
        }
        // ack_upload is its own atomic transaction. A crash immediately after it
        // must only finish metadata cleanup, never create another upload ticket.
        if let Some(attempt) = &meta.attempt {
            if state.head_snapshot_id.as_deref() == Some(&attempt.request.id)
                && state.last_synced_revision == Some(attempt.revision)
                && state.last_synced_content_sha256.as_deref() == Some(&attempt.content_sha256)
                && store::pending_upload(conn)?.is_none()
            {
                let head = self.read_head(keys)?;
                let descriptor = self.read_descriptor(keys, &attempt.request.id)?;
                if descriptor.request() != attempt.request {
                    return Err("已确认快照的云端回执发生变化。".into());
                }
                let expected = attempt.request.id.clone();
                meta.attempt = None;
                meta.failures = 0;
                meta.next_retry_at = None;
                meta.error_code = None;
                meta.message = None;
                meta.phase = "idle".into();
                meta.remote_head = head.id();
                meta.used_bytes = head.used_bytes;
                meta.quota_bytes = head.quota_bytes;
                if head.id().as_deref() != Some(&expected) {
                    return self.set_conflict(
                        conn,
                        meta,
                        "备份已确认，但云端已有另一设备的新版本，请核对后继续。",
                    );
                }
                self.save_metadata(conn, &meta)?;
                if state.pending_revision.is_none() {
                    return Ok(());
                }
            }
        }
        let attempt = if let Some(attempt) = &meta.attempt {
            attempt.clone()
        } else {
            let attempt = self.prepare_attempt(conn, keys, &state)?;
            meta.attempt = Some(attempt.clone());
            meta.phase = "idle".into();
            self.save_metadata(conn, &meta)?;
            attempt
        };
        validate_request(&attempt.request)?;
        let ticket = if let Some(ticket) = store::pending_upload(conn)? {
            if ticket.snapshot_id != attempt.request.id
                || ticket.revision != attempt.revision
                || ticket.base_snapshot_id != attempt.request.base_snapshot_id
                || ticket.content_sha256 != attempt.content_sha256
            {
                return Err("未完成同步任务与加密快照不一致，请保留本机资料。".into());
            }
            ticket
        } else {
            store::begin_upload(
                conn,
                keys.vault_id(),
                &attempt.request.id,
                attempt.revision,
                attempt.request.base_snapshot_id.as_deref(),
                &attempt.content_sha256,
            )?
        };
        let head = self.read_head(keys)?;
        meta.used_bytes = head.used_bytes;
        meta.quota_bytes = head.quota_bytes;
        meta.remote_head = head.id();
        if head.id().as_deref() == Some(&attempt.request.id) {
            return self.acknowledge(conn, keys, &ticket, &attempt, meta);
        }
        if head.id() != attempt.request.base_snapshot_id {
            return self.set_conflict(
                conn,
                meta,
                "另一个设备已保存新版本，本机资料和云端历史均已保留。请选择恢复云端或保留本机。",
            );
        }
        self.save_metadata(conn, &meta)?;
        self.refresh(Some("syncing"))?;
        let spool = self.spool()?;
        let mut uploaded = 0_u64;
        self.progress(uploaded, attempt.total_bytes);
        for hash in &attempt.request.object_hashes {
            let cipher = store::load_cipher_chunk(&spool, keys, hash)?;
            let size = cipher.len();
            let response = self
                .client
                .put(self.url(keys.vault_id(), &format!("/objects/{hash}")))
                .bearer_auth(keys.auth_bearer())
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(cipher)
                .send()
                .map_err(|_| network_message())?;
            let receipt = response_json(response, 16 * 1024)?;
            if receipt.get("hash").and_then(Value::as_str) != Some(hash)
                || receipt.get("size").and_then(Value::as_u64) != Some(size as u64)
            {
                return Err("云端分片保存回执不一致，仍保留待同步任务。".into());
            }
            uploaded += size as u64;
            self.progress(uploaded, attempt.total_bytes);
        }
        let response = self
            .client
            .post(self.url(keys.vault_id(), "/snapshots"))
            .bearer_auth(keys.auth_bearer())
            .json(&attempt.request)
            .send()
            .map_err(|_| network_message())?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            let body = limited_json(response, MAX_MANIFEST)?;
            let remote = body
                .get("headSnapshotId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(id) = &remote {
                validate_id(id)?;
            }
            meta.remote_head = remote;
            return self.set_conflict(
                conn,
                meta,
                "同步时发现另一设备的新版本。两份完整快照均已保留，请选择需要继续使用的版本。",
            );
        }
        let body = response_json(response, MAX_MANIFEST)?;
        let receipt: SnapshotDescriptor = serde_json::from_value(
            body.get("snapshot")
                .cloned()
                .ok_or("云端快照提交回执不完整。")?,
        )
        .map_err(|_| "云端快照提交回执无法识别。")?;
        validate_descriptor(&receipt)?;
        if receipt.request() != attempt.request {
            return Err("云端快照回执与本机任务不一致，未确认同步成功。".into());
        }
        self.acknowledge(conn, keys, &ticket, &attempt, meta)
    }
    fn acknowledge(
        &self,
        conn: &mut Connection,
        keys: &crypto::DerivedKeys,
        ticket: &store::UploadTicket,
        attempt: &Attempt,
        mut meta: Metadata,
    ) -> Result<()> {
        let descriptor = self.read_descriptor(keys, &attempt.request.id)?;
        if descriptor.request() != attempt.request {
            return Err("云端历史读回校验失败，未清除待同步任务。".into());
        }
        let manifest_cipher = self.read_object(keys, &attempt.request.manifest_hash)?;
        let plain = crypto::decrypt_chunk(keys, &manifest_cipher)?;
        let manifest: Manifest =
            serde_json::from_slice(&plain).map_err(|_| "云端目录读回校验失败。")?;
        if manifest.snapshot_id != attempt.request.id
            || manifest.content_sha256 != attempt.content_sha256
            || manifest.revision != attempt.revision
            || manifest.vault_id != keys.vault_id()
        {
            return Err("云端目录身份与本机任务不一致。".into());
        }
        let head = self.read_head(keys)?;
        store::ack_upload(conn, ticket)?;
        meta.attempt = None;
        meta.failures = 0;
        meta.next_retry_at = None;
        meta.error_code = None;
        meta.message = None;
        meta.used_bytes = head.used_bytes;
        meta.quota_bytes = head.quota_bytes;
        meta.remote_head = head.id();
        meta.phase = "idle".into();
        if head.id().as_deref() != Some(&attempt.request.id) {
            self.set_conflict(
                conn,
                meta,
                "本次快照已保存，但云端随后出现另一设备的新版本。请核对后继续。",
            )?;
        } else {
            self.save_metadata(conn, &meta)?;
        }
        // A cache cleanup failure cannot undo a completed remote backup.
        if let Ok(spool) = self.spool() {
            let _ = store::prune_cache(&spool, keys.vault_id(), &attempt.request.object_hashes);
        }
        Ok(())
    }
    fn set_conflict(&self, conn: &Connection, mut meta: Metadata, message: &str) -> Result<()> {
        meta.phase = "conflict".into();
        meta.error_code = Some("CONFLICT".into());
        meta.message = Some(message.into());
        meta.next_retry_at = None;
        self.save_metadata(conn, &meta)
    }
    fn record_failure(&self, code: &str, message: &str, retry: bool) -> Result<()> {
        let conn = self.connection()?;
        let mut meta = self.metadata(&conn)?;
        meta.failures = meta.failures.saturating_add(1);
        meta.phase = if retry {
            "retrying"
        } else if code == "QUOTA" {
            "quota"
        } else {
            "error"
        }
        .into();
        meta.error_code = Some(code.into());
        meta.message = Some(message.chars().take(240).collect());
        meta.next_retry_at = if retry {
            let seconds =
                (2_i64.pow(meta.failures.min(9)) + (rand::random::<u8>() % 4) as i64).min(900);
            Some((Utc::now() + ChronoDuration::seconds(seconds)).to_rfc3339())
        } else {
            None
        };
        self.save_metadata(&conn, &meta)?;
        self.refresh(None)?;
        Ok(())
    }
    pub fn keep_local(
        &self,
        expected_head: Option<&str>,
        expected_revision: i64,
        confirmed: bool,
    ) -> Result<CloudStatus> {
        if !confirmed {
            return Err("请先确认保留本机版本，原云端历史会继续保留。".into());
        }
        if let Some(id) = expected_head {
            validate_id(id)?;
        }
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "同步正在处理，请稍后重试。")?;
        let _process = self.process_lock()?;
        let keys = self.keys()?;
        let mut conn = self.connection()?;
        require_revision(&conn, expected_revision)?;
        let head = self.read_head(&keys)?;
        if head.id().as_deref() != expected_head {
            self.update_remote_head(&conn, &head)?;
            return Err("云端版本已变化，请刷新后重新确认。".into());
        }
        let mut meta = self.metadata(&conn)?;
        meta.attempt = None;
        meta.restore_pending = false;
        meta.remote_head = head.id();
        meta.phase = "idle".into();
        meta.failures = 0;
        meta.next_retry_at = None;
        meta.error_code = None;
        meta.message = None;
        self.commit_resolution(
            &mut conn,
            keys.vault_id(),
            expected_head,
            expected_revision,
            false,
            &meta,
        )?;
        *self.restore.lock().unwrap() = None;
        self.refresh(None)
    }
    fn commit_resolution(
        &self,
        conn: &mut Connection,
        vault: &str,
        head: Option<&str>,
        revision: i64,
        paused: bool,
        meta: &Metadata,
    ) -> Result<()> {
        crypto::validate_vault_id(vault)?;
        if let Some(id) = head {
            validate_id(id)?;
        }
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|_| "无法开始云同步确认事务。")?;
        let state = store::status(&tx)?;
        if !state.enabled || state.vault_id.as_deref() != Some(vault) {
            return Err("云空间绑定已变化，未修改同步基准。".into());
        }
        require_revision(&tx, revision)?;
        tx.execute("UPDATE cloud_state SET head_snapshot_id=?1,paused=?2,last_synced_revision=NULL,last_synced_at=NULL,last_synced_content_sha256=NULL WHERE workspace_key='main'", params![head, paused]).map_err(|_| "云同步确认尚未保存。")?;
        tx.execute("DELETE FROM cloud_uploads WHERE workspace_key='main'", [])
            .map_err(|_| "旧同步任务尚未安全交接。")?;
        store::queue_saved_revision(&tx, "main", revision)?;
        self.save_metadata(&tx, meta)?;
        tx.commit().map_err(|_| "云同步确认尚未安全提交。")?;
        Ok(())
    }
    fn update_remote_head(&self, conn: &Connection, head: &Head) -> Result<()> {
        let mut meta = self.metadata(conn)?;
        meta.remote_head = head.id();
        meta.used_bytes = head.used_bytes;
        meta.quota_bytes = head.quota_bytes;
        self.set_conflict(conn, meta, "云端版本已经变化，请刷新并重新确认。")?;
        self.refresh(None)?;
        Ok(())
    }
    fn decrypt_file(
        &self,
        keys: &crypto::DerivedKeys,
        file: &EncryptedFile,
        allowed: &BTreeSet<String>,
        max_size: usize,
        spool: &Connection,
        cache: &mut HashMap<String, Vec<u8>>,
    ) -> Result<Vec<u8>> {
        validate_hash(&file.sha256)?;
        if file.size > max_size || file.chunks.len() > MAX_OBJECTS {
            return Err("云端文件超过本机恢复限制。".into());
        }
        let mut bytes = Vec::with_capacity(file.size);
        for chunk in &file.chunks {
            if !allowed.contains(&chunk.hash)
                || chunk.size > crypto::MAX_PLAINTEXT_CHUNK_BYTES
                || chunk.cipher_size != chunk.size + 28
            {
                return Err("云端目录分片声明无效。".into());
            }
            if !cache.contains_key(&chunk.hash) {
                // Keep restore memory bounded independently of total backup size.
                if cache.values().map(Vec::len).sum::<usize>() + chunk.cipher_size
                    > 2 * crypto::MAX_CIPHER_CHUNK_BYTES
                {
                    cache.clear();
                }
                let cipher = self.read_object(keys, &chunk.hash)?;
                // A recovered device can reuse the authenticated cloud ciphertext
                // instead of uploading unchanged attachments under new nonces.
                store::cache_import_cipher(spool, keys, &chunk.hash, &cipher)?;
                cache.insert(chunk.hash.clone(), cipher);
            }
            let encrypted = cache.get(&chunk.hash).unwrap();
            if encrypted.len() != chunk.cipher_size {
                return Err("云端分片长度不一致。".into());
            }
            let plain = crypto::decrypt_chunk(keys, encrypted)?;
            if plain.len() != chunk.size || bytes.len().saturating_add(plain.len()) > file.size {
                return Err("云端分片解密长度不一致。".into());
            }
            bytes.extend(plain);
        }
        if bytes.len() != file.size || crypto::sha256(&bytes) != file.sha256 {
            return Err("云端文件完整性校验失败，未修改本机资料。".into());
        }
        Ok(bytes)
    }
    fn download_snapshot(
        &self,
        keys: &crypto::DerivedKeys,
        descriptor: &SnapshotDescriptor,
    ) -> Result<store::SnapshotData> {
        let cipher = self.read_object(keys, &descriptor.manifest_hash)?;
        let plain = crypto::decrypt_chunk(keys, &cipher)?;
        if plain.len() > MAX_MANIFEST {
            return Err("云端目录过大。".into());
        }
        let manifest: Manifest =
            serde_json::from_slice(&plain).map_err(|_| "云端目录内容无法识别。")?;
        if manifest.schema != "opsdeck.cloud.snapshot.v1"
            || manifest.vault_id != keys.vault_id()
            || manifest.snapshot_id != descriptor.id
        {
            return Err("云端目录身份不一致，未修改本机资料。".into());
        }
        let allowed: BTreeSet<_> = descriptor
            .object_hashes
            .iter()
            .cloned()
            .chain(std::iter::once(descriptor.manifest_hash.clone()))
            .collect();
        let referenced: BTreeSet<_> = std::iter::once(&manifest.document)
            .chain(manifest.blobs.iter().map(|b| &b.file))
            .flat_map(|file| file.chunks.iter().map(|c| c.hash.clone()))
            .chain(std::iter::once(descriptor.manifest_hash.clone()))
            .collect();
        if referenced != allowed {
            return Err("云端目录与快照分片清单不一致。".into());
        }
        let spool = self.spool()?;
        let mut cache = HashMap::new();
        let document = self.decrypt_file(
            keys,
            &manifest.document,
            &allowed,
            store::MAX_DOCUMENT_BYTES,
            &spool,
            &mut cache,
        )?;
        let document = String::from_utf8(document).map_err(|_| "云端账套文字编码损坏。")?;
        let mut blobs = Vec::new();
        let mut total = document.len();
        let mut seen = BTreeSet::new();
        for blob in &manifest.blobs {
            if !seen.insert(blob.hash.clone()) || blob.hash != blob.file.sha256 {
                return Err("云端目录含重复或不一致的附件。".into());
            }
            total = total
                .checked_add(blob.file.size)
                .ok_or("云端资料长度溢出。")?;
            if total > store::MAX_BACKUP_BYTES {
                return Err("云端资料超过恢复上限。".into());
            }
            blobs.push(store::SnapshotBlob {
                hash: blob.hash.clone(),
                bytes: self.decrypt_file(
                    keys,
                    &blob.file,
                    &allowed,
                    store::MAX_ATTACHMENT_BYTES,
                    &spool,
                    &mut cache,
                )?,
            });
        }
        let snapshot = store::snapshot_from_parts(document, blobs, manifest.created_at)?;
        if snapshot.revision != manifest.revision
            || snapshot.content_sha256 != manifest.content_sha256
        {
            return Err("解密后的账套与云端目录版本不一致。".into());
        }
        snapshot.to_plain_backup_bytes()?;
        Ok(snapshot)
    }
    pub fn prepare_restore(
        &self,
        snapshot_id: &str,
        expected_revision: i64,
    ) -> Result<RestorePreview> {
        validate_id(snapshot_id)?;
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "云同步正在处理，请稍后重试。")?;
        let _process = self.process_lock()?;
        let keys = self.keys()?;
        let mut conn = self.connection()?;
        require_revision(&conn, expected_revision)?;
        let state = store::status(&conn)?;
        let head = self.read_head(&keys)?;
        let descriptor = self.read_descriptor(&keys, snapshot_id)?;
        let snapshot = self.download_snapshot(&keys, &descriptor)?;
        require_revision(&conn, expected_revision)?;
        let document: Value =
            serde_json::from_str(&snapshot.document_json).map_err(|_| "恢复预览账套无效。")?;
        let bytes = snapshot.to_plain_backup_bytes()?;
        let token = Uuid::new_v4().simple().to_string();
        let session = RestoreSession {
            token: token.clone(),
            head: head.id(),
            expected_revision,
            normalized_document_hash: normalized_document_hash(&document)?,
            source_audit_log: document.get("auditLog").cloned().unwrap_or(json!([])),
            was_paused: state.paused,
        };
        store::set_paused(&mut conn, true)?;
        let mut meta = self.metadata(&conn)?;
        meta.restore_pending = true;
        meta.phase = "restoring".into();
        meta.remote_head = head.id();
        meta.error_code = None;
        meta.message = Some("云端快照已解密并校验，等待预览确认；本机账套尚未替换。".into());
        self.save_metadata(&conn, &meta)?;
        *self.restore.lock().unwrap() = Some(session);
        self.refresh(None)?;
        Ok(RestorePreview {
            token,
            snapshot_id: snapshot_id.into(),
            head_snapshot_id: head.id(),
            expected_revision,
            bytes,
        })
    }
    pub fn cancel_restore(&self, token: &str) -> Result<CloudStatus> {
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "云同步正在处理，请稍后重试。")?;
        let _process = self.process_lock()?;
        let mut conn = self.connection()?;
        let mut restore = self.restore.lock().unwrap();
        let session = restore.as_ref().ok_or("恢复预览已失效，请重新获取。")?;
        if session.token != token {
            return Err("恢复预览标记不一致。".into());
        }
        let changed = local_revision(&conn)? != Some(session.expected_revision);
        let mut meta = self.metadata(&conn)?;
        let conflict = meta.phase == "conflict";
        store::set_paused(&mut conn, changed || session.was_paused || conflict)?;
        meta.restore_pending = false;
        if !conflict {
            meta.phase = "idle".into();
            meta.message = changed.then(|| {
                "本机版本已变化，云同步继续暂停。请核对资料后明确保留本机或重新预览云端。".into()
            });
            meta.error_code = None;
        }
        self.save_metadata(&conn, &meta)?;
        *restore = None;
        drop(restore);
        self.refresh(None)
    }
    /// Read the real server immediately before the renderer commits its validated
    /// restore. finish_restore checks again after that local transaction.
    pub fn validate_restore(&self, token: &str, expected_revision: i64) -> Result<CloudStatus> {
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "云同步正在处理，请稍后重试。")?;
        let _process = self.process_lock()?;
        let keys = self.keys()?;
        let conn = self.connection()?;
        let restore = self.restore.lock().unwrap();
        let session = restore.as_ref().ok_or("恢复预览已失效，请重新获取。")?;
        if session.token != token || session.expected_revision != expected_revision {
            return Err("恢复预览身份已变化，请重新确认。".into());
        }
        require_revision(&conn, expected_revision)?;
        let head = self.read_head(&keys)?;
        if head.id() != session.head {
            self.update_remote_head(&conn, &head)?;
            return Err("云端版本在预览后已变化，本机资料尚未替换。请取消并重新读取快照。".into());
        }
        let mut meta = self.metadata(&conn)?;
        meta.remote_head = head.id();
        meta.used_bytes = head.used_bytes;
        meta.quota_bytes = head.quota_bytes;
        self.save_metadata(&conn, &meta)?;
        self.refresh(None)
    }
    pub fn finish_restore(&self, token: &str, applied_revision: i64) -> Result<CloudStatus> {
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "云同步正在处理，请稍后重试。")?;
        let _process = self.process_lock()?;
        let keys = self.keys()?;
        let mut conn = self.connection()?;
        let mut restore = self.restore.lock().unwrap();
        let session = restore
            .as_ref()
            .ok_or("恢复确认会话已失效，请核对本机资料后明确保留本机版本。")?;
        if session.token != token
            || session.expected_revision.checked_add(1) != Some(applied_revision)
        {
            return Err("恢复确认身份已变化，不会重复替换账套。".into());
        }
        require_revision(&conn, applied_revision)?;
        let snapshot = store::snapshot_main(&mut conn)?;
        let document: Value =
            serde_json::from_str(&snapshot.document_json).map_err(|_| "恢复后的账套无效。")?;
        if normalized_document_hash(&document)? != session.normalized_document_hash
            || !valid_restore_audit(
                &session.source_audit_log,
                document.get("auditLog").unwrap_or(&Value::Null),
                document.get("id").and_then(Value::as_str),
            )
        {
            return Err(
                "本机资料与本次恢复预览不一致，云同步继续暂停；请核对后明确保留本机版本。".into(),
            );
        }
        let head = self.read_head(&keys)?;
        if head.id() != session.head {
            self.update_remote_head(&conn, &head)?;
            return self.refresh(None);
        }
        let mut meta = self.metadata(&conn)?;
        meta.restore_pending = false;
        meta.attempt = None;
        meta.phase = "idle".into();
        meta.remote_head = head.id();
        meta.error_code = None;
        meta.message = None;
        meta.next_retry_at = None;
        meta.failures = 0;
        self.commit_resolution(
            &mut conn,
            keys.vault_id(),
            head.id().as_deref(),
            applied_revision,
            session.was_paused,
            &meta,
        )?;
        *restore = None;
        drop(restore);
        self.refresh(None)
    }
    pub fn needs_close_confirmation(&self) -> Result<bool> {
        let conn = self.connection()?;
        let state = store::status(&conn)?;
        let meta = self.metadata(&conn)?;
        Ok(state.enabled
            && (state.pending_revision.is_some()
                || store::pending_upload(&conn)?.is_some()
                || meta.restore_pending
                || local_revision(&conn)? != state.last_synced_revision))
    }
}

fn reject_link(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            Err("云同步存储路径不是普通文件。".into())
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("云同步存储路径无法读取。".into()),
    }
}
fn private_permissions(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|_| "加密缓存权限设置失败。")?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
fn validate_id(id: &str) -> Result<()> {
    crypto::validate_vault_id(id)
}
fn validate_hash(hash: &str) -> Result<()> {
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        Err("云端文件摘要格式无效。".into())
    } else {
        Ok(())
    }
}
fn validate_request(request: &SnapshotRequest) -> Result<()> {
    validate_id(&request.id)?;
    if let Some(id) = &request.base_snapshot_id {
        validate_id(id)?;
    }
    validate_hash(&request.manifest_hash)?;
    if request.object_hashes.len() > MAX_OBJECTS {
        return Err("云端快照分片数超过上限。".into());
    }
    let mut unique = BTreeSet::new();
    for hash in &request.object_hashes {
        validate_hash(hash)?;
        if !unique.insert(hash) {
            return Err("云端快照包含重复分片。".into());
        }
    }
    unique.insert(&request.manifest_hash);
    if unique.len() > MAX_OBJECTS {
        return Err("云端快照分片数超过上限。".into());
    }
    Ok(())
}
fn validate_descriptor(descriptor: &SnapshotDescriptor) -> Result<()> {
    validate_request(&descriptor.request())?;
    DateTime::parse_from_rfc3339(&descriptor.created_at).map_err(|_| "云端快照时间格式无效。")?;
    Ok(())
}
fn parse_invitation(invitation: &str) -> Result<(String, String)> {
    use base64::Engine;
    let parts: Vec<_> = invitation.trim().split('.').collect();
    if parts.len() != 3 || parts[0] != "ODI1" {
        return Err("请输入完整的云空间邀请码。".into());
    }
    validate_id(parts[1])?;
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[2])
        .map_err(|_| "邀请码格式无效。")?;
    if token.len() != 32
        || base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&token) != parts[2]
    {
        return Err("邀请码长度或编码无效。".into());
    }
    Ok((parts[1].into(), parts[2].into()))
}
fn network_message() -> String {
    "NETWORK: 云端暂时无法连接，资料已保存在本机，恢复连接后会自动重试。".into()
}
fn limited_body(mut response: Response, max: usize) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|v| v > max as u64) {
        return Err("云端返回内容超过协议限制。".into());
    }
    let expected = response.content_length();
    let mut bytes = Vec::new();
    (&mut response)
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| network_message())?;
    if bytes.len() > max || expected.is_some_and(|v| v != bytes.len() as u64) {
        return Err("NETWORK: 云端返回内容未完整接收，保留本机任务并稍后重试。".into());
    }
    Ok(bytes)
}
fn limited_json(response: Response, max: usize) -> Result<Value> {
    serde_json::from_slice(&limited_body(response, max)?)
        .map_err(|_| "云端返回格式无法识别。".into())
}
fn response_json(response: Response, max: usize) -> Result<Value> {
    if !response.status().is_success() {
        return Err(http_error(response));
    }
    limited_json(response, max)
}
fn http_error(response: Response) -> String {
    let status = response.status().as_u16();
    let code = limited_json(response, 16 * 1024)
        .ok()
        .and_then(|v| v.get("code").and_then(Value::as_str).map(str::to_owned));
    if status == 401 || status == 403 {
        "AUTH: 云空间凭据无效或已停用，请核对恢复密钥或联系管理员。".into()
    } else if matches!(
        code.as_deref(),
        Some("QUOTA")
            | Some("QUOTA_EXCEEDED")
            | Some("SNAPSHOT_LIMIT")
            | Some("HISTORY_LIMIT")
            | Some("OBJECT_LIMIT")
    ) || status == 507
    {
        "QUOTA: 云空间容量或历史版本数已满，之前的备份仍保留；请联系管理员处理额度后重试。".into()
    } else if status == 409 {
        "云空间版本或邀请码状态已变化，请刷新后重新核对。".into()
    } else {
        format!("HTTP:{status} 云端未完成请求，本机资料与待同步任务均已保留。")
    }
}
fn local_revision(conn: &Connection) -> Result<Option<i64>> {
    conn.query_row(
        "SELECT revision FROM platform_documents WHERE workspace_key='main'",
        [],
        |r| r.get(0),
    )
    .optional()
    .map_err(|_| "本机账套版本无法读取。".into())
}
fn require_revision(conn: &Connection, expected: i64) -> Result<()> {
    if expected < 0
        || expected > 9_007_199_254_740_990
        || local_revision(conn)?.unwrap_or(0) != expected
    {
        return Err("本机账套版本已经变化，请重新预览并确认。".into());
    }
    Ok(())
}
fn normalized_document_hash(document: &Value) -> Result<String> {
    let mut value = document.clone();
    let object = value.as_object_mut().ok_or("账套内容无效。")?;
    for key in ["revision", "updatedAt", "auditLog"] {
        object.remove(key);
    }
    Ok(crypto::sha256(
        &serde_json::to_vec(&value).map_err(|_| "账套校验无法编码。")?,
    ))
}
fn valid_restore_audit(before: &Value, after: &Value, book_id: Option<&str>) -> bool {
    let (Some(before), Some(after)) = (before.as_array(), after.as_array()) else {
        return false;
    };
    after.len() == before.len() + 1
        && after[..before.len()] == before[..]
        && after.last().is_some_and(|entry| {
            entry.get("action").and_then(Value::as_str) == Some("restore_backup")
                && entry.get("entityId").and_then(Value::as_str) == book_id
        })
}

#[cfg(test)]
#[path = "cloud_engine_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "cloud_engine_failure_tests.rs"]
mod failure_tests;
