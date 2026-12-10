//! Host and child IPC for native app surfaces. Identity always comes from the calling webview's
//! label, never from a payload.

use std::sync::OnceLock;

use codeterm_client_shell::app_runtime::AppHandle;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, EventTarget};

use super::native;
use super::registry::{
    validate_surface_key, HostViewport, PendingSync, RevealGate, SurfaceRegistry, SurfaceSyncEntry,
};
use crate::app_surface_faults::{AppSurfaceCrashed, EVENT_APP_SURFACE_CRASHED};

pub(super) use crate::main_view::CallerWebview;
use crate::main_view::MAIN_VIEW_LABEL as HOST_WEBVIEW_LABEL;

const EVENT_HOST_TO_CHILD: &str = "app-surface://host";
const EVENT_CHILD_TO_HOST: &str = "app-surface://child";

fn registry() -> &'static Mutex<SurfaceRegistry> {
    static REGISTRY: OnceLock<Mutex<SurfaceRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(Mutex::default)
}

fn pending() -> &'static Mutex<PendingSync> {
    static PENDING: OnceLock<Mutex<PendingSync>> = OnceLock::new();
    PENDING.get_or_init(Mutex::default)
}

fn reveal_gate() -> &'static Mutex<RevealGate> {
    static GATE: OnceLock<Mutex<RevealGate>> = OnceLock::new();
    GATE.get_or_init(Mutex::default)
}

/// Main thread. The host revealed its first full UI: held placements are shown now.
pub(crate) fn host_interactive(app: &AppHandle) {
    let released = reveal_gate().lock().open();
    if !released.is_empty() {
        pending().lock().merge(released);
        apply_pending(app);
    }
}

fn host_viewport() -> &'static Mutex<Option<HostViewport>> {
    static VIEWPORT: OnceLock<Mutex<Option<HostViewport>>> = OnceLock::new();
    VIEWPORT.get_or_init(Mutex::default)
}

/// Placement, relay and lifecycle commands belong to the host page; a child page may only speak
/// for itself through `app_surface_child_event`.
fn require_host(caller: &CallerWebview) -> Result<(), String> {
    if caller.label() == HOST_WEBVIEW_LABEL {
        Ok(())
    } else {
        Err("app surface: only the host page may manage app surfaces".into())
    }
}

fn surface_label(key: &str) -> Result<String, String> {
    registry()
        .lock()
        .get(key)
        .map(|record| record.label.clone())
        .ok_or_else(|| "app surface: unknown surface".to_string())
}

pub(crate) enum SurfaceTeardown {
    /// The host window lives on: close every child webview it holds.
    CloseWebviews,
    /// The host window is destroyed and its child webviews with it.
    ForgetOnly,
}

/// Main thread. Drops every surface of the host; labels come from the live webviews, so a
/// surface the registry no longer knows is closed too.
pub(crate) fn close_all(app: &AppHandle, teardown: SurfaceTeardown) {
    registry().lock().clear();
    pending().lock().clear();
    reveal_gate().lock().close();
    match teardown {
        SurfaceTeardown::CloseWebviews => {
            for label in native::surface_labels(app) {
                if let Err(error) = native::close(app, &label) {
                    log::warn!(target: "app_surfaces", "surface {label} not closed with its host: {error}");
                }
            }
        }
        SurfaceTeardown::ForgetOnly => native::forget_host_window(app),
    }
}

/// The view turns this into "stopped · Reload", the same event the Windows backend raises.
pub(super) fn emit_stopped(app: &AppHandle, app_id: &str) {
    let payload = AppSurfaceCrashed {
        app_ids: vec![app_id.to_owned()],
        origins: Vec::new(),
    };
    if let Err(error) = app.emit_to(
        EventTarget::webview(HOST_WEBVIEW_LABEL),
        EVENT_APP_SURFACE_CRASHED,
        payload,
    ) {
        log::warn!(target: "app_surfaces", "stopped event for '{app_id}' not delivered: {error}");
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MountRequest {
    key: String,
    app_id: String,
    background_color: Option<String>,
}

#[tauri::command]
pub(crate) async fn app_surface_mount(
    app: AppHandle,
    webview: CallerWebview,
    request: MountRequest,
) -> Result<(), String> {
    require_host(&webview)?;
    super::arm_probe_diagnostics();
    let MountRequest {
        key,
        app_id,
        background_color,
    } = request;
    validate_surface_key(&key)?;
    if !crate::app_windows::is_valid_app_id(&app_id) {
        return Err("app surface: invalid app id".into());
    }
    // Remounts of a live surface (dock moves, React remounts) keep its webview and page state.
    let reserved = registry().lock().reserve(&key, &app_id);
    let Some(record) = reserved else {
        return Ok(());
    };
    let created = native::create(&app, &webview, &record, background_color.as_deref()).await;
    let (still_wanted, surfaces) = {
        let registry = registry().lock();
        let still_wanted = registry
            .get(&key)
            .is_some_and(|current| current.label == record.label);
        (still_wanted, registry.surface_count())
    };
    match created {
        Ok(()) if still_wanted => {
            log::debug!(
                "[app-surfaces] created {} for {key}; {surfaces} surfaces",
                record.label
            );
            Ok(())
        }
        // Unmounted while it was being created.
        Ok(()) => native::close(&app, &record.label),
        Err(error) => {
            if still_wanted {
                registry().lock().remove(&key);
            }
            Err(error)
        }
    }
}

#[tauri::command]
pub(crate) async fn app_surface_unmount(
    app: AppHandle,
    webview: CallerWebview,
    key: String,
) -> Result<(), String> {
    require_host(&webview)?;
    let (record, surfaces) = {
        let mut registry = registry().lock();
        let Some(record) = registry.remove(&key) else {
            return Ok(());
        };
        (record, registry.surface_count())
    };
    pending().lock().forget(&key);
    reveal_gate().lock().forget(&key);
    log::debug!(
        "[app-surfaces] closing {} for {key}; {surfaces} surfaces",
        record.label
    );
    native::close(&app, &record.label)
}

#[tauri::command]
pub(crate) async fn app_surface_sync(
    app: AppHandle,
    webview: CallerWebview,
    entries: Vec<SurfaceSyncEntry>,
    viewport: Option<HostViewport>,
) -> Result<(), String> {
    require_host(&webview)?;
    #[cfg(debug_assertions)]
    probe::record_sync();
    if viewport.is_some() {
        *host_viewport().lock() = viewport;
    }
    if !pending().lock().merge(entries) {
        return Ok(());
    }
    let main_thread_app = app.clone();
    app.run_on_main_thread(move || apply_pending(&main_thread_app))
        .map_err(|error| {
            pending().lock().unschedule();
            format!("app surface: placement not scheduled: {error}")
        })
}

/// Main thread: one pass applies the newest placement of every surface that changed.
fn apply_pending(app: &AppHandle) {
    let entries = reveal_gate().lock().pass(pending().lock().take());
    let placements: Vec<(String, SurfaceSyncEntry)> = {
        let registry = registry().lock();
        entries
            .into_iter()
            .filter_map(|entry| {
                registry
                    .get(&entry.key)
                    .map(|record| (record.label.clone(), entry))
            })
            .collect()
    };
    #[cfg(debug_assertions)]
    probe::record_pass(placements.len());
    let viewport = *host_viewport().lock();
    native::apply(app, &placements, viewport);
}

/// DEV-only counters behind `app_surface_probe_report`: placement passes on the main thread and
/// the surfaces they moved, so a report shows at most one native move per surface per host frame.
#[cfg(debug_assertions)]
mod probe {
    use std::sync::atomic::{AtomicU64, Ordering};

    static SYNC_CALLS: AtomicU64 = AtomicU64::new(0);
    static PASSES: AtomicU64 = AtomicU64::new(0);
    static PLACEMENTS: AtomicU64 = AtomicU64::new(0);

    pub(super) fn record_sync() {
        SYNC_CALLS.fetch_add(1, Ordering::Relaxed);
    }

    pub(super) fn record_pass(placements: usize) {
        PASSES.fetch_add(1, Ordering::Relaxed);
        PLACEMENTS.fetch_add(placements as u64, Ordering::Relaxed);
    }

    /// (sync calls, passes, placements) since the previous report.
    pub(super) fn take() -> (u64, u64, u64) {
        (
            SYNC_CALLS.swap(0, Ordering::Relaxed),
            PASSES.swap(0, Ordering::Relaxed),
            PLACEMENTS.swap(0, Ordering::Relaxed),
        )
    }
}

/// DEV only: one log line per probe window with the host page's input and frame timings, the
/// shell's placement counters, and how many surfaces and child webviews exist (leak check).
#[cfg(debug_assertions)]
#[tauri::command]
pub(crate) async fn app_surface_probe_report(
    app: AppHandle,
    webview: CallerWebview,
    report: serde_json::Value,
) -> Result<(), String> {
    require_host(&webview)?;
    if let Some(event) = report.get("dockZones") {
        log::info!(target: "app_surfaces", "dock zones {event}");
        return Ok(());
    }
    let (syncs, passes, placements) = probe::take();
    let registered = registry().lock().surface_count();
    let webviews = native::surface_webview_count(&app);
    log::info!(
        target: "app_surfaces",
        "probe registered={registered} webviews={webviews} syncs={syncs} passes={passes} placements={placements} host={report}"
    );
    Ok(())
}

#[tauri::command]
pub(crate) async fn app_surface_post(
    app: AppHandle,
    webview: CallerWebview,
    key: String,
    message: serde_json::Value,
) -> Result<(), String> {
    require_host(&webview)?;
    let label = surface_label(&key)?;
    app.emit_to(EventTarget::webview(label), EVENT_HOST_TO_CHILD, message)
        .map_err(|error| format!("app surface: post failed: {error}"))
}

#[derive(Clone, Serialize)]
struct ChildEnvelope {
    key: String,
    message: serde_json::Value,
}

/// The sender is the calling webview itself; the payload cannot claim another surface. The host
/// page validates every message field.
#[tauri::command]
pub(crate) async fn app_surface_child_event(
    app: AppHandle,
    webview: CallerWebview,
    message: serde_json::Value,
) -> Result<(), String> {
    let key = registry()
        .lock()
        .by_label(webview.label())
        .map(|record| record.key.clone())
        .ok_or_else(|| "app surface: caller is not an app surface".to_string())?;
    if message.get("kind").and_then(serde_json::Value::as_str) == Some("release-focus") {
        native::focus(&app, HOST_WEBVIEW_LABEL)?;
    }
    app.emit_to(
        EventTarget::webview(HOST_WEBVIEW_LABEL),
        EVENT_CHILD_TO_HOST,
        ChildEnvelope { key, message },
    )
    .map_err(|error| format!("app surface: relay failed: {error}"))
}

#[tauri::command]
pub(crate) async fn app_surface_focus(
    app: AppHandle,
    webview: CallerWebview,
    key: String,
) -> Result<(), String> {
    require_host(&webview)?;
    let label = surface_label(&key)?;
    native::focus(&app, &label)
}

/// A hung child, or one whose page came back after its content process died.
#[tauri::command]
pub(crate) async fn app_surface_report_stopped(
    app: AppHandle,
    webview: CallerWebview,
    key: String,
    unresponsive: Option<bool>,
) -> Result<(), String> {
    require_host(&webview)?;
    let (app_id, label) = registry()
        .lock()
        .get(&key)
        .map(|record| (record.app_id.clone(), record.label.clone()))
        .ok_or_else(|| "app surface: unknown surface".to_string())?;
    emit_stopped(&app, &app_id);
    if unresponsive == Some(true) {
        native::end_process(&app, &label);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn app_surface_snapshot(
    app: AppHandle,
    webview: CallerWebview,
    key: String,
) -> Result<tauri::ipc::Response, String> {
    require_host(&webview)?;
    let label = surface_label(&key)?;
    let started = std::time::Instant::now();
    let still = native::snapshot(&app, &label).await;
    if super::probe_enabled() {
        let outcome = match &still {
            Ok(bytes) => format!("{} bytes", bytes.len()),
            Err(error) => format!("failed: {error}"),
        };
        log::info!(target: "app_surfaces", "still {label} after {} ms: {outcome}", started.elapsed().as_millis());
    }
    still.map(tauri::ipc::Response::new)
}
