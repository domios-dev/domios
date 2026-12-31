use super::*;
use crate::service::agent_runtime::engine::{self, sync_fixture};
use crate::service::agent_runtime::model::ItemCache;

#[test]
fn failed_prefix_pair_commit_is_retryable_and_updates_both_readers_once() {
    let orphan = ChatMsg {
        id: "tool:result".into(),
        seq: -1,
        kind: "tool_result".into(),
        tool_id: Some("exact-tool".into()),
        tool_result: Some("opaque result".into()),
        tool_status: Some("completed".into()),
        ..Default::default()
    };
    let mut state = State::default();
    state
        .ingest(vec![orphan.clone()], 2000, 3000, |_, _| Ok(()))
        .unwrap();
    let mut cache = ItemCache::default();
    cache.seed_prefix(vec![orphan.clone()]).unwrap();
    let epoch = cache.counting_epoch().to_owned();
    let reader_a = cache.revision();
    let reader_b = reader_a;
    let mut page = vec![ChatMsg {
        id: "tool".into(),
        seq: -1000,
        kind: "tool_call".into(),
        tool_id: Some("exact-tool".into()),
        tool_status: Some("running".into()),
        ..Default::default()
    }];
    page.extend((0..513).map(|index| ChatMsg {
        id: format!("earlier-{index}"),
        seq: -999 + index,
        kind: "assistant".into(),
        content: "opaque".into(),
        ..Default::default()
    }));
    let previous_bytes = state.bytes;
    assert!(state
        .ingest(page.clone(), 0, 2000, |upserts, removals| {
            assert_eq!(upserts.len(), 1);
            assert_eq!(removals, [orphan.id.clone()]);
            Err("injected canonical commit failure".into())
        })
        .is_err());
    assert!(state.results.contains("exact-tool"));
    assert!(!state.removed.contains(&orphan.id));
    assert!(!state.locations.contains_key("tool"));
    assert!(!state.rows.contains_key("tool"));
    assert_eq!(state.bytes, previous_bytes);
    assert_eq!(state.first_window, Some((2000, 3000)));
    assert_eq!(cache.revision(), reader_a);

    let output = state
        .ingest(page.clone(), 0, 2000, |upserts, removals| {
            cache.publish_prefix_changes(upserts, removals)
        })
        .unwrap();
    assert_eq!(output.len(), 514);
    assert_eq!(output[0].tool_status.as_deref(), Some("completed"));
    assert_eq!(output[0].tool_result.as_deref(), Some("opaque result"));
    assert!(!state.results.contains("exact-tool"));
    assert!(state.removed.contains(&orphan.id));
    for reader in [reader_a, reader_b] {
        let changes = cache.transcript_changes(&epoch, reader).unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].removals, [orphan.id.clone()]);
        assert_eq!(changes[1].upserts.len(), 1);
        assert_eq!(changes[1].upserts[0].id, "tool");
        assert_eq!(
            changes[1].upserts[0].tool_result.as_deref(),
            Some("opaque result")
        );
    }
    let revision = cache.revision();
    state
        .ingest(page, 0, 2000, |upserts, removals| {
            assert!(upserts.is_empty());
            assert!(removals.is_empty());
            Ok(())
        })
        .unwrap();
    assert_eq!(cache.revision(), revision);
}

#[test]
fn same_binding_replacement_gets_a_new_prefix_epoch_but_reconnect_keeps_it() {
    let (fixture, tab, _peer, _cleanup) =
        sync_fixture::runtime_fixture_with_stored_history(sync_fixture::RUNTIME_FIXTURE_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    assert!(prepare(&fixture.service, &session).unwrap());
    let initial = current(&session).unwrap();
    let epoch = initial.epoch.clone();
    assert!(transcript::has_epoch_log(&session));
    session.cache.lock().reconcile(ChatMsg {
        id: "live-after-cut".into(),
        kind: "assistant".into(),
        content: "opaque".into(),
        ..Default::default()
    });
    assert!(prepare(&fixture.service, &session).unwrap());
    assert!(Arc::ptr_eq(&initial, &current(&session).unwrap()));
    assert!(session.cache.lock().get("live-after-cut").is_some());
    session.context.lock().epoch += 1;
    assert!(current(&session).is_none());
    assert!(prepare(&fixture.service, &session).unwrap());
    let replacement = current(&session).unwrap();
    assert_ne!(replacement.epoch, epoch);
    assert!(!Arc::ptr_eq(&initial, &replacement));
    assert!(transcript::has_epoch_log(&session));
    assert!(session.cache.lock().get("live-after-cut").is_none());
}

#[test]
fn repeated_prefix_items_keep_their_first_sequence_earliest_position_and_newest_body() {
    use codeterm_types::agent::delivery::SourceRecord;
    let position = |start| {
        Some(SourceRecord::Jsonl {
            incarnation: "same-file".into(),
            record_start: start,
            record_row: 0,
        })
    };
    let mut state = State::default();
    let newest = ChatMsg {
        id: "call".into(),
        kind: "tool_call".into(),
        seq: -10,
        content: "newest body".into(),
        source_record: position(200),
        ..Default::default()
    };
    let first = state.ingest(vec![newest], 200, 300, |_, _| Ok(())).unwrap();
    let mut cache = ItemCache::default();
    cache.seed_prefix(first).unwrap();
    let cut = cache.revision();
    let earlier = ChatMsg {
        id: "call".into(),
        kind: "tool_call".into(),
        seq: -100,
        content: "old body".into(),
        source_record: position(100),
        ..Default::default()
    };
    let rows = state
        .ingest(vec![earlier], 100, 200, |_, _| Ok(()))
        .unwrap();
    assert!(cache.retain_prefix_positions(&rows));
    let canonical = cache.canonical_prefix_page(rows).unwrap();
    assert_eq!(canonical.len(), 1);
    assert_eq!(canonical[0].seq, -10);
    assert_eq!(canonical[0].source_record, position(100));
    assert_eq!(canonical[0].content, "newest body");
    let changes = cache
        .transcript_changes(cache.counting_epoch(), cut)
        .unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].upserts, canonical);
    let output = ChatMsg {
        id: "call:output".into(),
        kind: "tool_result".into(),
        seq: -9,
        source_record: position(200),
        ..Default::default()
    };
    let rows = state.ingest(vec![output], 200, 300, |_, _| Ok(())).unwrap();
    assert_eq!(rows[0].source_record, position(200));
    cache.reconcile(ChatMsg {
        content: "later live body".into(),
        source_record: position(300),
        ..canonical[0].clone()
    });
    assert_eq!(cache.get("call").unwrap().source_record, position(100));
    assert_eq!(cache.get("call").unwrap().content, "later live body");
}
