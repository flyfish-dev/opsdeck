//! Failure boundaries use real loopback HTTP and real SQLite commits. All
//! documents, keys and objects here are generated synthetic fixtures.
use super::*;
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    process::Command,
};

const VAULT: &str = "0123456789abcdef0123456789abcdef";

#[derive(Default)]
struct FixtureKeys {
    values: Mutex<BTreeMap<String, String>>,
    fail_read: AtomicBool,
    fail_write: AtomicBool,
}
impl KeyStore for FixtureKeys {
    fn get(&self, vault: &str) -> Result<Option<String>> {
        if self.fail_read.load(Ordering::Acquire) {
            return Err("Synthetic credential store is locked".into());
        }
        Ok(self.values.lock().unwrap().get(vault).cloned())
    }
    fn set(&self, vault: &str, value: &str) -> Result<()> {
        if self.fail_write.load(Ordering::Acquire) {
            return Err("Synthetic credential store refused persistence".into());
        }
        self.values
            .lock()
            .unwrap()
            .insert(vault.into(), value.into());
        Ok(())
    }
    fn remove(&self, vault: &str) -> Result<()> {
        self.values.lock().unwrap().remove(vault);
        Ok(())
    }
}

struct FixtureDirectory(PathBuf);
impl FixtureDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("opsdeck-cloud-failure-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}
impl Drop for FixtureDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct HttpRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Vec<u8>,
}
enum HttpReply {
    DropConnection,
    Body {
        status: u16,
        body: Vec<u8>,
        truncate: bool,
    },
}
impl HttpReply {
    fn json(status: u16, body: Value) -> Self {
        Self::Body {
            status,
            body: serde_json::to_vec(&body).unwrap(),
            truncate: false,
        }
    }
}

struct RemoteFixture {
    bearer: String,
    head: Option<String>,
    snapshots: BTreeMap<String, SnapshotDescriptor>,
    objects: BTreeMap<String, Vec<u8>>,
    requests: Vec<(String, String)>,
    drop_commit_replies: usize,
    truncate_object_replies: usize,
}
impl RemoteFixture {
    fn descriptor(&self, id: &str) -> Option<SnapshotDescriptor> {
        self.snapshots.get(id).cloned().map(|mut descriptor| {
            descriptor.head = self.head.as_deref() == Some(id);
            descriptor
        })
    }
    fn route(&mut self, request: HttpRequest) -> HttpReply {
        self.requests
            .push((request.method.clone(), request.path.clone()));
        if request.authorization.as_deref() != Some(&format!("Bearer {}", self.bearer)) {
            return HttpReply::json(401, json!({"code":"AUTH"}));
        }
        let prefix = format!("/v1/vaults/{VAULT}");
        let Some(path) = request.path.strip_prefix(&prefix) else {
            return HttpReply::json(404, json!({"code":"NOT_FOUND"}));
        };
        if request.method == "GET" && path == "/head" {
            let snapshot = self.head.as_deref().and_then(|id| self.descriptor(id));
            return HttpReply::json(
                200,
                json!({
                    "snapshot":snapshot,"usedBytes":self.objects.values().map(Vec::len).sum::<usize>(),
                    "quotaBytes":200 * 1024 * 1024,"snapshotCount":self.snapshots.len()
                }),
            );
        }
        if let Some(hash) = path.strip_prefix("/objects/") {
            if request.method == "PUT" {
                if crypto::sha256(&request.body) != hash {
                    return HttpReply::json(400, json!({"code":"HASH"}));
                }
                let size = request.body.len();
                self.objects.entry(hash.into()).or_insert(request.body);
                return HttpReply::json(200, json!({"hash":hash,"size":size}));
            }
            if request.method == "GET" {
                let Some(body) = self.objects.get(hash).cloned() else {
                    return HttpReply::json(404, json!({"code":"NOT_FOUND"}));
                };
                let truncate = self.truncate_object_replies > 0;
                self.truncate_object_replies = self.truncate_object_replies.saturating_sub(1);
                return HttpReply::Body {
                    status: 200,
                    body,
                    truncate,
                };
            }
        }
        if request.method == "GET" {
            if let Some(id) = path.strip_prefix("/snapshots/") {
                return match self.descriptor(id) {
                    Some(descriptor) => HttpReply::json(200, json!({"snapshot":descriptor})),
                    None => HttpReply::json(404, json!({"code":"NOT_FOUND"})),
                };
            }
        }
        if request.method == "POST" && path == "/snapshots" {
            let request: SnapshotRequest = serde_json::from_slice(&request.body).unwrap();
            validate_request(&request).unwrap();
            if let Some(existing) = self.descriptor(&request.id) {
                assert!(
                    existing.request() == request,
                    "same ID must retain exactly the same content"
                );
                return HttpReply::json(200, json!({"snapshot":existing}));
            }
            if self.head != request.base_snapshot_id {
                return HttpReply::json(409, json!({"code":"CONFLICT","headSnapshotId":self.head}));
            }
            assert!(request
                .object_hashes
                .iter()
                .all(|hash| self.objects.contains_key(hash)));
            assert!(self.objects.contains_key(&request.manifest_hash));
            let descriptor = SnapshotDescriptor {
                id: request.id.clone(),
                base_snapshot_id: request.base_snapshot_id,
                manifest_hash: request.manifest_hash,
                object_hashes: request.object_hashes,
                created_at: "2026-12-14T00:00:00Z".into(),
                head: true,
            };
            self.head = Some(request.id.clone());
            self.snapshots.insert(request.id, descriptor.clone());
            if self.drop_commit_replies > 0 {
                // The server commit happens before the TCP reply is lost.
                self.drop_commit_replies -= 1;
                return HttpReply::DropConnection;
            }
            return HttpReply::json(201, json!({"snapshot":descriptor}));
        }
        HttpReply::json(404, json!({"code":"NOT_FOUND"}))
    }
}

struct FaultServer {
    origin: String,
    state: Arc<Mutex<RemoteFixture>>,
    stopped: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl FaultServer {
    fn new(material: &crypto::RecoveryMaterial) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}/v1", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(RemoteFixture {
            bearer: material.derive_keys().unwrap().auth_bearer(),
            head: None,
            snapshots: BTreeMap::new(),
            objects: BTreeMap::new(),
            requests: Vec::new(),
            drop_commit_replies: 0,
            truncate_object_replies: 0,
        }));
        let stopped = Arc::new(AtomicBool::new(false));
        let worker_state = state.clone();
        let worker_stopped = stopped.clone();
        let worker = thread::spawn(move || {
            while !worker_stopped.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        configure_fixture_stream(&stream).unwrap();
                        let request = read_fixture_request(&stream);
                        let Some(request) = request else { continue };
                        let reply = worker_state.lock().unwrap().route(request);
                        if let HttpReply::Body {
                            status,
                            body,
                            truncate,
                        } = reply
                        {
                            let reason = if status < 400 { "OK" } else { "Error" };
                            let header = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                            if stream.write_all(header.as_bytes()).is_ok() {
                                let end = if truncate { body.len() / 2 } else { body.len() };
                                let _ = stream.write_all(&body[..end]);
                                let _ = stream.flush();
                            }
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(error) => panic!("synthetic TCP listener failed: {error}"),
                }
            }
        });
        Self {
            origin,
            state,
            stopped,
            worker: Some(worker),
        }
    }
    fn commits(&self) -> usize {
        self.state.lock().unwrap().snapshots.len()
    }
    fn request_count(&self) -> usize {
        self.state.lock().unwrap().requests.len()
    }
}
impl Drop for FaultServer {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            worker.join().unwrap();
        }
    }
}
fn configure_fixture_stream(stream: &TcpStream) -> std::io::Result<()> {
    // Accepted sockets inherit the listener's nonblocking mode on some hosts.
    // The bounded request reader expects blocking reads until its timeout.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))
}

fn read_fixture_request(stream: &TcpStream) -> Option<HttpRequest> {
    let mut input = BufReader::new(stream.try_clone().ok()?);
    let mut first = String::new();
    if input.read_line(&mut first).ok()? == 0 {
        return None;
    }
    let parts: Vec<_> = first.split_whitespace().collect();
    if parts.len() != 3 {
        return None;
    }
    let method = parts[0].to_owned();
    let path = parts[1].to_owned();
    let mut length = 0;
    let mut header_bytes = first.len();
    let mut authorization = None;
    loop {
        let mut line = String::new();
        if input.read_line(&mut line).ok()? == 0 {
            return None;
        }
        header_bytes += line.len();
        if header_bytes > 64 * 1024 {
            return None;
        }
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':')?;
        match name.to_ascii_lowercase().as_str() {
            "content-length" => length = value.trim().parse::<usize>().ok()?,
            "authorization" => authorization = Some(value.trim().to_owned()),
            _ => {}
        }
    }
    if length > crypto::MAX_CIPHER_CHUNK_BYTES {
        return None;
    }
    let mut body = vec![0; length];
    input.read_exact(&mut body).ok()?;
    Some(HttpRequest {
        method,
        path,
        authorization,
        body,
    })
}

fn fixture_engine(
    dir: &FixtureDirectory,
    server: &FaultServer,
    keys: Arc<FixtureKeys>,
) -> Arc<Engine> {
    let mut engine = Engine::new(dir.0.clone(), keys, Arc::new(|_| {})).unwrap();
    let engine_mut = Arc::get_mut(&mut engine).unwrap();
    engine_mut.origin = server.origin.clone();
    engine_mut.client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(1))
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    engine
}
fn fixture_book(revision: i64, name: &str) -> Value {
    json!({"id":"synthetic-cloud-book","schemaVersion":9,"demo":false,"revision":revision,
        "createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T00:00:00Z",
        "contracts":[],"invoices":[],"transactions":[],"vouchers":[],"filings":[],"periods":[],
        "attachments":[],"auditLog":[],"profile":{"name":name}})
}
fn save_fixture(engine: &Engine, document: &Value, expected: i64, restore: bool) {
    crate::platform_store::save(
        &mut engine.connection().unwrap(),
        "main",
        document,
        expected,
        restore,
    )
    .unwrap();
}
fn current_document(engine: &Engine) -> Value {
    crate::platform_store::load(&engine.connection().unwrap(), "main")
        .unwrap()
        .unwrap()
}
fn persisted_attempt(engine: &Engine) -> Attempt {
    engine
        .metadata(&engine.connection().unwrap())
        .unwrap()
        .attempt
        .unwrap()
}
fn apply_restore_fixture(engine: &Engine, preview: &RestorePreview) -> Value {
    let envelope: Value = serde_json::from_slice(&preview.bytes).unwrap();
    let payload: Value = serde_json::from_str(envelope["payload"].as_str().unwrap()).unwrap();
    assert!(payload["blobs"].as_array().unwrap().is_empty());
    let mut document = payload["state"].clone();
    document["revision"] = json!(preview.expected_revision + 1);
    document["updatedAt"] = json!("2026-12-14T01:00:00Z");
    let id = document["id"].clone();
    document["auditLog"]
        .as_array_mut()
        .unwrap()
        .push(json!({"action":"restore_backup","entityId":id}));
    save_fixture(engine, &document, preview.expected_revision, true);
    document
}
fn fail_ack_metadata_cleanup(engine: &Engine) {
    engine.connection().unwrap().execute_batch(
        "CREATE TRIGGER fail_ack_metadata BEFORE UPDATE ON cloud_engine_meta
         WHEN json_extract(OLD.document,'$.attempt') IS NOT NULL
          AND json_extract(NEW.document,'$.attempt') IS NULL
          AND (SELECT head_snapshot_id FROM cloud_state WHERE workspace_key='main') = json_extract(OLD.document,'$.attempt.request.id')
          AND NOT EXISTS(SELECT 1 FROM cloud_uploads WHERE workspace_key='main')
         BEGIN SELECT RAISE(ABORT,'synthetic metadata failure after durable ack'); END;"
    ).unwrap();
}

#[test]
fn lost_commit_reply_reuses_snapshot_after_restart_without_acknowledging_newer_save() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let dir = FixtureDirectory::new();
    let keys = Arc::new(FixtureKeys::default());
    let engine = fixture_engine(&dir, &server, keys.clone());
    save_fixture(&engine, &fixture_book(1, "before interruption"), 0, false);
    engine
        .connect(&material.encoded(), None, true, true)
        .unwrap();
    server.state.lock().unwrap().drop_commit_replies = 1;
    let status = engine.sync().unwrap();
    assert_eq!(status.phase, "retrying");
    assert_eq!(status.pending_revision, Some(1));
    assert_eq!(status.synced_revision, None);
    let interrupted = persisted_attempt(&engine);
    assert_eq!(server.commits(), 1);
    assert_eq!(
        server.state.lock().unwrap().head.as_deref(),
        Some(interrupted.request.id.as_str())
    );
    save_fixture(
        &engine,
        &fixture_book(2, "saved while the old result was unknown"),
        1,
        false,
    );
    drop(engine);

    let reopened = fixture_engine(&dir, &server, keys);
    reopened.load_saved_key();
    let status = reopened.sync().unwrap();
    assert_eq!(status.phase, "pending");
    assert_eq!(status.synced_revision, Some(1));
    assert_eq!(status.pending_revision, Some(2));
    assert_eq!(
        status.head_snapshot_id.as_deref(),
        Some(interrupted.request.id.as_str())
    );
    assert_eq!(
        server.commits(),
        1,
        "lost reply must not create a second snapshot"
    );
    assert_eq!(current_document(&reopened)["revision"], 2);
    assert!(store::pending_upload(&reopened.connection().unwrap())
        .unwrap()
        .is_none());

    let status = reopened.sync().unwrap();
    assert_eq!(status.phase, "synced");
    assert_eq!(status.synced_revision, Some(2));
    assert_eq!(server.commits(), 2);
    let remote = server.state.lock().unwrap();
    let descriptor = remote
        .descriptor(status.head_snapshot_id.as_deref().unwrap())
        .unwrap();
    assert_eq!(
        descriptor.base_snapshot_id.as_deref(),
        Some(interrupted.request.id.as_str())
    );
}

#[test]
fn durable_ack_with_stale_metadata_recovers_both_with_and_without_newer_local_save() {
    for newer_save in [false, true] {
        let material = crypto::generate_recovery(VAULT).unwrap();
        let server = FaultServer::new(&material);
        let dir = FixtureDirectory::new();
        let keys = Arc::new(FixtureKeys::default());
        let engine = fixture_engine(&dir, &server, keys.clone());
        save_fixture(&engine, &fixture_book(1, "durably acknowledged"), 0, false);
        engine
            .connect(&material.encoded(), None, true, true)
            .unwrap();
        fail_ack_metadata_cleanup(&engine);
        let status = engine.sync().unwrap();
        assert_eq!(status.phase, "error");
        assert_eq!(status.synced_revision, Some(1));
        assert_eq!(status.pending_revision, None);
        let old_attempt = persisted_attempt(&engine);
        assert!(store::pending_upload(&engine.connection().unwrap())
            .unwrap()
            .is_none());
        assert_eq!(server.commits(), 1);
        engine
            .connection()
            .unwrap()
            .execute_batch("DROP TRIGGER fail_ack_metadata;")
            .unwrap();
        if newer_save {
            save_fixture(
                &engine,
                &fixture_book(2, "newer committed local document"),
                1,
                false,
            );
        }
        drop(engine);

        let reopened = fixture_engine(&dir, &server, keys);
        reopened.load_saved_key();
        let status = reopened.sync().unwrap();
        assert_eq!(status.phase, "synced");
        assert_eq!(status.synced_revision, Some(if newer_save { 2 } else { 1 }));
        assert!(status.pending_revision.is_none());
        assert!(reopened
            .metadata(&reopened.connection().unwrap())
            .unwrap()
            .attempt
            .is_none());
        assert_eq!(server.commits(), if newer_save { 2 } else { 1 });
        if !newer_save {
            assert_eq!(
                status.head_snapshot_id.as_deref(),
                Some(old_attempt.request.id.as_str())
            );
        }
    }
}

#[test]
fn stale_ack_metadata_does_not_override_a_new_remote_head() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let first_dir = FixtureDirectory::new();
    let first = fixture_engine(&first_dir, &server, Arc::new(FixtureKeys::default()));
    save_fixture(&first, &fixture_book(1, "first device"), 0, false);
    first
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    fail_ack_metadata_cleanup(&first);
    first.sync().unwrap();
    let acknowledged = persisted_attempt(&first);
    first
        .connection()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_ack_metadata;")
        .unwrap();
    save_fixture(
        &first,
        &fixture_book(2, "first device later local save"),
        1,
        false,
    );

    let other_dir = FixtureDirectory::new();
    let other = fixture_engine(&other_dir, &server, Arc::new(FixtureKeys::default()));
    save_fixture(
        &other,
        &fixture_book(1, "other device explicit choice"),
        0,
        false,
    );
    assert_eq!(
        other
            .connect(&material.encoded(), None, true, false)
            .unwrap()
            .phase,
        "conflict"
    );
    other
        .keep_local(Some(&acknowledged.request.id), 1, true)
        .unwrap();
    let other_status = other.sync().unwrap();
    assert_eq!(other_status.phase, "synced");

    let status = first.sync().unwrap();
    assert_eq!(status.phase, "conflict");
    assert_eq!(status.pending_revision, Some(2));
    assert_eq!(status.synced_revision, Some(1));
    assert_eq!(
        status.head_snapshot_id.as_deref(),
        Some(acknowledged.request.id.as_str())
    );
    assert_eq!(status.remote_snapshot_id, other_status.head_snapshot_id);
    assert!(first
        .metadata(&first.connection().unwrap())
        .unwrap()
        .attempt
        .is_none());
    assert_eq!(server.commits(), 2);
    assert_eq!(
        current_document(&first)["profile"]["name"],
        "first device later local save"
    );
}

#[test]
fn persisted_attempt_before_ticket_survives_restart_and_uses_its_original_ciphertext() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let dir = FixtureDirectory::new();
    let keys = Arc::new(FixtureKeys::default());
    let engine = fixture_engine(&dir, &server, keys.clone());
    save_fixture(&engine, &fixture_book(1, "captured snapshot"), 0, false);
    engine
        .connect(&material.encoded(), None, true, true)
        .unwrap();
    let mut conn = engine.connection().unwrap();
    let state = store::status(&conn).unwrap();
    let attempt = engine
        .prepare_attempt(&mut conn, &engine.keys().unwrap(), &state)
        .unwrap();
    let mut meta = engine.metadata(&conn).unwrap();
    meta.attempt = Some(attempt.clone());
    engine.save_metadata(&conn, &meta).unwrap();
    assert!(store::pending_upload(&conn).unwrap().is_none());
    save_fixture(
        &engine,
        &fixture_book(2, "saved while encryption was pending"),
        1,
        false,
    );
    drop(conn);
    drop(engine);

    let reopened = fixture_engine(&dir, &server, keys);
    reopened.load_saved_key();
    let status = reopened.sync().unwrap();
    assert_eq!(status.synced_revision, Some(1));
    assert_eq!(status.pending_revision, Some(2));
    assert_eq!(
        status.head_snapshot_id.as_deref(),
        Some(attempt.request.id.as_str())
    );
    let remote = server.state.lock().unwrap();
    assert!(remote.descriptor(&attempt.request.id).unwrap().request() == attempt.request);
    assert_eq!(remote.objects.len(), attempt.request.object_hashes.len());
}

#[test]
fn failed_resolution_metadata_write_rolls_back_head_ticket_ack_pause_and_queue_together() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let dir = FixtureDirectory::new();
    let engine = fixture_engine(&dir, &server, Arc::new(FixtureKeys::default()));
    save_fixture(
        &engine,
        &fixture_book(1, "previously synchronized"),
        0,
        false,
    );
    engine
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    assert_eq!(engine.sync().unwrap().phase, "synced");
    save_fixture(&engine, &fixture_book(2, "pending edit"), 1, false);
    let mut conn = engine.connection().unwrap();
    let state = store::status(&conn).unwrap();
    let attempt = engine
        .prepare_attempt(&mut conn, &engine.keys().unwrap(), &state)
        .unwrap();
    let ticket = store::begin_upload(
        &mut conn,
        VAULT,
        &attempt.request.id,
        attempt.revision,
        attempt.request.base_snapshot_id.as_deref(),
        &attempt.content_sha256,
    )
    .unwrap();
    store::set_paused(&mut conn, true).unwrap();
    let mut before_meta = engine.metadata(&conn).unwrap();
    before_meta.attempt = Some(attempt);
    before_meta.restore_pending = true;
    before_meta.phase = "restoring".into();
    engine.save_metadata(&conn, &before_meta).unwrap();
    // An absent queue is deliberate: the resolution must create it atomically,
    // so rollback must also undo this insertion, not only a no-op upsert.
    conn.execute("DELETE FROM cloud_outbox WHERE workspace_key='main'", [])
        .unwrap();
    let before = store::status(&conn).unwrap();
    let before_json: String = conn
        .query_row(
            "SELECT document FROM cloud_engine_meta WHERE id=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    conn.execute_batch("CREATE TRIGGER fail_resolution_meta BEFORE UPDATE ON cloud_engine_meta BEGIN SELECT RAISE(ABORT,'synthetic resolution metadata failure'); END;").unwrap();
    let mut resolved = before_meta.clone();
    resolved.attempt = None;
    resolved.restore_pending = false;
    resolved.phase = "idle".into();
    let new_head = "f".repeat(32);
    assert!(engine
        .commit_resolution(&mut conn, VAULT, Some(&new_head), 2, false, &resolved)
        .is_err());
    assert_eq!(store::status(&conn).unwrap(), before);
    assert_eq!(store::pending_upload(&conn).unwrap(), Some(ticket));
    let after_json: String = conn
        .query_row(
            "SELECT document FROM cloud_engine_meta WHERE id=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(after_json, before_json);
    assert_eq!(current_document(&engine)["revision"], 2);
    conn.execute_batch("DROP TRIGGER fail_resolution_meta;")
        .unwrap();
    engine
        .commit_resolution(&mut conn, VAULT, Some(&new_head), 2, false, &resolved)
        .unwrap();
    let resolved = store::status(&conn).unwrap();
    assert_eq!(
        resolved.head_snapshot_id.as_deref(),
        Some(new_head.as_str())
    );
    assert_eq!(resolved.pending_revision, Some(2));
    assert_eq!(resolved.last_synced_revision, None);
    assert!(!resolved.paused);
    assert!(store::pending_upload(&conn).unwrap().is_none());
}

#[test]
fn wrong_key_and_unavailable_credential_store_do_not_clear_or_upload_the_local_queue() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let wrong = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let dir = FixtureDirectory::new();
    let keys = Arc::new(FixtureKeys::default());
    let engine = fixture_engine(&dir, &server, keys.clone());
    save_fixture(
        &engine,
        &fixture_book(1, "unacknowledged local data"),
        0,
        false,
    );
    assert!(engine.connect(&wrong.encoded(), None, true, true).is_err());
    let state = engine.status().unwrap();
    assert!(!state.enabled);
    assert_eq!(state.pending_revision, Some(1));
    assert!(engine.keys().is_err());
    assert_eq!(server.commits(), 0);

    engine
        .connect(&material.encoded(), None, true, true)
        .unwrap();
    keys.fail_read.store(true, Ordering::Release);
    drop(engine);
    let reopened = fixture_engine(&dir, &server, keys.clone());
    let requests = server.request_count();
    reopened.load_saved_key();
    let status = reopened.status().unwrap();
    assert_eq!(status.phase, "locked");
    assert_eq!(status.error_code.as_deref(), Some("KEYCHAIN"));
    assert_eq!(status.pending_revision, Some(1));
    reopened.tick(false).unwrap();
    assert_eq!(server.request_count(), requests);
    assert_eq!(server.commits(), 0);

    keys.fail_write.store(true, Ordering::Release);
    let status = reopened.unlock(&material.encoded(), true).unwrap();
    assert!(!status.key_stored);
    assert_eq!(status.pending_revision, Some(1));
    assert!(status.message.is_some());
    assert_eq!(reopened.sync().unwrap().phase, "synced");
}

#[test]
fn truncated_restore_body_preserves_the_original_document_and_remote_head() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let source_dir = FixtureDirectory::new();
    let source = fixture_engine(&source_dir, &server, Arc::new(FixtureKeys::default()));
    save_fixture(&source, &fixture_book(1, "cloud source"), 0, false);
    source
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    let snapshot = source.sync().unwrap().head_snapshot_id.unwrap();
    let target_dir = FixtureDirectory::new();
    let target = fixture_engine(&target_dir, &server, Arc::new(FixtureKeys::default()));
    let original = fixture_book(1, "valuable local original");
    save_fixture(&target, &original, 0, false);
    target
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    let before = store::status(&target.connection().unwrap()).unwrap();
    server.state.lock().unwrap().truncate_object_replies = 1;
    assert!(target.prepare_restore(&snapshot, 1).is_err());
    assert_eq!(current_document(&target), original);
    assert_eq!(
        store::status(&target.connection().unwrap()).unwrap(),
        before
    );
    assert!(
        !target
            .metadata(&target.connection().unwrap())
            .unwrap()
            .restore_pending
    );
    assert_eq!(
        server.state.lock().unwrap().head.as_deref(),
        Some(snapshot.as_str())
    );
    assert_eq!(server.commits(), 1);
}

#[test]
fn cancelling_after_restore_was_applied_keeps_synchronization_paused_across_restart() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let source_dir = FixtureDirectory::new();
    let source = fixture_engine(&source_dir, &server, Arc::new(FixtureKeys::default()));
    save_fixture(
        &source,
        &fixture_book(1, "selected cloud history"),
        0,
        false,
    );
    source
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    let snapshot = source.sync().unwrap().head_snapshot_id.unwrap();
    let target_dir = FixtureDirectory::new();
    let keys = Arc::new(FixtureKeys::default());
    let target = fixture_engine(&target_dir, &server, keys.clone());
    let original = fixture_book(1, "preserved local recovery checkpoint");
    save_fixture(&target, &original, 0, false);
    target
        .connect(&material.encoded(), None, true, true)
        .unwrap();
    let preview = target.prepare_restore(&snapshot, 1).unwrap();
    target.validate_restore(&preview.token, 1).unwrap();
    let restored = apply_restore_fixture(&target, &preview);
    let status = target.cancel_restore(&preview.token).unwrap();
    assert_eq!(status.phase, "paused");
    assert_eq!(status.pending_revision, Some(2));
    assert!(target.sync().is_err());
    assert_eq!(current_document(&target), restored);
    assert_eq!(
        crate::platform_store::load_recovery(&target.connection().unwrap(), "main")
            .unwrap()
            .unwrap(),
        original
    );
    drop(target);

    let reopened = fixture_engine(&target_dir, &server, keys);
    reopened.load_saved_key();
    let requests = server.request_count();
    reopened.tick(false).unwrap();
    assert_eq!(reopened.status().unwrap().phase, "paused");
    assert_eq!(server.request_count(), requests);
    assert_eq!(server.commits(), 1);
    assert_eq!(current_document(&reopened), restored);
}

#[test]
fn restore_head_changes_block_both_preflight_and_post_apply_confirmation() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let source_dir = FixtureDirectory::new();
    let source = fixture_engine(&source_dir, &server, Arc::new(FixtureKeys::default()));
    save_fixture(&source, &fixture_book(1, "cloud one"), 0, false);
    source
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    let first = source.sync().unwrap().head_snapshot_id.unwrap();
    let target_dir = FixtureDirectory::new();
    let target = fixture_engine(&target_dir, &server, Arc::new(FixtureKeys::default()));
    let original = fixture_book(1, "local original");
    save_fixture(&target, &original, 0, false);
    target
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    let stale = target.prepare_restore(&first, 1).unwrap();
    save_fixture(&source, &fixture_book(2, "cloud two"), 1, false);
    let second = source.sync().unwrap().head_snapshot_id.unwrap();
    assert!(target.validate_restore(&stale.token, 1).is_err());
    assert_eq!(current_document(&target), original);
    assert_eq!(
        target.status().unwrap().remote_snapshot_id.as_deref(),
        Some(second.as_str())
    );
    assert!(target.pause(false).is_err());
    let cancelled = target.cancel_restore(&stale.token).unwrap();
    assert_eq!(cancelled.phase, "conflict");
    assert_eq!(cancelled.error_code.as_deref(), Some("CONFLICT"));
    assert_eq!(
        cancelled.remote_snapshot_id.as_deref(),
        Some(second.as_str())
    );
    assert!(store::status(&target.connection().unwrap()).unwrap().paused);
    let requests = server.request_count();
    target.tick(false).unwrap();
    assert_eq!(server.request_count(), requests);
    assert_eq!(current_document(&target), original);

    let preview = target.prepare_restore(&second, 1).unwrap();
    target.validate_restore(&preview.token, 1).unwrap();
    let restored = apply_restore_fixture(&target, &preview);
    save_fixture(
        &source,
        &fixture_book(3, "cloud three while local apply completed"),
        2,
        false,
    );
    let third = source.sync().unwrap().head_snapshot_id.unwrap();
    let status = target.finish_restore(&preview.token, 2).unwrap();
    assert_eq!(status.phase, "conflict");
    assert_eq!(status.pending_revision, Some(2));
    assert_eq!(status.head_snapshot_id, None);
    assert_eq!(status.remote_snapshot_id.as_deref(), Some(third.as_str()));
    assert!(store::status(&target.connection().unwrap()).unwrap().paused);
    assert!(
        target
            .metadata(&target.connection().unwrap())
            .unwrap()
            .restore_pending
    );
    assert!(target.pause(false).is_err());
    target.tick(false).unwrap();
    assert_eq!(current_document(&target), restored);
    assert_eq!(server.commits(), 3);
}

#[test]
fn idle_head_poll_reports_remote_change_without_uploading_or_replacing_local_data() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let first_dir = FixtureDirectory::new();
    let first = fixture_engine(&first_dir, &server, Arc::new(FixtureKeys::default()));
    let original = fixture_book(1, "idle synchronized device");
    save_fixture(&first, &original, 0, false);
    first
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    let old_head = first.sync().unwrap().head_snapshot_id.unwrap();
    // Establish the one-minute automatic-poll timestamp.
    first.tick(false).unwrap();
    let requests = server.request_count();
    first.tick(false).unwrap();
    assert_eq!(server.request_count(), requests);

    let other_dir = FixtureDirectory::new();
    let other = fixture_engine(&other_dir, &server, Arc::new(FixtureKeys::default()));
    save_fixture(&other, &fixture_book(1, "explicit remote choice"), 0, false);
    other
        .connect(&material.encoded(), None, true, false)
        .unwrap();
    other.keep_local(Some(&old_head), 1, true).unwrap();
    let remote = other.sync().unwrap().head_snapshot_id.unwrap();
    let status = first.sync().unwrap();
    assert_eq!(status.phase, "conflict");
    assert_eq!(status.head_snapshot_id.as_deref(), Some(old_head.as_str()));
    assert_eq!(status.remote_snapshot_id.as_deref(), Some(remote.as_str()));
    assert_eq!(status.pending_revision, None);
    assert_eq!(current_document(&first), original);
    assert_eq!(server.commits(), 2);
}

#[test]
fn process_lock_child() {
    let Ok(path) = std::env::var("OPSDECK_CLOUD_FAILURE_LOCK_DIR") else {
        return;
    };
    let expected_free = std::env::var("OPSDECK_CLOUD_FAILURE_LOCK_FREE").unwrap() == "1";
    let engine = Engine::new(
        PathBuf::from(path),
        Arc::new(FixtureKeys::default()),
        Arc::new(|_| {}),
    )
    .unwrap();
    let result = engine.process_lock();
    assert_eq!(result.is_ok(), expected_free);
}

#[cfg(unix)]
#[test]
fn process_lock_guard_unlocks_even_while_a_duplicate_descriptor_survives() {
    let dir = FixtureDirectory::new();
    let engine = Engine::new(
        dir.0.clone(),
        Arc::new(FixtureKeys::default()),
        Arc::new(|_| {}),
    )
    .unwrap();
    let guard = engine.process_lock().unwrap();
    // flock is attached to an open-file description. try_clone duplicates that
    // description exactly as fork does before CLOEXEC closes a child's copy.
    let inherited = guard.0.try_clone().unwrap();
    assert!(engine.process_lock().is_err());
    drop(guard);
    let next = engine
        .process_lock()
        .expect("a completed operation must release its lock before the next operation");
    assert!(
        inherited.metadata().is_ok(),
        "the inherited descriptor is still open"
    );
    drop(next);
    drop(inherited);
}

#[test]
fn process_lock_excludes_another_engine_and_an_actual_child_process() {
    let material = crypto::generate_recovery(VAULT).unwrap();
    let server = FaultServer::new(&material);
    let dir = FixtureDirectory::new();
    let keys = Arc::new(FixtureKeys::default());
    let first = fixture_engine(&dir, &server, keys.clone());
    save_fixture(&first, &fixture_book(1, "still pending"), 0, false);
    first
        .connect(&material.encoded(), None, true, true)
        .unwrap();
    let other = fixture_engine(&dir, &server, keys);
    other.load_saved_key();
    let lock = first.process_lock().unwrap();
    let requests = server.request_count();
    assert!(other.sync().is_err());
    assert!(other.pause(true).is_err());
    other.tick(false).unwrap();
    assert_eq!(server.request_count(), requests);
    assert_eq!(other.status().unwrap().pending_revision, Some(1));
    let child = |free: bool| {
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "cloud_engine::failure_tests::process_lock_child",
                "--nocapture",
            ])
            .env("OPSDECK_CLOUD_FAILURE_LOCK_DIR", &dir.0)
            .env(
                "OPSDECK_CLOUD_FAILURE_LOCK_FREE",
                if free { "1" } else { "0" },
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "cross-process exclusion test failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "child test must actually execute"
        );
    };
    child(false);
    drop(lock);
    child(true);
    assert_eq!(other.sync().unwrap().phase, "synced");
    assert_eq!(server.commits(), 1);
}

#[test]
fn fixture_accepts_delayed_headers_after_inheriting_nonblocking_mode() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (accepted, _) = listener.accept().unwrap();
    // Force the inherited mode on every host, including Linux, whose accept()
    // otherwise usually returns a blocking socket from a nonblocking listener.
    accepted.set_nonblocking(true).unwrap();
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(0);
    let (result_tx, result_rx) = std::sync::mpsc::sync_channel(0);
    let reader = thread::spawn(move || {
        configure_fixture_stream(&accepted).unwrap();
        ready_tx.send(()).unwrap();
        result_tx.send(read_fixture_request(&accepted)).unwrap();
    });
    ready_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let premature = result_rx.recv_timeout(Duration::from_millis(25));
    assert!(
        matches!(premature, Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
        "accepted request must wait for headers instead of treating WouldBlock as a disconnect"
    );
    client
        .write_all(b"POST /delayed HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\ntest")
        .unwrap();
    let request = result_rx
        .recv_timeout(Duration::from_secs(2))
        .unwrap()
        .unwrap();
    assert_eq!(request.method, "POST");
    assert_eq!(request.path, "/delayed");
    assert_eq!(request.body, b"test");
    reader.join().unwrap();
}
