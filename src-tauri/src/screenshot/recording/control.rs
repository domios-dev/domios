//! The small stop control: its own window, excluded from capture where the platform allows and
//! never taking focus from what is being recorded.

use codeterm_client_shell::app_runtime::AppHandle;
use tauri::{Manager, WebviewWindowBuilder};

use super::{plan, Selection};
use crate::screenshot::types::MonitorDescriptor;

/// Shares the overlay prefix so it inherits the overlays' capability and visibility exemptions.
const LABEL: &str = "screenshot-overlay-record";
const WIDTH: f64 = 196.0;
const HEIGHT: f64 = 40.0;

pub(crate) fn is_control_label(label: &str) -> bool {
    label == LABEL
}

pub(super) fn close(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(LABEL) {
            let _ = window.destroy();
        }
    });
}

pub(super) fn open(app: &AppHandle, id: u64, selection: &Selection, region: plan::Rect) {
    let monitor = selection.monitor.clone();
    let logical_rect = selection.logical_rect;
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        // Checked here: a recording that ended meanwhile has already queued its close.
        if !super::wants_control(id) {
            return;
        }
        // The hotkey and the composer menu still stop the recording if this window cannot open.
        if let Err(err) = build(&handle, &monitor, logical_rect, region) {
            log::warn!("[screen-recording] stop control unavailable: {err}");
        }
    });
}

fn build(
    app: &AppHandle,
    monitor: &MonitorDescriptor,
    logical_rect: Option<(f64, f64, f64, f64)>,
    region: plan::Rect,
) -> Result<(), String> {
    let scale = monitor.scale_factor.max(1.0);
    let Some((x, y)) = plan::control_origin(
        monitor.width,
        monitor.height,
        region,
        (WIDTH * scale).round() as u32,
        (HEIGHT * scale).round() as u32,
        // Linux has no content protection.
        cfg!(any(windows, target_os = "macos")),
    ) else {
        return Ok(());
    };
    let logical = logical_rect
        .filter(|_| cfg!(not(windows)))
        .map(|(left, top, _, _)| (left + f64::from(x) / scale, top + f64::from(y) / scale));
    let physical = tauri::PhysicalPosition::new(monitor.x + x, monitor.y + y);
    let (initial_x, initial_y) =
        logical.unwrap_or((f64::from(physical.x) / scale, f64::from(physical.y) / scale));

    let mut url = crate::app_windows::resolve_base_frontend_url(app)?
        .join("screenshot-overlay.html")
        .map_err(|err| err.to_string())?;
    url.set_query(Some("role=record"));
    // Created visible: a later `show()` would activate it and steal focus.
    let mut builder = WebviewWindowBuilder::new(
        app,
        LABEL,
        crate::app_windows::webview_url_for_detached(&url),
    )
    .title("Domios Recording")
    .inner_size(WIDTH, HEIGHT)
    .position(initial_x, initial_y)
    .transparent(true)
    .decorations(false)
    .shadow(false)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .focusable(false)
    .accept_first_mouse(true)
    .visible(true)
    .content_protected(true);
    if let Some(args) = crate::startup::frontend_shell::resolved_window_browser_arguments(app) {
        builder = builder.additional_browser_args(&args);
    }
    let window = builder.build().map_err(|err| err.to_string())?;
    let _ = window.set_zoom(1.0);
    // Physical placement is exact across mixed-DPI monitors.
    if logical.is_none() {
        let _ = window.set_position(physical);
    }
    Ok(())
}
