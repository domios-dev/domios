use super::*;
use crate::agent::chat_types::{InteractiveElement, InteractiveOption, InteractiveQuestion};

#[test]
fn visit_range_excludes_prior_and_later_session_rows() {
    use codeterm_types::agent::delivery::SourceRecord;
    let record = |id: &str| SourceRecord::Structured {
        thread_id: "session".into(),
        item_id: id.into(),
    };
    let rows = ["old", "first", "last", "later"]
        .into_iter()
        .map(|id| ChatMsg {
            id: id.into(),
            kind: "user".into(),
            source_record: Some(record(id)),
            ..Default::default()
        })
        .collect();
    let archive = ContextEpochArchive {
        provider: "provider".into(),
        cwd: "cwd".into(),
        session_id: "session".into(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(crate::multiplexer::types::ProviderSessionVisit {
            id: "visit".into(),
            tab_id: "tab".into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 0,
            start_after: Some(record("old")),
            end_at: Some(record("last")),
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: None,
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let selected = visit_messages(&archive, rows).unwrap();
    assert_eq!(
        selected
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["first", "last"]
    );
    assert!(visit_messages(
        &archive,
        vec![ChatMsg {
            source_record: Some(record("last")),
            ..Default::default()
        }]
    )
    .is_err());
}

fn interactive() -> Vec<InteractiveElement> {
    vec![InteractiveElement::Question(InteractiveQuestion {
        id: "question-1".into(),
        tool_use_id: "tool-1".into(),
        prompt: "Choose one".into(),
        header: None,
        options: vec![InteractiveOption {
            value: Some("one".into()),
            label: "One".into(),
            description: None,
        }],
        multi_select: false,
    })]
}

#[test]
fn provider_handoff_projects_previous_and_current_sessions_in_order() {
    let rows = project_timeline(vec![
        TimelineSegment {
            session_id: "previous-session".into(),
            boundary_before: None,
            read_only: true,
            messages: vec![ChatMsg {
                id: "previous-user".into(),
                kind: "user".into(),
                content: "earlier question".into(),
                interactive: interactive(),
                ..Default::default()
            }],
        },
        TimelineSegment {
            session_id: "current-session".into(),
            boundary_before: Some(ContextEpochBoundary::ProviderHandoff),
            read_only: false,
            messages: vec![
                ChatMsg {
                    id: "handoff-user".into(),
                    kind: "user".into(),
                    content: "Previous conversation handoff".into(),
                    interactive: interactive(),
                    ..Default::default()
                },
                ChatMsg {
                    id: "current-reply".into(),
                    kind: "assistant".into(),
                    content: "continued".into(),
                    ..Default::default()
                },
            ],
        },
    ]);

    assert_eq!(
        rows.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        [
            "earlier question",
            "Provider handoff. Earlier conversation remains archived above.",
            "Previous conversation handoff",
            "continued",
        ]
    );
    assert!(rows[0].id.starts_with("provider-session:previous-session:"));
    assert!(rows[0].interactive.is_empty());
    assert_eq!(rows[1].system_subtype.as_deref(), Some("provider_handoff"));
    assert_eq!(rows[2].interactive.len(), 1);
    assert_eq!(
        rows.iter().map(|row| row.seq).collect::<Vec<_>>(),
        [0, 1, 2, 3]
    );
}

#[test]
fn a_tool_kept_running_in_an_archived_session_reads_as_interrupted() {
    let tool = || ChatMsg {
        id: "tool".into(),
        kind: "tool_call".into(),
        tool_status: Some("running".into()),
        ..Default::default()
    };
    let rows = project_timeline(vec![
        TimelineSegment {
            session_id: "previous-session".into(),
            boundary_before: None,
            read_only: true,
            messages: vec![tool()],
        },
        TimelineSegment {
            session_id: "current-session".into(),
            boundary_before: Some(ContextEpochBoundary::ContextReset),
            read_only: false,
            messages: vec![tool()],
        },
    ]);
    assert_eq!(rows[0].tool_status.as_deref(), Some("interrupted"));
    assert_eq!(rows[0].tool_interrupted, Some(true));
    assert_eq!(rows[2].tool_status.as_deref(), Some("running"));
}

#[test]
fn current_visit_rows_handles_null_end_at_and_cursorless_live_runtime_rows() {
    use codeterm_types::agent::chat_types::{ChatHistorySource, ChatTimelineMarker};
    use codeterm_types::agent::delivery::SourceRecord;

    let visit_archive =
        |end_at: Option<SourceRecord>, end_offset: Option<u64>| ContextEpochArchive {
            provider: "stored-runtime".into(),
            cwd: "cwd".into(),
            session_id: "session".into(),
            transport: ContextEpochTransport::ChatBackend,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: Some(crate::multiplexer::types::ProviderSessionVisit {
                id: "visit-1".into(),
                tab_id: "tab".into(),
                account_id: None,
                account_namespace: None,
                launch_profile: None,
                model: None,
                session_name: None,
                last_used_ms: 1,
                start_after: None,
                end_at,
                end_offset,
                start_digest: None,
                end_digest: None,
                source_identity: Some("inc-1".into()),
            }),
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        };

    // Case 1: archived visit with end_at: None and valid end_offset + cursorless runtime rows.
    let null_end = visit_archive(None, Some(106_162_425));
    let cursorless_rows = vec![
        ChatMsg {
            id: "u-1".into(),
            kind: "user".into(),
            content: "handoff returned".into(),
            ..Default::default()
        },
        ChatMsg {
            id: "a-1".into(),
            kind: "assistant".into(),
            content: "continuing after round-trip".into(),
            ..Default::default()
        },
    ];
    let kept = rows_after_visit(&null_end, cursorless_rows).unwrap();
    assert_eq!(
        kept.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["u-1", "a-1"]
    );

    // Case 2: JSONL prior visit excludes <= lower, keeps > lower and trailing cursorless live rows.
    let jsonl = |incarnation: &str, offset: u64| SourceRecord::Jsonl {
        incarnation: incarnation.into(),
        record_start: offset,
        record_row: 0,
    };
    let jsonl_visit = visit_archive(Some(jsonl("inc-1", 100)), Some(100));
    let mixed = vec![
        ChatMsg {
            id: "gap".into(),
            kind: "system".into(),
            timeline_marker: Some(ChatTimelineMarker::HistoryGap {
                source: ChatHistorySource::ChatBackend,
                session_id: "visit:current-visit-1:session".into(),
                before_offset: 120,
                cursor: None,
            }),
            ..Default::default()
        },
        ChatMsg {
            id: "old".into(),
            kind: "user".into(),
            source_record: Some(jsonl("inc-1", 80)),
            ..Default::default()
        },
        ChatMsg {
            id: "boundary".into(),
            kind: "assistant".into(),
            source_record: Some(jsonl("inc-1", 100)),
            ..Default::default()
        },
        ChatMsg {
            id: "stored-after".into(),
            kind: "user".into(),
            source_record: Some(jsonl("inc-1", 140)),
            ..Default::default()
        },
        ChatMsg {
            id: "live-tail".into(),
            kind: "assistant".into(),
            content: "streaming without source_record yet".into(),
            ..Default::default()
        },
    ];
    let after = rows_after_visit(&jsonl_visit, mixed).unwrap();
    assert_eq!(
        after.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["gap", "stored-after", "live-tail"]
    );

    // Case 3: incarnation mismatch on stored JSONL rows is still refused.
    let wrong_incarnation = vec![ChatMsg {
        id: "foreign-inc".into(),
        kind: "user".into(),
        source_record: Some(jsonl("inc-2", 140)),
        ..Default::default()
    }];
    assert!(rows_after_visit(&jsonl_visit, wrong_incarnation).is_err());

    // Case 4: structured prior visit keeps rows after boundary including cursorless live tail.
    let structured = |item: &str| SourceRecord::Structured {
        thread_id: "session".into(),
        item_id: item.into(),
    };
    let structured_visit = visit_archive(Some(structured("prior-item")), Some(200));
    let structured_rows = vec![
        ChatMsg {
            id: "prior".into(),
            kind: "user".into(),
            runtime_source_item_id: Some("prior-item".into()),
            ..Default::default()
        },
        ChatMsg {
            id: "next-stored".into(),
            kind: "user".into(),
            runtime_source_item_id: Some("next-item".into()),
            ..Default::default()
        },
        ChatMsg {
            id: "live-cursorless".into(),
            kind: "assistant".into(),
            ..Default::default()
        },
    ];
    let after_structured = rows_after_visit(&structured_visit, structured_rows).unwrap();
    assert_eq!(
        after_structured
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["next-stored", "live-cursorless"]
    );
}

#[test]
fn reentered_visit_suppresses_history_gap_when_window_covers_visit_start() {
    use codeterm_types::agent::chat_types::{ChatHistorySource, ChatTimelineMarker};
    use codeterm_types::agent::delivery::SourceRecord;

    let make_visit = |end_at: Option<SourceRecord>, end_offset: Option<u64>| {
        crate::multiplexer::types::ProviderSessionVisit {
            id: "visit-0".into(),
            tab_id: "tab".into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 1,
            start_after: None,
            end_at,
            end_offset,
            start_digest: None,
            end_digest: None,
            source_identity: Some("structured:session".into()),
        }
    };

    let prior = make_visit(None, Some(106_162_425));
    assert_eq!(current_visit_gap_start(&prior, 105_900_000), 0);
    assert_eq!(current_visit_gap_start(&prior, 106_162_425), 0);
    assert_eq!(current_visit_gap_start(&prior, 106_500_000), 106_500_000);

    let archive = |visit| ContextEpochArchive {
        provider: "stored-runtime".into(),
        cwd: "cwd".into(),
        session_id: "session".into(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(visit),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let visit2_rows = || {
        ["v2-1", "v2-2", "v2-3"]
            .into_iter()
            .map(|id| ChatMsg {
                id: id.into(),
                kind: "assistant".into(),
                content: id.into(),
                runtime_source_item_id: Some(id.into()),
                ..Default::default()
            })
            .collect::<Vec<_>>()
    };

    // Case 1: end_at: None + end_offset drops any leading history_gap at or before prior_end.
    let mut with_bogus_gap = vec![ChatMsg {
        id: "bogus-gap".into(),
        kind: "system".into(),
        system_subtype: Some(super::super::history_gap::SUBTYPE.into()),
        timeline_marker: Some(ChatTimelineMarker::HistoryGap {
            source: ChatHistorySource::ChatBackend,
            session_id: "visit:current-visit-0:session".into(),
            before_offset: 105_900_000,
            cursor: None,
        }),
        ..Default::default()
    }];
    with_bogus_gap.extend(visit2_rows());
    let cleaned = rows_after_visit_at(&archive(prior), with_bogus_gap, Some(105_900_000)).unwrap();
    assert!(cleaned
        .iter()
        .all(|row| row.system_subtype.as_deref() != Some(super::super::history_gap::SUBTYPE)));
    assert_eq!(
        cleaned
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["v2-1", "v2-2", "v2-3"]
    );

    // Case 2: exact boundary (window_start == prior_end) emits all Visit 2 rows with zero gap.
    let structured_prior = make_visit(
        Some(SourceRecord::Structured {
            thread_id: "session".into(),
            item_id: "prior-item".into(),
        }),
        Some(106_162_425),
    );
    let exact = rows_after_visit_at(
        &archive(structured_prior.clone()),
        visit2_rows(),
        Some(106_162_425),
    )
    .unwrap();
    assert!(exact
        .iter()
        .all(|row| row.system_subtype.as_deref() != Some(super::super::history_gap::SUBTYPE)));
    assert_eq!(
        exact.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["v2-1", "v2-2", "v2-3"]
    );

    // Case 3: Visit 2 genuinely truncated (window_start > prior_end) preserves the real gap.
    let mut genuinely_truncated = vec![ChatMsg {
        id: "real-gap".into(),
        kind: "system".into(),
        system_subtype: Some(super::super::history_gap::SUBTYPE.into()),
        timeline_marker: Some(ChatTimelineMarker::HistoryGap {
            source: ChatHistorySource::ChatBackend,
            session_id: "visit:current-visit-0:session".into(),
            before_offset: 106_500_000,
            cursor: None,
        }),
        ..Default::default()
    }];
    genuinely_truncated.extend(visit2_rows());
    let truncated = rows_after_visit_at(
        &archive(structured_prior),
        genuinely_truncated,
        Some(106_500_000),
    )
    .unwrap();
    assert_eq!(
        truncated
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["real-gap", "v2-1", "v2-2", "v2-3"]
    );
}

#[test]
fn empty_cleared_archive_shows_nothing_while_missing_non_empty_archive_still_warns() {
    let (mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let archives = vec![
        ContextEpochArchive {
            provider: "missing-provider".into(),
            cwd: "cwd".into(),
            session_id: "session-with-messages".into(),
            transport: ContextEpochTransport::ChatBackend,
            boundary: ContextEpochBoundary::ContextReset,
            visit: None,
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        },
        ContextEpochArchive {
            provider: "missing-provider".into(),
            cwd: "cwd".into(),
            session_id: "empty-cleared-session".into(),
            transport: ContextEpochTransport::ChatBackend,
            boundary: ContextEpochBoundary::ContextReset,
            visit: None,
            empty: true,
            cut_off_user: None,
            cut_off_answer: None,
        },
    ];
    let rows = project_with_archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current-session",
        vec![ChatMsg {
            id: "current-user".into(),
            kind: "user".into(),
            content: "after clears".into(),
            ..Default::default()
        }],
    );
    let subtypes: Vec<Option<&str>> = rows
        .iter()
        .map(|row| row.system_subtype.as_deref())
        .collect();
    assert_eq!(
        subtypes,
        vec![
            Some("archived_session_unavailable"),
            Some("context_epoch_boundary"),
            Some("context_epoch_boundary"),
            None,
        ]
    );
}

#[test]
fn permanently_missing_archive_is_cached_logged_once_and_recovers_when_file_appears() {
    use crate::agent::chat_types::{MessageBlock, RichMessage, SessionDelta};
    use crate::agent::provider::{
        AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery,
    };
    use std::path::{Path, PathBuf};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use std::time::Duration;

    struct CountingArchiveProvider {
        lookups: Arc<AtomicUsize>,
    }

    impl AgentProvider for CountingArchiveProvider {
        fn id(&self) -> &str {
            "missing-archive-fixture"
        }
        fn display_name(&self) -> &str {
            "Missing archive fixture"
        }
        fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
            String::new()
        }
        fn readiness_strategy(&self) -> ReadinessStrategy {
            ReadinessStrategy::FixedDelay {
                duration: Duration::ZERO,
            }
        }
        fn task_delivery(&self) -> TaskDelivery {
            TaskDelivery::PtyInput
        }
        fn detect_from_title(&self, _: &str) -> bool {
            false
        }
        fn detect_from_output(&self, _: &str) -> bool {
            false
        }
        fn session_file_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
            self.lookups.fetch_add(1, Ordering::SeqCst);
            Some(Path::new(cwd).join(format!("{session}.jsonl")))
        }
        fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
            self.session_file_path(cwd, session)
        }
        fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
            None
        }
        fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
            None
        }
        fn parse_session_delta_bounded(
            &self,
            path: &Path,
            from: u64,
            budget: u64,
        ) -> Option<SessionDelta> {
            let chunk =
                codeterm_plugin::jsonl_window::read_records_from(path, from, budget.max(1)).ok()?;
            let mut offset = from;
            let mut messages = Vec::new();
            for line in chunk.bytes.split_inclusive(|byte| *byte == b'\n') {
                let record: serde_json::Value = serde_json::from_slice(line).ok()?;
                messages.push(RichMessage {
                    role: "user".into(),
                    uuid: record["uuid"].as_str().map(str::to_owned),
                    blocks: vec![MessageBlock {
                        kind: "text".into(),
                        data: serde_json::json!({"text": record["text"]}),
                    }],
                    record_start: Some(offset),
                    ..Default::default()
                });
                offset += line.len() as u64;
            }
            Some(SessionDelta {
                new_offset: chunk.new_offset,
                messages,
            })
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let lookups = Arc::new(AtomicUsize::new(0));
    let (mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(CountingArchiveProvider {
            lookups: lookups.clone(),
        }));

    let archives = vec![ContextEpochArchive {
        provider: "missing-archive-fixture".into(),
        cwd: cwd.clone(),
        session_id: "gone-session".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ContextReset,
        visit: None,
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    }];

    let first = project_with_archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current-session",
        Vec::new(),
    );
    assert_eq!(
        first[0].system_subtype.as_deref(),
        Some("archived_session_unavailable")
    );
    let lookups_after_first = lookups.load(Ordering::SeqCst);
    assert!(lookups_after_first > 0);
    let cache = fixture
        .service
        .ext_or_init(missing_cache::MissingArchiveCache::default);
    assert_eq!(cache.warnings_logged(), 1);

    let second = project_with_archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current-session",
        Vec::new(),
    );
    assert_eq!(
        second[0].system_subtype.as_deref(),
        Some("archived_session_unavailable")
    );
    assert_eq!(
        lookups.load(Ordering::SeqCst),
        lookups_after_first,
        "missing archive must not re-query provider while its file stays absent"
    );
    assert_eq!(
        cache.warnings_logged(),
        1,
        "permanently missing archive must log warning once"
    );

    let file = dir.path().join("gone-session.jsonl");
    std::fs::write(
        &file,
        "{\"uuid\":\"restored-1\",\"text\":\"appeared later\"}\n",
    )
    .unwrap();
    let third = project_with_archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current-session",
        Vec::new(),
    );
    assert!(
        lookups.load(Ordering::SeqCst) > lookups_after_first,
        "appearing archive file must invalidate the missing cache"
    );
    assert_eq!(third[0].system_subtype, None);
    assert_eq!(third[0].content, "appeared later");
}

#[test]
fn archive_without_known_file_path_is_logged_once_but_not_cached_as_permanently_missing() {
    use crate::agent::chat_types::{MessageBlock, RichMessage, SessionDelta};
    use crate::agent::provider::{
        AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery,
    };
    use std::path::{Path, PathBuf};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use std::time::Duration;

    struct DynamicPathProvider {
        lookups: Arc<AtomicUsize>,
    }

    impl AgentProvider for DynamicPathProvider {
        fn id(&self) -> &str {
            "dynamic-path-fixture"
        }
        fn display_name(&self) -> &str {
            "Dynamic path fixture"
        }
        fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
            String::new()
        }
        fn readiness_strategy(&self) -> ReadinessStrategy {
            ReadinessStrategy::FixedDelay {
                duration: Duration::ZERO,
            }
        }
        fn task_delivery(&self) -> TaskDelivery {
            TaskDelivery::PtyInput
        }
        fn detect_from_title(&self, _: &str) -> bool {
            false
        }
        fn detect_from_output(&self, _: &str) -> bool {
            false
        }
        fn session_file_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
            self.lookups.fetch_add(1, Ordering::SeqCst);
            let candidate = Path::new(cwd).join(format!("rollout-{session}.jsonl"));
            candidate.exists().then_some(candidate)
        }
        fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
            self.session_file_path(cwd, session)
        }
        fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
            None
        }
        fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
            None
        }
        fn parse_session_delta_bounded(
            &self,
            path: &Path,
            from: u64,
            budget: u64,
        ) -> Option<SessionDelta> {
            let chunk =
                codeterm_plugin::jsonl_window::read_records_from(path, from, budget.max(1)).ok()?;
            let mut offset = from;
            let mut messages = Vec::new();
            for line in chunk.bytes.split_inclusive(|byte| *byte == b'\n') {
                let record: serde_json::Value = serde_json::from_slice(line).ok()?;
                messages.push(RichMessage {
                    role: "user".into(),
                    uuid: record["uuid"].as_str().map(str::to_owned),
                    blocks: vec![MessageBlock {
                        kind: "text".into(),
                        data: serde_json::json!({"text": record["text"]}),
                    }],
                    record_start: Some(offset),
                    ..Default::default()
                });
                offset += line.len() as u64;
            }
            Some(SessionDelta {
                new_offset: chunk.new_offset,
                messages,
            })
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let lookups = Arc::new(AtomicUsize::new(0));
    let (mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(DynamicPathProvider {
            lookups: lookups.clone(),
        }));

    let archives = vec![ContextEpochArchive {
        provider: "dynamic-path-fixture".into(),
        cwd,
        session_id: "flushing-rollout".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ContextReset,
        visit: None,
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    }];

    let first = project_with_archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current-session",
        Vec::new(),
    );
    assert_eq!(
        first[0].system_subtype.as_deref(),
        Some("archived_session_unavailable")
    );
    let after_first = lookups.load(Ordering::SeqCst);
    let cache = fixture
        .service
        .ext_or_init(missing_cache::MissingArchiveCache::default);
    assert_eq!(cache.warnings_logged(), 1);

    let second = project_with_archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current-session",
        Vec::new(),
    );
    assert_eq!(
        second[0].system_subtype.as_deref(),
        Some("archived_session_unavailable")
    );
    assert!(
        lookups.load(Ordering::SeqCst) > after_first,
        "unknown path must not poison the archive with a permanent negative cache entry"
    );
    assert_eq!(
        cache.warnings_logged(),
        1,
        "repeated unavailable archive still logs warning only once"
    );

    let file = dir.path().join("rollout-flushing-rollout.jsonl");
    std::fs::write(
        &file,
        "{\"uuid\":\"flushed-1\",\"text\":\"rollout flushed\"}\n",
    )
    .unwrap();
    let third = project_with_archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current-session",
        Vec::new(),
    );
    assert_eq!(third[0].system_subtype, None);
    assert_eq!(third[0].content, "rollout flushed");
}
