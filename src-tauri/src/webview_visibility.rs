//! Keeps Windows WebView2 controller visibility aligned with native window
//! minimize/restore so `document.visibilityState` becomes `"hidden"` while
//! minimized and Chromium stops painting until restore.
//!
//! macOS (`WKWebView`) and Linux (`WebKitGTK`) propagate minimize/iconify to
//! page visibility natively, so this module is a no-op off Windows.

#[cfg(any(windows, test))]
use std::collections::HashMap;
#[cfg(windows)]
use std::sync::OnceLock;

#[cfg(not(windows))]
use codeterm_client_shell::app_runtime::WebviewWindow;
use codeterm_client_shell::app_runtime::Window;
#[cfg(windows)]
use codeterm_client_shell::app_runtime::{Runtime, WebviewWindow};
#[cfg(any(windows, test))]
use parking_lot::Mutex;
#[cfg(windows)]
use tauri::Manager;
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{SIZE_MAXIMIZED, SIZE_MINIMIZED, SIZE_RESTORED};

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VisibilityTransition {
    Hide(u64),
    Show(u64),
    NoChange,
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowState {
    HiddenForMinimize { generation: u64 },
    NeedsRestore { generation: u64, pending: bool },
}

#[cfg(any(windows, test))]
#[derive(Default)]
pub(crate) struct MinimizedWebviewTracker {
    entries: HashMap<String, WindowState>,
    next_generation: u64,
}

#[cfg(any(windows, test))]
impl MinimizedWebviewTracker {
    fn bump(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        self.next_generation
    }

    pub(crate) fn on_minimize(&mut self, label: &str) -> VisibilityTransition {
        if matches!(
            self.entries.get(label),
            Some(WindowState::HiddenForMinimize { .. })
        ) {
            return VisibilityTransition::NoChange;
        }
        let generation = self.bump();
        self.entries.insert(
            label.to_string(),
            WindowState::HiddenForMinimize { generation },
        );
        VisibilityTransition::Hide(generation)
    }

    pub(crate) fn on_restore(&mut self, label: &str) -> VisibilityTransition {
        match self.entries.get(label) {
            Some(WindowState::HiddenForMinimize { .. })
            | Some(WindowState::NeedsRestore { pending: false, .. }) => {
                let generation = self.bump();
                self.entries.insert(
                    label.to_string(),
                    WindowState::NeedsRestore {
                        generation,
                        pending: true,
                    },
                );
                VisibilityTransition::Show(generation)
            }
            Some(WindowState::NeedsRestore { pending: true, .. }) | None => {
                VisibilityTransition::NoChange
            }
        }
    }

    pub(crate) fn is_current_hide(&self, label: &str, generation: u64) -> bool {
        matches!(
            self.entries.get(label),
            Some(WindowState::HiddenForMinimize { generation: current }) if *current == generation
        )
    }

    pub(crate) fn is_current_show(&self, label: &str, generation: u64) -> bool {
        matches!(
            self.entries.get(label),
            Some(WindowState::NeedsRestore {
                generation: current,
                pending: true
            }) if *current == generation
        )
    }

    pub(crate) fn on_show_succeeded(&mut self, label: &str, generation: u64) {
        if matches!(
            self.entries.get(label),
            Some(WindowState::NeedsRestore { generation: current, .. }) if *current == generation
        ) {
            self.entries.remove(label);
        }
    }

    pub(crate) fn on_show_failed(&mut self, label: &str, generation: u64) -> bool {
        if let Some(WindowState::NeedsRestore {
            generation: current,
            pending,
        }) = self.entries.get_mut(label)
        {
            if *current == generation {
                *pending = false;
                return true;
            }
        }
        false
    }

    pub(crate) fn on_hide_cancelled_not_iconic(&mut self, label: &str, generation: u64) {
        if self.is_current_hide(label, generation) {
            self.entries.remove(label);
        }
    }

    pub(crate) fn hidden_generation(&self, label: &str) -> Option<u64> {
        match self.entries.get(label) {
            Some(WindowState::HiddenForMinimize { generation }) => Some(*generation),
            _ => None,
        }
    }

    pub(crate) fn is_hidden(&self, label: &str) -> bool {
        self.hidden_generation(label).is_some()
    }

    pub(crate) fn is_tracked(&self, label: &str) -> bool {
        self.entries.contains_key(label)
    }

    pub(crate) fn forget(&mut self, label: &str) {
        self.entries.remove(label);
    }
}

#[cfg(any(windows, test))]
pub(crate) struct LockedTracker(Mutex<MinimizedWebviewTracker>);

#[cfg(any(windows, test))]
impl Default for LockedTracker {
    fn default() -> Self {
        Self(Mutex::new(MinimizedWebviewTracker::default()))
    }
}

#[cfg(any(windows, test))]
impl LockedTracker {
    /// Single lock entry point for the visibility tracker so no guard can ever live across
    /// an inline `with_webview` dispatch or `if let` scrutinee.
    pub(crate) fn with<R>(&self, f: impl FnOnce(&mut MinimizedWebviewTracker) -> R) -> R {
        let mut guard = self.0.lock();
        f(&mut guard)
    }

    #[cfg(test)]
    pub(crate) fn try_with<R>(
        &self,
        f: impl FnOnce(&mut MinimizedWebviewTracker) -> R,
    ) -> Option<R> {
        let mut guard = self.0.try_lock()?;
        Some(f(&mut guard))
    }

    pub(crate) fn restore_and_dispatch(
        &self,
        label: &str,
        dispatch: impl FnOnce(u64),
    ) -> VisibilityTransition {
        let transition = self.with(|state| state.on_restore(label));
        if let VisibilityTransition::Show(generation) = transition {
            dispatch(generation);
        }
        transition
    }

    pub(crate) fn rehide_if_minimized_and_dispatch(
        &self,
        label: &str,
        still_iconic: impl FnOnce() -> bool,
        dispatch: impl FnOnce(u64),
    ) -> Option<u64> {
        let Some(generation) = self.with(|state| state.hidden_generation(label)) else {
            return None;
        };
        if still_iconic() {
            dispatch(generation);
            return Some(generation);
        }
        None
    }
}

#[cfg(windows)]
fn global_tracker() -> &'static LockedTracker {
    static TRACKER: OnceLock<LockedTracker> = OnceLock::new();
    TRACKER.get_or_init(LockedTracker::default)
}

#[cfg(windows)]
fn with_tracker<R>(f: impl FnOnce(&mut MinimizedWebviewTracker) -> R) -> R {
    global_tracker().with(f)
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

/// Ensures a dispatched `SetIsVisible(true)` closure that is dropped without running still
/// marks the restore attempt as failed so the next activation retries instead of wedging.
#[cfg(windows)]
struct PendingShowGuard {
    label: String,
    generation: u64,
    reason: &'static str,
    settled: bool,
}

#[cfg(windows)]
impl PendingShowGuard {
    fn settle(&mut self) {
        self.settled = true;
    }
}

#[cfg(windows)]
impl Drop for PendingShowGuard {
    fn drop(&mut self) {
        if !self.settled && with_tracker(|state| state.on_show_failed(&self.label, self.generation))
        {
            log::warn!(
                "[webview-visibility] SetIsVisible(true) closure dropped before running for '{}' (reason={}, gen={}); will retry on next activation",
                self.label,
                self.reason,
                self.generation
            );
        }
    }
}

#[cfg(windows)]
fn dispatch_hide(window: &WebviewWindow<Runtime>, generation: u64, reason: &'static str) {
    let label = window.label().to_string();
    let check_window = window.clone();
    if let Err(error) = window.with_webview(move |wv| {
        if !with_tracker(|state| state.is_current_hide(&label, generation)) {
            log::debug!(
                "[webview-visibility] skipped stale SetIsVisible(false) for '{label}' (reason={reason}, gen={generation})"
            );
            return;
        }
        if !is_window_iconic(&check_window) {
            with_tracker(|state| state.on_hide_cancelled_not_iconic(&label, generation));
            log::debug!(
                "[webview-visibility] skipped SetIsVisible(false) for '{label}' (reason={reason}, gen={generation}): window no longer iconic"
            );
            return;
        }
        match unsafe { wv.controller().SetIsVisible(false) } {
            Ok(()) => {
                log::debug!(
                    "[webview-visibility] SetIsVisible(false) ok for '{label}' (reason={reason}, gen={generation})"
                );
            }
            Err(err) => {
                log::debug!(
                    "[webview-visibility] SetIsVisible(false) failed for '{label}' (reason={reason}, gen={generation}): {err}"
                );
            }
        }
    }) {
        log::debug!(
            "[webview-visibility] dispatch SetIsVisible(false) failed for '{}' (reason={reason}, gen={generation}): {error}",
            window.label()
        );
    }
}

#[cfg(windows)]
fn dispatch_show(window: &WebviewWindow<Runtime>, generation: u64, reason: &'static str) {
    let label = window.label().to_string();
    let guard = PendingShowGuard {
        label: label.clone(),
        generation,
        reason,
        settled: false,
    };
    if let Err(error) = window.with_webview(move |wv| {
        // Move the whole guard into the closure (avoid Rust 2021 disjoint capture of `settled`).
        let mut guard = guard;
        if !with_tracker(|state| state.is_current_show(&label, generation)) {
            guard.settle();
            log::debug!(
                "[webview-visibility] skipped stale SetIsVisible(true) for '{label}' (reason={reason}, gen={generation})"
            );
            return;
        }
        match unsafe { wv.controller().SetIsVisible(true) } {
            Ok(()) => {
                with_tracker(|state| state.on_show_succeeded(&label, generation));
                guard.settle();
                log::debug!(
                    "[webview-visibility] SetIsVisible(true) ok for '{label}' (reason={reason}, gen={generation})"
                );
            }
            Err(err) => {
                with_tracker(|state| state.on_show_failed(&label, generation));
                guard.settle();
                log::warn!(
                    "[webview-visibility] SetIsVisible(true) failed for '{label}' (reason={reason}, gen={generation}): {err}; will retry on next activation"
                );
            }
        }
    }) {
        // `guard` moved into the closure and dropped on Err, which already marked the failure.
        log::warn!(
            "[webview-visibility] dispatch SetIsVisible(true) failed for '{}' (reason={reason}, gen={generation}): {error}; will retry on next activation",
            window.label()
        );
    }
}

#[cfg(windows)]
fn trigger_restore(window: &WebviewWindow<Runtime>, reason: &'static str) {
    let label = window.label();
    if crate::screenshot::is_overlay_window(label) {
        return;
    }
    global_tracker().restore_and_dispatch(label, |generation| {
        log::debug!(
            "[webview-visibility] restore triggered for '{label}' (reason={reason}, gen={generation})"
        );
        dispatch_show(window, generation, reason);
    });
}

/// Handles native Win32 `WM_SIZE` directly so minimize/restore works reliably even when
/// custom chrome or Tauri's `WindowEvent::Resized` normalization hides `(0, 0)` sizes.
#[cfg(windows)]
pub(crate) fn on_native_size(
    window: &WebviewWindow<Runtime>,
    size_type: u32,
    width: u32,
    height: u32,
) {
    let label = window.label();
    if crate::screenshot::is_overlay_window(label) {
        return;
    }
    match size_type {
        SIZE_MINIMIZED => {
            let transition = with_tracker(|state| state.on_minimize(label));
            log::debug!(
                "[webview-visibility] WM_SIZE SIZE_MINIMIZED ({width}x{height}) label='{label}' -> {transition:?}"
            );
            if let VisibilityTransition::Hide(generation) = transition {
                dispatch_hide(window, generation, "wm_size_minimized");
            }
        }
        SIZE_RESTORED | SIZE_MAXIMIZED => {
            let (was_tracked, transition) = with_tracker(|state| {
                let tracked = state.is_tracked(label);
                let transition = if tracked {
                    state.on_restore(label)
                } else {
                    VisibilityTransition::NoChange
                };
                (tracked, transition)
            });
            if !was_tracked {
                return;
            }
            let kind = if size_type == SIZE_MAXIMIZED {
                "SIZE_MAXIMIZED"
            } else {
                "SIZE_RESTORED"
            };
            log::debug!(
                "[webview-visibility] WM_SIZE {kind} ({width}x{height}) label='{label}' -> {transition:?}"
            );
            if let VisibilityTransition::Show(generation) = transition {
                let reason = if size_type == SIZE_MAXIMIZED {
                    "wm_size_maximized"
                } else {
                    "wm_size_restored"
                };
                dispatch_show(window, generation, reason);
            }
        }
        _ => {}
    }
}

#[cfg(windows)]
pub(crate) fn on_native_syscommand(window: &WebviewWindow<Runtime>, command: u32) {
    let label = window.label();
    if crate::screenshot::is_overlay_window(label) || !with_tracker(|state| state.is_tracked(label))
    {
        return;
    }
    log::debug!("[webview-visibility] WM_SYSCOMMAND cmd={command:#x} label='{label}'");
    trigger_restore(window, "wm_syscommand");
}

#[cfg(windows)]
pub(crate) fn on_native_activate(window: &WebviewWindow<Runtime>, active_state: u32) {
    let label = window.label();
    if crate::screenshot::is_overlay_window(label) || !with_tracker(|state| state.is_tracked(label))
    {
        return;
    }
    log::debug!("[webview-visibility] WM_ACTIVATE state={active_state} label='{label}'");
    trigger_restore(window, "wm_activate");
}

#[cfg(windows)]
pub(crate) fn on_native_show(window: &WebviewWindow<Runtime>) {
    let label = window.label();
    if crate::screenshot::is_overlay_window(label) || !with_tracker(|state| state.is_tracked(label))
    {
        return;
    }
    log::debug!("[webview-visibility] WM_SHOWWINDOW(show) label='{label}'");
    trigger_restore(window, "wm_showwindow");
}

#[cfg(windows)]
pub(crate) fn forget_window(label: &str) {
    with_tracker(|state| state.forget(label));
}

/// Retries restore on focus if a prior `SetIsVisible(true)` failed and cleans up on destroy.
pub(crate) fn handle_window_event(window: &Window, event: &tauri::WindowEvent) {
    #[cfg(windows)]
    {
        let label = window.label();
        if crate::screenshot::is_overlay_window(label) {
            return;
        }
        match event {
            tauri::WindowEvent::Focused(true) => {
                if with_tracker(|state| state.is_tracked(label)) {
                    if let Some(webview_window) = window.app_handle().get_webview_window(label) {
                        if !is_window_iconic(&webview_window) {
                            trigger_restore(&webview_window, "window_event_focused");
                        }
                    }
                }
            }
            tauri::WindowEvent::Destroyed => {
                with_tracker(|state| state.forget(label));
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
        trigger_restore(window, "restore_before_show");
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
}

#[cfg(windows)]
pub(crate) fn is_hidden_for_minimize(label: &str) -> bool {
    with_tracker(|state| state.is_hidden(label))
}

/// Re-applies `SetIsVisible(false)` after a temporary `CapturePreview` unhide only if
/// the window is still minimized, avoiding a race with a concurrent user restore.
#[cfg(windows)]
pub(crate) fn rehide_if_still_minimized(webview: &tauri::Webview<Runtime>) {
    let label = webview.label().to_string();
    let Some(webview_window) = webview.app_handle().get_webview_window(&label) else {
        return;
    };
    global_tracker().rehide_if_minimized_and_dispatch(
        &label,
        || is_window_iconic(&webview_window),
        |generation| dispatch_hide(&webview_window, generation, "capture_rehide"),
    );
}

#[cfg(test)]
mod tests;
