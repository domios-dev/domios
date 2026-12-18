//! The small stop control: its own window, excluded from screen capture.

use codeterm_client_shell::app_runtime::AppHandle;
use tauri::{Manager, WebviewWindowBuilder};

use super::{plan, Selection};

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

pub(super) fn open(app: &AppHandle, selection: &Selection, region: plan::Rect) {
    let monitor = selection.monitor.clone();
    let logical_rect = selection.logical_rect;
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        // The hotkey and the composer menu still stop the recording if this window cannot open.
        if let Err(err) = build(&handle, &monitor, logical_rect, region) {
            log::warn!("[screen-recording] stop control unavailable: {err}");
        }
    });
}

fn build(
    app: &AppHandle,
    monitor: &super::super::types::MonitorDescriptor,
    logical_rect: Option<(f64, f64, f64, f64)>,
    region: plan::Rect,
) -> Result<(), String> {
    let mut url = crate::app_windows::resolve_base_frontend_url(app)?
        .join("screenshot-overlay.html")
        .map_err(|err| err.to_string())?;
    url.set_query(Some("role=record"));
    let scale = monitor.scale_factor.max(1.0);
    let (x, y) = plan::control_origin(
        monitor.width,
        monitor.height,
        region,
        (WIDTH * scale).round() as u32,
        (HEIGHT * scale).round() as u32,
    );

    let mut builder = WebviewWindowBuilder::new(
        app,
        LABEL,
        crate::app_windows::webview_url_for_detached(&url),
    )
    .title("Domios Recording")
    .inner_size(WIDTH, HEIGHT)
    .transparent(true)
    .decorations(false)
    .shadow(false)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .content_protected(true);
    if let Some(args) = crate::startup::frontend_shell::resolved_window_browser_arguments(app) {
        builder = builder.additional_browser_args(&args);
    }
    let window = builder.build().map_err(|err| err.to_string())?;
    let _ = window.set_zoom(1.0);
    match logical_rect.filter(|_| cfg!(not(windows))) {
        Some((left, top, _, _)) => {
            let _ = window.set_position(tauri::LogicalPosition::new(
                left + f64::from(x) / scale,
                top + f64::from(y) / scale,
            ));
        }
        None => {
            let _ = window.set_position(tauri::PhysicalPosition::new(monitor.x + x, monitor.y + y));
        }
    }
    let _ = window.show();
    Ok(())
}
