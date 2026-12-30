use super::*;

fn row(id: &str, seq: i64, kind: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: kind.into(),
        ..Default::default()
    }
}

#[test]
fn file_retention_keeps_group_identity_after_its_first_member_leaves_memory() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Available, true);
    let member = |id: &str, seq| ChatMsg {
        id: id.into(),
        seq,
        kind: "user".into(),
        content: format!("body-{id}"),
        runtime_source_item_id: Some("provider-batch".into()),
        ..Default::default()
    };
    source
        .ingest(vec![member("send-a", 1), member("send-b", 2)], false)
        .unwrap();
    source
        .ingest(
            (3..MAX_ROWS as i64 + 2)
                .map(|seq| row(&format!("padding-{seq}"), seq, "assistant"))
                .collect(),
            false,
        )
        .unwrap();
    assert!(!source.positions.contains_key("send-a"));
    let retained = source.rows[&2].clone();
    let canonical = source.canonical_input_rows(&[ChatMsg {
        id: "provider-batch".into(),
        kind: "user".into(),
        content: "combined record".into(),
        ..Default::default()
    }]);
    assert_eq!(canonical, vec![retained]);
    assert!(source.canonical_row("provider-batch").is_none());
}

#[test]
fn a_page_and_resume_changes_use_one_committed_revision() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Complete, true);
    source
        .ingest(vec![row("first", 1024, "user")], false)
        .unwrap();
    let page = source.page();
    let mut changed = row("first", 0, "user");
    changed.content = "opaque update".into();
    source.ingest(vec![changed], false).unwrap();
    let changes = source.changes(page.revision).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].revision, source.page().revision);
    assert_eq!(source.page().rows[0].seq, 1024);
    source.ingest(page.rows, true).unwrap();
    assert_eq!(source.page().rows[0].content, "opaque update");
}

#[test]
fn older_call_replaces_served_orphan_with_exact_completed_call() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Available, true);
    let mut result = row("result", 2048, "tool_result");
    result.tool_id = Some("exact".into());
    result.tool_result = Some("opaque result".into());
    source.ingest(vec![result], false).unwrap();
    let before = source.revision;
    let mut call = row("call", 1024, "tool_call");
    call.tool_id = Some("exact".into());
    source.ingest(vec![call], true).unwrap();
    let page = source.page();
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].id, "call");
    assert_eq!(page.rows[0].tool_result.as_deref(), Some("opaque result"));
    assert!(source
        .changes(before)
        .unwrap()
        .iter()
        .any(|change| change.removals == vec!["result"]));
}

#[test]
fn a_new_source_cut_cannot_resume_a_previous_visit() {
    let mut a = Source::new("A".into(), HostTranscriptOlder::Complete, true);
    a.ingest(vec![row("first", 1, "user")], false).unwrap();
    let previous = a.page();
    let b = Source::new("B".into(), HostTranscriptOlder::Complete, true);
    let again = Source::new("A".into(), HostTranscriptOlder::Complete, true);
    assert_ne!(previous.epoch, b.epoch);
    assert_ne!(previous.epoch, again.epoch);
    assert!(again
        .journal
        .since(&previous.epoch, previous.revision, again.revision)
        .is_none());
}

fn range(incarnation: &str, start_offset: u64, offset: u64) -> SourceRange {
    use super::super::registry::{BootIncarnationId, DurableFileId, SourceIncarnation};
    SourceRange {
        start_offset,
        offset,
        incarnation: Some(SourceIncarnation {
            boot_id: BootIncarnationId::new_for_test(incarnation),
            durable_id: DurableFileId::new_for_test(incarnation),
            absence_witness: None,
        }),
    }
}

#[test]
fn backfill_publishes_orphan_replacement_to_both_readers_before_returning_page() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let cut_range = range("original-file", 20, 40);
    let mut source = Source::new(
        file::identity(session, None, &cut_range).unwrap(),
        HostTranscriptOlder::Available,
        true,
    );
    source.seed_boundary = Some(20);
    source.through = 40;
    let mut result = row("result", 30 * 1024, "tool_result");
    result.tool_id = Some("exact".into());
    result.tool_result = Some("opaque result".into());
    source.ingest(vec![result], false).unwrap();
    let initial = source.page();
    *slot(&fixture.service, &tab).lock() = Some(source);
    let readers = [
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ];
    let mut listeners = Vec::new();
    for reader in &readers {
        let reader = reader.clone();
        listeners.push(
            fixture
                .ui
                .listen(&format!("tab-chat-msg-{tab}"), move |payload| {
                    reader.lock().push(payload["transcript_change"].clone());
                }),
        );
    }
    let call = RichMessage {
        role: "assistant".into(),
        record_start: Some(10),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: "tool_use".into(),
            data: serde_json::json!({"id":"exact","name":"opaque-tool","input":{}}),
        }],
        ..Default::default()
    };
    let page = backfill_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &[call],
        &range("original-file", 10, 20),
        HostTranscriptOlder::Complete,
    )
    .unwrap();
    for reader in &readers {
        let changes = reader.lock();
        assert!(
            changes
                .iter()
                .any(|change| change["removals"] == serde_json::json!(["result"])),
            "each attached reader receives the orphan removal"
        );
        assert!(
            changes
                .iter()
                .filter_map(|change| change["upserts"].as_array())
                .flatten()
                .any(|row| row["toolResult"] == "opaque result"),
            "each attached reader receives the exact completed call"
        );
        assert_eq!(changes.last().unwrap()["revision"], page.revision);
    }
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].tool_result.as_deref(), Some("opaque result"));
    for listener in listeners {
        fixture.ui.unlisten(listener);
    }
}

#[test]
fn older_reads_reject_rotated_files_and_cannot_follow_the_live_cursor() {
    let original = range("old-file", 20, 40);
    let identity = file::identity("session", None, &original).unwrap();
    let mut source = Source::new(identity.clone(), HostTranscriptOlder::Available, true);
    source.seed_boundary = Some(20);
    source.through = 100;
    assert!(source
        .validate_backfill(&source.epoch, &identity, 20)
        .is_ok());
    assert!(source
        .validate_backfill(&source.epoch, &identity, 30)
        .is_err());
    let replacement = range("new-file", 0, 10);
    let replacement_identity = file::identity("session", None, &replacement).unwrap();
    assert!(
        source
            .validate_backfill(&source.epoch, &replacement_identity, replacement.offset)
            .is_err(),
        "a shorter replacement still belongs to another incarnation"
    );
}

#[test]
fn exact_source_claims_preserve_single_input_and_digest_member_send_ids() {
    use crate::service::chat_send_transaction::{
        MatchedRow, SendRowClaim, SourceRecord, SourceRowRef,
    };
    let record = SourceRecord::Jsonl {
        incarnation: "file".into(),
        record_start: 10,
        record_row: 0,
    };
    let claim = SendRowClaim {
        send_id: "exact-send".into(),
        tab_id: "tab".into(),
        client_token: None,
        ledger_sequence: 1,
        matched_row: MatchedRow {
            source: SourceRowRef {
                source_session_id: "own-session".into(),
                record: record.clone(),
            },
            ordinal: 1,
        },
    };
    for original in ["provider-input", "exact-send"] {
        let mut input = row(original, 10 * 1024, "user");
        input.source_record = Some(record.clone());
        let mut rows = vec![input];
        file::apply_claims("own-session", &mut rows, std::slice::from_ref(&claim));
        assert_eq!(rows[0].id, "exact-send");
        assert_eq!(rows[0].seq, 10 * 1024);
    }
    let mut foreign = row("provider-input", 10 * 1024, "user");
    foreign.source_record = Some(record);
    let mut rows = vec![foreign];
    file::apply_claims("another-session", &mut rows, &[claim]);
    assert_eq!(rows[0].id, "provider-input");
}

#[test]
fn a_historical_joined_record_keeps_its_complete_text_under_the_first_exact_claim() {
    use crate::service::chat_send_transaction::{
        MatchedRow, SendRowClaim, SourceRecord, SourceRowRef,
    };
    let record = SourceRecord::Jsonl {
        incarnation: "file".into(),
        record_start: 10,
        record_row: 0,
    };
    let claim = |id: &str, ordinal| SendRowClaim {
        send_id: id.into(),
        tab_id: "tab".into(),
        client_token: None,
        ledger_sequence: ordinal as u64,
        matched_row: MatchedRow {
            source: SourceRowRef {
                source_session_id: "session".into(),
                record: record.clone(),
            },
            ordinal,
        },
    };
    let mut input = row("provider-record", 10 * 1024, "user");
    input.content = "opaque full joined input\nwith every stored member".into();
    input.source_record = Some(record.clone());
    let full_text = input.content.clone();
    let mut rows = vec![input];
    file::apply_claims(
        "session",
        &mut rows,
        &[claim("second-send", 2), claim("first-send", 1)],
    );
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "first-send");
    assert_eq!(rows[0].content, full_text);
    assert_eq!(rows[0].seq, 10 * 1024);
}
