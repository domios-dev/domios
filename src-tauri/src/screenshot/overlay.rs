use codeterm_client_shell::app_runtime::AppHandle;
use tauri::{
    LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindowBuilder,
};
use url::Url;

use super::types::{MonitorDescriptor, OVERLAY_LABEL_PREFIX};

pub(crate) fn is_overlay_label(label: &str) -> bool {
    label.starts_with(OVERLAY_LABEL_PREFIX)
}

fn overlay_window_label(index: usize) -> String {
    format!("{OVERLAY_LABEL_PREFIX}{index}")
}

fn overlay_capability_json(
    identifier: &str,
    remote_origin: Option<&str>,
) -> Result<String, serde_json::Error> {
    let permissions = serde_json::json!([
        "allow-native-shell",
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "core:event:allow-emit",
        "core:window:allow-close",
        "core:window:allow-show",
        "core:window:allow-set-focus"
    ]);
    let capability = if let Some(origin) = remote_origin {
        serde_json::json!({
            "identifier": identifier,
            "description": "Native capabilities for screenshot capture overlay windows on attached origin",
            "local": false,
            "remote": { "urls": [format!("{origin}/*")] },
            "windows": ["screenshot-overlay-*"],
            "permissions": permissions
        })
    } else {
        serde_json::json!({
            "identifier": identifier,
            "description": "Local native capabilities for screenshot capture overlay windows",
            "local": true,
            "windows": ["screenshot-overlay-*"],
            "permissions": permissions
        })
    };
    serde_json::to_string(&capability)
}

fn build_overlay_url(base_url: &Url, session_id: &str, monitor_id: &str) -> Url {
    let mut url = base_url.clone();
    url.set_query(None);
    url.set_fragment(None);
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("screenshotOverlay", "1");
        pairs.append_pair("session", session_id);
        pairs.append_pair("monitor", monitor_id);
    }
    url
}

pub(crate) fn close_all_overlays(app: &AppHandle) {
    let labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| is_overlay_label(label))
        .cloned()
        .collect();
    for label in labels {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.destroy();
        }
    }
}

pub(crate) fn set_overlays_visible(app: &AppHandle, visible: bool) {
    for (label, win) in app.webview_windows() {
        if is_overlay_label(&label) {
            if visible {
                let _ = win.show();
            } else {
                let _ = win.hide();
            }
        }
    }
}

pub(crate) fn focus_monitor_overlay(app: &AppHandle, monitor_index: usize) {
    let label = overlay_window_label(monitor_index);
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.set_focus();
    }
}

pub(crate) fn open_overlays(
    app: &AppHandle,
    session_id: &str,
    monitors: &[(MonitorDescriptor, Option<(f64, f64, f64, f64)>)],
    cursor_monitor_id: &str,
) -> Result<(), String> {
    close_all_overlays(app);
    let base_url = crate::app_windows::resolve_base_frontend_url(app)?;
    let first_url = build_overlay_url(
        &base_url,
        session_id,
        monitors
            .first()
            .map(|(m, _)| m.id.as_str())
            .unwrap_or("monitor-0"),
    );
    crate::app_windows::ensure_runtime_capabilities(
        app,
        &first_url,
        "screenshot-overlay",
        overlay_capability_json,
    );

    let browser_args = crate::startup::frontend_shell::resolved_window_browser_arguments(app);
    let mut focus_label: Option<String> = None;

    for (index, (monitor, logical_rect)) in monitors.iter().enumerate() {
        let label = overlay_window_label(index);
        let target_url = build_overlay_url(&base_url, session_id, &monitor.id);
        let webview_url = crate::app_windows::webview_url_for_detached(&target_url);
        let scale = if monitor.scale_factor > 0.0 {
            monitor.scale_factor
        } else {
            1.0
        };
        let (init_x, init_y, init_w, init_h) = logical_rect.unwrap_or((
            monitor.x as f64 / scale,
            monitor.y as f64 / scale,
            (monitor.width as f64 / scale).max(1.0),
            (monitor.height as f64 / scale).max(1.0),
        ));
        let is_cursor = monitor.id == cursor_monitor_id;
        let mut builder = WebviewWindowBuilder::new(app, &label, webview_url)
            .title("Domios Screenshot")
            .inner_size(init_w.max(1.0), init_h.max(1.0))
            .position(init_x, init_y)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(true)
            .focused(is_cursor);

        if let Some(args) = &browser_args {
            builder = builder.additional_browser_args(args);
        }

        let created = builder
            .build()
            .map_err(|err| format!("Failed to open capture overlay '{label}': {err}"))?;
        if let Some((lx, ly, lw, lh)) = logical_rect {
            let _ = created.set_position(LogicalPosition::new(*lx, *ly));
            let _ = created.set_size(LogicalSize::new(lw.max(1.0), lh.max(1.0)));
        } else {
            // Snap to exact physical monitor pixels so Windows mixed-DPI setups never clip or drift.
            let _ = created.set_position(PhysicalPosition::new(monitor.x, monitor.y));
            let _ = created.set_size(PhysicalSize::new(monitor.width, monitor.height));
        }
        if is_cursor {
            focus_label = Some(label);
        }
    }

    if let Some(label) =
        focus_label.or_else(|| (!monitors.is_empty()).then(|| overlay_window_label(0)))
    {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.set_focus();
        }
    }
    Ok(())
}
