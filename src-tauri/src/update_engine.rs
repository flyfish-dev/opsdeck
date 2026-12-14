//! First-party update discovery and resumable downloads. No renderer-controlled URLs,
//! paths, digests or command lines. Installation is an explicit, separately checked handoff.
use chrono::{DateTime, Utc};
use reqwest::{header, Client, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::sync::Notify;
use uuid::Uuid;

#[path = "update_backup.rs"]
pub mod update_backup;
pub use update_backup::BackupReceipt;
#[path = "update_handoff.rs"]
pub mod update_handoff;

pub const OFFICIAL_ORIGIN: &str = "https://opsdeck.flyfish.group";
const REPOSITORY: &str = "flyfish-dev/opsdeck";
const MAX_CATALOG: usize = 4 * 1024 * 1024;
const MAX_PACKAGE: u64 = 512 * 1024 * 1024;
const CHECK_INTERVAL_SECONDS: i64 = 24 * 60 * 60;

#[derive(Debug, Clone)]
pub struct UpdateError {
    pub code: &'static str,
    pub message: String,
}
impl UpdateError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}
impl From<std::io::Error> for UpdateError {
    fn from(e: std::io::Error) -> Self {
        Self::new("FILESYSTEM", format!("更新文件未能保存或读取：{e}"))
    }
}
type Result<T> = std::result::Result<T, UpdateError>;

struct ProcessLock(File);
impl Drop for ProcessLock {
    fn drop(&mut self) {
        // A fork/duplicated descriptor can outlive this operation. Explicitly
        // unlock its shared file description instead of relying only on close.
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Preview,
    Stable,
}
impl Channel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Preview => "preview",
            Self::Stable => "stable",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildIdentity {
    pub version: String,
    pub channel: String,
    pub release_tag: Option<String>,
    pub source_commit: Option<String>,
    pub run_id: Option<String>,
    pub run_number: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    pub automatic_check: bool,
    pub automatic_download: bool,
    pub channel: Channel,
    pub skipped_release_tag: Option<String>,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            automatic_check: true,
            automatic_download: false,
            channel: Channel::Preview,
            skipped_release_tag: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreferenceInput {
    pub automatic_check: bool,
    pub automatic_download: bool,
    pub channel: Channel,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    pub kind: String,
    pub platform: String,
    pub architecture: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub version: String,
    pub tag: String,
    pub channel: Channel,
    pub source_commit: String,
    pub published_at: String,
    pub notes: String,
    pub release_url: String,
    pub package: Package,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub sequence: u64,
    pub supported: bool,
    pub unsupported_reason: Option<String>,
    pub platform: String,
    pub architecture: String,
    pub install_mode: String,
    pub current: BuildIdentity,
    pub preferences: Preferences,
    pub phase: String,
    pub operation_id: String,
    pub last_checked_at: Option<String>,
    pub comparison: Option<String>,
    pub release: Option<Release>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub bytes_per_second: u64,
    pub last_error: Option<String>,
    pub error_code: Option<String>,
    pub backup: Option<BackupReceipt>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    schema_version: u32,
    repository: String,
    version: String,
    tag: String,
    channel: Channel,
    source_commit: String,
    run_id: String,
    release_id: u64,
    published_at: String,
    release_url: String,
    build_url: String,
    notes: String,
    packages: Vec<CatalogPackage>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogPackage {
    #[serde(flatten)]
    package: Package,
    download_url: String,
    github_url: String,
}

fn exact_digits(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 20
        && value.bytes().all(|b| b.is_ascii_digit())
        && (value == "0" || !value.starts_with('0'))
}
fn hex(value: &str, count: usize) -> bool {
    value.len() == count
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn version(value: &str) -> Result<[u64; 3]> {
    let values: Vec<_> = value.split('.').collect();
    if values.len() != 3 || values.iter().any(|v| !exact_digits(v) || v.len() > 8) {
        return Err(UpdateError::new("CATALOG", "官网版本号格式不正确。"));
    }
    Ok([
        values[0].parse().unwrap(),
        values[1].parse().unwrap(),
        values[2].parse().unwrap(),
    ])
}
fn tag_parts(tag: &str) -> Result<(String, Channel, Option<u64>)> {
    let value = tag
        .strip_prefix('v')
        .ok_or_else(|| UpdateError::new("CATALOG", "更新标签格式不正确。"))?;
    if let Some((base, build)) = value.split_once("-preview.") {
        version(base)?;
        if !exact_digits(build) || build == "0" {
            return Err(UpdateError::new("CATALOG", "预发布批次格式不正确。"));
        }
        let n = build
            .parse()
            .map_err(|_| UpdateError::new("CATALOG", "预发布批次过大。"))?;
        Ok((base.into(), Channel::Preview, Some(n)))
    } else {
        version(value)?;
        Ok((value.into(), Channel::Stable, None))
    }
}
fn extension(platform: &str, kind: &str) -> Option<&'static str> {
    match (platform, kind) {
        ("windows", "setup") => Some("exe"),
        ("windows", "msi") => Some("msi"),
        ("windows", "standalone") => Some("exe"),
        ("windows", "portable") => Some("zip"),
        ("windows", "msix") => Some("msix"),
        ("macos", "dmg") => Some("dmg"),
        ("macos", "app") => Some("zip"),
        ("linux", "deb") => Some("deb"),
        ("linux", "rpm") => Some("rpm"),
        ("linux", "appimage") => Some("AppImage"),
        ("linux", "portable") => Some("tar.gz"),
        ("linux", "standalone") => Some("bin"),
        _ => None,
    }
}
fn asset_name(version: &str, p: &Package) -> Result<String> {
    if !matches!(p.architecture.as_str(), "x64" | "arm64") {
        return Err(UpdateError::new("CATALOG", "更新包架构不受支持。"));
    }
    let ext = extension(&p.platform, &p.kind)
        .ok_or_else(|| UpdateError::new("CATALOG", "更新包格式不受支持。"))?;
    Ok(format!(
        "OpsDeck_{version}_{}_{}_{}.{ext}",
        p.platform, p.architecture, p.kind
    ))
}
pub fn parse_catalog(
    bytes: &[u8],
    channel: &Channel,
    requested_tag: Option<&str>,
    platform: &str,
    architecture: &str,
) -> Result<Release> {
    if bytes.len() > MAX_CATALOG {
        return Err(UpdateError::new("CATALOG", "官网版本清单过大。"));
    }
    let c: Catalog = serde_json::from_slice(bytes)
        .map_err(|_| UpdateError::new("CATALOG", "官网版本清单无法解析。"))?;
    let (base, tag_channel, _) = tag_parts(&c.tag)?;
    if c.schema_version != 1
        || c.repository != REPOSITORY
        || c.version != base
        || c.channel != tag_channel
        || &c.channel != channel
        || requested_tag.is_some_and(|tag| tag != c.tag)
        || !hex(&c.source_commit, 40)
        || !exact_digits(&c.run_id)
        || c.run_id == "0"
        || c.release_id == 0
        || c.release_url != format!("https://github.com/{REPOSITORY}/releases/tag/{}", c.tag)
        || c.build_url != format!("https://github.com/{REPOSITORY}/actions/runs/{}", c.run_id)
        || DateTime::parse_from_rfc3339(&c.published_at).is_err()
        || c.notes.len() > 512 * 1024
        || c.packages.len() != 24
    {
        return Err(UpdateError::new(
            "CATALOG",
            "官网版本清单的来源、渠道或发布身份不匹配。",
        ));
    }
    let mut keys = HashSet::new();
    let mut names = HashSet::new();
    let mut selected = None;
    let preferred = match platform {
        "windows" => "setup",
        "macos" => "dmg",
        "linux" => "appimage",
        _ => {
            return Err(UpdateError::new(
                "UNSUPPORTED",
                "当前系统不支持应用内更新。",
            ))
        }
    };
    for item in c.packages {
        let p = item.package;
        if p.size == 0
            || p.size > MAX_PACKAGE
            || !hex(&p.sha256, 64)
            || p.name != asset_name(&c.version, &p)?
            || item.download_url != format!("/downloads/{}/{}", c.tag, p.name)
            || item.github_url
                != format!(
                    "https://github.com/{REPOSITORY}/releases/download/{}/{}",
                    c.tag, p.name
                )
            || !keys.insert((p.platform.clone(), p.architecture.clone(), p.kind.clone()))
            || !names.insert(p.name.clone())
        {
            return Err(UpdateError::new(
                "CATALOG",
                "官网更新包的路径、大小、摘要或包矩阵不正确。",
            ));
        }
        if p.platform == platform && p.architecture == architecture && p.kind == preferred {
            selected = Some(p);
        }
    }
    let package = selected
        .ok_or_else(|| UpdateError::new("UNSUPPORTED", "官网尚未提供当前系统和架构的安装包。"))?;
    Ok(Release {
        version: c.version,
        tag: c.tag,
        channel: c.channel,
        source_commit: c.source_commit,
        published_at: c.published_at,
        notes: c.notes,
        release_url: c.release_url,
        package,
    })
}

pub fn compare_release(current: &BuildIdentity, release: &Release) -> Result<&'static str> {
    use std::cmp::Ordering::*;
    match version(&release.version)?.cmp(&version(&current.version)?) {
        Greater => return Ok("newer"),
        Less => return Ok("ahead"),
        Equal => {}
    }
    let Some(tag) = current.release_tag.as_deref() else {
        return Ok("unknown");
    };
    let (base, current_channel, build) = tag_parts(tag)?;
    if base != current.version || current.channel != current_channel.as_str() {
        return Ok("unknown");
    }
    let (_, target_channel, target_build) = tag_parts(&release.tag)?;
    if tag == release.tag {
        if current
            .source_commit
            .as_deref()
            .is_some_and(|sha| sha != release.source_commit)
        {
            return Err(UpdateError::new(
                "IDENTITY",
                "当前发行标签与官网源码身份不同，请保留数据并联系支持。",
            ));
        }
        return Ok("same");
    }
    Ok(match (current_channel, target_channel) {
        (Channel::Preview, Channel::Stable) => "newer",
        (Channel::Stable, Channel::Preview) => "ahead",
        (Channel::Preview, Channel::Preview) if target_build > build => "newer",
        (Channel::Preview, Channel::Preview) => "ahead",
        _ => "same",
    })
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    tag: String,
    channel: Channel,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    schema_version: u32,
    preferences: Preferences,
    last_checked_at: Option<String>,
    pending: Option<Pending>,
}
struct Inner {
    status: UpdateStatus,
    pending: Option<Pending>,
    token: Arc<Token>,
}
#[derive(Debug)]
struct Token {
    cancelled: AtomicBool,
    notify: Notify,
}
impl Token {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }
    fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            Err(UpdateError::new(
                "CANCELLED",
                "下载或检查已取消，已下载部分可在重试时继续。",
            ))
        } else {
            Ok(())
        }
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
    async fn wait(&self) {
        let future = self.notify.notified();
        if self.cancelled.load(Ordering::Acquire) {
            return;
        }
        future.await;
    }
}
type Listener = Arc<dyn Fn(UpdateStatus) + Send + Sync>;
pub type FileAction = Arc<dyn Fn(&Path, &str) -> std::result::Result<(), String> + Send + Sync>;

pub struct Engine {
    data_root: PathBuf,
    cache: PathBuf,
    inner: Mutex<Inner>,
    listener: Listener,
    origin: String,
}
fn active(phase: &str) -> bool {
    matches!(
        phase,
        "checking" | "downloading" | "verifying" | "cancelling" | "preparing_install"
    )
}
fn private_dir(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if m.file_attributes() & 0x400 != 0 {
                    return Err(UpdateError::new(
                        "FILESYSTEM",
                        "更新缓存目录不允许重解析链接。",
                    ));
                }
            }
        }
        Ok(_) => {
            return Err(UpdateError::new(
                "FILESYSTEM",
                "更新缓存目录不是普通目录，请检查本机文件。",
            ))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path)?;
        }
        Err(e) => return Err(e.into()),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}
fn regular_file(path: &Path) -> Result<Option<u64>> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            if !m.is_file() || m.file_type().is_symlink() {
                return Err(UpdateError::new(
                    "FILESYSTEM",
                    "更新缓存不是普通文件，已拒绝读取。",
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if m.nlink() != 1 {
                    return Err(UpdateError::new("FILESYSTEM", "更新缓存不允许硬链接。"));
                }
            }
            Ok(Some(m.len()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn open_file(path: &Path, writable: bool, new: bool) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(writable).create_new(new);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW).mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err(UpdateError::new("FILESYSTEM", "更新缓存不允许硬链接。"));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(UpdateError::new("FILESYSTEM", "更新缓存不允许重解析链接。"));
        }
    }
    if !metadata.is_file() {
        return Err(UpdateError::new("FILESYSTEM", "更新缓存文件类型异常。"));
    }
    Ok(file)
}
fn verify_file(path: &Path, package: &Package, token: &Token) -> Result<()> {
    if regular_file(path)? != Some(package.size) {
        return Err(UpdateError::new(
            "SIZE",
            "安装包缺失或长度不符，请重新下载。",
        ));
    }
    let mut file = open_file(path, false, false)?;
    let mut hash = Sha256::new();
    let mut size = 0_u64;
    let mut buf = [0_u8; 65536];
    loop {
        token.check()?;
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > package.size {
            return Err(UpdateError::new("SIZE", "安装包长度发生变化。"));
        }
        hash.update(&buf[..n]);
    }
    if size != package.size || format!("{:x}", hash.finalize()) != package.sha256 {
        return Err(UpdateError::new(
            "CHECKSUM",
            "安装包 SHA-256 校验失败，请重新下载。",
        ));
    }
    Ok(())
}

impl Engine {
    pub fn new(
        data_root: PathBuf,
        current: BuildIdentity,
        platform: &str,
        architecture: &str,
        listener: Listener,
    ) -> Result<Arc<Self>> {
        version(&current.version)?;
        let data_root = data_root.canonicalize()?;
        let cache = data_root.join("updates");
        private_dir(&cache)?;
        private_dir(&cache.join("packages"))?;
        let mut preferences = Preferences::default();
        if current.channel == "stable" {
            preferences.channel = Channel::Stable;
        }
        let mut last_checked_at = None;
        let mut pending = None;
        let saved_path = cache.join("preferences.json");
        if regular_file(&saved_path)?.is_some_and(|n| n <= 65536) {
            if let Ok(saved) =
                serde_json::from_reader::<_, Saved>(open_file(&saved_path, false, false)?)
            {
                if saved.schema_version == 1 {
                    preferences = saved.preferences;
                    if preferences
                        .skipped_release_tag
                        .as_deref()
                        .is_some_and(|tag| tag_parts(tag).is_err())
                    {
                        preferences.skipped_release_tag = None;
                    }
                    last_checked_at = saved.last_checked_at.filter(|s| {
                        DateTime::parse_from_rfc3339(s)
                            .is_ok_and(|date| date.timestamp() <= Utc::now().timestamp() + 300)
                    });
                    pending = saved.pending.filter(|p| {
                        tag_parts(&p.tag).is_ok_and(|(_, channel, _)| channel == p.channel)
                            && p.channel == preferences.channel
                    });
                }
            }
        }
        let supported = matches!(platform, "windows" | "macos" | "linux")
            && matches!(architecture, "x64" | "arm64");
        let status = UpdateStatus {
            sequence: 1,
            supported,
            unsupported_reason: (!supported)
                .then(|| "当前平台暂不提供应用内更新，请使用官网下载。".into()),
            platform: platform.into(),
            architecture: architecture.into(),
            install_mode: match platform {
                "windows" => "installer",
                "macos" => "disk_image",
                _ => "manual",
            }
            .into(),
            current,
            preferences,
            phase: "idle".into(),
            operation_id: Uuid::new_v4().to_string(),
            last_checked_at,
            comparison: None,
            release: None,
            downloaded_bytes: 0,
            total_bytes: None,
            bytes_per_second: 0,
            last_error: None,
            error_code: None,
            backup: None,
        };
        Ok(Arc::new(Self {
            data_root,
            cache,
            inner: Mutex::new(Inner {
                status,
                pending,
                token: Arc::new(Token::new()),
            }),
            listener,
            origin: OFFICIAL_ORIGIN.into(),
        }))
    }
    pub fn status(&self) -> UpdateStatus {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .status
            .clone()
    }
    fn emit(&self, status: UpdateStatus) {
        (self.listener)(status);
    }
    fn change(
        &self,
        operation: &str,
        change: impl FnOnce(&mut UpdateStatus),
    ) -> Option<UpdateStatus> {
        let status = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.status.operation_id != operation {
                return None;
            }
            change(&mut inner.status);
            inner.status.sequence += 1;
            inner.status.clone()
        };
        self.emit(status.clone());
        Some(status)
    }
    fn save_locked(&self, inner: &Inner) -> Result<()> {
        private_dir(&self.cache)?;
        let path = self.cache.join("preferences.json");
        regular_file(&path)?;
        let temp = self
            .cache
            .join(format!("preferences-{}.partial", Uuid::new_v4()));
        let saved = Saved {
            schema_version: 1,
            preferences: inner.status.preferences.clone(),
            last_checked_at: inner.status.last_checked_at.clone(),
            pending: inner.pending.clone(),
        };
        let bytes = serde_json::to_vec(&saved)
            .map_err(|_| UpdateError::new("PREFERENCES", "更新偏好无法保存。"))?;
        let result = (|| -> Result<()> {
            let mut file = open_file(&temp, true, true)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }
    fn begin(
        &self,
        phase: &str,
        selected: Option<&Release>,
        automatic_from: Option<&str>,
    ) -> Result<(String, Arc<Token>, UpdateStatus)> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.status.supported {
            return Err(UpdateError::new(
                "UNSUPPORTED",
                "当前平台不支持应用内更新。",
            ));
        }
        if active(&inner.status.phase) {
            return Err(UpdateError::new(
                "BUSY",
                "更新任务正在进行，请等待或先取消。",
            ));
        }
        if automatic_from.is_some_and(|id| {
            inner.status.operation_id != id
                || !inner.status.preferences.automatic_download
                || inner.status.phase != "available"
                || selected.is_some_and(|r| {
                    inner.status.preferences.skipped_release_tag.as_deref() == Some(r.tag.as_str())
                })
        }) {
            return Err(UpdateError::new(
                "STALE",
                "自动下载偏好或更新任务已经变化。",
            ));
        }
        // Selection and the state transition share one lock: a concurrent channel change,
        // check or skip cannot start an operation using an earlier renderer selection.
        if let Some(selected) = selected {
            if inner.status.release.as_ref() != Some(selected)
                || selected.channel != inner.status.preferences.channel
            {
                return Err(UpdateError::new("STALE", "更新版本已经变化，请重新检查。"));
            }
            if compare_release(&inner.status.current, selected)? != "newer" {
                return Err(UpdateError::new("DOWNGRADE", "该版本不是当前应用的更新。"));
            }
            let retryable_install = inner.status.phase == "error"
                && matches!(
                    inner.status.error_code.as_deref(),
                    Some("BACKUP" | "INSTALLER" | "REVALIDATION")
                );
            if phase == "preparing_install"
                && !matches!(inner.status.phase.as_str(), "ready" | "installer_opened")
                && !retryable_install
            {
                return Err(UpdateError::new("NOT_READY", "安装包尚未校验完成。"));
            }
        }
        inner.status.backup = None;
        inner.token = Arc::new(Token::new());
        inner.status.operation_id = Uuid::new_v4().to_string();
        inner.status.phase = phase.into();
        inner.status.last_error = None;
        inner.status.error_code = None;
        inner.status.bytes_per_second = 0;
        inner.status.sequence += 1;
        Ok((
            inner.status.operation_id.clone(),
            inner.token.clone(),
            inner.status.clone(),
        ))
    }
    fn fail(&self, id: &str, error: UpdateError) {
        self.change(id, |s| {
            s.phase = if error.code == "CANCELLED" {
                "cancelled"
            } else {
                "error"
            }
            .into();
            s.last_error = Some(error.message);
            s.error_code = Some(error.code.into());
            s.bytes_per_second = 0;
        });
    }
    fn spawn(
        self: &Arc<Self>,
        id: String,
        task: impl std::future::Future<Output = Result<()>> + Send + 'static,
    ) {
        let engine = self.clone();
        std::thread::spawn(move || {
            let result = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|_| UpdateError::new("RUNTIME", "更新任务无法启动。"))
                .and_then(|runtime| runtime.block_on(task));
            if let Err(error) = result {
                engine.fail(&id, error);
            }
        });
    }
    fn process_lock(&self) -> Result<ProcessLock> {
        private_dir(&self.cache)?;
        let path = self.cache.join("operation.lock");
        let file = match regular_file(&path)? {
            Some(_) => open_file(&path, true, false)?,
            None => match open_file(&path, true, true) {
                Ok(file) => file,
                Err(error) => {
                    if regular_file(&path)?.is_some() {
                        open_file(&path, true, false)?
                    } else {
                        return Err(error);
                    }
                }
            },
        };
        fs2::FileExt::try_lock_exclusive(&file).map_err(|_| {
            UpdateError::new("BUSY", "另一个 OpsDeck 窗口正在检查或更新，请稍后重试。")
        })?;
        Ok(ProcessLock(file))
    }
    fn client(&self) -> Result<Client> {
        let builder = Client::builder();
        // Loopback fixture traffic must not depend on a runner's OS/PAC proxy.
        // Production retains the user's normal system proxy configuration.
        #[cfg(test)]
        let builder = builder.no_proxy();
        builder
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(900))
            .user_agent(concat!(
                "OpsDeck/",
                env!("CARGO_PKG_VERSION"),
                " desktop-updater"
            ))
            .build()
            .map_err(|_| UpdateError::new("NETWORK", "更新网络组件无法初始化。"))
    }
    async fn fetch_catalog(
        &self,
        client: &Client,
        channel: &Channel,
        tag: Option<&str>,
        token: &Token,
    ) -> Result<Option<Release>> {
        token.check()?;
        let suffix = if let Some(tag) = tag {
            tag_parts(tag)?;
            format!("/api/releases/{tag}")
        } else {
            format!("/api/releases/latest?channel={}", channel.as_str())
        };
        let request = client
            .get(format!("{}{suffix}", self.origin))
            .header(header::ACCEPT, "application/json")
            .header(header::ACCEPT_ENCODING, "identity")
            .timeout(Duration::from_secs(20));
        let mut response = tokio::select! { _ = token.wait() => return Err(UpdateError::new("CANCELLED", "已取消更新检查。")), result = request.send() => result.map_err(|_| UpdateError::new("NETWORK", "官网暂时无法连接，请检查网络后重试。"))? };
        if response.status() == StatusCode::NOT_FOUND && tag.is_none() {
            return Ok(None);
        }
        if response.status() != StatusCode::OK {
            return Err(UpdateError::new(
                "HTTP",
                format!(
                    "官网返回 HTTP {}，本次未改变已安装版本。",
                    response.status().as_u16()
                ),
            ));
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_CATALOG as u64)
        {
            return Err(UpdateError::new("CATALOG", "官网版本清单超过大小限制。"));
        }
        let mut bytes = Vec::new();
        loop {
            let chunk = tokio::select! { _ = token.wait() => return Err(UpdateError::new("CANCELLED", "已取消更新检查。")), result = response.chunk() => result.map_err(|_| UpdateError::new("NETWORK", "版本清单未接收完整，请重试。"))? };
            let Some(chunk) = chunk else { break };
            if bytes.len() + chunk.len() > MAX_CATALOG {
                return Err(UpdateError::new("CATALOG", "官网版本清单超过大小限制。"));
            }
            bytes.extend_from_slice(&chunk);
        }
        let status = self.status();
        parse_catalog(&bytes, channel, tag, &status.platform, &status.architecture).map(Some)
    }
    pub fn check(self: &Arc<Self>, manual: bool) -> Result<UpdateStatus> {
        {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !manual && (!inner.status.preferences.automatic_check || active(&inner.status.phase))
            {
                return Ok(inner.status.clone());
            }
            if !manual
                && inner.status.phase != "error"
                && !(inner.pending.is_some() && inner.status.phase == "idle")
                && inner
                    .status
                    .last_checked_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .is_some_and(|date| {
                        (0..CHECK_INTERVAL_SECONDS)
                            .contains(&(Utc::now().timestamp() - date.timestamp()))
                    })
            {
                return Ok(inner.status.clone());
            }
        }
        let operation_lock = self.process_lock()?;
        let (id, token, status) = self.begin("checking", None, None)?;
        self.emit(status.clone());
        let engine = self.clone();
        let task_id = id.clone();
        self.spawn(id, async move {
            let operation_lock = operation_lock;
            let client = engine.client()?;
            let channel = engine.status().preferences.channel;
            let release = engine
                .fetch_catalog(&client, &channel, None, &token)
                .await?;
            token.check()?;
            let comparison = release
                .as_ref()
                .map(|r| compare_release(&engine.status().current, r))
                .transpose()?
                .unwrap_or("no_release");
            let mut ready = false;
            let mut partial = 0;
            if let Some(target) = release.as_ref().filter(|_| comparison == "newer") {
                let (part, complete) = engine.paths(target)?;
                if regular_file(&complete)?.is_some() {
                    engine.change(&task_id, |s| s.phase = "verifying".into());
                    ready = verify_file(&complete, &target.package, &token).is_ok();
                    token.check()?;
                }
                partial = regular_file(&part)?.unwrap_or(0).min(target.package.size);
            }
            let (updated, automatic_download) = {
                let mut inner = engine.inner.lock().unwrap_or_else(|e| e.into_inner());
                token.check()?;
                if inner.status.operation_id != task_id {
                    return Ok(());
                }
                let skipped = !manual
                    && release.as_ref().is_some_and(|r| {
                        inner.status.preferences.skipped_release_tag.as_deref()
                            == Some(r.tag.as_str())
                    });
                inner.status.phase = if comparison == "newer" && !skipped {
                    if ready {
                        "ready"
                    } else {
                        "available"
                    }
                } else {
                    "current"
                }
                .into();
                inner.status.last_checked_at = Some(Utc::now().to_rfc3339());
                inner.status.comparison = Some(comparison.into());
                inner.status.total_bytes = release.as_ref().map(|r| r.package.size);
                inner.status.downloaded_bytes = if ready {
                    release.as_ref().unwrap().package.size
                } else {
                    partial
                };
                inner.status.release = release;
                inner.pending = if ready || partial > 0 {
                    inner.status.release.as_ref().map(|r| Pending {
                        tag: r.tag.clone(),
                        channel: r.channel.clone(),
                    })
                } else {
                    None
                };
                inner.status.sequence += 1;
                engine.save_locked(&inner)?;
                // status() also reads this mutex. Release the file lock before
                // making a terminal state visible to either polling or events.
                drop(operation_lock);
                (
                    inner.status.clone(),
                    comparison == "newer"
                        && !skipped
                        && !ready
                        && inner.status.preferences.automatic_download
                        && inner.status.release.as_ref().is_some_and(|r| {
                            inner.status.preferences.skipped_release_tag.as_deref()
                                != Some(r.tag.as_str())
                        }),
                )
            };
            engine.emit(updated.clone());
            if automatic_download {
                if let Some(release) = updated.release {
                    if let Err(error) = engine.download_internal(&release.tag, Some(&task_id)) {
                        // A skip, preference change or newer task supersedes this automatic intent.
                        if !matches!(error.code, "STALE" | "BUSY") {
                            return Err(error);
                        }
                    }
                }
            }
            Ok(())
        });
        Ok(status)
    }
    pub fn configure(&self, input: PreferenceInput) -> Result<UpdateStatus> {
        let _operation_lock = self.process_lock()?;
        let status = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if active(&inner.status.phase) {
                return Err(UpdateError::new(
                    "BUSY",
                    "请等待更新任务结束后再修改更新偏好。",
                ));
            }
            if inner.status.preferences.channel != input.channel {
                inner.status.release = None;
                inner.pending = None;
                inner.status.phase = "idle".into();
                inner.status.comparison = None;
                inner.status.last_checked_at = None;
                inner.status.downloaded_bytes = 0;
                inner.status.total_bytes = None;
                inner.status.preferences.skipped_release_tag = None;
            }
            inner.status.preferences.automatic_check = input.automatic_check;
            inner.status.preferences.automatic_download = input.automatic_download;
            inner.status.preferences.channel = input.channel;
            inner.status.sequence += 1;
            self.save_locked(&inner)?;
            drop(_operation_lock);
            inner.status.clone()
        };
        self.emit(status.clone());
        Ok(status)
    }
    pub fn skip(&self, tag: Option<String>) -> Result<UpdateStatus> {
        let _operation_lock = self.process_lock()?;
        let status = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if active(&inner.status.phase) {
                return Err(UpdateError::new("BUSY", "请先结束当前更新任务。"));
            }
            if tag
                .as_deref()
                .is_some_and(|t| inner.status.release.as_ref().map(|r| r.tag.as_str()) != Some(t))
            {
                return Err(UpdateError::new("STALE", "更新版本已经变化，请重新检查。"));
            }
            if tag.is_some() && inner.status.phase == "available" {
                inner.status.phase = "current".into();
            } else if tag.is_none()
                && inner.status.phase == "current"
                && inner.status.comparison.as_deref() == Some("newer")
            {
                inner.status.phase = "available".into();
            }
            inner.status.preferences.skipped_release_tag = tag;
            inner.status.sequence += 1;
            self.save_locked(&inner)?;
            drop(_operation_lock);
            inner.status.clone()
        };
        self.emit(status.clone());
        Ok(status)
    }
    pub fn cancel(&self, operation_id: &str) -> Result<UpdateStatus> {
        let status = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.status.operation_id != operation_id {
                return Err(UpdateError::new("STALE", "该下载任务已经结束或已被替换。"));
            }
            if !matches!(
                inner.status.phase.as_str(),
                "checking" | "downloading" | "verifying" | "cancelling"
            ) {
                return Ok(inner.status.clone());
            }
            inner.token.cancel();
            inner.status.phase = "cancelling".into();
            inner.status.sequence += 1;
            inner.status.clone()
        };
        self.emit(status.clone());
        Ok(status)
    }
    fn selected(&self, tag: &str) -> Result<Release> {
        let status = self.status();
        let release = status
            .release
            .filter(|r| r.tag == tag && r.channel == status.preferences.channel)
            .ok_or_else(|| UpdateError::new("STALE", "请先检查更新，再选择当前渠道的版本。"))?;
        if compare_release(&status.current, &release)? != "newer" {
            return Err(UpdateError::new(
                "DOWNGRADE",
                "该版本不是当前应用的更新，不会降级安装。",
            ));
        }
        Ok(release)
    }
    fn paths(&self, release: &Release) -> Result<(PathBuf, PathBuf)> {
        if !hex(&release.package.sha256, 64)
            || release.package.name != asset_name(&release.version, &release.package)?
        {
            return Err(UpdateError::new("CATALOG", "缓存身份不合法。"));
        }
        private_dir(&self.cache)?;
        let packages = self.cache.join("packages");
        private_dir(&packages)?;
        let dir = packages.join(&release.package.sha256);
        private_dir(&dir)?;
        Ok((
            dir.join(format!("{}.part", release.package.name)),
            dir.join(&release.package.name),
        ))
    }
    async fn refresh_selected(
        &self,
        client: &Client,
        selected: &Release,
        token: &Token,
    ) -> Result<Release> {
        let fresh = self
            .fetch_catalog(client, &selected.channel, Some(&selected.tag), token)
            .await?
            .ok_or_else(|| UpdateError::new("CATALOG", "指定版本已不可用。"))?;
        if fresh.package != selected.package
            || fresh.source_commit != selected.source_commit
            || fresh.version != selected.version
        {
            return Err(UpdateError::new(
                "IDENTITY",
                "该发行版本的身份发生变化，请重新检查；缓存未用于安装。",
            ));
        }
        Ok(fresh)
    }
    pub fn download(self: &Arc<Self>, tag: &str) -> Result<UpdateStatus> {
        self.download_internal(tag, None)
    }
    fn download_internal(
        self: &Arc<Self>,
        tag: &str,
        automatic_from: Option<&str>,
    ) -> Result<UpdateStatus> {
        let operation_lock = self.process_lock()?;
        let selected = self.selected(tag)?;
        let (id, token, status) = self.begin("downloading", Some(&selected), automatic_from)?;
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.pending = Some(Pending {
                tag: selected.tag.clone(),
                channel: selected.channel.clone(),
            });
            if let Err(error) = self.save_locked(&inner) {
                drop(inner);
                drop(operation_lock);
                self.fail(&id, error.clone());
                return Err(error);
            }
        }
        self.emit(status.clone());
        let engine = self.clone();
        let task_id = id.clone();
        self.spawn(id, async move {
            let _operation_lock = operation_lock;
            let client = engine.client()?;
            let release = engine.refresh_selected(&client, &selected, &token).await?;
            engine.transfer(&client, &task_id, &release, &token).await?;
            drop(_operation_lock);
            engine.finish_ready(&task_id, &token, release.package.size)
        });
        Ok(status)
    }
    fn finish_ready(&self, id: &str, token: &Token, size: u64) -> Result<()> {
        let status = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            token.check()?;
            if inner.status.operation_id != id {
                return Err(UpdateError::new("STALE", "更新任务已被替换。"));
            }
            inner.status.phase = "ready".into();
            inner.status.downloaded_bytes = size;
            inner.status.bytes_per_second = 0;
            inner.status.sequence += 1;
            inner.status.clone()
        };
        self.emit(status);
        Ok(())
    }
    async fn transfer(
        &self,
        client: &Client,
        id: &str,
        release: &Release,
        token: &Token,
    ) -> Result<()> {
        let package = &release.package;
        let (part, complete) = self.paths(release)?;
        token.check()?;
        if regular_file(&complete)?.is_some() {
            if verify_file(&complete, package, token).is_ok() {
                return Ok(());
            }
            token.check()?;
            fs::remove_file(&complete)?;
        }
        let prior = regular_file(&part)?;
        let mut file = open_file(&part, true, prior.is_none())?;
        let mut offset = prior.unwrap_or(0);
        if offset > package.size {
            file.set_len(0)?;
            offset = 0;
        }
        if offset == package.size {
            if verify_file(&part, package, token).is_ok() {
                token.check()?;
                file.sync_all()?;
                drop(file);
                fs::rename(&part, &complete)?;
                return Ok(());
            }
            token.check()?;
            file.set_len(0)?;
            offset = 0;
        }
        let etag = format!("\"sha256-{}\"", package.sha256);
        let mut request = client
            .get(format!(
                "{}/downloads/{}/{}",
                self.origin, release.tag, package.name
            ))
            .header(header::ACCEPT_ENCODING, "identity");
        if offset > 0 {
            request = request
                .header(header::RANGE, format!("bytes={offset}-"))
                .header(header::IF_RANGE, &etag);
        }
        let mut response = tokio::select! { _ = token.wait() => return token.check(), result = request.send() => result.map_err(|_| UpdateError::new("NETWORK", "下载连接失败；已下载部分将保留，重试可继续。"))? };
        if response
            .headers()
            .get(header::ETAG)
            .and_then(|s| s.to_str().ok())
            != Some(etag.as_str())
            || response
                .headers()
                .get(header::CONTENT_ENCODING)
                .is_some_and(|v| v != "identity")
        {
            return Err(UpdateError::new(
                "IDENTITY",
                "下载响应的文件标识不匹配，未接收安装包。",
            ));
        }
        let expected_body;
        if response.status() == StatusCode::OK {
            expected_body = package.size;
            if offset > 0 {
                file.set_len(0)?;
                offset = 0;
            }
        } else if response.status() == StatusCode::PARTIAL_CONTENT && offset > 0 {
            let expected_range = format!("bytes {offset}-{}/{}", package.size - 1, package.size);
            if response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                != Some(expected_range.as_str())
            {
                return Err(UpdateError::new(
                    "RANGE",
                    "续传范围不正确，请重试检查更新。",
                ));
            }
            expected_body = package.size - offset;
        } else {
            return Err(UpdateError::new(
                "HTTP",
                format!(
                    "下载服务器返回 HTTP {}，已保留可重试的下载。",
                    response.status().as_u16()
                ),
            ));
        }
        if response.content_length() != Some(expected_body) {
            return Err(UpdateError::new("SIZE", "下载响应长度与发布清单不符。"));
        }
        let mut hash = Sha256::new();
        let mut buffer = [0_u8; 65536];
        file.seek(SeekFrom::Start(0))?;
        let mut remaining = offset;
        while remaining > 0 {
            token.check()?;
            let n = file.read(&mut buffer[..remaining.min(65536) as usize])?;
            if n == 0 {
                return Err(UpdateError::new("SIZE", "续传文件在读取时发生变化。"));
            }
            hash.update(&buffer[..n]);
            remaining -= n as u64;
        }
        file.seek(SeekFrom::Start(offset))?;
        let started = Instant::now();
        let mut last = Instant::now();
        let mut downloaded = offset;
        self.change(id, |s| {
            s.downloaded_bytes = offset;
            s.total_bytes = Some(package.size);
        });
        loop {
            let chunk = tokio::select! { _ = token.wait() => { file.sync_all()?; return token.check(); }, result = response.chunk() => result.map_err(|_| UpdateError::new("NETWORK", "下载连接中断，已下载部分保留；可重试续传。"))? };
            let Some(chunk) = chunk else { break };
            token.check()?;
            if downloaded + chunk.len() as u64 > package.size {
                file.set_len(0)?;
                return Err(UpdateError::new("SIZE", "下载超过声明长度，已拒绝文件。"));
            }
            file.write_all(&chunk)?;
            hash.update(&chunk);
            downloaded += chunk.len() as u64;
            if last.elapsed() >= Duration::from_millis(200) || downloaded == package.size {
                self.change(id, |s| {
                    s.downloaded_bytes = downloaded;
                    s.bytes_per_second = ((downloaded - offset) as f64
                        / started.elapsed().as_secs_f64().max(0.1))
                        as u64;
                });
                last = Instant::now();
            }
        }
        token.check()?;
        self.change(id, |s| {
            s.phase = "verifying".into();
            s.bytes_per_second = 0;
        });
        if downloaded != package.size {
            return Err(UpdateError::new("SIZE", "安装包未下载完整，可重试续传。"));
        }
        if format!("{:x}", hash.finalize()) != package.sha256 {
            file.set_len(0)?;
            return Err(UpdateError::new(
                "CHECKSUM",
                "安装包 SHA-256 校验失败，已清除损坏部分；请重新下载。",
            ));
        }
        token.check()?;
        file.sync_all()?;
        drop(file);
        regular_file(&complete)?;
        fs::rename(&part, &complete)?;
        Ok(())
    }
    pub fn install(
        self: &Arc<Self>,
        tag: &str,
        workspace: &str,
        revision: i64,
        confirmed: bool,
        action: FileAction,
    ) -> Result<UpdateStatus> {
        if !confirmed
            || !matches!(workspace, "main" | "demo")
            || !(0..9_007_199_254_740_991).contains(&revision)
        {
            return Err(UpdateError::new(
                "CONFIRMATION",
                "请确认保存和备份提示后再打开安装器。",
            ));
        }
        let operation_lock = self.process_lock()?;
        let selected = self.selected(tag)?;
        let (id, token, status) = self.begin("preparing_install", Some(&selected), None)?;
        self.emit(status.clone());
        let engine = self.clone();
        let task_id = id.clone();
        let workspace = workspace.to_string();
        self.spawn(id, async move {
            let _operation_lock = operation_lock;
            let client = engine.client()?;
            let release = engine
                .refresh_selected(&client, &selected, &token)
                .await
                .map_err(|e| UpdateError::new("REVALIDATION", e.message))?;
            let (_, path) = engine.paths(&release)?;
            verify_file(&path, &release.package, &token)?;
            let backup = update_backup::create_update_backup(
                &engine.data_root,
                &workspace,
                revision,
                &release.tag,
            )
            .map_err(|e| UpdateError::new("BACKUP", e))?;
            engine.change(&task_id, |s| s.backup = Some(backup));
            verify_file(&path, &release.package, &token)?;
            let source = format!(
                "{OFFICIAL_ORIGIN}/downloads/{}/{}",
                release.tag, release.package.name
            );
            action(&path, &source).map_err(|e| {
                UpdateError::new(
                    "INSTALLER",
                    format!("安装包已校验并保留，系统未能打开：{e}"),
                )
            })?;
            drop(_operation_lock);
            engine.change(&task_id, |s| {
                s.phase = "installer_opened".into();
                s.bytes_per_second = 0;
            });
            Ok(())
        });
        Ok(status)
    }
    pub fn reveal(&self, tag: &str, action: FileAction) -> Result<UpdateStatus> {
        let _operation_lock = self.process_lock()?;
        let selected = self.selected(tag)?;
        let status = self.status();
        if !matches!(
            status.phase.as_str(),
            "ready" | "installer_opened" | "error"
        ) {
            return Err(UpdateError::new("NOT_READY", "安装包尚未下载完成。"));
        }
        let (_, path) = self.paths(&selected)?;
        verify_file(&path, &selected.package, &Token::new())?;
        let source = format!(
            "{OFFICIAL_ORIGIN}/downloads/{}/{}",
            selected.tag, selected.package.name
        );
        action(&path, &source)
            .map_err(|e| UpdateError::new("FILESYSTEM", format!("下载目录未能打开：{e}")))?;
        Ok(status)
    }
}

#[cfg(test)]
#[path = "update_engine_tests.rs"]
mod tests;
