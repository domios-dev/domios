//! Fault isolation for Workspace App frames: when an app's own renderer process dies, tell the
//! frontend which app origins died so only those apps show "App stopped" and reload.
//! Windows (WebView2) reports it natively; other platforms report from their own app surfaces.

use serde::Serialize;

/// Emitted on Windows by the WebView2 frame-crash handler and elsewhere by native app surfaces.
pub(crate) const EVENT_APP_SURFACE_CRASHED: &str = "workspace-app-surface-crashed";

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
pub(crate) struct AppSurfaceCrashed {
    pub app_ids: Vec<String>,
    pub origins: Vec<String>,
}

/// Origins (scheme://host:port) of the failed frames' URLs, deduplicated, invalid URLs dropped.
/// Native app surfaces name their app directly, so only WebView2 frame crashes need origins.
#[cfg(any(windows, test))]
pub(crate) fn crashed_frame_origins<'a>(sources: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut origins: Vec<String> = Vec::new();
    for source in sources {
        let Ok(url) = url::Url::parse(source) else {
            continue;
        };
        let origin = url.origin();
        if !origin.is_tuple() {
            continue;
        }
        let serialized = origin.ascii_serialization();
        if !origins.contains(&serialized) {
            origins.push(serialized);
        }
    }
    origins
}

/// Reports app-frame renderer crashes of this window's webview. No-op off Windows.
pub(crate) fn install(window: &codeterm_client_shell::app_runtime::WebviewWindow) {
    #[cfg(windows)]
    windows_impl::install(window);
    #[cfg(not(windows))]
    let _ = window;
}

#[cfg(windows)]
mod windows_impl {
    use std::cell::RefCell;
    use std::collections::HashMap;

    use tauri::{Emitter, Manager, WindowEvent};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2ProcessFailedEventArgs, ICoreWebView2ProcessFailedEventArgs2,
        COREWEBVIEW2_PROCESS_FAILED_KIND,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
    };
    use webview2_com::{take_pwstr, ProcessFailedEventHandler};
    use windows::core::{Interface, BOOL, PWSTR};

    use super::{crashed_frame_origins, AppSurfaceCrashed, EVENT_APP_SURFACE_CRASHED};

    thread_local! {
        /// Handler registrations per window label. WebView2 objects live on the UI thread, which
        /// is also where `with_webview` and window events run, so they never leave it.
        static REGISTRATIONS: RefCell<HashMap<String, (ICoreWebView2, i64)>> =
            RefCell::new(HashMap::new());
    }

    fn unregister(label: &str) {
        let registration = REGISTRATIONS.with(|map| map.borrow_mut().remove(label));
        if let Some((core, token)) = registration {
            if let Err(error) = unsafe { core.remove_ProcessFailed(token) } {
                log::debug!("[app-faults] remove handler for '{label}': {error}");
            }
        }
    }

    pub(super) fn install(window: &codeterm_client_shell::app_runtime::WebviewWindow) {
        // The handler holds the app handle and the window label, never the window itself, and
        // reports only to that window.
        let app = window.app_handle().clone();
        let label = window.label().to_string();
        let target = label.clone();
        let posted = window.with_webview(move |wv| {
            let core = match unsafe { wv.controller().CoreWebView2() } {
                Ok(core) => core,
                Err(error) => {
                    log::warn!("[app-faults] CoreWebView2 unavailable for '{label}': {error}");
                    return;
                }
            };
            let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
                if let Some(args) = args {
                    let origins = failed_app_frame_origins(&args);
                    if !origins.is_empty() {
                        log::warn!("[app-faults] app frame renderer exited: {origins:?}");
                        let _ = app.emit_to(
                            target.as_str(),
                            EVENT_APP_SURFACE_CRASHED,
                            AppSurfaceCrashed {
                                app_ids: Vec::new(),
                                origins,
                            },
                        );
                    }
                }
                Ok(())
            }));
            unregister(&label);
            let mut token = 0_i64;
            match unsafe { core.add_ProcessFailed(&handler, &mut token) } {
                Ok(()) => REGISTRATIONS.with(|map| {
                    map.borrow_mut().insert(label.clone(), (core, token));
                }),
                Err(error) => log::warn!(
                    "[app-faults] cannot watch app frame renderers for '{label}': {error}"
                ),
            }
        });
        if let Err(error) = posted {
            log::warn!("[app-faults] cannot reach webview: {error}");
            return;
        }
        let destroyed_label = window.label().to_string();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                unregister(&destroyed_label);
            }
        });
    }

    fn failed_app_frame_origins(args: &ICoreWebView2ProcessFailedEventArgs) -> Vec<String> {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        if unsafe { args.ProcessFailedKind(&mut kind) }.is_err()
            || kind != COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
        {
            return Vec::new();
        }
        let Ok(args2) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() else {
            return Vec::new();
        };
        let Ok(frames) = (unsafe { args2.FrameInfosForFailedProcess() }) else {
            return Vec::new();
        };
        let Ok(iterator) = (unsafe { frames.GetIterator() }) else {
            return Vec::new();
        };
        let mut sources = Vec::new();
        loop {
            let mut has_current = BOOL::default();
            if unsafe { iterator.HasCurrent(&mut has_current) }.is_err() || !has_current.as_bool() {
                break;
            }
            if let Ok(frame) = unsafe { iterator.GetCurrent() } {
                let mut source = PWSTR::null();
                if unsafe { frame.Source(&mut source) }.is_ok() {
                    sources.push(take_pwstr(source));
                }
            }
            let mut has_next = BOOL::default();
            if unsafe { iterator.MoveNext(&mut has_next) }.is_err() || !has_next.as_bool() {
                break;
            }
        }
        crashed_frame_origins(sources.iter().map(String::as_str))
    }
}

#[cfg(test)]
mod tests;
