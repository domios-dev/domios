use super::*;

fn previous() -> ContextEpochArchive {
    serde_json::from_value(serde_json::json!({
        "provider":"opaque-provider", "cwd":"opaque-cwd", "session_id":"A",
        "visit":{"id":"first-A","tab_id":"owning-tab","last_used_ms":0,
            "end_at":{"kind":"jsonl","incarnation":"file","record_start":10,"record_row":0},"end_offset":20}
    })).unwrap()
}

fn row(id: &str, position: Option<u64>) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "user".into(),
        content: "identical opaque text".into(),
        source_record: position.map(|record_start| SourceRecord::Jsonl {
            incarnation: "file".into(),
            record_start,
            record_row: 0,
        }),
        ..Default::default()
    }
}

#[test]
fn returning_to_a_filters_the_first_visit_by_exact_source_boundary_only() {
    let rows = filter_validated(
        &previous(),
        vec![row("first-A", Some(10)), row("second-A", Some(30))],
        0,
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "second-A");
    assert_eq!(rows[0].content, "identical opaque text");
}

#[test]
fn an_unanchored_projection_requires_a_window_already_after_the_validated_lower_cut() {
    assert!(filter_validated(&previous(), vec![row("unknown-position", None)], 0).is_err());
    let rows = filter_validated(&previous(), vec![row("after-cut", None)], 20).unwrap();
    assert_eq!(rows[0].id, "after-cut");
}
