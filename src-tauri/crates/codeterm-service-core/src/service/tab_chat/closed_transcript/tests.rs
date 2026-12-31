// WHAT: resolving a closed tab's transcript from its record.
// WHY: host-kept sessions have no provider store to fall back on once closed.
// ORACLE: every retained row returns in order; an absent one is honestly missing.
use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::tab_chat::chatbackend_history::ChatBackendHistory;
use crate::service::test_fixture::ServiceFixture;

fn row(id: &str, seq: i64, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: "assistant".into(),
        content: content.into(),
        ..Default::default()
    }
}

fn record(provider: &str, session: &str) -> ClosedTranscript {
    ClosedTranscript {
        tab_id: "closed-tab".into(),
        provider: provider.into(),
        session_id: session.into(),
        cwd: String::new(),
        provenance_captured: true,
        account_id: None,
        account_namespace: None,
        launch_profile: None,
        chat_backend: false,
        parent_tab_id: None,
        team_id: None,
        title: String::new(),
        role: None,
        model: None,
        closed_at: 0,
        archives: Vec::new(),
    }
}

fn unique(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4())
}

#[test]
fn a_host_kept_session_reads_every_retained_row_in_order() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let (provider, session) = (unique("closed-provider"), unique("session"));
    ChatBackendHistory::open_at(chatbackend_history::archive_path(&provider, &session))
        .try_upsert(&[row("one", 0, "first"), row("two", 1, "second")])
        .unwrap();
    let all = snapshot(&fixture.service, &record(&provider, &session), 0).unwrap();
    assert_eq!(all.count, 2);
    assert!(!all.truncated);
    assert_eq!(
        all.messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>(),
        ["first", "second"]
    );
    let tail = snapshot(&fixture.service, &record(&provider, &session), 1).unwrap();
    assert_eq!(tail.count, 2);
    assert_eq!(tail.messages.len(), 1);
    assert_eq!(tail.messages[0].id, "two");
}

#[test]
fn a_closed_chat_keeps_large_images_and_exact_pages_reach_the_reply_behind_them() {
    use codeterm_types::host_transcript::HostTranscriptTarget;
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let (provider, session) = (unique("closed-images"), unique("session"));
    let path = chatbackend_history::archive_path(&provider, &session);
    let mut rows = vec![
        row("answer", 0, "reply behind images"),
        row("image-1", 1, ""),
        row("image-2", 2, ""),
    ];
    for row in &mut rows[1..] {
        row.image_data = Some("x".repeat(3 * 1024 * 1024));
    }
    ChatBackendHistory::open_at(path.clone())
        .try_upsert(&rows)
        .unwrap();
    let closed = snapshot(&fixture.service, &record(&provider, &session), 0).unwrap();
    assert_eq!(
        closed
            .messages
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["answer", "image-1", "image-2"]
    );
    assert_eq!(
        closed
            .messages
            .last()
            .unwrap()
            .image_data
            .as_ref()
            .unwrap()
            .len(),
        3 * 1024 * 1024
    );
    let paths = [path];
    let older = chatbackend_history::retained::page_at_id(
        &paths,
        &HostTranscriptTarget::Before {
            id: "image-2".into(),
        },
        200,
        1024 * 1024,
        0,
    )
    .unwrap()
    .unwrap();
    assert_eq!(older.messages[0].id, "image-1");
    let first = chatbackend_history::retained::page_at_id(
        &paths,
        &HostTranscriptTarget::Before {
            id: "image-1".into(),
        },
        200,
        1024 * 1024,
        0,
    )
    .unwrap()
    .unwrap();
    assert_eq!(first.messages[0].id, "answer");
    let newer = chatbackend_history::retained::page_at_id(
        &paths,
        &HostTranscriptTarget::After {
            id: "answer".into(),
        },
        200,
        1024 * 1024,
        0,
    )
    .unwrap()
    .unwrap();
    assert_eq!(newer.messages[0].id, "image-1");
    let around = chatbackend_history::retained::page_at_id(
        &paths,
        &HostTranscriptTarget::Around {
            id: "image-2".into(),
        },
        200,
        1024 * 1024,
        0,
    )
    .unwrap()
    .unwrap();
    assert_eq!(around.messages[0].id, "image-2");
}

#[test]
fn an_oversized_closed_image_keeps_the_row_readable_with_its_exact_identity() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let (provider, session) = (unique("closed-oversized"), unique("session"));
    let mut image = row("exact-image", 7, "");
    image.image_data = Some("opaque-small-image".into());
    let mut history =
        ChatBackendHistory::open_at(chatbackend_history::archive_path(&provider, &session));
    history.try_upsert(&[image.clone()]).unwrap();
    let before = snapshot(&fixture.service, &record(&provider, &session), 0).unwrap();
    assert_eq!(before.messages.len(), 1);
    assert_eq!(before.messages[0].id, "exact-image");
    image.image_data = Some("x".repeat(20 * 1024 * 1024));
    history.try_upsert(&[image]).unwrap();
    let closed = snapshot(&fixture.service, &record(&provider, &session), 0).unwrap();
    assert_eq!(closed.messages.len(), 1);
    assert_eq!(closed.messages[0].id, "exact-image");
    assert_eq!(closed.messages[0].seq, before.messages[0].seq);
    assert!(closed.messages[0]
        .image_data
        .as_deref()
        .unwrap()
        .starts_with("[image omitted:"));
}

#[test]
fn a_session_with_no_retained_transcript_is_missing_not_empty() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let error = snapshot(
        &fixture.service,
        &record(&unique("removed-provider"), &unique("session")),
        0,
    )
    .err()
    .unwrap();
    assert_eq!(
        StoredHistoryFailure::from_error(&error),
        Some(StoredHistoryFailure::Missing)
    );
}

#[test]
fn a_record_without_a_session_reads_empty() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let read = snapshot(&fixture.service, &record("provider", ""), 0).unwrap();
    assert_eq!(read.count, 0);
}

#[test]
fn retention_removes_only_session_logs_no_live_tab_resumed() {
    let (mut mux, root) = MultiplexerState::new();
    let (provider, gone, resumed) = (unique("closed-provider"), unique("gone"), unique("resumed"));
    mux.get_tab_mut(&root).unwrap().agent_session_id = Some(resumed.clone());
    let store = crate::multiplexer::state::ClosedTabsStore::in_memory();
    mux.attach_closed_store(store.clone());
    let fixture = ServiceFixture::new(mux);
    let paths = [&gone, &resumed].map(|session| {
        let path = chatbackend_history::archive_path(&provider, session);
        ChatBackendHistory::open_at(path.clone())
            .try_upsert(&[row("one", 0, "body")])
            .unwrap();
        path
    });
    let filler: Vec<ClosedTranscript> = (0..=crate::multiplexer::state::CLOSED_GROUP_CAP)
        .map(|index| ClosedTranscript {
            tab_id: format!("filler-{index}"),
            closed_at: index as u64 + 10,
            ..record(&provider, &format!("filler-session-{index}"))
        })
        .collect();
    store
        .insert_transcripts(&[
            ClosedTranscript {
                tab_id: "gone-tab".into(),
                closed_at: 1,
                ..record(&provider, &gone)
            },
            ClosedTranscript {
                tab_id: "resumed-tab".into(),
                closed_at: 2,
                ..record(&provider, &resumed)
            },
        ])
        .unwrap();
    store.insert_transcripts(&filler).unwrap();
    forget_evicted(&fixture.service);
    assert!(!paths[0].exists());
    assert!(paths[1].exists());
}
