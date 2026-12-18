//! The one screen recording this machine can run: start, stop, the stop control and delivery.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use codeterm_client_shell::app_runtime::AppHandle;
use codeterm_util::attachments::{bucket_dir, evict, EvictionPolicy, CHAT_UPLOAD_CACHE_BYTES};
use parking_lot::Mutex;
use serde::Serialize;
use tauri::Emitter;

pub(crate) mod plan;

#[cfg(all(unix, not(target_os = "macos")))]
#[path = "linux.rs"]
mod backend;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod backend;
#[cfg(windows)]
#[path = "windows.rs"]
mod backend;

#[cfg(unix)]
mod child;
mod control;

pub(crate) use control::is_control_label;

const EVENT_STATE: &str = "screen-record-state";

/// Called exactly once by a backend, from its own thread, with the finished file.
type Done = Box<dyn FnOnce(Result<PathBuf, String>) + Send>;
/// Asks a backend to finish writing; it then reports through `Done`.
type Stop = Box<dyn FnOnce() + Send>;

/// What a backend records, in the coordinate spaces the platforms use.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CaptureArea {
    /// Virtual-desktop physical pixels.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub screen: plan::Rect,
    /// Global logical points `(x, y, width, height)`, where the platform places windows that way.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub points: Option<(f64, f64, f64, f64)>,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub output: (u32, u32),
}

/// The monitor a selection was made on and the selection itself, in that monitor's pixels.
pub(crate) struct Selection {
    pub monitor: super::types::MonitorDescriptor,
    pub logical_rect: Option<(f64, f64, f64, f64)>,
    pub crop: (u32, u32, u32, u32),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordingUpdate {
    phase: &'static str,
    tab_id: Option<String>,
    path: Option<String>,
    message: Option<String>,
}

struct Session {
    id: u64,
    tab_id: Option<String>,
    stop: Option<Stop>,
    stopping: bool,
    discard: bool,
    restore_main: bool,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn emit(
    app: &AppHandle,
    phase: &'static str,
    tab_id: Option<String>,
    path: Option<String>,
    message: Option<String>,
) {
    let _ = app.emit(
        EVENT_STATE,
        RecordingUpdate {
            phase,
            tab_id,
            path,
            message,
        },
    );
}

pub(crate) fn emit_cancelled(app: &AppHandle, tab_id: Option<String>) {
    emit(app, "cancelled", tab_id, None, None);
}

pub(crate) fn is_active() -> bool {
    SESSION.lock().is_some()
}

/// Why this machine cannot record, when it cannot.
pub(crate) fn unavailable_reason() -> Option<String> {
    backend::unavailable_reason()
}

fn capture_area(selection: &Selection) -> Option<(CaptureArea, plan::Rect)> {
    let monitor = &selection.monitor;
    let (x, y, width, height) = selection.crop;
    let region = plan::capture_rect(monitor.width, monitor.height, x, y, width, height)?;
    let scale = monitor.scale_factor.max(1.0);
    let points = selection.logical_rect.map(|(left, top, _, _)| {
        (
            left + f64::from(region.x) / scale,
            top + f64::from(region.y) / scale,
            f64::from(region.width) / scale,
            f64::from(region.height) / scale,
        )
    });
    let screen = plan::Rect {
        x: monitor.x + region.x,
        y: monitor.y + region.y,
        ..region
    };
    let output = plan::output_size(region.width, region.height);
    Some((
        CaptureArea {
            screen,
            points,
            output,
        },
        region,
    ))
}

fn output_path() -> Result<PathBuf, String> {
    let dir = bucket_dir("chat");
    std::fs::create_dir_all(&dir).map_err(|err| format!("Could not create chat cache: {err}"))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let prefix = uuid::Uuid::new_v4().simple().to_string();
    Ok(dir.join(format!(
        "{}-recording-{stamp}.{}",
        &prefix[..8],
        backend::EXTENSION
    )))
}

/// Starts recording a confirmed selection. Every outcome is also reported as a state event.
pub(crate) async fn start(
    app: AppHandle,
    selection: Selection,
    tab_id: Option<String>,
    restore_main: bool,
) -> Result<(), String> {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    {
        let mut guard = SESSION.lock();
        if guard.is_some() {
            return Err("A recording is already running.".into());
        }
        *guard = Some(Session {
            id,
            tab_id: tab_id.clone(),
            stop: None,
            stopping: false,
            discard: false,
            restore_main,
        });
    }

    let started = match (capture_area(&selection), output_path()) {
        (Some((area, region)), Ok(path)) => {
            let done_app = app.clone();
            let done: Done = Box::new(move |result| finish(&done_app, id, result));
            tokio::task::spawn_blocking(move || backend::start(&area, &path, done))
                .await
                .map_err(|err| format!("Recorder start interrupted: {err}"))
                .and_then(|started| started)
                .map(|stop| (stop, region))
        }
        (None, _) => Err("That area is too small to record.".into()),
        (_, Err(err)) => Err(err),
    };

    let (stop, region) = match started {
        Ok(started) => started,
        Err(message) => {
            finish(&app, id, Err(message.clone()));
            return Err(message);
        }
    };

    let stop_now = {
        let mut guard = SESSION.lock();
        match guard.as_mut().filter(|session| session.id == id) {
            // Stop arrived while the recorder was still starting, or it already finished.
            Some(session) if !session.stopping => {
                session.stop = Some(stop);
                None
            }
            _ => Some(stop),
        }
    };
    match stop_now {
        Some(stop) => stop(),
        None => {
            emit(&app, "recording", tab_id, None, None);
            control::open(&app, &selection, region);
        }
    }
    Ok(())
}

/// Stops the running recording; with `discard` the file is deleted instead of delivered.
pub(crate) fn request_stop(app: &AppHandle, discard: bool) {
    let (stop, tab_id) = {
        let mut guard = SESSION.lock();
        let Some(session) = guard.as_mut() else {
            return;
        };
        session.discard |= discard;
        if session.stopping {
            return;
        }
        session.stopping = true;
        (session.stop.take(), session.tab_id.clone())
    };
    control::close(app);
    emit(app, "stopping", tab_id, None, None);
    if let Some(stop) = stop {
        stop();
    }
}

/// App teardown: end the recorder without delivering into a window that is going away.
pub(crate) fn shutdown() {
    let session = SESSION.lock().take();
    if let Some(stop) = session.and_then(|session| session.stop) {
        stop();
    }
}

fn finish(app: &AppHandle, id: u64, result: Result<PathBuf, String>) {
    let session = {
        let mut guard = SESSION.lock();
        match guard.as_ref() {
            Some(session) if session.id == id => guard.take(),
            _ => None,
        }
    };
    let Some(session) = session else {
        return;
    };
    control::close(app);
    if session.restore_main {
        let app_main = app.clone();
        let _ = app.run_on_main_thread(move || {
            super::set_main_window_visible(&app_main, true);
        });
    }
    let result = result.and_then(|path| match std::fs::metadata(&path) {
        Ok(meta) if meta.len() > 0 => Ok(path),
        _ => Err("The recorder produced no video.".into()),
    });
    match result {
        Ok(path) if session.discard => {
            let _ = std::fs::remove_file(path);
            emit_cancelled(app, session.tab_id);
        }
        Ok(path) => {
            evict(
                &bucket_dir("chat"),
                EvictionPolicy::MaxBytes(CHAT_UPLOAD_CACHE_BYTES),
            );
            crate::startup::desktop_lifecycle::activate(app);
            let path = path.to_string_lossy().into_owned();
            emit(app, "finished", session.tab_id, Some(path), None);
        }
        Err(message) => {
            log::warn!("[screen-recording] failed: {message}");
            emit(app, "failed", session.tab_id, None, Some(message));
        }
    }
}
