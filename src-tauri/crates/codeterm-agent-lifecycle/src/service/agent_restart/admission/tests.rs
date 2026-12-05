use super::*;
use crate::multiplexer::state::MultiplexerState;
use codeterm_types::pty::{PendingPrompt, PromptOption};

fn tab(pty_id: &str, stage: Option<BootStage>, prompt: bool) -> Tab {
    let (mut mux, tab_id) = MultiplexerState::new();
    assert_eq!(mux.link_pty(&tab_id, pty_id.to_string()), None);
    let tab = mux.get_tab_mut(&tab_id).expect("tab");
    tab.boot_stage = stage;
    tab.pending_prompt = prompt.then(|| PendingPrompt {
        request_id: None,
        question: "opaque".into(),
        options: vec![PromptOption {
            label: "opaque".into(),
            value: "1".into(),
        }],
        sections: None,
        multi_select: None,
        submit_available: None,
        selected_values: None,
    });
    tab.clone()
}

#[test]
fn admitted_restart_reports_waiting_for_an_answer_not_a_timeout() {
    let old = Some("pty-old");
    assert_eq!(admitted_restart_readiness(None, old), "starting");
    assert_eq!(
        admitted_restart_readiness(
            Some(&tab("pty-new", Some(BootStage::PtySpawned), false)),
            old
        ),
        "starting"
    );
    assert_eq!(
        admitted_restart_readiness(
            Some(&tab("pty-new", Some(BootStage::ProviderReady), true)),
            old
        ),
        "waiting_for_your_answer"
    );
    assert_eq!(
        admitted_restart_readiness(
            Some(&tab("pty-new", Some(BootStage::AwaitingOwnerPrompt), false)),
            old
        ),
        "waiting_for_your_answer"
    );
    assert_eq!(
        admitted_restart_readiness(
            Some(&tab("pty-new", Some(BootStage::AgentReady), false)),
            old
        ),
        "ready"
    );
    // The replaced launch's own prompt or readiness never speaks for the new one.
    assert_eq!(
        admitted_restart_readiness(
            Some(&tab("pty-old", Some(BootStage::AgentReady), true)),
            old
        ),
        "starting"
    );
}

#[test]
fn background_binding_waits_only_while_the_owner_is_asked() {
    assert!(keeps_waiting(true, true, true));
    assert!(!keeps_waiting(true, false, true));
    assert!(!keeps_waiting(true, true, false));
    assert!(!keeps_waiting(false, true, true));
}
