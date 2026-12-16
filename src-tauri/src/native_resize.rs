use codeterm_client_shell::app_runtime::Runtime as Wry;
use codeterm_client_shell::app_runtime::WebviewWindow;
use tauri::Emitter;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            IsIconic, SC_MAXIMIZE, SC_RESTORE, SIZE_MINIMIZED, WA_INACTIVE, WM_ACTIVATE,
            WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_NCDESTROY, WM_SHOWWINDOW, WM_SIZE, WM_SYSCOMMAND,
        },
    },
};

const SUBCLASS_ID: usize = 0x4354_525a;
pub const RESIZE_COMMIT_EVENT: &str = "terminal-window-resize-commit";
pub const RESIZE_START_EVENT: &str = "terminal-window-resize-start";

struct ResizeHookState {
    window: WebviewWindow<Wry>,
    in_size_move: bool,
    emit_resize_events: bool,
}

unsafe extern "system" fn resize_subclass_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    subclass_id: usize,
    state_ptr: usize,
) -> LRESULT {
    let state = &mut *(state_ptr as *mut ResizeHookState);
    match message {
        WM_ENTERSIZEMOVE => {
            state.in_size_move = true;
            if state.emit_resize_events {
                let _ = state.window.emit(RESIZE_START_EVENT, ());
            }
        }
        WM_EXITSIZEMOVE => {
            state.in_size_move = false;
            if state.emit_resize_events {
                let _ = state.window.emit(RESIZE_COMMIT_EVENT, ());
            }
        }
        WM_SYSCOMMAND => {
            let command = (wparam & 0xfff0) as u32;
            if command == SC_RESTORE || command == SC_MAXIMIZE {
                crate::webview_visibility::on_native_syscommand(&state.window, command);
            }
        }
        WM_SIZE => {
            let size_type = wparam as u32;
            let width = (lparam as usize & 0xffff) as u32;
            let height = ((lparam as usize >> 16) & 0xffff) as u32;
            crate::webview_visibility::on_native_size(&state.window, size_type, width, height);
            if state.emit_resize_events && !state.in_size_move && size_type != SIZE_MINIMIZED {
                let _ = state.window.emit(RESIZE_COMMIT_EVENT, ());
            }
        }
        WM_ACTIVATE => {
            let active_state = (wparam & 0xffff) as u32;
            let minimized = ((wparam >> 16) & 0xffff) != 0;
            if active_state != WA_INACTIVE && !minimized {
                crate::webview_visibility::on_native_activate(&state.window, active_state);
            }
        }
        WM_SHOWWINDOW => {
            if wparam != 0 && IsIconic(hwnd) == 0 {
                crate::webview_visibility::on_native_show(&state.window);
            }
        }
        WM_NCDESTROY => {
            crate::webview_visibility::forget_window(state.window.label());
            RemoveWindowSubclass(hwnd, Some(resize_subclass_proc), subclass_id);
            drop(Box::from_raw(state_ptr as *mut ResizeHookState));
        }
        _ => {}
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

pub fn install(window: &WebviewWindow<Wry>) -> Result<(), Box<dyn std::error::Error>> {
    let hwnd = window.hwnd()?.0 as HWND;
    let mut existing: usize = 0;
    let already_installed = unsafe {
        GetWindowSubclass(hwnd, Some(resize_subclass_proc), SUBCLASS_ID, &mut existing) != 0
    };
    if already_installed {
        return Ok(());
    }
    let label = window.label().to_string();
    let emit_resize_events = label == crate::main_view::MAIN_VIEW_LABEL;
    let state = Box::into_raw(Box::new(ResizeHookState {
        window: window.clone(),
        in_size_move: false,
        emit_resize_events,
    }));
    let installed = unsafe {
        SetWindowSubclass(
            hwnd,
            Some(resize_subclass_proc),
            SUBCLASS_ID,
            state as usize,
        )
    };
    if installed == 0 {
        unsafe { drop(Box::from_raw(state)) };
        return Err(std::io::Error::last_os_error().into());
    }
    log::debug!("[webview-visibility] installed native hook for '{label}'");
    Ok(())
}

/// Installs the Win32 subclass on the window's owning UI thread (required for callers on Tokio).
pub fn install_on_main_thread(window: &WebviewWindow<Wry>) {
    let target = window.clone();
    let label = window.label().to_string();
    let hook_label = label.clone();
    if let Err(error) = window.run_on_main_thread(move || {
        if let Err(err) = install(&target) {
            log::warn!(
                "[webview-visibility] failed to install native hook for '{hook_label}': {err}"
            );
        }
    }) {
        log::warn!(
            "[webview-visibility] failed to dispatch native hook install for '{label}': {error}"
        );
    }
}
