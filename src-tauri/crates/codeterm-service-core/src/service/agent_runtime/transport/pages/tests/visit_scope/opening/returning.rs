use super::*;
use crate::service::agent_runtime::host_prefix::LaunchPreparation;
use codeterm_types::{
    agent::delivery::SourceRecord, host_transcript::HostTranscriptSourceUnavailable,
};

fn terminal_visit(fixture: &ServiceFixture, tab: &str, cwd: &str) -> ContextEpochArchive {
    terminal_visit_with_rows(fixture, tab, cwd).0
}

fn terminal_visit_with_rows(
    fixture: &ServiceFixture,
    tab: &str,
    cwd: &str,
) -> (ContextEpochArchive, Vec<ChatMsg>) {
    let provider = fixture
        .service
        .mux
        .read()
        .get_tab(tab)
        .unwrap()
        .agent_type
        .clone()
        .unwrap();
    let path = fixture
        .service
        .agent_registry
        .with_provider(&provider, |provider| {
            provider.session_file_path(cwd, "opening-session")
        })
        .flatten()
        .unwrap();
    let (mut rows, _) = fixture
        .service
        .chat_registry
        .tail_cache
        .jsonl_tail(
            &fixture.service.agent_registry,
            &provider,
            &path,
            "session:opening-session",
        )
        .unwrap();
    tab_chat::stamp_session_incarnation(
        &fixture.service,
        &provider,
        cwd,
        "opening-session",
        &mut rows,
    )
    .unwrap();
    let end = rows
        .iter()
        .rev()
        .find(|row| row.kind != "system")
        .unwrap()
        .source_record
        .clone()
        .unwrap();
    assert!(matches!(end, SourceRecord::Jsonl { .. }));
    let identity =
        tab_chat::session_file_identity(&fixture.service, &provider, cwd, "opening-session")
            .unwrap();
    let digest =
        tab_chat::session_record_digest(&fixture.service, &provider, cwd, "opening-session", &end)
            .unwrap();
    let archive = ContextEpochArchive {
        provider,
        cwd: cwd.into(),
        session_id: "opening-session".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: "terminal-A".into(),
            tab_id: tab.into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 0,
            start_after: None,
            end_at: Some(end),
            end_offset: None,
            start_digest: None,
            end_digest: digest,
            source_identity: Some(identity.into_string()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    (archive, rows)
}

pub(super) fn install_visit(fixture: &ServiceFixture, tab: &str, archive: ContextEpochArchive) {
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(tab)
        .unwrap()
        .context_epoch_archives
        .push(archive);
}

#[test]
fn terminal_origin_jsonl_visit_without_end_offset_starts_with_every_current_stored_row() {
    for (windows, tool) in [(1, false), (1, true), (8, false), (8, true)] {
        let (root, fixture, tab, file) = source(false);
        let cwd = root.path().to_str().unwrap();
        let old = append_visit(
            &file,
            "opening-session",
            &uuid::Uuid::new_v4().to_string(),
            None,
        );
        let last_old = uuid::Uuid::new_v4().to_string();
        let blocks = if tool {
            serde_json::json!([{"type":"text","text":"old final answer"}, {"type":"tool_use","id":"old-final-tool","name":"Read","input":{"file_path":"opaque"}}])
        } else {
            serde_json::json!([{"type":"thinking","thinking":"old final thought"}, {"type":"text","text":"old final answer"}])
        };
        writeln!(std::fs::OpenOptions::new().append(true).open(&file).unwrap(), "{}", serde_json::json!({
            "type":"assistant", "uuid":last_old, "parentUuid":old.last(), "sessionId":"opening-session",
            "message":{"id":"last-old-message", "role":"assistant", "model":"fixture-model", "content":blocks,"stop_reason":"end_turn"}
        })).unwrap();
        let (archive, terminal_rows) = terminal_visit_with_rows(&fixture, &tab, cwd);
        let provider = archive.provider.clone();
        let SourceRecord::Jsonl {
            record_start: lower,
            ..
        } = archive.visit.as_ref().unwrap().end_at.as_ref().unwrap()
        else {
            unreachable!()
        };
        let lower = *lower;
        let terminal_members: Vec<_> = terminal_rows.into_iter().filter(|row| matches!(row.source_record.as_ref(),Some(SourceRecord::Jsonl { record_start,.. }) if *record_start == lower)).collect();
        assert_eq!(terminal_members.len(), 2);
        let ordinals: Vec<_> = terminal_members
            .iter()
            .map(|row| match row.source_record.as_ref().unwrap() {
                SourceRecord::Jsonl { record_row, .. } => *record_row,
                _ => unreachable!(),
            })
            .collect();
        assert_eq!(
            ordinals,
            [0, 0],
            "UUID-bearing terminal rich records preserve their ordinal on both flattened members"
        );
        assert_eq!(
            terminal_members.last().unwrap().source_record,
            archive.visit.as_ref().unwrap().end_at
        );
        let mut last = Some(last_old);
        for _ in 0..windows {
            last = append_visit(
                &file,
                "opening-session",
                &uuid::Uuid::new_v4().to_string(),
                last.as_deref(),
            )
            .last()
            .cloned();
        }
        let (projected, _, _) = tab_chat::provider_visit_window(
            &fixture.service,
            &provider,
            cwd,
            "opening-session",
            None,
        )
        .unwrap();
        assert!(projected.iter().all(|row| matches!(row.source_record.as_ref(), Some(SourceRecord::Jsonl { incarnation, .. }) if !incarnation.is_empty())));
        let old_members: Vec<_> = projected.iter().filter(|row| matches!(row.source_record.as_ref(), Some(SourceRecord::Jsonl { record_start, .. }) if *record_start == lower)).map(|row| row.id.clone()).collect();
        assert_eq!(old_members.len(), 2);
        let archived =
            tab_chat::session_segments::archived_session_messages(&fixture.service, &archive);
        for member in &terminal_members {
            assert_eq!(archived.iter().filter(|row| row.id == member.id).count(), 1);
        }
        let expected: Vec<_> = projected.into_iter().filter(|row| matches!(row.source_record.as_ref(), Some(SourceRecord::Jsonl { record_start, .. }) if *record_start > lower)).map(|row| row.id).collect();
        assert_eq!(expected.len(), ROWS * windows);
        install_visit(&fixture, &tab, archive);
        let target = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
        let adapter = fixture
            .service
            .agent_registry
            .provider_arc(&provider)
            .unwrap();
        let (_, physical) = tab_chat::runtime_stored::frozen::open(
            &fixture.service,
            &target,
            adapter.as_ref(),
            cwd,
            "opening-session",
        )
        .unwrap()
        .unwrap();
        if windows == 1 {
            assert_eq!(physical.start, lower);
        } else {
            assert!(physical.start > lower);
        }
        let (_runtime, session) = unloaded(&fixture, &tab);
        assert!(matches!(
            host_prefix::prepare_for_launch(&fixture.service, &session).unwrap(),
            LaunchPreparation::Ready
        ));
        let mut page = rows_of(host_read(&fixture.service, &tab, None).unwrap());
        let mut chunks = vec![page.rows.clone()];
        while chunks.iter().map(Vec::len).sum::<usize>() < expected.len() {
            let target = HostTranscriptTarget::Before {
                id: page.rows.first().unwrap().id.clone(),
            };
            let HostTranscriptPageResult::Page { page: older } =
                host_page_at(&fixture.service, &tab, &page.epoch, &target).unwrap()
            else {
                panic!("current prefix must remain pageable")
            };
            assert!(!older.rows.is_empty());
            assert_eq!(older.epoch, page.epoch);
            page = older;
            chunks.push(page.rows.clone());
        }
        let rows: Vec<_> = chunks.into_iter().rev().flatten().collect();
        assert_eq!(
            rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>(),
            expected
        );
        assert!(rows.windows(2).all(|pair| pair[0].seq < pair[1].seq));
        assert!(rows.iter().all(|row| !old_members.contains(&row.id)));
        assert!(host_prefix::history_failure(&session).is_none());
        let boundary = host_prefix::current(&session)
            .unwrap()
            .before(&fixture.service, &session, Some(&expected[0]))
            .unwrap();
        assert!(boundary.rows.is_empty());
        assert_eq!(boundary.older, HostTranscriptOlder::Complete);
    }
}

#[test]
fn an_unplaced_overlap_is_unreadable_not_a_successful_empty_prefix() {
    let (root, fixture, tab, file) = source(false);
    let cwd = root.path().to_str().unwrap();
    let old = append_visit(
        &file,
        "opening-session",
        &uuid::Uuid::new_v4().to_string(),
        None,
    );
    let archive = terminal_visit(&fixture, &tab, cwd);
    append_visit(
        &file,
        "opening-session",
        &uuid::Uuid::new_v4().to_string(),
        old.last().map(String::as_str),
    );
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider_with_records(root.path(), false)));
    install_visit(&fixture, &tab, archive);
    let (_runtime, session) = unloaded(&fixture, &tab);
    assert!(matches!(
        host_prefix::prepare_for_launch(&fixture.service, &session).unwrap(),
        LaunchPreparation::HistoryUnavailable { .. }
    ));
    let prefix = host_prefix::current(&session).unwrap();
    assert!(prefix.has_older());
    session.thread_loaded.store(true, Ordering::Release);
    session.state.lock().phase = RuntimePhase::Ready;
    let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
    assert!(!pending);
    assert!(matches!(
        read,
        HostTranscriptRead::Unavailable {
            reason: HostTranscriptSourceUnavailable::Unreadable,
            ..
        }
    ));
    assert!(session.cache.lock().snapshot().is_empty());
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider_with_records(root.path(), true)));
    *session.adapter.lock() = fixture.service.agent_registry.provider_arc(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_type
            .as_deref()
            .unwrap(),
    );
    let (selected, selections) = mpsc::channel();
    fixture
        .service
        .ext_or_init(|| host_prefix::SelectedPreparationProbe(selected));
    let (entered, reached) = mpsc::channel();
    let (release, proceed) = mpsc::channel();
    fixture.service.ext_or_init(|| {
        host_prefix::PreparationProbe(parking_lot::Mutex::new(Some(Box::new(move || {
            entered.send(()).unwrap();
            proceed.recv_timeout(Duration::from_secs(10)).unwrap();
        }))))
    });
    std::thread::scope(|scope| {
        let first = scope.spawn(|| host_read(&fixture.service, &tab, None));
        let first_operation = selections.recv_timeout(Duration::from_secs(10)).unwrap();
        reached.recv_timeout(Duration::from_secs(10)).unwrap();
        let second = scope.spawn(|| host_read(&fixture.service, &tab, None));
        let second_operation = selections.recv_timeout(Duration::from_secs(10)).unwrap();
        release.send(()).unwrap();
        assert_eq!(
            first_operation, second_operation,
            "readers join the in-flight retry"
        );
        assert!(!rows_of(first.join().unwrap().unwrap()).rows.is_empty());
        assert!(!rows_of(second.join().unwrap().unwrap()).rows.is_empty());
    });
    assert!(host_prefix::history_failure(&session).is_none());
    assert!(!rows_of(host_read(&fixture.service, &tab, None).unwrap())
        .rows
        .is_empty());
    for _ in 0..3 {
        assert!(!rows_of(host_read(&fixture.service, &tab, None).unwrap())
            .rows
            .is_empty());
    }
    assert!(matches!(
        selections.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
}

#[test]
fn unavailable_prior_history_does_not_veto_current_launch_or_live_rows() {
    for failure in [
        "missing_boundary",
        "identity",
        "digest",
        "missing_file",
        "projection",
        "structured_cursor",
        "removed_during_read",
    ] {
        let (root, fixture, tab, file) = source(false);
        let cwd = root.path().to_str().unwrap();
        append_visit(
            &file,
            "opening-session",
            &uuid::Uuid::new_v4().to_string(),
            None,
        );
        let mut archive = terminal_visit(&fixture, &tab, cwd);
        let visit = archive.visit.as_mut().unwrap();
        match failure {
            "missing_boundary" => {
                visit.end_at = None;
                visit.end_digest = None;
            }
            "identity" => visit.source_identity = Some("foreign-file".into()),
            "digest" => visit.end_digest = Some("incorrect-digest".into()),
            "missing_file" => std::fs::remove_file(&file).unwrap(),
            "projection" => std::fs::write(&file, b"not json\n").unwrap(),
            "structured_cursor" => {
                visit.source_identity = Some("structured:opening-session".into());
                visit.end_at = Some(SourceRecord::Structured {
                    thread_id: "opening-session".into(),
                    item_id: "unavailable-cursor".into(),
                });
                visit.end_digest = None;
            }
            "removed_during_read" => {
                let path = file.clone();
                fixture.service.ext_or_init(|| {
                    host_prefix::PreparationProbe(parking_lot::Mutex::new(Some(Box::new(
                        move || std::fs::remove_file(path).unwrap(),
                    ))))
                });
            }
            _ => unreachable!(),
        }
        install_visit(&fixture, &tab, archive);
        let (_runtime, session) = unloaded(&fixture, &tab);
        let prepared = host_prefix::prepare_for_launch(&fixture.service, &session).unwrap();
        assert!(
            matches!(prepared, LaunchPreparation::HistoryUnavailable { .. }),
            "{failure}: {prepared:?}"
        );
        engine::validate_binding(&fixture.service, &session).unwrap();
        session.thread_loaded.store(true, Ordering::Release);
        session.state.lock().phase = RuntimePhase::Ready;
        let (read, pending) = host_read_with_pending(&fixture.service, &tab, None).unwrap();
        assert!(!pending);
        assert!(
            matches!(
                read,
                HostTranscriptRead::Unavailable {
                    reason: HostTranscriptSourceUnavailable::Unreadable,
                    ..
                }
            ),
            "{failure}"
        );
        let live = session.cache.lock().reconcile(ChatMsg {
            id: "current-live".into(),
            kind: "assistant".into(),
            content: "opaque live output".into(),
            ..Default::default()
        });
        crate::service::agent_runtime::host_transcript::publish_retained(&session);
        let page = rows_of(host_read(&fixture.service, &tab, None).unwrap());
        assert_eq!(page.rows, vec![live]);
        assert_eq!(page.older, HostTranscriptOlder::Available);
        let cut = codeterm_types::host_transcript::HostTranscriptCut {
            epoch: page.epoch,
            revision: page.revision,
        };
        let (selected, selections) = mpsc::channel();
        fixture
            .service
            .ext_or_init(|| host_prefix::SelectedPreparationProbe(selected));
        for _ in 0..3 {
            let HostTranscriptRead::Changes {
                epoch,
                revision,
                changes,
            } = host_read(&fixture.service, &tab, Some(&cut)).unwrap()
            else {
                panic!("retained live rows must replay even when historical reading failed");
            };
            assert_eq!(epoch, cut.epoch);
            assert_eq!(revision, cut.revision);
            assert!(changes.is_empty());
        }
        assert!(matches!(
            selections.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));
        let events = fixture.ui.0.lock();
        assert!(events
            .iter()
            .any(|(name, body)| name == &format!("tab-chat-msg-{tab}")
                && body["transcript_change"]["upserts"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|row| row["id"] == "current-live"))));
    }
}

#[test]
fn current_binding_changes_during_history_io_still_refuse_launch() {
    for field in ["nonce", "session", "epoch", "store"] {
        let (_root, fixture, tab, _file) = source(true);
        let (_runtime, session) = unloaded(&fixture, &tab);
        let service = fixture.service.clone();
        let target = tab.clone();
        let runtime = session.clone();
        fixture.service.ext_or_init(|| {
            host_prefix::PreparationProbe(parking_lot::Mutex::new(Some(Box::new(
                move || match field {
                    "nonce" => {
                        service
                            .mux
                            .write()
                            .get_tab_mut(&target)
                            .unwrap()
                            .session_binding_nonce = Some("replacement".into())
                    }
                    "session" => {
                        service
                            .mux
                            .write()
                            .get_tab_mut(&target)
                            .unwrap()
                            .agent_session_id = Some("replacement".into())
                    }
                    "epoch" => runtime.context.lock().epoch += 1,
                    "store" => {
                        service
                            .mux
                            .write()
                            .get_tab_mut(&target)
                            .unwrap()
                            .restorable_launch
                            .account_namespace = Some("replacement".into())
                    }
                    _ => unreachable!(),
                },
            ))))
        });
        assert!(
            host_prefix::prepare_for_launch(&fixture.service, &session).is_err(),
            "{field}"
        );
    }
}
