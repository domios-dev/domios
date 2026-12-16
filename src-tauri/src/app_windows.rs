use crate::host_ports::ServerApiAttachmentSlot;
use codeterm_client_shell::app_runtime::{AppHandle, WebviewWindow, Window};
use codeterm_frontend_shell::fallback_origin;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

mod drag_hook;
pub(crate) use drag_hook::*;

pub(crate) const APP_WINDOW_PREFIX: &str = "appwin-";
const SURFACE_APP_ID_PREFIX: &str = "surface:";
const SURFACE_LABEL_PREFIX: &str = "surface__";
pub(crate) const EVENT_APP_WINDOW_BOUNDS: &str = "workspace-app-window-bounds";
pub(crate) const EVENT_APP_WINDOW_CLOSED: &str = "workspace-app-window-closed";
#[cfg(windows)]
pub(crate) const EVENT_APP_WINDOW_DRAG: &str = "workspace-app-window-drag";

pub(crate) const DEFAULT_WIDTH: f64 = 960.0;
pub(crate) const DEFAULT_HEIGHT: f64 = 700.0;
pub(crate) const MIN_WIDTH: f64 = 360.0;
pub(crate) const MIN_HEIGHT: f64 = 280.0;
const MAX_APP_ID_LEN: usize = 128;
const DEFAULT_WINDOW_BG: tauri::window::Color = tauri::window::Color(0x0d, 0x11, 0x17, 0xff);

/// Suppresses closed-event emission during shutdown teardown so detached apps auto-restore next launch.
static CLOSING_ALL_FOR_QUIT: AtomicBool = AtomicBool::new(false);

static INSTALLED_CAPABILITIES: OnceLock<parking_lot::Mutex<HashSet<String>>> = OnceLock::new();

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct DetachedAppWindowInfo {
    pub(crate) app_id: String,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct DetachedAppWindowClosedPayload {
    pub(crate) app_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct MonitorWorkRect {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct ClampedWindowBounds {
    pub(crate) x: Option<f64>,
    pub(crate) y: Option<f64>,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

#[derive(Clone, Serialize)]
struct DetachedBootstrap {
    origin: String,
    token: String,
    #[serde(rename = "frontendOrigin", skip_serializing_if = "Option::is_none")]
    frontend_origin: Option<String>,
    #[serde(rename = "muxCarrier", skip_serializing_if = "Option::is_none")]
    mux_carrier: Option<&'static str>,
}

fn is_safe_id_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub(crate) fn is_valid_app_id(app_id: &str) -> bool {
    if app_id.is_empty() || app_id.len() > MAX_APP_ID_LEN {
        return false;
    }
    if let Some(tab_id) = app_id.strip_prefix(SURFACE_APP_ID_PREFIX) {
        return is_safe_id_segment(tab_id);
    }
    is_safe_id_segment(app_id)
}

pub(crate) fn window_label(app_id: &str) -> Result<String, String> {
    if !is_valid_app_id(app_id) {
        return Err(format!(
            "Invalid workspace app id for detached window: '{app_id}'"
        ));
    }
    if let Some(tab_id) = app_id.strip_prefix(SURFACE_APP_ID_PREFIX) {
        return Ok(format!("{APP_WINDOW_PREFIX}{SURFACE_LABEL_PREFIX}{tab_id}"));
    }
    Ok(format!("{APP_WINDOW_PREFIX}{app_id}"))
}

pub(crate) fn app_id_from_label(label: &str) -> Option<String> {
    let raw = label.strip_prefix(APP_WINDOW_PREFIX)?;
    if let Some(tab_id) = raw.strip_prefix(SURFACE_LABEL_PREFIX) {
        let app_id = format!("{SURFACE_APP_ID_PREFIX}{tab_id}");
        return is_valid_app_id(&app_id).then_some(app_id);
    }
    is_valid_app_id(raw).then(|| raw.to_owned())
}

pub(crate) fn build_detached_app_url(
    base_url: &Url,
    app_id: &str,
    workspace_id: &str,
) -> Result<Url, String> {
    window_label(app_id)?;
    let mut url = base_url.clone();
    url.set_query(None);
    url.set_fragment(None);
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("appWindow", app_id);
        pairs.append_pair("ws", workspace_id);
    }
    Ok(url)
}

pub(crate) fn webview_url_for_detached(target: &Url) -> WebviewUrl {
    if matches!(target.scheme(), "http" | "https") && target.host_str() == Some("tauri.localhost") {
        let mut relative = target.path().trim_start_matches('/').to_owned();
        if relative.is_empty() {
            relative.push_str("index.html");
        }
        if let Some(query) = target.query() {
            relative.push('?');
            relative.push_str(query);
        }
        return WebviewUrl::App(relative.into());
    }
    match target.scheme() {
        "http" | "https" => WebviewUrl::External(target.clone()),
        _ => WebviewUrl::CustomProtocol(target.clone()),
    }
}

fn finite_dimension(value: Option<f64>, fallback: f64, min: f64) -> f64 {
    match value {
        Some(v) if v.is_finite() && v > 0.0 => v.max(min),
        _ => fallback.max(min),
    }
}

fn intersection_area(x: f64, y: f64, width: f64, height: f64, monitor: &MonitorWorkRect) -> f64 {
    let left = x.max(monitor.x);
    let top = y.max(monitor.y);
    let right = (x + width).min(monitor.x + monitor.width);
    let bottom = (y + height).min(monitor.y + monitor.height);
    if right <= left || bottom <= top {
        0.0
    } else {
        (right - left) * (bottom - top)
    }
}

fn squared_distance_to_rect(cx: f64, cy: f64, monitor: &MonitorWorkRect) -> f64 {
    let clamped_x = cx.clamp(monitor.x, monitor.x + monitor.width);
    let clamped_y = cy.clamp(monitor.y, monitor.y + monitor.height);
    let dx = cx - clamped_x;
    let dy = cy - clamped_y;
    dx * dx + dy * dy
}

pub(crate) fn clamp_bounds_to_monitors(
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    monitors: &[MonitorWorkRect],
) -> ClampedWindowBounds {
    let width = finite_dimension(width, DEFAULT_WIDTH, MIN_WIDTH);
    let height = finite_dimension(height, DEFAULT_HEIGHT, MIN_HEIGHT);

    let (Some(req_x), Some(req_y)) = (
        x.filter(|value| value.is_finite()),
        y.filter(|value| value.is_finite()),
    ) else {
        return ClampedWindowBounds {
            x: None,
            y: None,
            width,
            height,
        };
    };

    let valid_monitors: Vec<&MonitorWorkRect> = monitors
        .iter()
        .filter(|m| {
            m.x.is_finite()
                && m.y.is_finite()
                && m.width.is_finite()
                && m.height.is_finite()
                && m.width > 0.0
                && m.height > 0.0
        })
        .collect();

    if valid_monitors.is_empty() {
        return ClampedWindowBounds {
            x: None,
            y: None,
            width,
            height,
        };
    }

    let center_x = req_x + width * 0.5;
    let center_y = req_y + height * 0.5;

    let best_intersecting = valid_monitors
        .iter()
        .copied()
        .map(|monitor| {
            (
                monitor,
                intersection_area(req_x, req_y, width, height, monitor),
            )
        })
        .filter(|(_, area)| *area > 0.0)
        .max_by(|(_, a), (_, b)| a.total_cmp(b))
        .map(|(monitor, _)| monitor);

    let target = best_intersecting.unwrap_or_else(|| {
        valid_monitors
            .iter()
            .copied()
            .min_by(|a, b| {
                squared_distance_to_rect(center_x, center_y, a)
                    .total_cmp(&squared_distance_to_rect(center_x, center_y, b))
            })
            .unwrap_or(valid_monitors[0])
    });

    let clamped_width = width.min(target.width).max(MIN_WIDTH.min(target.width));
    let clamped_height = height.min(target.height).max(MIN_HEIGHT.min(target.height));
    let max_x = (target.x + target.width - clamped_width).max(target.x);
    let max_y = (target.y + target.height - clamped_height).max(target.y);
    let clamped_x = req_x.clamp(target.x, max_x);
    let clamped_y = req_y.clamp(target.y, max_y);

    ClampedWindowBounds {
        x: Some(clamped_x),
        y: Some(clamped_y),
        width: clamped_width,
        height: clamped_height,
    }
}

pub(crate) fn resolve_initial_detached_bounds(
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    monitors: &[MonitorWorkRect],
    drag_handoff: Option<TearOffDragHandoff>,
) -> ClampedWindowBounds {
    if drag_handoff.is_none() {
        return clamp_bounds_to_monitors(x, y, width, height, monitors);
    }
    let width = finite_dimension(width, DEFAULT_WIDTH, MIN_WIDTH);
    let height = finite_dimension(height, DEFAULT_HEIGHT, MIN_HEIGHT);
    match (
        x.filter(|value| value.is_finite()),
        y.filter(|value| value.is_finite()),
    ) {
        (Some(req_x), Some(req_y)) => ClampedWindowBounds {
            x: Some(req_x),
            y: Some(req_y),
            width,
            height,
        },
        _ => clamp_bounds_to_monitors(x, y, Some(width), Some(height), monitors),
    }
}

pub(crate) fn parse_window_background_color(hex: Option<&str>) -> tauri::window::Color {
    let Some(raw) = hex.map(str::trim) else {
        return DEFAULT_WINDOW_BG;
    };
    let digits = raw.strip_prefix('#').unwrap_or(raw);
    if digits.len() != 6 {
        return DEFAULT_WINDOW_BG;
    }
    let (Ok(r), Ok(g), Ok(b)) = (
        u8::from_str_radix(&digits[0..2], 16),
        u8::from_str_radix(&digits[2..4], 16),
        u8::from_str_radix(&digits[4..6], 16),
    ) else {
        return DEFAULT_WINDOW_BG;
    };
    tauri::window::Color(r, g, b, 0xff)
}

pub(crate) fn detached_window_meta_script(title: &str) -> String {
    let serialized = serde_json::to_string(title).unwrap_or_else(|_| "\"\"".to_owned());
    let safe = serialized.replace('<', "\\u003c");
    format!(
        "(() => {{ if (window.top !== window) return; window.__CODETERM_DETACHED_APP__ = {{ title: {safe} }}; }})();"
    )
}

fn available_monitor_rects(app: &AppHandle) -> Vec<MonitorWorkRect> {
    app.available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let scale = if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            };
            let work = monitor.work_area();
            MonitorWorkRect {
                x: f64::from(work.position.x) / scale,
                y: f64::from(work.position.y) / scale,
                width: f64::from(work.size.width) / scale,
                height: f64::from(work.size.height) / scale,
            }
        })
        .collect()
}

fn read_webview_window_info(app_id: &str, window: &WebviewWindow) -> DetachedAppWindowInfo {
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let pos = window
        .outer_position()
        .map(|position| position.to_logical::<f64>(scale))
        .unwrap_or_else(|_| tauri::LogicalPosition::new(0.0, 0.0));
    let size = window
        .inner_size()
        .map(|size| size.to_logical::<f64>(scale))
        .unwrap_or_else(|_| tauri::LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
    DetachedAppWindowInfo {
        app_id: app_id.to_owned(),
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    }
}

fn read_window_info(app_id: &str, window: &Window) -> Option<DetachedAppWindowInfo> {
    if window.is_minimized().unwrap_or(false) {
        return None;
    }
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let pos = window.outer_position().ok()?.to_logical::<f64>(scale);
    let size = window.inner_size().ok()?.to_logical::<f64>(scale);
    if !pos.x.is_finite()
        || !pos.y.is_finite()
        || !size.width.is_finite()
        || !size.height.is_finite()
        || size.width < 1.0
        || size.height < 1.0
    {
        return None;
    }
    Some(DetachedAppWindowInfo {
        app_id: app_id.to_owned(),
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}

pub(crate) fn resolve_base_frontend_url(app: &AppHandle) -> Result<Url, String> {
    if let Some(url) = crate::main_view::main_view(app)
        .and_then(|window| window.url().ok())
        .filter(|url| matches!(url.scheme(), "http" | "https" | "tauri"))
    {
        return Ok(url);
    }
    if cfg!(debug_assertions) {
        if let Some(dev_url) = app.config().build.dev_url.clone() {
            return Ok(dev_url);
        }
    }
    if let Some(attachment) = app
        .try_state::<ServerApiAttachmentSlot>()
        .and_then(|slot| slot.current())
    {
        let origin = attachment.api_origin();
        if let Ok(url) = Url::parse(&format!("{origin}/bundled/index.html")) {
            return Ok(url);
        }
    }
    Url::parse(&format!("{}/index.html", fallback_origin()))
        .map_err(|error| format!("Could not resolve frontend URL for detached app window: {error}"))
}

pub(crate) fn detached_bootstrap_script(app: &AppHandle, target_url: &Url) -> Option<String> {
    let attachment = app
        .try_state::<ServerApiAttachmentSlot>()
        .and_then(|slot| slot.current())?;
    if attachment.token().trim().is_empty() {
        return None;
    }
    let origin = attachment.api_origin();
    let target_origin = target_url.origin().ascii_serialization();
    let frontend_origin = if matches!(target_url.scheme(), "http" | "https")
        && target_url.host_str() != Some("tauri.localhost")
        && target_origin != origin
    {
        Some(target_origin)
    } else {
        None
    };
    let bootstrap = DetachedBootstrap {
        origin,
        token: attachment.token().to_owned(),
        frontend_origin,
        mux_carrier: crate::startup::frontend_shell::host_mux_carrier(),
    };
    let serialized = serde_json::to_string(&bootstrap).ok()?;
    let script = include_str!("startup/frontend_shell_bootstrap.js")
        .replace("__CODETERM_SHELL_BOOTSTRAP__", &serialized)
        .replace(
            "__CODETERM_SHELL_DEBUG__",
            if cfg!(debug_assertions) {
                "true"
            } else {
                "false"
            },
        );
    Some(script)
}

pub(crate) fn detached_window_capability_json(
    identifier: &str,
    remote_origin: Option<&str>,
) -> Result<String, serde_json::Error> {
    let permissions = serde_json::json!([
        "allow-native-shell",
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "core:event:allow-emit",
        "core:event:allow-emit-to",
        "core:window:allow-close",
        "core:window:allow-show",
        "core:window:allow-set-focus",
        "core:window:allow-start-dragging",
        "core:window:allow-minimize",
        "core:window:allow-unminimize",
        "core:window:allow-toggle-maximize",
        "core:window:allow-internal-toggle-maximize",
        "core:window:allow-is-maximized",
        "core:window:allow-is-focused",
        "core:window:allow-title"
    ]);
    let capability = if let Some(origin) = remote_origin {
        serde_json::json!({
            "identifier": identifier,
            "description": "Native capabilities for detached Workspace App windows on the attached origin",
            "local": false,
            "remote": { "urls": [format!("{origin}/*")] },
            "windows": ["appwin-*"],
            "permissions": permissions
        })
    } else {
        serde_json::json!({
            "identifier": identifier,
            "description": "Local native capabilities for detached Workspace App windows",
            "local": true,
            "windows": ["appwin-*"],
            "permissions": permissions
        })
    };
    serde_json::to_string(&capability)
}

fn ensure_detached_window_capabilities(app: &AppHandle, target_url: &Url) {
    ensure_runtime_capabilities(app, target_url, "detached", detached_window_capability_json);
}

/// Installs, once per scope and origin, the runtime capability that lets secondary shell pages
/// (detached windows, app surfaces) reach native commands from the page origin they load.
pub(crate) fn ensure_runtime_capabilities(
    app: &AppHandle,
    target_url: &Url,
    scope: &str,
    capability_json: fn(&str, Option<&str>) -> Result<String, serde_json::Error>,
) {
    let installed = INSTALLED_CAPABILITIES.get_or_init(|| parking_lot::Mutex::new(HashSet::new()));
    let mut keys = installed.lock();
    let local_key = format!("{scope}:local");
    if !keys.contains(&local_key) {
        match capability_json(&format!("{scope}-app-shell-local"), None)
            .map_err(|error| error.to_string())
            .and_then(|json| app.add_capability(json).map_err(|error| error.to_string()))
        {
            Ok(()) => {
                keys.insert(local_key);
            }
            Err(error) => {
                log::debug!("[app-windows] {scope} local capability registration skipped: {error}");
            }
        }
    }
    if matches!(target_url.scheme(), "http" | "https")
        && target_url.host_str() != Some("tauri.localhost")
    {
        let origin = target_url.origin().ascii_serialization();
        let origin_key = format!("{scope}:{origin}");
        if !keys.contains(&origin_key) {
            let identifier = format!("{scope}-app-shell-remote-{}", keys.len());
            match capability_json(&identifier, Some(&origin))
                .map_err(|error| error.to_string())
                .and_then(|json| app.add_capability(json).map_err(|error| error.to_string()))
            {
                Ok(()) => {
                    keys.insert(origin_key);
                }
                Err(error) => {
                    log::debug!(
                        "[app-windows] {scope} remote capability registration skipped: {error}"
                    );
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn open_workspace_app_window(
    app: AppHandle,
    app_id: String,
    workspace_id: String,
    title: String,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    drag_handoff: Option<TearOffDragHandoff>,
    background_color: Option<String>,
) -> Result<DetachedAppWindowInfo, String> {
    CLOSING_ALL_FOR_QUIT.store(false, Ordering::Release);
    let label = window_label(&app_id)?;
    let window_title = if title.trim().is_empty() {
        "Workspace App".to_owned()
    } else {
        title.trim().to_owned()
    };

    if let Some(existing) = app.get_webview_window(&label) {
        crate::webview_visibility::restore_before_show(&existing);
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        if existing.title().ok().as_deref() != Some(window_title.as_str()) {
            let _ = existing.set_title(&window_title);
        }
        prepare_detached_drag_hook(&app, &app_id, &existing, false, drag_handoff).await;
        return Ok(read_webview_window_info(&app_id, &existing));
    }

    let base_url = resolve_base_frontend_url(&app)?;
    let target_url = build_detached_app_url(&base_url, &app_id, &workspace_id)?;
    ensure_detached_window_capabilities(&app, &target_url);

    let monitors = available_monitor_rects(&app);
    let bounds = resolve_initial_detached_bounds(x, y, width, height, &monitors, drag_handoff);
    let webview_url = webview_url_for_detached(&target_url);
    let defer_reveal = cfg!(windows) && drag_handoff.is_some();

    let mut builder = WebviewWindowBuilder::new(&app, &label, webview_url)
        .title(&window_title)
        .inner_size(bounds.width, bounds.height)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .decorations(false)
        .shadow(true)
        .resizable(true)
        .skip_taskbar(false)
        .background_color(parse_window_background_color(background_color.as_deref()))
        .visible(!defer_reveal)
        .focused(!defer_reveal);

    if let (Some(pos_x), Some(pos_y)) = (bounds.x, bounds.y) {
        builder = builder.position(pos_x, pos_y);
    } else {
        builder = builder.center();
    }

    if let Some(script) = detached_bootstrap_script(&app, &target_url) {
        builder = builder.initialization_script(&script);
    }
    builder = builder.initialization_script(&detached_window_meta_script(&window_title));

    // WebView2 rejects secondary windows in the same profile if browser args differ from main.
    if let Some(browser_args) =
        crate::startup::frontend_shell::resolved_window_browser_arguments(&app)
    {
        builder = builder.additional_browser_args(&browser_args);
    }

    let created = builder
        .build()
        .map_err(|error| format!("Failed to create detached app window '{label}': {error}"))?;
    crate::startup::setup_window_styling(&created);
    #[cfg(windows)]
    crate::native_resize::install_on_main_thread(&created);
    crate::app_surface_faults::install(&created);
    prepare_detached_drag_hook(&app, &app_id, &created, defer_reveal, drag_handoff).await;

    Ok(read_webview_window_info(&app_id, &created))
}

#[tauri::command]
pub(crate) async fn focus_workspace_app_window(
    app: AppHandle,
    app_id: String,
) -> Result<bool, String> {
    let label = window_label(&app_id)?;
    let Some(window) = app.get_webview_window(&label) else {
        return Ok(false);
    };
    crate::webview_visibility::restore_before_show(&window);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    Ok(true)
}

#[tauri::command]
pub(crate) async fn close_workspace_app_window(
    app: AppHandle,
    app_id: String,
) -> Result<bool, String> {
    let label = window_label(&app_id)?;
    let Some(window) = app.get_webview_window(&label) else {
        return Ok(false);
    };
    window
        .close()
        .map_err(|error| format!("Failed to close detached app window '{label}': {error}"))?;
    Ok(true)
}

#[tauri::command]
pub(crate) async fn list_workspace_app_windows(
    app: AppHandle,
) -> Result<Vec<DetachedAppWindowInfo>, String> {
    let mut windows = Vec::new();
    for (label, window) in app.webview_windows() {
        if let Some(app_id) = app_id_from_label(&label) {
            windows.push(read_webview_window_info(&app_id, &window));
        }
    }
    windows.sort_by(|a, b| a.app_id.cmp(&b.app_id));
    Ok(windows)
}

pub(crate) fn should_close_detached_windows_on_main_destroyed(shutting_down: bool) -> bool {
    shutting_down
}

pub(crate) fn close_all_app_windows(app: &AppHandle) {
    CLOSING_ALL_FOR_QUIT.store(true, Ordering::Release);
    for (label, window) in app.webview_windows() {
        if app_id_from_label(&label).is_some() {
            if let Err(error) = window.close() {
                log::debug!("[app-windows] failed to close detached window '{label}': {error}");
            }
        }
    }
}

pub(crate) fn handle_detached_window_event(window: &Window, event: &tauri::WindowEvent) {
    let Some(app_id) = app_id_from_label(window.label()) else {
        return;
    };
    match event {
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
            if CLOSING_ALL_FOR_QUIT.load(Ordering::Acquire) {
                return;
            }
            if let Some(info) = read_window_info(&app_id, window) {
                if let Err(error) =
                    window
                        .app_handle()
                        .emit_to("main", EVENT_APP_WINDOW_BOUNDS, info)
                {
                    log::debug!(
                        "[app-windows] failed to emit bounds update for '{app_id}': {error}"
                    );
                }
            }
        }
        tauri::WindowEvent::Destroyed => {
            if CLOSING_ALL_FOR_QUIT.load(Ordering::Acquire)
                || crate::crash::shutdown::is_shutting_down()
            {
                return;
            }
            let payload = DetachedAppWindowClosedPayload {
                app_id: app_id.clone(),
            };
            if let Err(error) =
                window
                    .app_handle()
                    .emit_to("main", EVENT_APP_WINDOW_CLOSED, payload)
            {
                log::debug!("[app-windows] failed to emit closed event for '{app_id}': {error}");
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests;
