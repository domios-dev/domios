use super::*;
use crate::agent::status::TabStatus;
use crate::agent::tab_state::{
    DelayedResume, Surface, TabState, TabStateAction, TabStateClassification,
};
use crate::agent::test_provider::MockProvider;
use codeterm_types::pty::{PendingPrompt, PromptOption};

#[test]
fn non_prompt_line_composers_never_consult_display_hook() {
    use crate::agent::offline_state_classifier::{TabVerdict, TimelineState};
    use crate::agent::provider::ComposerCursorPosition;
    let idle = TabVerdict {
        state: TimelineState::Idle,
        subtype: None,
    };
    for position in [
        ComposerCursorPosition::BottomRegion,
        ComposerCursorPosition::VisibleAnywhere,
    ] {
        assert_eq!(
            display_verdict_for_composer(position, idle, || {
                panic!("non-prompt-line display must not consult the provider hook")
            }),
            idle
        );
    }
    let mut calls = 0;
    let verdict = display_verdict_for_composer(ComposerCursorPosition::PromptLine, idle, || {
        calls += 1;
        Some(classification(TabState::Working, 1.0, None))
    });
    assert_eq!(calls, 1);
    assert_eq!(verdict.state, TimelineState::Working);
}

#[test]
fn completed_foreground_with_background_roster_keeps_detector_idle() {
    use crate::agent::classify_input::{ClassifyInputBuilder, ClassifyParts, StatusBarRows};
    use crate::agent::offline_state_classifier::{
        classify_state, StatusElapsedProgress, TabVerdict, TimelineState,
    };
    use crate::agent::{provider::AgentProvider, signal_extractor::Motion};
    let provider = codeterm_plugin::agent_claude::ClaudeProvider;
    let text = include_str!(
        "../../../../../../plugins/provider-claude/tests/fixtures/tab-state/completed-background-shell.txt"
    );
    let rows: Vec<String> = text.lines().map(str::to_string).collect();
    let input = ClassifyInputBuilder::for_rows(StatusBarRows::fixture(provider.status_bar_rows()))
        .build(ClassifyParts {
            picker_question: None,
            screen_lines: &rows,
            tail: text,
            byte_idle_ms: 0,
            semantic_idle_ms: 0,
            motion: Motion::Still,
            cursor_hidden: false,
            composer_ready: true,
            status_elapsed: StatusElapsedProgress::NONE,
        });
    let verdict = classify_state(
        &input,
        TabVerdict {
            state: TimelineState::Working,
            subtype: None,
        },
    );
    let display =
        display_verdict_for_composer(provider.composer_cursor_position(), verdict, || {
            panic!("the provider display hook does not own bottom-region completion")
        });
    assert_eq!(display.state, TimelineState::Idle);
}

#[test]
fn plugin_working_verdict_updates_display_without_action() {
    use crate::agent::offline_state_classifier::{TabVerdict, TimelineState};
    let idle = TabVerdict {
        state: TimelineState::Idle,
        subtype: None,
    };
    let working = classification(TabState::Working, GLOBAL_THRESHOLD, None);
    assert_eq!(
        display_verdict(idle, Some(&working)).state,
        TimelineState::Working
    );
    assert_eq!(display_verdict(idle, None), idle);
    assert_eq!(
        display_verdict(idle, Some(&classification(TabState::Working, 0.79, None))),
        idle
    );
    assert_eq!(
        display_verdict(idle, Some(&classification(TabState::Unknown, 1.0, None))),
        idle
    );
}

#[test]
fn plugin_working_verdict_does_not_hide_structured_question() {
    use crate::agent::offline_state_classifier::{QuestionSubtype, TabVerdict, TimelineState};
    let question = TabVerdict {
        state: TimelineState::Question,
        subtype: Some(QuestionSubtype::Auth),
    };
    assert_eq!(
        display_verdict(
            question,
            Some(&classification(TabState::Working, 1.0, None))
        ),
        question
    );
}

fn classification(
    state: TabState,
    confidence: f32,
    action: Option<TabStateAction>,
) -> TabStateClassification {
    TabStateClassification {
        state,
        confidence,
        data: None,
        action,
    }
}

fn keys_action(keys: &[&str]) -> TabStateAction {
    TabStateAction {
        keys: Some(keys.iter().map(|k| k.to_string()).collect()),
        delayed_resume: None,
        surface: None,
    }
}

fn classified_prompt_fixture(
    screen: &str,
    prompt: PendingPrompt,
) -> (
    crate::service::test_fixture::ServiceFixture,
    std::sync::Arc<crate::service::ServiceContext>,
    String,
    String,
) {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let pty_id = "pty-classified-prompt".to_string();
    mux.link_pty(&tab_id, pty_id.clone());
    mux.get_tab_mut(&tab_id).expect("tab").agent_type = Some("structural-fixture".into());
    let provider = MockProvider::new("structural-fixture")
        .with_tab_state(classification(
            TabState::ClarifyingQuestion,
            1.0,
            Some(keys_action(&["enter"])),
        ))
        .with_parsed_prompt(prompt);
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
    fixture
        .service
        .screen_state
        .process(&pty_id, screen.as_bytes());
    let service = std::sync::Arc::new(fixture.service.clone());
    (fixture, service, tab_id, pty_id)
}

fn assert_pending_prompt_without_owner_notice(
    fixture: &crate::service::test_fixture::ServiceFixture,
    tab_id: &str,
    prompt: &PendingPrompt,
    kind: codeterm_types::pty::PromptKind,
) {
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(tab_id).expect("tab remains available");
    assert_eq!(tab.pending_prompt.as_ref(), Some(prompt));
    assert_eq!(tab.pending_prompt_kind, Some(kind));
    drop(mux);
    assert!(fixture.service.notif.lock().list(false).is_empty());
}

fn reactor_test_prompt() -> PendingPrompt {
    PendingPrompt {
        request_id: None,
        question: "opaque question token?".into(),
        options: vec![
            PromptOption {
                label: "opaque option alpha".into(),
                value: "1".into(),
            },
            PromptOption {
                label: "opaque option beta".into(),
                value: "2".into(),
            },
        ],
        sections: None,
        multi_select: Some(false),
        submit_available: Some(false),
        selected_values: None,
    }
}

#[test]
fn surface_only_first_run_prompt_reaches_chat_without_a_key_footer() {
    let prompt = reactor_test_prompt();
    let screen = "opaque question token?\n❯ opaque option alpha\n  opaque option beta\n╌╌╌╌╌";
    let (fixture, service, tab_id, _) = classified_prompt_fixture(screen, prompt.clone());
    assert!(!has_structural_prompt_evidence(screen, &prompt));
    for state in [TabState::ClarifyingQuestion, TabState::WaitingOnAuth] {
        let verdict = classification(
            state,
            1.0,
            Some(TabStateAction {
                keys: None,
                delayed_resume: None,
                surface: Some(Surface {
                    kind: "opaque".into(),
                    payload: serde_json::Value::Null,
                }),
            }),
        );
        assert!(route_classified_prompt(
            &service,
            &tab_id,
            "structural-fixture",
            screen,
            Some(&verdict),
            true,
            true
        ));
        assert_pending_prompt_without_owner_notice(
            &fixture,
            &tab_id,
            &prompt,
            codeterm_types::pty::PromptKind::Provider,
        );
    }
}

#[test]
fn classified_unknown_first_run_question_publishes_terminal_fallback() {
    let prompt = reactor_test_prompt();
    let screen = "opaque unparsed prompt";
    let (fixture, service, tab_id, _) = classified_prompt_fixture(screen, prompt);
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new("unknown-fixture").with_tab_state(classification(
            TabState::ClarifyingQuestion,
            1.0,
            None,
        )),
    ));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_type = Some("unknown-fixture".into());
    assert!(route_classified_prompt(
        &service,
        &tab_id,
        "unknown-fixture",
        screen,
        Some(&classification(TabState::ClarifyingQuestion, 1.0, None)),
        true,
        true
    ));
    let pending = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .pending_prompt
        .clone()
        .unwrap();
    assert!(pending.options.is_empty());
    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &pending,
        codeterm_types::pty::PromptKind::Provider,
    );
}

#[test]
fn delivered_goal_text_is_not_stored_as_a_pending_prompt() {
    let mut prompt = reactor_test_prompt();
    prompt.selected_values = Some(vec!["1".into()]);
    let screen = include_str!("fixtures/codex_transcript_with_composer.txt");
    let (fixture, service, tab_id, pty_id) = classified_prompt_fixture(screen, prompt);

    react(&service, &pty_id, TabStatus::Waiting);

    assert!(fixture.service.notif.lock().list(false).is_empty());
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pending_prompt.as_ref())
        .is_none());
}

#[test]
fn state_reactor_stores_a_detected_prompt_without_notification() {
    let prompt = reactor_test_prompt();
    let screen = "opaque question token?\n❯ 1. opaque option alpha\n  2. opaque option beta\nEnter to confirm";
    let (fixture, service, tab_id, pty_id) = classified_prompt_fixture(screen, prompt.clone());

    react(&service, &pty_id, TabStatus::Waiting);

    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &prompt,
        codeterm_types::pty::PromptKind::Provider,
    );
}

#[test]
fn classified_terminal_dialogs_are_stored_without_notifications() {
    let dialogs = [
        (
            include_str!("../../../../../../plugins/provider-codex/tests/fixtures/directory-trust/trust-folder-access-0.157.1.txt"),
            ["Trust and continue", "Quit"],
        ),
        (
            include_str!("../../../../../../plugins/provider-codex/tests/fixtures/directory-trust/approval-paragraph.txt"),
            ["Yes, apply", "No, cancel"],
        ),
    ];

    for (screen, labels) in dialogs {
        let mut prompt = reactor_test_prompt();
        for (option, label) in prompt.options.iter_mut().zip(labels) {
            option.label = label.into();
        }
        let (fixture, service, tab_id, pty_id) = classified_prompt_fixture(screen, prompt.clone());

        react(&service, &pty_id, TabStatus::Waiting);

        assert_pending_prompt_without_owner_notice(
            &fixture,
            &tab_id,
            &prompt,
            codeterm_types::pty::PromptKind::Provider,
        );
    }
}

#[test]
fn another_tabs_pending_prompt_does_not_qualify_for_this_tab() {
    let prompt = reactor_test_prompt();
    let screen = "goal question token?\n1) opaque option alpha\n2) opaque option beta\n›";
    let (fixture, service, tab_id, pty_id) = classified_prompt_fixture(screen, prompt.clone());
    let other_tab_id = fixture.service.mux.write().create_tab_record();
    {
        let mut mux = fixture.service.mux.write();
        let other_tab = mux.get_tab_mut(&other_tab_id).expect("other tab");
        other_tab.pending_prompt = Some(prompt);
        other_tab.pending_prompt_kind = Some(codeterm_types::pty::PromptKind::Provider);
    }

    react(&service, &pty_id, TabStatus::Waiting);

    assert!(fixture.service.notif.lock().list(false).is_empty());
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pending_prompt.as_ref())
        .is_none());
}

#[test]
fn does_not_fire_while_working() {
    // Gate: even a confident, actionable verdict is ignored while streaming.
    let c = classification(
        TabState::UpdatePrompt,
        0.99,
        Some(keys_action(&["down", "enter"])),
    );
    assert_eq!(
        decide(TabStatus::Working, Some(&c)),
        ReactorDecision::Ignore
    );
}

#[test]
fn does_not_fire_when_dead() {
    let c = classification(TabState::UpdatePrompt, 0.99, Some(keys_action(&["enter"])));
    assert_eq!(decide(TabStatus::Dead, Some(&c)), ReactorDecision::Ignore);
}

#[test]
fn confidence_below_threshold_yields_no_action() {
    let c = classification(
        TabState::UpdatePrompt,
        GLOBAL_THRESHOLD - 0.01,
        Some(keys_action(&["down", "enter"])),
    );
    assert_eq!(decide(TabStatus::Idle, Some(&c)), ReactorDecision::Ignore);
}

#[test]
fn no_classification_yields_no_action() {
    assert_eq!(decide(TabStatus::Idle, None), ReactorDecision::Ignore);
    assert_eq!(decide(TabStatus::Waiting, None), ReactorDecision::Ignore);
}

#[test]
fn waiting_on_auth_is_never_auto_acted_surface_only() {
    // press a key — it surfaces only.
    let surface = Surface {
        kind: "auth".to_string(),
        payload: serde_json::json!({ "msg": "paste your token" }),
    };
    let action = TabStateAction {
        keys: Some(vec!["enter".to_string()]),
        delayed_resume: None,
        surface: Some(surface.clone()),
    };
    let c = classification(TabState::WaitingOnAuth, 0.99, Some(action));
    assert_eq!(
        decide(TabStatus::Idle, Some(&c)),
        ReactorDecision::Surface(Some(surface))
    );
}

#[test]
fn waiting_on_auth_with_no_surface_still_surfaces() {
    let action = keys_action(&["enter"]);
    let c = classification(TabState::WaitingOnAuth, 1.0, Some(action));
    assert_eq!(
        decide(TabStatus::Waiting, Some(&c)),
        ReactorDecision::Surface(None)
    );
}

#[test]
fn rate_limit_in_prompt_chain_never_auto_acts() {
    let c = classification(
        TabState::RateLimited,
        1.0,
        Some(TabStateAction {
            keys: Some(vec!["down".into(), "enter".into()]),
            delayed_resume: Some(DelayedResume {
                at: "2026-06-19T16:20:00+03:00".into(),
                text: "continue your work".into(),
                then_keys: Some(vec!["enter".into()]),
            }),
            surface: Some(Surface {
                kind: "rate_limit".to_string(),
                payload: serde_json::json!({ "reason": "quota" }),
            }),
        }),
    );
    assert_eq!(
        decide_prompt_chain(TabStatus::Waiting, &c),
        ReactorDecision::Ignore
    );
}

#[test]
fn high_confidence_keys_action_is_executed() {
    let action = keys_action(&["down", "enter"]);
    let c = classification(TabState::IdleStuck, GLOBAL_THRESHOLD, Some(action.clone()));
    assert_eq!(
        decide(TabStatus::Idle, Some(&c)),
        ReactorDecision::Act(action)
    );
}

#[test]
fn high_confidence_action_with_keys_dispatches_key_injection_bytes() {
    // `send --actions` path injects: arrow-down then carriage return.
    let action = keys_action(&["down", "enter"]);
    let ReactorDecision::Act(decided) = decide(
        TabStatus::Waiting,
        Some(&classification(TabState::IdleStuck, 0.95, Some(action))),
    ) else {
        panic!("expected Act decision");
    };
    let writes = action_to_writes(&decided);
    assert_eq!(writes, vec![b"\x1b[B".to_vec(), b"\r".to_vec()]);
}

#[test]
fn action_with_no_keys_produces_no_writes() {
    let action = TabStateAction {
        keys: None,
        delayed_resume: Some(DelayedResume {
            at: "2026-06-19T16:20:00+03:00".to_string(),
            text: "continue your work".to_string(),
            then_keys: None,
        }),
        surface: None,
    };
    assert!(action_to_writes(&action).is_empty());
}

#[test]
fn unknown_keys_are_skipped_not_injected() {
    let action = keys_action(&["down", "frobnicate", "enter"]);
    let writes = action_to_writes(&action);
    assert_eq!(writes, vec![b"\x1b[B".to_vec(), b"\r".to_vec()]);
}

#[test]
fn update_prompt_classification_is_a_manual_prompt_guard() {
    let prompt = classification(TabState::UpdatePrompt, GLOBAL_THRESHOLD, None);
    let weak = classification(TabState::UpdatePrompt, GLOBAL_THRESHOLD - 0.01, None);
    let working = classification(TabState::Working, 1.0, None);
    assert!(is_manual_update_prompt(Some(&prompt)));
    assert!(!is_manual_update_prompt(Some(&weak)));
    assert!(!is_manual_update_prompt(Some(&working)));
    assert!(!is_manual_update_prompt(None));
}

#[test]
fn update_prompt_without_an_explicit_update_action_is_never_acted() {
    let prompt = classification(TabState::UpdatePrompt, 1.0, None);
    assert_eq!(
        decide(TabStatus::Idle, Some(&prompt)),
        ReactorDecision::Ignore
    );
    let keyed = classification(TabState::UpdatePrompt, 1.0, Some(keys_action(&["enter"])));
    assert_eq!(
        decide(TabStatus::Idle, Some(&keyed)),
        ReactorDecision::Ignore
    );
}

#[test]
fn rfc3339_reset_time_parses_to_epoch_ms() {
    // The +03:00 offset is honored: same instant as 13:20:00 UTC.
    let ms = parse_iso_to_ms("2026-06-19T16:20:00+03:00").expect("parse");
    let expected = chrono::DateTime::parse_from_rfc3339("2026-06-19T13:20:00Z")
        .unwrap()
        .timestamp_millis() as u64;
    assert_eq!(ms, expected);
}

#[test]
fn garbage_reset_time_is_rejected() {
    assert_eq!(parse_iso_to_ms("4:20pm (Europe/Riga)"), None);
}

#[test]
fn live_codex_trust_frame_becomes_pending_prompt_through_state_reactor() {
    let fixture_path = std::path::PathBuf::from(crate::test_support::fixture_manifest_dir())
        .join("../../../plugins/provider-codex/tests/fixtures/directory-trust/trust-frame-full-screen-trailing-blank-rows.txt");
    let screen = std::fs::read_to_string(fixture_path).expect("captured Codex folder trust frame");
    let options = screen
        .lines()
        .filter_map(|line| {
            let row = line
                .trim()
                .strip_prefix('›')
                .unwrap_or(line.trim())
                .trim_start();
            let digits = row.chars().take_while(char::is_ascii_digit).count();
            let value = row.get(..digits)?.parse::<usize>().ok()?;
            let label = row
                .get(digits..)?
                .trim_start()
                .strip_prefix('.')?
                .trim_start();
            (!label.is_empty()).then(|| PromptOption {
                label: label.to_string(),
                value: value.to_string(),
            })
        })
        .collect::<Vec<_>>();
    assert_eq!(
        options.len(),
        2,
        "the live frame exposes both trust choices"
    );
    assert_eq!(
        options
            .iter()
            .map(|option| option.value.as_str())
            .collect::<Vec<_>>(),
        vec!["1", "2"]
    );
    let prompt = PendingPrompt {
        request_id: None,
        question: "folder access choice".into(),
        options,
        sections: None,
        multi_select: Some(false),
        submit_available: Some(false),
        selected_values: Some(vec!["1".into()]),
    };
    let generic_prompt = PendingPrompt {
        question: "wrapped screen tail question".into(),
        ..prompt.clone()
    };
    let provider = MockProvider::with_directory_trust_response(
        "trust-fixture",
        codeterm_plugin::provider::DirectoryTrustPromptResponse::Hold,
    )
    .with_tab_state(TabStateClassification {
        state: TabState::ClarifyingQuestion,
        confidence: 1.0,
        data: None,
        action: Some(TabStateAction {
            keys: None,
            delayed_resume: None,
            surface: Some(Surface {
                kind: "clarifying_question".into(),
                payload: serde_json::json!({"questions": ["folder access choice"]}),
            }),
        }),
    })
    .with_parsed_prompt(generic_prompt.clone())
    .with_directory_trust_prompt(prompt.clone());
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let pty_id = "pty-live-trust-frame";
    mux.link_pty(&tab_id, pty_id.into());
    let tab = mux.get_tab_mut(&tab_id).expect("tab");
    tab.agent_type = Some("trust-fixture".into());
    tab.cwd = Some("C:\\Users\\dev\\workspace".into());
    tab.auto_approve = true;
    tab.permission_auto_confirm = true;

    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
    fixture
        .service
        .screen_state
        .process(pty_id, screen.as_bytes());
    let service = std::sync::Arc::new(fixture.service.clone());

    react(&service, pty_id, TabStatus::Waiting);

    let pending = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pending_prompt.clone())
        .expect("the state reactor routes provider choices into tab prompt state");
    assert_eq!(pending, prompt);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .and_then(|tab| tab.pending_prompt_kind),
        Some(codeterm_types::pty::PromptKind::DirectoryTrust)
    );

    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &prompt,
        codeterm_types::pty::PromptKind::DirectoryTrust,
    );

    react(&service, pty_id, TabStatus::Waiting);
    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &prompt,
        codeterm_types::pty::PromptKind::DirectoryTrust,
    );
    let mut wrapped_prompt = prompt.clone();
    wrapped_prompt.question = "wrapped screen tail question".into();
    fixture.service.apply_prompt_decision_with_kind(
        &crate::agent::prompt::PromptDecision::NewPrompt {
            tab_id: tab_id.clone(),
            prompt: wrapped_prompt.clone(),
        },
        Some(&screen),
        codeterm_types::pty::PromptKind::DirectoryTrust,
        true,
    );
    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &wrapped_prompt,
        codeterm_types::pty::PromptKind::DirectoryTrust,
    );
    let mut selected_prompt = prompt.clone();
    selected_prompt.selected_values = Some(vec!["2".into()]);
    fixture.service.apply_prompt_decision_with_kind(
        &crate::agent::prompt::PromptDecision::PromptUpdated {
            tab_id: tab_id.clone(),
            prompt: selected_prompt.clone(),
        },
        Some(&screen),
        codeterm_types::pty::PromptKind::DirectoryTrust,
        true,
    );
    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &selected_prompt,
        codeterm_types::pty::PromptKind::DirectoryTrust,
    );

    let mut next_prompt = prompt.clone();
    next_prompt.question = "next folder access choice".into();
    fixture.service.prompt_detector.lock().clear(&tab_id);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .expect("tab")
        .pending_prompt = None;
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .expect("tab")
        .pending_prompt_kind = None;
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::with_directory_trust_response(
            "trust-fixture",
            codeterm_plugin::provider::DirectoryTrustPromptResponse::Hold,
        )
        .with_tab_state(TabStateClassification {
            state: TabState::ClarifyingQuestion,
            confidence: 1.0,
            data: None,
            action: Some(TabStateAction {
                keys: None,
                delayed_resume: None,
                surface: Some(Surface {
                    kind: "clarifying_question".into(),
                    payload: serde_json::json!({"questions": [next_prompt.question.clone()]}),
                }),
            }),
        })
        .with_parsed_prompt(generic_prompt)
        .with_directory_trust_prompt(next_prompt.clone()),
    ));
    react(&service, pty_id, TabStatus::Waiting);
    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &next_prompt,
        codeterm_types::pty::PromptKind::DirectoryTrust,
    );
}

#[test]
fn live_codex_command_approval_frame_becomes_pending_prompt_through_reactor_and_output() {
    let fixture_path = std::path::PathBuf::from(crate::test_support::fixture_manifest_dir()).join(
        "../../../plugins/provider-codex/tests/fixtures/command-approval/command-approval-0.157.1.txt",
    );
    let screen =
        std::fs::read_to_string(fixture_path).expect("captured Codex command approval frame");
    let options = screen
        .lines()
        .filter_map(|line| {
            let row = line
                .trim()
                .strip_prefix('›')
                .unwrap_or(line.trim())
                .trim_start();
            let digits = row.chars().take_while(char::is_ascii_digit).count();
            let value = row.get(..digits)?.parse::<usize>().ok()?;
            let label = row
                .get(digits..)?
                .trim_start()
                .strip_prefix('.')?
                .trim_start();
            (!label.is_empty()).then(|| PromptOption {
                label: label.to_string(),
                value: value.to_string(),
            })
        })
        .collect::<Vec<_>>();
    assert_eq!(options.len(), 3);
    let prompt = PendingPrompt {
        request_id: None,
        question: "captured command approval".into(),
        options,
        sections: None,
        multi_select: Some(false),
        submit_available: Some(false),
        selected_values: Some(vec!["1".into()]),
    };
    let provider = MockProvider::new("command-approval-fixture")
        .with_tab_state(classification(
            TabState::ClarifyingQuestion,
            1.0,
            Some(keys_action(&["enter"])),
        ))
        .with_parsed_prompt(prompt.clone());
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let pty_id = "pty-live-command-approval-frame";
    mux.link_pty(&tab_id, pty_id.into());
    let tab = mux.get_tab_mut(&tab_id).expect("tab");
    tab.agent_type = Some("command-approval-fixture".into());
    tab.pty_id = Some(pty_id.into());
    tab.auto_approve = false;
    tab.permission_auto_confirm = false;

    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
    fixture
        .service
        .screen_state
        .process(pty_id, screen.as_bytes());
    let service = std::sync::Arc::new(fixture.service.clone());

    react(&service, pty_id, TabStatus::Waiting);

    let pending = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pending_prompt.clone())
        .expect("the reactor routes the three command choices into tab prompt state");
    assert_eq!(
        pending
            .options
            .iter()
            .map(|option| option.value.as_str())
            .collect::<Vec<_>>(),
        vec!["1", "2", "3"]
    );
    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &prompt,
        codeterm_types::pty::PromptKind::Provider,
    );

    let mut output_prompt = prompt.clone();
    output_prompt.question = "wrapped command detail from output".into();
    fixture.service.apply_prompt_decision_with_kind(
        &crate::agent::prompt::PromptDecision::PromptUpdated {
            tab_id: tab_id.clone(),
            prompt: output_prompt.clone(),
        },
        Some(&screen),
        codeterm_types::pty::PromptKind::Provider,
        false,
    );
    assert_pending_prompt_without_owner_notice(
        &fixture,
        &tab_id,
        &output_prompt,
        codeterm_types::pty::PromptKind::Provider,
    );
}

#[test]
fn live_command_approval_frame_reaches_existing_auto_approve_output_path() {
    let fixture_path = std::path::PathBuf::from(crate::test_support::fixture_manifest_dir()).join(
        "../../../plugins/provider-codex/tests/fixtures/command-approval/command-approval-0.157.1.txt",
    );
    let screen =
        std::fs::read_to_string(fixture_path).expect("captured Codex command approval frame");
    let prompt = PendingPrompt {
        request_id: None,
        question: "opaque command approval".into(),
        options: vec![
            PromptOption {
                label: "Yes, proceed".into(),
                value: "1".into(),
            },
            PromptOption {
                label: "Yes, remember this".into(),
                value: "2".into(),
            },
            PromptOption {
                label: "No".into(),
                value: "3".into(),
            },
        ],
        sections: None,
        multi_select: Some(false),
        submit_available: Some(false),
        selected_values: Some(vec!["1".into()]),
    };
    let provider = MockProvider::new("command-approval-fixture")
        .with_tab_state(classification(
            TabState::ClarifyingQuestion,
            1.0,
            Some(keys_action(&["enter"])),
        ))
        .with_parsed_prompt(prompt.clone());
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let pty_id = "pty-command-approval-auto-approve";
    mux.link_pty(&tab_id, pty_id.into());
    let tab = mux.get_tab_mut(&tab_id).expect("tab");
    tab.agent_type = Some("command-approval-fixture".into());
    tab.pty_id = Some(pty_id.into());
    tab.agent_session_id = Some("authenticated-session".into());
    tab.session_binding_nonce = Some("current-nonce".into());
    tab.reported_session_binding_nonce = Some("current-nonce".into());
    tab.auto_approve = true;
    assert!(tab.launch_session_authenticated());

    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
    fixture
        .service
        .screen_state
        .process(pty_id, screen.as_bytes());
    let service = std::sync::Arc::new(fixture.service.clone());

    react(&service, pty_id, TabStatus::Waiting);
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pending_prompt.as_ref())
        .is_none());

    let decision = fixture
        .service
        .prompt_detector
        .lock()
        .evaluate_pty_output_parsed(
            &tab_id,
            true,
            true,
            Some(crate::agent::prompt::ResolvedPrompt {
                prompt,
                explicit: false,
            }),
        );
    assert!(matches!(
        &decision,
        crate::agent::prompt::PromptDecision::NewPrompt { .. }
    ));
    fixture.service.apply_prompt_decision_with_kind(
        &decision,
        Some(&screen),
        codeterm_types::pty::PromptKind::Provider,
        false,
    );

    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pending_prompt.as_ref())
        .is_none());
    assert!(fixture.service.notif.lock().list(false).is_empty());
}

#[test]
fn auto_approve_output_handles_permission_prompt_after_reactor_classification() {
    let prompt = PendingPrompt {
        request_id: None,
        question: "Allow this command?".into(),
        options: vec![
            PromptOption {
                label: "Yes, allow once".into(),
                value: "yes".into(),
            },
            PromptOption {
                label: "No".into(),
                value: "no".into(),
            },
        ],
        sections: None,
        multi_select: Some(false),
        submit_available: Some(false),
        selected_values: None,
    };
    let provider = MockProvider::new("permission-fixture")
        .with_tab_state(classification(
            TabState::ClarifyingQuestion,
            1.0,
            Some(keys_action(&["enter"])),
        ))
        .with_parsed_prompt(prompt.clone());
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let pty_id = "pty-auto-approve-output-path";
    mux.link_pty(&tab_id, pty_id.into());
    let tab = mux.get_tab_mut(&tab_id).expect("tab");
    tab.agent_type = Some("permission-fixture".into());
    tab.pty_id = Some(pty_id.into());
    tab.agent_session_id = Some("authenticated-session".into());
    tab.session_binding_nonce = Some("current-nonce".into());
    tab.reported_session_binding_nonce = Some("current-nonce".into());
    tab.auto_approve = true;
    assert!(tab.launch_session_authenticated());

    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
    fixture
        .service
        .screen_state
        .process(pty_id, b"Allow this command?\n1. Yes, allow once\n2. No\n");
    let service = std::sync::Arc::new(fixture.service.clone());

    react(&service, pty_id, TabStatus::Waiting);

    assert!(
        fixture
            .service
            .prompt_detector
            .lock()
            .active_prompt(&tab_id)
            .is_none(),
        "the reactor leaves this auto-approve prompt to the output path"
    );
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pending_prompt.as_ref())
        .is_none());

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
    fixture.service.apply_prompt_decision_with_screen(
        &decision,
        Some("Allow this command?\n1. Yes, allow once\n2. No\n"),
        false,
        false,
    );

    assert!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .and_then(|tab| tab.pending_prompt.as_ref())
            .is_none(),
        "the output path auto-approves instead of being starved by reactor state"
    );
    assert!(
        fixture
            .service
            .prompt_detector
            .lock()
            .active_prompt(&tab_id)
            .is_none(),
        "the handled prompt leaves active detection after output approval"
    );
}

#[test]
fn transcript_numbered_lines_with_composer_below_are_not_a_dialog() {
    let prompt = PendingPrompt {
        options: vec![
            PromptOption {
                label: "opaque step one".into(),
                value: "1".into(),
            },
            PromptOption {
                label: "opaque step two".into(),
                value: "2".into(),
            },
        ],
        ..reactor_test_prompt()
    };
    let transcript = "› opaque request, answer briefly:
  1) opaque step one
  2) opaque step two

• 1. 0
  2. 0

› opaque composer placeholder";
    assert!(prompt_is_composer_text(transcript, &prompt));
    let dialog = "opaque question token?

› 1) opaque step one
  2) opaque step two

Press enter to confirm";
    assert!(!prompt_is_composer_text(dialog, &prompt));
    let unsubmitted = PendingPrompt {
        question: "› opaque request, answer briefly:".into(),
        ..prompt.clone()
    };
    let composer = "› opaque request, answer briefly:
  1) opaque step one
  2) opaque step two";
    assert!(prompt_is_composer_text(composer, &unsubmitted));
    let second_turn = "› opaque request, answer briefly:
  1) opaque step one
  2) opaque step two

• 1. 0
  2. 0

› opaque request, answer briefly:
  1) opaque step one
  2) opaque step two";
    let fallback = PendingPrompt {
        question: "Choose an option".into(),
        ..prompt.clone()
    };
    assert!(prompt_is_composer_text(second_turn, &fallback));
}

#[test]
fn numbered_terminal_choice_requires_contiguous_visible_options_and_key_bindings() {
    let prompt = reactor_test_prompt();
    let screen = "Opaque heading\n› 1. opaque option alpha\n  2. opaque option beta\nenter accept · esc dismiss";
    assert!(has_numbered_terminal_choice(screen, &prompt));
    for input in [
        screen.replace("2. opaque", "4. opaque"),
        screen.replace("enter accept · esc dismiss", "accept · dismiss"),
        screen.replace("enter accept · esc dismiss", "enter accept"),
        format!("{screen}\n› composer"),
    ] {
        assert!(!has_numbered_terminal_choice(&input, &prompt));
    }
    let mut noncontiguous = prompt.clone();
    noncontiguous.options[1].value = "4".into();
    assert!(!has_numbered_terminal_choice(
        &screen.replace("2. opaque", "4. opaque"),
        &noncontiguous
    ));
}

#[test]
fn captured_picker_reactor_surfaces_all_choices_with_auto_confirm_enabled() {
    use crate::agent::provider::AgentProvider;
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    let manifest: PluginManifest = serde_json::from_str(include_str!(
        "../../../../../../plugins/provider-codex/plugin.json"
    ))
    .unwrap();
    let vm = PluginVm::from_source(
        "capture",
        include_str!("../../../../../../plugins/provider-codex/plugin.js").into(),
    )
    .unwrap();
    let provider = JsProvider::new(manifest, std::sync::Arc::new(vm));
    let screen = include_str!("../../../../../../plugins/provider-codex/tests/fixtures/tab-state/live-model-picker-msg07-result.txt");
    let prompt = provider
        .parse_prompt(screen)
        .expect("captured seven-choice picker");
    for (auto_approve, permission_auto_confirm) in [(true, false), (false, true), (true, true)] {
        let (fixture, service, tab_id, _) = classified_prompt_fixture(screen, prompt.clone());
        {
            let mut mux = fixture.service.mux.write();
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.auto_approve = auto_approve;
            tab.permission_auto_confirm = permission_auto_confirm;
        }
        assert!(route_classified_prompt(
            &service,
            &tab_id,
            "structural-fixture",
            screen,
            Some(&classification(TabState::ClarifyingQuestion, 1.0, None)),
            auto_approve,
            permission_auto_confirm
        ));
        assert_pending_prompt_without_owner_notice(
            &fixture,
            &tab_id,
            &prompt,
            codeterm_types::pty::PromptKind::Provider,
        );
    }
}
