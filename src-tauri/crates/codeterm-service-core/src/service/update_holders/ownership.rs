use super::*;
use std::os::windows::io::{FromRawHandle, OwnedHandle};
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

pub(super) fn shell(session: &crate::pty::manager::PtySession) -> Result<HolderProcess, String> {
    let child = session.child.lock().map_err(|error| error.to_string())?;
    identity(
        child
            .as_raw_handle()
            .ok_or("shell process handle is missing")?,
        child.process_id().ok_or("shell process is missing")?,
    )
}

pub(super) fn inspect(
    session: &crate::pty::manager::PtySession,
    query: &codeterm_update::holders::HolderJobQuery,
) -> Result<Vec<codeterm_update::holders::JobMembership>, String> {
    use codeterm_update::holders::{classify_job_member, JobMembership};
    let child = session.child.lock().map_err(|error| error.to_string())?;
    let actual = identity(
        child
            .as_raw_handle()
            .ok_or("shell process handle is missing")?,
        child.process_id().ok_or("shell process is missing")?,
    )?;
    if actual.pid != query.shell.pid || actual.created != query.shell.created {
        return Err("shell process identity changed".into());
    }
    let mut states = Vec::with_capacity(query.processes.len());
    for process in &query.processes {
        let pid = process.pid;
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION
                    | windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE,
                0,
                pid,
            )
        };
        if raw.is_null() {
            states.push(
                if std::io::Error::last_os_error().raw_os_error()
                    == Some(windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER as i32)
                {
                    JobMembership::Exited
                } else {
                    JobMembership::Foreign
                },
            );
            continue;
        }
        let _handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let Ok(actual) = identity(raw, pid) else {
            states.push(JobMembership::Foreign);
            continue;
        };
        let exited =
            unsafe { WaitForSingleObject(raw, 0) } == windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        let in_job = actual.created == process.created
            && !exited
            && child
                .contains_process(raw)
                .map_err(|error| error.to_string())?;
        states.push(classify_job_member(
            process,
            Some(actual.created),
            exited,
            in_job,
        ));
    }
    Ok(states)
}
