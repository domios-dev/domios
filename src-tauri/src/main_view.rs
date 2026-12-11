//! The desktop host view: window and webview "main".
//!
//! Native app surfaces add child webviews to the main window, after which Tauri no longer counts
//! it as a "webview window": `get_webview_window("main")` returns None and a `WebviewWindow`
//! command argument is refused. The host is therefore resolved here, from the handle kept when
//! its window was created, and commands take the calling `Webview`.

use codeterm_client_shell::app_runtime::{AppHandle, Runtime, WebviewWindow};
use parking_lot::Mutex;
use tauri::Manager;

pub(crate) const MAIN_VIEW_LABEL: &str = "main";

/// The webview a command was invoked from; valid whether or not its window has child webviews.
pub(crate) type CallerWebview = tauri::Webview<Runtime>;

#[derive(Default)]
struct MainViewSlot(Mutex<Option<WebviewWindow>>);

/// Called once the main window is built, before any child webview can join it.
pub(crate) fn remember(window: &WebviewWindow) {
    let app = window.app_handle();
    app.manage(MainViewSlot::default());
    *app.state::<MainViewSlot>().0.lock() = Some(window.clone());
}

/// The live main view, or None while no main webview exists.
pub(crate) fn main_view(app: &AppHandle) -> Option<WebviewWindow> {
    // Windows has no child webviews (iframe backend), so its main window stays a webview window;
    // the multi-webview lookup exists only where tauri's `unstable` feature is enabled.
    #[cfg(not(windows))]
    app.get_webview(MAIN_VIEW_LABEL)?;
    #[cfg(windows)]
    app.get_webview_window(MAIN_VIEW_LABEL)?;
    app.try_state::<MainViewSlot>()?.0.lock().clone()
}

/// Drops the handle of a destroyed main window.
pub(crate) fn forget(app: &AppHandle) {
    if let Some(slot) = app.try_state::<MainViewSlot>() {
        slot.0.lock().take();
    }
}

#[cfg(test)]
mod tests;
