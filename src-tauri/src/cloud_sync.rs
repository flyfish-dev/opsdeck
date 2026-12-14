//! Tauri intent-only boundary; network work never runs on the UI thread.
use crate::{
    cloud_engine::{
        CloudStatus, Engine, GeneratedRecovery, History, NativeKeyStore, RestorePreview,
    },
    db,
};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

pub struct CloudSync(pub Result<Arc<Engine>, String>);
pub fn intercept_close(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() != "main" {
        return;
    }
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        if let Some(state) = window.try_state::<CloudSync>() {
            if let Ok(engine) = &state.0 {
                // A failed status read cannot establish that the latest book is
                // safe in the cloud. The existing dialog still permits an
                // explicit local-only exit without blocking access to the book.
                if engine.needs_close_confirmation().unwrap_or(true) {
                    api.prevent_close();
                    let _ = window.emit("opsdeck:cloud-close-requested", ());
                }
            }
        }
    }
}
pub fn initialize(app: &AppHandle) {
    let handle = app.clone();
    let engine = db::app_data_dir(app).and_then(|root| {
        Engine::new(
            root,
            Arc::new(NativeKeyStore),
            Arc::new(move |status| {
                let _ = handle.emit_to("main", "opsdeck:cloud-status", status);
            }),
        )
    });
    if let Ok(engine) = &engine {
        engine.start();
    }
    // Cloud availability must never prevent access to a local financial book.
    app.manage(CloudSync(engine));
}
fn engine(state: &State<'_, CloudSync>, window: &WebviewWindow) -> Result<Arc<Engine>, String> {
    if window.label() != "main" {
        return Err("只有正式主工作区可以管理云端同步。".into());
    }
    state.0.clone()
}
async fn background<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "云同步任务意外结束，本机资料仍保留。".to_string())?
}
#[tauri::command]
pub async fn cloud_status(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.status()).await
}
#[tauri::command]
pub async fn cloud_generate_recovery(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    invitation: String,
) -> Result<GeneratedRecovery, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.generate_recovery(&invitation)).await
}
#[tauri::command]
pub async fn cloud_connect(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    recovery_key: String,
    invitation: Option<String>,
    confirmed: bool,
    remember: bool,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || {
        let recovery_key = zeroize::Zeroizing::new(recovery_key);
        let invitation = invitation.map(zeroize::Zeroizing::new);
        engine.connect(
            &recovery_key,
            invitation.as_deref().map(String::as_str),
            confirmed,
            remember,
        )
    })
    .await
}
#[tauri::command]
pub async fn cloud_unlock(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    recovery_key: String,
    remember: bool,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || {
        let key = zeroize::Zeroizing::new(recovery_key);
        engine.unlock(&key, remember)
    })
    .await
}
#[tauri::command]
pub async fn cloud_pause(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    paused: bool,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.pause(paused)).await
}
#[tauri::command]
pub async fn cloud_sync(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.sync()).await
}
#[tauri::command]
pub async fn cloud_history(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    cursor: Option<String>,
) -> Result<History, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.history(cursor.as_deref())).await
}
#[tauri::command]
pub async fn cloud_prepare_restore(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    snapshot_id: String,
    expected_revision: i64,
) -> Result<RestorePreview, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.prepare_restore(&snapshot_id, expected_revision)).await
}
#[tauri::command]
pub async fn cloud_cancel_restore(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    token: String,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.cancel_restore(&token)).await
}
#[tauri::command]
pub async fn cloud_validate_restore(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    token: String,
    expected_revision: i64,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.validate_restore(&token, expected_revision)).await
}
#[tauri::command]
pub async fn cloud_finish_restore(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    token: String,
    applied_revision: i64,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || engine.finish_restore(&token, applied_revision)).await
}
#[tauri::command]
pub async fn cloud_keep_local(
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    expected_head_snapshot_id: Option<String>,
    expected_revision: i64,
    confirmed: bool,
) -> Result<CloudStatus, String> {
    let engine = engine(&state, &window)?;
    background(move || {
        engine.keep_local(
            expected_head_snapshot_id.as_deref(),
            expected_revision,
            confirmed,
        )
    })
    .await
}
#[tauri::command]
pub async fn cloud_exit(
    app: AppHandle,
    state: State<'_, CloudSync>,
    window: WebviewWindow,
    allow_unsynced: bool,
    confirmed: bool,
) -> Result<(), String> {
    if !confirmed {
        return Err("请先确认本机与云端资料的保存状态。".into());
    }
    let engine = engine(&state, &window)?;
    background(move || {
        if !allow_unsynced {
            engine.sync()?;
            if engine.needs_close_confirmation()? {
                return Err(
                    "仍有资料尚未获得云端确认，请解决同步问题，或明确选择仅保留本机并退出。".into(),
                );
            }
        }
        app.exit(0);
        Ok(())
    })
    .await
}
