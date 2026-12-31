use super::*;
use crate::service::agent_runtime::host_prefix;
use std::sync::{atomic::Ordering, mpsc};

mod returning;

fn source(rows: bool) -> (tempfile::TempDir, ServiceFixture, String, PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let provider = provider_at(root.path());
    let provider_id = crate::agent::provider::AgentProvider::id(&provider).to_owned();
    let (mut mux, tab) = MultiplexerState::new();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.agent_type = Some(provider_id.clone());
    target.agent_session_id = Some("opening-session".into());
    target.session_binding_nonce = Some("opening-binding".into());
    target.reported_session_binding_nonce = Some("opening-binding".into());
    target.agent_booting = true;
    target.cwd = Some(root.path().to_string_lossy().into());
    target.backing = TabBacking::ChatBackend {
        plugin_id: provider_id,
        session_id: "opening-session".into(),
    };
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
    let file = path(
        &fixture.service,
        root.path(),
        root.path().to_str().unwrap(),
        "opening-session",
    );
    if rows {
        let ids = [
            "opening-user-1",
            "opening-answer-1",
            "opening-user-2",
            "opening-answer-2",
        ];
        let mut output = std::fs::File::create(&file).unwrap();
        for (index, id) in ids.iter().enumerate() {
            let user = index % 2 == 0;
            writeln!(output, "{}", serde_json::json!({"type":if user {"user"} else {"assistant"},
                "uuid":id,"parentUuid":index.checked_sub(1).map(|i| ids[i]),"sessionId":"opening-session",
                "message":if user { serde_json::json!({"role":"user","content":"opaque input"}) }
                    else { serde_json::json!({"id":format!("message-{id}"),"role":"assistant","content":[{"type":"text","text":"opaque answer"}],"stop_reason":"end_turn"}) }
            })).unwrap();
        }
    }
    (root, fixture, tab, file)
}
fn unloaded(fixture: &ServiceFixture, tab: &str) -> (test_support::LiveRuntime, Arc<Session>) {
    let snapshot = fixture.service.mux.read().get_tab(tab).unwrap().clone();
    let runtime = test_support::loaded_runtime(
        &snapshot,
        fixture
            .service
            .agent_registry
            .provider_arc(snapshot.agent_type.as_deref().unwrap()),
    );
    let session = engine::for_tab(tab).unwrap();
    session.thread_loaded.store(false, Ordering::Release);
    session.state.lock().phase = RuntimePhase::Loading;
    (runtime, session)
}
fn rows_of(read: HostTranscriptRead) -> HostTranscriptPage {
    let HostTranscriptRead::Page { page } = read else {
        panic!("expected a complete owning page")
    };
    page
}

fn stopped_page(fixture: &ServiceFixture, tab: &str) -> HostTranscriptPage {
    rows_of(
        tab_chat::host_reader::read(&fixture.service, tab, "stopped-identity", false, None)
            .unwrap(),
    )
}

#[test]
fn first_unloaded_runtime_read_matches_real_stopped_history_and_late_engine_prepare_is_idempotent()
{
    let (_root, fixture, tab, _file) = source(true);
    let stopped = rows_of(
        tab_chat::host_reader::read(&fixture.service, &tab, "stopped", false, None).unwrap(),
    );
    assert!(!stopped.rows.is_empty());
    let (_runtime, session) = unloaded(&fixture, &tab);
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    assert!(
        !pending,
        "stored rows are the first authoritative answer, not an empty pending page"
    );
    let live = rows_of(read);
    assert_ne!(stopped.epoch, live.epoch);
    assert_eq!(
        stopped.rows.iter().map(|row| &row.id).collect::<Vec<_>>(),
        live.rows.iter().map(|row| &row.id).collect::<Vec<_>>()
    );
    for (old, new) in stopped.rows.iter().zip(&live.rows) {
        assert_eq!(old.content, new.content);
        assert_eq!(
            old.source_session_id
                .as_deref()
                .unwrap_or("opening-session"),
            new.source_session_id
                .as_deref()
                .unwrap_or("opening-session")
        );
    }
    let prefix = host_prefix::current(&session).unwrap();
    session.cache.lock().reconcile(ChatMsg {
        id: "live-after-prefix".into(),
        kind: "assistant".into(),
        content: "opaque live".into(),
        ..Default::default()
    });
    let revision = session.cache.lock().revision();
    assert!(host_prefix::prepare(&fixture.service, &session).unwrap());
    assert!(Arc::ptr_eq(
        &prefix,
        &host_prefix::current(&session).unwrap()
    ));
    assert_eq!(
        session.cache.lock().revision(),
        revision,
        "engine joins the completed operation without reseeding"
    );
    let after = rows_of(host_read(&fixture.service, &tab, None).unwrap());
    assert_eq!(
        after.rows[..live.rows.len()]
            .iter()
            .map(|row| &row.id)
            .collect::<Vec<_>>(),
        live.rows.iter().map(|row| &row.id).collect::<Vec<_>>()
    );
    assert_eq!(after.rows.last().unwrap().id, "live-after-prefix");
}

#[test]
fn read_and_engine_share_one_preparation_in_both_orders_and_keep_live_rows_arriving_during_it() {
    for read_first in [true, false] {
        let (_root, fixture, tab, _file) = source(true);
        let (_runtime, session) = unloaded(&fixture, &tab);
        let (entered, reached) = mpsc::channel();
        let (release, proceed) = mpsc::channel();
        fixture.service.ext_or_init(|| {
            host_prefix::PreparationProbe(parking_lot::Mutex::new(Some(Box::new(move || {
                entered.send(()).unwrap();
                proceed.recv_timeout(Duration::from_secs(10)).unwrap();
            }))))
        });
        std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                if read_first {
                    host_read_with_pending(&fixture.service, &tab, None)
                        .map(|(read, _)| assert_eq!(rows_of(read).rows.len(), 5))
                } else {
                    host_prefix::prepare(&fixture.service, &session).map(|_| ())
                }
            });
            reached.recv_timeout(Duration::from_secs(10)).unwrap();
            let epoch = session.cache.lock().counting_epoch().to_owned();
            session.cache.lock().reconcile(ChatMsg {
                id: "live-during-prepare".into(),
                kind: "assistant".into(),
                content: "opaque".into(),
                ..Default::default()
            });
            let second = scope.spawn(|| {
                if read_first {
                    host_prefix::prepare(&fixture.service, &session).map(|_| ())
                } else {
                    host_read_with_pending(&fixture.service, &tab, None)
                        .map(|(read, _)| assert_eq!(rows_of(read).rows.len(), 5))
                }
            });
            release.send(()).unwrap();
            first.join().unwrap().unwrap();
            second.join().unwrap().unwrap();
            assert_eq!(session.cache.lock().counting_epoch(), epoch);
        });
        let page = rows_of(host_read(&fixture.service, &tab, None).unwrap());
        assert_eq!(page.rows.len(), 5);
        assert_eq!(page.rows.last().unwrap().id, "live-during-prepare");
        assert_eq!(
            page.rows
                .iter()
                .map(|row| &row.id)
                .collect::<HashSet<_>>()
                .len(),
            5
        );
    }
}

#[test]
fn an_old_preparation_cannot_publish_after_its_engine_is_closed_or_replaced() {
    for replace in [false, true] {
        let (_root, fixture, tab, _file) = source(true);
        let (runtime, old) = unloaded(&fixture, &tab);
        let (entered, reached) = mpsc::channel();
        let (release, proceed) = mpsc::channel();
        fixture.service.ext_or_init(|| {
            host_prefix::PreparationProbe(parking_lot::Mutex::new(Some(Box::new(move || {
                entered.send(()).unwrap();
                proceed.recv_timeout(Duration::from_secs(10)).unwrap();
            }))))
        });
        std::thread::scope(|scope| {
            let first = scope.spawn(|| host_read_with_pending(&fixture.service, &tab, None));
            reached.recv_timeout(Duration::from_secs(10)).unwrap();
            drop(runtime);
            let replacement = replace.then(|| unloaded(&fixture, &tab));
            if let Some((_, owner)) = &replacement {
                owner.thread_loaded.store(true, Ordering::Release);
                owner.cache.lock().reconcile(ChatMsg {
                    id: "replacement-only".into(),
                    kind: "assistant".into(),
                    content: "opaque".into(),
                    ..Default::default()
                });
            }
            release.send(()).unwrap();
            assert!(first.join().unwrap().is_err());
            assert!(host_prefix::current(&old).is_none());
            if let Some((_, owner)) = &replacement {
                assert_eq!(
                    rows_of(host_read(&fixture.service, &tab, None).unwrap())
                        .rows
                        .iter()
                        .map(|row| row.id.as_str())
                        .collect::<Vec<_>>(),
                    ["replacement-only"]
                );
                assert!(Arc::ptr_eq(owner, &engine::for_tab(&tab).unwrap()));
            } else {
                assert!(engine::for_tab(&tab).is_none());
            }
        });
    }
}

#[test]
fn an_empty_unloaded_owner_is_pending_then_emits_readiness_even_without_a_row() {
    let (_root, fixture, tab, _file) = source(false);
    let (_runtime, session) = unloaded(&fixture, &tab);
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    let waiting = rows_of(read);
    assert!(pending);
    assert!(waiting.rows.is_empty());
    let before = fixture.ui.0.lock().len();
    session.thread_loaded.store(true, Ordering::Release);
    session.state.lock().phase = RuntimePhase::Ready;
    crate::service::agent_runtime::host_transcript::announce_binding(&fixture.service, &session);
    let events = fixture.ui.0.lock();
    assert!(events[before..]
        .iter()
        .any(|(name, payload)| name == &format!("tab-chat-msg-{tab}")
            && payload["transcript_change"]["epoch"] == waiting.epoch
            && payload["transcript_change"]["revision"].as_u64().unwrap() > waiting.revision));
    drop(events);
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    assert!(!pending);
    assert!(
        rows_of(read).rows.is_empty(),
        "a truly empty ready chat remains empty"
    );
}

#[test]
fn oversized_stored_input_ends_with_pending_or_a_named_failure_never_empty_complete() {
    let (_root, fixture, tab, file) = source(false);
    let output = std::fs::File::create(file).unwrap();
    output
        .set_len(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES + 1)
        .unwrap();
    drop(output);
    let (_runtime, _session) = unloaded(&fixture, &tab);
    match host_read_with_pending(&fixture.service, &tab, None) {
        Ok((read, pending)) => {
            assert!(pending);
            assert!(rows_of(read).rows.is_empty());
        }
        Err(reason) => assert!(!reason.is_empty()),
    }
}

#[test]
fn a_failed_attempt_is_replaceable_on_the_same_key_without_resetting_live_rows() {
    for read_first in [true, false] {
        for resident in [true, false] {
            let (_root, fixture, tab, file) = source(true);
            let expected: Vec<_> = stopped_page(&fixture, &tab)
                .rows
                .into_iter()
                .map(|row| row.id)
                .collect();
            assert_eq!(expected.len(), 4);
            let stored = std::fs::read(&file).unwrap();
            let broken = std::fs::File::create(&file).unwrap();
            broken
                .set_len(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES + 1)
                .unwrap();
            drop(broken);
            let (_runtime, session) = unloaded(&fixture, &tab);
            if resident {
                session.cache.lock().reconcile(ChatMsg {
                    id: "live-before-retry".into(),
                    kind: "assistant".into(),
                    content: "opaque".into(),
                    ..Default::default()
                });
            }
            if read_first {
                let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
                assert!(!pending);
                if resident {
                    let page = rows_of(read);
                    assert_eq!(page.rows.len(), 1);
                    assert_eq!(page.older, HostTranscriptOlder::Available);
                } else {
                    assert!(matches!(read, HostTranscriptRead::Unavailable { reason: codeterm_types::host_transcript::HostTranscriptSourceUnavailable::Unreadable, .. }));
                }
            } else {
                assert!(host_prefix::prepare(&fixture.service, &session).is_err());
            }
            assert!(host_prefix::current(&session).is_none());
            let epoch = session.cache.lock().counting_epoch().to_owned();
            if resident {
                let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
                assert!(!pending);
                assert_eq!(rows_of(read).older, HostTranscriptOlder::Available);
                assert!(host_page_at(
                    &fixture.service,
                    &tab,
                    &epoch,
                    &HostTranscriptTarget::Before {
                        id: "live-before-retry".into()
                    }
                )
                .is_err());
            }
            if !resident {
                session.cache.lock().reconcile(ChatMsg {
                    id: "live-before-retry".into(),
                    kind: "assistant".into(),
                    content: "opaque".into(),
                    ..Default::default()
                });
            }
            std::fs::write(&file, &stored).unwrap();
            if resident {
                let HostTranscriptPageResult::Page { page: older } = host_page_at(
                    &fixture.service,
                    &tab,
                    &epoch,
                    &HostTranscriptTarget::Before {
                        id: "live-before-retry".into(),
                    },
                )
                .unwrap() else {
                    panic!("the public older read must recover the prefix")
                };
                assert_eq!(
                    older
                        .rows
                        .iter()
                        .map(|row| row.id.as_str())
                        .collect::<Vec<_>>(),
                    expected.iter().map(String::as_str).collect::<Vec<_>>()
                );
                assert_eq!(older.older, HostTranscriptOlder::Complete);
            } else if read_first {
                assert!(host_prefix::prepare(&fixture.service, &session).unwrap());
            }
            let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
            let page = rows_of(read);
            assert!(!pending);
            assert_eq!(page.epoch, epoch);
            assert_eq!(page.rows.len(), 5);
            assert_eq!(page.rows.last().unwrap().id, "live-before-retry");
            let revision = session.cache.lock().revision();
            assert!(host_prefix::prepare(&fixture.service, &session).unwrap());
            assert_eq!(session.cache.lock().revision(), revision);
            if read_first && !resident {
                session.context.lock().epoch += 1;
                session.state.lock().epoch += 1;
                let broken = std::fs::File::create(&file).unwrap();
                broken
                    .set_len(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES + 1)
                    .unwrap();
                drop(broken);
                let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
                assert!(!pending);
                assert!(matches!(read, HostTranscriptRead::Unavailable { reason: codeterm_types::host_transcript::HostTranscriptSourceUnavailable::Unreadable, .. }));
                let epoch = session.cache.lock().counting_epoch().to_owned();
                session.cache.lock().reconcile(ChatMsg {
                    id: "live-in-next-launch".into(),
                    kind: "assistant".into(),
                    content: "opaque".into(),
                    ..Default::default()
                });
                std::fs::write(&file, &stored).unwrap();
                assert!(host_prefix::prepare(&fixture.service, &session).unwrap());
                let page = rows_of(host_read(&fixture.service, &tab, None).unwrap());
                assert_eq!(
                    page.epoch, epoch,
                    "retry does not reset the launch epoch twice"
                );
                assert_eq!(page.rows.len(), 5);
                assert_eq!(page.rows.last().unwrap().id, "live-in-next-launch");
            }
        }
    }
}

#[test]
fn a_filtered_physical_tail_returns_an_exact_anchor_for_public_older_paging() {
    let (_root, fixture, tab, file) = source(true);
    let expected_first = stopped_page(&fixture, &tab)
        .rows
        .first()
        .unwrap()
        .id
        .clone();
    let mut output = std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap();
    let mut parent = "opening-answer-2".to_owned();
    for index in 0..1200 {
        let id = format!("history-{index}");
        writeln!(output, "{}", serde_json::json!({"type":"assistant", "uuid":id,
            "parentUuid":parent,"sessionId":"opening-session", "message":{"id":format!("message-{index}"),
            "role":"assistant","content":[{"type":"text","text":"x".repeat(1024)}],"stop_reason":"end_turn"}})).unwrap();
        parent = id;
    }
    drop(output);
    let expected_last = stopped_page(&fixture, &tab).rows.last().unwrap().id.clone();
    let mut output = std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap();
    for index in 0..160 {
        writeln!(
            output,
            "{}",
            serde_json::json!({"type":"progress", "uuid":format!("filtered-{index}"),
            "sessionId":"opening-session", "data":"x".repeat(1024)})
        )
        .unwrap();
    }
    drop(output);
    let (_runtime, session) = unloaded(&fixture, &tab);
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    let page = rows_of(read);
    assert!(
        !page.rows.is_empty(),
        "the first answer supplies a real canonical paging anchor"
    );
    assert!(!pending);
    assert_eq!(page.older, HostTranscriptOlder::Available);
    let public = rows_of(
        tab_chat::host_reader::read(&fixture.service, &tab, "filtered-tail", false, None).unwrap(),
    );
    assert_eq!(
        page.rows.iter().map(|row| &row.id).collect::<Vec<_>>(),
        public.rows.iter().map(|row| &row.id).collect::<Vec<_>>()
    );
    let (_, rows) = all_pages(&fixture.service, &tab);
    assert_eq!(rows.len(), 1204);
    assert_eq!(rows.first().unwrap().id, expected_first);
    assert_eq!(rows.last().unwrap().id, expected_last);
    session.thread_loaded.store(true, Ordering::Release);
    session.state.lock().phase = RuntimePhase::Ready;
    let (_, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    assert!(!pending);
}

#[test]
fn unreadable_prefix_does_not_veto_resident_older_rows_before_the_actual_source_edge() {
    let (_root, fixture, tab, file) = source(true);
    let expected: Vec<_> = stopped_page(&fixture, &tab)
        .rows
        .into_iter()
        .map(|row| row.id)
        .collect();
    assert_eq!(expected.len(), 4);
    let stored = std::fs::read(&file).unwrap();
    let broken = std::fs::File::create(&file).unwrap();
    broken
        .set_len(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES + 1)
        .unwrap();
    drop(broken);
    let (_runtime, session) = unloaded(&fixture, &tab);
    for index in 0..100 {
        session.cache.lock().reconcile(ChatMsg {
            id: format!("resident-{index}"),
            kind: "assistant".into(),
            content: "opaque".into(),
            ..Default::default()
        });
    }
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    let page = rows_of(read);
    assert!(!pending);
    assert_eq!(page.rows.len(), 80);
    assert_eq!(page.rows.first().unwrap().id, "resident-20");
    let HostTranscriptPageResult::Page { page: earlier } = host_page_at(
        &fixture.service,
        &tab,
        &page.epoch,
        &HostTranscriptTarget::Before {
            id: page.rows[0].id.clone(),
        },
    )
    .unwrap() else {
        panic!("resident interval must be served despite the source failure")
    };
    assert_eq!(
        earlier
            .rows
            .iter()
            .map(|row| row.id.clone())
            .collect::<Vec<_>>(),
        (0..20)
            .map(|index| format!("resident-{index}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(earlier.older, HostTranscriptOlder::Available);
    let target = HostTranscriptTarget::Before {
        id: earlier.rows[0].id.clone(),
    };
    assert!(host_page_at(&fixture.service, &tab, &page.epoch, &target).is_err());
    std::fs::write(&file, stored).unwrap();
    let HostTranscriptPageResult::Page { page: prefix } =
        host_page_at(&fixture.service, &tab, &page.epoch, &target).unwrap()
    else {
        panic!("manual prefix retry must recover the historical interval")
    };
    assert_eq!(prefix.rows.len(), 4);
    assert_eq!(
        prefix.rows.iter().map(|row| &row.id).collect::<Vec<_>>(),
        expected.iter().collect::<Vec<_>>()
    );
    assert_eq!(prefix.older, HostTranscriptOlder::Complete);
    let (_, rows) = all_pages(&fixture.service, &tab);
    assert_eq!(rows.len(), 104);
    assert_eq!(
        rows[..4].iter().map(|row| &row.id).collect::<Vec<_>>(),
        expected.iter().collect::<Vec<_>>()
    );
    assert_eq!(rows.last().unwrap().id, "resident-99");
}

#[test]
fn a_quiet_failed_load_ends_pending_and_settled_empty_owners_are_not_pending() {
    let (_root, fixture, tab, _file) = source(false);
    let (_runtime, session) = unloaded(&fixture, &tab);
    engine::publish(&fixture.service, &tab, &session);
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    let waiting = rows_of(read);
    assert!(pending);
    assert_eq!(waiting.older, HostTranscriptOlder::Complete);
    let before = fixture.ui.0.lock().len();
    session.state.lock().phase = RuntimePhase::Degraded {
        reason: "opaque load failure".into(),
    };
    engine::publish(&fixture.service, &tab, &session);
    assert!(fixture.ui.0.lock()[before..]
        .iter()
        .any(|(name, payload)| name == &format!("tab-chat-msg-{tab}")
            && payload["transcript_change"]["epoch"] == waiting.epoch
            && payload["transcript_change"]["revision"].as_u64().unwrap() > waiting.revision));
    for phase in [
        RuntimePhase::Degraded {
            reason: "opaque".into(),
        },
        RuntimePhase::Unloaded { reason: None },
        RuntimePhase::LoginPending,
        RuntimePhase::Ready,
    ] {
        session.state.lock().phase = phase;
        let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
        assert!(!pending);
        assert!(rows_of(read).rows.is_empty());
    }
    session.thread_loaded.store(true, Ordering::Release);
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    assert!(
        !pending,
        "a ready new chat before its first message is not pending"
    );
    assert!(rows_of(read).rows.is_empty());
}
