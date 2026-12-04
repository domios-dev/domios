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
    for path in doomed.drain(..) {
        let _ = std::fs::remove_dir_all(path);
    }
}

/// Returns `path`, removing that directory when the process exits normally (including after panics).
pub fn remove_at_exit(path: PathBuf) -> PathBuf {
    static REGISTER: Once = Once::new();
    // SAFETY: the C runtime calls a plain function that only touches a `'static` mutex.
    REGISTER.call_once(|| unsafe {
        atexit(remove_doomed);
    });
    DOOMED
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .push(path.clone());
    path
}
