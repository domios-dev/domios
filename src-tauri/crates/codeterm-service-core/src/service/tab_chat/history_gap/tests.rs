use std::path::{Path, PathBuf};
use std::time::Duration;

use super::*;
use crate::agent::chat_types::{MessageBlock, RichMessage, SessionDelta};
use crate::agent::provider::{AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery};
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{ContextEpochArchive, ContextEpochBoundary};
use crate::service::tab_chat::chatbackend_history::{self, ChatBackendHistory};
use crate::service::test_fixture::ServiceFixture;

#[test]
fn only_a_truncated_window_gets_a_gap_naming_its_own_source_and_offset() {
    let rows = vec![ChatMsg {
        id: "row".into(),
        ..Default::default()
    }];
    assert_eq!(
        bounded(ChatHistorySource::ChatBackend, "s", 0, rows.clone()),
        rows
    );
    let gapped = bounded(ChatHistorySource::ProviderSession, "s", 42, rows);
    assert_eq!(gapped.len(), 2);
    assert_eq!(gapped[0].system_subtype.as_deref(), Some(SUBTYPE));
    assert_eq!(
        gapped[0].timeline_marker,
        Some(ChatTimelineMarker::HistoryGap {
            source: ChatHistorySource::ProviderSession,
            session_id: "s".into(),
            before_offset: 42,
            cursor: None,
        })
    );
    assert_eq!(gapped[1].id, "row");
}

struct PagedProvider;

impl AgentProvider for PagedProvider {
    fn id(&self) -> &str {
        "gap-fixture"
    }
    fn display_name(&self) -> &str {
        "Gap fixture"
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

fn texts(rows: &[ChatMsg]) -> Vec<String> {
    rows.iter()
        .filter(|row| row.system_subtype.as_deref() != Some(SUBTYPE))
        .map(|row| row.content.clone())
        .collect()
}

#[test]
fn remote_byte_window_replays_the_original_range_and_rejects_replaced_source() {
    use crate::service::tab_chat::{resume, resume_cursor::ChatEpoch};
    use std::io::Write;
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("source.jsonl");
    let body = b"{\"uuid\":\"one\",\"text\":\"older\"}\n{\"uuid\":\"two\",\"text\":\"newer\"}\n";
    let end = body.len() as u64;
    std::fs::write(&path, body).unwrap();
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("gap-fixture".into());
    tab.cwd = Some(root.path().to_string_lossy().into_owned());
    tab.agent_session_id = Some("source".into());
    tab.session_binding_nonce = Some("bound".into());
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    svc.agent_registry
        .register_provider(Box::new(PagedProvider));
    let epoch = ChatEpoch {
        source_session_id: "source".into(),
        session_binding_nonce: Some("bound".into()),
    };
    let source = svc.chat_registry.jsonl_source(&tab_id);
    let incarnation = resume::capture_incarnation(&source, &epoch, &path, end, None).unwrap();
    let cursor = resume::encode_cursor(epoch, &incarnation, end).unwrap();
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"{\"uuid\":\"three\",\"text\":\"append\"}\n")
        .unwrap();
    assert_eq!(
        texts(&resume::history_window(svc, &tab_id, &cursor, 0, end).unwrap()),
        ["older", "newer"],
    );
    std::fs::write(
        &path,
        b"{\"uuid\":\"replacement\",\"text\":\"new source\"}\n",
    )
    .unwrap();
    assert!(resume::history_window(svc, &tab_id, &cursor, 0, end).is_none());
}

fn gap_offset(row: &ChatMsg) -> Option<u64> {
    match &row.timeline_marker {
        Some(ChatTimelineMarker::HistoryGap { before_offset, .. }) => Some(*before_offset),
        _ => None,
    }
}

/// Follows gap rows from `first` back to the start, oldest rows first.
fn page_back(
    svc: &ServiceContext,
    tab_id: &str,
    source: ChatHistorySource,
    session_id: &str,
    first: &[ChatMsg],
) -> Vec<String> {
    let mut pages = vec![texts(first)];
    let mut gap = first.iter().find_map(gap_offset);
    while let Some(before) = gap {
        let page = page(svc, tab_id, source, session_id, before).unwrap();
        assert!(page.iter().skip(1).all(|row| gap_offset(row).is_none()));
        gap = page.first().and_then(gap_offset);
        if let Some(next) = gap {
            assert!(next < before, "every page moves strictly older");
        }
        pages.push(texts(&page));
    }
    pages.into_iter().rev().flatten().collect()
}

#[test]
fn repeated_provider_visits_page_within_their_own_boundaries() {
    use crate::multiplexer::types::ProviderSessionVisit;
    use codeterm_types::agent::delivery::SourceRecord;
    use sha2::{Digest, Sha256};
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let mut body = String::new();
    let mut offsets = Vec::new();
    let expected: Vec<String> = (0..600).map(|index| format!("row-{index:04}")).collect();
    for text in &expected {
        offsets.push(body.len() as u64);
        body.push_str(&format!(
            "{}\n",
            serde_json::json!({"uuid":text,"text":text,"pad":"p".repeat(4000)})
        ));
    }
    std::fs::write(root.path().join("archived.jsonl"), body).unwrap();
    let source = super::super::registry::JsonlSource::default();
    let incarnation = match source.observe("archived", &root.path().join("archived.jsonl"), None, 0)
    {
        super::super::registry::SourceObservation::Present {
            incarnation: Some(identity),
            restart: false,
        } => identity.durable_id.into_string(),
        _ => panic!("fixture transcript identity unavailable"),
    };
    let record = |index: usize| SourceRecord::Jsonl {
        incarnation: incarnation.clone(),
        record_start: offsets[index],
        record_row: 0,
    };
    let digest = |index: usize| {
        let chunk = codeterm_plugin::jsonl_window::read_records_from(
            &root.path().join("archived.jsonl"),
            offsets[index],
            1,
        )
        .unwrap();
        format!("{:x}", Sha256::digest(&chunk.bytes))
    };
    let (mut mux, tab_id) = MultiplexerState::new();
    let visit = |id: &str, start_after, end_at, start_digest, end_digest| ContextEpochArchive {
        provider: "gap-fixture".into(),
        cwd: cwd.clone(),
        session_id: "archived".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: id.into(),
            tab_id: tab_id.clone(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 0,
            start_after,
            end_at: Some(end_at),
            end_offset: None,
            start_digest,
            end_digest: Some(end_digest),
            source_identity: Some(incarnation.clone()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    mux.get_tab_mut(&tab_id).unwrap().context_epoch_archives = vec![
        visit("one", None, record(199), None, digest(199)),
        visit(
            "two",
            Some(record(199)),
            record(399),
            Some(digest(199)),
            digest(399),
        ),
    ];
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("gap-fixture".into());
        tab.agent_session_id = Some("archived".into());
        tab.cwd = Some(cwd.clone());
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(PagedProvider));
    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    let rows = super::super::session_segments::archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current",
    );
    let visits: Vec<&[ChatMsg]> = rows
        .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
        .collect();
    let mut handoff_archives = archives.clone();
    handoff_archives[0].provider = "prior-provider".into();
    let incremental = super::super::session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &handoff_archives,
        &handoff_archives[0],
    )
    .unwrap();
    let recent = crate::service::provider_handoff::input::recent_messages(&incremental.messages);
    assert_eq!(texts(&recent), expected[388..400]);
    let reference = &incremental.reference["visits"][0];
    assert_eq!(reference["session_id"], visit_key("two", "archived"));
    let before = reference["before_offset"].as_u64().unwrap();
    let initial = page(
        &fixture.service,
        &tab_id,
        ChatHistorySource::ProviderSession,
        reference["session_id"].as_str().unwrap(),
        before,
    )
    .unwrap();
    assert_eq!(
        page_back(
            &fixture.service,
            &tab_id,
            ChatHistorySource::ProviderSession,
            reference["session_id"].as_str().unwrap(),
            &initial
        ),
        expected[200..400]
    );
    assert!(super::super::session_segments::incremental_handoff(
        &fixture.service,
        "foreign-tab",
        &archives,
        &archives[0],
    )
    .is_err());
    assert_eq!(
        page_back(
            &fixture.service,
            &tab_id,
            ChatHistorySource::ProviderSession,
            &visit_key("one", "archived"),
            visits[0]
        ),
        expected[..200]
    );
    assert_eq!(
        page_back(
            &fixture.service,
            &tab_id,
            ChatHistorySource::ProviderSession,
            &visit_key("two", "archived"),
            visits[1]
        ),
        expected[200..400]
    );
    let current_tab = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let current = super::super::session_segments::current_visit_messages(
        &fixture.service,
        &archives,
        &current_tab,
        Vec::new(),
    )
    .unwrap();
    assert_eq!(
        page_back(
            &fixture.service,
            &tab_id,
            ChatHistorySource::ProviderSession,
            &visit_key("current-two", "archived"),
            &current
        ),
        expected[400..]
    );
    let path = root.path().join("archived.jsonl");
    let mut bytes = std::fs::read(&path).unwrap();
    let offset = offsets[199] as usize;
    bytes[offset + 8] ^= 1;
    std::fs::write(&path, bytes).unwrap();
    assert!(page(
        &fixture.service,
        &tab_id,
        ChatHistorySource::ProviderSession,
        &visit_key("two", "archived"),
        offsets[300]
    )
    .is_err());
}

#[test]
fn an_archived_session_past_the_window_starts_with_a_gap_that_pages_to_its_start() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let pad = "p".repeat(4_000);
    let expected: Vec<String> = (0..600).map(|index| format!("row-{index:04}")).collect();
    let body: String = expected
        .iter()
        .map(|text| {
            format!(
                "{}\n",
                serde_json::json!({"uuid": text, "text": text, "pad": pad})
            )
        })
        .collect();
    std::fs::write(root.path().join("archived.jsonl"), body).unwrap();
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.cwd = Some(cwd.clone());
    tab.context_epoch_archives.push(ContextEpochArchive {
        provider: "gap-fixture".into(),
        cwd,
        session_id: "archived".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ContextReset,
        visit: None,
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    });
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(PagedProvider));
    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();

    let projected = super::super::session_segments::archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "current",
    );
    assert!(projected[0].id.starts_with("provider-session:archived:"));
    assert!(
        gap_offset(&projected[0]).is_some(),
        "truncation is explicit"
    );
    let archived: Vec<ChatMsg> = projected
        .into_iter()
        .take_while(|row| row.system_subtype.as_deref() != Some("context_epoch_boundary"))
        .collect();
    let all = page_back(
        &fixture.service,
        &tab_id,
        ChatHistorySource::ProviderSession,
        "archived",
        &archived,
    );
    assert_eq!(
        all, expected,
        "every archived row is reachable exactly once"
    );

    assert!(page(
        &fixture.service,
        &tab_id,
        ChatHistorySource::ProviderSession,
        "foreign",
        10
    )
    .is_err());
    assert!(page(
        &fixture.service,
        &tab_id,
        ChatHistorySource::ChatBackend,
        "archived",
        10
    )
    .is_err());
}

#[test]
fn a_chat_backend_log_past_the_tail_pages_back_from_its_gap() {
    let plugin = "history-gap-fixture";
    let session = format!("gap-session-{}", std::process::id());
    let path = chatbackend_history::session_path(plugin, &session);
    let _ = std::fs::remove_file(&path);
    let pad = "q".repeat(8_000);
    let expected: Vec<String> = (0..700).map(|index| format!("msg-{index:04}")).collect();
    let mut history = ChatBackendHistory::open_at(path.clone());
    let rows: Vec<ChatMsg> = expected
        .iter()
        .map(|text| ChatMsg {
            id: text.clone(),
            kind: "assistant".into(),
            content: text.clone(),
            tool_result: Some(pad.clone()),
            ..Default::default()
        })
        .collect();
    history.upsert(&rows);
    let (mut mux, tab_id) = MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().backing = TabBacking::ChatBackend {
        plugin_id: plugin.into(),
        session_id: session.clone(),
    };
    let fixture = ServiceFixture::new(mux);

    let tail = chatbackend_history::read_tail(&path).unwrap();
    assert!(tail.truncated());
    let first = bounded(
        ChatHistorySource::ChatBackend,
        &session,
        tail.start_offset,
        tail.messages,
    );
    let all = page_back(
        &fixture.service,
        &tab_id,
        ChatHistorySource::ChatBackend,
        &session,
        &first,
    );
    assert_eq!(all, expected);
    let _ = std::fs::remove_file(path);
}

#[test]
fn incremental_handoff_accepts_host_retained_runtime_visit_and_still_refuses_foreign_or_unowned() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    use std::sync::Arc;

    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let profile_provider = format!("host-retained-{}", uuid::Uuid::new_v4());
    let retained_session = format!("retained-{}", uuid::Uuid::new_v4());
    let empty_session = format!("empty-{}", uuid::Uuid::new_v4());
    let retained_path = chatbackend_history::archive_path(&profile_provider, &retained_session);
    let _ = std::fs::remove_file(&retained_path);

    let mut history = ChatBackendHistory::open_at(retained_path.clone());
    history
        .try_upsert(&[
            ChatMsg {
                id: "handoff-row".into(),
                seq: 0,
                kind: "user".into(),
                content: format!(
                    "<domios from=\"system\" context=\"{}\">opaque handoff</domios>",
                    crate::service::provider_handoff::input::HANDOFF_CONTEXT
                ),
                from_context: Some(crate::service::provider_handoff::input::HANDOFF_CONTEXT.into()),
                ..Default::default()
            },
            ChatMsg {
                id: "user-row".into(),
                seq: 1,
                kind: "user".into(),
                content: "opaque intervening user turn".into(),
                ..Default::default()
            },
            ChatMsg {
                id: "assistant-row".into(),
                seq: 2,
                kind: "assistant".into(),
                content: "opaque intervening assistant reply".into(),
                ..Default::default()
            },
        ])
        .unwrap();

    let target_archive = ContextEpochArchive {
        provider: "gap-fixture".into(),
        cwd: cwd_str.clone(),
        session_id: "prior-stored".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(crate::multiplexer::types::ProviderSessionVisit {
            id: "visit-1".into(),
            tab_id: tab_id.clone(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 1,
            start_after: None,
            end_at: None,
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: Some("identity".into()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let retained_archive = ContextEpochArchive {
        provider: profile_provider.clone(),
        cwd: cwd_str.clone(),
        session_id: retained_session.clone(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: None,
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let empty_archive = ContextEpochArchive {
        provider: profile_provider.clone(),
        cwd: cwd_str.clone(),
        session_id: empty_session.clone(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: None,
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let archives = vec![target_archive.clone(), retained_archive, empty_archive];
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some(cwd_str.clone());
        tab.context_epoch_archives = archives.clone();
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(PagedProvider));
    let manifest = PluginManifest::from_json_str(
        &serde_json::json!({
            "id": profile_provider,
            "version": "1.0.0",
            "displayName": "Host Retained Runtime",
            "binaryName": "placeholder-binary",
            "capabilities": {
                "agentProvider": true,
                "chatBackend": {"enabled": true, "spawnable": true, "sessionConfig": true, "agentTasks": false},
                "agentRuntime": {
                    "runtime": "stdio-jsonrpc",
                    "command": {"binary": "placeholder-binary", "args": []},
                    "launchProfiles": {
                        "profile-a": {
                            "binary": "placeholder-binary",
                            "args": []
                        }
                    },
                    "requestMethods": {"initialize": ["initialize"]},
                    "notificationMethods": []
                }
            },
            "permissions": {
                "subprocess": {"allow": ["placeholder-binary"]}
            }
        })
        .to_string(),
    )
    .unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(
                PluginVm::from_source(&profile_provider, "module.exports = {};".into()).unwrap(),
            ),
        )));

    let incremental = super::super::session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &archives,
        &target_archive,
    )
    .unwrap();
    assert_eq!(
        incremental
            .messages
            .iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        [
            "opaque intervening user turn",
            "opaque intervening assistant reply",
        ]
    );
    assert_eq!(incremental.reference["intervening_visits"], 2);
    assert_eq!(incremental.reference["visits"][0]["source"], "chat_backend");
    assert_eq!(
        incremental.reference["visits"][0]["session_id"],
        retained_session
    );
    assert!(incremental.reference["visits"][0]["before_offset"].is_null());
    assert_eq!(incremental.reference["visits"][1]["source"], "chat_backend");
    assert_eq!(
        incremental.reference["visits"][1]["session_id"],
        empty_session
    );
    assert!(incremental.reference["visits"][1]["before_offset"].is_null());

    // Foreign tab_id is still refused even when intervening visits are host-retained.
    assert!(super::super::session_segments::incremental_handoff(
        &fixture.service,
        "foreign-tab",
        &archives,
        &target_archive,
    )
    .unwrap_err()
    .starts_with("provider_switch_history_unverified:"));

    // Unexpected visit: None on a PTY / non-host-retained provider is still refused.
    let unowned_pty = vec![
        target_archive.clone(),
        ContextEpochArchive {
            provider: "gap-fixture".into(),
            cwd: cwd_str.clone(),
            session_id: "unowned-pty".into(),
            transport: ContextEpochTransport::AgentProvider,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: None,
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        },
    ];
    assert!(super::super::session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &unowned_pty,
        &target_archive,
    )
    .unwrap_err()
    .starts_with("provider_switch_history_unverified:"));

    // Intervening visit owned by another tab is still refused.
    let foreign_visit = vec![
        target_archive.clone(),
        ContextEpochArchive {
            provider: "gap-fixture".into(),
            cwd: cwd_str,
            session_id: "foreign-session".into(),
            transport: ContextEpochTransport::AgentProvider,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: Some(crate::multiplexer::types::ProviderSessionVisit {
                id: "foreign-visit".into(),
                tab_id: "foreign-tab".into(),
                account_id: None,
                account_namespace: None,
                launch_profile: None,
                model: None,
                session_name: None,
                last_used_ms: 2,
                start_after: None,
                end_at: None,
                end_offset: None,
                start_digest: None,
                end_digest: None,
                source_identity: Some("identity".into()),
            }),
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        },
    ];
    assert!(super::super::session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &foreign_visit,
        &target_archive,
    )
    .unwrap_err()
    .starts_with("provider_switch_history_unverified:"));

    let _ = std::fs::remove_file(retained_path);
}
