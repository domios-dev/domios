use super::*;

fn filter_validated(
    previous: &ContextEpochArchive,
    rows: Vec<ChatMsg>,
    start: u64,
) -> Result<Vec<ChatMsg>, String> {
    filter_projection(previous, rows, start).map(|projection| projection.rows)
}

#[test]
fn overlapping_unknown_members_are_incomplete_while_exact_members_survive() {
    let projection = filter_projection(
        &previous(),
        vec![
            row("old", Some(10)),
            row("unplaced", None),
            row("current", Some(30)),
        ],
        0,
    )
    .unwrap();
    assert!(projection.incomplete);
    assert_eq!(projection.rows, vec![row("current", Some(30))]);
    assert!(
        !filter_projection(&previous(), vec![row("later", None)], 30)
            .unwrap()
            .incomplete
    );
}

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
    assert!(
        filter_validated(&previous(), vec![row("unknown-position", None)], 0)
            .unwrap()
            .is_empty()
    );
    let rows = filter_validated(&previous(), vec![row("after-cut", None)], 20).unwrap();
    assert_eq!(rows[0].id, "after-cut");
}

#[test]
fn a_record_boundary_without_an_end_offset_admits_a_later_complete_window() {
    let mut previous = previous();
    previous.visit.as_mut().unwrap().end_offset = None;
    for kind in ["user", "assistant", "thinking", "tool_call", "system"] {
        let mut unanchored = row("tail", None);
        unanchored.kind = kind.into();
        let rows = filter_validated(&previous, vec![unanchored.clone()], 30).unwrap();
        assert_eq!(rows, vec![unanchored]);
    }
    let rows = filter_validated(
        &previous,
        vec![
            row("old", Some(10)),
            row("unplaced", None),
            row("new", Some(30)),
        ],
        0,
    )
    .unwrap();
    assert_eq!(rows, vec![row("new", Some(30))]);
    assert!(
        filter_validated(&previous, vec![row("same-record-unplaced", None)], 10)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn an_offset_only_boundary_omits_unplaceable_rows_without_leaking_old_rows() {
    let mut previous = previous();
    previous.visit.as_mut().unwrap().end_at = None;
    let rows = filter_validated(
        &previous,
        vec![
            row("old", Some(10)),
            row("unplaced", None),
            row("new", Some(30)),
        ],
        0,
    )
    .unwrap();
    assert_eq!(rows, vec![row("new", Some(30))]);
}
