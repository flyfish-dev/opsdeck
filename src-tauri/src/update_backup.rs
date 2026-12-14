//! Installation-time snapshots. This module has no Tauri dependency and never
//! writes to the source database or its legacy attachment directory.
//!
//! Call from a blocking worker while the caller holds its installation/write
//! gate. The receipt binds the snapshot to one workspace revision; it is not a
//! permanent authorization to install after that workspace changes again.
//! Requires rusqlite's `backup` feature. The independent tax gateway is excluded.

use chrono::{SecondsFormat, Utc};
use rusqlite::{backup::{Backup, StepResult}, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

const MAX_SAFE_REVISION: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupReceipt {
    pub path: String,
    pub created_at: String,
    pub workspace_key: String,
    pub revision: i64,
    pub db_sha256: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileReceipt {
    path: String,
    size: u64,
    sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupManifest<'a> {
    format: &'static str,
    schema_version: u8,
    release_tag: &'a str,
    created_at: &'a str,
    workspace_key: &'a str,
    revision: i64,
    database: FileReceipt,
    files: Vec<FileReceipt>,
    excluded: [&'static str; 1],
}

#[derive(Debug, PartialEq, Eq)]
struct TreeEntry {
    relative: PathBuf,
    directory: bool,
    size: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

struct PartialDirectory(Option<PathBuf>);

impl Drop for PartialDirectory {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            // The only removable path is this invocation's exclusively-created
            // random staging directory. Never clean the parent or old backups.
            if let Ok(meta) = fs::symlink_metadata(&path) {
                if is_link(&meta) {
                    let _ = fs::remove_file(&path);
                } else if meta.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                }
            }
        }
    }
}

/// Create a full SQLite snapshot plus the legacy `files/` tree, then publish a
/// unique complete backup directory. No tax-gateway data or credentials are read.
pub fn create_update_backup(
    app_data_dir: &Path,
    workspace_key: &str,
    expected_revision: i64,
    release_tag: &str,
) -> Result<BackupReceipt, String> {
    create_update_backup_inner(app_data_dir, workspace_key, expected_revision, release_tag, || {})
}

// A private phase callback permits deterministic tests with a real second SQLite
// writer. The public entry point always uses a no-op and accepts no callbacks.
fn create_update_backup_inner(
    app_data_dir: &Path,
    workspace_key: &str,
    expected_revision: i64,
    release_tag: &str,
    after_snapshot: impl FnOnce(),
) -> Result<BackupReceipt, String> {
    validate_request(workspace_key, expected_revision, release_tag)?;
    ensure_directory(app_data_dir)?;
    let root = app_data_dir.canonicalize().map_err(|e| format!("无法定位本机数据目录：{e}"))?;
    let source_path = root.join("app.sqlite3");
    ensure_regular_file(&source_path, &root)?;
    let source = open_read_only(&source_path)?;
    source.execute_batch("BEGIN DEFERRED").map_err(|e| format!("无法读取一致账套快照：{e}"))?;
    let original_document = workspace_document(&source, workspace_key, expected_revision)?;

    let backups = root.join("update-backups");
    match fs::symlink_metadata(&backups) {
        Ok(_) => ensure_directory(&backups)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => create_private_directory(&backups)?,
        Err(e) => return Err(format!("无法检查更新备份目录：{e}")),
    }
    if backups.canonicalize().map_err(|e| e.to_string())? != backups {
        return Err("更新备份目录不能包含符号链接。".into());
    }
    let now = Utc::now();
    let created_at = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let name = format!("{}-{}-{}", now.format("%Y%m%dT%H%M%S%3fZ"), release_tag, Uuid::new_v4());
    let staging = backups.join(format!("{name}.partial"));
    let final_path = backups.join(&name);
    let receipt_path = final_path.to_str().ok_or("备份目录路径不是有效的 Unicode 文本。")?.to_owned();
    create_private_directory(&staging)?;
    let mut partial = PartialDirectory(Some(staging.clone()));
    let snapshot_path = staging.join("app.sqlite3");

    // Reserve a new regular destination before SQLite opens it. It is inside a
    // fresh private directory and cannot overwrite an earlier backup.
    new_private_file(&snapshot_path)?.sync_all().map_err(|e| e.to_string())?;
    let mut destination = Connection::open_with_flags(
        &snapshot_path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    ).map_err(|e| format!("无法创建数据库备份：{e}"))?;
    destination.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
    {
        let backup = Backup::new(&source, &mut destination).map_err(|e| format!("无法开始数据库备份：{e}"))?;
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            match backup.step(256).map_err(|e| format!("数据库备份失败：{e}"))? {
                StepResult::Done => break,
                StepResult::More => std::thread::yield_now(),
                StepResult::Busy | StepResult::Locked => std::thread::sleep(Duration::from_millis(10)),
                _ => return Err("数据库备份返回了不支持的状态。".into()),
            }
            if Instant::now() >= deadline {
                return Err("数据库备份超时，请结束其他账套操作后重试。".into());
            }
        }
    }
    // Make the snapshot a standalone database: its restore must not depend on
    // a WAL sidecar or on the live source connection.
    let mode: String = destination.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))
        .map_err(|e| format!("无法完成独立数据库快照：{e}"))?;
    if !mode.eq_ignore_ascii_case("delete") {
        return Err("数据库快照未能脱离 WAL 文件，未生成完整备份。".into());
    }
    let checks = destination.prepare("PRAGMA quick_check")
        .and_then(|mut s| s.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|e| format!("数据库备份完整性检查失败：{e}"))?;
    if checks != ["ok"] {
        return Err("数据库完整性检查未通过，请保留原始数据并修复后再更新。".into());
    }
    if workspace_document(&destination, workspace_key, expected_revision)? != original_document {
        return Err("备份中的账套与更新前快照不一致，已停止安装。".into());
    }
    destination.close().map_err(|(_, e)| format!("无法关闭数据库备份：{e}"))?;
    source.execute_batch("ROLLBACK").map_err(|e| format!("无法结束数据库快照读取：{e}"))?;
    drop(source);
    OpenOptions::new().read(true).write(true).open(&snapshot_path).and_then(|f| f.sync_all())
        .map_err(|e| format!("数据库备份未能落盘：{e}"))?;
    let database = hash_file(&snapshot_path, "app.sqlite3".into())?;

    after_snapshot();
    let legacy_root = root.join("files");
    let before = legacy_tree(&legacy_root)?;
    let target_files = staging.join("files");
    create_private_directory(&target_files)?;
    let mut files = Vec::new();
    for entry in &before {
        validate_relative(&entry.relative)?;
        let target = target_files.join(&entry.relative);
        if entry.directory {
            create_private_directory(&target)?;
        } else {
            let relative = format!("files/{}", relative_name(&entry.relative)?);
            files.push(copy_verified_file(&legacy_root.join(&entry.relative), &legacy_root, &target, relative)?);
        }
    }
    if legacy_tree(&legacy_root)? != before {
        return Err("备份期间旧附件目录发生变化，请结束其他操作后重新备份。".into());
    }
    // Persist a verification manifest only after every attachment was checked.
    let manifest = BackupManifest {
        format: "opsdeck-update-backup", schema_version: 1, release_tag,
        created_at: &created_at, workspace_key, revision: expected_revision,
        database, files, excluded: ["independent-tax-gateway"],
    };
    let mut manifest_file = new_private_file(&staging.join("manifest.json"))?;
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    manifest_file.write_all(&manifest_bytes).and_then(|()| manifest_file.sync_all())
        .map_err(|e| format!("备份校验清单未能保存：{e}"))?;
    drop(manifest_file);
    sync_tree_directories(&staging)?;

    // A NEW connection is essential here: checking the old read transaction
    // would hide a concurrent commit made after the snapshot started.
    ensure_regular_file(&source_path, &root)?;
    let latest = open_read_only(&source_path)?;
    if workspace_document(&latest, workspace_key, expected_revision)? != original_document {
        return Err("备份期间当前账套发生变化，请刷新并重新备份后再安装。".into());
    }
    drop(latest);
    if fs::symlink_metadata(&final_path).is_ok() {
        return Err("备份目标已经存在，本次未覆盖旧备份。".into());
    }
    fs::rename(&staging, &final_path).map_err(|e| format!("无法发布完整备份：{e}"))?;
    partial.0 = None;
    sync_directory(&backups)?;
    let db_sha256 = manifest.database.sha256;
    Ok(BackupReceipt {
        path: receipt_path, created_at, workspace_key: workspace_key.into(),
        revision: expected_revision, db_sha256,
    })
}

fn validate_request(key: &str, revision: i64, tag: &str) -> Result<(), String> {
    if !matches!(key, "main" | "demo") || !(0..=MAX_SAFE_REVISION).contains(&revision) {
        return Err("备份账套标识或版本无效。".into());
    }
    let valid_number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())
        && (part == "0" || !part.starts_with('0')) && part.parse::<u64>().is_ok();
    let value = tag.strip_prefix('v').ok_or("更新版本标签无效。")?;
    let (version, preview) = value.split_once("-preview.").map_or((value, None), |(v, p)| (v, Some(p)));
    let parts: Vec<_> = version.split('.').collect();
    if tag.len() > 100 || parts.len() != 3 || !parts.iter().all(|p| valid_number(p))
        || preview.is_some_and(|p| !valid_number(p) || p == "0") {
        return Err("更新版本标签无效。".into());
    }
    Ok(())
}

fn open_read_only(path: &Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_NOFOLLOW)
        .map_err(|e| format!("无法只读打开原数据库：{e}"))?;
    connection.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
    Ok(connection)
}

fn workspace_document(connection: &Connection, key: &str, expected: i64) -> Result<Option<String>, String> {
    let row: Option<(i64, String)> = connection.query_row(
        "SELECT revision, document_json FROM platform_documents WHERE workspace_key=?1",
        [key], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional().map_err(|e| format!("无法核验原账套版本：{e}"))?;
    let Some((revision, document)) = row else {
        return if expected == 0 { Ok(None) } else { Err("当前账套不存在，已停止更新备份。".into()) };
    };
    if revision != expected {
        return Err("当前账套版本已经变化，请刷新并重新备份后再安装。".into());
    }
    let value: serde_json::Value = serde_json::from_str(&document).map_err(|e| format!("账套内容损坏：{e}"))?;
    if value.get("revision").and_then(serde_json::Value::as_i64) != Some(revision)
        || value.get("schemaVersion").and_then(serde_json::Value::as_i64) != Some(9)
        || value.get("demo").and_then(serde_json::Value::as_bool) != Some(key == "demo") {
        return Err("账套内容与存储版本或正式/演示标识不一致，已停止更新备份。".into());
    }
    Ok(Some(document))
}

fn is_link(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() { return true; }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points must not redirect a backup either.
        if metadata.file_attributes() & 0x400 != 0 { return true; }
    }
    false
}

fn ensure_directory(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| format!("无法检查备份目录：{e}"))?;
    if is_link(&metadata) || !metadata.is_dir() {
        return Err("数据或备份目录必须是本机真实目录，不能是符号链接。".into());
    }
    Ok(())
}

fn ensure_regular_file(path: &Path, root: &Path) -> Result<Metadata, String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| format!("无法读取备份源文件：{e}"))?;
    if is_link(&metadata) || !metadata.is_file() {
        return Err("备份源包含符号链接或非常规文件，未生成完整备份。".into());
    }
    if !path.canonicalize().map_err(|e| e.to_string())?.starts_with(root) {
        return Err("备份源路径超出本机数据目录。".into());
    }
    Ok(metadata)
}

fn create_private_directory(path: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|e| format!("无法新建备份目录：{e}"))
}

fn new_private_file(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path).map_err(|e| format!("无法新建备份文件：{e}"))
}

fn validate_relative(path: &Path) -> Result<(), String> {
    if path.as_os_str().is_empty() || path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("旧附件包含不安全的相对路径。".into());
    }
    for component in path.components() {
        let part = component.as_os_str().to_str().ok_or("旧附件路径不是有效的 Unicode 文本。")?;
        if part.contains(['\\', ':']) || part.chars().any(char::is_control) {
            return Err("旧附件包含不安全的文件名。".into());
        }
    }
    Ok(())
}

fn relative_name(path: &Path) -> Result<String, String> {
    validate_relative(path)?;
    path.components().map(|c| c.as_os_str().to_str().map(str::to_owned)
        .ok_or_else(|| "旧附件路径不是有效的 Unicode 文本。".to_owned())).collect::<Result<Vec<_>, _>>().map(|v| v.join("/"))
}

fn legacy_tree(root: &Path) -> Result<Vec<TreeEntry>, String> {
    match fs::symlink_metadata(root) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("无法检查旧附件目录：{e}")),
        Ok(_) => ensure_directory(root)?,
    }
    let mut result = Vec::new();
    collect_tree(root, root, &mut result)?;
    result.sort_by(|a, b| a.relative.cmp(&b.relative));
    Ok(result)
}

fn collect_tree(root: &Path, directory: &Path, output: &mut Vec<TreeEntry>) -> Result<(), String> {
    ensure_directory(directory)?;
    if !directory.canonicalize().map_err(|e| e.to_string())?.starts_with(root) {
        return Err("旧附件目录超出允许范围。".into());
    }
    for entry in fs::read_dir(directory).map_err(|e| format!("无法读取旧附件目录：{e}"))? {
        let path = entry.map_err(|e| e.to_string())?.path();
        let relative = path.strip_prefix(root).map_err(|_| "旧附件路径超出允许范围。")?.to_owned();
        validate_relative(&relative)?;
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if is_link(&metadata) || !(metadata.is_file() || metadata.is_dir()) {
            return Err("旧附件包含符号链接或非常规文件，未生成完整备份。".into());
        }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        output.push(TreeEntry {
            relative, directory: metadata.is_dir(), size: if metadata.is_file() { metadata.len() } else { 0 },
            modified: metadata.modified().ok(),
            #[cfg(unix)] device: metadata.dev(),
            #[cfg(unix)] inode: metadata.ino(),
        });
        if metadata.is_dir() { collect_tree(root, &path, output)?; }
    }
    Ok(())
}

fn copy_verified_file(source: &Path, source_root: &Path, target: &Path, relative: String) -> Result<FileReceipt, String> {
    let before = ensure_regular_file(source, source_root)?;
    let mut input = read_regular_file(source)?;
    let opened = input.metadata().map_err(|e| e.to_string())?;
    if !opened.is_file() || !same_file_state(&before, &opened) {
        return Err("打开旧附件时文件发生变化，未生成完整备份。".into());
    }
    let mut output = new_private_file(target)?;
    let mut hash = Sha256::new();
    let mut size = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = input.read(&mut buffer).map_err(|e| format!("读取旧附件失败：{e}"))?;
        if count == 0 { break; }
        size = size.checked_add(count as u64).ok_or("附件大小溢出。")?;
        if size > before.len() { return Err("备份时旧附件大小发生变化。".into()); }
        hash.update(&buffer[..count]);
        output.write_all(&buffer[..count]).map_err(|e| format!("保存旧附件备份失败：{e}"))?;
    }
    output.sync_all().map_err(|e| format!("旧附件备份未能落盘：{e}"))?;
    drop(output);
    if size != before.len() || !same_file_state(&before, &input.metadata().map_err(|e| e.to_string())?)
        || !same_file_state(&before, &ensure_regular_file(source, source_root)?) {
        return Err("备份时旧附件发生变化，未生成完整备份。".into());
    }
    let actual = hash_file(target, relative)?;
    if actual.size != size || actual.sha256 != format!("{:x}", hash.finalize()) {
        return Err("旧附件备份 SHA-256 校验失败。".into());
    }
    Ok(actual)
}

fn same_file_state(a: &Metadata, b: &Metadata) -> bool {
    if is_link(b) || a.len() != b.len() || a.modified().ok() != b.modified().ok() { return false; }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if a.dev() != b.dev() || a.ino() != b.ino() { return false; }
    }
    true
}

fn hash_file(path: &Path, relative: String) -> Result<FileReceipt, String> {
    let mut file = read_regular_file(path)?;
    let mut hash = Sha256::new();
    let mut size = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|e| format!("无法核验备份内容：{e}"))?;
        if count == 0 { break; }
        hash.update(&buffer[..count]);
        size = size.checked_add(count as u64).ok_or("备份大小溢出。")?;
    }
    Ok(FileReceipt { path: relative, size, sha256: format!("{:x}", hash.finalize()) })
}

fn read_regular_file(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path).map_err(|e| format!("无法打开普通备份文件：{e}"))?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if is_link(&metadata) || !metadata.is_file() {
        return Err("备份文件不能是符号链接或非常规文件。".into());
    }
    Ok(file)
}

fn sync_tree_directories(root: &Path) -> Result<(), String> {
    for item in fs::read_dir(root).map_err(|e| e.to_string())? {
        let path = item.map_err(|e| e.to_string())?.path();
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if is_link(&metadata) { return Err("备份目录中出现了符号链接。".into()); }
        if metadata.is_dir() { sync_tree_directories(&path)?; }
    }
    sync_directory(root)
}

fn sync_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    File::open(path).and_then(|file| file.sync_all()).map_err(|e| format!("备份目录未能落盘：{e}"))?;
    #[cfg(not(unix))]
    let _ = path; // Windows directory handles do not support this fsync operation.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use serde_json::json;

    struct Fixture { root: PathBuf, writer: Connection }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("opsdeck-update-backup-test-{}", Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            // macOS exposes its temp directory via /var -> /private/var. Production
            // already canonicalizes app_data_dir before SQLITE_OPEN_NOFOLLOW; test
            // helpers which read the original fixture directly must do the same.
            let root = root.canonicalize().unwrap();
            fs::create_dir(root.join("files")).unwrap();
            let writer = Connection::open(root.join("app.sqlite3")).unwrap();
            writer.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
                CREATE TABLE platform_documents (workspace_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, document_json TEXT NOT NULL);
                CREATE TABLE platform_recovery (id INTEGER PRIMARY KEY, workspace_key TEXT, revision INTEGER, document_json TEXT);
                CREATE TABLE platform_blobs (hash TEXT PRIMARY KEY, content BLOB NOT NULL);
                PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
            Self { root, writer }
        }
        fn populate(&self) {
            self.save("main", 7);
            self.save("demo", 3);
            self.writer.execute("INSERT INTO platform_recovery VALUES(1,'main',6,?1)", [document("main", 6)]).unwrap();
            self.writer.execute("INSERT INTO platform_blobs VALUES(?1,?2)", params![format!("{:x}", Sha256::digest(b"original invoice")), b"original invoice".as_slice()]).unwrap();
            fs::create_dir(self.root.join("files/旧附件")).unwrap();
            fs::write(self.root.join("files/旧附件/发票.pdf"), b"legacy invoice bytes").unwrap();
            fs::create_dir(self.root.join("tax-gateway")).unwrap();
            fs::write(self.root.join("tax-gateway/tax-jobs.json"), b"must not be copied").unwrap();
        }
        fn save(&self, key: &str, revision: i64) {
            self.writer.execute("INSERT INTO platform_documents VALUES(?1,?2,?3) ON CONFLICT(workspace_key) DO UPDATE SET revision=excluded.revision,document_json=excluded.document_json", params![key, revision, document(key, revision)]).unwrap();
        }
        fn backups(&self) -> Vec<PathBuf> {
            fs::read_dir(self.root.join("update-backups")).map(|entries| entries.map(|entry| entry.unwrap().path()).collect()).unwrap_or_default()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            // Close all SQLite handles before removal on Windows.
            let placeholder = Connection::open_in_memory().unwrap();
            drop(std::mem::replace(&mut self.writer, placeholder));
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    fn document(key: &str, revision: i64) -> String {
        json!({"schemaVersion":9,"revision":revision,"demo":key == "demo", "vouchers":[{"id":"posted-1","status":"posted"}]}).to_string()
    }
    fn revision(path: &Path, key: &str) -> i64 {
        open_read_only(path).unwrap().query_row("SELECT revision FROM platform_documents WHERE workspace_key=?1", [key], |r| r.get(0)).unwrap()
    }

    #[test]
    fn includes_uncheckpointed_wal_all_workspaces_recovery_blobs_and_legacy_files() {
        let fixture = Fixture::new(); fixture.populate();
        let source_bytes = fs::read(fixture.root.join("app.sqlite3")).unwrap();
        let wal_bytes = fs::read(fixture.root.join("app.sqlite3-wal")).unwrap();
        assert!(wal_bytes.len() > 32);
        // Prove a naive main-file copy really misses the committed data.
        let naive = fixture.root.join("naive-copy.sqlite3");
        fs::write(&naive, &source_bytes).unwrap();
        let stale = open_read_only(&naive).unwrap();
        assert_eq!(stale.query_row("SELECT count(*) FROM platform_documents", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        drop(stale);
        let receipt = create_update_backup(&fixture.root, "main", 7, "v0.11.4-preview.21").unwrap();
        let folder = Path::new(&receipt.path);
        assert!(!receipt.path.ends_with(".partial"));
        assert_eq!(revision(&folder.join("app.sqlite3"), "main"), 7);
        assert_eq!(revision(&folder.join("app.sqlite3"), "demo"), 3);
        let snapshot = open_read_only(&folder.join("app.sqlite3")).unwrap();
        assert_eq!(snapshot.query_row("SELECT revision FROM platform_recovery", [], |r| r.get::<_, i64>(0)).unwrap(), 6);
        assert_eq!(snapshot.query_row("SELECT content FROM platform_blobs", [], |r| r.get::<_, Vec<u8>>(0)).unwrap(), b"original invoice");
        drop(snapshot);
        assert_eq!(fs::read(folder.join("files/旧附件/发票.pdf")).unwrap(), b"legacy invoice bytes");
        assert!(!folder.join("tax-gateway").exists());
        assert!(!folder.join("app.sqlite3-wal").exists());
        assert_eq!(receipt.db_sha256, hash_file(&folder.join("app.sqlite3"), String::new()).unwrap().sha256);
        let manifest: serde_json::Value = serde_json::from_slice(&fs::read(folder.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["database"]["sha256"], receipt.db_sha256);
        assert_eq!(manifest["files"][0]["path"], "files/旧附件/发票.pdf");
        assert_eq!(manifest["excluded"][0], "independent-tax-gateway");
        assert_eq!(serde_json::to_value(&receipt).unwrap()["workspaceKey"], "main");
        assert_eq!(fs::read(fixture.root.join("app.sqlite3")).unwrap(), source_bytes);
        assert_eq!(fs::read(fixture.root.join("app.sqlite3-wal")).unwrap(), wal_bytes);
    }

    #[test]
    fn stale_revision_is_rejected_without_publishing_or_changing_the_book() {
        let fixture = Fixture::new(); fixture.populate();
        let error = create_update_backup(&fixture.root, "main", 6, "v0.11.4").unwrap_err();
        assert!(error.contains("版本已经变化"));
        assert!(fixture.backups().is_empty());
        assert_eq!(revision(&fixture.root.join("app.sqlite3"), "main"), 7);
    }

    #[test]
    fn a_real_commit_after_snapshot_is_seen_on_the_fresh_connection() {
        let fixture = Fixture::new(); fixture.populate();
        let error = create_update_backup_inner(&fixture.root, "main", 7, "v0.11.4", || fixture.save("main", 8)).unwrap_err();
        assert!(error.contains("版本已经变化"));
        assert!(fixture.backups().is_empty(), "partial output must be removed");
        assert_eq!(revision(&fixture.root.join("app.sqlite3"), "main"), 8);
    }

    #[test]
    fn same_revision_document_changes_are_also_rejected() {
        let fixture = Fixture::new(); fixture.populate();
        let error = create_update_backup_inner(&fixture.root, "main", 7, "v0.11.4", || {
            let mut changed: serde_json::Value = serde_json::from_str(&document("main", 7)).unwrap();
            changed["name"] = json!("concurrent change");
            fixture.writer.execute("UPDATE platform_documents SET document_json=?1 WHERE workspace_key='main'", [changed.to_string()]).unwrap();
        }).unwrap_err();
        assert!(error.contains("当前账套发生变化"));
        assert!(fixture.backups().is_empty());
    }

    #[test]
    fn corrupt_database_is_not_repaired_overwritten_or_backed_up_as_empty() {
        let root = std::env::temp_dir().join(format!("opsdeck-bad-backup-test-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let original = b"This is not a SQLite database";
        fs::write(root.join("app.sqlite3"), original).unwrap();
        assert!(create_update_backup(&root, "main", 0, "v0.11.4").is_err());
        assert_eq!(fs::read(root.join("app.sqlite3")).unwrap(), original);
        assert!(!root.join("update-backups").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inconsistent_document_revision_is_rejected() {
        let fixture = Fixture::new(); fixture.populate();
        fixture.writer.execute("UPDATE platform_documents SET document_json=?1 WHERE workspace_key='main'", [document("main", 6)]).unwrap();
        assert!(create_update_backup(&fixture.root, "main", 7, "v0.11.4").unwrap_err().contains("存储版本"));
        assert!(fixture.backups().is_empty());
    }

    #[test]
    fn empty_unsaved_workspace_zero_and_demo_selection_are_supported() {
        let fixture = Fixture::new();
        let empty = create_update_backup(&fixture.root, "main", 0, "v0.11.4").unwrap();
        assert_eq!(empty.revision, 0);
        fixture.populate();
        let demo = create_update_backup(&fixture.root, "demo", 3, "v0.11.4").unwrap();
        assert_eq!(demo.workspace_key, "demo");
        assert_eq!(revision(&Path::new(&demo.path).join("app.sqlite3"), "main"), 7);
    }

    #[test]
    fn successive_snapshots_keep_prior_complete_backups_unchanged() {
        let fixture = Fixture::new(); fixture.populate();
        let first = create_update_backup(&fixture.root, "main", 7, "v0.11.4").unwrap();
        let first_manifest = fs::read(Path::new(&first.path).join("manifest.json")).unwrap();
        fixture.save("main", 8);
        let second = create_update_backup(&fixture.root, "main", 8, "v0.11.4").unwrap();
        assert_ne!(first.path, second.path);
        assert_eq!(fixture.backups().len(), 2);
        assert_eq!(revision(&Path::new(&first.path).join("app.sqlite3"), "main"), 7);
        assert_eq!(revision(&Path::new(&second.path).join("app.sqlite3"), "main"), 8);
        assert_eq!(fs::read(Path::new(&first.path).join("manifest.json")).unwrap(), first_manifest);
        assert_eq!(hash_file(&Path::new(&first.path).join("app.sqlite3"), String::new()).unwrap().sha256, first.db_sha256);
        assert!(create_update_backup(&fixture.root, "main", 7, "v0.11.4").is_err());
        assert_eq!(fixture.backups().len(), 2);
    }

    #[test]
    fn invalid_input_and_traversal_are_rejected_before_any_output() {
        let fixture = Fixture::new(); fixture.populate();
        for (key, revision, tag) in [("../main", 7, "v0.11.4"), ("main", -1, "v0.11.4"), ("main", i64::MAX, "v0.11.4"), ("main", 7, "../../outside"), ("main", 7, "v0.11.4-preview.0")] {
            assert!(create_update_backup(&fixture.root, key, revision, tag).is_err());
        }
        for name in ["../outside", "/outside", "nested/../../outside", "nested\\..\\..\\outside", "C:\\outside", "\\\\server\\share\\outside", "file:stream"] {
            assert!(validate_relative(Path::new(name)).is_err());
        }
        // A backslash is a forbidden filename character on Unix, but is Windows'
        // normal directory separator. Keep rejecting traversal on both platforms.
        #[cfg(not(windows))]
        assert!(validate_relative(Path::new("nested\\outside")).is_err());
        #[cfg(windows)]
        assert_eq!(relative_name(Path::new("nested\\outside")).unwrap(), "nested/outside");
        assert!(!fixture.root.join("update-backups").exists());
    }

    #[test]
    fn missing_database_is_never_created() {
        let root = std::env::temp_dir().join(format!("opsdeck-missing-backup-test-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        assert!(create_update_backup(&root, "main", 0, "v0.11.4").is_err());
        assert!(!root.join("app.sqlite3").exists());
        assert!(!root.join("update-backups").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_legacy_file_or_directory_is_rejected_without_external_writes() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new(); fixture.populate();
        let outside = Fixture::new();
        fs::write(outside.root.join("secret"), b"untouched").unwrap();
        symlink(outside.root.join("secret"), fixture.root.join("files/link")).unwrap();
        assert!(create_update_backup(&fixture.root, "main", 7, "v0.11.4").unwrap_err().contains("符号链接"));
        assert!(fixture.backups().is_empty());
        fs::remove_file(fixture.root.join("files/link")).unwrap();
        symlink(&outside.root, fixture.root.join("files/link-dir")).unwrap();
        assert!(create_update_backup(&fixture.root, "main", 7, "v0.11.4").unwrap_err().contains("符号链接"));
        assert!(fixture.backups().is_empty());
        assert_eq!(fs::read(outside.root.join("secret")).unwrap(), b"untouched");
        assert!(!outside.root.join("update-backups").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_backup_root_and_source_database_are_rejected() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new(); fixture.populate();
        let outside = Fixture::new(); outside.populate();
        symlink(&outside.root, fixture.root.join("update-backups")).unwrap();
        assert!(create_update_backup(&fixture.root, "main", 7, "v0.11.4").unwrap_err().contains("符号链接"));
        assert!(!outside.root.join("manifest.json").exists());
        fs::remove_file(fixture.root.join("update-backups")).unwrap();
        let isolated = outside.root.join("source-link-test");
        fs::create_dir(&isolated).unwrap();
        symlink(fixture.root.join("app.sqlite3"), isolated.join("app.sqlite3")).unwrap();
        assert!(create_update_backup(&isolated, "main", 7, "v0.11.4").unwrap_err().contains("符号链接"));
        assert!(!isolated.join("update-backups").exists());
    }
}
