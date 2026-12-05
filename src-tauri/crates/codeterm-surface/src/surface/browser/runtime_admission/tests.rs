use super::*;
use std::path::PathBuf;

#[test]
fn missing_and_configured_paths_have_distinct_requirements() {
    let missing = requirement(LocateError::NotFound { searched: 9 });
    assert_eq!(missing.reason, BrowserRuntimeMissingReason::Missing);
    assert_eq!(missing.custom_path, None);
    let custom = requirement(LocateError::ConfiguredMissing(PathBuf::from(
        "/missing/chrome",
    )));
    assert_eq!(
        custom.reason,
        BrowserRuntimeMissingReason::CustomPathMissing
    );
    assert_eq!(custom.custom_path.as_deref(), Some("/missing/chrome"));
    assert!(!custom.install_supported);
}

#[test]
fn missing_requirement_serializes_for_the_surface() {
    let needed = requirement(LocateError::ConfiguredMissing(PathBuf::from(
        "/missing/chrome",
    )));
    let value = serde_json::to_value(needed).unwrap();
    assert_eq!(value["reason"], "custom_path_missing");
    assert_eq!(value["customPath"], "/missing/chrome");
    assert_eq!(value["installSupported"], false);
}

#[tokio::test]
async fn recheck_waits_for_inflight_admission_before_deciding() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let gate = tokio::sync::Mutex::new(());
    let admission = gate.lock().await;
    let missing = AtomicBool::new(false);
    let mut recheck = Box::pin(waiting_after_admission(&gate, || {
        missing.load(Ordering::Acquire)
    }));
    assert!(futures_util::poll!(recheck.as_mut()).is_pending());
    missing.store(true, Ordering::Release);
    drop(admission);
    assert!(recheck.await);
}
