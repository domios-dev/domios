use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use codeterm_client_shell::app_runtime::{AppHandle, Window};
use codeterm_util::attachments::{
    save_with_prefixed_name, EvictionPolicy, CHAT_UPLOAD_CACHE_BYTES,
};
use parking_lot::Mutex;
use tauri::{Emitter, Manager};

pub(crate) mod hotkey;
#[cfg(all(unix, not(target_os = "macos")))]
mod linux_capture;
#[cfg(all(unix, not(target_os = "macos")))]
mod linux_hotkey;
#[cfg(target_os = "macos")]
mod macos_capture;
#[cfg(target_os = "macos")]
mod macos_hotkey;
mod overlay;
pub(crate) mod types;
#[cfg(windows)]
mod windows_capture;
#[cfg(windows)]
mod windows_hotkey;

use types::{
    crop_rgba_to_png, BeginCaptureResponse, CapturedEventPayload, DesktopSnapshot,
    GlobalHotkeyResponse, OverlaySessionState,
};

const EVENT_CAPTURED: &str = "screenshot-captured";
const EVENT_SESSION_UPDATED: &str = "screenshot-session-updated";
const EVENT_ACTIVE_MONITOR: &str = "screenshot-active-monitor";

struct ActiveSession {
    session_id: String,
    tab_id: Option<String>,
    hide_domios: bool,
    from_global_hotkey: bool,
    main_was_visible: bool,
    revision: u64,
    snapshot: DesktopSnapshot,
}

static ACTIVE_SESSION: OnceLock<Mutex<Option<ActiveSession>>> = OnceLock::new();
static CLOSING_OVERLAYS: AtomicBool = AtomicBool::new(false);

fn session_slot() -> &'static Mutex<Option<ActiveSession>> {
    ACTIVE_SESSION.get_or_init(|| Mutex::new(None))
}

pub(crate) fn shutdown_global_hotkey() {
    hotkey::shutdown();
}

pub(crate) fn is_overlay_window(label: &str) -> bool {
    overlay::is_overlay_label(label)
}

pub(crate) fn handle_overlay_window_event(window: &Window, event: &tauri::WindowEvent) {
    if CLOSING_OVERLAYS.load(Ordering::Acquire) {
        return;
    }
    if matches!(
        event,
        tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
    ) {
        let app = window.app_handle().clone();
        cancel_active_session(&app, None);
    }
}

async fn capture_platform_desktop(app: &AppHandle) -> Result<DesktopSnapshot, String> {
    #[cfg(windows)]
    {
        let _ = app;
        tokio::task::spawn_blocking(windows_capture::capture_desktop_snapshot)
            .await
            .map_err(|err| format!("Capture task interrupted: {err}"))?
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        tokio::task::spawn_blocking(macos_capture::capture_desktop_snapshot)
            .await
            .map_err(|err| format!("Capture task interrupted: {err}"))?
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        linux_capture::capture_x11_desktop(app).await
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = app;
        Err("Native screen capture is unavailable on this platform.".into())
    }
}

fn sync_compositor_after_window_change() {
    #[cfg(windows)]
    windows_capture::flush_compositor();
}

fn set_main_window_visible(app: &AppHandle, visible: bool) -> bool {
    let Some(main_win) = crate::main_view::main_view(app) else {
        return false;
    };
    let was_visible = main_win.is_visible().unwrap_or(false);
    if visible {
        let _ = main_win.show();
    } else if was_visible {
        let _ = main_win.hide();
    }
    was_visible
}

fn close_overlays_cleanly(app: &AppHandle) {
    CLOSING_OVERLAYS.store(true, Ordering::Release);
    overlay::close_all_overlays(app);
    CLOSING_OVERLAYS.store(false, Ordering::Release);
}

fn cancel_active_session(app: &AppHandle, expected_session_id: Option<&str>) {
    let taken = {
        let mut guard = session_slot().lock();
        let matches = match (guard.as_ref(), expected_session_id) {
            (Some(s), Some(id)) => s.session_id == id,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if matches {
            guard.take()
        } else {
            None
        }
    };
    let Some(session) = taken else {
        return;
    };
    let app_clone = app.clone();
    let restore_main = session.hide_domios && session.main_was_visible;
    let activate_main = restore_main && !session.from_global_hotkey;
    let _ = app.run_on_main_thread(move || {
        close_overlays_cleanly(&app_clone);
        if activate_main {
            let _ = crate::startup::desktop_lifecycle::show_or_create(&app_clone);
        } else if restore_main {
            set_main_window_visible(&app_clone, true);
        }
    });
}

#[tauri::command]
pub(crate) async fn screenshot_begin(
    app: AppHandle,
    tab_id: Option<String>,
    hide_domios: bool,
    from_global_hotkey: bool,
) -> Result<BeginCaptureResponse, String> {
    // Cancel any previous unfinished session before starting a new one.
    cancel_active_session(&app, None);

    #[cfg(target_os = "macos")]
    if !macos_capture::has_screen_recording_permission() {
        return Ok(BeginCaptureResponse::PermissionRequired {
            settings_url: macos_capture::SCREEN_RECORDING_SETTINGS_URL.to_owned(),
        });
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    if linux_capture::is_wayland() {
        let was_visible = if hide_domios {
            let app_clone = app.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            let _ = app.run_on_main_thread(move || {
                let _ = tx.send(set_main_window_visible(&app_clone, false));
            });
            rx.await.unwrap_or(false)
        } else {
            false
        };
        let outcome = linux_capture::capture_wayland_portal(&app).await;
        match outcome {
            Ok(BeginCaptureResponse::Captured { path }) => {
                crate::startup::desktop_lifecycle::activate(&app);
                return Ok(BeginCaptureResponse::Captured { path });
            }
            Ok(other) => {
                if hide_domios && was_visible {
                    let app_clone = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        set_main_window_visible(&app_clone, true);
                    });
                }
                return Ok(other);
            }
            Err(err) => {
                if hide_domios && was_visible {
                    let app_clone = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        set_main_window_visible(&app_clone, true);
                    });
                }
                return Err(err);
            }
        }
    }

    let main_was_visible = {
        let app_clone = app.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = app.run_on_main_thread(move || {
            let was = if hide_domios {
                set_main_window_visible(&app_clone, false)
            } else {
                crate::main_view::main_view(&app_clone)
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false)
            };
            let _ = tx.send(was);
        });
        let was = rx.await.unwrap_or(false);
        if hide_domios && was {
            tokio::task::spawn_blocking(sync_compositor_after_window_change)
                .await
                .ok();
        }
        was
    };

    let snapshot = match capture_platform_desktop(&app).await {
        Ok(snap) => snap,
        Err(message) => {
            if hide_domios && main_was_visible {
                let app_clone = app.clone();
                let _ = app.run_on_main_thread(move || {
                    set_main_window_visible(&app_clone, true);
                });
            }
            return Ok(BeginCaptureResponse::Error { message });
        }
    };

    let session_id = uuid::Uuid::new_v4().simple().to_string();
    let monitor_targets: Vec<_> = snapshot
        .monitors
        .iter()
        .map(|m| (m.descriptor.clone(), m.overlay_logical_rect))
        .collect();
    let cursor_monitor_id = snapshot.cursor_monitor_id.clone();

    *session_slot().lock() = Some(ActiveSession {
        session_id: session_id.clone(),
        tab_id,
        hide_domios,
        from_global_hotkey,
        main_was_visible,
        revision: 1,
        snapshot,
    });

    let app_clone = app.clone();
    let open_session_id = session_id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let outcome = overlay::open_overlays(
            &app_clone,
            &open_session_id,
            &monitor_targets,
            &cursor_monitor_id,
        );
        let _ = tx.send(outcome);
    })
    .map_err(|err| format!("Failed to schedule overlay creation: {err}"))?;

    if let Err(message) = rx
        .await
        .map_err(|_| "Overlay creation channel closed".to_string())?
    {
        cancel_active_session(&app, Some(&session_id));
        return Ok(BeginCaptureResponse::Error { message });
    }

    Ok(BeginCaptureResponse::Overlay { session_id })
}

#[tauri::command]
pub(crate) fn screenshot_session_state(
    session_id: String,
    monitor_id: String,
) -> Result<OverlaySessionState, String> {
    let guard = session_slot().lock();
    let session = guard
        .as_ref()
        .filter(|s| s.session_id == session_id)
        .ok_or_else(|| "Screenshot session is no longer active".to_string())?;
    let monitor = session
        .snapshot
        .monitors
        .iter()
        .find(|m| m.descriptor.id == monitor_id)
        .ok_or_else(|| format!("Monitor '{monitor_id}' not found in capture session"))?;
    Ok(OverlaySessionState {
        session_id: session.session_id.clone(),
        monitor: monitor.descriptor.clone(),
        windows: session.snapshot.windows.clone(),
        hide_domios: session.hide_domios,
        cursor_active: session.snapshot.cursor_monitor_id == monitor_id,
        revision: session.revision,
    })
}

#[tauri::command]
pub(crate) fn screenshot_monitor_image(
    session_id: String,
    monitor_id: String,
) -> Result<tauri::ipc::Response, String> {
    let guard = session_slot().lock();
    let session = guard
        .as_ref()
        .filter(|s| s.session_id == session_id)
        .ok_or_else(|| "Screenshot session is no longer active".to_string())?;
    let monitor = session
        .snapshot
        .monitors
        .iter()
        .find(|m| m.descriptor.id == monitor_id)
        .ok_or_else(|| format!("Monitor '{monitor_id}' not found in capture session"))?;
    Ok(tauri::ipc::Response::new(monitor.preview_png.clone()))
}

#[tauri::command]
pub(crate) fn screenshot_focus_monitor(
    app: AppHandle,
    session_id: String,
    monitor_id: String,
) -> Result<(), String> {
    let index = {
        let mut guard = session_slot().lock();
        let Some(session) = guard.as_mut().filter(|s| s.session_id == session_id) else {
            return Ok(());
        };
        session.snapshot.cursor_monitor_id = monitor_id.clone();
        session
            .snapshot
            .monitors
            .iter()
            .position(|m| m.descriptor.id == monitor_id)
    };
    let _ = app.emit(
        EVENT_ACTIVE_MONITOR,
        serde_json::json!({ "sessionId": session_id, "monitorId": monitor_id }),
    );
    if let Some(index) = index {
        let app_clone = app.clone();
        let _ = app.run_on_main_thread(move || {
            overlay::focus_monitor_overlay(&app_clone, index);
        });
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn screenshot_set_hide_domios(
    app: AppHandle,
    session_id: String,
    hide_domios: bool,
) -> Result<(), String> {
    let (main_was_visible, previous_hide_domios) = {
        let guard = session_slot().lock();
        let Some(session) = guard.as_ref().filter(|s| s.session_id == session_id) else {
            return Ok(());
        };
        if session.hide_domios == hide_domios {
            return Ok(());
        }
        (session.main_was_visible, session.hide_domios)
    };

    let app_hide = app.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = app.run_on_main_thread(move || {
        overlay::set_overlays_visible(&app_hide, false);
        if main_was_visible {
            set_main_window_visible(&app_hide, !hide_domios);
        }
        let _ = tx.send(());
    });
    let _ = rx.await;

    tokio::task::spawn_blocking(sync_compositor_after_window_change)
        .await
        .ok();
    let snapshot = match capture_platform_desktop(&app).await {
        Ok(snap) => snap,
        Err(err) => {
            let app_restore = app.clone();
            let _ = app.run_on_main_thread(move || {
                if main_was_visible {
                    set_main_window_visible(&app_restore, !previous_hide_domios);
                }
                overlay::set_overlays_visible(&app_restore, true);
            });
            return Err(err);
        }
    };

    let revision = {
        let mut guard = session_slot().lock();
        let Some(session) = guard.as_mut().filter(|s| s.session_id == session_id) else {
            return Ok(());
        };
        session.hide_domios = hide_domios;
        session.revision += 1;
        session.snapshot = snapshot;
        session.revision
    };

    let app_show = app.clone();
    let _ = app.run_on_main_thread(move || {
        overlay::set_overlays_visible(&app_show, true);
    });
    let _ = app.emit(
        EVENT_SESSION_UPDATED,
        serde_json::json!({
            "sessionId": session_id,
            "revision": revision,
            "hideDomios": hide_domios,
        }),
    );
    Ok(())
}

#[tauri::command]
pub(crate) async fn screenshot_confirm(
    app: AppHandle,
    session_id: String,
    monitor_id: String,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<String, String> {
    let taken = {
        let mut guard = session_slot().lock();
        match guard.as_ref() {
            Some(s) if s.session_id == session_id => guard.take(),
            _ => None,
        }
    };
    let session = taken.ok_or_else(|| "Screenshot session is no longer active".to_string())?;

    let app_close = app.clone();
    let _ = app.run_on_main_thread(move || {
        close_overlays_cleanly(&app_close);
    });

    let Some(monitor) = session
        .snapshot
        .monitors
        .into_iter()
        .find(|m| m.descriptor.id == monitor_id)
    else {
        if session.hide_domios && session.main_was_visible {
            crate::startup::desktop_lifecycle::activate(&app);
        }
        return Err(format!("Monitor '{monitor_id}' not found"));
    };

    let saved = tokio::task::spawn_blocking(move || -> Result<String, String> {
        let png_bytes = crop_rgba_to_png(
            &monitor.rgba,
            monitor.descriptor.width,
            monitor.descriptor.height,
            x,
            y,
            width,
            height,
        )?;
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let path = save_with_prefixed_name(
            "chat",
            &format!("screenshot-{ts}.png"),
            &png_bytes,
            EvictionPolicy::MaxBytes(CHAT_UPLOAD_CACHE_BYTES),
        )?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|err| format!("Screenshot encode task failed: {err}"));

    let saved_path = match saved {
        Ok(Ok(path)) => path,
        Ok(Err(err)) | Err(err) => {
            if session.hide_domios && session.main_was_visible {
                crate::startup::desktop_lifecycle::activate(&app);
            }
            return Err(err);
        }
    };

    // Bring Domios forward so the target chat composer receives focus and the Draw bubble appears.
    crate::startup::desktop_lifecycle::activate(&app);
    let _ = app.emit(
        EVENT_CAPTURED,
        CapturedEventPayload {
            tab_id: session.tab_id,
            path: saved_path.clone(),
            from_global_hotkey: session.from_global_hotkey,
        },
    );
    Ok(saved_path)
}

#[tauri::command]
pub(crate) fn screenshot_cancel(app: AppHandle, session_id: String) -> Result<(), String> {
    cancel_active_session(&app, Some(&session_id));
    Ok(())
}

#[tauri::command]
pub(crate) async fn screenshot_set_global_hotkey(
    app: AppHandle,
    shortcut: String,
) -> Result<GlobalHotkeyResponse, String> {
    tokio::task::spawn_blocking(move || hotkey::set_global_hotkey(&app, &shortcut))
        .await
        .map_err(|err| format!("Global hotkey update interrupted: {err}"))
}

#[tauri::command]
pub(crate) fn screenshot_request_permission() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(macos_capture::request_screen_recording_permission())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(true)
    }
}
