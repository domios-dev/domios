use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use codeterm_service_core::agent::chat_types::{
    ChatHistorySource, ChatMsg, ChatTimelineMarker, MessageBlock, RichMessage, SessionDelta,
};
use codeterm_service_core::agent::provider::{
    AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery,
};
use codeterm_service_core::multiplexer::state::{ClosedTranscript, MultiplexerState};
use codeterm_service_core::multiplexer::types::{
    ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport, ProviderSessionVisit,
};
use codeterm_service_core::service::tab_chat::results::{
    ChatOffsetKind, ChatStartKind, KnownChatWindow,
};
use codeterm_service_core::service::tab_chat::{
    closed_transcript, history_gap, registry, resume, session_record_digest, session_segments,
    tab_chat_snapshot,
};
use codeterm_service_core::service::test_fixture::ServiceFixture;
use codeterm_types::agent::delivery::SourceRecord;

use super::super::{chat_backfill_core, chat_start_core, chat_start_core_with_follow};

struct SyntheticJsonlProvider {
    id: &'static str,
}

impl AgentProvider for SyntheticJsonlProvider {
    fn id(&self) -> &str {
        self.id
    }

    fn display_name(&self) -> &str {
        self.id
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
        Some(Path::new(cwd).join(format!("{}-{session}.jsonl", self.id)))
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

    fn parse_session_delta(&self, path: &Path, from: u64) -> SessionDelta {
        self.parse_session_delta_bounded(
            path,
            from,
            codeterm_plugin::jsonl_window::DELTA_CHUNK_BYTES,
        )
        .unwrap_or(SessionDelta {
            new_offset: from,
            messages: Vec::new(),
        })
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
            let role = record["role"].as_str().unwrap_or("user");
            messages.push(RichMessage {
                role: role.into(),
                uuid: record["uuid"].as_str().map(str::to_owned),
                blocks: vec![MessageBlock {
                    kind: "text".into(),
                    data: serde_json::json!({ "text": record["text"] }),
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

fn write_jsonl_rows(path: &Path, prefix: &str, count: usize, pad_len: usize) -> Vec<u64> {
    let mut body = String::new();
    let mut offsets = Vec::with_capacity(count);
    let pad = "p".repeat(pad_len);
    for index in 0..count {
        offsets.push(body.len() as u64);
        let id = format!("{prefix}-{index:04}");
        let role = if index % 2 == 0 { "user" } else { "assistant" };
        body.push_str(&format!(
            "{}\n",
            serde_json::json!({ "uuid": id, "role": role, "text": id, "pad": pad })
        ));
    }
    std::fs::write(path, body).unwrap();
    offsets
}

fn make_service(
    cwd: &str,
    provider: &str,
    session_id: &str,
    archives: Vec<ContextEpochArchive>,
) -> (
    ServiceFixture,
    Arc<codeterm_service_core::service::ServiceContext>,
    String,
) {
    let (mut mux, tab_id) = MultiplexerState::new();
    let archives: Vec<ContextEpochArchive> = archives
        .into_iter()
        .map(|mut archive| {
            if let Some(visit) = archive.visit.as_mut() {
                if visit.tab_id.is_empty() {
                    visit.tab_id = tab_id.clone();
                }
            }
            archive
        })
        .collect();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(provider.into());
        tab.agent_session_id = Some(session_id.into());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.cwd = Some(cwd.into());
        tab.context_epoch_archives = archives;
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(SyntheticJsonlProvider {
            id: "claude-fixture",
        }));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(SyntheticJsonlProvider {
            id: "codex-fixture",
        }));
    let service = Arc::new(fixture.service.clone());
    (fixture, service, tab_id)
}

fn make_visit(
    provider: &str,
    cwd: &str,
    session_id: &str,
    visit_id: &str,
    tab_id: &str,
    source_identity: String,
    start_after: Option<SourceRecord>,
    start_digest: Option<String>,
    end_at: Option<SourceRecord>,
    end_digest: Option<String>,
) -> ContextEpochArchive {
    ContextEpochArchive {
        provider: provider.into(),
        cwd: cwd.into(),
        session_id: session_id.into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: visit_id.into(),
            tab_id: tab_id.into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 1,
            start_after,
            end_at,
            end_offset: None,
            start_digest,
            end_digest,
            source_identity: Some(source_identity),
        }),
        empty: false,
    }
}

fn digest_at(
    svc: &codeterm_service_core::service::ServiceContext,
    provider: &str,
    cwd: &str,
    session_id: &str,
    offset: u64,
) -> String {
    let record = SourceRecord::Jsonl {
        incarnation: String::new(),
        record_start: offset,
        record_row: 0,
    };
    session_record_digest(svc, provider, cwd, session_id, &record)
        .unwrap()
        .unwrap()
}

fn gap_marker(row: &ChatMsg) -> Option<(ChatHistorySource, String, u64, Option<String>)> {
    match &row.timeline_marker {
        Some(ChatTimelineMarker::HistoryGap {
            source,
            session_id,
            before_offset,
            cursor,
        }) => Some((*source, session_id.clone(), *before_offset, cursor.clone())),
        _ => None,
    }
}

fn conversation_texts(rows: &[ChatMsg]) -> Vec<String> {
    rows.iter()
        .filter(|row| row.system_subtype.is_none())
        .map(|row| row.content.clone())
        .collect()
}

fn page_all_visit_rows(
    svc: &codeterm_service_core::service::ServiceContext,
    tab_id: &str,
    initial: &[ChatMsg],
) -> Vec<String> {
    let mut pages = vec![conversation_texts(initial)];
    let mut next_gap = initial.iter().find_map(gap_marker);
    while let Some((source, session_id, before_offset, cursor)) = next_gap {
        assert!(cursor.is_none());
        let page = history_gap::page(svc, tab_id, source, &session_id, before_offset).unwrap();
        next_gap = page.first().and_then(gap_marker);
        pages.push(conversation_texts(&page));
    }
    pages.into_iter().rev().flatten().collect()
}

#[test]
fn claude_codex_claude_v1_visit_loads_across_boot_salt_restart() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let claude_path = root.path().join("claude-fixture-claude-s1.jsonl");
    let codex_path = root.path().join("codex-fixture-codex-s1.jsonl");

    let claude_offsets = write_jsonl_rows(&claude_path, "claude", 420, 4000);
    let codex_offsets = write_jsonl_rows(&codex_path, "codex", 6, 32);

    let (boot1_cursor, boot1_file_length, boot1_end_offset, archives) =
        registry::with_boot_salt_for_test("boot-before-restart", || {
            let (_fx, svc, tab_id) = make_service(&cwd, "claude-fixture", "claude-s1", Vec::new());
            let claude_v1 = registry::durable_file_identity(&claude_path)
                .unwrap()
                .into_string();
            let codex_v1 = registry::durable_file_identity(&codex_path)
                .unwrap()
                .into_string();
            let claude_end = SourceRecord::Jsonl {
                incarnation: claude_v1.clone(),
                record_start: claude_offsets[199],
                record_row: 0,
            };
            let codex_end = SourceRecord::Jsonl {
                incarnation: codex_v1.clone(),
                record_start: codex_offsets[5],
                record_row: 0,
            };
            let archives = vec![
                make_visit(
                    "claude-fixture",
                    &cwd,
                    "claude-s1",
                    "visit-claude-1",
                    "",
                    claude_v1,
                    None,
                    None,
                    Some(claude_end),
                    Some(digest_at(
                        &svc,
                        "claude-fixture",
                        &cwd,
                        "claude-s1",
                        claude_offsets[199],
                    )),
                ),
                make_visit(
                    "codex-fixture",
                    &cwd,
                    "codex-s1",
                    "visit-codex-1",
                    "",
                    codex_v1,
                    None,
                    None,
                    Some(codex_end),
                    Some(digest_at(
                        &svc,
                        "codex-fixture",
                        &cwd,
                        "codex-s1",
                        codex_offsets[5],
                    )),
                ),
            ];
            let started = chat_start_core(&svc, tab_id.clone(), "boot1".into(), None).unwrap();
            svc.chat_registry.shutdown_tab(&tab_id);
            (
                started.cursor.unwrap(),
                started.file_length.unwrap(),
                started.offset,
                archives,
            )
        });

    registry::with_boot_salt_for_test("boot-after-restart", || {
        let (_fx, svc, tab_id) =
            make_service(&cwd, "claude-fixture", "claude-s1", archives.clone());

        let (snapshot, _) = tab_chat_snapshot(&svc, &tab_id, 0).unwrap();
        assert!(
            snapshot
                .iter()
                .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")),
            "no archive should be unavailable after restart"
        );
        let segments: Vec<&[ChatMsg]> = snapshot
            .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
            .collect();
        assert_eq!(segments.len(), 3);
        let expected_claude_v1: Vec<String> = (0..200).map(|i| format!("claude-{i:04}")).collect();
        let expected_codex: Vec<String> = (0..6).map(|i| format!("codex-{i:04}")).collect();
        let expected_claude_v2: Vec<String> =
            (200..420).map(|i| format!("claude-{i:04}")).collect();
        assert_eq!(
            page_all_visit_rows(&svc, &tab_id, segments[0]),
            expected_claude_v1
        );
        assert_eq!(conversation_texts(segments[1]), expected_codex);
        assert_eq!(
            page_all_visit_rows(&svc, &tab_id, segments[2]),
            expected_claude_v2
        );

        let stale_known = KnownChatWindow {
            source_session_id: "claude-s1".into(),
            session_binding_nonce: Some("nonce-1".into()),
            end_offset: boot1_end_offset,
            file_length: boot1_file_length,
            cursor: boot1_cursor,
        };
        let started = chat_start_core_with_follow(
            &svc,
            tab_id.clone(),
            "boot2-deferred".into(),
            Some(stale_known),
            true,
            true,
        )
        .unwrap();
        assert_eq!(
            started.kind,
            ChatStartKind::Snapshot,
            "boot-1 cursor must invalidate fast-path after daemon restart"
        );
        let current_rows = started.messages.unwrap();
        assert_eq!(
            page_all_visit_rows(&svc, &tab_id, &current_rows),
            expected_claude_v2
        );

        let archived_gap = started.archived_messages.unwrap();
        let (source, key, before, cursor) = gap_marker(&archived_gap[0]).unwrap();
        assert_eq!(
            cursor.as_deref(),
            Some(session_segments::ARCHIVED_VISIT_CURSOR)
        );
        let codex_page =
            session_segments::archived_history_page(&svc, &tab_id, source, &key, before).unwrap();
        assert_eq!(conversation_texts(&codex_page), expected_codex);
        let (source, key, before, cursor) = gap_marker(&codex_page[0]).unwrap();
        assert_eq!(
            cursor.as_deref(),
            Some(session_segments::ARCHIVED_VISIT_CURSOR)
        );
        let claude_page_tail =
            session_segments::archived_history_page(&svc, &tab_id, source, &key, before).unwrap();
        let mut claude_pages = vec![conversation_texts(&claude_page_tail)];
        let mut cursor_gap = gap_marker(&claude_page_tail[0]);
        while let Some((src, k, off, cur)) = cursor_gap {
            assert_eq!(
                cur.as_deref(),
                Some(session_segments::ARCHIVED_VISIT_CURSOR)
            );
            let older =
                session_segments::archived_history_page(&svc, &tab_id, src, &k, off).unwrap();
            cursor_gap = older.first().and_then(gap_marker);
            claude_pages.push(conversation_texts(&older));
        }
        let all_claude_archived: Vec<String> = claude_pages.into_iter().rev().flatten().collect();
        assert_eq!(all_claude_archived, expected_claude_v1);

        let closed_record = ClosedTranscript {
            tab_id: tab_id.clone(),
            provider: "claude-fixture".into(),
            session_id: "claude-s1".into(),
            cwd: cwd.clone(),
            provenance_captured: true,
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            chat_backend: false,
            parent_tab_id: None,
            team_id: None,
            title: "closed".into(),
            role: None,
            model: None,
            closed_at: 1,
            archives: svc
                .mux
                .read()
                .get_tab(&tab_id)
                .unwrap()
                .context_epoch_archives
                .clone(),
        };
        let closed = closed_transcript::snapshot(&svc, &closed_record, 0).unwrap();
        assert!(closed
            .messages
            .iter()
            .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")));
        assert!(closed
            .messages
            .iter()
            .any(|row| row.content == "claude-0419"));

        svc.chat_registry.shutdown_tab(&tab_id);
    });
}

#[test]
fn visit_written_by_1_25_0_with_salted_id_loads_when_digests_match_and_rejects_without_proof() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let claude_path = root.path().join("claude-fixture-claude-s1.jsonl");
    let codex_path = root.path().join("codex-fixture-codex-s1.jsonl");

    let claude_offsets = write_jsonl_rows(&claude_path, "claude", 12, 32);
    let codex_offsets = write_jsonl_rows(&codex_path, "codex", 4, 32);

    let salted_125_boot1 = registry::boot_incarnation_for_test(&claude_path, "1.25.0-boot-1")
        .unwrap()
        .into_string();
    let salted_125_boot2 = registry::boot_incarnation_for_test(&claude_path, "1.25.0-boot-2")
        .unwrap()
        .into_string();
    let codex_salted = registry::boot_incarnation_for_test(&codex_path, "1.25.0-boot-1")
        .unwrap()
        .into_string();

    registry::with_boot_salt_for_test("upgraded-boot", || {
        let (_fx_probe, probe_svc, _) =
            make_service(&cwd, "claude-fixture", "claude-s1", Vec::new());
        let d_claude_3 = digest_at(
            &probe_svc,
            "claude-fixture",
            &cwd,
            "claude-s1",
            claude_offsets[3],
        );
        let d_claude_7 = digest_at(
            &probe_svc,
            "claude-fixture",
            &cwd,
            "claude-s1",
            claude_offsets[7],
        );
        let d_codex_3 = digest_at(
            &probe_svc,
            "codex-fixture",
            &cwd,
            "codex-s1",
            codex_offsets[3],
        );

        let visit_1 = make_visit(
            "claude-fixture",
            &cwd,
            "claude-s1",
            "visit-125-1",
            "",
            salted_125_boot1.clone(),
            None,
            None,
            Some(SourceRecord::Jsonl {
                incarnation: salted_125_boot1.clone(),
                record_start: claude_offsets[3],
                record_row: 0,
            }),
            Some(d_claude_3.clone()),
        );
        let visit_codex = make_visit(
            "codex-fixture",
            &cwd,
            "codex-s1",
            "visit-125-codex",
            "",
            codex_salted.clone(),
            None,
            None,
            Some(SourceRecord::Jsonl {
                incarnation: codex_salted,
                record_start: codex_offsets[3],
                record_row: 0,
            }),
            Some(d_codex_3),
        );
        let visit_2 = make_visit(
            "claude-fixture",
            &cwd,
            "claude-s1",
            "visit-125-2",
            "",
            salted_125_boot2.clone(),
            Some(SourceRecord::Jsonl {
                incarnation: salted_125_boot1.clone(),
                record_start: claude_offsets[3],
                record_row: 0,
            }),
            Some(d_claude_3.clone()),
            Some(SourceRecord::Jsonl {
                incarnation: salted_125_boot2.clone(),
                record_start: claude_offsets[7],
                record_row: 0,
            }),
            Some(d_claude_7.clone()),
        );

        let (_fx, svc, tab_id) = make_service(
            &cwd,
            "claude-fixture",
            "claude-s1",
            vec![visit_1.clone(), visit_codex.clone(), visit_2.clone()],
        );
        let (snapshot, _) = tab_chat_snapshot(&svc, &tab_id, 0).unwrap();
        assert!(snapshot
            .iter()
            .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")));
        let segments: Vec<Vec<String>> = snapshot
            .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
            .map(conversation_texts)
            .collect();
        assert_eq!(segments.len(), 4);
        assert_eq!(
            segments[0],
            ["claude-0000", "claude-0001", "claude-0002", "claude-0003"]
        );
        assert_eq!(
            segments[1],
            ["codex-0000", "codex-0001", "codex-0002", "codex-0003"]
        );
        assert_eq!(
            segments[2],
            ["claude-0004", "claude-0005", "claude-0006", "claude-0007"]
        );
        assert_eq!(
            segments[3],
            ["claude-0008", "claude-0009", "claude-0010", "claude-0011"]
        );

        let started =
            chat_start_core_with_follow(&svc, tab_id.clone(), "s1".into(), None, true, false)
                .unwrap();
        assert_eq!(
            conversation_texts(&started.messages.unwrap()),
            ["claude-0008", "claude-0009", "claude-0010", "claude-0011"]
        );
        assert!(started
            .archived_messages
            .unwrap()
            .iter()
            .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")));
        svc.chat_registry.shutdown_tab(&tab_id);

        // Missing or wrong digest on a salted 1.25.0 visit must NEVER be accepted.
        let mut missing_start_digest = visit_2.clone();
        missing_start_digest.visit.as_mut().unwrap().start_digest = None;
        let mut wrong_end_digest = visit_2.clone();
        wrong_end_digest.visit.as_mut().unwrap().end_digest = Some("0".repeat(64));
        let mut missing_end_at = visit_1.clone();
        missing_end_at.visit.as_mut().unwrap().end_at = None;
        missing_end_at.visit.as_mut().unwrap().end_digest = None;

        for bad in [missing_start_digest, wrong_end_digest, missing_end_at] {
            let (_fx_bad, svc_bad, bad_tab) =
                make_service(&cwd, "claude-fixture", "claude-s1", vec![bad]);
            let (rows, _) = tab_chat_snapshot(&svc_bad, &bad_tab, 0).unwrap();
            let segments: Vec<&[ChatMsg]> = rows
                .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
                .collect();
            assert_eq!(segments.len(), 2);
            assert_eq!(segments[0].len(), 1);
            assert_eq!(
                segments[0][0].system_subtype.as_deref(),
                Some("archived_session_unavailable"),
                "unproven salted visit must degrade to one unavailable row"
            );
            assert_eq!(
                conversation_texts(segments[1]).len(),
                12,
                "current session must still load alongside the unavailable visit"
            );
        }
    });
}

#[test]
fn truly_replaced_file_degrades_bad_visit_to_one_unavailable_row_while_rest_loads() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let claude_path = root.path().join("claude-fixture-claude-s1.jsonl");
    let codex_path = root.path().join("codex-fixture-codex-s1.jsonl");

    let old_claude_offsets = write_jsonl_rows(&claude_path, "old-claude", 6, 32);
    let codex_offsets = write_jsonl_rows(&codex_path, "codex", 4, 32);

    let (_fx_probe, probe_svc, _) = make_service(&cwd, "claude-fixture", "claude-s1", Vec::new());
    let old_claude_v1 = registry::durable_file_identity(&claude_path)
        .unwrap()
        .into_string();
    let codex_v1 = registry::durable_file_identity(&codex_path)
        .unwrap()
        .into_string();
    let old_claude_digest = digest_at(
        &probe_svc,
        "claude-fixture",
        &cwd,
        "claude-s1",
        old_claude_offsets[5],
    );
    let codex_digest = digest_at(
        &probe_svc,
        "codex-fixture",
        &cwd,
        "codex-s1",
        codex_offsets[3],
    );

    // Truly replace claude-s1.jsonl with a brand-new file containing different turns.
    std::fs::rename(&claude_path, root.path().join("retired-claude.jsonl")).unwrap();
    write_jsonl_rows(&claude_path, "new-claude", 4, 32);

    let bad_claude_visit = make_visit(
        "claude-fixture",
        &cwd,
        "claude-s1",
        "visit-replaced-claude",
        "",
        old_claude_v1.clone(),
        None,
        None,
        Some(SourceRecord::Jsonl {
            incarnation: old_claude_v1,
            record_start: old_claude_offsets[5],
            record_row: 0,
        }),
        Some(old_claude_digest),
    );
    let good_codex_visit = make_visit(
        "codex-fixture",
        &cwd,
        "codex-s1",
        "visit-good-codex",
        "",
        codex_v1.clone(),
        None,
        None,
        Some(SourceRecord::Jsonl {
            incarnation: codex_v1.clone(),
            record_start: codex_offsets[3],
            record_row: 0,
        }),
        Some(codex_digest.clone()),
    );
    let foreign_codex_visit = make_visit(
        "codex-fixture",
        &cwd,
        "codex-s1",
        "visit-foreign",
        "other-tab",
        codex_v1,
        None,
        None,
        Some(SourceRecord::Jsonl {
            incarnation: "ignored".into(),
            record_start: codex_offsets[3],
            record_row: 0,
        }),
        Some(codex_digest),
    );

    let (_fx, svc, tab_id) = make_service(
        &cwd,
        "claude-fixture",
        "claude-s1",
        vec![bad_claude_visit, good_codex_visit, foreign_codex_visit],
    );

    // 1. Snapshot loads Codex + current new-claude rows, while replaced visit and foreign visit become unavailable rows.
    let (snapshot, _) = tab_chat_snapshot(&svc, &tab_id, 0).unwrap();
    let segments: Vec<&[ChatMsg]> = snapshot
        .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
        .collect();
    assert_eq!(segments.len(), 4);
    assert_eq!(segments[0].len(), 1);
    assert_eq!(
        segments[0][0].system_subtype.as_deref(),
        Some("archived_session_unavailable")
    );
    assert_eq!(
        conversation_texts(segments[1]),
        ["codex-0000", "codex-0001", "codex-0002", "codex-0003"]
    );
    assert_eq!(segments[2].len(), 1);
    assert_eq!(
        segments[2][0].system_subtype.as_deref(),
        Some("archived_session_unavailable")
    );
    assert!(
        segments[2][0].content.contains("ownership"),
        "foreign visit must never expose rows"
    );
    assert_eq!(
        conversation_texts(segments[3]),
        [
            "new-claude-0000",
            "new-claude-0001",
            "new-claude-0002",
            "new-claude-0003"
        ]
    );

    // 2. Chat start loads current rows and deferred paging walks good codex -> unavailable replaced claude (skipping foreign).
    let started =
        chat_start_core_with_follow(&svc, tab_id.clone(), "s1".into(), None, true, true).unwrap();
    assert_eq!(
        conversation_texts(&started.messages.unwrap()),
        [
            "new-claude-0000",
            "new-claude-0001",
            "new-claude-0002",
            "new-claude-0003"
        ]
    );
    let (source, key, before, cursor) = gap_marker(&started.archived_messages.unwrap()[0]).unwrap();
    assert_eq!(
        cursor.as_deref(),
        Some(session_segments::ARCHIVED_VISIT_CURSOR)
    );
    let codex_page =
        session_segments::archived_history_page(&svc, &tab_id, source, &key, before).unwrap();
    assert_eq!(
        conversation_texts(&codex_page),
        ["codex-0000", "codex-0001", "codex-0002", "codex-0003"]
    );
    let (source, key, before, _) = gap_marker(&codex_page[0]).unwrap();
    let bad_page =
        session_segments::archived_history_page(&svc, &tab_id, source, &key, before).unwrap();
    assert!(bad_page
        .iter()
        .any(|row| row.system_subtype.as_deref() == Some("archived_session_unavailable")));
    assert!(bad_page
        .iter()
        .all(|row| !row.content.starts_with("old-claude-")));
    let bad_mid_page =
        session_segments::archived_history_page(&svc, &tab_id, source, &key, old_claude_offsets[3])
            .unwrap();
    assert_eq!(bad_mid_page.len(), 1);
    assert_eq!(
        bad_mid_page[0].system_subtype.as_deref(),
        Some("archived_session_unavailable")
    );

    // 3. Closed transcript loads Codex + new-claude rows and degrades replaced visit to unavailable.
    let closed_record = ClosedTranscript {
        tab_id: tab_id.clone(),
        provider: "claude-fixture".into(),
        session_id: "claude-s1".into(),
        cwd,
        provenance_captured: true,
        account_id: None,
        account_namespace: None,
        launch_profile: None,
        chat_backend: false,
        parent_tab_id: None,
        team_id: None,
        title: "closed".into(),
        role: None,
        model: None,
        closed_at: 1,
        archives: svc
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .context_epoch_archives
            .clone(),
    };
    let closed = closed_transcript::snapshot(&svc, &closed_record, 0).unwrap();
    assert!(closed
        .messages
        .iter()
        .any(|row| row.content == "codex-0003"));
    assert!(closed
        .messages
        .iter()
        .any(|row| row.content == "new-claude-0003"));
    assert_eq!(
        closed
            .messages
            .iter()
            .filter(|row| row.system_subtype.as_deref() == Some("archived_session_unavailable"))
            .count(),
        2
    );

    svc.chat_registry.shutdown_tab(&tab_id);
}

#[test]
fn chat_start_and_backfill_keep_durable_source_record_while_invalidating_cursor_across_restart() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let claude_path = root.path().join("claude-fixture-claude-s1.jsonl");
    let offsets = write_jsonl_rows(&claude_path, "turn", 4, 32);
    let expected_durable = registry::durable_file_identity(&claude_path)
        .unwrap()
        .into_string();

    let (boot1_cursor, boot1_len, boot1_end, boot1_record) =
        registry::with_boot_salt_for_test("boot-1", || {
            let (_fx, svc, tab_id) = make_service(&cwd, "claude-fixture", "claude-s1", Vec::new());
            let started = chat_start_core(&svc, tab_id.clone(), "s1".into(), None).unwrap();
            let record = started.messages.unwrap()[0].source_record.clone().unwrap();
            svc.chat_registry.shutdown_tab(&tab_id);
            (
                started.cursor.unwrap(),
                started.file_length.unwrap(),
                started.offset,
                record,
            )
        });

    assert_eq!(
        boot1_record,
        SourceRecord::Jsonl {
            incarnation: expected_durable.clone(),
            record_start: offsets[0],
            record_row: 0,
        }
    );

    registry::with_boot_salt_for_test("boot-2", || {
        let (_fx, svc, tab_id) = make_service(&cwd, "claude-fixture", "claude-s1", Vec::new());
        let known = KnownChatWindow {
            source_session_id: "claude-s1".into(),
            session_binding_nonce: Some("nonce-1".into()),
            end_offset: boot1_end,
            file_length: boot1_len,
            cursor: boot1_cursor.clone(),
        };
        let started = chat_start_core(&svc, tab_id.clone(), "s2".into(), Some(known)).unwrap();
        assert_eq!(started.kind, ChatStartKind::Snapshot);
        let boot2_cursor = started.cursor.unwrap();
        assert_ne!(boot2_cursor, boot1_cursor);
        assert_eq!(
            started.messages.unwrap()[0].source_record,
            Some(boot1_record.clone())
        );

        let backfilled = chat_backfill_core(
            &svc,
            tab_id.clone(),
            started.offset,
            Some(ChatOffsetKind::Bytes),
        )
        .unwrap();
        assert_eq!(
            backfilled.messages[0].source_record,
            Some(boot1_record.clone())
        );

        let windowed =
            resume::history_window(&svc, &tab_id, &boot2_cursor, 0, started.offset).unwrap();
        assert_eq!(windowed[0].source_record, Some(boot1_record));

        svc.chat_registry.shutdown_tab(&tab_id);
    });
}

#[test]
fn salted_visit_requires_explicit_start_absence_and_end_digest() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let claude_path = root.path().join("claude-fixture-claude-s1.jsonl");
    let offsets = write_jsonl_rows(&claude_path, "claude", 8, 32);

    let salted = registry::boot_incarnation_for_test(&claude_path, "1.25.0-boot")
        .unwrap()
        .into_string();

    registry::with_boot_salt_for_test("upgraded-boot", || {
        let (_fx_probe, probe_svc, _) =
            make_service(&cwd, "claude-fixture", "claude-s1", Vec::new());
        let d_start = digest_at(&probe_svc, "claude-fixture", &cwd, "claude-s1", offsets[1]);
        let d_end = digest_at(&probe_svc, "claude-fixture", &cwd, "claude-s1", offsets[4]);

        // 1. start_after = None AND start_digest = None, with end_at + matching end_digest -> accepted.
        let valid_from_offset_zero = make_visit(
            "claude-fixture",
            &cwd,
            "claude-s1",
            "visit-start-none-valid",
            "",
            salted.clone(),
            None,
            None,
            Some(SourceRecord::Jsonl {
                incarnation: salted.clone(),
                record_start: offsets[4],
                record_row: 0,
            }),
            Some(d_end.clone()),
        );
        let (_fx_ok, svc_ok, ok_tab) = make_service(
            &cwd,
            "claude-fixture",
            "claude-s1",
            vec![valid_from_offset_zero],
        );
        let (ok_rows, _) = tab_chat_snapshot(&svc_ok, &ok_tab, 0).unwrap();
        let ok_segments: Vec<Vec<String>> = ok_rows
            .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
            .map(conversation_texts)
            .collect();
        assert!(ok_rows
            .iter()
            .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")));
        assert_eq!(ok_segments.len(), 2);
        assert_eq!(
            ok_segments[0],
            [
                "claude-0000",
                "claude-0001",
                "claude-0002",
                "claude-0003",
                "claude-0004"
            ]
        );
        assert_eq!(
            ok_segments[1],
            ["claude-0005", "claude-0006", "claude-0007"]
        );

        // 2. Recorded start_after without start_digest (and stray start_digest without start_after) -> rejected.
        let start_without_digest = make_visit(
            "claude-fixture",
            &cwd,
            "claude-s1",
            "visit-start-no-digest",
            "",
            salted.clone(),
            Some(SourceRecord::Jsonl {
                incarnation: salted.clone(),
                record_start: offsets[1],
                record_row: 0,
            }),
            None,
            Some(SourceRecord::Jsonl {
                incarnation: salted.clone(),
                record_start: offsets[4],
                record_row: 0,
            }),
            Some(d_end.clone()),
        );
        let stray_start_digest = make_visit(
            "claude-fixture",
            &cwd,
            "claude-s1",
            "visit-stray-start-digest",
            "",
            salted.clone(),
            None,
            Some(d_start),
            Some(SourceRecord::Jsonl {
                incarnation: salted.clone(),
                record_start: offsets[4],
                record_row: 0,
            }),
            Some(d_end),
        );

        // 3. Missing end_at OR end_at without end_digest -> rejected.
        let missing_end_at = make_visit(
            "claude-fixture",
            &cwd,
            "claude-s1",
            "visit-no-end-at",
            "",
            salted.clone(),
            None,
            None,
            None,
            None,
        );
        let end_without_digest = make_visit(
            "claude-fixture",
            &cwd,
            "claude-s1",
            "visit-end-no-digest",
            "",
            salted.clone(),
            None,
            None,
            Some(SourceRecord::Jsonl {
                incarnation: salted,
                record_start: offsets[4],
                record_row: 0,
            }),
            None,
        );

        for (label, bad_visit) in [
            ("start_after without start_digest", start_without_digest),
            ("start_digest without start_after", stray_start_digest),
            ("missing end_at", missing_end_at),
            ("end_at without end_digest", end_without_digest),
        ] {
            let (_fx_bad, svc_bad, bad_tab) =
                make_service(&cwd, "claude-fixture", "claude-s1", vec![bad_visit]);
            let (rows, _) = tab_chat_snapshot(&svc_bad, &bad_tab, 0).unwrap();
            let segments: Vec<&[ChatMsg]> = rows
                .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
                .collect();
            assert_eq!(segments.len(), 2, "{label}");
            assert_eq!(segments[0].len(), 1, "{label}");
            assert_eq!(
                segments[0][0].system_subtype.as_deref(),
                Some("archived_session_unavailable"),
                "{label} must degrade to one unavailable row"
            );
            assert_eq!(
                conversation_texts(segments[1]).len(),
                8,
                "{label}: current session must still load"
            );
        }
    });
}
