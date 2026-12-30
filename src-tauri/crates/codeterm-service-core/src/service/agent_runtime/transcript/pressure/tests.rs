use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::agent_runtime::engine::test_support;

#[tokio::test]
async fn a_stalled_writer_stops_archive_waiting_without_stopping_live_events() {
    let (mut mux, tab) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab).unwrap();
    tab.agent_type = Some("pressure-fixture".into());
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
    checkpoint_with_deadline(&session, Duration::ZERO).await;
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
    checkpoint_with_deadline(&session, Duration::ZERO).await;
    let cache = session.cache.lock();
    assert!(cache.revision() > revision);
    assert!(cache.get("live-after-deadline").is_some());
    assert!(history_lost_at(&session, &cache));
}
