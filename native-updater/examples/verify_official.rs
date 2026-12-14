//! Post-publication download acceptance using the production Engine and origin.
//! The old client identity is simulated; no installer or downloaded code runs.
use chrono::Utc;
use opsdeck_native_updater_tests::{
    BuildIdentity, Channel, Engine, Package, PreferenceInput, Release, UpdateStatus,
    OFFICIAL_ORIGIN,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

const CATALOG_WAIT: Duration = Duration::from_secs(8 * 60);
const CATALOG_INTERVAL: Duration = Duration::from_secs(15);
const DOWNLOAD_WAIT: Duration = Duration::from_secs(8 * 60);

struct Arguments {
    expected_tag: String,
    expected_source: String,
    report: PathBuf,
    channel: Channel,
}

fn arguments(values: Vec<String>) -> Result<Arguments, String> {
    let mut tag = None;
    let mut source = None;
    let mut report = None;
    let mut values = values.into_iter();
    while let Some(key) = values.next() {
        let value = values
            .next()
            .ok_or_else(|| format!("Missing value for {key}"))?;
        let destination = match key.as_str() {
            "--expected-tag" => &mut tag,
            "--expected-source-commit" => &mut source,
            "--report" => &mut report,
            _ => {
                return Err(format!(
                    "Unknown argument: {key}; the official origin cannot be overridden"
                ))
            }
        };
        if destination.replace(value).is_some() {
            return Err(format!("Duplicate argument: {key}"));
        }
    }
    let expected_tag = tag.ok_or("--expected-tag is required")?;
    let expected_source = source.ok_or("--expected-source-commit is required")?;
    let report = PathBuf::from(
        report
            .filter(|p| !p.is_empty())
            .ok_or("--report is required")?,
    );
    if expected_source.len() != 40
        || !expected_source
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Expected source must be a complete lowercase commit SHA".into());
    }
    let value = expected_tag
        .strip_prefix('v')
        .ok_or("Expected tag must begin with v")?;
    let (version, channel) = match value.split_once("-preview.") {
        Some((version, number)) => {
            if !positive_number(number) {
                return Err("Invalid preview run number".into());
            }
            (version, Channel::Preview)
        }
        None => (value, Channel::Stable),
    };
    let parts: Vec<_> = version.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|p| *p != "0" && !positive_number(p)) {
        return Err("Expected tag must contain a canonical numeric version".into());
    }
    Ok(Arguments {
        expected_tag,
        expected_source,
        report,
        channel,
    })
}

fn positive_number(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
        && value
            .parse::<u64>()
            .is_ok_and(|n| n <= 9_007_199_254_740_991)
}

fn simulated_identity() -> BuildIdentity {
    BuildIdentity {
        version: "0.11.3".into(),
        channel: "preview".into(),
        release_tag: Some("v0.11.3-preview.22".into()),
        source_commit: Some("2a778c5c1036acc65e56330ceaac02958ff3810f".into()),
        run_id: Some("49095968864".into()),
        run_number: Some(22),
    }
}

fn busy(phase: &str) -> bool {
    matches!(
        phase,
        "checking" | "downloading" | "verifying" | "cancelling" | "preparing_install"
    )
}

fn wait_idle(engine: &Arc<Engine>, deadline: Instant) -> Result<UpdateStatus, String> {
    loop {
        let status = engine.status();
        if !busy(&status.phase) {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            return Err("Native updater operation exceeded its bounded wait".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn cancel_active(engine: &Arc<Engine>) {
    let status = engine.status();
    if busy(&status.phase) {
        let _ = engine.cancel(&status.operation_id);
    }
}

fn wait_for_catalog(
    engine: &Arc<Engine>,
    args: &Arguments,
    report: &mut Value,
) -> Result<Release, String> {
    let deadline = Instant::now() + CATALOG_WAIT;
    let mut attempts = 0;
    while Instant::now() < deadline {
        let attempt = Instant::now();
        attempts += 1;
        report["catalogAttempts"] = json!(attempts);
        match engine.check(true) {
            Ok(_) => {
                // A stalled HTTP response cannot consume the entire deployment wait.
                let operation_deadline = (attempt + Duration::from_secs(12)).min(deadline);
                match wait_idle(engine, operation_deadline) {
                    Ok(status) => {
                        report["lastObserved"] = json!({
                            "phase": status.phase, "errorCode": status.error_code,
                            "tag": status.release.as_ref().map(|r| &r.tag),
                            "sourceCommit": status.release.as_ref().map(|r| &r.source_commit)
                        });
                        if let Some(release) = status.release {
                            if release.tag == args.expected_tag {
                                if release.source_commit != args.expected_source {
                                    return Err(
                                        "The expected public tag has a different source commit"
                                            .into(),
                                    );
                                }
                                if status.comparison.as_deref() != Some("newer")
                                    || status.phase != "available"
                                {
                                    return Err("The expected release is not available as an update to the simulated client".into());
                                }
                                if release.package.platform != "linux"
                                    || release.package.architecture != "x64"
                                    || release.package.kind != "appimage"
                                {
                                    return Err(
                                        "The native engine selected an unexpected package".into()
                                    );
                                }
                                report["catalogIdentityMatched"] = json!(true);
                                return Ok(release);
                            }
                        }
                    }
                    Err(_) => cancel_active(engine),
                }
            }
            Err(error) => {
                report["lastObserved"] = json!({"errorCode": error.code, "message": error.message});
            }
        }
        eprintln!(
            "Official catalog attempt {attempts}: {}",
            report["lastObserved"]
        );
        let next = (attempt + CATALOG_INTERVAL).min(deadline);
        if let Some(remaining) = next.checked_duration_since(Instant::now()) {
            thread::sleep(remaining);
        }
    }
    cancel_active(engine);
    Err("The official latest catalog did not match the expected tag and source within eight minutes".into())
}

fn verify_file_again(path: &Path, package: &Package) -> Result<Value, String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.len() != package.size {
        return Err("Completed download is not the expected regular file and size".into());
    }
    let mut stream = File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut bytes = 0_u64;
    let mut buffer = [0_u8; 65536];
    loop {
        let count = stream.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        bytes += count as u64;
        if bytes > package.size {
            return Err("Completed file grew during independent verification".into());
        }
        hash.update(&buffer[..count]);
    }
    let digest = format!("{:x}", hash.finalize());
    if bytes != package.size || digest != package.sha256 {
        return Err("Independent full-file size/SHA-256 verification failed".into());
    }
    Ok(
        json!({"bytes": bytes, "sha256": digest, "fullLengthMatched": true, "fullSha256Matched": true}),
    )
}

struct TemporaryCache(PathBuf);
impl Drop for TemporaryCache {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn verify(args: &Arguments, report: &mut Value) -> Result<(), String> {
    if !cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        return Err("Official AppImage acceptance must run on a native Linux x64 host".into());
    }
    let cache = TemporaryCache(
        std::env::temp_dir().join(format!("opsdeck-official-updater-{}", Uuid::new_v4())),
    );
    fs::create_dir(&cache.0).map_err(|e| e.to_string())?;
    report["freshEmptyCache"] = json!(true);
    let engine = Engine::new(
        cache.0.clone(),
        simulated_identity(),
        "linux",
        "x64",
        Arc::new(|_| {}),
    )
    .map_err(|e| format!("{}: {}", e.code, e.message))?;
    engine
        .configure(PreferenceInput {
            automatic_check: false,
            automatic_download: false,
            channel: args.channel.clone(),
        })
        .map_err(|e| format!("{}: {}", e.code, e.message))?;
    let outcome = (|| {
        let release = wait_for_catalog(&engine, args, report)?;
        report["release"] = json!({
            "tag": release.tag, "sourceCommit": release.source_commit, "version": release.version,
            "channel": release.channel, "package": release.package,
            "downloadUrl": format!("{OFFICIAL_ORIGIN}/downloads/{}/{}", release.tag, release.package.name)
        });
        let started = Instant::now();
        loop {
            match engine.download(&args.expected_tag) {
                Ok(_) => break,
                Err(error)
                    if error.code == "BUSY" && started.elapsed() < Duration::from_secs(2) =>
                {
                    thread::sleep(Duration::from_millis(100))
                }
                Err(error) => return Err(format!("{}: {}", error.code, error.message)),
            }
        }
        let status = wait_idle(&engine, Instant::now() + DOWNLOAD_WAIT)?;
        report["downloadPhase"] = json!(status.phase);
        report["receivedBytes"] = json!(status.downloaded_bytes);
        if status.phase != "ready"
            || status.downloaded_bytes != release.package.size
            || status.total_bytes != Some(release.package.size)
            || status.backup.is_some()
        {
            return Err(format!(
                "Native download did not finish verified: {} / {:?} / {:?}",
                status.phase, status.error_code, status.last_error
            ));
        }
        report["nativeEngineReady"] = json!(true);
        let verified = Arc::new(Mutex::new(None));
        let captured = verified.clone();
        let package = release.package.clone();
        // reveal revalidates the finished file. This callback only reads bytes;
        // it never opens a file manager, installer or downloaded executable.
        engine
            .reveal(
                &args.expected_tag,
                Arc::new(move |path, _source| {
                    let receipt = verify_file_again(path, &package)?;
                    *captured
                        .lock()
                        .map_err(|_| "Verification receipt lock failed")? = Some(receipt);
                    Ok(())
                }),
            )
            .map_err(|e| format!("{}: {}", e.code, e.message))?;
        report["independentFileVerification"] = verified
            .lock()
            .map_err(|_| "Verification receipt lock failed")?
            .take()
            .ok_or("Native engine did not expose a verified completed file")?;
        report["downloadElapsedSeconds"] = json!(started.elapsed().as_secs());
        Ok(())
    })();
    cancel_active(&engine);
    outcome
}

fn main() {
    let values: Vec<String> = std::env::args().skip(1).collect();
    if values == ["--help"] {
        println!("verify_official --expected-tag vVERSION[-preview.RUN] --expected-source-commit SHA --report PATH\nUses the fixed official origin and a simulated v0.11.3-preview.22 client; downloads Linux x64 AppImage without installation.");
        return;
    }
    let args = match arguments(values) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    };
    let started = Instant::now();
    let mut report = json!({
        "schemaVersion": 1, "kind": "native-updater-official-download", "mode": "simulated-old-client",
        "simulatedCurrent": simulated_identity(), "verifierVersion": env!("CARGO_PKG_VERSION"),
        "officialOrigin": OFFICIAL_ORIGIN, "expectedTag": args.expected_tag, "expectedSourceCommit": args.expected_source,
        "startedAt": Utc::now().to_rfc3339(), "catalogWaitLimitSeconds": CATALOG_WAIT.as_secs(),
        "catalogPollIntervalSeconds": CATALOG_INTERVAL.as_secs(), "downloadWaitLimitSeconds": DOWNLOAD_WAIT.as_secs(),
        "freshEmptyCache": false, "installerLaunched": false, "osUpgradeVerified": false, "result": "failed"
    });
    let outcome = verify(&args, &mut report);
    report["completedAt"] = json!(Utc::now().to_rfc3339());
    report["elapsedSeconds"] = json!(started.elapsed().as_secs());
    match &outcome {
        Ok(_) => report["result"] = json!("passed"),
        Err(error) => report["error"] = json!(error),
    }
    let saved = (|| -> Result<(), String> {
        if let Some(parent) = args.report.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut file = File::create(&args.report).map_err(|e| e.to_string())?;
        serde_json::to_writer_pretty(&mut file, &report).map_err(|e| e.to_string())?;
        file.write_all(b"\n").map_err(|e| e.to_string())
    })();
    if let Err(error) = saved {
        eprintln!("Unable to save verification report: {error}");
        std::process::exit(1);
    }
    println!("{}", serde_json::to_string(&report).unwrap());
    if outcome.is_err() {
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(tag: &str) -> Vec<String> {
        [
            "--expected-tag",
            tag,
            "--expected-source-commit",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "--report",
            "receipt.json",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect()
    }

    #[test]
    fn exact_expected_release_and_channel_are_required() {
        assert_eq!(
            arguments(input("v0.12.0-preview.23")).unwrap().channel,
            Channel::Preview
        );
        assert_eq!(
            arguments(input("v0.12.0")).unwrap().channel,
            Channel::Stable
        );
        for tag in [
            "v0.12",
            "v00.12.0",
            "v0.12.0-preview.0",
            "v0.12.0-preview.23/escape",
            "v0.12.0-preview.23\n",
        ] {
            assert!(arguments(input(tag)).is_err());
        }
    }

    #[test]
    fn alternate_origin_and_duplicate_inputs_are_rejected() {
        for key in ["--origin", "--expected-tag"] {
            let mut values = input("v0.12.0-preview.23");
            values.extend([key.to_owned(), "https://other.invalid".into()]);
            assert!(arguments(values).is_err());
        }
    }

    #[test]
    fn simulated_identity_is_explicit_and_fixed() {
        let identity = simulated_identity();
        assert_eq!(identity.release_tag.as_deref(), Some("v0.11.3-preview.22"));
        assert_eq!(
            identity.source_commit.as_deref(),
            Some("2a778c5c1036acc65e56330ceaac02958ff3810f")
        );
        assert_eq!(identity.run_number, Some(22));
        assert_eq!(CATALOG_WAIT.as_secs(), 480);
        assert_eq!(CATALOG_INTERVAL.as_secs(), 15);
    }

    #[test]
    fn completed_file_is_independently_hashed_and_corruption_rejected() {
        let root = TemporaryCache(
            std::env::temp_dir().join(format!("opsdeck-verification-test-{}", Uuid::new_v4())),
        );
        fs::create_dir(&root.0).unwrap();
        let path = root.0.join("fixture.AppImage");
        fs::write(&path, b"offline test fixture").unwrap();
        let package = Package {
            name: "fixture.AppImage".into(),
            size: 20,
            sha256: format!("{:x}", Sha256::digest(b"offline test fixture")),
            kind: "appimage".into(),
            platform: "linux".into(),
            architecture: "x64".into(),
        };
        assert!(verify_file_again(&path, &package).is_ok());
        fs::write(&path, b"Offline test fixture").unwrap();
        assert!(verify_file_again(&path, &package).is_err());
    }
}
