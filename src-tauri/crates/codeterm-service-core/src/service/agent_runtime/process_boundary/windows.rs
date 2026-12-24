use super::Boundary;
use std::time::Instant;
use windows_sys::Win32::{Foundation::*, System::Threading::*};

mod descendants;
pub(super) use descendants::{
    capture as descendants, of as descendants_of, parents, tree, tree_with_parents, Descendant,
};

pub(super) fn ids(boundary: &Boundary) -> Result<Vec<u32>, String> {
    boundary
        .job
        .process_ids()
        .map_err(|reason| format!("QueryInformationJobObject: {reason}"))
}
pub(super) fn terminate(boundary: &Boundary) -> Result<(), String> {
    boundary
        .job
        .try_terminate()
        .map_err(|reason| format!("TerminateJobObject: {reason}"))
}

pub(in crate::service::agent_runtime) struct Member {
    handle: usize,
    born: u128,
}
impl Member {
    pub(super) fn open(boundary: &Boundary, pid: u32) -> Result<Option<Self>, String> {
        let Some(member) = Self::retain_with_boundary(Some(boundary), pid)? else {
            return Ok(None);
        };
        if !unsafe { boundary.job.contains_process(member.handle as HANDLE) }? {
            return Err("Process left the owned Job before observation".into());
        }
        Ok(Some(member))
    }

    fn retain(pid: u32) -> Result<Option<Self>, String> {
        Self::retain_with_boundary(None, pid)
    }

    fn retain_with_boundary(boundary: Option<&Boundary>, pid: u32) -> Result<Option<Self>, String> {
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                return Ok(None);
            }
            if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32)
                && Self::access_denied_is_exited_or_outside_job(boundary, pid)?
            {
                return Ok(None);
            }
            return Err(format!("OpenProcess pid={pid} access=QUERY_LIMITED_INFORMATION|TERMINATE|SYNCHRONIZE: {error}"));
        }
        let mut member = Self {
            handle: handle as usize,
            born: 0,
        };
        let mut born = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        if unsafe { GetProcessTimes(handle, &mut born, &mut exited, &mut kernel, &mut user) } == 0 {
            return Err(format!(
                "GetProcessTimes pid={pid}: {}",
                std::io::Error::last_os_error()
            ));
        }
        member.born = ((u128::from(born.dwHighDateTime)) << 32) | u128::from(born.dwLowDateTime);
        Ok(Some(member))
    }

    // Windows returns ERROR_ACCESS_DENIED for PROCESS_TERMINATE on a dying/exited process or
    // when an exited PID has already been recycled to a privileged process outside the Job.
    fn access_denied_is_exited_or_outside_job(
        boundary: Option<&Boundary>,
        pid: u32,
    ) -> Result<bool, String> {
        let probe = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if !probe.is_null() {
            let member = Self {
                handle: probe as usize,
                born: 0,
            };
            if member.exited()? {
                return Ok(true);
            }
            if let Some(boundary) = boundary {
                return Ok(!unsafe { boundary.job.contains_process(member.handle as HANDLE) }?);
            }
            return Ok(false);
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
            return Ok(true);
        }
        if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) {
            if let Some(boundary) = boundary {
                return Ok(!ids(boundary)?.contains(&pid));
            }
        }
        Ok(false)
    }
    pub(super) fn token(&self) -> u128 {
        self.born
    }
    pub(super) fn raw_handle(&self) -> HANDLE {
        self.handle as HANDLE
    }
    pub(super) fn validate_identity(&self, boundary: &Boundary) -> Result<(), String> {
        if self.exited()? || unsafe { boundary.job.contains_process(self.handle as HANDLE) }? {
            Ok(())
        } else {
            Err("Retained process is outside the owned Job".into())
        }
    }
    pub(super) fn exited(&self) -> Result<bool, String> {
        match unsafe { WaitForSingleObject(self.handle as HANDLE, 0) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(std::io::Error::last_os_error().to_string()),
        }
    }
    pub(super) fn terminate(&self, boundary: &Boundary) -> Result<(), String> {
        self.validate_identity(boundary)?;
        self.terminate_retained()
    }
    pub(super) fn terminate_retained(&self) -> Result<(), String> {
        if self.exited()? {
            return Ok(());
        }
        if unsafe { TerminateProcess(self.handle as HANDLE, 1) } == 0 {
            let error = std::io::Error::last_os_error();
            // A Job termination can be pending before the retained exit handle signals.
            if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) || self.exited()? {
                return Ok(());
            }
            return Err(format!(
                "TerminateProcess pid={}: {}",
                unsafe { GetProcessId(self.handle as HANDLE) },
                error
            ));
        }
        Ok(())
    }
    pub(super) fn wait(&self, deadline: Instant) -> Result<(), String> {
        if self.wait_for_exit(deadline)? {
            Ok(())
        } else {
            Err(format!(
                "WaitForSingleObject pid={}: owned process exit deadline",
                unsafe { GetProcessId(self.handle as HANDLE) }
            ))
        }
    }

    pub(super) fn wait_for_exit(&self, deadline: Instant) -> Result<bool, String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let millis = remaining
            .as_nanos()
            .div_ceil(1_000_000)
            .min(u32::MAX as u128 - 1) as u32;
        match unsafe { WaitForSingleObject(self.handle as HANDLE, millis) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => {
                let error = std::io::Error::last_os_error();
                let pid = unsafe { GetProcessId(self.handle as HANDLE) };
                Err(format!("WaitForSingleObject pid={pid}: {error}"))
            }
        }
    }
}
impl Drop for Member {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.handle as HANDLE);
        }
    }
}

#[cfg(test)]
mod tests;
