use super::{native, ExitWaitCancel};
use std::sync::Arc;
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0},
    System::Threading::{WaitForMultipleObjects, INFINITE},
};

pub(super) fn wait(
    handles: Vec<Arc<native::Member>>,
    cancel: Arc<ExitWaitCancel>,
) -> Result<(), String> {
    let mut wait_handles: Vec<HANDLE> = vec![cancel.raw_handle()];
    wait_handles.extend(handles.iter().take(63).map(|member| member.raw_handle()));
    let result = unsafe {
        WaitForMultipleObjects(
            wait_handles.len() as u32,
            wait_handles.as_ptr(),
            0,
            INFINITE,
        )
    };
    if result > WAIT_OBJECT_0 && result < WAIT_OBJECT_0 + wait_handles.len() as u32 {
        Ok(())
    } else {
        Err("The retained process exit wait was cancelled or failed".into())
    }
}
