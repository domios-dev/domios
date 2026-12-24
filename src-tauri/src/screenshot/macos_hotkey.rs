use std::ffi::c_void;
use std::ptr;
use std::sync::mpsc;

use codeterm_client_shell::app_runtime::AppHandle;
use parking_lot::Mutex;

use super::hotkey::{
    conflict_response, disabled_response, emit_global_hotkey, ok_response, HotkeySlot,
};
use super::types::{GlobalHotkeyResponse, HotkeyKey, ParsedShortcut};

type OSStatus = i32;
type EventTargetRef = *mut c_void;
type EventHandlerCallRef = *mut c_void;
type EventRef = *mut c_void;
type EventHandlerRef = *mut c_void;
type EventHotKeyRef = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct EventTypeSpec {
    event_class: u32,
    event_kind: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct EventHotKeyID {
    signature: u32,
    id: u32,
}

// FourCC `'keyb'` and `kEventHotKeyPressed` (5).
const K_EVENT_CLASS_KEYBOARD: u32 = 0x6b65_7962;
const K_EVENT_HOT_KEY_PRESSED: u32 = 5;
const HOTKEY_SIGNATURE: u32 = 0x444d_5348; // 'DMSH'
                                           // FourCC `'----'` (kEventParamDirectObject) and `'hkid'` (typeEventHotKeyID).
const K_EVENT_PARAM_DIRECT_OBJECT: u32 = 0x2d2d_2d2d;
const TYPE_EVENT_HOT_KEY_ID: u32 = 0x686b_6964;

const CMD_KEY: u32 = 1 << 8;
const SHIFT_KEY: u32 = 1 << 9;
const OPTION_KEY: u32 = 1 << 11;
const CONTROL_KEY: u32 = 1 << 12;

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn GetApplicationEventTarget() -> EventTargetRef;
    fn InstallEventHandler(
        in_target: EventTargetRef,
        in_handler: unsafe extern "C" fn(EventHandlerCallRef, EventRef, *mut c_void) -> OSStatus,
        in_num_types: u32,
        in_list: *const EventTypeSpec,
        in_user_data: *mut c_void,
        out_ref: *mut EventHandlerRef,
    ) -> OSStatus;
    fn RegisterEventHotKey(
        in_hot_key_code: u32,
        in_hot_key_modifiers: u32,
        in_hot_key_id: EventHotKeyID,
        in_target: EventTargetRef,
        in_options: u32,
        out_ref: *mut EventHotKeyRef,
    ) -> OSStatus;
    fn UnregisterEventHotKey(in_hot_key: EventHotKeyRef) -> OSStatus;
    fn GetEventParameter(
        in_event: EventRef,
        in_name: u32,
        in_desired_type: u32,
        out_actual_type: *mut u32,
        in_buffer_size: usize,
        out_actual_size: *mut usize,
        out_data: *mut c_void,
    ) -> OSStatus;
}

struct CarbonState {
    handler_installed: bool,
    hotkey_refs: [usize; HotkeySlot::COUNT],
    app: Option<AppHandle>,
}

static STATE: Mutex<CarbonState> = Mutex::new(CarbonState {
    handler_installed: false,
    hotkey_refs: [0; HotkeySlot::COUNT],
    app: None,
});

unsafe extern "C" fn carbon_hotkey_callback(
    _next_handler: EventHandlerCallRef,
    event: EventRef,
    _user_data: *mut c_void,
) -> OSStatus {
    let mut pressed = EventHotKeyID {
        signature: 0,
        id: 0,
    };
    let status = GetEventParameter(
        event,
        K_EVENT_PARAM_DIRECT_OBJECT,
        TYPE_EVENT_HOT_KEY_ID,
        ptr::null_mut(),
        std::mem::size_of::<EventHotKeyID>(),
        ptr::null_mut(),
        (&mut pressed as *mut EventHotKeyID).cast(),
    );
    let Some(slot) = HotkeySlot::from_id(pressed.id).filter(|_| status == 0) else {
        return 0;
    };
    let app = STATE.lock().app.clone();
    if let Some(app) = app {
        emit_global_hotkey(&app, slot);
    }
    0
}

/// Registers a global shortcut via Carbon `RegisterEventHotKey` (requires no Accessibility or Input Monitoring permissions).
pub(crate) fn set_hotkey(
    app: AppHandle,
    slot: HotkeySlot,
    shortcut: &str,
    parsed: Option<ParsedShortcut>,
) -> GlobalHotkeyResponse {
    let shortcut_owned = shortcut.to_owned();
    let app_for_thread = app.clone();
    let (tx, rx) = mpsc::sync_channel(1);

    let scheduled = app.run_on_main_thread(move || {
        let response = apply_on_main_thread(app_for_thread, slot, &shortcut_owned, parsed);
        let _ = tx.send(response);
    });
    if scheduled.is_err() {
        return GlobalHotkeyResponse {
            status: "error",
            shortcut: shortcut.to_owned(),
            message: Some("Could not schedule macOS global shortcut update.".into()),
        };
    }
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .unwrap_or_else(|_| GlobalHotkeyResponse {
            status: "error",
            shortcut: shortcut.to_owned(),
            message: Some("Timed out updating global screenshot shortcut.".into()),
        })
}

pub(crate) fn unregister(slot: HotkeySlot) {
    let app = STATE.lock().app.clone();
    if let Some(app) = app {
        let _ = app.run_on_main_thread(move || {
            unregister_on_main_thread(slot);
        });
    } else {
        unregister_on_main_thread(slot);
    }
}

pub(crate) fn shutdown() {
    unregister(HotkeySlot::Screenshot);
    unregister(HotkeySlot::Recording);
    STATE.lock().app = None;
}

fn unregister_on_main_thread(slot: HotkeySlot) {
    let prev = std::mem::take(&mut STATE.lock().hotkey_refs[slot.index()]);
    if prev != 0 {
        unsafe {
            let _ = UnregisterEventHotKey(prev as EventHotKeyRef);
        }
    }
}

fn apply_on_main_thread(
    app: AppHandle,
    slot: HotkeySlot,
    shortcut: &str,
    parsed: Option<ParsedShortcut>,
) -> GlobalHotkeyResponse {
    unregister_on_main_thread(slot);
    let mut state = STATE.lock();
    state.app = Some(app);

    let Some(parsed) = parsed else {
        return disabled_response();
    };

    unsafe {
        let target = GetApplicationEventTarget();
        if !state.handler_installed {
            let spec = EventTypeSpec {
                event_class: K_EVENT_CLASS_KEYBOARD,
                event_kind: K_EVENT_HOT_KEY_PRESSED,
            };
            let mut handler_ref: EventHandlerRef = ptr::null_mut();
            let status = InstallEventHandler(
                target,
                carbon_hotkey_callback,
                1,
                &spec,
                ptr::null_mut(),
                &mut handler_ref,
            );
            if status != 0 {
                return GlobalHotkeyResponse {
                    status: "error",
                    shortcut: shortcut.to_owned(),
                    message: Some("Could not install macOS global shortcut handler.".into()),
                };
            }
            state.handler_installed = true;
        }

        let Some(keycode) = mac_keycode(parsed.key) else {
            return GlobalHotkeyResponse {
                status: "error",
                shortcut: shortcut.to_owned(),
                message: Some("Unsupported key for macOS global shortcut.".into()),
            };
        };

        let mut mods = 0u32;
        if parsed.super_key {
            mods |= CMD_KEY;
        }
        if parsed.shift {
            mods |= SHIFT_KEY;
        }
        if parsed.alt {
            mods |= OPTION_KEY;
        }
        if parsed.ctrl {
            mods |= CONTROL_KEY;
        }

        let id = EventHotKeyID {
            signature: HOTKEY_SIGNATURE,
            id: slot.id(),
        };
        let mut hotkey_ref: EventHotKeyRef = ptr::null_mut();
        let status = RegisterEventHotKey(keycode, mods, id, target, 0, &mut hotkey_ref);
        if status == 0 && !hotkey_ref.is_null() {
            state.hotkey_refs[slot.index()] = hotkey_ref as usize;
            ok_response(shortcut)
        } else {
            conflict_response(shortcut)
        }
    }
}

fn mac_keycode(key: HotkeyKey) -> Option<u32> {
    let code = match key {
        HotkeyKey::Letter(b'A') => 0x00,
        HotkeyKey::Letter(b'S') => 0x01,
        HotkeyKey::Letter(b'D') => 0x02,
        HotkeyKey::Letter(b'F') => 0x03,
        HotkeyKey::Letter(b'H') => 0x04,
        HotkeyKey::Letter(b'G') => 0x05,
        HotkeyKey::Letter(b'Z') => 0x06,
        HotkeyKey::Letter(b'X') => 0x07,
        HotkeyKey::Letter(b'C') => 0x08,
        HotkeyKey::Letter(b'V') => 0x09,
        HotkeyKey::Letter(b'B') => 0x0b,
        HotkeyKey::Letter(b'Q') => 0x0c,
        HotkeyKey::Letter(b'W') => 0x0d,
        HotkeyKey::Letter(b'E') => 0x0e,
        HotkeyKey::Letter(b'R') => 0x0f,
        HotkeyKey::Letter(b'Y') => 0x10,
        HotkeyKey::Letter(b'T') => 0x11,
        HotkeyKey::Digit(1) => 0x12,
        HotkeyKey::Digit(2) => 0x13,
        HotkeyKey::Digit(3) => 0x14,
        HotkeyKey::Digit(4) => 0x15,
        HotkeyKey::Digit(6) => 0x16,
        HotkeyKey::Digit(5) => 0x17,
        HotkeyKey::Equal => 0x18,
        HotkeyKey::Digit(9) => 0x19,
        HotkeyKey::Digit(7) => 0x1a,
        HotkeyKey::Minus => 0x1b,
        HotkeyKey::Digit(8) => 0x1c,
        HotkeyKey::Digit(0) => 0x1d,
        HotkeyKey::BracketRight => 0x1e,
        HotkeyKey::Letter(b'O') => 0x1f,
        HotkeyKey::Letter(b'U') => 0x20,
        HotkeyKey::BracketLeft => 0x21,
        HotkeyKey::Letter(b'I') => 0x22,
        HotkeyKey::Letter(b'P') => 0x23,
        HotkeyKey::Enter => 0x24,
        HotkeyKey::Letter(b'L') => 0x25,
        HotkeyKey::Letter(b'J') => 0x26,
        HotkeyKey::Quote => 0x27,
        HotkeyKey::Letter(b'K') => 0x28,
        HotkeyKey::Semicolon => 0x29,
        HotkeyKey::Backslash => 0x2a,
        HotkeyKey::Comma => 0x2b,
        HotkeyKey::Slash => 0x2c,
        HotkeyKey::Letter(b'N') => 0x2d,
        HotkeyKey::Letter(b'M') => 0x2e,
        HotkeyKey::Period => 0x2f,
        HotkeyKey::Tab => 0x30,
        HotkeyKey::Space => 0x31,
        HotkeyKey::Backquote => 0x32,
        HotkeyKey::Backspace => 0x33,
        HotkeyKey::Escape => 0x35,
        HotkeyKey::Delete => 0x75,
        HotkeyKey::ArrowLeft => 0x7b,
        HotkeyKey::ArrowRight => 0x7c,
        HotkeyKey::ArrowDown => 0x7d,
        HotkeyKey::ArrowUp => 0x7e,
        HotkeyKey::Function(1) => 0x7a,
        HotkeyKey::Function(2) => 0x78,
        HotkeyKey::Function(3) => 0x63,
        HotkeyKey::Function(4) => 0x76,
        HotkeyKey::Function(5) => 0x60,
        HotkeyKey::Function(6) => 0x61,
        HotkeyKey::Function(7) => 0x62,
        HotkeyKey::Function(8) => 0x64,
        HotkeyKey::Function(9) => 0x65,
        HotkeyKey::Function(10) => 0x6d,
        HotkeyKey::Function(11) => 0x67,
        HotkeyKey::Function(12) => 0x6f,
        HotkeyKey::PrintScreen => 0x69, // F13 / PrintScreen key on macOS keyboards
        _ => return None,
    };
    Some(code)
}
