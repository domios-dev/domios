use super::*;

fn message(record: u64, body: &str) -> RichMessage {
    RichMessage {
        role: "assistant".into(),
        record_start: Some(record),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: "text".into(),
            data: serde_json::json!({"text":body}),
        }],
        ..Default::default()
    }
}

#[test]
fn a_captured_file_cut_reads_committed_live_records_above_the_initial_seed() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &[message(10, "seed")],
        &range("file", 0, 20),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let live = message(30, "live record");
    publish_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&live),
        &range("file", 20, 40),
    )
    .unwrap();
    let captured = cut(&fixture.service, &tab);
    assert_eq!(captured.through, 40);
    let page = backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        std::slice::from_ref(&live),
        &range("file", 20, 40),
        HostTranscriptOlder::Available,
        &captured,
        None,
    )
    .unwrap();
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].content, "live record");
    assert_eq!(page.epoch, initial.epoch);
    assert!(backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &[],
        &range("file", 20, 41),
        HostTranscriptOlder::Available,
        &captured,
        None
    )
    .is_err());
}

#[test]
fn deferred_file_cut_rejects_updated_and_omitted_rows_and_reuses_current_overrides() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let stored = message(10, "stored body");
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&stored),
        &range("file", 0, 100),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let before_update = cut(&fixture.service, &tab);
    let mut updated = initial.rows[0].clone();
    updated.content = "current body".into();
    publish_sourced_rows(
        &fixture.service,
        &tab,
        session,
        None,
        vec![updated],
        &range("file", 0, 100),
    )
    .unwrap();
    let revision = cut(&fixture.service, &tab).revision;
    assert!(backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        std::slice::from_ref(&stored),
        &range("file", 0, 50),
        HostTranscriptOlder::Complete,
        &before_update,
        None
    )
    .is_err());
    assert_eq!(cut(&fixture.service, &tab).revision, revision);
    let current = cut(&fixture.service, &tab);
    let page = backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        std::slice::from_ref(&stored),
        &range("file", 0, 50),
        HostTranscriptOlder::Complete,
        &current,
        None,
    )
    .unwrap();
    assert_eq!(page.rows[0].content, "current body");
    let before_member = cut(&fixture.service, &tab);
    publish_sourced_rows(
        &fixture.service,
        &tab,
        session,
        None,
        vec![row("late-member", 20 * 1024, "assistant")],
        &range("file", 0, 100),
    )
    .unwrap();
    assert!(backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &[stored],
        &range("file", 0, 50),
        HostTranscriptOlder::Complete,
        &before_member,
        None
    )
    .is_err());
}

#[test]
fn a_source_reset_during_file_io_cannot_be_stamped_as_the_previous_epoch() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let stored = message(10, "opaque body");
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&stored),
        &range("file", 0, 100),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let captured = cut(&fixture.service, &tab);
    invalidate(&fixture.service, &tab, session, None);
    let replacement = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&stored),
        &range("file", 0, 100),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_ne!(replacement.epoch, initial.epoch);
    assert!(backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &[stored],
        &range("file", 0, 50),
        HostTranscriptOlder::Complete,
        &captured,
        None
    )
    .is_err());
    assert_eq!(
        cut(&fixture.service, &tab).epoch.as_deref(),
        Some(replacement.epoch.as_str())
    );
}
