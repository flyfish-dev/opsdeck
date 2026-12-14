//! Private, durable file export shared by financial backups and recovery keys.
//! A successful return means the file contents have been flushed before the
//! atomic name change. Unix also flushes the containing directory. Windows
//! requests a write-through move and keeps the user-selected directory's ACLs.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

struct TemporaryExport(PathBuf);
impl Drop for TemporaryExport {
    fn drop(&mut self) {
        // Only the unique staging path is removed, never an existing export.
        let _ = fs::remove_file(&self.0);
    }
}

pub fn write_export(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target.parent().ok_or("保存路径没有父目录。")?;
    if !parent.is_dir() {
        return Err("保存目录不存在。".into());
    }
    let staging = parent.join(format!(".indiebiz-export-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&staging)
        .map_err(|e| format!("无法创建私有导出文件：{e}"))?;
    let cleanup = TemporaryExport(staging.clone());
    let result = (|| {
        file.write_all(bytes)
            .map_err(|e| format!("导出内容未能完整保存：{e}"))?;
        file.sync_all()
            .map_err(|e| format!("导出内容尚未确认落盘：{e}"))?;
        drop(file);
        publish_staging(&staging, target)
            .map_err(|e| format!("保存未完成，请选择新文件名：{e}"))?;
        #[cfg(unix)]
        sync_directory(parent)
            .map_err(|e| format!("文件已写入，但目录尚未确认落盘，请重试并核对保存文件：{e}"))?;
        Ok(())
    })();
    drop(cleanup);
    result
}

#[cfg(unix)]
fn sync_directory(parent: &Path) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let directory = fs::File::open(parent)?;
    // Rust's Apple File::sync_all uses F_FULLFSYNC, which is for regular files.
    // Use the actual POSIX directory fsync and propagate unsupported/error cases.
    loop {
        // SAFETY: directory owns a valid descriptor for this entire call.
        if unsafe { libc::fsync(directory.as_raw_fd()) } == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(not(windows))]
fn publish_staging(staging: &Path, target: &Path) -> std::io::Result<()> {
    fs::rename(staging, target)
}

#[cfg(windows)]
fn publish_staging(staging: &Path, target: &Path) -> std::io::Result<()> {
    use std::{
        io::{Error, ErrorKind},
        os::windows::ffi::OsStrExt,
    };
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, replacement: *const u16, flags: u32) -> i32;
    }
    fn wide(path: &Path) -> std::io::Result<Vec<u16>> {
        let mut value = path.as_os_str().encode_wide().collect::<Vec<_>>();
        if value.contains(&0) {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                "Export path contains a null character",
            ));
        }
        value.push(0);
        Ok(value)
    }
    // Canonicalizing the existing parent retains Unicode and the Windows
    // extended-length path prefix without requiring the destination to exist.
    let from = wide(&staging.canonicalize()?)?;
    let parent = target
        .parent()
        .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "Export parent missing"))?
        .canonicalize()?;
    let name = target
        .file_name()
        .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "Export filename missing"))?;
    let to = wide(&parent.join(name))?;
    const REPLACE_EXISTING: u32 = 0x1;
    const WRITE_THROUGH: u32 = 0x8;
    // Staging and destination are in the same directory; COPY_ALLOWED is never
    // enabled. The closed file was flushed before this synchronous move.
    // SAFETY: both buffers are valid, null-terminated UTF-16 for this call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), REPLACE_EXISTING | WRITE_THROUGH) } == 0 {
        Err(Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("opsdeck-private-export-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn names(&self) -> Vec<String> {
            let mut entries = fs::read_dir(&self.0)
                .unwrap()
                .map(|item| item.unwrap().file_name().to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            entries.sort();
            entries
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn recovery_export_is_complete_and_private_without_staging_leftovers() {
        let fixture = Fixture::new();
        let target = fixture.0.join("恢复密钥.txt");
        let bytes = b"synthetic recovery information - no real credential";
        write_export(&target, bytes).unwrap();
        assert_eq!(fs::read(&target).unwrap(), bytes);
        assert_eq!(fixture.names(), vec!["恢复密钥.txt"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&target).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn replacing_a_previous_export_does_not_inherit_its_broad_permissions() {
        let fixture = Fixture::new();
        let target = fixture.0.join("recovery.txt");
        fs::write(&target, b"previous synthetic export").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
        }
        write_export(&target, b"replacement synthetic export").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"replacement synthetic export");
        assert_eq!(fixture.names(), vec!["recovery.txt"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&target).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn failed_publish_retains_existing_data_and_removes_private_staging() {
        let fixture = Fixture::new();
        let target = fixture.0.join("existing");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("keep.txt"), b"existing user data").unwrap();
        assert!(write_export(&target, b"new synthetic data").is_err());
        assert_eq!(
            fs::read(target.join("keep.txt")).unwrap(),
            b"existing user data"
        );
        assert_eq!(fixture.names(), vec!["existing"]);
    }

    #[test]
    fn a_missing_parent_is_not_reported_as_a_saved_recovery_key() {
        let fixture = Fixture::new();
        assert!(write_export(&fixture.0.join("missing/recovery.txt"), b"fixture").is_err());
        assert!(fixture.names().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn replacing_a_symlink_does_not_write_into_its_target() {
        let fixture = Fixture::new();
        let original = fixture.0.join("original.txt");
        fs::write(&original, b"untouched original").unwrap();
        let target = fixture.0.join("recovery.txt");
        std::os::unix::fs::symlink(&original, &target).unwrap();
        write_export(&target, b"private synthetic recovery").unwrap();
        assert_eq!(fs::read(&original).unwrap(), b"untouched original");
        assert!(!fs::symlink_metadata(&target).unwrap().is_symlink());
        assert_eq!(fs::read(&target).unwrap(), b"private synthetic recovery");
    }
}
