use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use windows_sys::Win32::{Foundation::*, Storage::FileSystem::*, System::Threading::*};

#[derive(Debug, PartialEq, Eq)]
pub enum Wake {
    Changed,
    Cancelled,
    TimedOut,
}

/// Change notifications for the files directly inside one directory.
pub struct DirWatch {
    change: usize,
    cancel: Arc<OwnedHandle>,
}

/// Dropping it wakes the watch with `Wake::Cancelled`.
pub struct WatchCancel(Arc<OwnedHandle>);

impl Drop for WatchCancel {
    fn drop(&mut self) {
        unsafe {
            SetEvent(self.0.as_raw_handle());
        }
    }
}

impl DirWatch {
    pub fn new(dir: &Path) -> std::io::Result<(Self, WatchCancel)> {
        let event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if event.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let cancel = Arc::new(unsafe { OwnedHandle::from_raw_handle(event) });
        let path: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
        let change = unsafe {
            FindFirstChangeNotificationW(
                path.as_ptr(),
                0,
                FILE_NOTIFY_CHANGE_FILE_NAME
                    | FILE_NOTIFY_CHANGE_SIZE
                    | FILE_NOTIFY_CHANGE_LAST_WRITE,
            )
        };
        if change == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let watch = Self {
            change: change as usize,
            cancel: cancel.clone(),
        };
        Ok((watch, WatchCancel(cancel)))
    }

    /// Blocks. The notification is re-armed before returning, so a read that follows misses nothing.
    pub fn wait(&self, timeout: Duration) -> std::io::Result<Wake> {
        let handles = [self.cancel.as_raw_handle(), self.change as HANDLE];
        let millis = timeout.as_millis().min(u128::from(u32::MAX - 1)) as u32;
        match unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, millis) } {
            WAIT_OBJECT_0 => Ok(Wake::Cancelled),
            result if result == WAIT_OBJECT_0 + 1 => {
                if unsafe { FindNextChangeNotification(self.change as HANDLE) } == 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(Wake::Changed)
            }
            WAIT_TIMEOUT => Ok(Wake::TimedOut),
            _ => Err(std::io::Error::last_os_error()),
        }
    }
}

impl Drop for DirWatch {
    fn drop(&mut self) {
        unsafe {
            FindCloseChangeNotification(self.change as HANDLE);
        }
    }
}
