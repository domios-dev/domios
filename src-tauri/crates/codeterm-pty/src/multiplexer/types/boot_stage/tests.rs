use crate::multiplexer::state::MultiplexerState;
use codeterm_types::pty::{BootStage, ProvisionalLaunch};

#[test]
fn successful_boot_stage_clears_previous_boot_failure_reason() {
    for ready_stage in [
        BootStage::AgentReady,
        BootStage::PtyReattached,
        BootStage::ShellReady,
        BootStage::ProviderReady,
    ] {
        let (mut mux, tab_id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.set_boot_stage(Some(BootStage::SpawnFailed), Some("opaque initial failure"));
        tab.provisional_launch = Some(ProvisionalLaunch {
            pty_id: "pty-1".into(),
            binding_nonce: "nonce-1".into(),
            reason: "provisional".into(),
            awaiting_binding_ack: false,
            first_turn_input_ready: false,
            first_turn_payload_written: false,
            first_turn_admitted_send_id: None,
        });
        assert_eq!(
            tab.boot_failure_reason.as_deref(),
            Some("opaque initial failure")
        );

        tab.set_boot_stage(Some(ready_stage), None);
        assert_eq!(tab.boot_stage, Some(ready_stage));
        assert_eq!(tab.boot_failure_reason, None);
        assert_eq!(tab.provisional_launch, None);

        tab.set_boot_stage(Some(BootStage::SpawnFailed), Some("new real boot failure"));
        assert_eq!(tab.boot_stage, Some(BootStage::SpawnFailed));
        assert_eq!(
            tab.boot_failure_reason.as_deref(),
            Some("new real boot failure")
        );
    }
}

#[test]
fn clearing_boot_stage_clears_stale_boot_failure_reason() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.set_boot_stage(Some(BootStage::SpawnFailed), Some("old failure"));
    assert_eq!(tab.boot_failure_reason.as_deref(), Some("old failure"));

    tab.set_boot_stage(None, None);
    assert_eq!(tab.boot_stage, None);
    assert_eq!(tab.boot_failure_reason, None);
}

#[test]
fn session_snapshot_drops_stale_boot_failure_reason_on_non_reason_stages_and_keeps_reason_stages() {
    for non_reason_stage in [
        None,
        Some(BootStage::AgentReady),
        Some(BootStage::PtyReattached),
        Some(BootStage::ShellReady),
    ] {
        let (mut mux, tab_id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.boot_stage = non_reason_stage;
        tab.boot_failure_reason = Some("stale pre-ready failure".into());

        let snapshot = mux.to_session_snapshot();
        let encoded = serde_json::to_string(&snapshot).unwrap();
        assert!(
            !encoded.contains("stale pre-ready failure"),
            "snapshot for {non_reason_stage:?} must not carry a stale boot_failure_reason"
        );
    }

    for reason_stage in [BootStage::SpawnFailed, BootStage::LaunchDeadlineElapsed] {
        let (mut mux, tab_id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.set_boot_stage(Some(reason_stage), Some("live boot failure"));

        let snapshot = mux.to_session_snapshot();
        let encoded = serde_json::to_string(&snapshot).unwrap();
        assert!(
            encoded.contains("live boot failure"),
            "snapshot for {reason_stage:?} must keep its boot_failure_reason"
        );
    }
}
