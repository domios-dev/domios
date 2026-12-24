use codeterm_client_shell::app_runtime::AppHandle;
use tauri::Emitter;

use super::types::{parse_shortcut, GlobalHotkeyResponse};

pub(crate) const EVENT_GLOBAL_HOTKEY: &str = "screenshot-global-hotkey";
const EVENT_RECORDING_HOTKEY: &str = "screen-record-global-hotkey";

/// Each global shortcut owns one platform registration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HotkeySlot {
    Screenshot,
    Recording,
}

impl HotkeySlot {
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) const COUNT: usize = 2;

    pub(crate) fn index(self) -> usize {
        match self {
            HotkeySlot::Screenshot => 0,
            HotkeySlot::Recording => 1,
        }
    }

    /// The platform registration id; zero is not a valid one everywhere.
    #[cfg_attr(all(unix, not(target_os = "macos")), allow(dead_code))]
    pub(crate) fn id(self) -> u32 {
        self.index() as u32 + 1
    }

    #[cfg_attr(all(unix, not(target_os = "macos")), allow(dead_code))]
    pub(crate) fn from_id(id: u32) -> Option<Self> {
        match id {
            1 => Some(HotkeySlot::Screenshot),
            2 => Some(HotkeySlot::Recording),
            _ => None,
        }
    }
}

pub(crate) fn emit_global_hotkey(app: &AppHandle, slot: HotkeySlot) {
    match slot {
        HotkeySlot::Screenshot => {
            let _ = app.emit(EVENT_GLOBAL_HOTKEY, ());
        }
        // Stopping must not depend on the window being visible or awake.
        HotkeySlot::Recording if super::recording::is_active() => {
            super::recording::request_stop(app, false);
        }
        HotkeySlot::Recording => {
            let _ = app.emit(EVENT_RECORDING_HOTKEY, ());
        }
    }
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

pub(crate) fn set_global_hotkey(
    app: &AppHandle,
    slot: HotkeySlot,
    shortcut: &str,
) -> GlobalHotkeyResponse {
    let trimmed = shortcut.trim();
    let parsed = match parse_shortcut(trimmed, cfg!(target_os = "macos")) {
        Ok(Some(parsed)) => Some(parsed),
        Ok(None) => None,
        Err(err) => {
            unregister_platform_hotkey(slot);
            return GlobalHotkeyResponse {
                status: "error",
                shortcut: trimmed.to_owned(),
                message: Some(err),
            };
        }
    };

    #[cfg(windows)]
    {
        super::windows_hotkey::set_hotkey(app.clone(), slot, trimmed, parsed)
    }

    #[cfg(target_os = "macos")]
    {
        super::macos_hotkey::set_hotkey(app.clone(), slot, trimmed, parsed)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        super::linux_hotkey::set_hotkey(app.clone(), slot, trimmed, parsed)
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = (app, slot, parsed);
        disabled_response()
    }
}

pub(crate) fn unregister_platform_hotkey(slot: HotkeySlot) {
    #[cfg(windows)]
    super::windows_hotkey::unregister(slot);
    #[cfg(target_os = "macos")]
    super::macos_hotkey::unregister(slot);
    #[cfg(all(unix, not(target_os = "macos")))]
    super::linux_hotkey::unregister(slot);
}

pub(crate) fn shutdown() {
    #[cfg(windows)]
    super::windows_hotkey::shutdown();
    #[cfg(target_os = "macos")]
    super::macos_hotkey::shutdown();
    #[cfg(all(unix, not(target_os = "macos")))]
    super::linux_hotkey::shutdown();
}
