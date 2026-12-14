use super::*;

const SESSION: &str = "opaque-bound-session";
const NONCE: &str = "opaque-launch-nonce";

fn bound_before_history() -> BoundEmptyLaunch<'static> {
    BoundEmptyLaunch {
        requested_session: SESSION,
        bound_session: Some(SESSION),
        launch_owned: true,
        binding_nonce: Some(NONCE),
        reported_nonce: Some(NONCE),
        launch_ready: true,
        launch_admitted_input: false,
        user_sends_recorded: false,
        history: Some(false),
    }
}

#[test]
fn bound_session_without_history_or_input_relaunches_on_the_new_model() {
    assert_eq!(bound_empty_relaunch(&bound_before_history()), Ok(()));
}

#[test]
fn accepted_input_changed_binding_or_unproven_emptiness_refuse_the_relaunch() {
    let cases: [(fn(&mut BoundEmptyLaunch<'static>), BoundEmptyRefusal); 9] = [
        (
            |l| l.launch_admitted_input = true,
            BoundEmptyRefusal::InputAdmitted,
        ),
        (
            |l| l.user_sends_recorded = true,
            BoundEmptyRefusal::InputAdmitted,
        ),
        (
            |l| l.bound_session = Some("another-session"),
            BoundEmptyRefusal::BindingChanged,
        ),
        (
            |l| l.bound_session = None,
            BoundEmptyRefusal::BindingChanged,
        ),
        (
            |l| l.launch_owned = false,
            BoundEmptyRefusal::BindingChanged,
        ),
        (
            |l| l.reported_nonce = Some("superseded-nonce"),
            BoundEmptyRefusal::BindingUnconfirmed,
        ),
        (
            |l| l.launch_ready = false,
            BoundEmptyRefusal::LaunchNotReady,
        ),
        (
            |l| l.history = Some(true),
            BoundEmptyRefusal::HistoryPresent,
        ),
        (|l| l.history = None, BoundEmptyRefusal::HistoryUnknown),
    ];
    for (change, refusal) in cases {
        let mut launch = bound_before_history();
        change(&mut launch);
        assert_eq!(bound_empty_relaunch(&launch), Err(refusal), "{launch:?}");
    }
}

#[test]
fn launch_input_mark_and_rebinding_fence_the_tab_evidence() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("bound-fixture".into());
    tab.pty_id = Some("owned-pty".into());
    tab.agent_session_id = Some(SESSION.into());
    tab.session_binding_nonce = Some(NONCE.into());
    tab.reported_session_binding_nonce = Some(NONCE.into());
    tab.boot_stage = Some(crate::service::boot_stage::BootStage::AgentReady);
    let mut tab = tab.clone();
    let snap = TabRestartSnapshot {
        tab_id: id.clone(),
        pty_id: "owned-pty".into(),
        provider: "bound-fixture".into(),
        target_provider: None,
        session_id: Some(SESSION.into()),
        cwd: Some(std::env::temp_dir().display().to_string()),
        auto_approve: false,
        role: None,
        role_profile: None,
        handoff_history: None,
    };
    let empty = OffTabEvidence {
        history: Some(false),
        user_sends_recorded: false,
    };
    assert_eq!(empty.admits(&tab, &snap, SESSION), Ok(()));

    tab.input_launch_nonce = Some("previous-launch-nonce".into());
    assert_eq!(
        empty.admits(&tab, &snap, SESSION),
        Ok(()),
        "input to an earlier launch does not taint this one"
    );
    tab.input_launch_nonce = Some(NONCE.into());
    assert_eq!(
        empty.admits(&tab, &snap, SESSION),
        Err(BoundEmptyRefusal::InputAdmitted)
    );

    tab.input_launch_nonce = None;
    retire_empty_session(&mut tab);
    assert_eq!(
        empty.admits(&tab, &snap, SESSION),
        Err(BoundEmptyRefusal::BindingChanged),
        "a retired session cannot be relaunched twice"
    );
}
