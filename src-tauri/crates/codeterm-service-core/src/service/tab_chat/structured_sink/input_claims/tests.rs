use super::*;
use crate::service::chat_send_transaction::{ChatSendState, MatchedRow, SourceRowRef};

fn status(id: &str, ordinal: u32) -> ChatSendStatus {
    ChatSendStatus {
        send_id: id.into(),
        tab_id: "tab".into(),
        state: ChatSendState::Sent,
        error: None,
        ledger_id: "ledger".into(),
        sequence: ordinal as u64,
        retained_from: 1,
        correlation_id: None,
        pending_reason: None,
        system_send: None,
        matched_row: Some(MatchedRow {
            source: SourceRowRef {
                source_session_id: "session".into(),
                record: record(),
            },
            ordinal,
        }),
    }
}

fn record() -> SourceRecord {
    SourceRecord::Jsonl {
        incarnation: "source".into(),
        record_start: 10,
        record_row: 0,
    }
}

#[test]
fn one_record_claiming_identical_inputs_publishes_each_exact_send_once_before_later_rows() {
    let rows = vec![
        ChatMsg {
            id: "provider-input".into(),
            kind: "user".into(),
            content: "opaque batch".into(),
            source_record: Some(record()),
            seq: 10 * 1024,
            ..Default::default()
        },
        ChatMsg {
            id: "answer".into(),
            kind: "assistant".into(),
            content: "opaque answer".into(),
            source_record: Some(record()),
            seq: 10 * 1024 + 1,
            ..Default::default()
        },
    ];
    let mapped = apply(
        "session",
        rows,
        &[status("send-a", 1), status("send-b", 2)],
        |_| Some("same input".into()),
    )
    .unwrap();
    assert_eq!(
        mapped.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["send-a", "send-b", "answer"]
    );
    assert_eq!(mapped[0].content, "same input");
    assert_eq!(mapped[1].content, "same input");
    assert_eq!(
        mapped.iter().map(|row| row.seq).collect::<Vec<_>>(),
        [10240, 10241, 10242]
    );
    assert!(mapped[..2]
        .iter()
        .all(|row| row.runtime_source_item_id.as_deref() == Some("provider-input")));
}

#[test]
fn projected_members_keep_their_own_attachments_and_sender_metadata() {
    let attachment = |id: &str| codeterm_types::agent::chat_types::ChatAttachment {
        id: id.into(),
        mime_type: "image/png".into(),
        ..Default::default()
    };
    let first = ChatMsg {
        id: "send-a".into(),
        kind: "user".into(),
        content: "first body".into(),
        source_record: Some(record()),
        runtime_source_item_id: Some("provider-input".into()),
        attachments: Some(vec![attachment("A")]),
        from_label: Some("first sender".into()),
        ..Default::default()
    };
    let second = ChatMsg {
        id: "send-b".into(),
        kind: "user".into(),
        content: "second body".into(),
        source_record: Some(record()),
        attachments: Some(vec![attachment("B")]),
        from_label: Some("second sender".into()),
        ..Default::default()
    };
    let mapped = apply(
        "session",
        vec![first.clone(), second.clone()],
        &[status("send-a", 1), status("send-b", 2)],
        |_| Some("aggregate payload".into()),
    )
    .unwrap();
    assert_eq!(mapped.len(), 2);
    assert_eq!(mapped[0].content, first.content);
    assert_eq!(mapped[1].content, second.content);
    assert_eq!(mapped[0].attachments, first.attachments);
    assert_eq!(mapped[1].attachments, second.attachments);
    assert_eq!(mapped[0].from_label, first.from_label);
    assert_eq!(mapped[1].from_label, second.from_label);
}

#[test]
fn an_inherited_or_foreign_source_cannot_supply_a_claimed_input_row() {
    let row = ChatMsg {
        id: "provider-input".into(),
        kind: "user".into(),
        source_record: Some(record()),
        ..Default::default()
    };
    assert!(apply(
        "other-session",
        vec![row.clone()],
        &[status("send", 1)],
        |_| None
    )
    .is_err());
    let inherited = ChatMsg {
        inherited_from_session_id: Some("parent".into()),
        ..row
    };
    assert!(apply("session", vec![inherited], &[status("send", 1)], |_| None).is_err());
}
