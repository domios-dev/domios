use super::*;
use codeterm_types::agent::{chat_types::ChatAttachment, delivery::SourceRecord};

#[test]
fn accepted_images_stay_intact_and_larger_bodies_keep_their_identity() {
    let mut row = ChatMsg {
        id: "own-image".into(),
        kind: "image".into(),
        seq: -17,
        image_data: Some("x".repeat(5 * 1024 * 1024)),
        ..Default::default()
    };
    project_accepted_row(&mut row).unwrap();
    assert_eq!(row.image_data.as_ref().unwrap().len(), 5 * 1024 * 1024);
    row.image_data = Some("x".repeat(MAX_ROW_BYTES + 1));
    row.tool_result = Some("keep this result".into());
    project_accepted_row(&mut row).unwrap();
    assert_eq!((&*row.id, row.seq, &*row.kind), ("own-image", -17, "image"));
    assert!(row
        .image_data
        .as_ref()
        .unwrap()
        .starts_with("[image omitted:"));
    assert_eq!(row.tool_result.as_deref(), Some("keep this result"));
    assert!(row_bytes(&row).unwrap() <= MAX_ROW_BYTES);
}

#[test]
fn oversized_text_and_structured_bodies_release_their_large_storage() {
    let mut row = ChatMsg {
        id: "own-tool".into(),
        seq: 42,
        kind: "tool_call".into(),
        tool_id: Some("exact-tool".into()),
        tool_status: Some("completed".into()),
        tool_result: Some("x".repeat(MAX_ROW_BYTES + 1)),
        ..Default::default()
    };
    project_accepted_row(&mut row).unwrap();
    assert!(row
        .tool_result
        .as_ref()
        .unwrap()
        .contains("[content truncated:"));
    assert!(row.tool_result.as_ref().unwrap().capacity() < 8192);
    row.tool_input = Some(Value::String("x".repeat(MAX_ROW_BYTES + 1)));
    project_accepted_row(&mut row).unwrap();
    assert!(row_bytes(&row).unwrap() <= MAX_ROW_BYTES);
    assert_eq!(row.tool_id.as_deref(), Some("exact-tool"));
    assert_eq!(row.tool_status.as_deref(), Some("completed"));
    assert_eq!(row.seq, 42);
}

#[test]
fn one_physical_record_is_bounded_without_removing_any_projected_member() {
    let mut rows: Vec<_> = (0..3)
        .map(|index| ChatMsg {
            id: format!("send-{index}"),
            seq: 1024 + index,
            kind: "user".into(),
            content: format!("member-{index}"),
            source_record: Some(SourceRecord::Jsonl {
                incarnation: "own-file".into(),
                record_start: 1,
                record_row: index as u32,
            }),
            attachments: Some(vec![ChatAttachment {
                id: format!("attachment-{index}"),
                mime_type: "image/png".into(),
                data: Some("x".repeat(6 * 1024 * 1024)),
                ..Default::default()
            }]),
            ..Default::default()
        })
        .collect();
    project_accepted_rows(&mut rows).unwrap();
    assert_eq!(rows.len(), 3);
    assert!(
        rows.iter()
            .map(|row| row_bytes(row).unwrap())
            .sum::<usize>()
            <= MAX_ROW_BYTES
    );
    for (index, row) in rows.iter().enumerate() {
        assert_eq!(row.id, format!("send-{index}"));
        assert_eq!(row.seq, 1024 + index as i64);
        assert_eq!(row.content, format!("member-{index}"));
        let attachment = &row.attachments.as_ref().unwrap()[0];
        assert_eq!(attachment.id, format!("attachment-{index}"));
        assert!(attachment
            .data
            .as_ref()
            .unwrap()
            .starts_with("[image omitted:"));
    }
}

#[test]
fn completion_projection_does_not_rewrite_unchanged_record_members() {
    let record = SourceRecord::Jsonl {
        incarnation: "own-file".into(),
        record_start: 1,
        record_row: 0,
    };
    let mut rows = vec![
        ChatMsg {
            id: "neighbour".into(),
            kind: "image".into(),
            seq: 1,
            image_data: Some("x".repeat(3 * 1024 * 1024)),
            source_record: Some(record.clone()),
            ..Default::default()
        },
        ChatMsg {
            id: "call".into(),
            kind: "tool_call".into(),
            seq: 2,
            content: "x".repeat(8 * 1024 * 1024),
            tool_result: Some("x".repeat(6 * 1024 * 1024)),
            source_record: Some(record),
            ..Default::default()
        },
    ];
    project_reconciled_rows(&mut rows, &HashSet::from(["call".into()])).unwrap();
    assert_eq!(rows[0].image_data.as_ref().unwrap().len(), 3 * 1024 * 1024);
    assert!(rows[1]
        .tool_result
        .as_ref()
        .unwrap()
        .contains("[content truncated:"));
    assert_eq!(rows[1].content.len(), 8 * 1024 * 1024);
    assert!(
        rows.iter()
            .map(|row| row_bytes(row).unwrap())
            .sum::<usize>()
            <= MAX_ROW_BYTES
    );
}
