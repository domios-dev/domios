use super::lifecycle_exit::keep_session_after_failed_relaunch;
use crate::multiplexer::types::{ExitedChatBinding, Tab};
use crate::service::recovery_fault::ForcedRecoveryCause;
use codeterm_types::pty::BootStage;

const PROVIDER: &str = "fixture-provider";
const SESSION: &str = "own-session";

/// The Tab as automatic exit recovery leaves it when its relaunch fails:
/// the provider was rewritten, the exited session is the chat recipient.
fn failed_relaunch(reason: &str) -> Tab {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).expect("initial Tab");
    tab.agent_type = Some(PROVIDER.into());
    tab.agent_type_locked = true;
    tab.agent_booting = true;
    tab.restorable_launch.exited_chat_binding = Some(ExitedChatBinding {
        provider_id: PROVIDER.into(),
        nonce: "own-nonce".into(),
        session_id: SESSION.into(),
    });
    crate::service::boot_stage::apply_boot_stage(tab, BootStage::SpawnFailed, Some(reason));
    tab.agent_booting = false;
    tab.clone()
}

fn causes() -> Vec<String> {
    [
        ForcedRecoveryCause::SpawnFailed,
        ForcedRecoveryCause::SessionRefused,
        ForcedRecoveryCause::ReadinessDeadline,
    ]
    .into_iter()
    .map(|cause| serde_json::to_string(&cause).expect("cause serializes"))
    .collect()
}

#[test]
fn every_failed_recovery_cause_keeps_the_session_and_the_failure_card() {
    for reason in causes() {
        let mut tab = failed_relaunch(&reason);
        assert!(keep_session_after_failed_relaunch(
            &mut tab, PROVIDER, SESSION
        ));
        assert_eq!(tab.agent_session_id.as_deref(), Some(SESSION), "{reason}");
        assert_eq!(tab.agent_type.as_deref(), Some(PROVIDER), "{reason}");
        assert_eq!(tab.boot_stage, Some(BootStage::SpawnFailed), "{reason}");
        assert_eq!(tab.boot_failure_reason.as_deref(), Some(reason.as_str()));
        assert!(!tab.agent_booting, "{reason}");
        assert_eq!(
            tab.restorable_launch.failed_provider.as_deref(),
            Some(PROVIDER)
        );
        assert_eq!(
            tab.restorable_launch
                .exited_chat_binding
                .as_ref()
                .map(|exit| exit.session_id.as_str()),
            Some(SESSION)
        );
    }
}

#[test]
fn a_failure_that_is_not_this_relaunch_changes_nothing() {
    let reason = "opaque-failure";
    for (provider, session) in [(PROVIDER, "other-session"), ("other-provider", SESSION)] {
        let mut tab = failed_relaunch(reason);
        let before = tab.clone();
        assert!(!keep_session_after_failed_relaunch(
            &mut tab, provider, session
        ));
        assert_eq!(tab.agent_session_id, before.agent_session_id);
        assert_eq!(tab.boot_stage, before.boot_stage);
    }
    let mut still_launching = failed_relaunch(reason);
    crate::service::boot_stage::apply_boot_stage(
        &mut still_launching,
        BootStage::AgentLaunching,
        None,
    );
    assert!(!keep_session_after_failed_relaunch(
        &mut still_launching,
        PROVIDER,
        SESSION
    ));
    assert_eq!(still_launching.agent_session_id, None);
}
