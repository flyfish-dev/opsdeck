//! Explicit synthetic acceptance against the fixed production cloud origin.
//! This command never reads a user's application directory or OS keychain.
use base64::Engine as _;
use chrono::Utc;
use fs2::FileExt;
use opsdeck_native_cloud_tests::{
    cloud_crypto as crypto,
    cloud_engine::{CloudStatus, Engine, KeyStore, SnapshotDescriptor, ORIGIN},
    platform_store,
};
use reqwest::blocking::Client;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;
use zeroize::Zeroizing;

const OFFICIAL_ORIGIN: &str = "https://sync.opsdeck.flyfish.group/v1";
const ACCEPTANCE_QUOTA: u64 = 20 * 1024 * 1024;
const FIXTURE_ID: &str = "opsdeck-synthetic-production-verification";
type Check<T> = std::result::Result<T, &'static str>;

fn require(condition: bool, code: &'static str) -> Check<()> {
    if condition {
        Ok(())
    } else {
        Err(code)
    }
}
fn stage<T, E>(result: std::result::Result<T, E>, code: &'static str) -> Check<T> {
    result.map_err(|_| code)
}

#[derive(Default)]
struct MemoryKeyStore(Mutex<HashMap<String, Zeroizing<String>>>);
impl KeyStore for MemoryKeyStore {
    fn get(&self, vault: &str) -> Result<Option<String>, String> {
        Ok(self
            .0
            .lock()
            .map_err(|_| "Memory key store is unavailable")?
            .get(vault)
            .map(|key| key.to_string()))
    }
    fn set(&self, vault: &str, recovery: &str) -> Result<(), String> {
        self.0
            .lock()
            .map_err(|_| "Memory key store is unavailable")?
            .insert(vault.into(), Zeroizing::new(recovery.into()));
        Ok(())
    }
    fn remove(&self, vault: &str) -> Result<(), String> {
        self.0
            .lock()
            .map_err(|_| "Memory key store is unavailable")?
            .remove(vault);
        Ok(())
    }
}

struct IsolatedDirectory(PathBuf);
impl IsolatedDirectory {
    fn new() -> Check<Self> {
        let path = std::env::temp_dir().join(format!("opsdeck-official-cloud-{}", Uuid::new_v4()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        stage(builder.create(&path), "ISOLATED_DIRECTORY")?;
        Ok(Self(stage(path.canonicalize(), "ISOLATED_DIRECTORY")?))
    }
    fn connection(&self) -> Check<Connection> {
        stage(
            Connection::open(self.0.join("app.sqlite3")),
            "SYNTHETIC_DATABASE",
        )
    }
}
impl Drop for IsolatedDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Arguments {
    invitation: PathBuf,
    recovery: PathBuf,
    report: PathBuf,
}
impl Arguments {
    fn parse(args: impl IntoIterator<Item = String>) -> Check<Self> {
        let mut args = args.into_iter();
        let (mut invitation, mut recovery, mut report) = (None, None, None);
        while let Some(flag) = args.next() {
            let value = args.next().ok_or("ARGUMENTS")?;
            match flag.as_str() {
                "--invitation-file" if invitation.is_none() => {
                    invitation = Some(PathBuf::from(value))
                }
                "--recovery-file" if recovery.is_none() => recovery = Some(PathBuf::from(value)),
                "--report" if report.is_none() => report = Some(PathBuf::from(value)),
                _ => return Err("ARGUMENTS"), // In particular, there is no origin override.
            }
        }
        let invitation = invitation.ok_or("ARGUMENTS")?;
        let recovery =
            recovery.unwrap_or_else(|| invitation.with_extension("synthetic-recovery.key"));
        let report = report.ok_or("ARGUMENTS")?;
        require(
            invitation != recovery && invitation != report && recovery != report,
            "DISTINCT_OUTPUT_PATHS",
        )?;
        Ok(Self {
            invitation,
            recovery,
            report,
        })
    }
}

fn output_parent(path: &Path, private: bool) -> Check<()> {
    require(
        path.is_absolute()
            && !path
                .components()
                .any(|part| matches!(part, Component::ParentDir | Component::CurDir)),
        "ABSOLUTE_PATH_REQUIRED",
    )?;
    let parent = path.parent().ok_or("OUTPUT_PARENT")?;
    for ancestor in parent.ancestors() {
        let metadata = stage(fs::symlink_metadata(ancestor), "OUTPUT_PARENT")?;
        require(
            metadata.is_dir() && !metadata.file_type().is_symlink(),
            "LINKED_PARENT",
        )?;
        require(
            !ancestor.join(".git").exists(),
            "OUTPUT_MUST_BE_OUTSIDE_GIT",
        )?;
    }
    if private {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            require(
                stage(fs::metadata(parent), "PRIVATE_DIRECTORY")?
                    .permissions()
                    .mode()
                    & 0o077
                    == 0,
                "PRIVATE_DIRECTORY_0700_REQUIRED",
            )?;
        }
        #[cfg(not(unix))]
        return Err("PRIVATE_FILE_CHECK_REQUIRES_POSIX");
    }
    Ok(())
}
fn create_output(path: &Path, private: bool) -> Check<File> {
    output_parent(path, private)?;
    let mut options = OpenOptions::new();
    options.write(true).read(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    stage(options.open(path), "OUTPUT_EXISTS_OR_UNAVAILABLE")
}
fn read_secret(path: &Path) -> Check<Zeroizing<String>> {
    output_parent(path, true)?;
    let before = stage(fs::symlink_metadata(path), "PRIVATE_FILE")?;
    require(
        before.is_file() && !before.file_type().is_symlink() && before.len() <= 16384,
        "PRIVATE_FILE",
    )?;
    let file = stage(File::open(path), "PRIVATE_FILE")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let after = stage(file.metadata(), "PRIVATE_FILE")?;
        require(
            before.dev() == after.dev()
                && before.ino() == after.ino()
                && after.nlink() == 1
                && after.permissions().mode() & 0o777 == 0o600,
            "PRIVATE_FILE_0600_REQUIRED",
        )?;
    }
    let mut value = Zeroizing::new(String::new());
    stage(file.take(16385).read_to_string(&mut value), "PRIVATE_FILE")?;
    require(value.len() <= 16384, "PRIVATE_FILE")?;
    Ok(Zeroizing::new(value.trim().to_owned()))
}
fn invitation_text(value: &str) -> Check<Zeroizing<String>> {
    if value.starts_with("ODI1.") {
        return Ok(Zeroizing::new(value.into()));
    }
    let document: Value = stage(serde_json::from_str(value), "INVITATION_FILE_FORMAT")?;
    Ok(Zeroizing::new(
        document
            .get("invitation")
            .and_then(Value::as_str)
            .ok_or("INVITATION_FILE_FORMAT")?
            .to_owned(),
    ))
}
fn acceptance_vault(registry: &Value, invitation: &str) -> Check<String> {
    let pieces: Vec<_> = invitation.split('.').collect();
    require(
        pieces.len() == 3 && pieces[0] == "ODI1",
        "INVITATION_FORMAT",
    )?;
    stage(crypto::validate_vault_id(pieces[1]), "INVITATION_FORMAT")?;
    let candidates: Vec<_> = registry
        .get("vaults")
        .and_then(Value::as_object)
        .ok_or("ACCEPTANCE_REGISTRY")?
        .iter()
        .filter(|(_, value)| {
            value.get("quotaBytes").and_then(Value::as_u64) == Some(ACCEPTANCE_QUOTA)
        })
        .collect();
    require(
        candidates.len() == 1 && candidates[0].0 == pieces[1],
        "ONLY_DEDICATED_20MIB_ACCEPTANCE_VAULT",
    )?;
    require(
        candidates[0]
            .1
            .get("invitationHash")
            .and_then(Value::as_str)
            == Some(crypto::sha256(pieces[2].as_bytes()).as_str()),
        "INVITATION_HASH_MISMATCH",
    )?;
    Ok(pieces[1].into())
}
fn recovery_material(
    args: &Arguments,
    engine: &Engine,
    vault: &str,
    invitation: &str,
) -> Check<(Zeroizing<String>, File, bool)> {
    output_parent(&args.recovery, true)?;
    let generated;
    let recovery = match fs::symlink_metadata(&args.recovery) {
        Ok(_) => {
            generated = false;
            read_secret(&args.recovery)?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            generated = true;
            let value = stage(
                engine.generate_recovery(invitation),
                "GENERATE_SYNTHETIC_RECOVERY",
            )?;
            require(value.vault_id == vault, "RECOVERY_VAULT_MISMATCH")?;
            let recovery = Zeroizing::new(value.recovery_key);
            let mut output = create_output(&args.recovery, true)?;
            stage(
                output.write_all(recovery.as_bytes()),
                "SAVE_PRIVATE_RECOVERY",
            )?;
            stage(output.write_all(b"\n"), "SAVE_PRIVATE_RECOVERY")?;
            stage(output.sync_all(), "SAVE_PRIVATE_RECOVERY")?;
            #[cfg(unix)]
            stage(
                File::open(args.recovery.parent().ok_or("OUTPUT_PARENT")?)
                    .and_then(|file| file.sync_all()),
                "SAVE_PRIVATE_RECOVERY",
            )?;
            require(
                read_secret(&args.recovery)?.as_str() == recovery.as_str(),
                "RECOVERY_READBACK",
            )?;
            recovery
        }
        Err(_) => return Err("PRIVATE_RECOVERY_FILE"),
    };
    require(
        stage(crypto::parse_recovery(&recovery), "RECOVERY_FORMAT")?.vault_id() == vault,
        "RECOVERY_VAULT_MISMATCH",
    )?;
    let lock = stage(File::open(&args.recovery), "PRIVATE_RECOVERY_FILE")?;
    stage(
        lock.try_lock_exclusive(),
        "SYNTHETIC_ACCEPTANCE_ALREADY_RUNNING",
    )?;
    Ok((recovery, lock, generated))
}

fn client() -> Check<Client> {
    require(ORIGIN == OFFICIAL_ORIGIN, "FIXED_ORIGIN_MISMATCH")?;
    stage(
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(45))
            .user_agent("OpsDeck-synthetic-cloud-verification/1.0")
            .build(),
        "HTTP_CLIENT",
    )
}
fn json_response(response: reqwest::blocking::Response) -> Check<Value> {
    require(
        response.status().is_success()
            && response
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok())
                == Some("no-store")
            && response
                .headers()
                .get("access-control-allow-origin")
                .is_none(),
        "PRIVATE_RESPONSE_POLICY",
    )?;
    let mut bytes = Vec::new();
    stage(
        response.take(524289).read_to_end(&mut bytes),
        "BOUNDED_HTTP_BODY",
    )?;
    require(bytes.len() <= 524288, "BOUNDED_HTTP_BODY")?;
    stage(serde_json::from_slice(&bytes), "HTTP_JSON")
}
fn head(client: &Client, keys: &crypto::DerivedKeys) -> Check<Value> {
    json_response(stage(
        client
            .get(format!("{OFFICIAL_ORIGIN}/vaults/{}/head", keys.vault_id()))
            .bearer_auth(keys.auth_bearer())
            .send(),
        "READ_OFFICIAL_HEAD",
    )?)
}
fn count(head: &Value) -> Check<u64> {
    head.get("snapshotCount")
        .and_then(Value::as_u64)
        .ok_or("HEAD_COUNT")
}
fn bounded_sync(
    engine: &Engine,
    client: &Client,
    keys: &crypto::DerivedKeys,
    initial: u64,
) -> Check<CloudStatus> {
    let before = count(&head(client, keys)?)?;
    require(
        before >= initial && before - initial < 3,
        "THREE_SNAPSHOT_RUN_LIMIT",
    )?;
    let result = stage(engine.sync(), "NATIVE_SYNC")?;
    let after = count(&head(client, keys)?)?;
    require(
        after >= initial && after - initial <= 3 && after <= before + 1,
        "THREE_SNAPSHOT_RUN_LIMIT",
    )?;
    Ok(result)
}
fn book(revision: i64) -> Value {
    json!({"id":FIXTURE_ID,"schemaVersion":9,"demo":false,"revision":revision,
        "createdAt":Utc::now().to_rfc3339(),"updatedAt":Utc::now().to_rfc3339(),
        "contracts":[],"invoices":[],"transactions":[],"vouchers":[],"filings":[],"periods":[],"attachments":[],"auditLog":[],
        "profile":{"name":"Synthetic cloud production acceptance"}})
}
fn save(dir: &IsolatedDirectory, document: &Value, previous: i64, recovery: bool) -> Check<()> {
    stage(
        platform_store::save(&mut dir.connection()?, "main", document, previous, recovery),
        "SAVE_SYNTHETIC_WORKSPACE",
    )
}
fn decoded_backup(bytes: &[u8]) -> Check<Value> {
    let envelope: Value = stage(serde_json::from_slice(bytes), "RESTORE_ENVELOPE")?;
    let payload = envelope
        .get("payload")
        .and_then(Value::as_str)
        .ok_or("RESTORE_ENVELOPE")?;
    require(
        envelope.get("sha256").and_then(Value::as_str)
            == Some(crypto::sha256(payload.as_bytes()).as_str()),
        "RESTORE_ENVELOPE_HASH",
    )?;
    stage(serde_json::from_str(payload), "RESTORE_PAYLOAD")
}

fn execute(args: &Arguments, report: &mut Value) -> Check<()> {
    report["stage"] = json!("validate_private_inputs");
    let raw = read_secret(&args.invitation)?;
    let invitation = invitation_text(&raw)?;
    let registry: Value = stage(
        serde_json::from_str(include_str!("../../cloud/vaults.json")),
        "ACCEPTANCE_REGISTRY",
    )?;
    let vault = acceptance_vault(&registry, &invitation)?;
    report["vaultId"] = json!(vault);
    let first_dir = IsolatedDirectory::new()?;
    let memory_keys = Arc::new(MemoryKeyStore::default());
    let first = stage(
        Engine::new(first_dir.0.clone(), memory_keys.clone(), Arc::new(|_| {})),
        "NATIVE_ENGINE",
    )?;
    let (recovery, _recovery_lock, generated) =
        recovery_material(args, &first, &vault, &invitation)?;
    report["privateRecoverySavedBeforeActivation"] = json!(true);
    report["newSyntheticRecoveryGenerated"] = json!(generated);
    let material = stage(crypto::parse_recovery(&recovery), "RECOVERY_FORMAT")?;
    let keys = stage(material.derive_keys(), "DERIVE_KEYS")?;
    let client = client()?;
    report["stage"] = json!("official_health_and_activation");
    let health = json_response(stage(
        client.get(format!("{OFFICIAL_ORIGIN}/health")).send(),
        "OFFICIAL_HEALTH",
    )?)?;
    require(
        health == json!({"protocol":1,"service":"opsdeck-cloud"}),
        "OFFICIAL_HEALTH",
    )?;
    report["productionNetwork"] = json!(true);
    let original = (0..65549)
        .map(|n| ((n * 73 + 19) % 251) as u8)
        .collect::<Vec<_>>();
    let blob_hash = crypto::sha256(&original);
    stage(
        platform_store::put_blob(&first_dir.connection()?, &blob_hash, &original),
        "SYNTHETIC_BLOB",
    )?;
    let mut document = book(1);
    document["attachments"] = json!([{"id":"synthetic-original","name":"synthetic-verification.bin","sha256":blob_hash,"size":original.len()}]);
    save(&first_dir, &document, 0, false)?;
    let connected = stage(
        first.connect(&recovery, Some(&invitation), true, true),
        "ACTIVATE_ACCEPTANCE_VAULT",
    )?;
    let initial_head = head(&client, &keys)?;
    let initial_count = count(&initial_head)?;
    require(
        initial_head["quotaBytes"].as_u64() == Some(ACCEPTANCE_QUOTA) && initial_count <= 997,
        "ACCEPTANCE_QUOTA_OR_HISTORY",
    )?;
    let initial_bytes = initial_head["usedBytes"].as_u64().ok_or("HEAD_QUOTA")?;
    require(
        initial_bytes + 2 * 1024 * 1024 <= ACCEPTANCE_QUOTA,
        "ACCEPTANCE_SPACE_REMAINING",
    )?;
    report["initialHeadSnapshotId"] = initial_head["snapshot"]
        .get("id")
        .cloned()
        .unwrap_or(Value::Null);
    report["initialSnapshotCount"] = json!(initial_count);
    report["initialUsedBytes"] = json!(initial_bytes);
    if let Some(id) = initial_head["snapshot"].get("id").and_then(Value::as_str) {
        require(
            connected.phase == "conflict",
            "EXISTING_HEAD_REQUIRES_EXPLICIT_CONFIRMATION",
        )?;
        let preview = stage(
            first.prepare_restore(id, 1),
            "VERIFY_EXISTING_SYNTHETIC_HISTORY",
        )?;
        let previous = decoded_backup(&preview.bytes)?;
        require(
            previous["state"]["id"].as_str() == Some(FIXTURE_ID),
            "REFUSE_NON_SYNTHETIC_HISTORY",
        )?;
        stage(
            first.cancel_restore(&preview.token),
            "CANCEL_HISTORY_INSPECTION",
        )?;
        stage(
            first.keep_local(Some(id), 1, true),
            "CONFIRM_SYNTHETIC_RERUN",
        )?;
        report["existingSyntheticHistoryConfirmed"] = json!(true);
    }
    let anonymous = stage(
        client
            .get(format!("{OFFICIAL_ORIGIN}/vaults/{vault}/head"))
            .send(),
        "ANONYMOUS_DENIAL",
    )?;
    require(anonymous.status().as_u16() == 401, "ANONYMOUS_DENIAL")?;
    let bad = if keys.auth_bearer() == "0".repeat(64) {
        "1".repeat(64)
    } else {
        "0".repeat(64)
    };
    let denied = stage(
        client
            .get(format!("{OFFICIAL_ORIGIN}/vaults/{vault}/head"))
            .bearer_auth(bad)
            .send(),
        "WRONG_CREDENTIAL_DENIAL",
    )?;
    require(denied.status().as_u16() == 401, "WRONG_CREDENTIAL_DENIAL")?;
    report["anonymousStatus"] = json!(401);
    report["wrongCredentialStatus"] = json!(401);
    report["stage"] = json!("first_encrypted_upload");
    let first_status = bounded_sync(&first, &client, &keys, initial_count)?;
    require(
        first_status.phase == "synced"
            && first_status.synced_revision == Some(1)
            && first_status.pending_revision.is_none(),
        "FIRST_UPLOAD_ACK",
    )?;
    let first_id = first_status.head_snapshot_id.ok_or("FIRST_UPLOAD_HEAD")?;

    report["stage"] = json!("new_device_restore");
    let second_dir = IsolatedDirectory::new()?;
    let second = stage(
        Engine::new(
            second_dir.0.clone(),
            Arc::new(MemoryKeyStore::default()),
            Arc::new(|_| {}),
        ),
        "SECOND_NATIVE_ENGINE",
    )?;
    let mut empty = book(1);
    empty["id"] = json!("synthetic-empty-new-device");
    save(&second_dir, &empty, 0, false)?;
    require(
        stage(
            second.connect(&recovery, None, true, false),
            "SECOND_DEVICE_CONNECT",
        )?
        .phase
            == "conflict",
        "EMPTY_DEVICE_CONFLICT",
    )?;
    require(
        bounded_sync(&second, &client, &keys, initial_count)?.phase == "conflict"
            && count(&head(&client, &keys)?)? == initial_count + 1,
        "EMPTY_DEVICE_CANNOT_OVERWRITE",
    )?;
    let preview = stage(
        second.prepare_restore(&first_id, 1),
        "PREPARE_NATIVE_RESTORE",
    )?;
    let payload = decoded_backup(&preview.bytes)?;
    let content = payload["blobs"]
        .as_array()
        .and_then(|blobs| blobs.first())
        .and_then(|blob| blob.get("content"))
        .and_then(Value::as_str)
        .ok_or("RESTORE_ATTACHMENT")?;
    let restored_bytes = stage(
        base64::engine::general_purpose::STANDARD.decode(content),
        "RESTORE_ATTACHMENT",
    )?;
    require(
        restored_bytes == original && crypto::sha256(&restored_bytes) == blob_hash,
        "ATTACHMENT_FULL_HASH",
    )?;
    let mut restored = payload["state"].clone();
    require(
        restored["id"].as_str() == Some(FIXTURE_ID),
        "RESTORE_WORKSPACE_ID",
    )?;
    restored["revision"] = json!(2);
    restored["updatedAt"] = json!(Utc::now().to_rfc3339());
    restored["auditLog"].as_array_mut().ok_or("RESTORE_AUDIT")?.push(json!({"action":"restore_backup","entityId":FIXTURE_ID,"id":Uuid::new_v4().to_string()}));
    stage(
        second.validate_restore(&preview.token, 1),
        "PRECOMMIT_RESTORE_REVALIDATION",
    )?;
    stage(
        platform_store::put_blob(&second_dir.connection()?, &blob_hash, &restored_bytes),
        "SAVE_RESTORED_BLOB",
    )?;
    save(&second_dir, &restored, 1, true)?;
    stage(
        second.finish_restore(&preview.token, 2),
        "FINISH_NATIVE_RESTORE",
    )?;
    let restored_status = bounded_sync(&second, &client, &keys, initial_count)?;
    require(
        restored_status.phase == "synced" && restored_status.synced_revision == Some(2),
        "RESTORED_UPLOAD_ACK",
    )?;
    let restored_id = restored_status
        .head_snapshot_id
        .ok_or("RESTORED_UPLOAD_HEAD")?;
    let checkpoint = stage(
        platform_store::load_recovery(&second_dir.connection()?, "main"),
        "READ_LOCAL_CHECKPOINT",
    )?
    .ok_or("READ_LOCAL_CHECKPOINT")?;
    require(
        checkpoint["id"] == "synthetic-empty-new-device",
        "ORIGINAL_LOCAL_DOCUMENT_PRESERVED",
    )?;
    report["attachmentBytes"] = json!(original.len());
    report["syntheticAttachmentSha256"] = json!(blob_hash);
    report["attachmentRoundtripVerified"] = json!(true);
    report["localCheckpointVerified"] = json!(true);
    report["newDeviceEmptyWorkspaceBlocked"] = json!(true);
    report["restorePrecommitAndFinishVerified"] = json!(true);

    report["stage"] = json!("concurrent_edit_and_explicit_keep_local");
    document["revision"] = json!(2);
    document["profile"]["name"] = json!("Synthetic acceptance newer local edit");
    save(&first_dir, &document, 1, false)?;
    let conflict = bounded_sync(&first, &client, &keys, initial_count)?;
    require(
        conflict.phase == "conflict" && conflict.pending_revision == Some(2),
        "CONCURRENT_EDIT_CONFLICT",
    )?;
    require(
        stage(
            platform_store::load(&first_dir.connection()?, "main"),
            "READ_RETAINED_LOCAL_EDIT",
        )?
        .ok_or("READ_RETAINED_LOCAL_EDIT")?["profile"]["name"]
            == "Synthetic acceptance newer local edit",
        "LOCAL_EDIT_PRESERVED",
    )?;
    stage(
        first.keep_local(conflict.remote_snapshot_id.as_deref(), 2, true),
        "EXPLICIT_KEEP_LOCAL",
    )?;
    let final_status = bounded_sync(&first, &client, &keys, initial_count)?;
    require(
        final_status.phase == "synced" && final_status.synced_revision == Some(2),
        "FINAL_UPLOAD_ACK",
    )?;
    let final_id = final_status.head_snapshot_id.ok_or("FINAL_HEAD")?;
    let final_head = head(&client, &keys)?;
    require(
        count(&final_head)? == initial_count + 3
            && final_head["snapshot"]["id"].as_str() == Some(final_id.as_str()),
        "EXACT_THREE_NEW_SNAPSHOTS",
    )?;
    let history = stage(first.history(None), "READ_VERIFIED_HISTORY")?;
    let ids = [&first_id, &restored_id, &final_id];
    let snapshots: Vec<&SnapshotDescriptor> = ids
        .iter()
        .map(|id| {
            history
                .snapshots
                .iter()
                .find(|snapshot| snapshot.id.as_str() == id.as_str())
                .ok_or("RETAINED_HISTORY_MISSING")
        })
        .collect::<Check<_>>()?;
    report["snapshots"] = stage(serde_json::to_value(snapshots), "SAFE_RECEIPT")?;
    report["finalHeadSnapshotId"] = json!(final_id);
    report["finalSnapshotCount"] = json!(count(&final_head)?);
    report["finalUsedBytes"] = final_head["usedBytes"].clone();
    report["newSnapshotsThisRun"] = json!(3);
    report["concurrentEditConflictVerified"] = json!(true);
    report["explicitKeepLocalVerified"] = json!(true);
    drop(first);
    report["stage"] = json!("restart_acknowledgement");
    let reopened = stage(
        Engine::new(first_dir.0.clone(), memory_keys.clone(), Arc::new(|_| {})),
        "REOPEN_NATIVE_ENGINE",
    )?;
    require(
        stage(reopened.status(), "REOPEN_STATUS")?.phase == "locked",
        "RESTART_STARTS_LOCKED",
    )?;
    let remembered = Zeroizing::new(
        stage(memory_keys.get(&vault), "MEMORY_KEYSTORE")?.ok_or("MEMORY_KEYSTORE")?,
    );
    let reopened_status = stage(
        reopened.unlock(&remembered, true),
        "RESTART_EXPLICIT_UNLOCK",
    )?;
    require(
        reopened_status.phase == "synced"
            && reopened_status.synced_revision == Some(2)
            && reopened_status.pending_revision.is_none(),
        "RESTART_ACKNOWLEDGEMENT",
    )?;
    report["restartAcknowledgementAfterExplicitUnlockVerified"] = json!(true);
    report["stage"] = json!("complete");
    report["success"] = json!(true);
    Ok(())
}

fn write_report(file: &mut File, report: &Value) -> Check<()> {
    let bytes = stage(serde_json::to_vec_pretty(report), "SAFE_RECEIPT")?;
    stage(file.seek(SeekFrom::Start(0)), "WRITE_SAFE_RECEIPT")?;
    stage(file.set_len(0), "WRITE_SAFE_RECEIPT")?;
    stage(file.write_all(&bytes), "WRITE_SAFE_RECEIPT")?;
    stage(file.write_all(b"\n"), "WRITE_SAFE_RECEIPT")?;
    stage(file.sync_all(), "WRITE_SAFE_RECEIPT")
}
fn run() -> Check<()> {
    let args = Arguments::parse(std::env::args().skip(1))?;
    output_parent(&args.invitation, true)?;
    output_parent(&args.recovery, true)?;
    let mut report_file = create_output(&args.report, false)?;
    let mut report = json!({"schemaVersion":1,"success":false,"mode":"synthetic-production","origin":OFFICIAL_ORIGIN,
        "nativePackageVersion":env!("CARGO_PKG_VERSION"),"startedAt":Utc::now().to_rfc3339(),"stage":"not_started",
        "productionNetwork":false,"usesRealCustomerData":false,"keyStore":"memory-only verification implementation",
        "osCredentialStoreVerified":false,"interactiveUserConfirmationVerified":false,
        "confirmationMode":"explicit synthetic CLI confirmations","remoteDataDeleted":false,"maxNewSnapshotsPerRun":3});
    write_report(&mut report_file, &report)?;
    let result = execute(&args, &mut report);
    report["finishedAt"] = json!(Utc::now().to_rfc3339());
    if let Err(code) = result {
        report["failureCode"] = json!(code);
    }
    write_report(&mut report_file, &report)?;
    result?;
    println!("Synthetic official cloud acceptance passed; three new encrypted snapshots, full attachment restore, local checkpoint, conflict resolution and restart acknowledgement verified.");
    Ok(())
}
fn main() {
    if let Err(code) = run() {
        eprintln!("Official cloud verification stopped: {code}. Credentials and raw native/network errors were not printed.");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arbitrary_origin_or_duplicate_cli_flags_are_refused() {
        for args in [
            vec!["--origin", "http://127.0.0.1"],
            vec![
                "--invitation-file",
                "/a",
                "--invitation-file",
                "/b",
                "--report",
                "/r",
            ],
        ] {
            require(
                Arguments::parse(args.into_iter().map(String::from)).is_err(),
                "ARGUMENT_GATE",
            )
            .unwrap();
        }
    }
    #[test]
    fn operator_or_customer_quota_cannot_be_used_as_the_acceptance_vault() {
        let token = "fixture-token";
        let id = "a".repeat(32);
        let other = "b".repeat(32);
        let registry = json!({"vaults":{id.clone():{"quotaBytes":2147483648_u64,"invitationHash":crypto::sha256(token.as_bytes())},
            other.clone():{"quotaBytes":ACCEPTANCE_QUOTA,"invitationHash":crypto::sha256(token.as_bytes())}}});
        assert!(acceptance_vault(&registry, &format!("ODI1.{id}.{token}")).is_err());
        assert_eq!(
            acceptance_vault(&registry, &format!("ODI1.{other}.{token}")).unwrap(),
            other
        );
    }
    #[test]
    #[cfg(unix)]
    fn private_output_is_create_only_and_never_in_git() {
        let dir = IsolatedDirectory::new().unwrap();
        let output = dir.0.join("secret");
        let mut file = create_output(&output, true).unwrap();
        file.write_all(b"fixture-only").unwrap();
        drop(file);
        assert_eq!(read_secret(&output).unwrap().as_str(), "fixture-only");
        assert!(create_output(&output, true).is_err());
        fs::create_dir(dir.0.join(".git")).unwrap();
        assert!(create_output(&dir.0.join("another-secret"), true).is_err());
    }
    #[test]
    #[cfg(unix)]
    fn linked_or_publicly_readable_secret_files_are_refused() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = IsolatedDirectory::new().unwrap();
        let output = dir.0.join("secret");
        drop(create_output(&output, true).unwrap());
        let linked = dir.0.join("linked");
        symlink(&output, &linked).unwrap();
        assert!(read_secret(&linked).is_err());
        let hard = dir.0.join("hard");
        fs::hard_link(&output, &hard).unwrap();
        assert!(read_secret(&output).is_err());
        fs::remove_file(hard).unwrap();
        fs::set_permissions(&output, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_secret(&output).is_err());
    }
}
