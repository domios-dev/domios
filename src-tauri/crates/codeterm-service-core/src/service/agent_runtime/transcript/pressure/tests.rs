use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::agent_runtime::engine::test_support;

#[tokio::test]
async fn a_stalled_writer_stops_archive_waiting_without_stopping_live_events() {
    let (mut mux, tab) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab).unwrap();
    tab.agent_type = Some(format!("pressure-fixture-{}", uuid::Uuid::new_v4()));
    tab.agent_session_id = Some("own-thread".into());
    tab.session_binding_nonce = Some("own-nonce".into());
    let _runtime = test_support::loaded_runtime(tab, None);
    let session = crate::service::agent_runtime::engine::for_tab(&tab.id).unwrap();
    let root = tempfile::tempdir().unwrap();
    {
        let mut writer = session.transcript_io.archive.lock();
        let mut cache = session.cache.lock();
        cache.bound_rereadable();
        super::super::epoch_log::activate(
            &session.transcript_io,
            &mut cache,
            &mut writer,
            root.path().join("epoch"),
        );
        for index in 0..2000 {
            cache.show_live(
                ChatMsg {
                    id: format!("row-{index}"),
                    kind: "assistant".into(),
                    content: "x".repeat(2048),
                    ..Default::default()
                },
                index + 1,
            );
        }
        assert!(cache.archive_pressure());
    }
    session
        .transcript_io
        .archive_running
        .store(true, Ordering::Release);
    checkpoint_with_deadline(&session, Duration::ZERO, false).await;
    assert!(wait_failed(&session));
    assert!(
        session
            .transcript_io
            .archive_running
            .load(Ordering::Acquire),
        "the original worker retains ownership; no replacement worker starts"
    );
    let revision = session.cache.lock().revision();
    session.cache.lock().show_live(
        ChatMsg {
            id: "live-after-deadline".into(),
            kind: "assistant".into(),
            content: "still processed".into(),
            ..Default::default()
        },
        2001,
    );
    checkpoint_with_deadline(&session, Duration::ZERO, false).await;
    persist(&session).await;
    archive(&session).await;
    assert!(
        pending(&session.transcript_io),
        "turn-end/stop work coalesces behind the same worker"
    );
    {
        let cache = session.cache.lock();
        assert!(cache.revision() > revision);
        assert!(cache.get("live-after-deadline").is_some());
        assert!(
            !history_lost_at(&session, &cache),
            "a busy disk is not lost history"
        );
    }
    assert!(!persist_final(&session, tokio::time::Instant::now()).await);
    assert!(final_flush_uncommitted(&session));
    assert!(pending(&session.transcript_io));
    let worker = session.clone();
    tokio::task::spawn_blocking(move || run_worker(worker))
        .await
        .unwrap();
    assert!(!wait_failed(&session));
    assert!(!session
        .transcript_io
        .archive_running
        .load(Ordering::Acquire));
    assert!(
        !pending(&session.transcript_io),
        "queued final work was actually consumed"
    );
    assert!(
        persist_final(
            &session,
            tokio::time::Instant::now() + Duration::from_secs(2)
        )
        .await
    );
    assert!(!final_flush_uncommitted(&session));
    let log = super::super::epoch_log::current(&session).unwrap();
    assert!(!log.is_lost());
    let page = retained::page_at_id(
        &log.paths(),
        &codeterm_types::host_transcript::HostTranscriptTarget::Around { id: "row-0".into() },
        1,
        chatbackend_history::PAGE_BYTES,
        0,
    )
    .unwrap()
    .unwrap();
    assert_eq!(page.messages[0].id, "row-0");
    let mut before = "live-after-deadline".to_owned();
    let mut end = 2000usize;
    while end > 0 {
        let page = retained::page_at_id(
            &log.paths(),
            &codeterm_types::host_transcript::HostTranscriptTarget::Before { id: before },
            200,
            chatbackend_history::PAGE_BYTES,
            0,
        )
        .unwrap()
        .unwrap();
        assert!(!page.messages.is_empty() && !page.lost);
        let start = end - page.messages.len();
        assert_eq!(
            page.messages
                .iter()
                .map(|row| row.id.clone())
                .collect::<Vec<_>>(),
            (start..end)
                .map(|index| format!("row-{index}"))
                .collect::<Vec<_>>()
        );
        before = page.messages[0].id.clone();
        end = start;
    }

    session
        .transcript_io
        .archive_running
        .store(true, Ordering::Release);
    let epoch = session.cache.lock().counting_epoch().to_owned();
    *session.transcript_io.archive_wait_failed_epoch.lock() = Some(epoch);
    for index in 2002..20_000 {
        session.cache.lock().show_live(
            ChatMsg {
                id: format!("overflow-{index}"),
                kind: "assistant".into(),
                content: "x".repeat(2048),
                ..Default::default()
            },
            index,
        );
        checkpoint_with_deadline(&session, Duration::ZERO, false).await;
        if session.cache.lock().archive_rows_lost() {
            break;
        }
    }
    assert!(session.cache.lock().archive_rows_lost());
    assert!(history_lost_at(&session, &session.cache.lock()));
    assert!(session
        .transcript_io
        .archive_running
        .load(Ordering::Acquire));
    ChatBackendHistory::release_runtime(&session.provider, "own-thread");
    let fallback = chatbackend_history::runtime_fallback_path(&session.provider, "own-thread");
    if fallback.exists() {
        std::fs::remove_file(fallback).unwrap();
    }
}
