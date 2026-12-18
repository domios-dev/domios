use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use codeterm_client_shell::app_runtime::{AppHandle, Window};
use codeterm_util::attachments::{
    save_with_prefixed_name, EvictionPolicy, CHAT_UPLOAD_CACHE_BYTES,
};
use parking_lot::Mutex;
use tauri::{Emitter, Manager};

mod clipboard;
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
pub(crate) mod recording;
pub(crate) mod types;
#[cfg(windows)]
mod windows_capture;
#[cfg(windows)]
mod windows_hotkey;

use types::{
    crop_rgba_and_encode_png, BeginCaptureResponse, CapturedEventPayload, ClearPayload,
    CroppedImage, DesktopSnapshot, GlobalHotkeyResponse, OverlaySessionState, RevealPayload,
    SessionStartPayload,
};

const EVENT_CAPTURED: &str = "screenshot-captured";
const EVENT_SESSION_START: &str = "screenshot-session-start";
const EVENT_REVEAL: &str = "screenshot-reveal";
const EVENT_CLEAR: &str = "screenshot-clear";

struct ActiveSession {
    session_id: String,
    tab_id: Option<String>,
    /// The confirmed selection starts a screen recording instead of saving a still.
    record: bool,
    hide_domios: bool,
    from_global_hotkey: bool,
    hid_main_window: bool,
    paint_visible_while_cloaked: bool,
    started_at: Instant,
    capture_ms: u128,
    expected_monitors: usize,
    ready_monitors: HashSet<String>,
    revealed: bool,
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

pub(crate) fn destroy_all_overlays(app: &AppHandle) {
    recording::shutdown();
    CLOSING_OVERLAYS.store(true, Ordering::Release);
    *session_slot().lock() = None;
    overlay::destroy_all_overlays(app);
    CLOSING_OVERLAYS.store(false, Ordering::Release);
}

pub(crate) fn is_overlay_window(label: &str) -> bool {
    overlay::is_overlay_label(label)
}

pub(crate) fn handle_overlay_window_event(window: &Window, event: &tauri::WindowEvent) {
    if CLOSING_OVERLAYS.load(Ordering::Acquire) || recording::is_control_label(window.label()) {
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

async fn capture_platform_desktop(
    app: &AppHandle,
    hide_domios: bool,
) -> Result<DesktopSnapshot, String> {
    #[cfg(windows)]
    {
        let _ = (app, hide_domios);
        tokio::task::spawn_blocking(windows_capture::capture_desktop_snapshot)
            .await
            .map_err(|err| format!("Capture task interrupted: {err}"))?
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        tokio::task::spawn_blocking(move || macos_capture::capture_desktop_snapshot(hide_domios))
            .await
            .map_err(|err| format!("Capture task interrupted: {err}"))?
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = hide_domios;
        linux_capture::capture_x11_desktop(app).await
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (app, hide_domios);
        Err("Native screen capture is unavailable on this platform.".into())
    }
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

#[cfg(windows)]
fn set_main_window_excluded_from_capture(app: &AppHandle, exclude: bool) -> bool {
    let Some(main_win) = crate::main_view::main_view(app) else {
        return false;
    };
    let Ok(raw_hwnd) = main_win.hwnd() else {
        return false;
    };
    let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0);
    windows_capture::set_window_excluded_from_capture(hwnd, exclude)
}

#[cfg(windows)]
struct CaptureExclusionGuard {
    app: AppHandle,
    active: bool,
}

#[cfg(windows)]
impl Drop for CaptureExclusionGuard {
    fn drop(&mut self) {
        if self.active {
            let app = self.app.clone();
            let _ = self.app.run_on_main_thread(move || {
                let _ = set_main_window_excluded_from_capture(&app, false);
            });
        }
    }
}

fn hide_overlays_cleanly(app: &AppHandle, session_id: &str) {
    CLOSING_OVERLAYS.store(true, Ordering::Release);
    overlay::hide_all_overlays(app);
    CLOSING_OVERLAYS.store(false, Ordering::Release);
    let _ = app.emit(
        EVENT_CLEAR,
        ClearPayload {
            session_id: session_id.to_owned(),
        },
    );
}

fn take_active_session(expected_session_id: Option<&str>) -> Option<ActiveSession> {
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
}

fn cancel_active_session(app: &AppHandle, expected_session_id: Option<&str>) {
    let Some(session) = take_active_session(expected_session_id) else {
        return;
    };
    if session.record {
        recording::emit_cancelled(app, session.tab_id.clone());
    }
    let app_clone = app.clone();
    let session_id = session.session_id;
    let restore_main = session.hid_main_window;
    let activate_main = restore_main && !session.from_global_hotkey;
    let _ = app.run_on_main_thread(move || {
        hide_overlays_cleanly(&app_clone, &session_id);
        if activate_main {
            let _ = crate::startup::desktop_lifecycle::show_or_create(&app_clone);
        } else if restore_main {
            set_main_window_visible(&app_clone, true);
        }
    });
}

async fn cancel_active_session_and_wait(app: &AppHandle) {
    let Some(session) = take_active_session(None) else {
        return;
    };
    if session.record {
        recording::emit_cancelled(app, session.tab_id.clone());
    }
    let app_clone = app.clone();
    let session_id = session.session_id;
    let restore_main = session.hid_main_window;
    let (tx, rx) = tokio::sync::oneshot::channel();
    if app
        .run_on_main_thread(move || {
            hide_overlays_cleanly(&app_clone, &session_id);
            if restore_main {
                set_main_window_visible(&app_clone, true);
            }
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.await;
    }
}

#[tauri::command]
pub(crate) async fn screenshot_begin(
    app: AppHandle,
    tab_id: Option<String>,
    hide_domios: bool,
    from_global_hotkey: bool,
    record: Option<bool>,
) -> Result<BeginCaptureResponse, String> {
    let started_at = Instant::now();
    // Wait for any previous unfinished session's overlay hide/clear to settle before starting a new one.
    cancel_active_session_and_wait(&app).await;

    let record = record.unwrap_or(false);
    if record {
        let refusal = if recording::is_active() {
            Some("A recording is already running.".to_owned())
        } else {
            recording::unavailable_reason()
        };
        if let Some(message) = refusal {
            return Ok(BeginCaptureResponse::Error { message });
        }
    }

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
            Ok(linux_capture::WaylandCaptureOutcome::Captured { path, png_bytes }) => {
                crate::startup::desktop_lifecycle::activate(&app);
                clipboard::copy_captured_image_async(
                    &app,
                    clipboard::ClipboardImage::EncodedPng(png_bytes),
                );
                return Ok(BeginCaptureResponse::Captured { path });
            }
            Ok(linux_capture::WaylandCaptureOutcome::Other(other)) => {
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

    // Hide Domios without a visible blink where the OS allows capture-exclusion:
    // - Windows: SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) (falls back to hide on < Win10 2004).
    // - macOS: CGWindowListCreateImageFromArray excludes Domios windows without hiding.
    // - Linux X11: falls back to hiding the main window when hide_domios is enabled.
    let (used_affinity_exclusion, hid_main_window) = if hide_domios {
        #[cfg(windows)]
        {
            let app_clone = app.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            let _ = app.run_on_main_thread(move || {
                let excluded = set_main_window_excluded_from_capture(&app_clone, true);
                let hid = if excluded {
                    false
                } else {
                    set_main_window_visible(&app_clone, false)
                };
                let _ = tx.send((excluded, hid));
            });
            let (excluded, hid) = rx.await.unwrap_or((false, false));
            if hid {
                tokio::task::spawn_blocking(windows_capture::flush_compositor)
                    .await
                    .ok();
            }
            (excluded, hid)
        }
        #[cfg(target_os = "macos")]
        {
            (false, false)
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let app_clone = app.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            let _ = app.run_on_main_thread(move || {
                let _ = tx.send(set_main_window_visible(&app_clone, false));
            });
            (false, rx.await.unwrap_or(false))
        }
    } else {
        (false, false)
    };

    #[cfg(windows)]
    let _exclusion_guard = CaptureExclusionGuard {
        app: app.clone(),
        active: used_affinity_exclusion,
    };
    #[cfg(not(windows))]
    let _ = used_affinity_exclusion;

    let capture_result = capture_platform_desktop(&app, hide_domios).await;

    #[cfg(windows)]
    drop(_exclusion_guard);

    let snapshot = match capture_result {
        Ok(snap) => snap,
        Err(message) => {
            if hid_main_window {
                let app_clone = app.clone();
                let _ = app.run_on_main_thread(move || {
                    set_main_window_visible(&app_clone, true);
                });
            }
            return Ok(BeginCaptureResponse::Error { message });
        }
    };

    let capture_ms = started_at.elapsed().as_millis();
    let session_id = uuid::Uuid::new_v4().simple().to_string();
    let monitor_targets: Vec<_> = snapshot
        .monitors
        .iter()
        .map(|m| (m.descriptor.clone(), m.overlay_logical_rect))
        .collect();
    let expected_monitors = monitor_targets.len();

    *session_slot().lock() = Some(ActiveSession {
        session_id: session_id.clone(),
        tab_id,
        record,
        hide_domios,
        from_global_hotkey,
        hid_main_window,
        paint_visible_while_cloaked: cfg!(windows),
        started_at,
        capture_ms,
        expected_monitors,
        ready_monitors: HashSet::with_capacity(expected_monitors),
        revealed: false,
        snapshot,
    });

    let app_clone = app.clone();
    let open_session_id = session_id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let outcome = overlay::prepare_overlays(&app_clone, &open_session_id, &monitor_targets);
        let _ = tx.send(outcome);
    })
    .map_err(|err| format!("Failed to schedule overlay creation: {err}"))?;

    let (reused, all_cloaked) = match rx
        .await
        .map_err(|_| "Overlay creation channel closed".to_string())?
    {
        Ok(outcome) => outcome,
        Err(message) => {
            cancel_active_session(&app, Some(&session_id));
            return Ok(BeginCaptureResponse::Error { message });
        }
    };

    if let Some(session) = session_slot()
        .lock()
        .as_mut()
        .filter(|s| s.session_id == session_id)
    {
        session.paint_visible_while_cloaked = all_cloaked;
    }

    if !reused.is_empty() {
        let _ = app.emit(
            EVENT_SESSION_START,
            SessionStartPayload {
                session_id: session_id.clone(),
                assignments: reused,
            },
        );
    }

    Ok(BeginCaptureResponse::Overlay { session_id })
}

#[tauri::command]
pub(crate) fn screenshot_session_state(
    session_id: String,
    monitor_id: String,
    slot: Option<usize>,
) -> Result<OverlaySessionState, String> {
    let guard = session_slot().lock();
    let session = guard
        .as_ref()
        .ok_or_else(|| "Screenshot session is no longer active".to_string())?;
    let monitor = if session.session_id == session_id {
        session
            .snapshot
            .monitors
            .iter()
            .find(|m| m.descriptor.id == monitor_id)
            .ok_or_else(|| format!("Monitor '{monitor_id}' not found in capture session"))?
    } else if let Some(slot_index) = slot {
        // A newly created overlay that booted after session replacement adopts the live session for its slot.
        session.snapshot.monitors.get(slot_index).ok_or_else(|| {
            format!("Monitor slot {slot_index} not found in active capture session")
        })?
    } else {
        return Err("Screenshot session is no longer active".to_string());
    };
    Ok(OverlaySessionState {
        session_id: session.session_id.clone(),
        monitor: monitor.descriptor.clone(),
        windows: session.snapshot.windows.clone(),
        hide_domios: session.hide_domios,
        paint_visible_while_cloaked: session.paint_visible_while_cloaked,
    })
}

/// Returns raw RGBA8 monitor pixels (`width * height * 4` bytes) with zero PNG encode/decode overhead.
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
    Ok(tauri::ipc::Response::new(monitor.rgba.clone()))
}

/// Called by each monitor overlay once its raw RGBA8 canvas has been painted and committed.
/// Once all monitors report ready, reveals every overlay simultaneously in one main-thread batch.
#[tauri::command]
pub(crate) fn screenshot_overlay_ready(
    app: AppHandle,
    session_id: String,
    monitor_id: String,
) -> Result<bool, String> {
    let reveal_target = {
        let mut guard = session_slot().lock();
        let Some(session) = guard.as_mut().filter(|s| s.session_id == session_id) else {
            return Ok(false);
        };
        session.ready_monitors.insert(monitor_id);
        if session.revealed {
            return Ok(true);
        }
        if session.ready_monitors.len() < session.expected_monitors {
            return Ok(false);
        }
        session.revealed = true;
        let total_ms = session.started_at.elapsed().as_millis();
        let capture_ms = session.capture_ms;
        let monitor_count = session.expected_monitors;
        let cursor_idx = session
            .snapshot
            .monitors
            .iter()
            .position(|m| m.descriptor.id == session.snapshot.cursor_monitor_id)
            .unwrap_or(0);
        log::debug!(
            "[screenshot] reveal: monitors={monitor_count} capture_ms={capture_ms} total_ms={total_ms}"
        );
        Some((monitor_count, cursor_idx))
    };

    if let Some((monitor_count, cursor_idx)) = reveal_target {
        let _ = app.emit(
            EVENT_REVEAL,
            RevealPayload {
                session_id: session_id.clone(),
            },
        );
        let app_clone = app.clone();
        let expected_id = session_id;
        let _ = app.run_on_main_thread(move || {
            let still_active = session_slot()
                .lock()
                .as_ref()
                .is_some_and(|s| s.session_id == expected_id && s.revealed);
            if still_active {
                overlay::reveal_all_overlays(&app_clone, monitor_count, cursor_idx);
            }
        });
        return Ok(true);
    }
    Ok(false)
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
    if let Some(index) = index {
        let app_clone = app.clone();
        let _ = app.run_on_main_thread(move || {
            overlay::focus_monitor_overlay(&app_clone, index);
        });
    }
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

    if session.record {
        record_selection(app, session, monitor_id, (x, y, width, height)).await?;
        return Ok(String::new());
    }

    // Close all overlays and bring Domios forward in one immediate step before PNG encoding.
    let app_close = app.clone();
    let closing_id = session.session_id.clone();
    let _ = app.run_on_main_thread(move || {
        hide_overlays_cleanly(&app_close, &closing_id);
        crate::startup::desktop_lifecycle::activate(&app_close);
    });

    let Some(monitor) = session
        .snapshot
        .monitors
        .into_iter()
        .find(|m| m.descriptor.id == monitor_id)
    else {
        return Err(format!("Monitor '{monitor_id}' not found"));
    };

    let saved = tokio::task::spawn_blocking(move || -> Result<(String, CroppedImage), String> {
        let cropped = crop_rgba_and_encode_png(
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
            &cropped.png,
            EvictionPolicy::MaxBytes(CHAT_UPLOAD_CACHE_BYTES),
        )?;
        Ok((path.to_string_lossy().into_owned(), cropped))
    })
    .await
    .map_err(|err| format!("Screenshot encode task failed: {err}"))?;

    let (saved_path, cropped) = saved?;
    let _ = app.emit(
        EVENT_CAPTURED,
        CapturedEventPayload {
            tab_id: session.tab_id,
            path: saved_path.clone(),
            from_global_hotkey: session.from_global_hotkey,
        },
    );
    clipboard::copy_captured_image_async(
        &app,
        clipboard::ClipboardImage::RgbaAndPng {
            rgba: cropped.rgba,
            width: cropped.width,
            height: cropped.height,
            png: cropped.png,
        },
    );
    Ok(saved_path)
}

/// Takes the overlays off screen first, so the first recorded frame never shows them.
async fn record_selection(
    app: AppHandle,
    session: ActiveSession,
    monitor_id: String,
    crop: (u32, u32, u32, u32),
) -> Result<(), String> {
    let hide_main = session.hide_domios && !session.hid_main_window;
    let app_main = app.clone();
    let closing_id = session.session_id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = app.run_on_main_thread(move || {
        hide_overlays_cleanly(&app_main, &closing_id);
        let _ = tx.send(hide_main && set_main_window_visible(&app_main, false));
    });
    let hid = rx.await.unwrap_or(false) || session.hid_main_window;
    #[cfg(windows)]
    tokio::task::spawn_blocking(windows_capture::flush_compositor)
        .await
        .ok();

    let Some(monitor) = session
        .snapshot
        .monitors
        .into_iter()
        .find(|m| m.descriptor.id == monitor_id)
    else {
        recording::emit_cancelled(&app, session.tab_id);
        if hid {
            let app_main = app.clone();
            let _ = app.run_on_main_thread(move || {
                set_main_window_visible(&app_main, true);
            });
        }
        return Err(format!("Monitor '{monitor_id}' not found"));
    };
    let selection = recording::Selection {
        monitor: monitor.descriptor,
        logical_rect: monitor.overlay_logical_rect,
        crop,
    };
    recording::start(app, selection, session.tab_id, hid).await
}

#[tauri::command]
pub(crate) fn screen_record_stop(app: AppHandle, discard: bool) {
    recording::request_stop(&app, discard);
}

#[tauri::command]
pub(crate) async fn screen_record_set_global_hotkey(
    app: AppHandle,
    shortcut: String,
) -> Result<GlobalHotkeyResponse, String> {
    tokio::task::spawn_blocking(move || {
        hotkey::set_global_hotkey(&app, hotkey::HotkeySlot::Recording, &shortcut)
    })
    .await
    .map_err(|err| format!("Global hotkey update interrupted: {err}"))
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
    tokio::task::spawn_blocking(move || {
        hotkey::set_global_hotkey(&app, hotkey::HotkeySlot::Screenshot, &shortcut)
    })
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
