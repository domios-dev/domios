//! The one screen recording this machine can run: start, stop, the stop control and delivery.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use codeterm_client_shell::app_runtime::AppHandle;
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
mod files;
mod lifecycle;

pub(crate) use control::is_control_label;
use lifecycle::{Recorder, Slot};

const EVENT_STATE: &str = "screen-record-state";
const ALREADY_RUNNING: &str = "A recording is already running.";

/// Called exactly once by a started backend, from its own thread, with the file it produced.
type Done = Box<dyn FnOnce(Result<PathBuf, String>) + Send>;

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

static SESSION: Mutex<Slot> = Mutex::new(Slot::new());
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
    SESSION.lock().is_busy()
}

/// Why this machine cannot record, when it cannot.
pub(crate) fn unavailable_reason() -> Option<String> {
    backend::unavailable_reason()
}

fn wants_control(id: u64) -> bool {
    SESSION.lock().wants_control(id)
}

fn show_main_window(app: &AppHandle) {
    let app_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        super::set_main_window_visible(&app_main, true);
    });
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

/// Starts recording a confirmed selection. Every outcome is also reported as a state event.
pub(crate) async fn start(
    app: AppHandle,
    selection: Selection,
    tab_id: Option<String>,
    restore_main: bool,
) -> Result<(), String> {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let path = files::partial_path(backend::EXTENSION);
    let claimed = SESSION
        .lock()
        .begin(id, tab_id.clone(), path.clone(), restore_main);
    let Some(exited) = claimed else {
        let message = Some(ALREADY_RUNNING.to_owned());
        emit(&app, "failed", tab_id.clone(), None, message);
        // The window's state machine must end up where the machine really is.
        emit(&app, "recording", tab_id, None, None);
        if restore_main {
            show_main_window(&app);
        }
        return Err(ALREADY_RUNNING.into());
    };
    // Announced before the backend runs, so a failure can only ever arrive after it.
    emit(&app, "recording", tab_id, None, None);

    let started = match capture_area(&selection) {
        Some((area, region)) => {
            let done_app = app.clone();
            let done_exited = exited.clone();
            let done: Done = Box::new(move |result| {
                finish(&done_app, id, result);
                done_exited.open();
            });
            tokio::task::spawn_blocking(move || {
                files::prepare()?;
                backend::start(&area, &path, done)
            })
            .await
            .map_err(|err| format!("Recorder start interrupted: {err}"))
            .and_then(|started| started)
            .map(|recorder: Box<dyn Recorder>| (recorder, region))
        }
        None => Err("That area is too small to record.".into()),
    };

    match started {
        Ok((recorder, region)) => {
            let recording = SESSION.lock().attach(id, recorder);
            if recording {
                control::open(&app, id, &selection, region);
            }
            Ok(())
        }
        Err(message) => {
            finish(&app, id, Err(message.clone()));
            exited.open();
            Err(message)
        }
    }
}

/// Stops the running recording; with `discard` the file is deleted instead of delivered.
pub(crate) fn request_stop(app: &AppHandle, discard: bool) {
    let stopped = SESSION.lock().stop(discard);
    let Some(tab_id) = stopped else {
        return;
    };
    control::close(app);
    emit(app, "stopping", tab_id, None, None);
}

/// App teardown: blocks, within bounds, until the recorder is gone and its file removed.
pub(crate) fn shutdown() {
    let abandoned = SESSION.lock().abandon();
    let Some(exited) = abandoned else {
        return;
    };
    if exited.wait(Duration::from_secs(3)) {
        return;
    }
    SESSION.lock().kill();
    if !exited.wait(Duration::from_secs(2)) {
        log::warn!("[screen-recording] the recorder did not end before exit");
    }
}

fn finish(app: &AppHandle, id: u64, result: Result<PathBuf, String>) {
    let finished = SESSION.lock().finish(id);
    let Some(session) = finished else {
        return;
    };
    if session.abandoned {
        files::remove(&session.path);
        return;
    }
    control::close(app);
    if session.restore_main {
        show_main_window(app);
    }
    if session.discard {
        files::remove(&session.path);
        emit_cancelled(app, session.tab_id);
        return;
    }
    match result.and_then(|produced| files::keep(&produced)) {
        Ok(kept) => {
            crate::startup::desktop_lifecycle::activate(app);
            let kept = kept.to_string_lossy().into_owned();
            emit(app, "finished", session.tab_id, Some(kept), None);
        }
        Err(message) => {
            files::remove(&session.path);
            log::warn!("[screen-recording] failed: {message}");
            emit(app, "failed", session.tab_id, None, Some(message));
        }
    }
}
