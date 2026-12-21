use super::*;
use codeterm_service_core::{
    multiplexer::state::MultiplexerState,
    service::{
        tab_chat::results::{ChatOffsetKind, ChatStartKind, ChatStartResult},
        test_fixture::ServiceFixture,
    },
};
use serde_json::Value;

#[test]
fn structured_snapshot_and_continuations_fit_wire_budget_and_keep_older_rows() {
    let (mut mux, tab) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let other = mux.create_tab(&workspace).unwrap();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let binding = Binding::read(svc, &tab).unwrap();
    let rows = (0..5)
        .map(|i| ChatMsg {
            id: i.to_string(),
            kind: "assistant".into(),
            content: "\n".repeat(80_000),
            ..Default::default()
        })
        .collect();
    let result = ChatStartResult {
        kind: ChatStartKind::Snapshot,
        file_length: None,
        text: String::new(),
        offset_kind: ChatOffsetKind::Bytes,
        start_offset: 0,
        offset: 0,
        pending: false,
        messages: Some(rows),
        archived_messages: None,
        cursor: Some("live-cursor".into()),
        source_session_id: None,
        session_binding_nonce: None,
        subscription_id: Some("subscriber".into()),
        source_missing: false,
    };
    let mut bytes = snapshot(svc, binding, result).unwrap();
    assert!(bytes.len() <= WIRE_BYTES);
    let initial: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(initial["cursor"], "live-cursor");
    let mut seen = Vec::new();
    let mut first_cursor = None;
    loop {
        assert!(bytes.len() <= WIRE_BYTES);
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        let rows = payload["messages"].as_array().unwrap();
        seen.extend(
            rows.iter()
                .rev()
                .filter(|row| row["type"] == "assistant")
                .map(|row| row["id"].as_str().unwrap().to_owned()),
        );
        let marker = &rows[0]["timelineMarker"];
        if marker["cursor"] != CURSOR {
            break;
        }
        let id = marker["session_id"].as_str().unwrap();
        let before = marker["before_offset"].as_u64().unwrap();
        assert!(continuation(svc, &other, id, before).is_err());
        first_cursor.get_or_insert_with(|| (id.to_owned(), before));
        bytes = continuation(svc, &tab, id, before).unwrap();
    }
    assert_eq!(seen, ["4", "3", "2", "1", "0"]);
    let (id, before) = first_cursor.unwrap();
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("new-binding".into());
    assert!(continuation(svc, &tab, &id, before).is_err());
}

#[test]
fn an_individually_oversized_row_keeps_its_place_and_a_bounded_preview() {
    let mut rows = vec![ChatMsg {
        id: "large".into(),
        kind: "user".into(),
        content: "x".repeat(WIRE_BYTES * 2),
        ..Default::default()
    }];
    let messages = take_tail(&mut rows, WIRE_BYTES - GAP_RESERVE).unwrap();
    assert!(rows.is_empty());
    assert_eq!(messages[0].id, "large");
    assert_eq!(messages[0].kind, "user");
    assert!(messages[0].content.contains("remote display budget"));
    assert!(encode(&HistoryPage { messages }).unwrap().len() <= WIRE_BYTES);
}
