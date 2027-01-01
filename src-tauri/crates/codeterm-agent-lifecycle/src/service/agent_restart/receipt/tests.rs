use super::*;
use crate::service::agent_restart::AgentRestartExt;
use crate::service::process_tree::{
    ProcessIdentity, ProviderProcessTreeSnapshot, ProviderTreeWitnesses,
};
use crate::service::test_fixture::ServiceFixture;
use std::sync::Arc;
use std::time::Duration;

fn fixture() -> (ServiceFixture, RestartOutcome) {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    mux.link_pty(&tab_id, "receipt-pty".into());
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("receipt-provider".into());
    tab.agent_session_id = Some("running-session".into());
    tab.session_binding_nonce = Some("receipt-nonce".into());
    tab.reported_session_binding_nonce = Some("receipt-nonce".into());
    tab.shell_integration_nonce = Some("shell-nonce".into());
    tab.boot_stage = Some(BootStage::AgentReady);
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("receipt-provider")
            .with_launch_binary("receipt-provider"),
    ));
    let gate = fixture.service.pty.lock().spawn_gate();
    let built =
        crate::pty::manager::build_session(gate, None, None, 80, 24, Default::default()).unwrap();
    fixture
        .service
        .pty
        .lock()
        .register_session(Some("receipt-pty".into()), built);
    let snap = super::super::TabRestartSnapshot {
        tab_id,
        pty_id: "old-pty".into(),
        provider: "receipt-provider".into(),
        target_provider: None,
        session_id: Some("requested-session".into()),
        cwd: None,
        auto_approve: false,
        role: None,
        role_profile: None,
        handoff_history: None,
    };
    let mut outcome = RestartOutcome::accepted(&snap, false, true);
    outcome.new_pty_id = Some("receipt-pty".into());
    (fixture, outcome)
}

fn script_tree(fixture: &ServiceFixture, outcome: &RestartOutcome, live: bool) {
    let key = fixture
        .service
        .provider_tree_key_for_tab(&outcome.tab_id, "receipt-pty")
        .unwrap();
    let snapshot = if live {
        ProviderProcessTreeSnapshot::Present(
            [ProcessIdentity {
                pid: 900_001,
                start_token: "receipt-provider-start".into(),
            }]
            .into_iter()
            .collect(),
        )
    } else {
        ProviderProcessTreeSnapshot::Absent
    };
    fixture
        .service
        .ext::<Arc<ProviderTreeWitnesses>>()
        .script_snapshot(&key, snapshot);
}

fn finish(
    fixture: &ServiceFixture,
    outcome: RestartOutcome,
) -> Result<RestartOutcome, RestartAttemptError> {
    fixture
        .service
        .finish_observed_restart(outcome, Some("old-pty"), Duration::ZERO)
}

#[test]
fn receipt_names_the_authenticated_running_session() {
    let (fixture, outcome) = fixture();
    script_tree(&fixture, &outcome, true);
    let ready = finish(&fixture, outcome).unwrap();
    assert!(ready.agent_ready);
    assert_eq!(ready.session_id.as_deref(), Some("running-session"));
}

#[test]
fn fresh_receipt_names_running_session_and_keeps_fresh_action() {
    let (fixture, mut outcome) = fixture();
    outcome.session_id = None;
    script_tree(&fixture, &outcome, true);
    let ready = finish(&fixture, outcome).unwrap();
    assert!(ready.agent_ready);
    assert_eq!(ready.session_id.as_deref(), Some("running-session"));
    assert_eq!(ready.session_action(), "fresh_launch");
}

#[test]
fn lazy_composer_receipt_never_names_an_unauthenticated_session() {
    for session in [None, Some("requested-session")] {
        let (fixture, mut outcome) = fixture();
        outcome.session_id = session.map(str::to_string);
        {
            let mut mux = fixture.service.mux.write();
            let tab = mux.get_tab_mut(&outcome.tab_id).unwrap();
            tab.agent_session_id = session.map(str::to_string);
            tab.reported_session_binding_nonce = None;
            tab.boot_stage = Some(BootStage::ProviderReady);
        }
        let attempt = crate::service::launch_readiness::LaunchAttempt::current(
            &fixture.service.mux,
            &outcome.tab_id,
            "receipt-pty",
        )
        .unwrap();
        fixture
            .service
            .record_first_turn_input_ready(&attempt, "opaque composer evidence");
        script_tree(&fixture, &outcome, true);
        let ready = finish(&fixture, outcome).unwrap();
        assert!(ready.agent_ready);
        assert_eq!(ready.session_id, None);
    }
}

#[test]
fn shell_with_stale_ready_stage_never_receives_a_ready_receipt() {
    let (fixture, outcome) = fixture();
    script_tree(&fixture, &outcome, false);
    let error = finish(&fixture, outcome).unwrap_err();
    let RestartAttemptError::Failed {
        outcome,
        reason,
        timed_out,
    } = error
    else {
        panic!("expected a failed restart receipt");
    };
    assert!(!outcome.agent_ready);
    assert!(!timed_out);
    assert!(reason.contains("frontend is not live"));
}

#[test]
fn frontend_exit_during_binding_restoration_invalidates_ready_receipt() {
    let (fixture, outcome) = fixture();
    script_tree(&fixture, &outcome, true);
    let ready = finish(&fixture, outcome).unwrap();
    let snap = super::super::TabRestartSnapshot {
        tab_id: ready.tab_id.clone(),
        pty_id: "old-pty".into(),
        provider: ready.provider.clone(),
        target_provider: None,
        session_id: ready.session_id.clone(),
        cwd: None,
        auto_approve: false,
        role: None,
        role_profile: None,
        handoff_history: None,
    };
    script_tree(&fixture, &ready, false);
    assert!(
        matches!(fixture.service.settle_restored_binding(ready, &snap, false),
        Err(RestartAttemptError::Failed { outcome, reason, .. })
        if !outcome.agent_ready && reason.contains("frontend is not live"))
    );
}

#[test]
fn live_frontend_without_authenticated_binding_never_names_requested_session() {
    let (fixture, outcome) = fixture();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&outcome.tab_id)
        .unwrap()
        .reported_session_binding_nonce = Some("old-nonce".into());
    script_tree(&fixture, &outcome, true);
    assert!(
        matches!(finish(&fixture, outcome), Err(RestartAttemptError::Failed { outcome, reason, .. })
        if !outcome.agent_ready && reason.contains("authenticated session binding"))
    );
}

#[test]
fn stand_in_that_prints_and_exits_reports_startup_failure_reason() {
    let (fixture, outcome) = fixture();
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&outcome.tab_id).unwrap();
        tab.agent_session_id = None;
        tab.reported_session_binding_nonce = None;
    }
    let attempt = crate::service::launch_readiness::LaunchAttempt::current(
        &fixture.service.mux,
        &outcome.tab_id,
        "receipt-pty",
    )
    .unwrap();
    crate::service::launch_readiness::arm(attempt);
    #[cfg(windows)]
    let mut command = {
        let mut command = std::process::Command::new("cmd.exe");
        command.args(["/D", "/C", "echo opaque startup output & exit /b 23"]);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = std::process::Command::new("sh");
        command.args(["-c", "printf 'opaque startup output\\n'; exit 23"]);
        command
    };
    codeterm_util::process_util::no_window_std(&mut command);
    let output = command.output().unwrap();
    assert_eq!(output.status.code(), Some(23));
    assert!(!output.stdout.is_empty());
    fixture
        .service
        .process_pty_output("receipt-pty", &output.stdout);
    script_tree(&fixture, &outcome, false);
    assert!(
        matches!(finish(&fixture, outcome.clone()), Err(RestartAttemptError::Failed { outcome, .. })
        if !outcome.agent_ready)
    );
    script_tree(&fixture, &outcome, false);
    fixture.service.process_pty_output(
        "receipt-pty",
        b"\x1b]633;E;receipt-provider;shell-nonce\x07\x1b]633;D;23\x07",
    );
    let reason = fixture
        .service
        .mux
        .read()
        .get_tab(&outcome.tab_id)
        .unwrap()
        .boot_failure_reason
        .clone()
        .unwrap();
    assert!(reason.contains("exited before launch readiness"));
    assert!(reason.contains("exit_code=23"));
    assert!(
        matches!(finish(&fixture, outcome), Err(RestartAttemptError::Failed { outcome, reason: returned, .. })
        if !outcome.agent_ready && returned == reason)
    );
}
