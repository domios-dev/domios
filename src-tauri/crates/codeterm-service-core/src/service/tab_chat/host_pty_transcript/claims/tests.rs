use super::*;
use crate::service::chat_send_transaction::{ChatSendState, MatchedRow};

fn status(tab: &str, record: SourceRecord) -> ChatSendStatus {
    ChatSendStatus {
        send_id: "exact-send".into(),
        tab_id: tab.into(),
        state: ChatSendState::Sent,
        error: None,
        ledger_id: "ledger".into(),
        sequence: 1,
        retained_from: 1,
        correlation_id: None,
        pending_reason: None,
        system_send: None,
        matched_row: Some(MatchedRow {
            source: SourceRowRef {
                source_session_id: "session".into(),
                record,
            },
            ordinal: 1,
        }),
    }
}

#[test]
fn remap_publishes_exact_identity_before_delivery_can_be_announced() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let record = SourceRecord::Jsonl {
        incarnation: "file".into(),
        record_start: 10,
        record_row: 0,
    };
    let mut source = Source::new("file".into(), HostTranscriptOlder::Complete, true);
    source.binding = Some(("session".into(), None));
    let input = ChatMsg {
        id: "provider-input".into(),
        seq: 10 * 1024,
        kind: "user".into(),
        source_record: Some(record.clone()),
        ..Default::default()
    };
    source.ingest(vec![input.clone()], false).unwrap();
    *slot(&fixture.service, &tab).lock() = Some(source);
    remap_claims(
        &fixture.service,
        &tab,
        "session",
        None,
        &[status(&tab, record)],
    )
    .unwrap();
    let HostTranscriptRead::Page { page } = read(&fixture.service, &tab, None, None).unwrap()
    else {
        panic!("authoritative page")
    };
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].id, "exact-send");
    assert_eq!(page.rows[0].seq, input.seq);
    let events = fixture.ui.0.lock();
    assert!(events
        .iter()
        .any(|(_, event)| event["transcript_change"]["removals"]
            == serde_json::json!(["provider-input"])));
    assert!(events
        .iter()
        .any(|(_, event)| event["transcript_change"]["upserts"][0]["id"] == "exact-send"));
    drop(events);
    let held = slot(&fixture.service, &tab);
    let mut owner = held.lock();
    let source = owner.as_mut().unwrap();
    source.ingest(vec![input], false).unwrap();
    assert_eq!(
        source.page().rows[0].id,
        "exact-send",
        "a delayed provider projection cannot restore the removed identity"
    );
}

#[test]
fn missing_foreign_and_many_to_one_claims_are_rejected_before_remap() {
    let mut source = Source::new("structured".into(), HostTranscriptOlder::Complete, false);
    source
        .ingest(
            vec![ChatMsg {
                id: "item".into(),
                seq: 1,
                kind: "user".into(),
                ..Default::default()
            }],
            false,
        )
        .unwrap();
    let valid = status(
        "tab",
        SourceRecord::Structured {
            thread_id: "session".into(),
            item_id: "item".into(),
        },
    );
    assert_eq!(
        resolve(&source, "session", std::slice::from_ref(&valid)).unwrap()[0].id,
        "exact-send"
    );
    let missing = status(
        "tab",
        SourceRecord::Structured {
            thread_id: "session".into(),
            item_id: "missing".into(),
        },
    );
    assert!(resolve(&source, "session", &[missing]).is_err());
    assert!(resolve(&source, "other-session", std::slice::from_ref(&valid)).is_err());
    let mut duplicate = valid.clone();
    duplicate.send_id = "other-send".into();
    assert!(resolve(&source, "session", &[valid, duplicate]).is_err());
    assert_eq!(source.page().rows[0].id, "item");
}

#[test]
fn a_structured_memory_cut_preserves_the_surviving_members_group_identity() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let prefix: Vec<_> = (0..MAX_ROWS - 1)
        .map(|n| ChatMsg {
            id: format!("padding-{n}"),
            kind: "assistant".into(),
            content: "padding".into(),
            ..Default::default()
        })
        .collect();
    seed_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        &prefix,
        Some("cursor-1"),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let members: Vec<_> = ["send-a", "send-b"]
        .into_iter()
        .map(|id| ChatMsg {
            id: id.into(),
            kind: "user".into(),
            content: format!("body-{id}"),
            runtime_source_item_id: Some("provider-batch".into()),
            attachments: Some(vec![codeterm_types::agent::chat_types::ChatAttachment {
                id: format!("attachment-{id}"),
                mime_type: "image/png".into(),
                ..Default::default()
            }]),
            ..Default::default()
        })
        .collect();
    publish_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        &members,
        Some("cursor-1"),
        Some("cursor-2"),
    )
    .unwrap();
    let HostTranscriptRead::Page { page: before } =
        read(&fixture.service, &tab, None, None).unwrap()
    else {
        panic!("retained cut")
    };
    assert_eq!(before.older, HostTranscriptOlder::Lost);
    assert_eq!(before.rows.len(), 1);
    assert_eq!(before.rows[0].id, "send-b");
    publish_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        &[ChatMsg {
            id: "provider-batch".into(),
            kind: "user".into(),
            content: "combined record".into(),
            ..Default::default()
        }],
        Some("cursor-2"),
        Some("cursor-3"),
    )
    .unwrap();
    let HostTranscriptRead::Page { page: after } =
        read(&fixture.service, &tab, None, None).unwrap()
    else {
        panic!("retained member")
    };
    assert_eq!(after.rows, before.rows);
}

#[test]
fn repeated_structured_batch_preserves_each_claimed_members_body_and_attachments() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let member = |id: &str, body: &str, attachment: &str| ChatMsg {
        id: id.into(),
        kind: "user".into(),
        content: body.into(),
        runtime_source_item_id: Some("provider-batch".into()),
        attachments: Some(vec![codeterm_types::agent::chat_types::ChatAttachment {
            id: attachment.into(),
            mime_type: "image/png".into(),
            ..Default::default()
        }]),
        ..Default::default()
    };
    let members = vec![
        member("send-a", "first body", "A"),
        member("send-b", "second body", "B"),
    ];
    publish_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        &members,
        None,
        Some("cursor-1"),
    )
    .unwrap();
    let HostTranscriptRead::Page { page: initial } =
        read(&fixture.service, &tab, None, None).unwrap()
    else {
        panic!("initial member page")
    };
    publish_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        &[ChatMsg {
            id: "provider-batch".into(),
            kind: "user".into(),
            content: "combined provider update".into(),
            attachments: Some(
                members
                    .iter()
                    .flat_map(|row| row.attachments.clone().unwrap())
                    .collect(),
            ),
            ..Default::default()
        }],
        Some("cursor-1"),
        Some("cursor-2"),
    )
    .unwrap();
    let page = seed_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        &[ChatMsg {
            id: "provider-batch".into(),
            kind: "user".into(),
            content: "combined provider update".into(),
            ..Default::default()
        }],
        Some("cursor-2"),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_eq!(page.rows, initial.rows);
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.rows[0].id, "send-a");
    assert_eq!(page.rows[1].id, "send-b");
}

#[test]
fn structured_publish_and_reattach_resolve_the_retained_provider_alias_before_ordering() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let input = ChatMsg {
        id: "item".into(),
        kind: "user".into(),
        content: "initial".into(),
        ..Default::default()
    };
    let page = seed_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        std::slice::from_ref(&input),
        Some("cursor-1"),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let seq = page.rows[0].seq;
    let claim = status(
        &tab,
        SourceRecord::Structured {
            thread_id: "session".into(),
            item_id: "item".into(),
        },
    );
    remap_claims(&fixture.service, &tab, "session", None, &[claim]).unwrap();
    let mut updated = input.clone();
    updated.content = "updated".into();
    publish_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        std::slice::from_ref(&updated),
        Some("cursor-1"),
        Some("cursor-2"),
    )
    .unwrap();
    let page = seed_structured(
        &fixture.service,
        &tab,
        "session",
        None,
        &[updated],
        Some("cursor-2"),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_eq!(
        page.rows.len(),
        1,
        "reattach keeps one row after a repeated provider input"
    );
    assert_eq!(page.rows[0].id, "exact-send");
    assert_eq!(page.rows[0].seq, seq);
    assert_eq!(page.rows[0].content, "updated");
    let held = slot(&fixture.service, &tab);
    let owner = held.lock();
    assert_eq!(owner.as_ref().unwrap().aliases.len(), 1);
    assert_eq!(owner.as_ref().unwrap().positions.len(), 1);
}
