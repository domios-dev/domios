use super::*;

fn message(record: u64, kind: &str, data: serde_json::Value) -> RichMessage {
    RichMessage {
        role: "assistant".into(),
        record_start: Some(record),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: kind.into(),
            data,
        }],
        ..Default::default()
    }
}

#[test]
fn large_history_admission_publishes_only_real_reconciliation_to_both_readers() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &[message(
            700,
            "tool_result",
            serde_json::json!({"tool_use_id":"exact","content":"opaque result"}),
        )],
        &range("file", 700, 1000),
        HostTranscriptOlder::Available,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let orphan = initial.rows[0].id.clone();
    let readers = [
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ];
    let listeners: Vec<_> = readers
        .iter()
        .map(|reader| {
            let reader = reader.clone();
            fixture
                .ui
                .listen(&format!("tab-chat-msg-{tab}"), move |payload| {
                    reader.lock().push(payload["transcript_change"].clone());
                })
        })
        .collect();
    let mut messages: Vec<_> = (1..=600)
        .map(|record| message(record, "text", serde_json::json!({"text":"opaque history"})))
        .collect();
    messages.push(message(
        650,
        "tool_use",
        serde_json::json!({"id":"exact","name":"opaque-tool","input":{}}),
    ));
    let captured = cut(&fixture.service, &tab);
    let page = backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &messages,
        &range("file", 0, 700),
        HostTranscriptOlder::Complete,
        &captured,
        None,
    )
    .unwrap();
    assert_eq!(page.rows.len(), 200);
    assert_eq!(page.older, HostTranscriptOlder::Available);
    assert_eq!(page.revision, initial.revision + 2);
    let completed = page.rows.last().unwrap();
    assert_eq!(completed.tool_result.as_deref(), Some("opaque result"));
    assert!(
        page.rows
            .iter()
            .try_fold(0usize, |total, row| {
                super::super::super::host_page_edge::row_bytes(row).map(|size| total + size)
            })
            .unwrap()
            <= 1024 * 1024
    );
    for reader in &readers {
        let changes = reader.lock();
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0]["upserts"][0]["id"], completed.id);
        assert_eq!(changes[1]["removals"], serde_json::json!([orphan]));
    }
    let anchor = &page.rows[0];
    let next_cut = cut(&fixture.service, &tab);
    let next = backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &messages,
        &range("file", 0, 700),
        HostTranscriptOlder::Complete,
        &next_cut,
        Some(anchor.seq),
    )
    .unwrap();
    assert_eq!(next.rows.len(), 200);
    assert!(next.rows.iter().all(|row| row.seq < anchor.seq));
    assert_eq!(next.revision, page.revision);
    for reader in &readers {
        assert_eq!(reader.lock().len(), 2);
    }
    let held = slot(&fixture.service, &tab);
    let mut owner = held.lock();
    let source = owner.as_mut().unwrap();
    assert_eq!(source.served.get(&anchor.id), Some(&anchor.seq));
    source.forget_row(anchor.seq);
    assert_eq!(source.served.get(&anchor.id), Some(&anchor.seq));
    source.forget_served(&anchor.id);
    assert!(!source.served.contains_key(&anchor.id));
    drop(owner);
    for listener in listeners {
        fixture.ui.unlisten(listener);
    }
}

#[test]
fn a_single_immutable_member_can_be_read_before_a_served_record_fragment() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Available, true);
    let before = source.revision;
    let members = vec![row("first", 1024, "user"), row("second", 1025, "user")];
    let (page, _, _) = source
        .ingest_rows(members, true, true, false, served::Selection::Before(1025))
        .unwrap();
    assert_eq!(
        page.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        vec!["first"]
    );
    assert_eq!(source.revision, before);
    let (page, _, _) = source
        .ingest_rows(
            vec![row("third", 2048, "assistant")],
            true,
            true,
            false,
            served::Selection::Tail,
        )
        .unwrap();
    assert_eq!(page[0].id, "third");
    assert_eq!(source.revision, before);
}
