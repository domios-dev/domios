use super::returning::install_visit;
use super::*;
use codeterm_types::agent::delivery::SourceRecord;

#[test]
fn paging_back_to_an_amended_items_beginning_keeps_one_row_and_its_newest_body() {
    let (_root, fixture, tab, file) = source(false);
    let mut parent = "first-amendment".to_owned();
    let mut output = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
        .unwrap();
    writeln!(output,"{}",serde_json::json!({"type":"assistant","uuid":parent,"sessionId":"opening-session",
        "message":{"id":"amended-item","role":"assistant","content":[{"type":"text","text":"old body"}]}})).unwrap();
    drop(output);
    let mut expected = Vec::new();
    for _ in 0..8 {
        let ids = append_visit(
            &file,
            "opening-session",
            &uuid::Uuid::new_v4().to_string(),
            Some(&parent),
        );
        parent = ids.last().unwrap().clone();
        expected.extend(ids.into_iter().enumerate().map(|(index, id)| {
            if index % 2 == 0 {
                id
            } else {
                format!("message-{id}:text:0")
            }
        }));
    }
    writeln!(std::fs::OpenOptions::new().append(true).open(&file).unwrap(),"{}",serde_json::json!({"type":"assistant","uuid":"last-amendment","parentUuid":parent,"sessionId":"opening-session",
        "message":{"id":"amended-item","role":"assistant","content":[{"type":"text","text":"newest body"}],"stop_reason":"end_turn"}})).unwrap();
    expected.push("amended-item:text:0".into());
    let (_runtime, session) = unloaded(&fixture, &tab);
    host_prefix::prepare_for_launch(&fixture.service, &session).unwrap();
    session.thread_loaded.store(true, Ordering::Release);
    session.state.lock().phase = RuntimePhase::Ready;
    let initial = rows_of(host_read(&fixture.service, &tab, None).unwrap());
    let original = initial
        .rows
        .iter()
        .find(|row| row.id == "amended-item:text:0")
        .unwrap()
        .clone();
    assert_eq!(original.content, "newest body");
    assert!(
        matches!(original.source_record.as_ref(),Some(SourceRecord::Jsonl { record_start,.. }) if *record_start > 0)
    );
    let cut = codeterm_types::host_transcript::HostTranscriptCut {
        epoch: initial.epoch,
        revision: initial.revision,
    };
    let (_, rows) = all_pages(&fixture.service, &tab);
    assert_eq!(
        rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>(),
        expected
    );
    let current = session.cache.lock().get(&original.id).unwrap().clone();
    assert_eq!(current.seq, original.seq);
    assert_eq!(current.content, "newest body");
    assert!(matches!(
        current.source_record.as_ref(),
        Some(SourceRecord::Jsonl {
            record_start: 0,
            ..
        })
    ));
    let HostTranscriptRead::Changes { changes, .. } =
        host_read(&fixture.service, &tab, Some(&cut)).unwrap()
    else {
        panic!("a position amendment must preserve replay");
    };
    let published: Vec<_> = changes
        .iter()
        .flat_map(|change| change.upserts.iter())
        .filter(|row| row.id == original.id)
        .collect();
    assert_eq!(published, vec![&current]);
}

#[test]
fn saved_bs2_structured_and_mixed_visits_page_through_two_returns() {
    for physical_lower in [false, true] {
        let (root, fixture, tab, file) = source(true);
        let cwd = root.path().to_str().unwrap();
        let provider = fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_type
            .clone()
            .unwrap();
        let saved_end = std::fs::metadata(&file).unwrap().len();
        // This is the persisted bs.2 shape, independent of today's projector/capture choice.
        let mut saved: ContextEpochArchive = serde_json::from_value(serde_json::json!({
            "provider":provider, "cwd":cwd, "session_id":"opening-session", "transport":"chat_backend",
            "visit":{"id":"saved-bs2", "tab_id":tab, "last_used_ms":0,
                "source_identity":"structured:opening-session", "end_offset":saved_end,
                "end_at":{"kind":"structured", "thread_id":"opening-session", "item_id":"message-opening-answer-2:text:0"}}
        })).unwrap();
        if physical_lower {
            let identity = tab_chat::session_file_identity(
                &fixture.service,
                &provider,
                cwd,
                "opening-session",
            )
            .unwrap();
            let lower = SourceRecord::Jsonl {
                incarnation: identity.into_string(),
                record_start: 0,
                record_row: 0,
            };
            let visit = saved.visit.as_mut().unwrap();
            visit.start_digest = tab_chat::session_record_digest(
                &fixture.service,
                &provider,
                cwd,
                "opening-session",
                &lower,
            )
            .unwrap();
            visit.start_after = Some(lower);
        }
        let old_aliases = [
            "opening-user-1",
            "message-opening-answer-1:text:0",
            "opening-user-2",
            "message-opening-answer-2:text:0",
        ];
        let mut expected: Vec<String> = old_aliases
            .into_iter()
            .skip(usize::from(physical_lower))
            .map(str::to_owned)
            .collect();
        install_visit(&fixture, &tab, saved);
        let mut parent = "opening-answer-2".to_owned();
        for round in 0..2 {
            let previous = fixture
                .service
                .mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .context_epoch_archives
                .last()
                .unwrap()
                .clone();
            let ids = append_visit(
                &file,
                "opening-session",
                &uuid::Uuid::new_v4().to_string(),
                Some(&parent),
            );
            parent = ids.last().unwrap().clone();
            expected.extend(ids.iter().enumerate().map(|(index, id)| {
                if index % 2 == 0 {
                    id.clone()
                } else {
                    format!("message-{id}:text:0")
                }
            }));
            let (runtime, session) = unloaded(&fixture, &tab);
            assert!(matches!(
                host_prefix::prepare_for_launch(&fixture.service, &session).unwrap(),
                host_prefix::LaunchPreparation::Ready
            ));
            session.thread_loaded.store(true, Ordering::Release);
            session.state.lock().phase = RuntimePhase::Ready;
            let (_, rows) = all_pages(&fixture.service, &tab);
            let aliases: Vec<_> = rows
                .iter()
                .filter(|row| matches!(row.kind.as_str(), "user" | "assistant"))
                .map(|row| {
                    row.runtime_source_item_id
                        .clone()
                        .expect("physical provenance retains the provider alias")
                })
                .collect();
            assert_eq!(aliases, expected);
            let (projected, _, end) = tab_chat::provider_visit_window(
                &fixture.service,
                &provider,
                cwd,
                "opening-session",
                None,
            )
            .unwrap();
            let last = projected
                .iter()
                .rev()
                .find(|row| row.kind != "system")
                .unwrap();
            let cursor = tab_chat::session_segments::visit_row_cursor(
                last,
                "opening-session",
                ContextEpochTransport::ChatBackend,
            )
            .unwrap();
            assert!(matches!(cursor, SourceRecord::Structured { .. }));
            let mut next = previous.clone();
            next.transport = ContextEpochTransport::ChatBackend;
            let visit = next.visit.as_mut().unwrap();
            visit.id = format!("next-{round}");
            visit.start_after = previous.visit.as_ref().unwrap().end_at.clone();
            visit.start_digest = previous.visit.as_ref().unwrap().end_digest.clone();
            visit.end_at = Some(cursor);
            visit.end_offset = Some(end);
            visit.source_identity = Some("structured:opening-session".into());
            visit.end_digest = None;
            drop(runtime);
            install_visit(&fixture, &tab, next);
        }
    }
}
