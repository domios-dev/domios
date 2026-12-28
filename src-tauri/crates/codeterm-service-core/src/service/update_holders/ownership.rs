use super::*;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::{Foundation::FILETIME, System::Threading::*};

fn identity(
    handle: windows_sys::Win32::Foundation::HANDLE,
    pid: u32,
) -> Result<HolderProcess, String> {
    let mut created = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    if unsafe { GetProcessTimes(handle, &mut created, &mut exit, &mut kernel, &mut user) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(HolderProcess {
        pid,
        created: (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
    })
}

pub(super) fn capture(
    svc: &crate::service::ServiceContext,
    session: &crate::pty::manager::PtySession,
    pty_id: &str,
) -> Result<(HolderProcess, Vec<HolderProcess>), String> {
    let (shell, pids) = {
        let child = session.child.lock().map_err(|error| error.to_string())?;
        let pid = child.process_id().ok_or("shell process is missing")?;
        let handle = child
            .as_raw_handle()
            .ok_or("shell process handle is missing")?;
        let shell = identity(handle, pid)?;
        (
            shell,
            child.job_process_ids().map_err(|error| error.to_string())?,
        )
    };
    let mut owned = Vec::new();
    for pid in pids.into_iter().take(512) {
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            continue;
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let Ok(process) = identity(raw, pid) else {
            continue;
        };
        let manager = svc.pty.lock();
        if manager
            .get_session(pty_id)
            .is_none_or(|current| current.generation != session.generation)
        {
            return Err("shell generation changed during ownership capture".into());
        }
        if manager.owning_pty(handle.as_raw_handle())?.as_deref() == Some(pty_id) {
            owned.push(process);
        }
    }
    Ok((shell, owned))
}
