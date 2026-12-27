#[cfg(target_os = "macos")]
pub use codeterm_crash::crash::macos_quit;
#[cfg(debug_assertions)]
pub use codeterm_crash::crash::trigger_test_crash;
pub use codeterm_crash::crash::{
    check_previous_crashes, dump_record, image_identity, install, lifecycle, record_clean_shutdown,
    record_startup, report, request_activity, shutdown,
};

pub mod exit;
pub mod restore_report;

#[cfg(test)]
static TEST_SHUTDOWN_OVERRIDE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub(crate) fn is_shutting_down() -> bool {
    #[cfg(test)]
    if TEST_SHUTDOWN_OVERRIDE.load(std::sync::atomic::Ordering::SeqCst) {
        return true;
    }
    shutdown::is_shutting_down()
}

#[cfg(test)]
pub(crate) struct TestShutdownGuard(bool);

#[cfg(test)]
impl Drop for TestShutdownGuard {
    fn drop(&mut self) {
        TEST_SHUTDOWN_OVERRIDE.store(self.0, std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(test)]
pub(crate) fn arm_shutdown_for_test() -> TestShutdownGuard {
    let previous = TEST_SHUTDOWN_OVERRIDE.swap(true, std::sync::atomic::Ordering::SeqCst);
    TestShutdownGuard(previous)
}
