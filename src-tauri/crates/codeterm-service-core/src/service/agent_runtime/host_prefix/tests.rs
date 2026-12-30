use super::*;
use crate::service::agent_runtime::engine::{self, sync_fixture};

#[test]
fn same_binding_replacement_gets_a_new_prefix_epoch_but_reconnect_keeps_it() {
    let (fixture, tab, _peer, _cleanup) =
        sync_fixture::runtime_fixture_with_stored_history(sync_fixture::RUNTIME_FIXTURE_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    assert!(prepare(&fixture.service, &session).unwrap());
    let initial = current(&session).unwrap();
    let epoch = initial.epoch.clone();
    assert!(transcript::has_epoch_log(&session));
    session.cache.lock().reconcile(ChatMsg {
        id: "live-after-cut".into(),
        kind: "assistant".into(),
        content: "opaque".into(),
        ..Default::default()
    });
    assert!(prepare(&fixture.service, &session).unwrap());
    assert!(Arc::ptr_eq(&initial, &current(&session).unwrap()));
    assert!(session.cache.lock().get("live-after-cut").is_some());
    session.context.lock().epoch += 1;
    assert!(current(&session).is_none());
    assert!(prepare(&fixture.service, &session).unwrap());
    let replacement = current(&session).unwrap();
    assert_ne!(replacement.epoch, epoch);
    assert!(!Arc::ptr_eq(&initial, &replacement));
    assert!(transcript::has_epoch_log(&session));
    assert!(session.cache.lock().get("live-after-cut").is_none());
}
