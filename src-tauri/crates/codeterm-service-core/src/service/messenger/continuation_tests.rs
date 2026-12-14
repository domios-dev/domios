use super::*;
use crate::multiplexer::state::MultiplexerState;

#[test]
fn review_continuation_resolves_sleeping_pty_without_a_live_pty() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("opaque-provider".into());
    tab.agent_session_id = Some("saved-session".into());
    tab.session_binding_nonce = Some("saved-launch".into());
    tab.reported_session_binding_nonce = Some("saved-launch".into());
    tab.frozen = true;
    tab.restored_from_snapshot = true;
    tab.pty_id = None;

    assert_eq!(
        planner_delivery_target(tab, "saved-session", "saved-launch"),
        Ok(PlannerDeliveryTarget::SleepingPty)
    );
    assert!(planner_delivery_target(tab, "foreign-session", "saved-launch").is_err());
    assert!(planner_delivery_target(tab, "saved-session", "foreign-launch").is_err());
    tab.reported_session_binding_nonce = None;
    assert!(planner_delivery_target(tab, "saved-session", "saved-launch").is_err());
}

#[test]
fn review_continuation_keeps_live_pty_and_chatbackend_routes_distinct() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_session_id = Some("own-session".into());
    tab.session_binding_nonce = Some("own-launch".into());
    tab.reported_session_binding_nonce = Some("own-launch".into());
    tab.pty_id = Some("own-pty".into());
    assert_eq!(
        planner_delivery_target(tab, "own-session", "own-launch"),
        Ok(PlannerDeliveryTarget::LivePty)
    );
    tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
        plugin_id: "opaque-provider".into(),
        session_id: "own-session".into(),
    };
    tab.frozen = true;
    assert_eq!(
        planner_delivery_target(tab, "own-session", "own-launch"),
        Ok(PlannerDeliveryTarget::ChatBackend)
    );
}

#[test]
fn review_continuation_uses_send_wake_and_pins_only_the_same_session() {
    use crate::service::test_fixture::ServiceFixture;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    for resumed_session in ["saved-session", "foreign-session"] {
        let (mut mux, id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some("opaque-provider".into());
        tab.agent_session_id = Some("saved-session".into());
        tab.session_binding_nonce = Some("saved-launch".into());
        tab.reported_session_binding_nonce = Some("saved-launch".into());
        tab.frozen = true;
        tab.restored_from_snapshot = true;
        tab.pty_id = None;
        let fixture = ServiceFixture::new(mux);
        let writes = fixture.record_agent_deliveries(&id);
        let service = fixture.service.clone();
        let target = id.clone();
        let wakes = Arc::new(AtomicUsize::new(0));
        let captured_wakes = wakes.clone();
        let _wake = crate::service::lazy_restore::test_boundary::Boundary::install(
            &id,
            Arc::new(move || {
                captured_wakes.fetch_add(1, Ordering::SeqCst);
                let mut mux = service.mux.write();
                let tab = mux.get_tab_mut(&target).unwrap();
                assert!(!tab.frozen);
                assert_eq!(tab.agent_session_id.as_deref(), Some("saved-session"));
                tab.agent_session_id = Some(resumed_session.into());
                tab.restored_from_snapshot = false;
                tab.pty_id = Some("resumed-pty".into());
                tab.session_binding_nonce = Some("resumed-launch".into());
                tab.reported_session_binding_nonce = Some("resumed-launch".into());
                tab.boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);
                Ok(())
            }),
        );
        let result = Messenger::deliver_planner_session(
            &fixture.service,
            &id,
            "saved-session",
            "saved-launch",
            MessageEnvelope::codeterm_reminder("review-bounce"),
            "opaque continuation payload",
            "continuation-id".into(),
        );
        assert_eq!(wakes.load(Ordering::SeqCst), 1);
        if resumed_session == "saved-session" {
            assert!(matches!(result.unwrap(), Delivery::Pty { .. }));
            assert_eq!(*writes.texts.lock(), ["opaque continuation payload"]);
        } else {
            assert_eq!(
                result.unwrap_err(),
                "agent_unavailable: recipient session binding changed"
            );
            assert!(writes.texts.lock().is_empty());
        }
    }
}
