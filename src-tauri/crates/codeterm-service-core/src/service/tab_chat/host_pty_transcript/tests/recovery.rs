use super::*;
use codeterm_types::host_transcript::{
    HostTranscriptPageResult, HostTranscriptTarget, HostTranscriptUnavailable,
};

fn message(record: u64, kind: &str, data: serde_json::Value) -> RichMessage {
    RichMessage {
        role: "assistant".into(),
        record_start: Some(record),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: kind.into(),
            data,
        }],
        ..Default::default()
    }
}

#[test]
fn an_evicted_completed_call_cannot_be_restored_from_its_running_record() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let call = message(
        10,
        "tool_use",
        serde_json::json!({"id":"exact","name":"opaque-tool","input":{},"tool_status":"running"}),
    );
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&call),
        &range("file", 0, 20),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let call_id = initial.rows[0].id.clone();
    let result = message(
        30,
        "tool_result",
        serde_json::json!({"tool_use_id":"exact","content":"opaque completion"}),
    );
    publish_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&result),
        &range("file", 20, 40),
    )
    .unwrap();
    let HostTranscriptRead::Page { page } = read(&fixture.service, &tab, None, None).unwrap()
    else {
        panic!("canonical owner page expected")
    };
    assert_eq!(page.rows[0].id, call_id);
    assert_eq!(page.rows[0].tool_status.as_deref(), Some("completed"));
    let later: Vec<_> = (0..MAX_ROWS)
        .map(|index| {
            message(
                100 + index as u64,
                "text",
                serde_json::json!({"text":"resident later row"}),
            )
        })
        .collect();
    publish_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &later,
        &range("file", 40, 100 + MAX_ROWS as u64),
    )
    .unwrap();
    let readers = [
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ];
    let listeners: Vec<_> = readers
        .iter()
        .map(|reader| {
            let reader = reader.clone();
            fixture
                .ui
                .listen(&format!("tab-chat-msg-{tab}"), move |payload| {
                    reader.lock().push(payload["transcript_change"].clone());
                })
        })
        .collect();
    assert!(!slot(&fixture.service, &tab)
        .lock()
        .as_ref()
        .unwrap()
        .positions
        .contains_key(&call_id));
    let captured = cut(&fixture.service, &tab);
    let physical = range("file", 0, 20);
    let raw = file::rows(
        &fixture.service,
        &tab,
        session,
        std::slice::from_ref(&call),
        &physical,
    )
    .unwrap();
    let identity = file::identity(session, None, &physical).unwrap();
    for path in 0..3 {
        assert_eq!(
            slot(&fixture.service, &tab).lock().as_ref().unwrap().older,
            HostTranscriptOlder::Available
        );
        let error = match path {
            0 => backfill_sourced_at_cut(
                &fixture.service,
                &tab,
                session,
                None,
                &initial.epoch,
                std::slice::from_ref(&call),
                &physical,
                HostTranscriptOlder::Complete,
                &captured,
                None,
            ),
            1 => seed_sourced(
                &fixture.service,
                &tab,
                session,
                None,
                std::slice::from_ref(&call),
                &physical,
                HostTranscriptOlder::Complete,
                &captured,
            ),
            _ => reader::seed_rows(
                &fixture.service,
                &tab,
                session,
                None,
                &identity,
                raw.clone(),
                HostTranscriptOlder::Complete,
                &captured,
            ),
        }
        .unwrap_err();
        assert!(is_canonical_call_unavailable(&error));
        assert_eq!(cut(&fixture.service, &tab).revision, captured.revision);
        assert_eq!(
            slot(&fixture.service, &tab).lock().as_ref().unwrap().older,
            HostTranscriptOlder::Available
        );
        let Some(HostTranscriptRead::Page { page }) =
            reader::read(&fixture.service, &tab, session, None, None).unwrap()
        else {
            panic!("authoritative reattach page expected")
        };
        assert_eq!(page.older, HostTranscriptOlder::Available);
    }
    let mut mixed_seed = vec![call.clone()];
    mixed_seed.extend(later);
    seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &mixed_seed,
        &range("file", 0, 100 + MAX_ROWS as u64),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let first = slot(&fixture.service, &tab)
        .lock()
        .as_ref()
        .unwrap()
        .rows
        .first_key_value()
        .unwrap()
        .1
        .id
        .clone();
    let HostTranscriptPageResult::Page { page: boundary } = reader::page(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &HostTranscriptTarget::Before { id: first },
    )
    .unwrap() else {
        panic!("retained boundary must remain readable")
    };
    assert!(boundary.rows.is_empty());
    assert_eq!(boundary.older, HostTranscriptOlder::Lost);
    assert_eq!(cut(&fixture.service, &tab).revision, captured.revision);
    let newer = message(50, "text", serde_json::json!({"text":"readable newer row"}));
    let older = message(
        5,
        "text",
        serde_json::json!({"text":"before lost boundary"}),
    );
    let mixed = backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &[older, call, newer],
        &range("file", 0, 60),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
        None,
    )
    .unwrap();
    assert_eq!(mixed.rows.len(), 1);
    assert_eq!(mixed.rows[0].content, "readable newer row");
    assert_eq!(mixed.older, HostTranscriptOlder::Lost);
    assert_eq!(mixed.revision, captured.revision);
    let page = backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &[result],
        &range("file", 20, 40),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
        None,
    )
    .unwrap();
    assert!(page.rows.is_empty());
    assert_eq!(page.revision, captured.revision);
    let owner = slot(&fixture.service, &tab);
    let held = owner.lock();
    let source = held.as_ref().unwrap();
    assert!(!source.positions.contains_key(&call_id));
    assert!(source.changed_calls.contains(&call_id));
    assert!(!source.results.contains("exact"));
    assert_eq!(source.older, HostTranscriptOlder::Available);
    drop(held);
    for reader in &readers {
        assert!(reader.lock().is_empty());
    }
    for listener in listeners {
        fixture.ui.unlisten(listener);
    }
}

#[test]
fn reseeding_a_resident_call_adopts_completion_before_retiring_delayed_result() {
    resident_late_result(false);
}

#[test]
fn a_late_result_accounts_for_an_unchanged_resident_record_neighbour() {
    resident_late_result(true);
}

fn resident_late_result(with_neighbour: bool) {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let mut call = message(
        10,
        "tool_use",
        serde_json::json!({"id":"exact","name":"opaque-tool","input":{},"tool_status":"running"}),
    );
    if with_neighbour {
        call.blocks[0].data["input"] = serde_json::json!({"opaque":"x".repeat(8 * 1024 * 1024)});
        call.blocks.insert(0, crate::agent::chat_types::MessageBlock {
            kind: "image".into(),
            data: serde_json::json!({"source":{"data":"A".repeat(3 * 1024 * 1024),"media_type":"image/png"}}),
        });
    }
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&call),
        &range("file", 0, 20),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_eq!(initial.rows[0].tool_status.as_deref(), Some("running"));
    let call_id = initial.rows[0].id.clone();
    let call_seq = initial.rows[0].seq;
    let readers = [
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ];
    let listeners: Vec<_> = readers
        .iter()
        .map(|reader| {
            let reader = reader.clone();
            fixture
                .ui
                .listen(&format!("tab-chat-msg-{tab}"), move |payload| {
                    reader.lock().push(payload["transcript_change"].clone())
                })
        })
        .collect();
    let result = message(
        30,
        "tool_result",
        serde_json::json!({"tool_use_id":"exact","content": if with_neighbour {
            "x".repeat(6 * 1024 * 1024)
        } else { "opaque completion".into() }}),
    );
    if with_neighbour {
        publish_sourced(
            &fixture.service,
            &tab,
            session,
            None,
            std::slice::from_ref(&result),
            &range("file", 20, 40),
        )
        .unwrap();
    }
    let reseeded = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &[call, result.clone()],
        &range("file", 0, 40),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_eq!(reseeded.epoch, initial.epoch);
    assert_eq!(reseeded.rows.len(), 1);
    assert_eq!(reseeded.rows[0].id, call_id);
    assert_eq!(reseeded.rows[0].seq, call_seq);
    assert_eq!(reseeded.rows[0].tool_status.as_deref(), Some("completed"));
    let expected_result = reseeded.rows[0].tool_result.as_deref().unwrap();
    if with_neighbour {
        assert!(expected_result.contains("[content truncated:"));
        assert_eq!(
            reseeded.rows[0].tool_input.as_ref().unwrap()["opaque"]
                .as_str()
                .unwrap()
                .len(),
            8 * 1024 * 1024
        );
        let HostTranscriptPageResult::Page { page: image } = reader::page(
            &fixture.service,
            &tab,
            session,
            None,
            &initial.epoch,
            &HostTranscriptTarget::Before {
                id: call_id.clone(),
            },
        )
        .unwrap() else {
            panic!("the unchanged image neighbour must remain readable")
        };
        assert_eq!(image.rows.len(), 1);
        assert_eq!(
            image.rows[0].image_data.as_ref().unwrap().len(),
            3 * 1024 * 1024
        );
        assert!(
            super::super::super::host_page_edge::row_bytes(&image.rows[0]).unwrap()
                + super::super::super::host_page_edge::row_bytes(&reseeded.rows[0]).unwrap()
                <= super::super::super::host_page_edge::MAX_ROW_BYTES
        );
    } else {
        assert_eq!(expected_result, "opaque completion");
    }
    for reader in &readers {
        let events = reader.lock();
        let completions: Vec<_> = events
            .iter()
            .filter_map(|change| change["upserts"].as_array())
            .flatten()
            .filter(|row| row["id"] == call_id)
            .collect();
        if with_neighbour && completions.is_empty() {
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["epoch"], initial.epoch);
            assert_eq!(events[0]["revision"], reseeded.revision);
            for field in ["upserts", "appends", "removals"] {
                assert!(events[0][field].as_array().unwrap().is_empty());
            }
            let Some(HostTranscriptRead::Page { page }) =
                reader::read(&fixture.service, &tab, session, None, None).unwrap()
            else {
                panic!("a bounded journal gap must attach to the completed canonical call")
            };
            assert_eq!(page.rows, reseeded.rows);
        } else {
            assert_eq!(completions.len(), 1);
            assert_eq!(completions[0]["toolResult"].as_str(), Some(expected_result));
            assert_eq!(completions[0]["toolStatus"], "completed");
        }
        assert!(events
            .iter()
            .filter_map(|change| change["upserts"].as_array())
            .flatten()
            .all(|row| row["id"] == call_id));
    }
    let revision = reseeded.revision;
    let counts = readers.each_ref().map(|reader| reader.lock().len());
    publish_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &[result],
        &range("file", 20, 40),
    )
    .unwrap();
    assert_eq!(cut(&fixture.service, &tab).revision, revision);
    for (reader, expected) in readers.iter().zip(counts) {
        assert_eq!(reader.lock().len(), expected);
    }
    let Some(HostTranscriptRead::Page { page }) =
        reader::read(&fixture.service, &tab, session, None, None).unwrap()
    else {
        panic!("canonical owner page expected")
    };
    assert_eq!(page.rows, reseeded.rows);
    for listener in listeners {
        fixture.ui.unlisten(listener);
    }
}

#[test]
fn idle_backfill_retires_an_exhausted_epoch_and_a_fresh_tail_can_continue() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let seed_start = 2 + MAX_RETIRED_RESULTS as u64 * 2;
    let tail = message(
        seed_start + 1,
        "text",
        serde_json::json!({"text":"opaque tail"}),
    );
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        std::slice::from_ref(&tail),
        &range("file", seed_start, seed_start + 10),
        HostTranscriptOlder::Available,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    for batch in 0..MAX_RETIRED_RESULTS / MAX_RESULTS {
        let start = 2 + (batch * MAX_RESULTS * 2) as u64;
        let mut messages = Vec::new();
        for index in 0..MAX_RESULTS {
            let record = start + index as u64 * 2;
            let id = format!("tool-{batch}-{index}");
            messages.push(message(
                record,
                "tool_use",
                serde_json::json!({"id":id,"name":"opaque-tool","input":{}}),
            ));
            messages.push(message(
                record + 1,
                "tool_result",
                serde_json::json!({"tool_use_id":id,"content":"opaque result"}),
            ));
        }
        backfill_sourced(
            &fixture.service,
            &tab,
            session,
            None,
            &initial.epoch,
            &messages,
            &range("file", start, start + (MAX_RESULTS * 2) as u64),
            HostTranscriptOlder::Available,
        )
        .unwrap();
    }
    assert_eq!(
        slot(&fixture.service, &tab)
            .lock()
            .as_ref()
            .unwrap()
            .retired_results
            .len(),
        MAX_RETIRED_RESULTS
    );
    let result = message(
        1,
        "tool_result",
        serde_json::json!({"tool_use_id":"last-tool","content":"last result"}),
    );
    backfill_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        std::slice::from_ref(&result),
        &range("file", 1, 2),
        HostTranscriptOlder::Available,
    )
    .unwrap();
    let call = message(
        0,
        "tool_use",
        serde_json::json!({"id":"last-tool","name":"opaque-tool","input":{}}),
    );
    assert!(backfill_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        std::slice::from_ref(&call),
        &range("file", 0, 1),
        HostTranscriptOlder::Complete
    )
    .is_err());
    assert!(cut(&fixture.service, &tab).epoch.is_none());
    let target = HostTranscriptTarget::Before {
        id: initial.rows[0].id.clone(),
    };
    assert!(matches!(
        reader::page(
            &fixture.service,
            &tab,
            session,
            None,
            &initial.epoch,
            &target
        )
        .unwrap(),
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ));
    let fresh = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &[tail],
        &range("file", seed_start, seed_start + 10),
        HostTranscriptOlder::Available,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_ne!(fresh.epoch, initial.epoch);
    assert_eq!(fresh.rows.len(), 1);
    let recovered = backfill_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &fresh.epoch,
        &[call, result],
        &range("file", 0, 2),
        HostTranscriptOlder::Complete,
    )
    .unwrap();
    assert_eq!(recovered.epoch, fresh.epoch);
    assert_eq!(recovered.rows.len(), 1);
    assert_eq!(
        recovered.rows[0].tool_result.as_deref(),
        Some("last result")
    );
}
