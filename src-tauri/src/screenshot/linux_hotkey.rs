use std::ffi::{c_char, c_int, c_long, c_short, c_uchar, c_uint, c_ulong, c_void};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, OnceLock};

use codeterm_client_shell::app_runtime::AppHandle;
use parking_lot::Mutex;

use super::hotkey::{
    conflict_response, disabled_response, emit_global_hotkey, ok_response, HotkeySlot,
};
use super::linux_capture::is_wayland;
use super::types::{GlobalHotkeyResponse, HotkeyKey, ParsedShortcut};

const SHIFT_MASK: c_uint = 1 << 0;
const LOCK_MASK: c_uint = 1 << 1;
const CONTROL_MASK: c_uint = 1 << 2;
const MOD1_MASK: c_uint = 1 << 3; // Alt
const MOD2_MASK: c_uint = 1 << 4; // NumLock
const MOD4_MASK: c_uint = 1 << 6; // Super
const KEY_PRESS: c_int = 2;
const GRAB_MODE_ASYNC: c_int = 1;
const BAD_ACCESS: c_uchar = 10;
const POLLIN: c_short = 0x0001;

#[repr(C)]
struct PollFd {
    fd: c_int,
    events: c_short,
    revents: c_short,
}

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(dead_code)]
struct XKeyEvent {
    kind: c_int,
    serial: c_ulong,
    send_event: c_int,
    display: *mut c_void,
    window: c_ulong,
    root: c_ulong,
    subwindow: c_ulong,
    time: c_ulong,
    x: c_int,
    y: c_int,
    x_root: c_int,
    y_root: c_int,
    state: c_uint,
    keycode: c_uint,
    same_screen: c_int,
}

#[repr(C)]
#[allow(dead_code)]
union XEvent {
    kind: c_int,
    key: XKeyEvent,
    _pad: [c_long; 24],
}

#[repr(C)]
#[allow(dead_code)]
struct XErrorEvent {
    kind: c_int,
    display: *mut c_void,
    resourceid: c_ulong,
    serial: c_ulong,
    error_code: c_uchar,
    request_code: c_uchar,
    minor_code: c_uchar,
}

type XErrorHandler = Option<unsafe extern "C" fn(*mut c_void, *mut XErrorEvent) -> c_int>;

#[link(name = "X11")]
extern "C" {
    fn XOpenDisplay(display_name: *const c_char) -> *mut c_void;
    fn XCloseDisplay(display: *mut c_void) -> c_int;
    fn XDefaultRootWindow(display: *mut c_void) -> c_ulong;
    fn XConnectionNumber(display: *mut c_void) -> c_int;
    fn XKeysymToKeycode(display: *mut c_void, keysym: c_ulong) -> c_uchar;
    fn XGrabKey(
        display: *mut c_void,
        keycode: c_int,
        modifiers: c_uint,
        grab_window: c_ulong,
        owner_events: c_int,
        pointer_mode: c_int,
        keyboard_mode: c_int,
    ) -> c_int;
    fn XUngrabKey(
        display: *mut c_void,
        keycode: c_int,
        modifiers: c_uint,
        grab_window: c_ulong,
    ) -> c_int;
    fn XSync(display: *mut c_void, discard: c_int) -> c_int;
    fn XPending(display: *mut c_void) -> c_int;
    fn XNextEvent(display: *mut c_void, event_return: *mut XEvent) -> c_int;
    fn XSetErrorHandler(handler: XErrorHandler) -> XErrorHandler;
}

extern "C" {
    fn pipe(fds: *mut c_int) -> c_int;
    fn read(fd: c_int, buf: *mut c_void, count: usize) -> isize;
    fn write(fd: c_int, buf: *const c_void, count: usize) -> isize;
    fn close(fd: c_int) -> c_int;
    fn poll(fds: *mut PollFd, nfds: c_ulong, timeout: c_int) -> c_int;
}

enum WorkerCmd {
    Set {
        app: AppHandle,
        slot: HotkeySlot,
        shortcut: String,
        parsed: Option<ParsedShortcut>,
        reply: mpsc::SyncSender<GlobalHotkeyResponse>,
    },
    Clear {
        slot: HotkeySlot,
    },
    Shutdown,
}

struct X11WorkerHandle {
    wake_fd: c_int,
    tx: mpsc::Sender<WorkerCmd>,
}

static WORKER: OnceLock<Mutex<Option<X11WorkerHandle>>> = OnceLock::new();
static GRAB_CONFLICT: AtomicBool = AtomicBool::new(false);

fn worker_slot() -> &'static Mutex<Option<X11WorkerHandle>> {
    WORKER.get_or_init(|| Mutex::new(None))
}

unsafe extern "C" fn x11_grab_error_handler(_display: *mut c_void, err: *mut XErrorEvent) -> c_int {
    if !err.is_null() && (*err).error_code == BAD_ACCESS {
        GRAB_CONFLICT.store(true, Ordering::SeqCst);
    }
    0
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
    if is_wayland() {
        return GlobalHotkeyResponse {
            status: "unsupported",
            shortcut: shortcut.to_owned(),
            message: Some(
                "Global shortcuts are restricted on Wayland; use the @ menu or bind the action in your desktop settings."
                    .into(),
            ),
        };
    }

    let reply_rx = {
        let mut guard = worker_slot().lock();
        if guard.is_none() {
            let Some(handle) = spawn_worker() else {
                return GlobalHotkeyResponse {
                    status: "error",
                    shortcut: shortcut.to_owned(),
                    message: Some("Could not start the X11 global shortcut listener.".into()),
                };
            };
            *guard = Some(handle);
        }
        let handle = guard.as_ref().expect("worker initialized");
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if handle
            .tx
            .send(WorkerCmd::Set {
                app,
                slot,
                shortcut: shortcut.to_owned(),
                parsed,
                reply: reply_tx,
            })
            .is_err()
        {
            return GlobalHotkeyResponse {
                status: "error",
                shortcut: shortcut.to_owned(),
                message: Some("X11 global shortcut listener stopped.".into()),
            };
        }
        // Write wake byte while holding worker_slot so shutdown() cannot close wake_fd concurrently.
        wake_worker(handle.wake_fd);
        reply_rx
    };

    reply_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .unwrap_or_else(|_| GlobalHotkeyResponse {
            status: "error",
            shortcut: shortcut.to_owned(),
            message: Some("Timed out updating global screenshot shortcut.".into()),
        })
}

/// Releases one grab; the listener stays up for the other shortcut.
pub(crate) fn unregister(slot: HotkeySlot) {
    let guard = worker_slot().lock();
    let Some(handle) = guard.as_ref() else {
        return;
    };
    let _ = handle.tx.send(WorkerCmd::Clear { slot });
    wake_worker(handle.wake_fd);
}

pub(crate) fn shutdown() {
    let mut guard = worker_slot().lock();
    if let Some(handle) = guard.take() {
        let _ = handle.tx.send(WorkerCmd::Shutdown);
        wake_worker(handle.wake_fd);
        unsafe {
            close(handle.wake_fd);
        }
    }
}

fn wake_worker(fd: c_int) {
    let byte: u8 = 1;
    unsafe {
        let _ = write(fd, (&byte as *const u8).cast(), 1);
    }
}

fn spawn_worker() -> Option<X11WorkerHandle> {
    let mut fds = [0 as c_int; 2];
    if unsafe { pipe(fds.as_mut_ptr()) } != 0 {
        return None;
    }
    let read_fd = fds[0];
    let write_fd = fds[1];
    let (tx, rx) = mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("domios-x11-hotkey".into())
        .spawn(move || run_x11_loop(read_fd, rx));
    if spawned.is_err() {
        unsafe {
            close(read_fd);
            close(write_fd);
        }
        return None;
    }
    Some(X11WorkerHandle {
        wake_fd: write_fd,
        tx,
    })
}

fn run_x11_loop(read_fd: c_int, rx: mpsc::Receiver<WorkerCmd>) {
    unsafe {
        let display = XOpenDisplay(ptr::null());
        if display.is_null() {
            close(read_fd);
            return;
        }
        let root = XDefaultRootWindow(display);
        let x_fd = XConnectionNumber(display);
        let mut grabs: [Option<(HotkeySlot, c_int, c_uint)>; HotkeySlot::COUNT] =
            [None; HotkeySlot::COUNT];
        let mut active_app: Option<AppHandle> = None;

        loop {
            let mut pfds = [
                PollFd {
                    fd: x_fd,
                    events: POLLIN,
                    revents: 0,
                },
                PollFd {
                    fd: read_fd,
                    events: POLLIN,
                    revents: 0,
                },
            ];
            let ready = poll(pfds.as_mut_ptr(), 2, -1);
            if ready < 0 {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }

            if (pfds[1].revents & POLLIN) != 0 {
                let mut drain = [0u8; 64];
                let _ = read(read_fd, drain.as_mut_ptr().cast(), drain.len());
                let mut should_exit = false;
                while let Ok(cmd) = rx.try_recv() {
                    match cmd {
                        WorkerCmd::Set {
                            app,
                            slot,
                            shortcut,
                            parsed,
                            reply,
                        } => {
                            if let Some((_, kc, mods)) = grabs[slot.index()].take() {
                                ungrab_key_variants(display, root, kc, mods);
                            }
                            active_app = Some(app);
                            let response = match parsed {
                                None => disabled_response(),
                                Some(parsed) => {
                                    match grab_parsed_key(display, root, &shortcut, parsed) {
                                        Ok((kc, mods)) => {
                                            grabs[slot.index()] = Some((slot, kc, mods));
                                            ok_response(&shortcut)
                                        }
                                        Err(resp) => resp,
                                    }
                                }
                            };
                            let _ = reply.send(response);
                        }
                        WorkerCmd::Clear { slot } => {
                            if let Some((_, kc, mods)) = grabs[slot.index()].take() {
                                ungrab_key_variants(display, root, kc, mods);
                            }
                        }
                        WorkerCmd::Shutdown => {
                            should_exit = true;
                        }
                    }
                }
                if should_exit {
                    break;
                }
            }

            while XPending(display) > 0 {
                let mut event: XEvent = std::mem::zeroed();
                XNextEvent(display, &mut event);
                if event.kind == KEY_PRESS {
                    let ev_mods = event.key.state & !(LOCK_MASK | MOD2_MASK);
                    let pressed = grabs.iter().flatten().find(|(_, kc, mods)| {
                        event.key.keycode as c_int == *kc && ev_mods == *mods
                    });
                    if let (Some((slot, _, _)), Some(app)) = (pressed, &active_app) {
                        emit_global_hotkey(app, *slot);
                    }
                }
            }
        }

        for (_, kc, mods) in grabs.into_iter().flatten() {
            ungrab_key_variants(display, root, kc, mods);
        }
        XCloseDisplay(display);
        close(read_fd);
    }
}

unsafe fn grab_parsed_key(
    display: *mut c_void,
    root: c_ulong,
    shortcut: &str,
    parsed: ParsedShortcut,
) -> Result<(c_int, c_uint), GlobalHotkeyResponse> {
    let Some(keysym) = x11_keysym(parsed.key) else {
        return Err(GlobalHotkeyResponse {
            status: "error",
            shortcut: shortcut.to_owned(),
            message: Some("Unsupported key for X11 global shortcut.".into()),
        });
    };
    let keycode = XKeysymToKeycode(display, keysym) as c_int;
    if keycode == 0 {
        return Err(GlobalHotkeyResponse {
            status: "error",
            shortcut: shortcut.to_owned(),
            message: Some("Selected key is not mapped on this keyboard.".into()),
        });
    }
    let mut mods = 0u32;
    if parsed.ctrl {
        mods |= CONTROL_MASK;
    }
    if parsed.alt {
        mods |= MOD1_MASK;
    }
    if parsed.shift {
        mods |= SHIFT_MASK;
    }
    if parsed.super_key {
        mods |= MOD4_MASK;
    }

    GRAB_CONFLICT.store(false, Ordering::SeqCst);
    let prev_handler = XSetErrorHandler(Some(x11_grab_error_handler));
    for extra in [0, LOCK_MASK, MOD2_MASK, LOCK_MASK | MOD2_MASK] {
        XGrabKey(
            display,
            keycode,
            mods | extra,
            root,
            0,
            GRAB_MODE_ASYNC,
            GRAB_MODE_ASYNC,
        );
    }
    XSync(display, 0);
    XSetErrorHandler(prev_handler);

    if GRAB_CONFLICT.load(Ordering::SeqCst) {
        ungrab_key_variants(display, root, keycode, mods);
        return Err(conflict_response(shortcut));
    }
    Ok((keycode, mods))
}

unsafe fn ungrab_key_variants(display: *mut c_void, root: c_ulong, keycode: c_int, mods: c_uint) {
    for extra in [0, LOCK_MASK, MOD2_MASK, LOCK_MASK | MOD2_MASK] {
        XUngrabKey(display, keycode, mods | extra, root);
    }
    XSync(display, 0);
}

fn x11_keysym(key: HotkeyKey) -> Option<c_ulong> {
    let sym: c_ulong = match key {
        HotkeyKey::Letter(ch) => ch.to_ascii_lowercase() as c_ulong,
        HotkeyKey::Digit(d) => (b'0' + d) as c_ulong,
        HotkeyKey::Function(n) => 0xffbe + ((n - 1) as c_ulong),
        HotkeyKey::PrintScreen => 0xff61, // XK_Print
        HotkeyKey::Space => 0x0020,
        HotkeyKey::Tab => 0xff09,
        HotkeyKey::Enter => 0xff0d,
        HotkeyKey::Escape => 0xff1b,
        HotkeyKey::Backspace => 0xff08,
        HotkeyKey::Delete => 0xffff,
        HotkeyKey::ArrowLeft => 0xff51,
        HotkeyKey::ArrowUp => 0xff52,
        HotkeyKey::ArrowRight => 0xff53,
        HotkeyKey::ArrowDown => 0xff54,
        HotkeyKey::Minus => b'-' as c_ulong,
        HotkeyKey::Equal => b'=' as c_ulong,
        HotkeyKey::Comma => b',' as c_ulong,
        HotkeyKey::Period => b'.' as c_ulong,
        HotkeyKey::Slash => b'/' as c_ulong,
        HotkeyKey::Semicolon => b';' as c_ulong,
        HotkeyKey::Quote => b'\'' as c_ulong,
        HotkeyKey::Backquote => b'`' as c_ulong,
        HotkeyKey::BracketLeft => b'[' as c_ulong,
        HotkeyKey::BracketRight => b']' as c_ulong,
        HotkeyKey::Backslash => b'\\' as c_ulong,
    };
    Some(sym)
}
