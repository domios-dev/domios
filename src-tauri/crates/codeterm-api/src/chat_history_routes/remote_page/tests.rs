use super::*;
use codeterm_service_core::{
    multiplexer::state::MultiplexerState,
    service::{tab_chat::results::ChatStartKind, test_fixture::ServiceFixture},
};
use serde_json::Value;

fn rows() -> Vec<ChatMsg> {
    (0..5)
        .map(|id| ChatMsg {
            id: id.to_string(),
            kind: "assistant".into(),
            content: "\n".repeat(80_000),
            runtime_source_item_id: Some(id.to_string()),
            ..Default::default()
        })
        .collect()
}

fn start(cursor: Option<String>, end: u64) -> ChatStartResult {
    ChatStartResult {
        transcript: None,
        kind: ChatStartKind::Snapshot,
        file_length: None,
        text: String::new(),
        offset_kind: ChatOffsetKind::Bytes,
        start_offset: 0,
        offset: end,
        pending: false,
        messages: Some(rows()),
        archived_messages: None,
        cursor,
        source_session_id: None,
        session_binding_nonce: None,
        subscription_id: Some("subscription".into()),
        source_missing: false,
    }
}

#[test]
fn structured_snapshot_fits_wire_budget_and_marks_unavailable_older_rows() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let binding = Binding::read(&fixture.service, &tab).unwrap();
    let bytes = snapshot(binding, start(Some("structured-live-cursor".into()), 0)).unwrap();
    assert!(bytes.len() <= WIRE_BYTES);
    let response: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(response["cursor"], "structured-live-cursor");
    assert_eq!(
        response["messages"][0]["content"],
        "Older rows unavailable remotely."
    );
    assert!(response["messages"][0]["timelineMarker"].is_null());
    assert_eq!(response["messages"][1]["id"], "4");
}

#[test]
fn owning_transcript_snapshot_passes_through_without_rewriting_rows_or_its_cut() {
    use codeterm_types::host_transcript::{
        HostTranscriptOlder, HostTranscriptPage, HostTranscriptRead,
    };
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let binding = Binding::read(&fixture.service, &tab).unwrap();
    let mut result = start(None, 0);
    result.messages = None;
    result.transcript = Some(HostTranscriptRead::Page {
        page: HostTranscriptPage {
            epoch: "owning-daemon:binding:visit".into(),
            revision: 23,
            rows: vec![ChatMsg {
                id: "exact-owner-row".into(),
                seq: 1234,
                kind: "assistant".into(),
                content: "x".repeat(WIRE_BYTES + 1),
                ..Default::default()
            }],
            start: 1234,
            end: 1234,
            older: HostTranscriptOlder::Available,
        },
    });
    let expected = serde_json::to_value(&result).unwrap();
    let bytes = snapshot(binding, result).unwrap();
    let actual: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(actual, expected);
    assert!(
        bytes.len() > WIRE_BYTES,
        "the relay must not apply the legacy snapshot splitter to an authoritative source page"
    );
}

#[test]
fn stateless_pages_walk_older_rows_within_the_same_wire_budget() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let binding = Binding::read(svc, &tab).unwrap();
    let mut bytes = snapshot(binding, start(Some("native-cursor".into()), 500)).unwrap();
    let mut seen = Vec::new();
    loop {
        assert!(bytes.len() <= WIRE_BYTES);
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        let page = payload["messages"].as_array().unwrap();
        seen.extend(
            page.iter()
                .rev()
                .filter(|row| row["type"] == "assistant")
                .map(|row| row["id"].as_str().unwrap().to_owned()),
        );
        let Some(token) = page[0]["timelineMarker"]["cursor"].as_str() else {
            break;
        };
        let continuation: Cursor =
            serde_json::from_str(token.strip_prefix(PREFIX).unwrap()).unwrap();
        let mut replayed = rows();
        seek_prefix(&mut replayed, continuation.cut).unwrap();
        bytes = history_with_replay(continuation.binding, continuation.replay, replayed).unwrap();
    }
    assert_eq!(seen, ["4", "3", "2", "1", "0"]);
}

#[test]
fn different_tab_refuses_the_cursor_and_rebinding_requires_a_fresh_snapshot() {
    let (mut mux, tab) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let other = mux.create_tab(&workspace).unwrap();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let payload: Value = serde_json::from_slice(
        &snapshot(
            Binding::read(svc, &tab).unwrap(),
            start(Some("native-cursor".into()), 500),
        )
        .unwrap(),
    )
    .unwrap();
    let marker = &payload["messages"][0]["timelineMarker"];
    let id = marker["session_id"].as_str().unwrap();
    let before = marker["before_offset"].as_u64().unwrap();
    let token = marker["cursor"].as_str().unwrap();
    assert!(continuation(svc, &other, id, before, token).is_err());
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("new-binding".into());
    let reply: Value =
        serde_json::from_slice(&continuation(svc, &tab, id, before, token).unwrap()).unwrap();
    assert_eq!(reply["reset_required"], true);
}

#[test]
fn changed_history_prefix_refuses_to_continue() {
    let mut replayed = rows();
    let fingerprint = fingerprint(&replayed[..2]).unwrap();
    replayed[1].content = "replacement".into();
    assert!(seek_prefix(
        &mut replayed,
        Cut::Prefix {
            count: 2,
            fingerprint
        }
    )
    .is_none());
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
