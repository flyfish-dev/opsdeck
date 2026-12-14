use super::*;

#[derive(Default)]
struct MemoryKeys(Mutex<HashMap<String, String>>);
impl KeyStore for MemoryKeys {
    fn get(&self, vault: &str) -> Result<Option<String>> {
        Ok(self.0.lock().unwrap().get(vault).cloned())
    }
    fn set(&self, vault: &str, value: &str) -> Result<()> {
        self.0.lock().unwrap().insert(vault.into(), value.into());
        Ok(())
    }
    fn remove(&self, vault: &str) -> Result<()> {
        self.0.lock().unwrap().remove(vault);
        Ok(())
    }
}
struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("opsdeck-cloud-engine-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn new_engine(dir: &Directory) -> Arc<Engine> {
    Engine::new(
        dir.0.clone(),
        Arc::new(MemoryKeys::default()),
        Arc::new(|_| {}),
    )
    .unwrap()
}
fn book(revision: i64) -> Value {
    json!({"id":"fictional-book","schemaVersion":9,"demo":false,"revision":revision,"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T00:00:00Z","contracts":[],"invoices":[],"transactions":[],"vouchers":[],"filings":[],"periods":[],"attachments":[],"auditLog":[],"profile":{"name":"Fictional cloud test"}})
}
fn save(engine: &Engine, document: &Value, revision: i64, recovery: bool) {
    crate::platform_store::save(
        &mut engine.connection().unwrap(),
        "main",
        document,
        revision,
        recovery,
    )
    .unwrap();
}

#[test]
fn local_saves_are_queued_without_opt_in_or_network() {
    let dir = Directory::new();
    let engine = new_engine(&dir);
    save(&engine, &book(1), 0, false);
    let status = engine.status().unwrap();
    assert!(!status.enabled);
    assert_eq!(status.phase, "unconfigured");
    assert_eq!(status.local_revision, Some(1));
    assert_eq!(status.pending_revision, Some(1));
    assert!(status.synced_revision.is_none());
    assert!(engine.sync().is_err());
    assert_eq!(engine.origin, ORIGIN);
}
#[test]
fn invitations_and_recovery_generation_do_not_persist_credentials_or_enroll() {
    use base64::Engine as _;
    let dir = Directory::new();
    let engine = new_engine(&dir);
    let invitation = format!(
        "ODI1.{}.{}",
        "a".repeat(32),
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7; 32])
    );
    let generated = engine.generate_recovery(&invitation).unwrap();
    assert_eq!(
        crypto::parse_recovery(&generated.recovery_key)
            .unwrap()
            .vault_id(),
        "a".repeat(32)
    );
    assert!(!engine.status().unwrap().enabled);
    let status = serde_json::to_string(&engine.status().unwrap()).unwrap();
    assert!(!status.contains(&generated.recovery_key));
    for invalid in [
        "",
        "https://evil.test/key",
        "ODI1...",
        "ODI1.a.invalid",
        "ODI1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.token",
    ] {
        assert!(engine.generate_recovery(invalid).is_err());
    }
}
#[test]
fn restore_confirmation_ignores_only_expected_metadata_and_requires_appended_audit() {
    let original = book(3);
    let mut restored = original.clone();
    restored["revision"] = json!(9);
    restored["updatedAt"] = json!("later");
    restored["auditLog"] = json!([{"action":"restore_backup","entityId":"fictional-book"}]);
    assert_eq!(
        normalized_document_hash(&original).unwrap(),
        normalized_document_hash(&restored).unwrap()
    );
    assert!(valid_restore_audit(
        &original["auditLog"],
        &restored["auditLog"],
        Some("fictional-book")
    ));
    restored["profile"]["name"] = json!("unexpected edit");
    assert_ne!(
        normalized_document_hash(&original).unwrap(),
        normalized_document_hash(&restored).unwrap()
    );
    assert!(!valid_restore_audit(
        &original["auditLog"],
        &json!([]),
        Some("fictional-book")
    ));
}
#[test]
fn descriptor_rejects_duplicate_or_escaping_paths_before_network() {
    let good = SnapshotRequest {
        id: "a".repeat(32),
        base_snapshot_id: None,
        manifest_hash: "b".repeat(64),
        object_hashes: vec!["b".repeat(64)],
    };
    validate_request(&good).unwrap();
    let mut invalid = good.clone();
    invalid.id = "../outside".into();
    assert!(validate_request(&invalid).is_err());
    let mut invalid = good;
    invalid.object_hashes.push("b".repeat(64));
    assert!(validate_request(&invalid).is_err());
}

#[test]
#[ignore = "requires the real isolated workerd/R2/Durable Object bridge"]
fn real_workerd_roundtrip() {
    use base64::Engine as _;
    let fixture_path =
        std::env::var("OPSDECK_CLOUD_TEST_FIXTURE").expect("real runtime fixture path is required");
    let fixture: Value = serde_json::from_slice(&fs::read(fixture_path).unwrap()).unwrap();
    let origin = fixture["origin"].as_str().unwrap();
    let parsed = reqwest::Url::parse(origin).unwrap();
    assert_eq!(parsed.scheme(), "http");
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    assert_eq!(parsed.path(), "/v1");
    let invitation = fixture["invitation"].as_str().unwrap();
    let make = |dir: &Directory, keystore: Arc<dyn KeyStore>| {
        let mut engine = Engine::new(dir.0.clone(), keystore, Arc::new(|_| {})).unwrap();
        let mutable = Arc::get_mut(&mut engine).unwrap();
        mutable.origin = origin.into();
        mutable.client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap();
        engine
    };
    let first_dir = Directory::new();
    let shared_keys = Arc::new(MemoryKeys::default());
    let first = make(&first_dir, shared_keys.clone());
    let original = (0..65_549)
        .map(|n| ((n * 73 + 19) % 251) as u8)
        .collect::<Vec<_>>();
    let blob_hash = crypto::sha256(&original);
    crate::platform_store::put_blob(&first.connection().unwrap(), &blob_hash, &original).unwrap();
    let mut document = book(1);
    document["attachments"] = json!([{"id":"fictional-original","name":"synthetic.bin","sha256":blob_hash,"size":original.len()}]);
    save(&first, &document, 0, false);
    let generated = first.generate_recovery(invitation).unwrap();
    let status = first
        .connect(&generated.recovery_key, Some(invitation), true, true)
        .unwrap();
    assert!(status.enabled);
    assert!(status.key_stored);
    assert_eq!(status.phase, "pending");
    assert!(first.needs_close_confirmation().unwrap());
    let status = first.sync().unwrap();
    assert_eq!(status.phase, "synced", "{:?}", status.message);
    assert_eq!(status.synced_revision, Some(1));
    assert!(status.pending_revision.is_none());
    assert!(!first.needs_close_confirmation().unwrap());
    let first_snapshot = status.head_snapshot_id.unwrap();
    let history = first.history(None).unwrap();
    assert_eq!(history.snapshots.len(), 1);
    let spool = first.spool().unwrap();
    for hash in &history.snapshots[0].object_hashes {
        let cipher = store::load_cipher_chunk(&spool, &first.keys().unwrap(), hash).unwrap();
        assert!(!cipher
            .windows(b"Fictional cloud test".len())
            .any(|w| w == b"Fictional cloud test"));
    }
    drop(spool);
    // A second device must not upload its initially empty book over existing data.
    let second_dir = Directory::new();
    let second = make(&second_dir, Arc::new(MemoryKeys::default()));
    let mut empty = book(1);
    empty["id"] = json!("fictional-empty-device");
    save(&second, &empty, 0, false);
    assert_eq!(
        second
            .connect(&generated.recovery_key, None, true, false)
            .unwrap()
            .phase,
        "conflict"
    );
    assert_eq!(second.sync().unwrap().phase, "conflict");
    assert_eq!(second.history(None).unwrap().snapshots.len(), 1);
    let preview = second.prepare_restore(&first_snapshot, 1).unwrap();
    let envelope: Value = serde_json::from_slice(&preview.bytes).unwrap();
    let payload_text = envelope["payload"].as_str().unwrap();
    assert_eq!(
        crypto::sha256(payload_text.as_bytes()),
        envelope["sha256"].as_str().unwrap()
    );
    let payload: Value = serde_json::from_str(payload_text).unwrap();
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(payload["blobs"][0]["content"].as_str().unwrap())
            .unwrap(),
        original
    );
    let mut restored = payload["state"].clone();
    restored["revision"] = json!(2);
    restored["updatedAt"] = json!(Utc::now().to_rfc3339());
    restored["auditLog"] = json!([{"action":"restore_backup","entityId":"fictional-book"}]);
    crate::platform_store::put_blob(&second.connection().unwrap(), &blob_hash, &original).unwrap();
    save(&second, &restored, 1, true);
    let status = second.finish_restore(&preview.token, 2).unwrap();
    assert_eq!(status.phase, "pending");
    let status = second.sync().unwrap();
    assert_eq!(status.phase, "synced", "{:?}", status.message);
    assert_ne!(
        status.head_snapshot_id.as_deref(),
        Some(first_snapshot.as_str())
    );
    let checkpoint = crate::platform_store::load_recovery(&second.connection().unwrap(), "main")
        .unwrap()
        .unwrap();
    assert_eq!(checkpoint["id"], "fictional-empty-device");
    // A concurrent first-device edit detects the other head and keeps both.
    document["revision"] = json!(2);
    document["profile"]["name"] = json!("Fictional newer local edit");
    save(&first, &document, 1, false);
    let conflict = first.sync().unwrap();
    assert_eq!(conflict.phase, "conflict");
    assert_eq!(conflict.pending_revision, Some(2));
    assert_eq!(
        crate::platform_store::load(&first.connection().unwrap(), "main")
            .unwrap()
            .unwrap()["profile"]["name"],
        "Fictional newer local edit"
    );
    first
        .keep_local(conflict.remote_snapshot_id.as_deref(), 2, true)
        .unwrap();
    let final_status = first.sync().unwrap();
    assert_eq!(final_status.phase, "synced", "{:?}", final_status.message);
    assert_eq!(first.history(None).unwrap().snapshots.len(), 3);
    // Restart uses the exact saved OS-store abstraction and acknowledgement.
    drop(first);
    let reopened = make(&first_dir, shared_keys);
    reopened.load_saved_key();
    let status = reopened.status().unwrap();
    assert_eq!(status.phase, "synced");
    assert_eq!(status.synced_revision, Some(2));
    println!("Real native/cloud protocol verified: encrypted attachment round trip, new-device restore, local checkpoint, head conflict, explicit resolution and restart acknowledgement.");
}
