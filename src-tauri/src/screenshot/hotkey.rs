use codeterm_client_shell::app_runtime::AppHandle;
use tauri::Emitter;

use super::types::{parse_shortcut, GlobalHotkeyResponse};

pub(crate) const EVENT_GLOBAL_HOTKEY: &str = "screenshot-global-hotkey";

pub(crate) fn emit_global_hotkey(app: &AppHandle) {
    let _ = app.emit(EVENT_GLOBAL_HOTKEY, ());
}

pub(crate) fn conflict_response(shortcut: &str) -> GlobalHotkeyResponse {
    GlobalHotkeyResponse {
        status: "conflict",
        shortcut: shortcut.to_owned(),
        message: Some(format!(
            "{shortcut} is already in use by another app. Choose another shortcut."
        )),
    }
}

pub(crate) fn ok_response(shortcut: &str) -> GlobalHotkeyResponse {
    GlobalHotkeyResponse {
        status: "ok",
        shortcut: shortcut.to_owned(),
        message: None,
    }
}

pub(crate) fn disabled_response() -> GlobalHotkeyResponse {
    GlobalHotkeyResponse {
        status: "disabled",
        shortcut: String::new(),
        message: None,
    }
}

pub(crate) fn set_global_hotkey(app: &AppHandle, shortcut: &str) -> GlobalHotkeyResponse {
    let trimmed = shortcut.trim();
    let parsed = match parse_shortcut(trimmed, cfg!(target_os = "macos")) {
        Ok(Some(parsed)) => Some(parsed),
        Ok(None) => None,
        Err(err) => {
            unregister_platform_hotkey();
            return GlobalHotkeyResponse {
                status: "error",
                shortcut: trimmed.to_owned(),
                message: Some(err),
            };
        }
    };

    #[cfg(windows)]
    {
        super::windows_hotkey::set_hotkey(app.clone(), trimmed, parsed)
    }

    #[cfg(target_os = "macos")]
    {
        super::macos_hotkey::set_hotkey(app.clone(), trimmed, parsed)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        super::linux_hotkey::set_hotkey(app.clone(), trimmed, parsed)
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = (app, parsed);
        disabled_response()
    }
}

pub(crate) fn unregister_platform_hotkey() {
    #[cfg(windows)]
    super::windows_hotkey::unregister();
    #[cfg(target_os = "macos")]
    super::macos_hotkey::unregister();
    #[cfg(all(unix, not(target_os = "macos")))]
    super::linux_hotkey::unregister();
}

pub(crate) fn shutdown() {
    #[cfg(windows)]
    super::windows_hotkey::shutdown();
    #[cfg(target_os = "macos")]
    super::macos_hotkey::shutdown();
    #[cfg(all(unix, not(target_os = "macos")))]
    super::linux_hotkey::shutdown();
}
