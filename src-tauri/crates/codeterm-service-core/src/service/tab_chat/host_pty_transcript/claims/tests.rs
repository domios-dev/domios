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
