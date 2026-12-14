//! Thin native boundary. The renderer supplies intent, never an executable path or URL.
use crate::{
    db,
    update_engine::{BuildIdentity, Engine, FileAction, PreferenceInput, UpdateStatus},
};
use std::{path::Path, sync::Arc};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

pub struct Updater(pub Result<Arc<Engine>, String>);

pub fn build_identity() -> BuildIdentity {
    let optional = |s: &str| (!s.is_empty()).then(|| s.to_owned());
    BuildIdentity {
        version: env!("CARGO_PKG_VERSION").into(),
        channel: env!("OPSDECK_BUILD_CHANNEL").into(),
        release_tag: optional(env!("OPSDECK_RELEASE_TAG")),
        source_commit: optional(env!("OPSDECK_SOURCE_COMMIT")),
        run_id: optional(env!("OPSDECK_BUILD_RUN_ID")),
        run_number: env!("OPSDECK_BUILD_RUN_NUMBER").parse().ok(),
    }
}

pub fn initialize(app: &AppHandle) {
    let handle = app.clone();
    let platform = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        "linux" => "linux",
        other => other,
    };
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let engine = db::app_data_dir(app).and_then(|root| {
        Engine::new(
            root,
            build_identity(),
            platform,
            architecture,
            Arc::new(move |status| {
                // A single main window owns the ledger. Do not broadcast private backup paths.
                let _ = handle.emit_to("main", "opsdeck:update-status", status);
            }),
        )
        .map_err(|e| e.message)
    });
    // Update storage/network problems must not prevent access to existing books.
    app.manage(Updater(engine));
}

fn engine(state: &State<'_, Updater>, window: &WebviewWindow) -> Result<Arc<Engine>, String> {
    if window.label() != "main" {
        return Err("只有主工作区可以管理应用更新。".into());
    }
    state.0.clone()
}

fn result(
    value: Result<UpdateStatus, crate::update_engine::UpdateError>,
) -> Result<UpdateStatus, String> {
    value.map_err(|e| e.message)
}

#[tauri::command]
pub fn updater_status(
    state: State<'_, Updater>,
    window: WebviewWindow,
) -> Result<UpdateStatus, String> {
    Ok(engine(&state, &window)?.status())
}
#[tauri::command]
pub fn updater_check(
    state: State<'_, Updater>,
    window: WebviewWindow,
    manual: bool,
) -> Result<UpdateStatus, String> {
    result(engine(&state, &window)?.check(manual))
}
#[tauri::command]
pub fn updater_configure(
    state: State<'_, Updater>,
    window: WebviewWindow,
    preferences: PreferenceInput,
) -> Result<UpdateStatus, String> {
    result(engine(&state, &window)?.configure(preferences))
}
#[tauri::command]
pub fn updater_download(
    state: State<'_, Updater>,
    window: WebviewWindow,
    release_tag: String,
) -> Result<UpdateStatus, String> {
    result(engine(&state, &window)?.download(&release_tag))
}
#[tauri::command]
pub fn updater_cancel(
    state: State<'_, Updater>,
    window: WebviewWindow,
    operation_id: String,
) -> Result<UpdateStatus, String> {
    result(engine(&state, &window)?.cancel(&operation_id))
}
#[tauri::command]
pub fn updater_skip(
    state: State<'_, Updater>,
    window: WebviewWindow,
    release_tag: Option<String>,
) -> Result<UpdateStatus, String> {
    result(engine(&state, &window)?.skip(release_tag))
}

fn reveal_action(app: AppHandle) -> FileAction {
    Arc::new(move |path: &Path, _source: &str| {
        use tauri_plugin_opener::OpenerExt;
        // Opening a directory never executes the downloaded program.
        let parent = path.parent().ok_or("更新目录不可用。")?;
        app.opener()
            .open_path(parent.to_string_lossy().as_ref(), None::<&str>)
            .map_err(|e| e.to_string())
    })
}
fn install_action(app: AppHandle) -> FileAction {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = app;
        Arc::new(crate::update_engine::update_handoff::open_installer)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        reveal_action(app)
    }
}
#[tauri::command]
pub fn updater_install(
    app: AppHandle,
    state: State<'_, Updater>,
    window: WebviewWindow,
    release_tag: String,
    workspace_key: String,
    expected_revision: i64,
    confirmed: bool,
) -> Result<UpdateStatus, String> {
    result(engine(&state, &window)?.install(
        &release_tag,
        &workspace_key,
        expected_revision,
        confirmed,
        install_action(app),
    ))
}
#[tauri::command]
pub async fn updater_reveal(
    app: AppHandle,
    state: State<'_, Updater>,
    window: WebviewWindow,
    release_tag: String,
) -> Result<UpdateStatus, String> {
    let engine = engine(&state, &window)?;
    tauri::async_runtime::spawn_blocking(move || {
        result(engine.reveal(&release_tag, reveal_action(app)))
    })
    .await
    .map_err(|_| "更新目录无法打开。".to_string())?
}
