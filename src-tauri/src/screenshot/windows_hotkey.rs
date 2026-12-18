use std::sync::{mpsc, OnceLock};

use codeterm_client_shell::app_runtime::AppHandle;
use parking_lot::Mutex;
use windows::core::{w, HRESULT, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, MOD_WIN,
    VK_BACK, VK_DELETE, VK_DOWN, VK_ESCAPE, VK_F1, VK_LEFT, VK_OEM_1, VK_OEM_2, VK_OEM_3, VK_OEM_4,
    VK_OEM_5, VK_OEM_6, VK_OEM_7, VK_OEM_COMMA, VK_OEM_MINUS, VK_OEM_PERIOD, VK_OEM_PLUS,
    VK_RETURN, VK_RIGHT, VK_SNAPSHOT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW,
    PostQuitMessage, RegisterClassW, TranslateMessage, HWND_MESSAGE, MSG, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_APP, WM_HOTKEY, WNDCLASSW,
};

use super::hotkey::{
    conflict_response, disabled_response, emit_global_hotkey, ok_response, HotkeySlot,
};
use super::types::{GlobalHotkeyResponse, HotkeyKey, ParsedShortcut};

const WM_UPDATE_HOTKEY: u32 = WM_APP + 1;
const WM_SHUTDOWN_HOTKEY: u32 = WM_APP + 2;
const ERROR_HOTKEY_ALREADY_REGISTERED: u32 = 1409;

struct PendingUpdate {
    app: AppHandle,
    slot: HotkeySlot,
    shortcut: String,
    parsed: Option<ParsedShortcut>,
    reply: mpsc::SyncSender<GlobalHotkeyResponse>,
}

struct HotkeyWorker {
    hwnd_raw: isize,
    /// A queue: both shortcuts register at startup and neither may overwrite the other.
    pending: Mutex<Vec<PendingUpdate>>,
}

static WORKER: OnceLock<Mutex<Option<HotkeyWorker>>> = OnceLock::new();
static ACTIVE_APP: Mutex<Option<AppHandle>> = Mutex::new(None);

fn worker_slot() -> &'static Mutex<Option<HotkeyWorker>> {
    WORKER.get_or_init(|| Mutex::new(None))
}

pub(crate) fn set_hotkey(
    app: AppHandle,
    slot: HotkeySlot,
    shortcut: &str,
    parsed: Option<ParsedShortcut>,
) -> GlobalHotkeyResponse {
    if parsed.is_none() {
        unregister(slot);
        return disabled_response();
    }
    let Some(hwnd_raw) = ensure_worker_started() else {
        return GlobalHotkeyResponse {
            status: "error",
            shortcut: shortcut.to_owned(),
            message: Some("Could not initialize the global shortcut listener.".into()),
        };
    };
    let (tx, rx) = mpsc::sync_channel(1);
    {
        let guard = worker_slot().lock();
        if let Some(worker) = guard.as_ref() {
            worker.pending.lock().push(PendingUpdate {
                app,
                slot,
                shortcut: shortcut.to_owned(),
                parsed,
                reply: tx,
            });
        } else {
            return GlobalHotkeyResponse {
                status: "error",
                shortcut: shortcut.to_owned(),
                message: Some("Global shortcut listener stopped.".into()),
            };
        }
    }
    unsafe {
        let _ = PostMessageW(
            Some(HWND(hwnd_raw as *mut core::ffi::c_void)),
            WM_UPDATE_HOTKEY,
            WPARAM(0),
            LPARAM(0),
        );
    }
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .unwrap_or_else(|_| GlobalHotkeyResponse {
            status: "error",
            shortcut: shortcut.to_owned(),
            message: Some("Timed out updating global screenshot shortcut.".into()),
        })
}

pub(crate) fn unregister(slot: HotkeySlot) {
    let guard = worker_slot().lock();
    let Some(worker) = guard.as_ref() else {
        return;
    };
    let Some(app) = ACTIVE_APP.lock().clone() else {
        return;
    };
    let (tx, rx) = mpsc::sync_channel(1);
    worker.pending.lock().push(PendingUpdate {
        app,
        slot,
        shortcut: String::new(),
        parsed: None,
        reply: tx,
    });
    let raw = worker.hwnd_raw;
    drop(guard);
    unsafe {
        let _ = PostMessageW(
            Some(HWND(raw as *mut core::ffi::c_void)),
            WM_UPDATE_HOTKEY,
            WPARAM(0),
            LPARAM(0),
        );
    }
    let _ = rx.recv_timeout(std::time::Duration::from_secs(1));
}

pub(crate) fn shutdown() {
    let hwnd_raw = {
        let mut guard = worker_slot().lock();
        guard.take().map(|w| w.hwnd_raw)
    };
    *ACTIVE_APP.lock() = None;
    if let Some(raw) = hwnd_raw {
        unsafe {
            let _ = PostMessageW(
                Some(HWND(raw as *mut core::ffi::c_void)),
                WM_SHUTDOWN_HOTKEY,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }
}

fn ensure_worker_started() -> Option<isize> {
    let mut guard = worker_slot().lock();
    if let Some(worker) = guard.as_ref() {
        return Some(worker.hwnd_raw);
    }
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Option<isize>>(1);
    std::thread::Builder::new()
        .name("domios-global-hotkey".into())
        .spawn(move || run_message_loop(ready_tx))
        .ok()?;
    let hwnd_raw = ready_rx.recv().ok()??;
    *guard = Some(HotkeyWorker {
        hwnd_raw,
        pending: Mutex::new(Vec::new()),
    });
    Some(hwnd_raw)
}

unsafe extern "system" fn hotkey_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_HOTKEY => {
            if let Some(slot) = HotkeySlot::from_id(wparam.0 as u32) {
                let app = ACTIVE_APP.lock().clone();
                if let Some(app) = app {
                    emit_global_hotkey(&app, slot);
                }
            }
            LRESULT(0)
        }
        WM_UPDATE_HOTKEY => {
            let updates = {
                let guard = worker_slot().lock();
                guard
                    .as_ref()
                    .map(|w| std::mem::take(&mut *w.pending.lock()))
                    .unwrap_or_default()
            };
            for update in updates {
                let id = update.slot.id() as i32;
                let _ = UnregisterHotKey(Some(hwnd), id);
                *ACTIVE_APP.lock() = Some(update.app);
                let response = match update.parsed {
                    None => disabled_response(),
                    Some(parsed) => register_on_hwnd(hwnd, id, &update.shortcut, parsed),
                };
                let _ = update.reply.send(response);
            }
            LRESULT(0)
        }
        WM_SHUTDOWN_HOTKEY => {
            for slot in [HotkeySlot::Screenshot, HotkeySlot::Recording] {
                let _ = UnregisterHotKey(Some(hwnd), slot.id() as i32);
            }
            let _ = DestroyWindow(hwnd);
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn run_message_loop(ready_tx: mpsc::SyncSender<Option<isize>>) {
    unsafe {
        let hmodule = GetModuleHandleW(PCWSTR::null()).unwrap_or_default();
        let hinstance = HINSTANCE(hmodule.0);
        let class_name = w!("DomiosGlobalHotkeyWindow");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(hotkey_wnd_proc),
            hInstance: hinstance,
            lpszClassName: class_name,
            ..Default::default()
        };
        RegisterClassW(&wc);
        let hwnd = match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class_name,
            w!("Domios Global Hotkey"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(hinstance),
            None,
        ) {
            Ok(hwnd) => hwnd,
            Err(_) => {
                let _ = ready_tx.send(None);
                return;
            }
        };
        let _ = ready_tx.send(Some(hwnd.0 as isize));

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

fn register_on_hwnd(
    hwnd: HWND,
    id: i32,
    shortcut: &str,
    parsed: ParsedShortcut,
) -> GlobalHotkeyResponse {
    let mut mods = MOD_NOREPEAT;
    if parsed.ctrl {
        mods |= MOD_CONTROL;
    }
    if parsed.alt {
        mods |= MOD_ALT;
    }
    if parsed.shift {
        mods |= MOD_SHIFT;
    }
    if parsed.super_key {
        mods |= MOD_WIN;
    }
    let vk = vk_for_key(parsed.key);
    let result = unsafe { RegisterHotKey(Some(hwnd), id, mods, vk) };
    match result {
        Ok(()) => ok_response(shortcut),
        Err(err) if err.code() == HRESULT::from_win32(ERROR_HOTKEY_ALREADY_REGISTERED) => {
            conflict_response(shortcut)
        }
        Err(_) => GlobalHotkeyResponse {
            status: "conflict",
            shortcut: shortcut.to_owned(),
            message: Some(format!(
                "{shortcut} could not be registered as a global shortcut. Choose another shortcut."
            )),
        },
    }
}

fn vk_for_key(key: HotkeyKey) -> u32 {
    match key {
        HotkeyKey::Letter(ch) => ch as u32,
        HotkeyKey::Digit(d) => (b'0' + d) as u32,
        HotkeyKey::Function(n) => (VK_F1.0 as u32) + ((n - 1) as u32),
        HotkeyKey::PrintScreen => VK_SNAPSHOT.0 as u32,
        HotkeyKey::Space => VK_SPACE.0 as u32,
        HotkeyKey::Tab => VK_TAB.0 as u32,
        HotkeyKey::Enter => VK_RETURN.0 as u32,
        HotkeyKey::Escape => VK_ESCAPE.0 as u32,
        HotkeyKey::Backspace => VK_BACK.0 as u32,
        HotkeyKey::Delete => VK_DELETE.0 as u32,
        HotkeyKey::ArrowUp => VK_UP.0 as u32,
        HotkeyKey::ArrowDown => VK_DOWN.0 as u32,
        HotkeyKey::ArrowLeft => VK_LEFT.0 as u32,
        HotkeyKey::ArrowRight => VK_RIGHT.0 as u32,
        HotkeyKey::Minus => VK_OEM_MINUS.0 as u32,
        HotkeyKey::Equal => VK_OEM_PLUS.0 as u32,
        HotkeyKey::Comma => VK_OEM_COMMA.0 as u32,
        HotkeyKey::Period => VK_OEM_PERIOD.0 as u32,
        HotkeyKey::Slash => VK_OEM_2.0 as u32,
        HotkeyKey::Semicolon => VK_OEM_1.0 as u32,
        HotkeyKey::Quote => VK_OEM_7.0 as u32,
        HotkeyKey::Backquote => VK_OEM_3.0 as u32,
        HotkeyKey::BracketLeft => VK_OEM_4.0 as u32,
        HotkeyKey::BracketRight => VK_OEM_6.0 as u32,
        HotkeyKey::Backslash => VK_OEM_5.0 as u32,
    }
}
