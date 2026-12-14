//! Deterministic loopback HTTP tests; production never accepts an origin from IPC.
use super::*;
use serde_json::{json, Value};
use std::{
    net::{TcpListener, TcpStream},
    sync::atomic::AtomicUsize,
    thread,
};

const TARGET: &str = "v0.12.0-preview.23";
fn identity(tag: Option<&str>) -> BuildIdentity {
    let (v, c, n) =
        tag.map(|t| tag_parts(t).unwrap())
            .unwrap_or(("0.11.3".into(), Channel::Preview, None));
    BuildIdentity {
        version: v,
        channel: if tag.is_some() {
            c.as_str()
        } else {
            "development"
        }
        .into(),
        release_tag: tag.map(str::to_string),
        source_commit: Some("a".repeat(40)),
        run_id: Some("123".into()),
        run_number: n,
    }
}
fn catalog(body: &[u8], tag: &str) -> Value {
    let mut value: Value =
        serde_json::from_str(include_str!("../../website/public/releases/fallback.json")).unwrap();
    let (v, channel, _) = tag_parts(tag).unwrap();
    value["version"] = json!(v);
    value["tag"] = json!(tag);
    value["channel"] = json!(channel);
    value["sourceCommit"] = json!("b".repeat(40));
    value["releaseUrl"] = json!(format!(
        "https://github.com/{REPOSITORY}/releases/tag/{tag}"
    ));
    for p in value["packages"].as_array_mut().unwrap() {
        let package: Package = serde_json::from_value(p.clone()).unwrap();
        let name = asset_name(&v, &package).unwrap();
        p["name"] = json!(name);
        p["downloadUrl"] = json!(format!("/downloads/{tag}/{name}"));
        p["githubUrl"] = json!(format!(
            "https://github.com/{REPOSITORY}/releases/download/{tag}/{name}"
        ));
        p["size"] = json!(body.len());
        p["sha256"] = json!(format!("{:x}", Sha256::digest(body)));
    }
    value
}
fn release(value: &Value) -> Release {
    parse_catalog(
        &serde_json::to_vec(value).unwrap(),
        &Channel::Preview,
        None,
        "linux",
        "x64",
    )
    .unwrap()
}
struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("opsdeck-engine-test-{}", Uuid::new_v4()));
        fs::create_dir(&p).unwrap();
        Self(p)
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Normal,
    IgnoreRange,
    BadRange,
    BadEtag,
    BadChecksum,
    Short,
    WrongLength,
    Redirect,
    Slow,
    Unavailable,
}
struct Server {
    origin: String,
    mode: Arc<Mutex<Mode>>,
    catalog: Arc<Mutex<Value>>,
    requests: Arc<Mutex<Vec<String>>>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Server {
    fn new(body: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let mode = Arc::new(Mutex::new(Mode::Normal));
        let catalog = Arc::new(Mutex::new(catalog(&body, TARGET)));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let m = mode.clone();
        let c = catalog.clone();
        let logs = requests.clone();
        let stopped = stop.clone();
        let thread = thread::spawn(move || {
            let mut workers = Vec::new();
            while !stopped.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let mode = *m.lock().unwrap();
                        let cat = c.lock().unwrap().clone();
                        let bytes = body.clone();
                        let log = logs.clone();
                        workers.push(thread::spawn(move || {
                            serve(stream, mode, &cat, &bytes, &log)
                        }));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(3))
                    }
                    Err(e) => panic!("Test HTTP listener: {e}"),
                }
            }
            for worker in workers {
                worker.join().unwrap();
            }
        });
        Self {
            origin,
            mode,
            catalog,
            requests,
            stop,
            thread: Some(thread),
        }
    }
    fn mode(&self, mode: Mode) {
        *self.mode.lock().unwrap() = mode;
    }
    fn downloads(&self) -> Vec<String> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.starts_with("GET /downloads/"))
            .cloned()
            .collect()
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.thread.take().unwrap().join().unwrap();
    }
}
fn serve(
    mut stream: TcpStream,
    mode: Mode,
    catalog: &Value,
    bytes: &[u8],
    logs: &Mutex<Vec<String>>,
) {
    // The listener is nonblocking so Drop can stop it. Accepted sockets inherit
    // that mode on some native platforms; Linux does not. This worker performs
    // blocking reads and must set its own mode before waiting for HTTP headers.
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(15)))
        .unwrap();
    let mut request = Vec::new();
    let mut buf = [0_u8; 2048];
    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => request.extend_from_slice(&buf[..n]),
        }
        assert!(request.len() < 16384);
    }
    let request = String::from_utf8(request).unwrap();
    logs.lock().unwrap().push(request.clone());
    let mut status = "200 OK";
    let mut headers = String::new();
    let mut body;
    if request.starts_with("GET /api/releases/") {
        if mode == Mode::Unavailable {
            status = "404 Not Found";
            body = b"{}".to_vec();
        } else {
            body = serde_json::to_vec(catalog).unwrap();
        }
        headers.push_str("Content-Type: application/json\r\n");
    } else {
        body = bytes.to_vec();
        let offset = request.lines().find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("range: bytes=")
                .and_then(|v| v.strip_suffix('-'))
                .and_then(|v| v.parse::<usize>().ok())
        });
        if let Some(offset) = offset.filter(|_| mode != Mode::IgnoreRange) {
            status = "206 Partial Content";
            headers.push_str(&format!(
                "Content-Range: bytes {}-{}/{}\r\n",
                if mode == Mode::BadRange {
                    offset + 1
                } else {
                    offset
                },
                bytes.len() - 1,
                bytes.len()
            ));
            body = bytes[offset..].to_vec();
        }
        let sha = if mode == Mode::BadEtag {
            "0".repeat(64)
        } else {
            format!("{:x}", Sha256::digest(bytes))
        };
        headers.push_str(&format!("ETag: \"sha256-{sha}\"\r\n"));
        if mode == Mode::BadChecksum {
            body[0] ^= 0xff;
        }
        if mode == Mode::Redirect {
            status = "302 Found";
            headers.push_str("Location: http://127.0.0.1:9/should-not-follow\r\n");
        }
    }
    let len = body.len()
        + usize::from(mode == Mode::WrongLength && request.starts_with("GET /downloads/"));
    let header =
        format!("HTTP/1.1 {status}\r\n{headers}Content-Length: {len}\r\nConnection: close\r\n\r\n");
    if stream.write_all(header.as_bytes()).is_err() {
        return;
    }
    if request.starts_with("GET /downloads/") {
        if mode == Mode::Short {
            let _ = stream.write_all(&body[..body.len() / 2]);
            return;
        }
        if mode == Mode::Slow {
            let _ = stream.write_all(&body[..body.len() / 2]);
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(900));
            let _ = stream.write_all(&body[body.len() / 2..]);
            return;
        }
    }
    let _ = stream.write_all(&body);
}
fn engine(dir: &Directory, server: &Server) -> Arc<Engine> {
    let mut e = Engine::new(
        dir.0.clone(),
        identity(Some("v0.11.3-preview.22")),
        "linux",
        "x64",
        Arc::new(|_| {}),
    )
    .unwrap();
    Arc::get_mut(&mut e).unwrap().origin = server.origin.clone();
    e
}
fn wait(e: &Engine, phases: &[&str]) -> UpdateStatus {
    // Native ARM64 hosted runners can pause a newly spawned fixture thread for
    // several seconds. Keep the observation budget above the real HTTP timeout.
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        let status = e.status();
        if phases.contains(&status.phase.as_str()) {
            return status;
        }
        assert!(
            Instant::now() < until,
            "Expected {phases:?}, got phase={} error={:?}",
            status.phase,
            status.last_error
        );
        thread::sleep(Duration::from_millis(5));
    }
}
fn available(e: &Arc<Engine>) -> Release {
    e.check(true).unwrap();
    wait(e, &["available"]).release.unwrap()
}
fn complete(e: &Arc<Engine>) -> Release {
    let release = available(e);
    e.download(&release.tag).unwrap();
    wait(e, &["ready"]);
    release
}

#[test]
fn fixture_accepts_delayed_headers_after_inheriting_nonblocking_mode() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let worker = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        // Reproduce the Windows/BSD accepted-socket mode on every host.
        stream.set_nonblocking(true).unwrap();
        serve(stream, Mode::Normal, &catalog(b"fixture", TARGET), b"fixture", &Mutex::new(Vec::new()));
    });
    let mut client = TcpStream::connect(address).unwrap();
    client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    thread::sleep(Duration::from_millis(80));
    client.write_all(b"GET /api/releases/latest?channel=preview HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
    let mut response = String::new();
    client.read_to_string(&mut response).unwrap();
    worker.join().unwrap();
    assert!(response.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(response.contains(TARGET));
}

#[test]
fn actual_catalog_and_all_six_platform_selections_are_accepted() {
    let bytes = include_bytes!("../../website/public/releases/fallback.json");
    for platform in ["windows", "macos", "linux"] {
        for architecture in ["x64", "arm64"] {
            let r = parse_catalog(
                bytes,
                &Channel::Preview,
                Some("v0.11.0-preview.6"),
                platform,
                architecture,
            )
            .unwrap();
            assert_eq!(r.package.platform, platform);
            assert_eq!(r.package.architecture, architecture);
        }
    }
}
#[test]
fn catalog_rejects_identity_path_digest_matrix_and_channel_tampering() {
    let base = catalog(b"installer", TARGET);
    let mutations: Vec<(&str, Value)> = vec![
        ("repository", json!("attacker/other")),
        ("sourceCommit", json!("nope")),
        ("version", json!("0.12.1")),
        ("channel", json!("stable")),
        ("releaseId", json!(0)),
        ("runId", json!("12\n34")),
        ("releaseUrl", json!("https://evil.test")),
        ("publishedAt", json!("not-date")),
    ];
    for (key, val) in mutations {
        let mut c = base.clone();
        c[key] = val;
        assert!(
            parse_catalog(
                &serde_json::to_vec(&c).unwrap(),
                &Channel::Preview,
                None,
                "linux",
                "x64"
            )
            .is_err(),
            "{key}"
        );
    }
    for (key, val) in [
        ("name", json!("../../bad.exe")),
        ("downloadUrl", json!("https://evil.test/file")),
        ("sha256", json!("F".repeat(64))),
        ("size", json!(0)),
        ("size", json!(MAX_PACKAGE + 1)),
        ("architecture", json!("x86")),
        ("githubUrl", json!("https://evil.test")),
    ] {
        let mut c = base.clone();
        c["packages"][0][key] = val;
        assert!(parse_catalog(
            &serde_json::to_vec(&c).unwrap(),
            &Channel::Preview,
            None,
            "linux",
            "x64"
        )
        .is_err());
    }
    let mut c = base.clone();
    c["packages"][1] = c["packages"][0].clone();
    assert!(parse_catalog(
        &serde_json::to_vec(&c).unwrap(),
        &Channel::Preview,
        None,
        "linux",
        "x64"
    )
    .is_err());
    assert!(parse_catalog(
        &serde_json::to_vec(&base).unwrap(),
        &Channel::Preview,
        Some("v0.12.0-preview.24"),
        "linux",
        "x64"
    )
    .is_err());
}
#[test]
fn version_order_includes_build_number_channel_and_source() {
    let mut target = release(&catalog(b"x", TARGET));
    for (tag, expected) in [
        ("v0.11.3-preview.22", "newer"),
        ("v0.12.0-preview.9", "newer"),
        ("v0.12.0-preview.24", "ahead"),
        ("v0.12.0", "ahead"),
        ("v0.13.0-preview.1", "ahead"),
    ] {
        assert_eq!(
            compare_release(&identity(Some(tag)), &target).unwrap(),
            expected
        );
    }
    let mut cur = identity(Some(TARGET));
    assert_eq!(compare_release(&cur, &target).unwrap_err().code, "IDENTITY");
    cur.source_commit = Some("b".repeat(40));
    assert_eq!(compare_release(&cur, &target).unwrap(), "same");
    cur.release_tag = None;
    assert_eq!(compare_release(&cur, &target).unwrap(), "unknown");
    target.tag = "v0.12.0".into();
    target.channel = Channel::Stable;
    assert_eq!(
        compare_release(&identity(Some(TARGET)), &target).unwrap(),
        "newer"
    );
    assert!(tag_parts("v1.0.0-preview.18446744073709551616").is_err());
    assert!(tag_parts("v1.0.0-preview.01").is_err());
}
#[test]
fn download_checks_all_bytes_and_uses_only_official_selected_path() {
    let bytes = b"the complete installer payload".repeat(400);
    let server = Server::new(bytes.clone());
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = complete(&e);
    let (part, path) = e.paths(&r).unwrap();
    assert_eq!(fs::read(path).unwrap(), bytes);
    assert!(!part.exists());
    assert!(server.downloads()[0].starts_with(&format!(
        "GET /downloads/{TARGET}/{} HTTP/1.1",
        r.package.name
    )));
    assert!(server
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| r.starts_with(&format!("GET /api/releases/{TARGET} "))));
    assert_eq!(e.status().downloaded_bytes, r.package.size);
}
#[test]
fn resume_validates_206_prefix_and_if_range_then_hashes_complete_file() {
    let bytes = b"0123456789".repeat(1000);
    let server = Server::new(bytes.clone());
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    let (part, path) = e.paths(&r).unwrap();
    fs::write(&part, &bytes[..1234]).unwrap();
    e.download(&r.tag).unwrap();
    wait(&e, &["ready"]);
    let req = server.downloads()[0].to_ascii_lowercase();
    assert!(req.contains("range: bytes=1234-"));
    assert!(req.contains(&format!("if-range: \"sha256-{}\"", r.package.sha256)));
    assert_eq!(fs::read(path).unwrap(), bytes);
}
#[test]
fn a_200_response_to_resume_restarts_from_zero_without_appending() {
    let bytes = b"abcdefghijkl".repeat(1000);
    let server = Server::new(bytes.clone());
    server.mode(Mode::IgnoreRange);
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    let (part, path) = e.paths(&r).unwrap();
    fs::write(part, &bytes[..987]).unwrap();
    e.download(&r.tag).unwrap();
    wait(&e, &["ready"]);
    assert_eq!(fs::read(path).unwrap(), bytes);
}
#[test]
fn a_complete_partial_is_verified_and_promoted_without_requesting_416() {
    let bytes = b"complete".repeat(200);
    let server = Server::new(bytes.clone());
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    let (part, path) = e.paths(&r).unwrap();
    fs::write(&part, &bytes).unwrap();
    e.download(&r.tag).unwrap();
    wait(&e, &["ready"]);
    assert!(server.downloads().is_empty());
    assert_eq!(fs::read(path).unwrap(), bytes);
    assert!(!part.exists());
}
#[test]
fn bad_range_etag_length_digest_and_redirect_never_become_ready() {
    for (mode, code) in [
        (Mode::BadRange, "RANGE"),
        (Mode::BadEtag, "IDENTITY"),
        (Mode::WrongLength, "SIZE"),
        (Mode::BadChecksum, "CHECKSUM"),
        (Mode::Redirect, "HTTP"),
    ] {
        let server = Server::new(b"installer".repeat(400));
        let dir = Directory::new();
        let e = engine(&dir, &server);
        let r = available(&e);
        let (part, path) = e.paths(&r).unwrap();
        if mode == Mode::BadRange {
            fs::write(&part, b"install").unwrap();
        }
        server.mode(mode);
        e.download(&r.tag).unwrap();
        let status = wait(&e, &["error"]);
        assert_eq!(status.error_code.as_deref(), Some(code));
        assert!(!path.exists());
        if mode == Mode::BadChecksum {
            assert_eq!(fs::metadata(&part).unwrap().len(), 0);
        }
    }
}
#[test]
fn interrupted_connection_preserves_partial_and_retry_resumes_successfully() {
    let bytes = b"payload".repeat(8000);
    let server = Server::new(bytes.clone());
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    server.mode(Mode::Short);
    e.download(&r.tag).unwrap();
    wait(&e, &["error"]);
    let (part, path) = e.paths(&r).unwrap();
    let n = fs::metadata(&part).unwrap().len();
    assert!(n > 0 && n < r.package.size);
    server.mode(Mode::Normal);
    e.download(&r.tag).unwrap();
    wait(&e, &["ready"]);
    assert_eq!(fs::read(path).unwrap(), bytes);
    assert!(server.downloads()[1].contains(&format!("range: bytes={n}-")));
}
#[test]
fn cancel_is_prompt_while_network_is_stalled_and_stale_cancel_cannot_kill_retry() {
    let bytes = b"payload".repeat(10000);
    let server = Server::new(bytes);
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    server.mode(Mode::Slow);
    let first = e.download(&r.tag).unwrap();
    let until = Instant::now() + Duration::from_secs(2);
    while server.downloads().is_empty() {
        assert!(Instant::now() < until);
        thread::sleep(Duration::from_millis(5));
    }
    thread::sleep(Duration::from_millis(30));
    let started = Instant::now();
    e.cancel(&first.operation_id).unwrap();
    wait(&e, &["cancelled"]);
    assert!(started.elapsed() < Duration::from_millis(500));
    server.mode(Mode::Normal);
    let retry = e.download(&r.tag).unwrap();
    assert_ne!(retry.operation_id, first.operation_id);
    assert_eq!(e.cancel(&first.operation_id).unwrap_err().code, "STALE");
    wait(&e, &["ready"]);
}
#[test]
fn preferences_are_serialized_with_work_and_stale_selection_is_rejected_atomically() {
    let server = Server::new(b"data".repeat(4000));
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    e.configure(PreferenceInput {
        automatic_check: true,
        automatic_download: false,
        channel: Channel::Stable,
    })
    .unwrap();
    assert_eq!(
        e.begin("downloading", Some(&r), None).unwrap_err().code,
        "STALE"
    );
    e.configure(PreferenceInput {
        automatic_check: true,
        automatic_download: false,
        channel: Channel::Preview,
    })
    .unwrap();
    let r = available(&e);
    server.mode(Mode::Slow);
    let s = e.download(&r.tag).unwrap();
    assert_eq!(
        e.configure(PreferenceInput {
            automatic_check: false,
            automatic_download: false,
            channel: Channel::Stable
        })
        .unwrap_err()
        .code,
        "BUSY"
    );
    assert_eq!(e.download(&r.tag).unwrap_err().code, "BUSY");
    e.cancel(&s.operation_id).unwrap();
    wait(&e, &["cancelled"]);
}
#[test]
fn auto_check_obeys_preferences_throttle_skip_and_manual_override() {
    let server = Server::new(b"data".repeat(40));
    let dir = Directory::new();
    let e = engine(&dir, &server);
    e.configure(PreferenceInput {
        automatic_check: false,
        automatic_download: false,
        channel: Channel::Preview,
    })
    .unwrap();
    assert_eq!(e.check(false).unwrap().phase, "idle");
    assert!(server.requests.lock().unwrap().is_empty());
    let r = available(&e);
    let skipped = e.skip(Some(r.tag.clone())).unwrap();
    assert_eq!(skipped.phase, "current");
    assert_eq!(skipped.comparison.as_deref(), Some("newer"));
    e.configure(PreferenceInput {
        automatic_check: true,
        automatic_download: true,
        channel: Channel::Preview,
    })
    .unwrap();
    e.check(false).unwrap();
    assert!(server.downloads().is_empty());
    {
        let mut inner = e.inner.lock().unwrap();
        inner.status.last_checked_at = None;
    }
    e.check(false).unwrap();
    let s = wait(&e, &["current"]);
    assert_eq!(s.comparison.as_deref(), Some("newer"));
    assert!(server.downloads().is_empty());
    e.check(true).unwrap();
    wait(&e, &["available"]);
    assert!(server.downloads().is_empty());
    e.download(&r.tag).unwrap();
    wait(&e, &["ready"]);
    assert_eq!(server.downloads().len(), 1);
}
#[test]
fn restart_never_trusts_cache_metadata_and_revalidates_complete_file() {
    let bytes = b"verified".repeat(200);
    let server = Server::new(bytes);
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = complete(&e);
    drop(e);
    let e = engine(&dir, &server);
    assert_eq!(e.status().phase, "idle");
    assert!(e.status().release.is_none());
    e.check(false).unwrap();
    wait(&e, &["ready"]);
    let (_, path) = e.paths(&r).unwrap();
    fs::write(path, b"tampered").unwrap();
    drop(e);
    let e = engine(&dir, &server);
    e.check(false).unwrap();
    wait(&e, &["available"]);
}
#[test]
fn unpublished_channel_returns_no_release_and_cannot_fall_back_to_other_channel() {
    let server = Server::new(b"x".to_vec());
    server.mode(Mode::Unavailable);
    let dir = Directory::new();
    let e = engine(&dir, &server);
    e.configure(PreferenceInput {
        automatic_check: true,
        automatic_download: false,
        channel: Channel::Stable,
    })
    .unwrap();
    e.check(true).unwrap();
    let s = wait(&e, &["current"]);
    assert_eq!(s.comparison.as_deref(), Some("no_release"));
    assert!(s.release.is_none());
    assert!(server.requests.lock().unwrap()[0].contains("channel=stable"));
}
#[test]
fn failed_restart_revalidation_is_not_throttled_by_an_earlier_successful_check() {
    let server = Server::new(b"installer".repeat(400));
    let dir = Directory::new();
    let first = engine(&dir, &server);
    complete(&first);
    drop(first);
    let saved_catalog = server.catalog.lock().unwrap().clone();
    server.catalog.lock().unwrap()["sourceCommit"] = json!("invalid");
    let restarted = engine(&dir, &server);
    restarted.check(false).unwrap();
    wait(&restarted, &["error"]);
    *server.catalog.lock().unwrap() = saved_catalog;
    restarted.check(false).unwrap();
    wait(&restarted, &["ready"]);
}
#[test]
fn release_mutation_between_check_and_download_is_rejected() {
    let server = Server::new(b"installer".repeat(400));
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    server.catalog.lock().unwrap()["sourceCommit"] = json!("c".repeat(40));
    e.download(&r.tag).unwrap();
    assert_eq!(wait(&e, &["error"]).error_code.as_deref(), Some("IDENTITY"));
    assert!(server.downloads().is_empty());
}
fn database(dir: &Directory) {
    fs::create_dir_all(dir.0.join("files")).unwrap();
    let db = rusqlite::Connection::open(dir.0.join("app.sqlite3")).unwrap();
    db.execute_batch("CREATE TABLE platform_documents(workspace_key TEXT PRIMARY KEY, revision INTEGER, document_json TEXT); INSERT INTO platform_documents VALUES('main',7,'{\"schemaVersion\":9,\"revision\":7,\"demo\":false}');").unwrap();
}
#[test]
fn install_requires_consent_fresh_identity_exact_revision_and_verified_backup_then_can_retry() {
    let server = Server::new(b"installer".repeat(400));
    let dir = Directory::new();
    database(&dir);
    let e = engine(&dir, &server);
    let r = complete(&e);
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    let action: FileAction = Arc::new(move |_, _| {
        calls.fetch_add(1, Ordering::SeqCst);
        Err("fixture launch failed".into())
    });
    assert_eq!(
        e.install(&r.tag, "main", 7, false, action.clone())
            .unwrap_err()
            .code,
        "CONFIRMATION"
    );
    assert_eq!(count.load(Ordering::SeqCst), 0);
    e.install(&r.tag, "main", 6, true, action.clone()).unwrap();
    assert_eq!(wait(&e, &["error"]).error_code.as_deref(), Some("BACKUP"));
    assert_eq!(count.load(Ordering::SeqCst), 0);
    e.install(&r.tag, "main", 7, true, action).unwrap();
    let s = wait(&e, &["error"]);
    assert_eq!(s.error_code.as_deref(), Some("INSTALLER"));
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert!(s.backup.is_some());
    let calls = count.clone();
    e.install(
        &r.tag,
        "main",
        7,
        true,
        Arc::new(move |_, _| {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    )
    .unwrap();
    let s = wait(&e, &["installer_opened"]);
    assert!(Path::new(&s.backup.unwrap().path).is_dir());
    assert_eq!(count.load(Ordering::SeqCst), 2);
}
#[test]
fn tampered_package_never_executes_even_if_frontend_requests_install() {
    let server = Server::new(b"installer".repeat(400));
    let dir = Directory::new();
    database(&dir);
    let e = engine(&dir, &server);
    let r = complete(&e);
    let (_, path) = e.paths(&r).unwrap();
    fs::write(path, b"malicious").unwrap();
    e.install(
        &r.tag,
        "main",
        7,
        true,
        Arc::new(|_, _| panic!("tampered bytes executed")),
    )
    .unwrap();
    assert_eq!(wait(&e, &["error"]).error_code.as_deref(), Some("SIZE"));
}
#[test]
fn automatic_intent_cannot_override_a_new_skip_or_disabled_preference() {
    let server = Server::new(b"installer".repeat(400));
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    let id = e.status().operation_id;
    e.configure(PreferenceInput {
        automatic_check: true,
        automatic_download: false,
        channel: Channel::Preview,
    })
    .unwrap();
    assert_eq!(
        e.download_internal(&r.tag, Some(&id)).unwrap_err().code,
        "STALE"
    );
    e.configure(PreferenceInput {
        automatic_check: true,
        automatic_download: true,
        channel: Channel::Preview,
    })
    .unwrap();
    e.skip(Some(r.tag.clone())).unwrap();
    assert_eq!(
        e.download_internal(&r.tag, Some(&id)).unwrap_err().code,
        "STALE"
    );
    assert!(server.downloads().is_empty());
}
#[test]
fn two_native_instances_cannot_write_or_verify_the_same_partial_concurrently() {
    let bytes = b"download".repeat(8000);
    let server = Server::new(bytes.clone());
    let dir = Directory::new();
    let first = engine(&dir, &server);
    let second = engine(&dir, &server);
    let r = available(&first);
    available(&second);
    server.mode(Mode::Slow);
    let running = first.download(&r.tag).unwrap();
    assert_eq!(second.download(&r.tag).unwrap_err().code, "BUSY");
    assert_eq!(second.check(true).unwrap_err().code, "BUSY");
    first.cancel(&running.operation_id).unwrap();
    wait(&first, &["cancelled"]);
    server.mode(Mode::Normal);
    second.download(&r.tag).unwrap();
    wait(&second, &["ready"]);
    let (_, path) = second.paths(&r).unwrap();
    assert_eq!(fs::read(path).unwrap(), bytes);
}
#[test]
fn ready_is_published_only_after_the_download_writer_and_process_lock_are_released() {
    let server = Server::new(b"installer".repeat(400));
    let dir = Directory::new();
    let reference: Arc<Mutex<Option<std::sync::Weak<Engine>>>> = Arc::new(Mutex::new(None));
    let observed = Arc::new(AtomicBool::new(false));
    let owner = reference.clone();
    let signal = observed.clone();
    let mut e = Engine::new(
        dir.0.clone(),
        identity(Some("v0.11.3-preview.22")),
        "linux",
        "x64",
        Arc::new(move |status| {
            if status.phase == "ready" {
                let current = owner.lock().unwrap().as_ref().unwrap().upgrade().unwrap();
                let guard = current
                    .process_lock()
                    .expect("ready must be actionable immediately");
                drop(guard);
                signal.store(true, Ordering::Release);
            }
        }),
    )
    .unwrap();
    Arc::get_mut(&mut e).unwrap().origin = server.origin.clone();
    *reference.lock().unwrap() = Some(Arc::downgrade(&e));
    complete(&e);
    let deadline = Instant::now() + Duration::from_secs(1);
    while !observed.load(Ordering::Acquire) {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(2));
    }
}
#[cfg(unix)]
#[test]
fn completed_operation_unlocks_even_when_a_fork_or_clone_retains_its_descriptor() {
    let server = Server::new(b"installer".repeat(40));
    let dir = Directory::new();
    let first = engine(&dir, &server);
    let second = engine(&dir, &server);
    let lock = first.process_lock().unwrap();
    let inherited = lock.0.try_clone().unwrap();
    assert!(second.process_lock().is_err());
    drop(lock);
    let next = second.process_lock().expect("the completed operation must release the shared lock immediately");
    drop(next);
    drop(inherited);
}
#[cfg(unix)]
#[test]
fn symlinks_and_hard_links_in_update_cache_are_rejected() {
    use std::os::unix::fs::symlink;
    let server = Server::new(b"installer".repeat(400));
    let dir = Directory::new();
    let e = engine(&dir, &server);
    let r = available(&e);
    let (part, _) = e.paths(&r).unwrap();
    let outside = dir.0.join("untouched");
    fs::write(&outside, b"sentinel").unwrap();
    symlink(&outside, &part).unwrap();
    e.download(&r.tag).unwrap();
    assert_eq!(
        wait(&e, &["error"]).error_code.as_deref(),
        Some("FILESYSTEM")
    );
    assert_eq!(fs::read(&outside).unwrap(), b"sentinel");
    fs::remove_file(&part).unwrap();
    fs::hard_link(&outside, &part).unwrap();
    e.download(&r.tag).unwrap();
    assert_eq!(
        wait(&e, &["error"]).error_code.as_deref(),
        Some("FILESYSTEM")
    );
    assert_eq!(fs::read(&outside).unwrap(), b"sentinel");
}
