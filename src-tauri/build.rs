use std::env;

fn main() {
    let keys = [
        "OPSDECK_BUILD_CHANNEL",
        "OPSDECK_RELEASE_TAG",
        "OPSDECK_SOURCE_COMMIT",
        "OPSDECK_BUILD_RUN_ID",
        "OPSDECK_BUILD_RUN_NUMBER",
    ];
    for key in keys {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let present = keys.iter().filter(|key| env::var(key).is_ok()).count();
    assert!(
        present == 0 || present == keys.len(),
        "Updater build identity must be complete"
    );
    let channel = env::var(keys[0]).unwrap_or_else(|_| "development".into());
    assert!(
        matches!(channel.as_str(), "development" | "preview" | "stable"),
        "Invalid updater build channel"
    );
    let tag = env::var(keys[1]).unwrap_or_default();
    let source = env::var(keys[2]).unwrap_or_default();
    let run_id = env::var(keys[3]).unwrap_or_default();
    let run_number = env::var(keys[4]).unwrap_or_default();
    let number = |s: &str| {
        !s.starts_with('0')
            && s.parse::<u64>()
                .is_ok_and(|n| n > 0 && n <= 9_007_199_254_740_991)
    };
    assert!(
        source.is_empty()
            || (source.len() == 40
                && source
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))),
        "Invalid updater source commit"
    );
    assert!(
        run_id.is_empty() == run_number.is_empty(),
        "Incomplete updater run identity"
    );
    assert!(
        run_id.is_empty() || (number(&run_id) && number(&run_number)),
        "Invalid updater run identity"
    );
    if channel == "development" {
        assert!(
            tag.is_empty(),
            "Development builds cannot claim a release tag"
        );
    } else {
        assert!(
            !source.is_empty() && !run_id.is_empty(),
            "Official updater builds require source and run identity"
        );
        let version = env::var("CARGO_PKG_VERSION").expect("Cargo package version");
        let expected = if channel == "preview" {
            format!("v{version}-preview.{run_number}")
        } else {
            format!("v{version}")
        };
        assert_eq!(tag, expected, "Updater release tag differs from this build");
    }
    for (key, value) in keys.iter().zip([channel, tag, source, run_id, run_number]) {
        println!("cargo:rustc-env={key}={value}");
    }
    tauri_build::build()
}
