use super::*;
use crate::agent::chat_types::RichMessage;
use crate::multiplexer::state::MultiplexerState;

#[test]
fn invisible_unscoped_records_do_not_invent_transcript_rows() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let sink = make_flatten_sink(
        fixture.service.lifecycle_journal.clone(),
        &fixture.service,
        fixture.service.mux.clone(),
        0,
        Some("session".into()),
        None,
        None,
    );
    sink.emit(
        &tab,
        vec![RichMessage {
            role: "assistant".into(),
            ..Default::default()
        }],
        100,
        200,
    );
    assert!(fixture.ui.0.lock().is_empty());
    assert!(super::super::host_pty_transcript::read(&fixture.service, &tab, None, None).is_none());
}

#[test]
fn source_read_error_without_progress_emits_an_unranged_visible_message() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let sink = make_flatten_sink(
        fixture.service.lifecycle_journal.clone(),
        &fixture.service,
        fixture.service.mux.clone(),
        0,
        Some("session".into()),
        None,
        None,
    );
    sink.emit(
        &tab,
        vec![RichMessage {
            role: "system".into(),
            record_start: Some(100),
            blocks: vec![crate::agent::chat_types::MessageBlock {
                kind: "text".into(),
                data: serde_json::json!({"text": "opaque source failure", "subtype": "transcript_error"}),
            }],
            ..Default::default()
        }],
        100,
        100,
    );
    let events = fixture.ui.0.lock();
    assert_eq!(events.len(), 1);
    let event = &events[0].1;
    assert_eq!(event["transcript_change"]["upserts"][0]["type"], "system");
    assert_eq!(
        event["transcript_change"]["upserts"][0]["content"],
        "opaque source failure"
    );
    let codeterm_types::host_transcript::HostTranscriptRead::Page { page } =
        super::super::host_pty_transcript::read(&fixture.service, &tab, None, None).unwrap()
    else {
        panic!("authoritative notice page")
    };
    assert_eq!(page.rows.len(), 1);
    assert_eq!(
        page.rows[0].id,
        event["transcript_change"]["upserts"][0]["id"]
    );
}
