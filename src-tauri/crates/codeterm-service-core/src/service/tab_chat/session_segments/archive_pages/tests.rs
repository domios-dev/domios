use super::*;

fn archive(session_id: &str, empty: bool) -> ContextEpochArchive {
    ContextEpochArchive {
        provider: "fixture".into(),
        cwd: String::new(),
        session_id: session_id.into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: Default::default(),
        visit: None,
        empty,
    }
}

#[test]
fn archive_cursor_stays_in_its_session_until_that_visit_is_exhausted() {
    let archives = [
        archive("earlier", false),
        archive("empty", true),
        archive("latest", false),
    ];
    let initial = archived_history_gap("tab", &archives).unwrap();
    assert_eq!(initial.id, "history-gap:latest:0");

    let mut partial = vec![
        history_gap::marker(ChatHistorySource::ProviderSession, "latest", 40),
        ChatMsg {
            id: "latest-message".into(),
            ..Default::default()
        },
    ];
    continue_archive_page(&mut partial, "latest", "tab", &archives[..2]);
    assert!(matches!(
        &partial[0].timeline_marker,
        Some(ChatTimelineMarker::HistoryGap { session_id, before_offset: 40, cursor, .. })
            if session_id == "latest" && cursor.as_deref() == Some(ARCHIVED_VISIT_CURSOR)
    ));
    assert_eq!(partial[1].id, "latest-message");

    partial.remove(0);
    continue_archive_page(&mut partial, "latest", "tab", &archives[..2]);
    assert_eq!(partial[0].id, "history-gap:earlier:0");
    assert_eq!(partial[1].id, "latest-message");
}
