use super::*;

fn saved() -> ContextEpochArchive {
    serde_json::from_value(serde_json::json!({
        "provider":"fixture", "cwd":"fixture", "session_id":"S", "transport":"chat_backend",
        "visit":{"id":"saved-bs2","tab_id":"tab","last_used_ms":0,
            "source_identity":"structured:S","end_offset":41,
            "end_at":{"kind":"structured","thread_id":"S","item_id":"provider-last"}}
    }))
    .unwrap()
}

fn rows() -> Vec<ChatMsg> {
    ["old", "first", "last", "later"]
        .into_iter()
        .enumerate()
        .map(|(index, id)| ChatMsg {
            id: id.into(),
            kind: "assistant".into(),
            runtime_source_item_id: Some(format!("provider-{id}")),
            source_record: Some(SourceRecord::Jsonl {
                incarnation: "file".into(),
                record_start: 10 * (index as u64 + 1),
                record_row: 0,
            }),
            ..Default::default()
        })
        .collect()
}

#[test]
fn a_saved_structured_cut_matches_its_alias_even_with_physical_provenance() {
    let archive = saved();
    let old = super::super::visit_messages(&archive, rows()).unwrap();
    assert_eq!(
        old.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["old", "first", "last"]
    );
    let current = super::super::rows_after_visit_at(&archive, rows(), Some(0)).unwrap();
    assert_eq!(
        current
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["later"]
    );
    assert_eq!(
        visit_row_cursor(&rows()[2], "S", ContextEpochTransport::ChatBackend),
        archive.visit.as_ref().unwrap().end_at
    );
}

#[test]
fn mixed_visit_bounds_each_use_their_own_kind_and_reject_foreign_scope() {
    for physical_lower in [true, false] {
        let mut archive = saved();
        let visit = archive.visit.as_mut().unwrap();
        visit.start_after = Some(if physical_lower {
            rows()[0].source_record.clone().unwrap()
        } else {
            SourceRecord::Structured {
                thread_id: "S".into(),
                item_id: "provider-old".into(),
            }
        });
        if !physical_lower {
            visit.end_at = rows()[2].source_record.clone();
        }
        let result = super::super::visit_messages(&archive, rows()).unwrap();
        assert_eq!(
            result.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["first", "last"]
        );
        let mut foreign = rows();
        foreign[1].source_record = Some(SourceRecord::Jsonl {
            incarnation: "foreign".into(),
            record_start: 20,
            record_row: 0,
        });
        assert!(super::super::visit_messages(&archive, foreign).is_err());
    }
}

#[test]
fn jsonl_visit_cuts_include_the_whole_boundary_record_regardless_of_member_ordinals() {
    let mut archive = saved();
    archive.visit.as_mut().unwrap().end_at = rows()[1].source_record.clone();
    let mut members = rows();
    members[2].source_record = Some(SourceRecord::Jsonl {
        incarnation: "file".into(),
        record_start: 20,
        record_row: 17,
    });
    assert_eq!(
        super::super::visit_messages(&archive, members.clone())
            .unwrap()
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["old", "first", "last"]
    );
    assert_eq!(
        super::super::rows_after_visit_at(&archive, members.clone(), Some(0))
            .unwrap()
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["later"]
    );
    archive.visit.as_mut().unwrap().start_after = members[2].source_record.clone();
    assert!(super::super::visit_messages(&archive, members)
        .unwrap()
        .is_empty());
}
