use super::*;

#[test]
fn host_attach_echoes_the_reader_lease_and_keeps_all_rows_inside_the_owner_envelope() {
    let (mut mux, tab) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().pending_greeting = Some("opaque greeting".into());
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let service = std::sync::Arc::new(fixture.service.clone());
    let result =
        chat_start_host_core(&service, tab.clone(), "reader-A".into(), None, false).unwrap();
    assert_eq!(result.subscription_id.as_deref(), Some("reader-A"));
    assert!(result.messages.is_none());
    assert!(result.archived_messages.is_none());
    assert!(result.text.is_empty());
    let Some(HostTranscriptRead::Page { page }) = result.transcript else {
        panic!("expected owning transcript")
    };
    assert!(result.pending);
    assert!(page.rows.is_empty());
    assert_eq!(
        page.older,
        codeterm_types::host_transcript::HostTranscriptOlder::Complete
    );
    let known = HostTranscriptCut {
        epoch: page.epoch,
        revision: page.revision,
    };
    let second =
        chat_start_host_core(&service, tab, "reader-B".into(), Some(known), false).unwrap();
    assert_eq!(second.subscription_id.as_deref(), Some("reader-B"));
    assert!(
        matches!(second.transcript, Some(HostTranscriptRead::Page { page }) if page.rows.is_empty())
    );
}
