//! Cross-cutting `Command`-spawning helpers. The daemon is a windowed Tauri app,
//! so a console subprocess flashes a `conhost.exe` window on Windows by default;
//! route every spawn through here to suppress the flicker.

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_SUSPENDED: u32 = 0x0000_0004;

#[cfg(all(windows, debug_assertions))]
pub mod diagnostics;

/// Suppress the auto-spawned console window for `std::process::Command`
/// on Windows. No-op everywhere else.
#[cfg(windows)]
pub fn no_window_std(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(windows)]
pub fn no_window_std_suspended(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
}

#[cfg(not(windows))]
#[inline]
pub fn no_window_std(_cmd: &mut std::process::Command) {}

/// Same idea as `no_window_std` for `tokio::process::Command`. tokio exposes
/// `creation_flags` as an inherent method on Windows, so no trait
/// import is needed here.
#[cfg(windows)]
pub fn no_window_tokio(cmd: &mut tokio::process::Command) {
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(windows)]
pub fn no_window_tokio_suspended(cmd: &mut tokio::process::Command) {
    cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
}

#[cfg(windows)]
pub fn windows_command_line_args(text: &str) -> Option<Vec<String>> {
    use windows_sys::Win32::Foundation::LocalFree;

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn CommandLineToArgvW(command: *const u16, count: *mut i32) -> *mut *mut u16;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn lstrlenW(text: *const u16) -> i32;
    }

    let command: Vec<_> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let mut count = 0;
    let args = unsafe { CommandLineToArgvW(command.as_ptr(), &mut count) };
    if args.is_null() {
        return None;
    }
    let decoded = unsafe { std::slice::from_raw_parts(args, count as usize) }
        .iter()
        .map(|arg| {
            let length = unsafe { lstrlenW(*arg) };
            String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(*arg, length as usize) })
        })
        .collect();
    unsafe { LocalFree(args.cast()) };
    Some(decoded)
}

#[cfg(not(windows))]
#[inline]
pub fn no_window_tokio(_cmd: &mut tokio::process::Command) {}

mod git;
pub use git::{git_command, git_diagnostics};

mod capture;
pub use capture::{bounded_capture, bounded_output, CaptureExit};

mod priority;
pub use priority::apply_process_priority;
#[cfg(unix)]
pub use priority::{lower_current_process_for_agent, AGENT_CHILD_NICE};
#[cfg(windows)]
pub use priority::{
    no_window_std_suspended_with_priority, no_window_tokio_suspended_with_priority,
    BELOW_NORMAL_PRIORITY_CLASS,
};
