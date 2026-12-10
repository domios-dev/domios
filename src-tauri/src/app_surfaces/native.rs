//! Child webview operations. Placement runs on the main thread in one pass; creation waits for
//! the main thread off the async runtime.

use std::time::Duration;

use codeterm_client_shell::app_runtime::AppHandle;
use tauri::webview::WebviewBuilder;
use tauri::{Manager, PhysicalPosition, PhysicalSize};

use super::commands::CallerWebview;
use super::registry::{embed_page_url, HostViewport, SurfaceRecord, SurfaceSyncEntry};

/// A covered surface shows a stand-in image as soon as it arrives (the host hides the webview
/// sooner); a child that cannot answer this fast is left without one.
const SNAPSHOT_TIMEOUT: Duration = Duration::from_millis(1500);

pub(super) async fn create(
    app: &AppHandle,
    host: &CallerWebview,
    record: &SurfaceRecord,
    background: Option<&str>,
) -> Result<(), String> {
    let host_page = crate::app_windows::resolve_base_frontend_url(app)?;
    let target = embed_page_url(&host_page)?;
    crate::app_windows::ensure_runtime_capabilities(
        app,
        &target,
        "app-surface",
        super::surface_capability_json,
    );
    let navigation_app = app.clone();
    let navigation_embed = target.clone();
    let popup_app = app.clone();
    let popup_embed = target.clone();
    // No daemon bootstrap: the page reaches the daemon only through the host page (one daemon
    // connection per host window, whatever the number of apps), and holds no credentials.
    let builder = WebviewBuilder::new(
        &record.label,
        crate::app_windows::webview_url_for_detached(&target),
    )
    .background_color(crate::app_windows::parse_window_background_color(
        background,
    ))
    .focused(false)
    .accept_first_mouse(true)
    // Apps receive file drops the way web pages do, not as shell drop events.
    .disable_drag_drop_handler()
    // Only app frames navigate inside the embed page; links and popups open in the OS browser.
    .on_navigation(move |url| {
        crate::startup::frontend_shell::app_surface_navigation_allowed(
            &navigation_app,
            url,
            &navigation_embed,
        )
    })
    .on_new_window(move |url, _features| {
        crate::startup::frontend_shell::open_app_surface_link(&popup_app, &url, &popup_embed);
        tauri::webview::NewWindowResponse::Deny
    });
    let window = host.window();
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let main_app = app.clone();
        let host = host.clone();
        let app_id = record.app_id.clone();
        app.run_on_main_thread(move || {
            let _ = sender.send(create_and_adopt(
                &main_app, &window, builder, &host, &app_id,
            ));
        })
        .map_err(|error| format!("app surface: create not scheduled: {error}"))?;
        receiver
            .await
            .map_err(|_| "app surface: create was dropped".to_string())?
    }
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    {
        let child = tauri::async_runtime::spawn_blocking(move || {
            window.add_child(
                builder,
                PhysicalPosition::new(0, 0),
                PhysicalSize::new(1u32, 1u32),
            )
        })
        .await
        .map_err(|error| format!("app surface: create task failed: {error}"))?
        .map_err(|error| format!("app surface: webview not created: {error}"))?;
        let created = CloseOnError(Some(child.clone()));
        child
            .hide()
            .map_err(|error| format!("app surface: webview not hidden: {error}"))?;
        created.disarm();
        Ok(())
    }
}

/// Main thread. The webview joins the overlay in the turn that created it: GTK never lays out
/// the window box with it inside, which would resize the host page (and its terminals) once.
#[cfg(all(unix, not(target_os = "macos")))]
fn create_and_adopt(
    app: &AppHandle,
    window: &tauri::Window<codeterm_client_shell::app_runtime::Runtime>,
    builder: WebviewBuilder<codeterm_client_shell::app_runtime::Runtime>,
    host: &CallerWebview,
    app_id: &str,
) -> Result<(), String> {
    let child = window
        .add_child(
            builder,
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1u32, 1u32),
        )
        .map_err(|error| format!("app surface: webview not created: {error}"))?;
    let created = CloseOnError(Some(child.clone()));
    child
        .hide()
        .map_err(|error| format!("app surface: webview not hidden: {error}"))?;
    super::gtk_layer::adopt(app, host, &child, app_id)?;
    created.disarm();
    Ok(())
}

/// A child webview whose mount failed after it was created is closed, so neither it nor its
/// content process outlives the failure.
struct CloseOnError(Option<CallerWebview>);

impl CloseOnError {
    fn disarm(mut self) {
        self.0 = None;
    }
}

impl Drop for CloseOnError {
    fn drop(&mut self) {
        if let Some(child) = self.0.take() {
            if let Err(error) = child.close() {
                log::warn!(target: "app_surfaces", "failed surface {} not closed: {error}", child.label());
            }
        }
    }
}

#[cfg(not(all(unix, not(target_os = "macos"))))]
fn log_failure(result: tauri::Result<()>, label: &str, action: &str) {
    if let Err(error) = result {
        log::debug!(target: "app_surfaces", "{action} {label} failed: {error}");
    }
}

/// Main thread only. Hide before moving and move before showing, so no frame shows a surface at
/// a stale place.
pub(super) fn apply(
    app: &AppHandle,
    placements: &[(String, SurfaceSyncEntry)],
    viewport: Option<HostViewport>,
) {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = app;
        super::gtk_layer::apply(placements, viewport);
    }
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    let _ = viewport;
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    for (label, entry) in placements {
        let Some(child) = app.get_webview(label) else {
            continue;
        };
        let placement = entry.bounds.to_physical();
        if !entry.visible {
            log_failure(child.hide(), label, "hide");
        }
        if let Some(placement) = placement {
            let bounds = tauri::Rect {
                position: PhysicalPosition::new(placement.x, placement.y).into(),
                size: PhysicalSize::new(placement.width, placement.height).into(),
            };
            log_failure(child.set_bounds(bounds), label, "place");
        }
        if entry.visible && placement.is_some() {
            log_failure(child.show(), label, "show");
        }
    }
}

pub(super) fn focus(app: &AppHandle, label: &str) -> Result<(), String> {
    app.get_webview(label)
        .ok_or_else(|| format!("app surface: webview '{label}' not found"))?
        .set_focus()
        .map_err(|error| format!("app surface: focus failed: {error}"))
}

/// A page that hangs never notices its view closing, so its content process is ended first.
pub(super) fn close(app: &AppHandle, label: &str) -> Result<(), String> {
    #[cfg(all(unix, not(target_os = "macos")))]
    super::gtk_layer::release(app, label)?;
    match app.get_webview(label) {
        Some(child) => {
            #[cfg(target_os = "macos")]
            end_content_process(&child);
            child
                .close()
                .map_err(|error| format!("app surface: close failed: {error}"))
        }
        None => Ok(()),
    }
}

/// WebKit's `_killWebContentProcess` did not end a hung page's process on macOS, so the process
/// WebKit names for this view is also killed if it is still a WebContent process afterwards.
#[cfg(target_os = "macos")]
fn end_content_process(child: &CallerWebview) {
    let label = child.label().to_owned();
    let scheduled = child.with_webview(move |platform| {
        let view = platform.inner().cast::<objc2::runtime::AnyObject>();
        // SAFETY: wry hands out the live WKWebView of this child on the main thread.
        let Some(view) = (unsafe { view.as_ref() }) else {
            return;
        };
        let asked = objc2::exception::catch(std::panic::AssertUnwindSafe(|| unsafe {
            let knows_pid: bool =
                objc2::msg_send![view, respondsToSelector: objc2::sel!(_webProcessIdentifier)];
            let pid: libc::pid_t = if knows_pid {
                objc2::msg_send![view, _webProcessIdentifier]
            } else {
                0
            };
            let can_kill: bool =
                objc2::msg_send![view, respondsToSelector: objc2::sel!(_killWebContentProcess)];
            if can_kill {
                let () = objc2::msg_send![view, _killWebContentProcess];
            }
            (pid, can_kill)
        }));
        match asked {
            Ok((pid, can_kill)) => {
                let signalled = pid > 0 && kill_if_web_content(pid);
                if super::probe_enabled() {
                    log::info!(target: "app_surfaces", "{label}: ended content process pid={pid} webkit_kill={can_kill} signalled={signalled}");
                }
            }
            Err(exception) => {
                log::error!(target: "app_surfaces", "{label}: ending the content process raised {exception:?}")
            }
        }
    });
    if let Err(error) = scheduled {
        log::warn!(target: "app_surfaces", "content process of {} not ended: {error}", child.label());
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    /// libSystem: the process macOS holds responsible for `pid` (the app owning an XPC service).
    fn responsibility_get_pid_responsible_for_pid(pid: libc::pid_t) -> libc::pid_t;
}

/// Kills `pid` only while it is still a WebKit WebContent process this app is responsible for,
/// so a pid already reused by something else, or another app's page, is left alone.
#[cfg(target_os = "macos")]
fn kill_if_web_content(pid: libc::pid_t) -> bool {
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the buffer is writable for its full length, which is passed alongside it.
    let written = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    let Ok(written) = usize::try_from(written) else {
        return false;
    };
    let is_web_content = std::str::from_utf8(&path[..written.min(path.len())])
        .is_ok_and(|path| path.contains("com.apple.WebKit.WebContent"));
    // SAFETY: a plain query of process attributes by pid.
    let ours = is_web_content
        && unsafe { responsibility_get_pid_responsible_for_pid(pid) }
            == std::process::id() as libc::pid_t;
    if super::probe_enabled() && is_web_content && !ours {
        log::info!(target: "app_surfaces", "content process pid={pid} is not this app's; not signalled");
    }
    // SAFETY: plain signal delivery to a process of this user.
    ours && unsafe { libc::kill(pid, libc::SIGKILL) } == 0
}

/// A page that stopped answering keeps its content process busy until the user reloads; the
/// host ends it as soon as it declares the app stopped.
pub(super) fn end_process(app: &AppHandle, label: &str) {
    #[cfg(target_os = "macos")]
    if let Some(child) = app.get_webview(label) {
        end_content_process(&child);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    super::gtk_layer::terminate(app, label);
    #[cfg(not(unix))]
    let _ = (app, label);
}

/// Child webviews that exist right now, whatever the registry believes.
pub(super) fn surface_labels(app: &AppHandle) -> Vec<String> {
    app.webviews()
        .into_keys()
        .filter(|label| label.starts_with(super::SURFACE_LABEL_PREFIX))
        .collect()
}

/// Main thread. The host window is gone; end the content processes of any child webview still
/// alive and drop what the platform layer kept of the window.
pub(super) fn forget_host_window(app: &AppHandle) {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = app;
        super::gtk_layer::reset();
    }
    #[cfg(target_os = "macos")]
    for label in surface_labels(app) {
        if let Some(child) = app.get_webview(&label) {
            end_content_process(&child);
        }
    }
}

/// DEV probe: child webviews that exist right now.
#[cfg(debug_assertions)]
pub(super) fn surface_webview_count(app: &AppHandle) -> usize {
    surface_labels(app).len()
}

pub(super) async fn snapshot(app: &AppHandle, label: &str) -> Result<Vec<u8>, String> {
    let child = app
        .get_webview(label)
        .ok_or_else(|| format!("app surface: webview '{label}' not found"))?;
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let primed = super::gtk_layer::prime_for_still(app, label).await;
        let still = crate::window_capture::capture_webview_viewport(child, SNAPSHOT_TIMEOUT).await;
        if primed {
            super::gtk_layer::end_still(app, label);
        }
        still
    }
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    {
        crate::window_capture::capture_webview_viewport(child, SNAPSHOT_TIMEOUT).await
    }
}
