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
        cut_off_user: None,
        cut_off_answer: None,
    }
}

#[test]
fn archive_cursor_stays_in_its_session_until_that_visit_is_exhausted() {
    let archives = [
        archive("earlier", false),
        archive("empty", true),
        archive("latest", false),
    ];
    let latest = archive_key(2, &archives[2]);
    let earlier = archive_key(0, &archives[0]);
    let initial = archived_history_gap("tab", &archives).unwrap();
    assert_eq!(initial.id, format!("history-gap:{latest}:0"));

    let mut partial = vec![
        history_gap::marker(ChatHistorySource::ProviderSession, "latest", 40),
        ChatMsg {
            id: "latest-message".into(),
            ..Default::default()
        },
    ];
    continue_archive_page(&mut partial, &latest, "tab", &archives[..2]);
    assert!(matches!(
        &partial[0].timeline_marker,
        Some(ChatTimelineMarker::HistoryGap { session_id, before_offset: 40, cursor, .. })
            if session_id == &latest && cursor.as_deref() == Some(ARCHIVED_VISIT_CURSOR)
    ));
    assert_eq!(partial[1].id, "latest-message");

    partial.remove(0);
    continue_archive_page(&mut partial, &latest, "tab", &archives[..2]);
    assert_eq!(partial[0].id, format!("history-gap:{earlier}:0"));
    assert_eq!(partial[1].id, "latest-message");
}

#[test]
fn repeated_native_session_ids_resolve_to_distinct_archive_entries() {
    let first = archive("shared", false);
    let second = ContextEpochArchive {
        provider: "different".into(),
        cwd: "/different".into(),
        ..first.clone()
    };
    let archives = [first, second];
    let source = ChatHistorySource::ProviderSession;
    let first_key = archive_key(0, &archives[0]);
    let second_key = archive_key(1, &archives[1]);
    assert_ne!(first_key, second_key);
    assert_eq!(
        resolve_archive(&archives, "tab", source, &second_key),
        Some((1, &archives[1]))
    );
    assert_eq!(
        resolve_archive(&archives, "tab", source, &first_key),
        Some((0, &archives[0]))
    );
    assert!(resolve_archive(&archives[..1], "tab", source, &second_key).is_none());
    assert!(
        resolve_archive(&archives, "tab", ChatHistorySource::ChatBackend, &first_key).is_none()
    );
}

#[test]
fn scope_archived_preserves_native_session_ownership_alongside_archive_key() {
    let entry = archive("archived-epoch-2", false);
    let key = archive_key(1, &entry);
    let mut row = ChatMsg {
        id: "turn-1".into(),
        kind: "user".into(),
        content: "yes".into(),
        ..Default::default()
    };
    scope_archived(&mut row, &key, &entry.session_id);
    assert_eq!(row.id, format!("provider-session:{key}:turn-1"));
    assert_eq!(row.source_session_id.as_deref(), Some("archived-epoch-2"));

    let mut gap = history_gap::marker(ChatHistorySource::ProviderSession, &key, 40);
    scope_archived(&mut gap, &key, &entry.session_id);
    assert_eq!(gap.source_session_id, None);
}
