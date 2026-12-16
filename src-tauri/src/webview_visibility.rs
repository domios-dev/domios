//! Keeps Windows WebView2 controller visibility aligned with native window
//! minimize/restore so `document.visibilityState` becomes `"hidden"` while
//! minimized and Chromium stops painting until restore.
//!
//! macOS (`WKWebView`) and Linux (`WebKitGTK`) propagate minimize/iconify to
//! page visibility natively, so this module is a no-op off Windows.

#[cfg(any(windows, test))]
use std::collections::HashSet;
#[cfg(windows)]
use std::sync::OnceLock;

#[cfg(not(windows))]
use codeterm_client_shell::app_runtime::WebviewWindow;
use codeterm_client_shell::app_runtime::Window;
#[cfg(windows)]
use codeterm_client_shell::app_runtime::{Runtime, WebviewWindow};
#[cfg(windows)]
use parking_lot::Mutex;
#[cfg(windows)]
use tauri::Manager;

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VisibilityTransition {
    Hide,
    Show,
    NoChange,
}

#[cfg(any(windows, test))]
#[derive(Default)]
pub(crate) struct MinimizedWebviewTracker {
    hidden_for_minimize: HashSet<String>,
}

#[cfg(any(windows, test))]
impl MinimizedWebviewTracker {
    pub(crate) fn on_resize(&mut self, label: &str, minimized: bool) -> VisibilityTransition {
        if minimized {
            if self.hidden_for_minimize.insert(label.to_string()) {
                VisibilityTransition::Hide
            } else {
                VisibilityTransition::NoChange
            }
        } else if self.hidden_for_minimize.remove(label) {
            VisibilityTransition::Show
        } else {
            VisibilityTransition::NoChange
        }
    }

    pub(crate) fn restore_if_hidden(&mut self, label: &str) -> bool {
        self.hidden_for_minimize.remove(label)
    }

    pub(crate) fn is_hidden(&self, label: &str) -> bool {
        self.hidden_for_minimize.contains(label)
    }

    pub(crate) fn forget(&mut self, label: &str) {
        self.hidden_for_minimize.remove(label);
    }
}

#[cfg(windows)]
fn tracker() -> &'static Mutex<MinimizedWebviewTracker> {
    static TRACKER: OnceLock<Mutex<MinimizedWebviewTracker>> = OnceLock::new();
    TRACKER.get_or_init(|| Mutex::new(MinimizedWebviewTracker::default()))
}

#[cfg(windows)]
fn is_window_iconic(window: &WebviewWindow<Runtime>) -> bool {
    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::IsIconic(
            hwnd.0 as windows_sys::Win32::Foundation::HWND,
        ) != 0
    }
}

#[cfg(windows)]
fn set_controller_visible(window: &WebviewWindow<Runtime>, visible: bool) {
    let label = window.label().to_string();
    if let Err(error) = window.with_webview(move |wv| {
        if let Err(err) = unsafe { wv.controller().SetIsVisible(visible) } {
            log::debug!("[webview-visibility] SetIsVisible({visible}) failed for '{label}': {err}");
        }
    }) {
        log::debug!("[webview-visibility] dispatch SetIsVisible({visible}) failed: {error}");
    }
}

/// Syncs WebView2 `IsVisible` on minimize/restore for all page windows on Windows.
/// Blur and occlusion are intentionally ignored so visible unfocused windows stay live.
pub(crate) fn handle_window_event(window: &Window, event: &tauri::WindowEvent) {
    #[cfg(windows)]
    {
        let label = window.label();
        if crate::screenshot::is_overlay_window(label) {
            return;
        }
        match event {
            tauri::WindowEvent::Resized(size) => {
                let Some(webview_window) = window.app_handle().get_webview_window(label) else {
                    return;
                };
                let was_hidden = tracker().lock().is_hidden(label);
                let minimized = if size.width == 0 && size.height == 0 {
                    is_window_iconic(&webview_window)
                } else if was_hidden {
                    is_window_iconic(&webview_window)
                } else {
                    false
                };
                match tracker().lock().on_resize(label, minimized) {
                    VisibilityTransition::Hide => set_controller_visible(&webview_window, false),
                    VisibilityTransition::Show => set_controller_visible(&webview_window, true),
                    VisibilityTransition::NoChange => {}
                }
            }
            tauri::WindowEvent::Destroyed => {
                tracker().lock().forget(label);
            }
            _ => {}
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, event);
    }
}

/// Restores WebView2 `IsVisible(true)` before showing/unminimizing a minimized window
/// so the first revealed frame is current instead of white or stale.
pub(crate) fn restore_before_show(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        if tracker().lock().restore_if_hidden(window.label()) {
            set_controller_visible(window, true);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
}

#[cfg(windows)]
pub(crate) fn is_hidden_for_minimize(label: &str) -> bool {
    tracker().lock().is_hidden(label)
}

/// Re-applies `SetIsVisible(false)` after a temporary `CapturePreview` unhide only if
/// the window is still minimized, avoiding a race with a concurrent user restore.
#[cfg(windows)]
pub(crate) fn rehide_if_still_minimized(webview: &tauri::Webview<Runtime>) {
    let label = webview.label().to_string();
    let Some(webview_window) = webview.app_handle().get_webview_window(&label) else {
        return;
    };
    if tracker().lock().is_hidden(&label) && is_window_iconic(&webview_window) {
        set_controller_visible(&webview_window, false);
    }
}

#[cfg(test)]
mod tests;
