use super::*;
use crate::multiplexer::types::{PendingPrompt, PromptOption};
use std::path::PathBuf;

fn pending_prompt() -> PendingPrompt {
    PendingPrompt {
        request_id: None,
        question: "Choose an option".into(),
        options: vec![
            PromptOption {
                label: "No".into(),
                value: "1".into(),
            },
            PromptOption {
                label: "Yes".into(),
                value: "2".into(),
            },
        ],
        sections: None,
        multi_select: Some(false),
        submit_available: Some(true),
        selected_values: None,
    }
}

fn fixture_with_screen(
    screen: &str,
) -> (crate::service::test_fixture::ServiceFixture, String, String) {
    use crate::multiplexer::state::MultiplexerState;

    let (mut mux, tab_id) = MultiplexerState::new();
    let pty_id = format!("respond-prompt-{}", uuid::Uuid::new_v4());
    assert_eq!(mux.link_pty(&tab_id, pty_id.clone()), None);
    let prompt = pending_prompt();
    let tab = mux.get_tab_mut(&tab_id).expect("tab");
    tab.agent_type = Some("claude".into());
    tab.pending_prompt = Some(prompt.clone());
    tab.pending_prompt_kind = Some(codeterm_types::pty::PromptKind::Provider);
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(crate::plugin::agent_claude::ClaudeProvider::new()));
    fixture
        .service
        .prompt_detector
        .lock()
        .hook_detected_scraped(&tab_id, prompt);
    fixture
        .service
        .output_buf
        .lock()
        .append(&pty_id, screen.as_bytes());
    fixture
        .service
        .screen_state
        .process(&pty_id, screen.as_bytes());
    {
        let gate = fixture.service.pty.lock().spawn_gate();
        crate::pty::manager::build_session(gate, None, None, 80, 24, Default::default()).map(
            |built| {
                fixture
                    .service
                    .pty
                    .lock()
                    .register_session(Some(pty_id.clone()), built)
            },
        )
    }
    .expect("test PTY");
    (fixture, tab_id, pty_id)
}

fn fixture_with_pending_prompt() -> (crate::service::test_fixture::ServiceFixture, String) {
    use crate::multiplexer::state::MultiplexerState;

    let (mut mux, tab_id) = MultiplexerState::new();
    let prompt = pending_prompt();
    let tab = mux.get_tab_mut(&tab_id).expect("tab");
    tab.agent_type = Some("claude".into());
    tab.pending_prompt = Some(prompt.clone());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .prompt_detector
        .lock()
        .hook_detected_scraped(&tab_id, prompt);
    (fixture, tab_id)
}

fn has_input_events(cast: PathBuf) -> bool {
    std::fs::read_to_string(cast)
        .expect("capture file")
        .lines()
        .skip(1)
        .map(serde_json::from_str::<serde_json::Value>)
        .collect::<Result<Vec<_>, _>>()
        .expect("capture events")
        .iter()
        .any(|event| event.get(1).and_then(serde_json::Value::as_str) == Some("i"))
}

#[test]
fn detected_prompt_stays_respondable_without_notification() {
    let screen = std::fs::read_to_string(
        std::path::PathBuf::from(crate::test_support::fixture_manifest_dir()).join(
            "../../../plugins/provider-claude/tests/fixtures/folder-trust/quick-safety-no-first.txt",
        ),
    )
    .expect("Claude trust fixture");
    let (fixture, tab_id, pty_id) = fixture_with_screen(&screen);
    fixture.service.clear_pending_prompt(&tab_id);
    fixture.service.prompt_detector.lock().clear(&tab_id);
    let parsed = fixture
        .service
        .agent_registry
        .parse_interactive_prompt("claude", &screen)
        .expect("classified trust choices");
    let (prompt, kind) = parsed;
    assert_eq!(kind, codeterm_types::pty::PromptKind::DirectoryTrust);
    let decision = fixture
        .service
        .prompt_detector
        .lock()
        .evaluate_pty_output_parsed(
            &tab_id,
            true,
            true,
            Some(crate::agent::prompt::ResolvedPrompt {
                prompt: prompt.clone(),
                explicit: false,
            }),
        );
    assert!(matches!(
        &decision,
        crate::agent::prompt::PromptDecision::NewPrompt { .. }
    ));
    fixture
        .service
        .apply_prompt_decision_with_kind(&decision, Some(&screen), kind, true);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .and_then(|tab| tab.pending_prompt.as_ref()),
        Some(&prompt)
    );
    assert!(fixture.service.notif.lock().list(false).is_empty());

    let identity = codeterm_types::pty::PromptIdentity::new(kind, &prompt);
    let actions = prompt
        .options
        .iter()
        .map(|option| {
            codeterm_notification_core::contract::NotificationAction::RespondPromptOption {
                label: option.label.clone(),
                value: option.value.clone(),
                identity: identity.clone(),
            }
        })
        .collect();
    let existing_id = fixture.seed_prompt_notification(
        "opaque title".into(),
        Some("opaque body".into()),
        Some("warning"),
        Some(actions),
        Some(true),
        crate::service::notification::NotificationOrigin::local_tab(tab_id.clone()),
        crate::service::notification::PushIntent {
            level: Some(crate::notification::push::NotifyLevel::ActionNeeded),
            event_key: Some("existing-prompt-condition".into()),
        },
    );
    assert_eq!(
        fixture.service.respond_prompt(&tab_id, "1"),
        Ok(RespondPromptOutcome::Sent)
    );
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .pending_prompt
        .is_none());
    assert!(fixture
        .service
        .prompt_detector
        .lock()
        .active_prompt(&tab_id)
        .is_none());
    let notifications = fixture.service.notif.lock();
    let existing = notifications
        .notification(&existing_id)
        .expect("preexisting record remains stored");
    assert!(existing.resolved);
    assert!(existing.read);
    assert!(existing.actions.is_none());
    let answer = existing.answer.as_ref().expect("answer slot");
    assert_eq!(answer.answered_via.as_deref(), Some("tab_respond"));
    assert!(answer.delivered);
    assert_eq!(notifications.list(false).len(), 1);
    drop(notifications);
    let _ = fixture.service.pty.lock().kill(&pty_id);
}

#[test]
fn tab_respond_answers_trust_prompt_in_pair_tabs() {
    let screen = std::fs::read_to_string(
        std::path::PathBuf::from(crate::test_support::fixture_manifest_dir()).join(
            "../../../plugins/provider-claude/tests/fixtures/folder-trust/quick-safety-no-first.txt",
        ),
    )
    .expect("Claude trust fixture");
    let (fixture, tab_id, pty_id) = fixture_with_screen(&screen);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).expect("pair Planner tab");
        tab.role = Some(crate::multiplexer::types::AgentRole::Manager);
        tab.role_profile = Some("planner".into());
        tab.team_id = Some("team-pair".into());
        tab.parent_tab_id = Some("orchestrator-tab".into());
        tab.audience = crate::multiplexer::types::TabAudience::Automation;
    }
    let (prompt, kind) = fixture
        .service
        .agent_registry
        .parse_interactive_prompt("claude", &screen)
        .expect("classified trust choices");
    fixture.service.clear_pending_prompt(&tab_id);
    fixture.service.prompt_detector.lock().clear(&tab_id);
    fixture.service.apply_prompt_decision_with_kind(
        &crate::agent::prompt::PromptDecision::NewPrompt {
            tab_id: tab_id.clone(),
            prompt,
        },
        Some(&screen),
        kind,
        true,
    );
    let offered_id = {
        let notifications = fixture.service.notif.lock();
        let offered = notifications.list(false);
        assert_eq!(offered.len(), 1);
        assert_eq!(offered[0].tab_id.as_deref(), Some(tab_id.as_str()));
        assert_eq!(
            offered[0].condition,
            Some(codeterm_notification_core::dedupe::TabCondition::PendingPrompt)
        );
        assert_eq!(
            offered[0].level,
            Some(codeterm_notification_core::contract::NotifyLevel::ActionNeeded)
        );
        assert!(!offered[0].resolved);
        offered[0].id.clone()
    };
    assert_eq!(
        fixture.service.respond_prompt(&tab_id, "1"),
        Ok(RespondPromptOutcome::Sent)
    );
    let notifications = fixture.service.notif.lock();
    let answered = notifications
        .notification(&offered_id)
        .expect("offered trust prompt notice remains stored");
    assert!(answered.resolved);
    assert_eq!(
        answered
            .answer
            .as_ref()
            .and_then(|slot| slot.answered_via.as_deref()),
        Some("tab_respond")
    );
    drop(notifications);
    let _ = fixture.service.pty.lock().kill(&pty_id);
}

#[test]
fn respond_prompt_rejects_invalid_options_before_pty_access() {
    let (fixture, tab_id) = fixture_with_pending_prompt();
    for value in ["3", "two"] {
        assert_eq!(
            fixture.service.respond_prompt(&tab_id, value),
            Ok(RespondPromptOutcome::InvalidOption)
        );
    }
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .pending_prompt
        .is_some());
    assert!(fixture
        .service
        .prompt_detector
        .lock()
        .active_prompt(&tab_id)
        .is_some());
}

#[test]
fn respond_prompt_rejects_multi_select_options_before_pty_access() {
    let (fixture, tab_id) = fixture_with_pending_prompt();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .pending_prompt
        .as_mut()
        .unwrap()
        .multi_select = Some(true);

    assert_eq!(
        fixture.service.respond_prompt(&tab_id, "1"),
        Ok(RespondPromptOutcome::InvalidOption)
    );
}

#[tokio::test]
async fn respond_prompt_reports_not_on_screen_instead_of_ok() {
    let (fixture, tab_id, pty_id) = fixture_with_screen("");
    let capture_path = fixture.temp.path().join("respond-prompt.cast");
    let capture = crate::pty::capture::CaptureRegistry::global();
    capture
        .start(&pty_id, capture_path, 80, 24, 0, Vec::new())
        .expect("capture input writes");

    let result = fixture.service.respond_prompt(&tab_id, "1");
    let cast = capture.stop(&pty_id).expect("capture stopped");
    let _ = fixture.service.pty.lock().kill(&pty_id);
    assert_eq!(result, Ok(RespondPromptOutcome::PromptNotOnScreen));
    assert!(!has_input_events(cast));
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .pending_prompt
        .is_some());
    assert!(fixture
        .service
        .prompt_detector
        .lock()
        .active_prompt(&tab_id)
        .is_some());
}

#[test]
fn respond_prompt_rejects_transcript_menu_after_live_screen_clears() {
    let screen = "opaque-question?\r\n❯ 1. opaque-first\r\n  2. opaque-second\r\nEnter to confirm · Esc to cancel";
    let (fixture, tab_id, pty_id) = fixture_with_screen(screen);
    fixture
        .service
        .screen_state
        .process(&pty_id, b"\x1b[2J\x1b[H");
    let capture = crate::pty::capture::CaptureRegistry::global();
    capture
        .start(
            &pty_id,
            fixture.temp.path().join("stale-menu.cast"),
            80,
            24,
            0,
            Vec::new(),
        )
        .unwrap();
    assert_eq!(
        fixture.service.respond_prompt(&tab_id, "1"),
        Ok(RespondPromptOutcome::PromptNotOnScreen)
    );
    let cast = capture.stop(&pty_id).unwrap();
    let _ = fixture.service.pty.lock().kill(&pty_id);
    assert!(!has_input_events(cast));
}

#[cfg_attr(not(windows), ignore = "requires a desktop runtime")]
#[test]
fn expired_runtime_identity_never_enters_the_legacy_pty_route() {
    let (fixture, tab_id) = fixture_with_pending_prompt();
    let mut prompt = pending_prompt();
    prompt.request_id = Some("[2,\"nonce\",7]".into());
    let identity = codeterm_types::pty::PromptIdentity::new(
        codeterm_types::pty::PromptKind::Structured,
        &prompt,
    );
    assert_eq!(
        fixture
            .service
            .respond_prompt_with_identity(&tab_id, "1", &identity)
            .unwrap(),
        RespondPromptOutcome::StalePrompt
    );
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .pending_prompt
        .is_some());
}

const MENU: &str =
    "opaque-question?\r\n❯ 1. opaque-first\r\n  2. opaque-second\r\nEnter to confirm · Esc to cancel";

fn dispatches(pty_id: &str) -> usize {
    crate::service::output::prompt_step_dispatch_count_for_test(pty_id)
}

fn redetect(
    fixture: &crate::service::test_fixture::ServiceFixture,
    tab_id: &str,
    prompt: PendingPrompt,
) {
    let mut detector = fixture.service.prompt_detector.lock();
    detector.clear(tab_id);
    detector.hook_detected_scraped(tab_id, prompt.clone());
    drop(detector);
    let mut mux = fixture.service.mux.write();
    let tab = mux.get_tab_mut(tab_id).expect("tab");
    tab.pending_prompt = Some(prompt);
    tab.pending_prompt_kind = Some(codeterm_types::pty::PromptKind::Provider);
}

#[test]
fn concurrent_choice_answers_write_once() {
    let (fixture, tab_id, pty_id) = fixture_with_screen(MENU);
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let outcomes = (0..2)
        .map(|_| {
            let (service, tab_id, barrier) =
                (fixture.service.clone(), tab_id.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                service.respond_prompt(&tab_id, "1").unwrap()
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect::<Vec<_>>();
    let _ = fixture.service.pty.lock().kill(&pty_id);
    assert_eq!(
        outcomes
            .iter()
            .filter(|outcome| **outcome == RespondPromptOutcome::Sent)
            .count(),
        1,
        "{outcomes:?}"
    );
    assert_eq!(dispatches(&pty_id), 1);
}

#[test]
fn redetected_prompt_refuses_a_retry_until_the_screen_clears() {
    let (fixture, tab_id, pty_id) = fixture_with_screen(MENU);
    assert_eq!(
        fixture.service.respond_prompt(&tab_id, "1"),
        Ok(RespondPromptOutcome::Sent)
    );
    // The written keys have not changed the screen yet, so the same prompt is detected again.
    redetect(&fixture, &tab_id, pending_prompt());
    assert_eq!(
        fixture.service.respond_prompt(&tab_id, "1"),
        Ok(RespondPromptOutcome::StalePrompt)
    );
    assert_eq!(dispatches(&pty_id), 1);
    // The live screen is seen without the prompt; its return is a new question.
    fixture.service.prompt_detector.lock().clear(&tab_id);
    let _ = fixture
        .service
        .prompt_detector
        .lock()
        .evaluate_pty_output_parsed(&tab_id, true, true, None);
    redetect(&fixture, &tab_id, pending_prompt());
    assert_eq!(
        fixture.service.respond_prompt(&tab_id, "1"),
        Ok(RespondPromptOutcome::Sent)
    );
    let _ = fixture.service.pty.lock().kill(&pty_id);
    assert_eq!(dispatches(&pty_id), 2);
}

#[test]
fn oauth_code_is_written_once_for_the_live_screen() {
    let fixture_screen = std::fs::read_to_string(
        std::path::PathBuf::from(crate::test_support::fixture_manifest_dir())
            .join("../../../plugins/provider-claude/tests/fixtures/first-run/oauth.txt"),
    )
    .expect("Claude OAuth fixture");
    let (fixture, tab_id, pty_id) = fixture_with_screen(&fixture_screen);
    let screen = fixture
        .service
        .screen_state
        .get_screen_text(&pty_id)
        .expect("screen");
    let (prompt, kind) = fixture
        .service
        .agent_registry
        .parse_interactive_prompt("claude", &screen)
        .expect("OAuth prompt");
    let entry = fixture
        .service
        .live_prompt_text_entry(Some("claude"), Some(&screen));
    redetect(&fixture, &tab_id, prompt.clone());
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).expect("tab");
        tab.pending_prompt_kind = Some(kind);
        crate::service::prompt_answer::set_text_entry(tab, entry);
        assert!(tab.pending_prompt_text_entry);
        assert!(tab
            .pending_prompt_link
            .as_deref()
            .is_some_and(|link| link.starts_with("https://claude.ai/oauth/authorize?")));
    }
    let identity = codeterm_types::pty::PromptIdentity::new(kind, &prompt);
    let stale = codeterm_types::pty::PromptIdentity::new(kind, &pending_prompt());
    let service = &fixture.service;
    assert_eq!(
        service.respond_prompt_text(&tab_id, "opaque-code", &stale),
        Ok(RespondPromptOutcome::StalePrompt)
    );
    assert_eq!(
        service.respond_prompt_text(&tab_id, "opaque\ncode", &identity),
        Ok(RespondPromptOutcome::InvalidOption)
    );
    assert_eq!(dispatches(&pty_id), 0);
    assert_eq!(
        service.respond_prompt_text(&tab_id, " opaque-code ", &identity),
        Ok(RespondPromptOutcome::Sent)
    );
    assert_eq!(
        service.respond_prompt_text(&tab_id, " opaque-code ", &identity),
        Ok(RespondPromptOutcome::StalePrompt)
    );
    // A re-mounted field answering the re-detected screen is refused while the code may be landing.
    redetect(&fixture, &tab_id, prompt.clone());
    let entry = service.live_prompt_text_entry(Some("claude"), Some(&screen));
    crate::service::prompt_answer::set_text_entry(
        service.mux.write().get_tab_mut(&tab_id).expect("tab"),
        entry,
    );
    assert_eq!(
        service.respond_prompt_text(&tab_id, " opaque-code ", &identity),
        Ok(RespondPromptOutcome::StalePrompt)
    );
    let _ = service.pty.lock().kill(&pty_id);
    assert_eq!(dispatches(&pty_id), 1);
}
