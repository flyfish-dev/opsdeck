//! Explicit handoff of an already verified, backed-up update to the operating system.
//!
//! The caller must hold the updater's process/file lock, keep the package in its private
//! cache, and verify its bytes against the freshly fetched official catalog immediately
//! before this call. This module adds download provenance; it does not verify a publisher
//! signature and never reports installation completion. It never removes the package.
//!
//! Windows: Zone.Identifier (Internet zone) + ShellExecuteW, without cmd.exe or arguments.
//! macOS: the public CFURL quarantine API (only this DMG) + /usr/bin/open, with exit check.
//! Linux: no execution; the caller may reveal the containing folder instead.

use std::path::Path;
#[cfg(any(target_os = "windows", target_os = "macos", test))]
use std::{fs, path::Component};

#[cfg(any(target_os = "windows", target_os = "macos", test))]
const DOWNLOAD_PREFIX: &str = "https://opsdeck.flyfish.group/downloads/";
#[cfg(any(target_os = "windows", target_os = "macos", test))]
const ORIGIN_PAGE: &str = "https://opsdeck.flyfish.group/download";

#[cfg(any(target_os = "windows", target_os = "macos", test))]
#[derive(Clone, Copy)]
enum InstallerPlatform {
    #[cfg(any(target_os = "windows", test))]
    Windows,
    #[cfg(any(target_os = "macos", test))]
    Macos,
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn canonical_number(value: &str, max_digits: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_digits
        && value.bytes().all(|b| b.is_ascii_digit())
        && (value == "0" || !value.starts_with('0'))
        && value.parse::<u64>().is_ok()
}

/// A deliberately narrow grammar, not a permissive URL parser: no redirects, encoded
/// path components, credentials, extra port, query, fragment, or alternate host.
#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn validate_source(
    path: &Path,
    source_url: &str,
    platform: InstallerPlatform,
) -> Result<(), String> {
    if !path.is_absolute()
        || path.components().any(|c| match c {
            Component::ParentDir | Component::CurDir => true,
            Component::Normal(value) => value.to_str().map_or(true, |s| {
                s.chars().any(|c| c.is_control() || c == ':' || c == '\\')
            }),
            _ => false,
        })
    {
        return Err("安装包必须位于无路径跳转的绝对本地路径。".into());
    }
    #[cfg(windows)]
    if path.components().any(|c| matches!(c, Component::Prefix(prefix)
        if !matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))) {
        return Err("安装包必须位于本地磁盘，不能使用网络或设备路径。".into());
    }
    let suffix = source_url
        .strip_prefix(DOWNLOAD_PREFIX)
        .ok_or("安装包来源必须是 OpsDeck 固定官网。")?;
    let (tag, name) = suffix
        .split_once('/')
        .ok_or("安装包来源缺少版本或文件名。")?;
    let version = tag
        .strip_prefix('v')
        .ok_or("安装包来源的版本标签不正确。")?;
    let base = if let Some((base, build)) = version.split_once("-preview.") {
        if !canonical_number(build, 20) || build == "0" {
            return Err("安装包来源的预发布批次不正确。".into());
        }
        base
    } else {
        version
    };
    let parts: Vec<_> = base.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|v| !canonical_number(v, 8)) {
        return Err("安装包来源的版本号不正确。".into());
    }
    let valid_name = ["x64", "arm64"].iter().any(|arch| match platform {
        #[cfg(any(target_os = "windows", test))]
        InstallerPlatform::Windows => name == format!("OpsDeck_{base}_windows_{arch}_setup.exe"),
        #[cfg(any(target_os = "macos", test))]
        InstallerPlatform::Macos => name == format!("OpsDeck_{base}_macos_{arch}_dmg.dmg"),
    });
    if !valid_name || path.file_name().and_then(|v| v.to_str()) != Some(name) {
        return Err("安装包路径与官网的本平台安装包名称不一致。".into());
    }
    Ok(())
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn ensure_regular_installer(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|e| format!("无法读取安装包；已下载文件不会被删除：{e}"))?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() == 0 {
        return Err("安装包不是非空的普通文件，不能启动。".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err("安装包存在其他硬链接，不能启动。".into());
        }
    }
    // Also reject parent symlinks/reparse points. The engine supplies its canonical
    // private cache path; this prevents a handoff caller from broadening that boundary.
    for ancestor in path.ancestors().skip(1) {
        let metadata =
            fs::symlink_metadata(ancestor).map_err(|e| format!("无法核验安装包目录：{e}"))?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err("安装包目录不能经过符号链接。".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err("安装包目录不能经过重解析点。".into());
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("安装包不能是重解析点。".into());
        }
    }
    Ok(())
}

/// Mark the package's Internet origin and ask the OS to open it. Success means only
/// that the OS accepted the handoff; the user may still decline its security prompts.
pub fn open_installer(path: &Path, source_url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        validate_source(path, source_url, InstallerPlatform::Windows)?;
        ensure_regular_installer(path)?;
        windows::open(path, source_url)
    }
    #[cfg(target_os = "macos")]
    {
        validate_source(path, source_url, InstallerPlatform::Macos)?;
        ensure_regular_installer(path)?;
        macos::open(path, source_url)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (path, source_url);
        Err("此平台仅支持打开更新包所在文件夹，不会自动执行安装包。".into())
    }
}

// Existing restrictive or ambiguous metadata must not be downgraded to Internet zone.
// The updater normally owns a fresh file, but a retry may encounter an existing mark.
#[cfg(any(windows, test))]
fn retained_zone(existing: Option<&[u8]>) -> u8 {
    let Some(bytes) = existing else { return 3 };
    if bytes.len() > 16 * 1024 {
        return 4;
    }
    let Ok(mark) = std::str::from_utf8(bytes) else {
        return 4;
    };
    let mut lines = mark.lines();
    if lines.next() != Some("[ZoneTransfer]") {
        return 4;
    }
    let mut zone = None;
    for line in lines {
        let Some((key, value)) = line.split_once('=') else {
            return 4;
        };
        match key {
            "ZoneId" if zone.is_none() && matches!(value, "0" | "1" | "2" | "3" | "4") => {
                zone = value.parse::<u8>().ok();
            }
            "HostUrl" | "ReferrerUrl" if !value.chars().any(char::is_control) => {}
            _ => return 4,
        }
    }
    zone.map_or(4, |zone| zone.max(3))
}

#[cfg(any(windows, test))]
fn zone_identifier(source_url: &str, zone: u8) -> String {
    format!(
        "[ZoneTransfer]\r\nZoneId={zone}\r\nReferrerUrl={ORIGIN_PAGE}\r\nHostUrl={source_url}\r\n"
    )
}

#[cfg(target_os = "windows")]
mod windows {
    use super::*;
    use std::{
        ffi::c_void,
        fs::OpenOptions,
        io::{Read, Seek, SeekFrom, Write},
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt},
        ptr,
    };

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> *mut c_void;
    }
    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, flags: u32) -> i32;
        fn CoUninitialize();
    }
    struct ComApartment;
    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe {
                CoUninitialize();
            }
        }
    }

    pub(super) fn mark_origin(path: &Path, source_url: &str) -> Result<(), String> {
        // Only the alternate stream is written; the verified executable bytes stay intact.
        let mut stream = path.as_os_str().to_os_string();
        stream.push(":Zone.Identifier");
        let mut existing = Vec::new();
        let zone = match OpenOptions::new()
            .read(true)
            .custom_flags(0x0020_0000)
            .open(&stream)
        {
            Ok(file) => {
                file.take(16 * 1024 + 1)
                    .read_to_end(&mut existing)
                    .map_err(|e| format!("无法读取 Windows 下载来源标记；安装包已保留：{e}"))?;
                retained_zone(Some(&existing))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => retained_zone(None),
            Err(e) => return Err(format!("无法读取 Windows 下载来源标记；安装包已保留：{e}")),
        };
        let mark = zone_identifier(source_url, zone);
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .custom_flags(0x0020_0000)
            .open(&stream)
            .map_err(|e| format!("无法写入 Windows 下载来源标记；不会启动，安装包已保留：{e}"))?;
        file.write_all(mark.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("无法保存 Windows 下载来源标记；不会启动，安装包已保留：{e}"))?;
        file.seek(SeekFrom::Start(0))
            .map_err(|e| format!("无法核验 Windows 下载来源标记：{e}"))?;
        let mut actual = Vec::new();
        file.take(16 * 1024 + 1)
            .read_to_end(&mut actual)
            .map_err(|e| format!("无法核验 Windows 下载来源标记：{e}"))?;
        if actual != mark.as_bytes() {
            return Err("Windows 下载来源标记核验失败；不会启动，安装包已保留。".into());
        }
        Ok(())
    }

    pub(super) fn open(path: &Path, source_url: &str) -> Result<(), String> {
        // Rust canonicalize produces a verbatim \\?\ drive path. Shell APIs can have
        // different path rules from file I/O, so pass a regular drive path only after
        // proving that it resolves to the same file. Never turn a UNC/device path into
        // an executable command or silently change a trailing-dot/space target.
        let text = path.to_str().ok_or("Windows 安装包路径不是有效文本。")?;
        let shell_path = Path::new(text.strip_prefix(r"\\?\").unwrap_or(text));
        if fs::canonicalize(shell_path).map_err(|e| format!("Windows 无法解析安装包路径：{e}"))?
            != fs::canonicalize(path).map_err(|e| format!("Windows 无法核验安装包路径：{e}"))?
        {
            return Err("Windows 系统打开路径与已核验的安装包不一致；安装包已保留。".into());
        }
        mark_origin(path, source_url)?;
        ensure_regular_installer(path)?;
        let result = unsafe { CoInitializeEx(ptr::null_mut(), 0x2 | 0x4) };
        if result < 0 {
            return Err(format!(
                "Windows 安装交接初始化失败（HRESULT {result:#x}）；安装包已保留。"
            ));
        }
        let _com = ComApartment;
        let file: Vec<u16> = shell_path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let operation: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
        // ShellExecute's native API lets Windows apply its normal security handling.
        // No command interpreter, parameters, runas verb, or silent install switches.
        let code = unsafe {
            ShellExecuteW(
                ptr::null_mut(),
                operation.as_ptr(),
                file.as_ptr(),
                ptr::null(),
                ptr::null(),
                1,
            )
        } as isize;
        if code <= 32 {
            return Err(format!(
                "Windows 未接受安装器启动（错误码 {code}）；安装包和备份已保留。"
            ));
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::{
        ffi::{c_char, c_void, CString},
        os::unix::ffi::OsStrExt,
        ptr,
    };

    const QUARANTINE_ATTRIBUTE: &[u8] = b"com.apple.quarantine\0";
    // This is explicitly OpsDeck provenance, not an Apple trust/signature attribute.
    // Modern macOS no longer persists all URL fields in its quarantine dictionary.
    const ORIGIN_ATTRIBUTE: &[u8] = b"com.wybaby168.indiebiz.download-origin\0";
    const XATTR_NOFOLLOW: i32 = 0x0001;
    const MAX_ATTRIBUTE_BYTES: usize = 16 * 1024;

    extern "C" {
        fn getxattr(
            path: *const c_char,
            name: *const c_char,
            value: *mut c_void,
            size: usize,
            position: u32,
            options: i32,
        ) -> isize;
        fn setxattr(
            path: *const c_char,
            name: *const c_char,
            value: *const c_void,
            size: usize,
            position: u32,
            options: i32,
        ) -> i32;
    }

    type CfRef = *const c_void;
    type Retain = unsafe extern "C" fn(CfRef, CfRef) -> CfRef;
    type Release = unsafe extern "C" fn(CfRef, CfRef);
    type Describe = unsafe extern "C" fn(CfRef) -> CfRef;
    type Equal = unsafe extern "C" fn(CfRef, CfRef) -> u8;
    #[repr(C)]
    struct KeyCallbacks {
        version: isize,
        retain: Option<Retain>,
        release: Option<Release>,
        describe: Option<Describe>,
        equal: Option<Equal>,
        hash: Option<unsafe extern "C" fn(CfRef) -> usize>,
    }
    #[repr(C)]
    struct ValueCallbacks {
        version: isize,
        retain: Option<Retain>,
        release: Option<Release>,
        describe: Option<Describe>,
        equal: Option<Equal>,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFURLQuarantinePropertiesKey: CfRef;
        static kCFTypeDictionaryKeyCallBacks: KeyCallbacks;
        static kCFTypeDictionaryValueCallBacks: ValueCallbacks;
        fn CFRelease(value: CfRef);
        fn CFGetTypeID(value: CfRef) -> usize;
        fn CFEqual(a: CfRef, b: CfRef) -> u8;
        fn CFStringCreateWithBytes(
            allocator: CfRef,
            bytes: *const u8,
            length: isize,
            encoding: u32,
            external: u8,
        ) -> CfRef;
        fn CFURLCreateFromFileSystemRepresentation(
            allocator: CfRef,
            bytes: *const u8,
            length: isize,
            is_directory: u8,
        ) -> CfRef;
        fn CFURLSetResourcePropertyForKey(
            url: CfRef,
            key: CfRef,
            value: CfRef,
            error: *mut CfRef,
        ) -> u8;
        fn CFURLCopyResourcePropertyForKey(
            url: CfRef,
            key: CfRef,
            value: *mut CfRef,
            error: *mut CfRef,
        ) -> u8;
        fn CFURLClearResourcePropertyCache(url: CfRef);
        fn CFDictionaryCreate(
            allocator: CfRef,
            keys: *const CfRef,
            values: *const CfRef,
            count: isize,
            key_callbacks: *const KeyCallbacks,
            value_callbacks: *const ValueCallbacks,
        ) -> CfRef;
        fn CFDictionaryGetTypeID() -> usize;
        fn CFDictionaryGetValue(dictionary: CfRef, key: CfRef) -> CfRef;
        fn CFAbsoluteTimeGetCurrent() -> f64;
        fn CFDateCreate(allocator: CfRef, time: f64) -> CfRef;
        fn CFDateGetTypeID() -> usize;
        fn CFDateGetAbsoluteTime(date: CfRef) -> f64;
        fn CFErrorGetCode(error: CfRef) -> isize;
    }
    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        static kLSQuarantineAgentBundleIdentifierKey: CfRef;
        static kLSQuarantineAgentNameKey: CfRef;
        static kLSQuarantineTimeStampKey: CfRef;
        static kLSQuarantineTypeKey: CfRef;
        static kLSQuarantineDataURLKey: CfRef;
        static kLSQuarantineOriginURLKey: CfRef;
        static kLSQuarantineTypeWebDownload: CfRef;
    }
    struct Cf(CfRef);
    impl Cf {
        fn new(value: CfRef) -> Result<Self, String> {
            if value.is_null() {
                Err("macOS 无法创建下载来源属性；安装包已保留。".into())
            } else {
                Ok(Self(value))
            }
        }
    }
    impl Drop for Cf {
        fn drop(&mut self) {
            unsafe {
                CFRelease(self.0);
            }
        }
    }
    fn string(value: &str) -> Result<Cf, String> {
        Cf::new(unsafe {
            CFStringCreateWithBytes(
                ptr::null(),
                value.as_ptr(),
                value.len() as isize,
                0x0800_0100,
                0,
            )
        })
    }
    fn file_url(path: &Path) -> Result<Cf, String> {
        let value = path.as_os_str().as_bytes();
        Cf::new(unsafe {
            CFURLCreateFromFileSystemRepresentation(
                ptr::null(),
                value.as_ptr(),
                value.len() as isize,
                0,
            )
        })
    }
    fn failure(error: CfRef, action: &str) -> String {
        let code = if error.is_null() {
            None
        } else {
            let error = Cf(error);
            Some(unsafe { CFErrorGetCode(error.0) })
        };
        format!("macOS 下载来源隔离属性{action}失败（系统代码 {code:?}）；不会启动，安装包已保留。")
    }

    fn attribute(path: &CString, name: &[u8]) -> Result<Vec<u8>, String> {
        // Public getxattr API, no shell and no symlink following. A fresh read of the
        // real attribute is independent of CFURL's in-memory resource-property cache.
        let size = unsafe {
            getxattr(
                path.as_ptr(),
                name.as_ptr().cast(),
                ptr::null_mut(),
                0,
                0,
                XATTR_NOFOLLOW,
            )
        };
        if size < 0 {
            return Err(format!(
                "macOS 下载属性读取失败；不会启动，安装包已保留：{}",
                std::io::Error::last_os_error()
            ));
        }
        if size == 0 || size as usize > MAX_ATTRIBUTE_BYTES {
            return Err("macOS 下载属性为空或异常过大；不会启动，安装包已保留。".into());
        }
        let mut bytes = vec![0; size as usize];
        let read = unsafe {
            getxattr(
                path.as_ptr(),
                name.as_ptr().cast(),
                bytes.as_mut_ptr().cast(),
                bytes.len(),
                0,
                XATTR_NOFOLLOW,
            )
        };
        if read != size {
            return Err("macOS 下载属性未能完整读回；不会启动，安装包已保留。".into());
        }
        Ok(bytes)
    }

    fn origin_receipt(source_url: &str) -> Vec<u8> {
        // Both fields have already passed validate_source's strict ASCII URL grammar.
        // This versioned text format has no OS trust meaning and is never executed.
        format!("OpsDeck download origin v1\nsource={source_url}\norigin={ORIGIN_PAGE}\n")
            .into_bytes()
    }

    fn store_origin(path: &Path, source_url: &str) -> Result<(), String> {
        let file = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| "macOS 安装包路径包含空字节。")?;
        let expected = origin_receipt(source_url);
        if unsafe {
            setxattr(
                file.as_ptr(),
                ORIGIN_ATTRIBUTE.as_ptr().cast(),
                expected.as_ptr().cast(),
                expected.len(),
                0,
                XATTR_NOFOLLOW,
            )
        } != 0
        {
            return Err(format!(
                "macOS 官网来源记录写入失败；不会启动，安装包已保留：{}",
                std::io::Error::last_os_error()
            ));
        }
        fs::File::open(path)
            .and_then(|file| file.sync_all())
            .map_err(|e| format!("macOS 下载属性未能落盘；不会启动，安装包已保留：{e}"))?;
        if attribute(&file, ORIGIN_ATTRIBUTE)? != expected {
            return Err("macOS 官网来源记录读回不一致；不会启动，安装包已保留。".into());
        }
        // Require a real system quarantine xattr as well as our exact provenance.
        // Its private wire format is intentionally left to CoreServices, not guessed.
        attribute(&file, QUARANTINE_ATTRIBUTE)?;
        Ok(())
    }

    pub(super) fn mark_origin(path: &Path, source_url: &str) -> Result<(), String> {
        validate_source(path, source_url, InstallerPlatform::Macos)?;
        ensure_regular_installer(path)?;
        let target = file_url(path)?;
        let agent = string("OpsDeck")?;
        let identifier = string("com.wybaby168.indiebiz")?;
        // These URL-valued fields use CFString, not CFURL (as in Chromium's public
        // quarantine_mac.mm implementation). They still inform local OS policy.
        let data_url = string(source_url)?;
        let origin_url = string(ORIGIN_PAGE)?;
        let marked_at = unsafe { CFAbsoluteTimeGetCurrent() };
        let timestamp = Cf::new(unsafe { CFDateCreate(ptr::null(), marked_at) })?;
        // These documented CoreServices keys let the OS encode com.apple.quarantine.
        // Do not guess its private raw xattr format or enable quarantine for all exports.
        let keys = unsafe {
            [
                kLSQuarantineAgentNameKey,
                kLSQuarantineAgentBundleIdentifierKey,
                kLSQuarantineTimeStampKey,
                kLSQuarantineTypeKey,
                kLSQuarantineDataURLKey,
                kLSQuarantineOriginURLKey,
            ]
        };
        let values = unsafe {
            [
                agent.0,
                identifier.0,
                timestamp.0,
                kLSQuarantineTypeWebDownload,
                data_url.0,
                origin_url.0,
            ]
        };
        let properties = Cf::new(unsafe {
            CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                keys.len() as isize,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            )
        })?;
        let mut error = ptr::null();
        if unsafe {
            CFURLSetResourcePropertyForKey(
                target.0,
                kCFURLQuarantinePropertiesKey,
                properties.0,
                &mut error,
            )
        } == 0
        {
            return Err(failure(error, "写入"));
        }
        // CFURLSetResourcePropertyForKey can silently ignore unsupported properties.
        // A fresh, uncached URL must read the actual persisted quarantine identity.
        // macOS 12.4+ no longer persists the extended type/URL information: Chromium
        // documents this in components/services/quarantine/quarantine_mac.mm. Keep
        // sending those fields, but verify exact URLs in our own durable xattr.
        let check_url = file_url(path)?;
        unsafe {
            CFURLClearResourcePropertyCache(check_url.0);
        }
        let mut actual = ptr::null();
        if unsafe {
            CFURLCopyResourcePropertyForKey(
                check_url.0,
                kCFURLQuarantinePropertiesKey,
                &mut actual,
                &mut error,
            )
        } == 0
        {
            return Err(failure(error, "读取核验"));
        }
        let actual = Cf::new(actual)?;
        if unsafe { CFGetTypeID(actual.0) != CFDictionaryGetTypeID() } {
            return Err("macOS 未保存可核验的下载来源隔离属性；不会启动，安装包已保留。".into());
        }
        let stored_agent = unsafe { CFDictionaryGetValue(actual.0, kLSQuarantineAgentNameKey) };
        if stored_agent.is_null() || unsafe { CFEqual(stored_agent, agent.0) } == 0 {
            return Err("macOS 系统隔离标记的下载应用读回不一致；不会启动，安装包已保留。".into());
        }
        let stored_time = unsafe { CFDictionaryGetValue(actual.0, kLSQuarantineTimeStampKey) };
        if stored_time.is_null() || unsafe { CFGetTypeID(stored_time) != CFDateGetTypeID() } {
            return Err("macOS 系统隔离标记缺少有效时间；不会启动，安装包已保留。".into());
        }
        let actual_time = unsafe { CFDateGetAbsoluteTime(stored_time) };
        // An existing quarantine mark can retain its original download timestamp on
        // retry. It must still be a valid, non-future system timestamp.
        if !actual_time.is_finite() || actual_time <= 0.0 || actual_time > marked_at + 2.0 {
            return Err("macOS 系统隔离标记的时间读回不一致；不会启动，安装包已保留。".into());
        }
        store_origin(path, source_url)?;
        Ok(())
    }

    #[cfg(test)]
    #[test]
    fn a_source_receipt_alone_cannot_substitute_for_system_quarantine() {
        let temp = super::tests::Temp::new();
        let path = temp.0.join("OpsDeck_0.12.0_macos_arm64_dmg.dmg");
        let source = format!("{DOWNLOAD_PREFIX}v0.12.0/OpsDeck_0.12.0_macos_arm64_dmg.dmg");
        fs::write(&path, b"fixture, never executed").unwrap();
        // store_origin must fail even if its exact private receipt was saved, because
        // a real com.apple.quarantine attribute has not been created by CoreServices.
        assert!(store_origin(&path, &source).is_err());
        let file = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(
            attribute(&file, ORIGIN_ATTRIBUTE).unwrap(),
            origin_receipt(&source)
        );
        assert!(attribute(&file, QUARANTINE_ATTRIBUTE).is_err());
        assert_eq!(fs::read(path).unwrap(), b"fixture, never executed");
    }

    pub(super) fn open(path: &Path, source_url: &str) -> Result<(), String> {
        mark_origin(path, source_url)?;
        ensure_regular_installer(path)?;
        let status = std::process::Command::new("/usr/bin/open")
            .arg(path)
            .status()
            .map_err(|e| format!("macOS 无法打开安装 DMG；安装包和备份已保留：{e}"))?;
        if !status.success() {
            return Err(format!(
                "macOS 未接受安装 DMG 打开（{status}）；安装包和备份已保留。"
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    pub(super) struct Temp(pub(super) PathBuf);
    impl Temp {
        pub(super) fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().canonicalize().unwrap().join(format!(
                "opsdeck-handoff-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn source(tag: &str, name: &str) -> String {
        format!("{DOWNLOAD_PREFIX}{tag}/{name}")
    }
    fn path(name: &str) -> PathBuf {
        std::env::temp_dir().join(name)
    }
    const WINDOWS: &str = "OpsDeck_0.12.0_windows_x64_setup.exe";
    const MACOS: &str = "OpsDeck_0.12.0_macos_arm64_dmg.dmg";

    #[test]
    fn accepts_only_official_stable_and_preview_installers() {
        for tag in ["v0.12.0", "v0.12.0-preview.42"] {
            for (name, platform) in [
                (WINDOWS, InstallerPlatform::Windows),
                (MACOS, InstallerPlatform::Macos),
            ] {
                validate_source(&path(name), &source(tag, name), platform).unwrap();
            }
        }
    }

    #[test]
    fn rejects_origin_confusion_and_encoded_or_extra_url_components() {
        let valid = source("v0.12.0", WINDOWS);
        for value in [
            valid.replacen("https:", "http:", 1),
            valid.replacen(
                "opsdeck.flyfish.group",
                "opsdeck.flyfish.group.evil.test",
                1,
            ),
            valid.replacen(
                "opsdeck.flyfish.group",
                "opsdeck.flyfish.group@evil.test",
                1,
            ),
            valid.replacen("opsdeck.flyfish.group", "opsdeck.flyfish.group:443", 1),
            valid.replacen("downloads/", "downloads//", 1),
            valid.replace("v0.12.0/", "v0.12.0/../"),
            valid.replace("v0.12.0/", "v0.12.0%2f"),
            format!("{valid}?file=other"),
            format!("{valid}#fragment"),
            format!("{valid}\r\nZoneId=0"),
            valid.replace("OpsDeck", "%4fpsDeck"),
            valid.replace("https://", "https:\\\\"),
        ] {
            assert!(
                validate_source(&path(WINDOWS), &value, InstallerPlatform::Windows).is_err(),
                "{value:?}"
            );
        }
    }

    #[test]
    fn rejects_noncanonical_versions_and_different_platform_or_file() {
        for tag in [
            "0.12.0",
            "v00.12.0",
            "v0.12",
            "v0.12.0-preview.0",
            "v0.12.0-preview.01",
            "v0.12.0-preview.18446744073709551616",
            "v0.12.0-beta.1",
            "v0.12.0-preview.1+build",
        ] {
            assert!(validate_source(
                &path(WINDOWS),
                &source(tag, WINDOWS),
                InstallerPlatform::Windows
            )
            .is_err());
        }
        for name in [
            "OpsDeck_0.12.0_windows_x64_standalone.exe",
            "OpsDeck_0.12.0_windows_x64_portable.zip",
            "OpsDeck_0.12.0_windows_x64_msi.msi",
            "OpsDeck_0.12.0_macos_arm64_app.zip",
            "other.exe",
        ] {
            assert!(validate_source(
                &path(name),
                &source("v0.12.0", name),
                InstallerPlatform::Windows
            )
            .is_err());
        }
        assert!(validate_source(
            &path(WINDOWS),
            &source("v0.12.1", WINDOWS),
            InstallerPlatform::Windows
        )
        .is_err());
        assert!(validate_source(
            &path(MACOS),
            &source("v0.12.0", MACOS),
            InstallerPlatform::Windows
        )
        .is_err());
        assert!(validate_source(
            &path(WINDOWS),
            &source("v0.12.0", WINDOWS),
            InstallerPlatform::Macos
        )
        .is_err());
        assert!(validate_source(
            &path("different.exe"),
            &source("v0.12.0", WINDOWS),
            InstallerPlatform::Windows
        )
        .is_err());
    }

    #[test]
    fn rejects_relative_parent_and_alternate_stream_paths() {
        for value in [
            PathBuf::from(WINDOWS),
            path("child").join("..").join(WINDOWS),
            path("invalid:stream").join(WINDOWS),
            path("invalid\nparent").join(WINDOWS),
            path(&format!("{WINDOWS}:Zone.Identifier")),
        ] {
            assert!(validate_source(
                &value,
                &source("v0.12.0", WINDOWS),
                InstallerPlatform::Windows
            )
            .is_err());
        }
    }

    #[test]
    fn windows_mark_keeps_restricted_or_ambiguous_existing_zones() {
        assert_eq!(retained_zone(None), 3);
        for zone in 0..=4 {
            let existing =
                format!("[ZoneTransfer]\r\nZoneId={zone}\r\nHostUrl=https://example.test\r\n");
            assert_eq!(retained_zone(Some(existing.as_bytes())), zone.max(3));
        }
        for mark in [
            "",
            "[ZoneTransfer]\nZoneId=3\nZoneId=0",
            "[ZoneTransfer]\nZoneId=8",
            "[ZoneTransfer]\nZoneId=3\nUnknown=value",
            "[Other]\nZoneId=0",
        ] {
            assert_eq!(retained_zone(Some(mark.as_bytes())), 4);
        }
        assert_eq!(retained_zone(Some(&[0xff])), 4);
        assert_eq!(retained_zone(Some(&vec![b' '; 16 * 1024 + 1])), 4);
        let mark = zone_identifier(&source("v0.12.0", WINDOWS), 3);
        assert_eq!(mark.lines().count(), 4);
        assert!(mark.contains("\r\nZoneId=3\r\n"));
        assert!(mark.contains(&format!("HostUrl={}\r\n", source("v0.12.0", WINDOWS))));
    }

    #[test]
    fn file_checks_do_not_change_or_delete_package_bytes() {
        let temp = Temp::new();
        let file = temp.0.join(WINDOWS);
        assert!(ensure_regular_installer(&file).is_err());
        fs::write(&file, b"").unwrap();
        assert!(ensure_regular_installer(&file).is_err());
        fs::write(&file, b"already verified bytes").unwrap();
        ensure_regular_installer(&file).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"already verified bytes");
        assert!(ensure_regular_installer(&temp.0).is_err());
    }

    #[test]
    #[cfg(unix)]
    fn rejects_symlink_hardlink_and_parent_symlink_without_touching_targets() {
        use std::os::unix::fs::symlink;
        let temp = Temp::new();
        let outside = temp.0.join("original");
        fs::write(&outside, b"original bytes").unwrap();
        let package = temp.0.join(WINDOWS);
        symlink(&outside, &package).unwrap();
        assert!(ensure_regular_installer(&package).is_err());
        fs::remove_file(&package).unwrap();
        fs::hard_link(&outside, &package).unwrap();
        assert!(ensure_regular_installer(&package).is_err());
        fs::remove_file(&package).unwrap();
        let real = temp.0.join("real");
        fs::create_dir(&real).unwrap();
        fs::write(real.join(WINDOWS), b"package bytes").unwrap();
        symlink(&real, temp.0.join("alias")).unwrap();
        assert!(ensure_regular_installer(&temp.0.join("alias").join(WINDOWS)).is_err());
        assert_eq!(fs::read(&outside).unwrap(), b"original bytes");
        assert_eq!(fs::read(real.join(WINDOWS)).unwrap(), b"package bytes");
    }

    #[test]
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    fn unsupported_platform_never_executes_or_marks_a_file() {
        let temp = Temp::new();
        let file = temp.0.join(WINDOWS);
        fs::write(&file, b"not executable").unwrap();
        assert!(open_installer(&file, &source("v0.12.0", WINDOWS)).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"not executable");
        assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 1);
    }

    #[test]
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    fn real_os_origin_mark_is_persisted_without_launching_or_changing_the_package() {
        let temp = Temp::new();
        #[cfg(target_os = "windows")]
        let (name, platform) = (WINDOWS, InstallerPlatform::Windows);
        #[cfg(target_os = "macos")]
        let (name, platform) = (MACOS, InstallerPlatform::Macos);
        let file = temp.0.join(name);
        let url = source("v0.12.0", name);
        fs::write(&file, b"fixture: no executable code, never launched").unwrap();
        validate_source(&file, &url, platform).unwrap();
        ensure_regular_installer(&file).unwrap();
        // A second call checks that a failed/declined installation can be safely retried.
        for _ in 0..2 {
            #[cfg(target_os = "windows")]
            windows::mark_origin(&file, &url).unwrap();
            #[cfg(target_os = "macos")]
            macos::mark_origin(&file, &url).unwrap();
        }
        assert_eq!(
            fs::read(&file).unwrap(),
            b"fixture: no executable code, never launched"
        );
    }
}
