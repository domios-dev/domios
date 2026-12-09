//! Test fixtures whose directory must outlive every borrower: statics and handles are never
//! dropped, so removal is registered for process exit.

use std::path::PathBuf;
use std::sync::{Mutex, Once};

static DOOMED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

extern "C" {
    fn atexit(callback: extern "C" fn()) -> std::os::raw::c_int;
}

extern "C" fn remove_doomed() {
    let mut doomed = DOOMED.lock().unwrap_or_else(|poison| poison.into_inner());
    // Keep paths locked by background threads during atexit so process detach retries them.
    doomed.retain(|path| std::fs::remove_dir_all(path).is_err() && path.exists());
}

/// A failing libtest process ends through `ExitProcess`, which skips the CRT `atexit` table;
/// the loader still runs TLS callbacks at process detach. Other threads are gone by then.
#[cfg(windows)]
mod process_detach {
    use std::ffi::c_void;

    const DLL_PROCESS_DETACH: u32 = 0;

    #[used]
    #[link_section = ".CRT$XLY"]
    pub(super) static ON_TLS_CALLBACK: unsafe extern "system" fn(*mut c_void, u32, *mut c_void) =
        on_tls_callback;

    unsafe extern "system" fn on_tls_callback(_: *mut c_void, reason: u32, _: *mut c_void) {
        if reason != DLL_PROCESS_DETACH {
            return;
        }
        // A thread terminated by ExitProcess may have died holding the lock; never wait on it.
        let mut doomed = match super::DOOMED.try_lock() {
            Ok(doomed) => doomed,
            Err(std::sync::TryLockError::Poisoned(poison)) => poison.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return,
        };
        for path in doomed.drain(..) {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

/// Returns `path`, removing that directory when the process exits normally (including after panics).
pub fn remove_at_exit(path: PathBuf) -> PathBuf {
    static REGISTER: Once = Once::new();
    // SAFETY: the C runtime calls a plain function that only touches a `'static` mutex.
    REGISTER.call_once(|| unsafe {
        atexit(remove_doomed);
    });
    // Referencing the callback keeps its object, and so its TLS section entry, in the link.
    #[cfg(windows)]
    let _ = std::hint::black_box(&process_detach::ON_TLS_CALLBACK);
    DOOMED
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .push(path.clone());
    path
}
