use super::*;
use crate::service::chat_send_transaction::{ChatSendState, ChatSendStatus};
use crate::service::messenger::HumanInput;
use crate::service::parked_user_delivery::test_support::{await_owner_idle, queue_fixture};
use crate::service::test_fixture::ServiceFixture;

fn send(fixture: &ServiceFixture, tab: &str, text: &str) -> ChatSendStatus {
    fixture
        .service
        .start_human_chat_send(tab, HumanInput::composer(text), None, None)
        .unwrap()
}

fn status(fixture: &ServiceFixture, send: &ChatSendStatus) -> ChatSendStatus {
    fixture
        .service
        .chat_send_ledger
        .status(&send.send_id)
        .unwrap()
}

/// The tab between a retired source and its target: no agent and no launch.
fn retire_source(fixture: &ServiceFixture, tab: &str) {
    fixture
        .service
        .end_sends_queued_before_provider_switch(tab)
        .unwrap();
    fixture.service.note_provider_switch_source_retired(tab);
    let mut mux = fixture.service.mux.write();
    let tab = mux.get_tab_mut(tab).unwrap();
    tab.agent_type = None;
    tab.agent_session_id = None;
    tab.session_binding_nonce = None;
    tab.reported_session_binding_nonce = None;
    tab.pty_id = None;
}

#[test]
fn retirement_ends_earlier_sends_and_keeps_those_made_during_the_switch() {
    let (fixture, tab) = queue_fixture(true, None);
    let before = send(&fixture, &tab, "before the switch");
    let hold = fixture
        .service
        .hold_sends_for_provider_switch(&tab)
        .unwrap();
    let during = send(&fixture, &tab, "during preflight");
    retire_source(&fixture, &tab);
    assert!(fixture.service.tab_has_chat_send_target(&tab));
    let between = send(&fixture, &tab, "between providers");
    await_owner_idle(&fixture, &tab);

    assert_eq!(status(&fixture, &before).state, ChatSendState::Failed);
    for held in [&during, &between] {
        let held = status(&fixture, held);
        assert_eq!(held.state, ChatSendState::Pending);
        assert_eq!(held.pending_reason.as_deref(), Some(SWITCH_HOLD));
    }
    drop(hold);
}

#[test]
fn a_switch_without_an_accepted_handoff_ends_its_sends_unwritten() {
    let (fixture, tab) = queue_fixture(true, None);
    let hold = fixture
        .service
        .hold_sends_for_provider_switch(&tab)
        .unwrap();
    let nested = fixture
        .service
        .hold_sends_for_provider_switch(&tab)
        .unwrap();
    let during = send(&fixture, &tab, "during the switch");
    retire_source(&fixture, &tab);
    drop(nested);
    assert_eq!(status(&fixture, &during).state, ChatSendState::Pending);
    drop(hold);

    let ended = status(&fixture, &during);
    assert_eq!(ended.state, ChatSendState::Failed);
    assert_eq!(ended.error.as_deref(), Some("launch_ended_before_write"));
    assert!(!fixture.service.provider_switch_holds_sends(&tab));
}

#[test]
fn a_switch_refused_before_retirement_leaves_its_sends_with_the_source() {
    let (fixture, tab) = queue_fixture(true, None);
    let hold = fixture
        .service
        .hold_sends_for_provider_switch(&tab)
        .unwrap();
    let during = send(&fixture, &tab, "during preflight");
    drop(hold);
    await_owner_idle(&fixture, &tab);

    let waiting = status(&fixture, &during);
    assert_eq!(waiting.state, ChatSendState::Pending);
    assert_ne!(waiting.pending_reason.as_deref(), Some(SWITCH_HOLD));
}
