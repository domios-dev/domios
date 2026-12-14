use super::super::model::{HistoryBackfill, ItemCache};
use super::*;

fn turn_event(thread: &str, turn_id: &str, state: RuntimeTurnState) -> RuntimeEvent {
    translate(&AgentRuntimeEvent::TurnState {
        thread_id: thread.into(),
        turn_id: Some(turn_id.into()),
        state,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
        parent_thread_id: None,
    })
}

fn assistant_row(id: &str, turn_id: Option<&str>, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "assistant".into(),
        content: content.into(),
        tool_flow_id: turn_id.map(str::to_owned),
        ..Default::default()
    }
}

fn user_row(id: &str, turn_id: Option<&str>, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "user".into(),
        content: content.into(),
        tool_flow_id: turn_id.map(str::to_owned),
        ..Default::default()
    }
}

#[test]
fn unicode_byte_offset_appends_accept_valid_deltas_and_reject_utf16_or_stale_offsets() {
    let mut maps = RuntimeMaps::default();
    let mut cache = ItemCache::default();
    fold(
        &mut maps,
        1,
        &turn_event("sess-1", "t-1", RuntimeTurnState::Working),
    );
    let initial = assistant_row("msg-1:text:0", Some("t-1"), "");
    fold(
        &mut maps,
        1,
        &RuntimeEvent::ItemUpdated {
            thread_id: "sess-1".into(),
            item: initial.clone(),
        },
    );
    cache.reconcile_live(initial, 1);

    let deltas = ["Йоу. На связ", "и! 🌍✨\n", "漢字 + ASCII"];
    let mut byte_offset = 0usize;
    for (idx, delta) in deltas.iter().enumerate() {
        if idx == 1 {
            // UTF-16 code-unit length (12) differs from UTF-8 byte length (20) and must be rejected.
            let bad_utf16 = AgentRuntimeEvent::ChatItemAppend {
                thread_id: "sess-1".into(),
                item_id: "msg-1:text:0".into(),
                content: (*delta).into(),
                offset: deltas[0].encode_utf16().count(),
            };
            assert!(translate_with_items(&bad_utf16, &mut maps, false).is_none());
        }
        let valid = AgentRuntimeEvent::ChatItemAppend {
            thread_id: "sess-1".into(),
            item_id: "msg-1:text:0".into(),
            content: (*delta).into(),
            offset: byte_offset,
        };
        let event = translate_with_items(&valid, &mut maps, false).expect("valid byte offset");
        fold(&mut maps, 1, &event);
        if let RuntimeEvent::ItemUpdated { item, .. } = event {
            cache.reconcile_live(item, (idx + 2) as u64);
        }
        byte_offset += delta.len();
    }

    let expected = deltas.concat();
    assert_eq!(maps.items[0].item.content, expected);
    assert_eq!(cache.snapshot().len(), 1);
    assert_eq!(cache.snapshot()[0].content, expected);
}

#[test]
fn authoritative_final_repairs_skipped_append_in_place_and_survives_repeated_restore() {
    let mut maps = RuntimeMaps::default();
    let mut cache = ItemCache::default();

    // Turn 1: one-word Cyrillic reply "Маяк47".
    fold(
        &mut maps,
        1,
        &turn_event("sess-1", "t-1", RuntimeTurnState::Working),
    );
    let u1 = user_row("u-1", Some("t-1"), "one word");
    cache.reconcile_live(u1, 1);
    let a1 = assistant_row("msg-1:text:0", Some("t-1"), "Маяк47");
    fold(
        &mut maps,
        1,
        &RuntimeEvent::ItemUpdated {
            thread_id: "sess-1".into(),
            item: a1.clone(),
        },
    );
    cache.reconcile_live(a1, 2);
    fold(
        &mut maps,
        1,
        &turn_event("sess-1", "t-1", RuntimeTurnState::Idle),
    );

    // Turn 2: multi-delta Unicode reply with a skipped middle delta, repaired by authoritative final.
    fold(
        &mut maps,
        1,
        &turn_event("sess-1", "t-2", RuntimeTurnState::Working),
    );
    let u2 = user_row("u-2", Some("t-2"), "poem");
    cache.reconcile_live(u2, 3);
    let a2_start = assistant_row("msg-2:text:0", Some("t-2"), "");
    fold(
        &mut maps,
        1,
        &RuntimeEvent::ItemUpdated {
            thread_id: "sess-1".into(),
            item: a2_start.clone(),
        },
    );
    let live_seq = cache.reconcile_live(a2_start, 4).seq;

    let first_delta = AgentRuntimeEvent::ChatItemAppend {
        thread_id: "sess-1".into(),
        item_id: "msg-2:text:0".into(),
        content: "Йоу. На связ".into(),
        offset: 0,
    };
    let applied = translate_with_items(&first_delta, &mut maps, false).unwrap();
    fold(&mut maps, 1, &applied);
    if let RuntimeEvent::ItemUpdated { item, .. } = applied {
        cache.reconcile_live(item, 5);
    }

    // Middle delta skipped -> subsequent delta with post-gap offset is rejected.
    let post_gap = AgentRuntimeEvent::ChatItemAppend {
        thread_id: "sess-1".into(),
        item_id: "msg-2:text:0".into(),
        content: " 🚀".into(),
        offset: "Йоу. На связи!".len(),
    };
    assert!(translate_with_items(&post_gap, &mut maps, false).is_none());

    // Authoritative final repairs both RuntimeMaps and ItemCache in place preserving seq.
    let final_reply = "Йоу. На связи! 🚀";
    let final_row = assistant_row("msg-2:text:0", Some("t-2"), final_reply);
    let final_event = translate(&AgentRuntimeEvent::ChatItem {
        thread_id: "sess-1".into(),
        item: final_row.clone(),
    });
    fold(&mut maps, 1, &final_event);
    let repaired = cache.reconcile_live(final_row.clone(), 6);
    assert_eq!(repaired.seq, live_seq);
    assert_eq!(repaired.content, final_reply);

    // Repeated final retains the exact same single row and seq.
    let repeated = cache.reconcile_live(final_row, 7);
    assert_eq!(repeated.seq, live_seq);
    fold(
        &mut maps,
        1,
        &turn_event("sess-1", "t-2", RuntimeTurnState::Idle),
    );

    // Late partial after turn settled is rejected even at exact end offset.
    let late_partial = AgentRuntimeEvent::ChatItemAppend {
        thread_id: "sess-1".into(),
        item_id: "msg-2:text:0".into(),
        content: " late".into(),
        offset: final_reply.len(),
    };
    assert!(translate_with_items(&late_partial, &mut maps, false).is_none());

    // Turn 3: distinct turn with equal text "Маяк47" survives as a separate identity.
    fold(
        &mut maps,
        1,
        &turn_event("sess-1", "t-3", RuntimeTurnState::Working),
    );
    let u3 = user_row("u-3", Some("t-3"), "one word");
    cache.reconcile_live(u3, 8);
    let a3 = assistant_row("msg-3:text:0", Some("t-3"), "Маяк47");
    fold(
        &mut maps,
        1,
        &RuntimeEvent::ItemUpdated {
            thread_id: "sess-1".into(),
            item: a3.clone(),
        },
    );
    cache.reconcile_live(a3, 9);
    fold(
        &mut maps,
        1,
        &turn_event("sess-1", "t-3", RuntimeTurnState::Idle),
    );

    // Repeated history restore with matching canonical assistant IDs never duplicates or reorders.
    let history_page = vec![
        user_row("u-1", None, "one word"),
        assistant_row("msg-1:text:0", None, "Маяк47"),
        user_row("u-2", None, "poem"),
        assistant_row("msg-2:text:0", None, final_reply),
        user_row("u-3", None, "one word"),
        assistant_row("msg-3:text:0", None, "Маяк47"),
    ];
    for _ in 0..2 {
        let generation = cache.begin_backfill();
        cache.reconcile_backfill(history_page.clone());
        assert!(cache.finish_backfill(generation, HistoryBackfill::Complete));
    }

    let snapshot = cache.snapshot();
    let summary: Vec<(&str, &str)> = snapshot
        .iter()
        .map(|row| (row.id.as_str(), row.content.as_str()))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("u-1", "one word"),
            ("msg-1:text:0", "Маяк47"),
            ("u-2", "poem"),
            ("msg-2:text:0", final_reply),
            ("u-3", "one word"),
            ("msg-3:text:0", "Маяк47"),
        ]
    );
}
