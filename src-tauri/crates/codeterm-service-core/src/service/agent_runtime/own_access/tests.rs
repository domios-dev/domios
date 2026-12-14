use super::*;
use crate::multiplexer::state::MultiplexerState;

const AGENT: &str = "fixture-agent";

fn opened() -> Tab {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.auto_approve = true;
    tab.restorable_launch.permission_bypass_requested = true;
    begin(tab, AGENT);
    tab.clone()
}

fn reports(mode: &str) -> RuntimeSettings {
    RuntimeSettings {
        mode: Some(mode.into()),
        network_access: Some(true),
        additional_directories: vec!["/data".into()],
        ..Default::default()
    }
}

fn sent(tab: &Tab) -> Option<(String, bool)> {
    launch_mode(&tab.restorable_launch, AGENT)
}

#[test]
fn the_first_reported_mode_is_the_one_every_later_launch_sends() {
    for (mode, full_access) in [("plan", false), (FULL_ACCESS, true)] {
        let mut tab = opened();
        assert_eq!(sent(&tab), Some((OWN_SETTINGS_MODE.into(), false)));
        assert!(!tab.auto_approve, "the agent has not named a mode yet");
        assert!(reported(&tab.restorable_launch, AGENT).is_none());

        assert!(!settle_tab(&mut tab, AGENT, &reports(OWN_SETTINGS_MODE)));
        assert!(!settle_tab(&mut tab, "another-agent", &reports(mode)));
        assert!(settle_tab(&mut tab, AGENT, &reports(mode)));
        assert!(!settle_tab(&mut tab, AGENT, &reports("auto")), "only once");

        let saved = serde_json::to_vec(&tab.restorable_launch).unwrap();
        tab.restorable_launch = serde_json::from_slice(&saved).unwrap();
        begin(&mut tab, AGENT);
        assert_eq!(sent(&tab), Some((mode.into(), full_access)));
        assert_eq!(tab.auto_approve, full_access);
        let access = reported(&tab.restorable_launch, AGENT).unwrap();
        assert_eq!(access.network_access, Some(true));
        assert_eq!(access.additional_directories, ["/data"]);
    }
}

#[test]
fn a_fresh_conversation_in_a_used_chat_is_no_new_first_start() {
    let mut unused = opened();
    end_first_start(&mut unused);
    assert_eq!(sent(&unused), Some((OWN_SETTINGS_MODE.into(), false)));

    let mut unnamed = opened();
    unnamed.agent_session_id = Some("thread".into());
    end_first_start(&mut unnamed);
    assert_eq!(sent(&unnamed), Some((ASKS.into(), false)));

    let mut full = opened();
    full.agent_session_id = Some("thread".into());
    assert!(settle_tab(&mut full, AGENT, &reports(FULL_ACCESS)));
    end_first_start(&mut full);
    assert_eq!(sent(&full), Some((FULL_ACCESS.into(), true)));
}

#[test]
fn a_chat_with_a_mode_of_its_own_keeps_it() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.auto_approve = true;
    tab.restorable_launch.structured_runtime_mode = Some("auto".into());
    begin(tab, AGENT);
    assert!(!applies(tab, AGENT));
    assert!(tab.auto_approve);
    assert!(!settle_tab(tab, AGENT, &reports(FULL_ACCESS)));
}
