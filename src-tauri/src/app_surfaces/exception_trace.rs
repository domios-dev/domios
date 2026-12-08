//! DEV probe diagnostics (macOS): an Objective-C exception that unwinds into Rust aborts the
//! client without a trace, so every thrown exception is logged with a native backtrace first.

use std::sync::{Once, OnceLock};

use objc2::exception::Exception;
use objc2::runtime::AnyObject;

type Preprocessor = unsafe extern "C" fn(*mut AnyObject) -> *mut AnyObject;

static PREVIOUS: OnceLock<Preprocessor> = OnceLock::new();

unsafe extern "C" fn log_thrown(exception: *mut AnyObject) -> *mut AnyObject {
    // SAFETY: the runtime passes the object being thrown; `Exception` is a transparent wrapper.
    if let Some(thrown) = unsafe { exception.cast::<Exception>().as_ref() } {
        let trace = std::backtrace::Backtrace::force_capture();
        log::error!(target: "app_surfaces", "objective-c exception thrown: {thrown:?}\n{trace}");
    }
    match PREVIOUS.get() {
        // SAFETY: the preprocessor installed before ours, chained as the runtime expects.
        Some(previous) => unsafe { previous(exception) },
        None => exception,
    }
}

pub(super) fn install() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        // SAFETY: `log_thrown` matches the runtime's preprocessor signature and chains the previous one.
        let previous = unsafe { objc2::ffi::objc_setExceptionPreprocessor(log_thrown) };
        let _ = PREVIOUS.set(previous);
    });
}
