//! Local startup evidence. Never records taxpayer, ledger, file or credential data.
use serde::Serialize;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, WebviewWindow};

static FRONTEND_REPORTED: AtomicBool = AtomicBool::new(false);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupStatus<'a> {
    schema_version: u8,
    process_id: u32,
    version: String,
    architecture: &'a str,
    operating_system: &'a str,
    stage: &'a str,
    recorded_at: String,
    build_identity: crate::update_engine::BuildIdentity,
    updater_ready: bool,
    cloud_ready: bool,
}

fn record(app: &AppHandle, stage: &str) -> Result<(), String> {
    let directory = app.path().app_data_dir().map_err(|_| "Startup diagnostics directory is unavailable")?;
    fs::create_dir_all(&directory).map_err(|_| "Startup diagnostics directory cannot be created")?;
    let status = StartupStatus {
        schema_version: 1,
        process_id: std::process::id(),
        version: app.package_info().version.to_string(),
        architecture: std::env::consts::ARCH,
        operating_system: std::env::consts::OS,
        stage,
        recorded_at: chrono::Utc::now().to_rfc3339(),
        build_identity: crate::updater::build_identity(),
        updater_ready: app.try_state::<crate::updater::Updater>().is_some_and(|s| s.0.is_ok()),
        cloud_ready: app.try_state::<crate::cloud_sync::CloudSync>().is_some_and(|s| s.0.is_ok()),
    };
    let bytes = serde_json::to_vec_pretty(&status).map_err(|_| "Startup diagnostics cannot be encoded")?;
    let temporary = directory.join(format!("startup-status-{}.tmp", std::process::id()));
    fs::write(&temporary, bytes).map_err(|_| "Startup diagnostics cannot be written")?;
    fs::rename(&temporary, directory.join("startup-status.json")).map_err(|_| {
        let _ = fs::remove_file(&temporary);
        "Startup diagnostics cannot be replaced".to_string()
    })
}

pub fn record_native_ready(app: &AppHandle) {
    // Diagnostics are useful for support and CI, but cannot prevent book access.
    let _ = record(app, "native-ready");
}

#[tauri::command]
pub fn report_frontend_ready(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main workspace can report startup readiness".to_string());
    }
    if FRONTEND_REPORTED.load(Ordering::Acquire) { return Ok(()); }
    record(&app, "frontend-ready")?;
    FRONTEND_REPORTED.store(true, Ordering::Release);
    Ok(())
}
