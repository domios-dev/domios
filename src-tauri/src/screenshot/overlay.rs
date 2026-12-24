use codeterm_client_shell::app_runtime::{AppHandle, WebviewWindow};
#[cfg(not(windows))]
use tauri::{LogicalPosition, LogicalSize};
use tauri::{Manager, PhysicalPosition, PhysicalSize, WebviewWindowBuilder};
use url::Url;

use super::types::{MonitorDescriptor, OverlayAssignment, OVERLAY_LABEL_PREFIX};

const OVERLAY_PAGE: &str = "screenshot-overlay.html";

pub(crate) fn is_overlay_label(label: &str) -> bool {
    label.starts_with(OVERLAY_LABEL_PREFIX)
}

fn overlay_window_label(index: usize) -> String {
    format!("{OVERLAY_LABEL_PREFIX}{index}")
}

fn overlay_label_index(label: &str) -> Option<usize> {
    label.strip_prefix(OVERLAY_LABEL_PREFIX)?.parse().ok()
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

fn build_overlay_url(base_url: &Url, slot: usize, session_id: &str, monitor_id: &str) -> Url {
    let mut url = base_url
        .join(OVERLAY_PAGE)
        .unwrap_or_else(|_| base_url.clone());
    url.set_query(None);
    url.set_fragment(None);
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("slot", &slot.to_string());
        pairs.append_pair("session", session_id);
        pairs.append_pair("monitor", monitor_id);
    }
    url
}

#[cfg(windows)]
fn set_window_cloaked(win: &WebviewWindow, cloaked: bool) -> bool {
    let Ok(raw_hwnd) = win.hwnd() else {
        return false;
    };
    let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0);
    let val: u32 = if cloaked { 1 } else { 0 };
    unsafe {
        windows::Win32::Graphics::Dwm::DwmSetWindowAttribute(
            hwnd,
            windows::Win32::Graphics::Dwm::DWMWA_CLOAK,
            (&val as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
    }
}

#[cfg(windows)]
fn apply_monitor_bounds(
    win: &WebviewWindow,
    monitor: &MonitorDescriptor,
    logical_rect: Option<(f64, f64, f64, f64)>,
) {
    let _ = logical_rect;
    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0);
        let flags = windows::Win32::UI::WindowsAndMessaging::SWP_NOACTIVATE
            | windows::Win32::UI::WindowsAndMessaging::SWP_NOOWNERZORDER;
        unsafe {
            // Two passes defeat cross-DPI WM_DPICHANGED auto-resizing across mixed-DPI monitors.
            let _ = windows::Win32::UI::WindowsAndMessaging::SetWindowPos(
                hwnd,
                Some(windows::Win32::UI::WindowsAndMessaging::HWND_TOPMOST),
                monitor.x,
                monitor.y,
                monitor.width as i32,
                monitor.height as i32,
                flags,
            );
            let _ = windows::Win32::UI::WindowsAndMessaging::SetWindowPos(
                hwnd,
                Some(windows::Win32::UI::WindowsAndMessaging::HWND_TOPMOST),
                monitor.x,
                monitor.y,
                monitor.width as i32,
                monitor.height as i32,
                flags,
            );
        }
        return;
    }
    let _ = win.set_position(PhysicalPosition::new(monitor.x, monitor.y));
    let _ = win.set_size(PhysicalSize::new(monitor.width, monitor.height));
}

#[cfg(not(windows))]
fn apply_monitor_bounds(
    win: &WebviewWindow,
    monitor: &MonitorDescriptor,
    logical_rect: Option<(f64, f64, f64, f64)>,
) {
    if let Some((lx, ly, lw, lh)) = logical_rect {
        let _ = win.set_position(LogicalPosition::new(lx, ly));
        let _ = win.set_size(LogicalSize::new(lw.max(1.0), lh.max(1.0)));
    } else {
        let _ = win.set_position(PhysicalPosition::new(monitor.x, monitor.y));
        let _ = win.set_size(PhysicalSize::new(monitor.width, monitor.height));
    }
}

/// Cloaks/hides every overlay in one main-thread pass without destroying the warm webview pool.
pub(crate) fn hide_all_overlays(app: &AppHandle) {
    let overlays: Vec<WebviewWindow> = app
        .webview_windows()
        .into_iter()
        // The recording stop control shares the prefix but must survive a screenshot.
        .filter(|(label, _)| overlay_label_index(label).is_some())
        .map(|(_, win)| win)
        .collect();
    for win in &overlays {
        #[cfg(windows)]
        let _ = set_window_cloaked(win, true);
        let _ = win.set_ignore_cursor_events(true);
        let _ = win.hide();
    }
}

/// Destroys every pooled overlay window (used on app exit and main-window teardown).
pub(crate) fn destroy_all_overlays(app: &AppHandle) {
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

/// Reveals all active overlays in one tight main-thread batch after every monitor has painted.
pub(crate) fn reveal_all_overlays(
    app: &AppHandle,
    monitor_count: usize,
    cursor_monitor_index: usize,
) {
    let mut windows = Vec::with_capacity(monitor_count);
    for index in 0..monitor_count {
        if let Some(win) = app.get_webview_window(&overlay_window_label(index)) {
            windows.push((index, win));
        }
    }
    for (_, win) in &windows {
        let _ = win.set_ignore_cursor_events(false);
        #[cfg(windows)]
        let _ = set_window_cloaked(win, false);
    }
    let focus_target = windows
        .iter()
        .find(|(idx, _)| *idx == cursor_monitor_index)
        .or_else(|| windows.first());
    if let Some((_, win)) = focus_target {
        let _ = win.set_focus();
    }
}

pub(crate) fn focus_monitor_overlay(app: &AppHandle, monitor_index: usize) {
    let label = overlay_window_label(monitor_index);
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.set_focus();
    }
}

/// Prepares one invisible/cloaked overlay per monitor, reusing pooled windows when present.
/// Returns reused warm window assignments and whether DWM cloaking succeeded on every window.
pub(crate) fn prepare_overlays(
    app: &AppHandle,
    session_id: &str,
    monitors: &[(MonitorDescriptor, Option<(f64, f64, f64, f64)>)],
) -> Result<(Vec<OverlayAssignment>, bool), String> {
    // Destroy any surplus pooled overlays if a monitor was disconnected.
    let surplus: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| overlay_label_index(label).is_some_and(|idx| idx >= monitors.len()))
        .cloned()
        .collect();
    for label in surplus {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.destroy();
        }
    }

    let base_url = crate::app_windows::resolve_base_frontend_url(app)?;
    let first_url = build_overlay_url(
        &base_url,
        0,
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
    let mut reused = Vec::new();
    #[cfg(windows)]
    let mut all_cloaked = !monitors.is_empty();
    #[cfg(not(windows))]
    let all_cloaked = false;

    for (index, (monitor, logical_rect)) in monitors.iter().enumerate() {
        let label = overlay_window_label(index);
        if let Some(existing) = app.get_webview_window(&label) {
            #[cfg(windows)]
            {
                if !set_window_cloaked(&existing, true) {
                    all_cloaked = false;
                }
            }
            let _ = existing.set_ignore_cursor_events(true);
            let _ = existing.set_zoom(1.0);
            apply_monitor_bounds(&existing, monitor, *logical_rect);
            let _ = existing.show();
            reused.push(OverlayAssignment {
                slot: index,
                monitor_id: monitor.id.clone(),
            });
            continue;
        }

        let target_url = build_overlay_url(&base_url, index, session_id, &monitor.id);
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
        let mut builder = WebviewWindowBuilder::new(app, &label, webview_url)
            .title("Domios Screenshot")
            .inner_size(init_w.max(1.0), init_h.max(1.0))
            .position(init_x, init_y)
            .transparent(true)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(false)
            .focused(false);
        #[cfg(windows)]
        {
            builder = builder.no_redirection_bitmap(true);
        }
        if let Some(args) = &browser_args {
            builder = builder.additional_browser_args(args);
        }

        let created = builder
            .build()
            .map_err(|err| format!("Failed to open capture overlay '{label}': {err}"))?;
        let _ = created.set_zoom(1.0);
        let _ = created.set_ignore_cursor_events(true);
        apply_monitor_bounds(&created, monitor, *logical_rect);
        #[cfg(windows)]
        {
            if !set_window_cloaked(&created, true) {
                all_cloaked = false;
            }
        }
        // Show while cloaked/transparent so WebView2/WKWebView runs rAF and paints before reveal.
        let _ = created.show();
    }

    Ok((reused, all_cloaked))
}
