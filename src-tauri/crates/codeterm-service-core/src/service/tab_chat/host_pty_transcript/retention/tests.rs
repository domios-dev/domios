use super::*;

fn row(id: &str, seq: i64, record: u64) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: "assistant".into(),
        source_record: Some(SourceRecord::Jsonl {
            incarnation: "own-file".into(),
            record_start: record,
            record_row: seq as u32,
        }),
        ..Default::default()
    }
}

#[test]
fn eviction_removes_a_physical_record_including_remapped_members() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Complete, true);
    source
        .ingest(
            vec![row("first", 0, 0), row("second", 1, 0), row("third", 2, 0)],
            false,
        )
        .unwrap();
    source.positions.remove("second");
    source.upsert(row("send-id", 1, 0), false).unwrap();
    source
        .ingest(
            (3..MAX_ROWS as i64 + 2)
                .map(|seq| row(&format!("later-{seq}"), seq, seq as u64))
                .collect(),
            false,
        )
        .unwrap();
    for id in ["first", "second", "third", "send-id"] {
        assert!(!source.positions.contains_key(id));
    }
    assert_eq!(source.rows.first_key_value().unwrap().0, &3);
    assert!(source.rows.len() <= MAX_ROWS);
    assert_eq!(source.records.rows.len(), source.rows.len());
    assert_eq!(
        source
            .records
            .records
            .values()
            .map(|record| record.bytes)
            .sum::<usize>(),
        source.bytes
    );
}

#[test]
fn one_record_can_exceed_the_row_limit_and_body_projection_preserves_its_rows() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Complete, true);
    source
        .ingest(
            (0..MAX_ROWS as i64 + 1)
                .map(|seq| row(&format!("member-{seq}"), seq, 0))
                .collect(),
            false,
        )
        .unwrap();
    assert_eq!(source.rows.len(), MAX_ROWS + 1);
    assert_eq!(source.records.records.len(), 1);
    source
        .upsert(row("next-record", MAX_ROWS as i64 + 1, 10), false)
        .unwrap();
    assert_eq!(source.rows.len(), 1);
    assert!(source.positions.contains_key("next-record"));
    let mut empty = Source::new("other-file".into(), HostTranscriptOlder::Complete, true);
    let mut huge = row("huge", 1, 0);
    huge.content = "x".repeat(MAX_RECORD_BYTES);
    empty.ingest(vec![row("small", 0, 0), huge], false).unwrap();
    assert_eq!(empty.rows.len(), 2);
    assert!(empty.rows[&1].content.contains("[content truncated:"));
    assert!(empty.bytes <= MAX_RECORD_BYTES);
    let mut refused = Source::new(
        "invalid-metadata".into(),
        HostTranscriptOlder::Complete,
        true,
    );
    let identity = row(&"x".repeat(MAX_RECORD_BYTES + 1), 1, 0);
    assert!(refused
        .ingest(vec![row("small", 0, 0), identity], false)
        .is_err());
    assert!(refused.rows.is_empty());
    assert_eq!(refused.revision, 0);
    assert!(refused.records.rows.is_empty());
}

#[test]
fn record_metadata_leaves_with_orphan_and_notice_removal() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Complete, true);
    source.ingest(vec![row("notice", 0, 0)], false).unwrap();
    source.notices.insert("notice".into());
    source.clear_notices();
    assert!(source.records.rows.is_empty());
    let mut result = row("result", 2, 20);
    result.kind = "tool_result".into();
    result.tool_id = Some("exact-tool".into());
    result.tool_result = Some("opaque result".into());
    source.ingest(vec![result], false).unwrap();
    let mut call = row("call", 1, 10);
    call.kind = "tool_call".into();
    call.tool_id = Some("exact-tool".into());
    source.ingest(vec![call], true).unwrap();
    assert!(!source.records.rows.contains_key(&2));
    assert!(source.retired_results.contains("result"));
    assert_eq!(source.records.rows.len(), source.rows.len());
}
