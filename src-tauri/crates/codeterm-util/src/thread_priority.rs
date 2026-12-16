/// Lowers the calling OS thread's scheduling priority for pure background work
/// that never holds locks waited on by interactive input, mux, or PTY paths.
pub fn lower_current(role: &str) -> bool {
    #[cfg(windows)]
    let ok = unsafe {
        windows_sys::Win32::System::Threading::SetThreadPriority(
            windows_sys::Win32::System::Threading::GetCurrentThread(),
            windows_sys::Win32::System::Threading::THREAD_PRIORITY_BELOW_NORMAL,
        ) != 0
    };
    #[cfg(target_os = "linux")]
    let ok = unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, 10) == 0 };
    #[cfg(target_os = "macos")]
    let ok = unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0) == 0
    };
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let ok = true;
    if !ok {
        log::debug!("[thread-priority] could not lower scheduling priority for {role}");
    }
    ok
}

#[cfg(test)]
mod tests {
    use super::lower_current;

    #[test]
    fn lower_current_lowers_spawned_background_thread_priority() {
        let handle = std::thread::Builder::new()
            .name("thread-priority-test".into())
            .spawn(|| {
                let ok = lower_current("thread-priority-test");
                #[cfg(windows)]
                let priority = unsafe {
                    windows_sys::Win32::System::Threading::GetThreadPriority(
                        windows_sys::Win32::System::Threading::GetCurrentThread(),
                    )
                };
                #[cfg(windows)]
                {
                    assert!(ok);
                    assert_eq!(
                        priority,
                        windows_sys::Win32::System::Threading::THREAD_PRIORITY_BELOW_NORMAL
                    );
                }
                #[cfg(not(windows))]
                assert!(ok);
            })
            .expect("spawn test thread");
        handle.join().expect("join test thread");
    }
}
