#[cfg(windows)]
pub const BELOW_NORMAL_PRIORITY_CLASS: u32 =
    windows_sys::Win32::System::Threading::BELOW_NORMAL_PRIORITY_CLASS;

#[cfg(unix)]
pub const AGENT_CHILD_NICE: libc::c_int = 10;

/// Suppresses the console window and starts suspended on Windows, optionally applying
/// `BELOW_NORMAL_PRIORITY_CLASS` via creation flags so descendants inherit it while
/// still remaining free to raise their own priority class.
#[cfg(windows)]
pub fn no_window_std_suspended_with_priority(
    cmd: &mut std::process::Command,
    lower_priority: bool,
) {
    use std::os::windows::process::CommandExt;
    let mut flags = super::CREATE_NO_WINDOW | super::CREATE_SUSPENDED;
    if lower_priority {
        flags |= BELOW_NORMAL_PRIORITY_CLASS;
    }
    cmd.creation_flags(flags);
}

#[cfg(windows)]
pub fn no_window_tokio_suspended_with_priority(
    cmd: &mut tokio::process::Command,
    lower_priority: bool,
) {
    let mut flags = super::CREATE_NO_WINDOW | super::CREATE_SUSPENDED;
    if lower_priority {
        flags |= BELOW_NORMAL_PRIORITY_CLASS;
    }
    cmd.creation_flags(flags);
}

/// Lowers the current process to `AGENT_CHILD_NICE` inside a Unix `pre_exec` hook.
/// Async-signal-safe and best-effort: spawn never fails if the OS denies priority adjustment.
#[cfg(unix)]
pub unsafe fn lower_current_process_for_agent() {
    let _ = libc::setpriority(libc::PRIO_PROCESS as _, 0, AGENT_CHILD_NICE);
}

#[cfg(unix)]
fn apply_unix_single(who: u32, lower: bool) -> bool {
    let who = who as libc::id_t;
    let current = unsafe { libc::getpriority(libc::PRIO_PROCESS as _, who) };
    let target = if lower && current == 0 {
        Some(AGENT_CHILD_NICE)
    } else if !lower && current == AGENT_CHILD_NICE {
        Some(0)
    } else {
        None
    };
    target.is_some_and(|nice| unsafe { libc::setpriority(libc::PRIO_PROCESS as _, who, nice) == 0 })
}

#[cfg(target_os = "linux")]
fn apply_linux_process_threads(pid: u32, lower: bool) -> bool {
    // Linux `setpriority(PRIO_PROCESS, pid, ...)` updates only the main thread (`tid == pid`),
    // so walk `/proc/<pid>/task` to apply the transition to every thread in the process.
    let Ok(entries) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
        return apply_unix_single(pid, lower);
    };
    let mut changed = false;
    let mut saw_any = false;
    for entry in entries.flatten() {
        let Some(tid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
            .filter(|tid| *tid != 0)
        else {
            continue;
        };
        saw_any = true;
        if apply_unix_single(tid, lower) {
            changed = true;
        }
    }
    if !saw_any {
        return apply_unix_single(pid, lower);
    }
    changed
}

/// Applies or reverts below-normal scheduling priority on a live process without
/// disturbing processes that explicitly selected another priority class/nice level.
pub fn apply_process_priority(pid: u32, lower: bool) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::Threading::{
                GetPriorityClass, OpenProcess, SetPriorityClass, NORMAL_PRIORITY_CLASS,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION,
            },
        };
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
                0,
                pid,
            )
        };
        if handle.is_null() {
            return false;
        }
        let current = unsafe { GetPriorityClass(handle) };
        let target = if lower && current == NORMAL_PRIORITY_CLASS {
            Some(BELOW_NORMAL_PRIORITY_CLASS)
        } else if !lower && current == BELOW_NORMAL_PRIORITY_CLASS {
            Some(NORMAL_PRIORITY_CLASS)
        } else {
            None
        };
        let changed = target.is_some_and(|class| unsafe { SetPriorityClass(handle, class) != 0 });
        unsafe {
            CloseHandle(handle);
        }
        changed
    }
    #[cfg(target_os = "linux")]
    {
        apply_linux_process_threads(pid, lower)
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        apply_unix_single(pid, lower)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = lower;
        false
    }
}

#[cfg(test)]
mod tests;
