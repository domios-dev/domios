use super::*;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

fn handle(offset: u64) -> TailerHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let (wake, events) = std::sync::mpsc::sync_channel(1);
    let join = std::thread::spawn(move || {
        while !stopped.load(Ordering::Acquire) {
            if events.recv().is_err() {
                break;
            }
        }
    });
    TailerHandle::interruptible(stop, Arc::new(AtomicU64::new(offset)), join, wake)
}

#[test]
fn a_late_old_binding_cannot_acquire_or_replace_the_new_reader_lease() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let old = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("new-binding".into());
    let current = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
    let registry = &fixture.service.chat_registry;
    assert!(registry.insert_current(
        &fixture.service,
        &current,
        "new-session".into(),
        Some("new-binding".into()),
        "new-reader".into(),
        handle(42)
    ));
    assert!(!registry.acquire_current(
        &fixture.service,
        &old,
        "old-session",
        old.session_binding_nonce.as_deref(),
        "late-reader"
    ));
    assert!(!registry.insert_current(
        &fixture.service,
        &old,
        "old-session".into(),
        old.session_binding_nonce.clone(),
        "late-reader".into(),
        handle(7)
    ));
    registry.stop(&tab, "late-reader");
    assert_eq!(registry.current_offset(&tab), Some(42));
    registry.stop(&tab, "new-reader");
    assert_eq!(registry.current_offset(&tab), None);
}
