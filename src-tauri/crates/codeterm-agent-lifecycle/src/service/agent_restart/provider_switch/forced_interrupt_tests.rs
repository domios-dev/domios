use super::input::ProviderSwitchInputExt;
use super::roundtrip_tests::StoredRuntimeProvider;
use super::*;
use crate::agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker};
use crate::multiplexer::state::MultiplexerState;
use crate::service::agent_runtime::engine::SwitchRetirementOutcome;
use crate::service::messenger::switch_handoff::SwitchSourceAuthority;
use crate::service::tab_chat::session_segments;
use crate::service::test_fixture::ServiceFixture;

fn write_stored_messages(cwd: &std::path::Path, session_id: &str, messages: serde_json::Value) {
    let path = cwd.join(format!("{session_id}.runtime"));
    let line = serde_json::json!({
        "session": session_id,
        "messages": messages,
    });
    std::fs::write(path, format!("{line}\n")).unwrap();
}

fn bind_active_runtime_tab(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &str,
    session_id: &str,
    nonce: &str,
) {
    let mut mux = svc.mux.write();
    let tab = mux.get_tab_mut(tab_id).unwrap();
    tab.agent_type = Some(provider.into());
    tab.agent_session_id = Some(session_id.into());
    tab.session_binding_nonce = Some(nonce.into());
    tab.reported_session_binding_nonce = Some(nonce.into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: provider.into(),
        session_id: session_id.into(),
    };
}

fn framed_handoff(body: &str) -> crate::service::messenger::AgentInput {
    let message = format!("<domios from=\"system\" context=\"provider-handoff\">{body}</domios>");
    prepare_handoff(&message).unwrap()
}

fn handoff_body(input: &crate::service::messenger::AgentInput) -> String {
    input.text().into_owned()
}

#[test]
fn forced_switch_keeps_flushed_partial_row_once_and_marks_handoff_interrupted() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let source_provider = format!("stored-src-{}", uuid::Uuid::new_v4());
    let target_provider = format!("stored-dst-{}", uuid::Uuid::new_v4());
    let source_session = "src-session-flushed";
    let partial_text = "Partial answer flushed to provider file after interrupt.";
    write_stored_messages(
        cwd.path(),
        source_session,
        serde_json::json!([
            {
                "id": "u-1",
                "type": "user",
                "content": "Explain the architecture",
                "runtimeSourceItemId": "u-1"
            },
            {
                "id": "a-1",
                "type": "assistant",
                "content": partial_text,
                "runtimeSourceItemId": "a-1"
            }
        ]),
    );
    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd_str);
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&source_provider)));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&target_provider)));

    bind_active_runtime_tab(
        &fixture.service,
        &tab_id,
        &source_provider,
        source_session,
        "n-1",
    );
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let auth = SwitchSourceAuthority::admitted(&before);
    fixture
        .service
        .finish_provider_switch_source_exit(&auth, false)
        .unwrap();
    let pad = fixture.service.ensure_agent_pad(&tab_id).unwrap();
    let pre_stop_archive = pad.write_inbox_body(b"[]").unwrap();

    let (handoff, updated_archive) = finalize_retired_source_handoff_with_outcome(
        &fixture.service,
        &before,
        &auth,
        &target_provider,
        None,
        pre_stop_archive,
        &[],
        SwitchHandoffMode::Fresh(framed_handoff("pre-stop-stale")),
        SwitchRetirementOutcome {
            fallback_mirror: None,
            interrupted_turn: true,
            shown_user_row: Some(ChatMsg {
                id: "u-1".into(),
                seq: 0,
                kind: "user".into(),
                content: "Explain the architecture".into(),
                ..Default::default()
            }),
            shown_assistant_rows: vec![ChatMsg {
                id: "a-1".into(),
                seq: 1,
                kind: "assistant".into(),
                content: "Partial answer flushed to provider file".into(),
                ..Default::default()
            }],
        },
    )
    .expect("forced switch with flushed partial row must succeed");

    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    assert_eq!(archives.len(), 1);
    assert!(
        archives[0].cut_off_answer.is_none(),
        "flushed partial row must not trigger a cut-off notice"
    );

    let archived_rows = session_segments::archived_session_messages(&fixture.service, &archives[0]);
    assert_eq!(
        archived_rows
            .iter()
            .filter(|row| row.content == partial_text)
            .count(),
        1
    );
    assert!(!archived_rows
        .iter()
        .any(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff")));

    let text = handoff_body(&handoff);
    assert_eq!(
        text.matches(partial_text).count(),
        1,
        "partial answer must appear exactly once in handoff: {text}"
    );
    assert!(
        text.contains("[Interrupted before completion]"),
        "handoff must mark partial answer as interrupted: {text}"
    );
    assert!(
        text.contains("interrupted mid-turn before the switch"),
        "handoff instructions must note the mid-turn interrupt: {text}"
    );

    let stored_inbox = fixture
        .service
        .provider_switch_history(&tab_id, &updated_archive.display().to_string())
        .unwrap();
    assert_eq!(
        stored_inbox
            .iter()
            .filter(|row| row.content == partial_text)
            .count(),
        1
    );
}

#[test]
fn forced_switch_missing_shown_row_emits_cutoff_notice_and_preserves_partial_in_handoff() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let provider_a = format!("stored-a-cut-{}", uuid::Uuid::new_v4());
    let provider_b = format!("stored-b-cut-{}", uuid::Uuid::new_v4());
    let session_a = "session-a-base";
    let session_b = "session-b-cutoff";
    let shown_partial = "Five hundred characters streamed live before provider ignored interrupt.";
    write_stored_messages(
        cwd.path(),
        session_a,
        serde_json::json!([
            { "id": "a-u1", "type": "user", "content": "start on a", "runtimeSourceItemId": "a-u1" },
            { "id": "a-a1", "type": "assistant", "content": "reply from a", "runtimeSourceItemId": "a-a1" }
        ]),
    );
    // Provider B only persisted the user turn, omitting the shown assistant partial row.
    write_stored_messages(
        cwd.path(),
        session_b,
        serde_json::json!([
            { "id": "b-u1", "type": "user", "content": "continue on b", "runtimeSourceItemId": "b-u1" }
        ]),
    );

    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd_str);
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&provider_a)));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&provider_b)));

    // Phase 1: archive provider A cleanly.
    bind_active_runtime_tab(&fixture.service, &tab_id, &provider_a, session_a, "n-a1");
    let snap_a = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let auth_a = SwitchSourceAuthority::admitted(&snap_a);
    fixture
        .service
        .finish_provider_switch_source_exit(&auth_a, false)
        .unwrap();
    finalize_retired_source_handoff(
        &fixture.service,
        &snap_a,
        &auth_a,
        &provider_b,
        None,
        std::path::Path::new("archive-a"),
        SwitchHandoffMode::Fresh(framed_handoff("a-to-b")),
        None,
    )
    .unwrap();
    let target_a = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives[0]
        .clone();

    // Phase 2: forced switch back from B to A while B omitted the shown assistant row.
    bind_active_runtime_tab(&fixture.service, &tab_id, &provider_b, session_b, "n-b1");
    let snap_b = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let auth_b = SwitchSourceAuthority::admitted(&snap_b);
    fixture
        .service
        .finish_provider_switch_source_exit(&auth_b, false)
        .unwrap();
    let (return_handoff, _) = finalize_retired_source_handoff_with_outcome(
        &fixture.service,
        &snap_b,
        &auth_b,
        &provider_a,
        None,
        std::path::PathBuf::from("archive-b"),
        &[],
        SwitchHandoffMode::Return(&target_a),
        SwitchRetirementOutcome {
            fallback_mirror: None,
            interrupted_turn: true,
            shown_user_row: Some(ChatMsg {
                id: "b-u1".into(),
                seq: 0,
                kind: "user".into(),
                content: "continue on b".into(),
                ..Default::default()
            }),
            shown_assistant_rows: vec![ChatMsg {
                id: "b-a1".into(),
                seq: 1,
                kind: "assistant".into(),
                content: shown_partial.into(),
                ..Default::default()
            }],
        },
    )
    .expect("forced return switch must succeed when shown row is missing from provider file");

    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    assert_eq!(archives.len(), 2);
    assert_eq!(
        archives[1].cut_off_answer.as_deref(),
        Some(shown_partial),
        "missing shown assistant row must store bounded cut_off_answer on archive"
    );

    // 1. Direct archived_session_messages emits the shown assistant row once right before the cut-off row.
    let direct = session_segments::archived_session_messages(&fixture.service, &archives[1]);
    assert_eq!(
        direct
            .iter()
            .filter(|row| row.kind == "assistant" && row.content == shown_partial)
            .count(),
        1
    );
    let direct_answer_idx = direct
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff_answer"))
        .expect("direct archived messages must include cut-off assistant row");
    let direct_cutoff_idx = direct
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff"))
        .expect("direct archived messages must include cut-off notice");
    assert_eq!(direct_answer_idx + 1, direct_cutoff_idx);
    assert_eq!(direct[direct_answer_idx].kind, "assistant");
    assert_eq!(direct[direct_answer_idx].content, shown_partial);
    assert_eq!(
        direct[direct_cutoff_idx].content,
        "The answer was cut off by the provider switch."
    );

    // 2. Paged archived history (initial_archived_page / archived_history_page) shows both rows in order.
    let initial = session_segments::initial_archived_page(&fixture.service, &tab_id, &archives);
    let initial_answer_idx = initial
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff_answer"))
        .expect("initial archived page must include the cut-off assistant row");
    let initial_cutoff_idx = initial
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff"))
        .expect("initial archived page must include the cut-off notice");
    assert_eq!(initial_answer_idx + 1, initial_cutoff_idx);
    assert_eq!(initial[initial_answer_idx].kind, "assistant");
    assert_eq!(initial[initial_answer_idx].content, shown_partial);
    let initial_boundary_idx = initial
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
        .expect("initial archived page must include provider_handoff boundary");
    assert_eq!(initial_cutoff_idx + 1, initial_boundary_idx);
    assert!(
        initial.windows(2).all(|pair| pair[0].seq < pair[1].seq),
        "initial archived page must have strictly monotonic seq: {:?}",
        initial.iter().map(|r| (&r.id, r.seq)).collect::<Vec<_>>()
    );
    assert!(
        direct.windows(2).all(|pair| pair[0].seq < pair[1].seq),
        "direct archived messages must have strictly monotonic seq: {:?}",
        direct.iter().map(|r| (&r.id, r.seq)).collect::<Vec<_>>()
    );
    let gap = session_segments::archived_history_gap(&tab_id, &archives).unwrap();
    let Some(ChatTimelineMarker::HistoryGap {
        source,
        session_id,
        before_offset,
        ..
    }) = gap.timeline_marker
    else {
        panic!("expected history gap");
    };
    assert_eq!(source, ChatHistorySource::ChatBackend);
    let page = session_segments::archived_history_page(
        &fixture.service,
        &tab_id,
        source,
        &session_id,
        before_offset,
    )
    .unwrap();
    let page_answer_idx = page
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff_answer"))
        .expect("archived_history_page must include the cut-off assistant row");
    let page_cutoff_idx = page
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff"))
        .expect("archived_history_page must include the cut-off notice");
    assert_eq!(page_answer_idx + 1, page_cutoff_idx);
    assert_eq!(page[page_answer_idx].content, shown_partial);

    // 3. incremental_handoff excludes both the synthetic cut-off assistant row and the notice row.
    let inc =
        session_segments::incremental_handoff(&fixture.service, &tab_id, &archives, &target_a)
            .unwrap();
    assert!(!inc.messages.iter().any(|row| matches!(
        row.system_subtype.as_deref(),
        Some(
            "archived_visit_cutoff" | "archived_visit_cutoff_user" | "archived_visit_cutoff_answer"
        )
    )));

    // 4. Return handoff still includes the shown partial row ONCE and marks it interrupted.
    let text = handoff_body(&return_handoff);
    assert_eq!(
        text.matches(shown_partial).count(),
        1,
        "return handoff must carry the shown partial row once: {text}"
    );
    assert!(
        text.contains("[Interrupted before completion]"),
        "return handoff must mark the partial answer interrupted: {text}"
    );
}

#[test]
fn refused_provider_switch_leaves_active_turn_running_without_interrupt() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let source_provider = format!("stored-refuse-{}", uuid::Uuid::new_v4());
    let cwd = tempfile::tempdir().unwrap();
    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd.path().to_string_lossy().to_string());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&source_provider)));
    bind_active_runtime_tab(
        &fixture.service,
        &tab_id,
        &source_provider,
        "live-session-1",
        "live-nonce-1",
    );

    let err = match fixture.service.switch_provider_in_place(
        &tab_id,
        "missing-target-provider",
        None,
        None,
        None,
        true,
    ) {
        Err(err) => err,
        Ok(_) => panic!("expected switch to missing provider to be refused"),
    };
    assert!(
        err.starts_with("provider_switch_unavailable:")
            || err.starts_with("provider_switch_unknown_provider:")
            || err.contains("missing-target-provider"),
        "unexpected refusal error: {err}"
    );
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    assert_eq!(tab.agent_type.as_deref(), Some(source_provider.as_str()));
    assert_eq!(tab.agent_session_id.as_deref(), Some("live-session-1"));
    assert_eq!(tab.session_binding_nonce.as_deref(), Some("live-nonce-1"));
    assert!(tab.context_epoch_archives.is_empty());
}

#[test]
fn stored_prefix_only_with_same_id_marks_cutoff_and_replaces_handoff_turn_with_shown_text_once() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let source_provider = format!("stored-prefix-src-{}", uuid::Uuid::new_v4());
    let target_provider = format!("stored-prefix-dst-{}", uuid::Uuid::new_v4());
    let source_session = "src-session-prefix";
    // Same id "a-1" as shown, but stored file only kept the shorter prefix.
    write_stored_messages(
        cwd.path(),
        source_session,
        serde_json::json!([
            { "id": "u-1", "type": "user", "content": "Give two sentences", "runtimeSourceItemId": "u-1" },
            { "id": "a-1", "type": "assistant", "content": "First sentence.", "runtimeSourceItemId": "a-1" }
        ]),
    );
    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd.path().to_string_lossy().to_string());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&source_provider)));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&target_provider)));

    bind_active_runtime_tab(
        &fixture.service,
        &tab_id,
        &source_provider,
        source_session,
        "n-prefix",
    );
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let auth = SwitchSourceAuthority::admitted(&before);
    fixture
        .service
        .finish_provider_switch_source_exit(&auth, false)
        .unwrap();
    let pad = fixture.service.ensure_agent_pad(&tab_id).unwrap();
    let pre_stop_archive = pad.write_inbox_body(b"[]").unwrap();

    let shown_full = "First sentence. Second sentence lost on disk.";
    let (handoff, _) = finalize_retired_source_handoff_with_outcome(
        &fixture.service,
        &before,
        &auth,
        &target_provider,
        None,
        pre_stop_archive,
        &[],
        SwitchHandoffMode::Fresh(framed_handoff("pre-stop")),
        SwitchRetirementOutcome {
            fallback_mirror: None,
            interrupted_turn: true,
            shown_user_row: Some(ChatMsg {
                id: "u-1".into(),
                seq: 0,
                kind: "user".into(),
                content: "Give two sentences".into(),
                ..Default::default()
            }),
            shown_assistant_rows: vec![ChatMsg {
                id: "a-1".into(),
                seq: 1,
                kind: "assistant".into(),
                content: shown_full.into(),
                ..Default::default()
            }],
        },
    )
    .unwrap();

    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    assert_eq!(
        archives[0].cut_off_answer.as_deref(),
        Some("Second sentence lost on disk."),
        "shorter stored prefix must retain only the uncovered rest on archive"
    );
    let direct = session_segments::archived_session_messages(&fixture.service, &archives[0]);
    let combined: String = direct
        .iter()
        .filter(|row| row.kind == "assistant")
        .map(|row| row.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(
        combined.matches("First sentence.").count(),
        1,
        "stored prefix must appear once in chat archive, not duplicated: {combined}"
    );
    assert_eq!(
        combined.matches("Second sentence lost on disk.").count(),
        1,
        "uncovered tail must appear once in chat archive: {combined}"
    );
    let text = handoff_body(&handoff);
    assert_eq!(
        text.matches(shown_full).count(),
        1,
        "handoff must contain the full shown answer once: {text}"
    );
    assert_eq!(
        text.matches("First sentence.").count(),
        1,
        "stored prefix must be replaced, not duplicated alongside shown text: {text}"
    );
    assert!(text.contains("[Interrupted before completion]"));

    // Deleting the provider file afterwards must still surface the retained cut-off answer + notice
    // on both the fresh unavailable read and the cached-unavailable read, but never for a foreign tab.
    std::fs::remove_file(cwd.path().join(format!("{source_session}.runtime"))).unwrap();
    for pass in ["fresh-unavailable", "cached-unavailable"] {
        let rows = session_segments::archived_session_messages(&fixture.service, &archives[0]);
        assert!(
            rows.iter()
                .any(|row| row.system_subtype.as_deref() == Some("archived_session_unavailable")),
            "{pass}: expected unavailable notice row"
        );
        let ans_idx = rows
            .iter()
            .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff_answer"))
            .unwrap_or_else(|| panic!("{pass}: expected retained cut-off answer row"));
        let cut_idx = rows
            .iter()
            .position(|row| row.system_subtype.as_deref() == Some("archived_visit_cutoff"))
            .unwrap_or_else(|| panic!("{pass}: expected cut-off notice row"));
        assert_eq!(ans_idx + 1, cut_idx);
        assert_eq!(rows[ans_idx].content, "Second sentence lost on disk.");
    }
    let foreign = session_segments::archived_provider_sessions(
        &fixture.service,
        "foreign-tab-id",
        &archives,
        "target-session",
    );
    assert!(
        !foreign.iter().any(|row| matches!(
            row.system_subtype.as_deref(),
            Some("archived_visit_cutoff_answer" | "archived_visit_cutoff")
        )),
        "foreign tab ownership refusal must not expose cut-off rows"
    );
}

#[test]
fn one_shown_row_stored_as_two_rows_and_whitespace_difference_stay_complete_without_cutoff() {
    for (label, shown_content, stored_items, expected_fragments) in [
        (
            "split-rows",
            "first\nsecond",
            serde_json::json!([
                { "id": "u-1", "type": "user", "content": "Split test", "runtimeSourceItemId": "u-1" },
                { "id": "a-1", "type": "assistant", "content": "first", "runtimeSourceItemId": "a-1" },
                { "id": "a-2", "type": "assistant", "content": "second", "runtimeSourceItemId": "a-2" }
            ]),
            vec!["first", "second"],
        ),
        (
            "whitespace-diff",
            "alpha   beta\n\tgamma",
            serde_json::json!([
                { "id": "u-1", "type": "user", "content": "Whitespace test", "runtimeSourceItemId": "u-1" },
                { "id": "a-1", "type": "assistant", "content": "alpha beta gamma", "runtimeSourceItemId": "a-1" }
            ]),
            vec!["alpha beta gamma"],
        ),
    ] {
        let (mut mux, tab_id) = MultiplexerState::new();
        let cwd = tempfile::tempdir().unwrap();
        let source_provider = format!("stored-{label}-src-{}", uuid::Uuid::new_v4());
        let target_provider = format!("stored-{label}-dst-{}", uuid::Uuid::new_v4());
        let source_session = format!("session-{label}");
        write_stored_messages(cwd.path(), &source_session, stored_items);
        mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd.path().to_string_lossy().to_string());
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(StoredRuntimeProvider::new(&source_provider)));
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(StoredRuntimeProvider::new(&target_provider)));

        bind_active_runtime_tab(
            &fixture.service,
            &tab_id,
            &source_provider,
            &source_session,
            "n-norm",
        );
        let before = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .cloned()
            .unwrap();
        let auth = SwitchSourceAuthority::admitted(&before);
        fixture
            .service
            .finish_provider_switch_source_exit(&auth, false)
            .unwrap();
        let pad = fixture.service.ensure_agent_pad(&tab_id).unwrap();
        let pre_stop_archive = pad.write_inbox_body(b"[]").unwrap();

        let (handoff, _) = finalize_retired_source_handoff_with_outcome(
            &fixture.service,
            &before,
            &auth,
            &target_provider,
            None,
            pre_stop_archive,
            &[],
            SwitchHandoffMode::Fresh(framed_handoff("pre-stop")),
            SwitchRetirementOutcome {
                fallback_mirror: None,
                interrupted_turn: true,
                shown_user_row: None,
                shown_assistant_rows: vec![ChatMsg {
                    id: "live-combined".into(),
                    seq: 1,
                    kind: "assistant".into(),
                    content: shown_content.into(),
                    ..Default::default()
                }],
            },
        )
        .unwrap();

        let archives = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .context_epoch_archives
            .clone();
        assert!(
            archives[0].cut_off_answer.is_none(),
            "{label}: stored text covers shown text; must not set cut_off_answer"
        );
        let text = handoff_body(&handoff);
        for fragment in expected_fragments {
            assert_eq!(
                text.matches(fragment).count(),
                1,
                "{label}: fragment {fragment:?} must appear once in handoff: {text}"
            );
        }
    }
}

#[test]
fn newest_user_not_stored_preserves_previous_answer_and_appends_live_turn() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let source_provider = format!("stored-unwritten-user-src-{}", uuid::Uuid::new_v4());
    let target_provider = format!("stored-unwritten-user-dst-{}", uuid::Uuid::new_v4());
    let source_session = "src-session-unwritten-user";
    // Provider file still only contains turn 1; turn 2's user & partial assistant were never flushed.
    write_stored_messages(
        cwd.path(),
        source_session,
        serde_json::json!([
            { "id": "u-1", "type": "user", "seq": 0, "content": "Turn one question", "runtimeSourceItemId": "u-1" },
            { "id": "a-1", "type": "assistant", "seq": 1, "content": "Turn one complete answer.", "runtimeSourceItemId": "a-1" }
        ]),
    );
    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd.path().to_string_lossy().to_string());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&source_provider)));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&target_provider)));

    bind_active_runtime_tab(
        &fixture.service,
        &tab_id,
        &source_provider,
        source_session,
        "n-unwritten",
    );
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let auth = SwitchSourceAuthority::admitted(&before);
    fixture
        .service
        .finish_provider_switch_source_exit(&auth, false)
        .unwrap();
    let pad = fixture.service.ensure_agent_pad(&tab_id).unwrap();
    let pre_stop_archive = pad.write_inbox_body(b"[]").unwrap();

    let (handoff, _) = finalize_retired_source_handoff_with_outcome(
        &fixture.service,
        &before,
        &auth,
        &target_provider,
        None,
        pre_stop_archive,
        &[],
        SwitchHandoffMode::Fresh(framed_handoff("pre-stop")),
        SwitchRetirementOutcome {
            fallback_mirror: None,
            interrupted_turn: true,
            shown_user_row: Some(ChatMsg {
                id: "u-2".into(),
                seq: 2,
                kind: "user".into(),
                content: "Turn two newest question".into(),
                ..Default::default()
            }),
            shown_assistant_rows: vec![ChatMsg {
                id: "a-2".into(),
                seq: 3,
                kind: "assistant".into(),
                content: "Turn two partial answer.".into(),
                ..Default::default()
            }],
        },
    )
    .unwrap();

    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    assert_eq!(
        archives[0].cut_off_user.as_deref(),
        Some("Turn two newest question"),
        "unstored newest user message must be retained on archive for chat display"
    );
    assert_eq!(
        archives[0].cut_off_answer.as_deref(),
        Some("Turn two partial answer."),
        "unstored newest turn with shown answer must store cut_off_answer"
    );
    let page = session_segments::initial_archived_page(&fixture.service, &tab_id, &archives);
    let page_summary: Vec<(&str, &str, i64)> = page
        .iter()
        .map(|row| (row.kind.as_str(), row.content.as_str(), row.seq))
        .collect();
    assert_eq!(
        page_summary,
        vec![
            ("user", "Turn one question", 0),
            ("assistant", "Turn one complete answer.", 1),
            ("user", "Turn two newest question", 2),
            ("assistant", "Turn two partial answer.", 3),
            ("system", "The answer was cut off by the provider switch.", 4),
            (
                "system",
                "Provider handoff. Earlier conversation remains archived above.",
                5
            ),
        ],
        "archived page must place unstored user, cut-off answer, and cut-off notice at visit end before divider with monotonic seq"
    );
    let text = handoff_body(&handoff);
    assert_eq!(
        text.matches("Turn one complete answer.").count(),
        1,
        "previous turn's stored answer must remain untouched: {text}"
    );
    assert_eq!(
        text.matches("Turn two newest question").count(),
        1,
        "live turn's newest user message must be appended once: {text}"
    );
    assert_eq!(
        text.matches("Turn two partial answer.").count(),
        1,
        "live turn's shown partial answer must be appended once: {text}"
    );
    assert!(
        text.find("Turn one complete answer.").unwrap()
            < text.find("Turn two newest question").unwrap()
            && text.find("Turn two newest question").unwrap()
                < text.find("Turn two partial answer.").unwrap(),
        "live turn must be appended after previous turn in order: {text}"
    );
    assert!(text.contains("[Interrupted before completion]"));
}

#[test]
fn same_user_request_twice_with_second_not_stored_and_missing_live_user_append_instead_of_replacing(
) {
    let run_case = |label: &str,
                    stored_items: serde_json::Value,
                    shown_user: Option<&str>,
                    shown_text: &str| {
        let (mut mux, tab_id) = MultiplexerState::new();
        let cwd = tempfile::tempdir().unwrap();
        let src = format!("stored-{label}-src-{}", uuid::Uuid::new_v4());
        let dst = format!("stored-{label}-dst-{}", uuid::Uuid::new_v4());
        let sess = format!("src-session-{label}");
        write_stored_messages(cwd.path(), &sess, stored_items);
        mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd.path().to_string_lossy().to_string());
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(StoredRuntimeProvider::new(&src)));
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(StoredRuntimeProvider::new(&dst)));
        bind_active_runtime_tab(&fixture.service, &tab_id, &src, &sess, "n-case");
        let before = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .cloned()
            .unwrap();
        let auth = SwitchSourceAuthority::admitted(&before);
        fixture
            .service
            .finish_provider_switch_source_exit(&auth, false)
            .unwrap();
        let pad = fixture.service.ensure_agent_pad(&tab_id).unwrap();
        let pre = pad.write_inbox_body(b"[]").unwrap();
        let (handoff, updated_archive) = finalize_retired_source_handoff_with_outcome(
            &fixture.service,
            &before,
            &auth,
            &dst,
            None,
            pre,
            &[],
            SwitchHandoffMode::Fresh(framed_handoff("pre-stop")),
            SwitchRetirementOutcome {
                fallback_mirror: None,
                interrupted_turn: true,
                shown_user_row: shown_user.map(|content| ChatMsg {
                    id: "u-live".into(),
                    seq: 2,
                    kind: "user".into(),
                    content: content.into(),
                    ..Default::default()
                }),
                shown_assistant_rows: vec![ChatMsg {
                    id: "a-live".into(),
                    seq: 3,
                    kind: "assistant".into(),
                    content: shown_text.into(),
                    ..Default::default()
                }],
            },
        )
        .unwrap();
        let archives = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .context_epoch_archives
            .clone();
        let inbox = fixture
            .service
            .provider_switch_history(&tab_id, &updated_archive.display().to_string())
            .unwrap();
        (archives, handoff_body(&handoff), inbox)
    };

    // 1. User sends "continue" twice; only the first turn is stored on disk.
    let (archives, text, stored_inbox) = run_case(
        "repeat",
        serde_json::json!([
            { "id": "u-1", "type": "user", "content": "continue", "runtimeSourceItemId": "u-1" },
            { "id": "a-1", "type": "assistant", "content": "First continue answer.", "runtimeSourceItemId": "a-1" }
        ]),
        Some("continue"),
        "Second continue partial.",
    );
    assert_eq!(archives[0].cut_off_user.as_deref(), Some("continue"));
    assert_eq!(
        archives[0].cut_off_answer.as_deref(),
        Some("Second continue partial.")
    );
    assert_eq!(
        text.matches("First continue answer.").count(),
        1,
        "first turn's stored answer must not be replaced when same request was sent twice: {text}"
    );
    assert_eq!(
        text.matches("Second continue partial.").count(),
        1,
        "second turn's shown answer must be appended once: {text}"
    );
    assert_eq!(
        stored_inbox
            .iter()
            .filter(|row| row.kind == "user" && row.content == "continue")
            .count(),
        2,
        "second continue user prompt must be appended alongside the first"
    );
    assert!(
        text.find("First continue answer.").unwrap()
            < text.find("Second continue partial.").unwrap(),
        "second turn must follow first turn: {text}"
    );
    assert!(text.contains("[Interrupted before completion]"));

    // 2. Missing live user row must never replace stored assistant text even when stored is a prefix.
    let (_, text2, _) = run_case(
        "nouser",
        serde_json::json!([
            { "id": "u-1", "type": "user", "content": "Prompt", "runtimeSourceItemId": "u-1" },
            { "id": "a-1", "type": "assistant", "content": "Prefix stored.", "runtimeSourceItemId": "a-1" }
        ]),
        None,
        "Prefix stored. Live continuation.",
    );
    assert_eq!(
        text2.matches("Prefix stored.").count(),
        2,
        "without a live user row, stored assistant text must be left alone and live answer appended: {text2}"
    );
    assert_eq!(text2.matches("Live continuation.").count(), 1);

    // 3. Same user Q with stored non-prefix tail ("second part") contained in shown
    // ("first part second part") is the same turn: omit duplicate Q and replace stored tail in handoff.
    let (archives3, text3, inbox3) = run_case(
        "contained-tail",
        serde_json::json!([
            { "id": "u-1", "type": "user", "content": "Question Q", "runtimeSourceItemId": "u-1" },
            { "id": "a-1", "type": "assistant", "content": "second part", "runtimeSourceItemId": "a-1" }
        ]),
        Some("Question Q"),
        "first part second part",
    );
    assert_eq!(
        archives3[0].cut_off_user, None,
        "same-turn partial storage must not duplicate user prompt as cut_off_user"
    );
    assert_eq!(
        archives3[0].cut_off_answer.as_deref(),
        Some("first part second part"),
        "non-prefix stored tail keeps full shown text as cut_off_answer"
    );
    assert_eq!(
        inbox3
            .iter()
            .filter(|row| row.kind == "user" && row.content == "Question Q")
            .count(),
        1,
        "same-turn partial storage must not duplicate user prompt in handoff"
    );
    assert_eq!(
        text3.matches("first part second part").count(),
        1,
        "handoff must carry full shown answer once: {text3}"
    );
    assert_eq!(
        text3.matches("second part").count(),
        1,
        "handoff must replace stored non-prefix tail instead of carrying it twice: {text3}"
    );
    assert!(text3.contains("[Interrupted before completion]"));
}

#[test]
fn cut_off_answer_is_bounded_at_64_kib_on_utf8_boundary() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let source_provider = format!("stored-bound-src-{}", uuid::Uuid::new_v4());
    let target_provider = format!("stored-bound-dst-{}", uuid::Uuid::new_v4());
    let source_session = "src-session-64k-bound";
    write_stored_messages(
        cwd.path(),
        source_session,
        serde_json::json!([
            { "id": "u-1", "type": "user", "content": "Print huge text", "runtimeSourceItemId": "u-1" }
        ]),
    );
    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd.path().to_string_lossy().to_string());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&source_provider)));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&target_provider)));

    bind_active_runtime_tab(
        &fixture.service,
        &tab_id,
        &source_provider,
        source_session,
        "n-64k",
    );
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let auth = SwitchSourceAuthority::admitted(&before);
    fixture
        .service
        .finish_provider_switch_source_exit(&auth, false)
        .unwrap();
    let pad = fixture.service.ensure_agent_pad(&tab_id).unwrap();
    let pre_stop_archive = pad.write_inbox_body(b"[]").unwrap();

    // Multi-byte UTF-8 text exceeding 64 KiB must truncate cleanly on a char boundary.
    let huge = "ж".repeat(40_000); // 80,000 bytes
    assert!(huge.len() > 64 * 1024);
    let _ = finalize_retired_source_handoff_with_outcome(
        &fixture.service,
        &before,
        &auth,
        &target_provider,
        None,
        pre_stop_archive,
        &[],
        SwitchHandoffMode::Fresh(framed_handoff("pre-stop")),
        SwitchRetirementOutcome {
            fallback_mirror: None,
            interrupted_turn: true,
            shown_user_row: Some(ChatMsg {
                id: "u-1".into(),
                seq: 0,
                kind: "user".into(),
                content: "Print huge text".into(),
                ..Default::default()
            }),
            shown_assistant_rows: vec![ChatMsg {
                id: "a-huge".into(),
                seq: 1,
                kind: "assistant".into(),
                content: huge,
                ..Default::default()
            }],
        },
    )
    .unwrap();

    let saved = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives[0]
        .cut_off_answer
        .clone()
        .expect("cut_off_answer must be stored");
    assert!(saved.len() <= 64 * 1024);
    assert!(saved.len() >= 64 * 1024 - 4);
    assert!(saved.chars().all(|ch| ch == 'ж'));
}
