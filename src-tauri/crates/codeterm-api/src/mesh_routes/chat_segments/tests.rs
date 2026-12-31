use super::{hydrate_relayed_chat_segments, is_chat_messages_path};
use codeterm_service_core::mesh::types::RelayResponse;
use codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION;
use serde_json::json;

fn ok_response(data: serde_json::Value) -> RelayResponse {
    RelayResponse {
        ok: true,
        status: 200,
        data: Some(data),
        error: None,
    }
}

#[test]
fn matches_chat_raw_and_transcript_paths() {
    assert!(is_chat_messages_path("/api/tabs/abc/chat-raw/start"));
    assert!(is_chat_messages_path(
        "/api/tabs/abc/chat-raw/backfill?limit=50"
    ));
    assert!(is_chat_messages_path("/api/tabs/abc/chat-raw/resume"));
    assert!(is_chat_messages_path("/api/tabs/abc/chat-raw/page"));
    assert!(is_chat_messages_path("/api/sessions/transcript?id=1"));
    assert!(!is_chat_messages_path("/api/tabs/abc/chat-raw/history"));
    assert!(!is_chat_messages_path("/api/tabs/abc/chat-raw/stop"));
    assert!(!is_chat_messages_path("/api/tabs/abc/send"));
}

#[test]
fn owning_pages_replays_and_changes_are_forwarded_without_projection_or_local_identity() {
    let row = json!({"id":"exact-owning-id","seq":-11,"type":"user","content":"<domios from=\"tab\" tab=\"a\">opaque</domios>"});
    let change = json!({"epoch":"owning-daemon:visit","revision":17,"upserts":[row.clone()],"removals":[],"appends":[]});
    let bodies = [
        json!({"transcript":{"kind":"page","page":{"epoch":"owning-daemon:visit","revision":17,"rows":[row.clone()],"start":1,"end":2,"older":"complete"}}}),
        json!({"transcript":{"kind":"changes","epoch":"owning-daemon:visit","revision":17,"changes":[change.clone()]}}),
        json!({"tab_id":"owning-tab","transcript_change":change}),
        json!({"kind":"page","page":{"epoch":"owning-daemon:visit","revision":17,"rows":[row.clone()],"start":1,"end":2,"older":"complete"}}),
    ];
    for mut body in bodies {
        if body.get("transcript").is_some() || body.get("transcript_change").is_some() {
            body["messages"] = json!([row.clone()]);
        }
        let expected = body.clone();
        let mut response = ok_response(body);
        hydrate_relayed_chat_segments(&mut response);
        assert_eq!(response.data.as_ref(), Some(&expected));
    }
}

#[test]
fn direct_mesh_keeps_large_image_pages_and_changes_byte_for_byte_in_the_envelope() {
    let row = json!({"id":"own-image","seq":4,"imageData":"x".repeat(5*1024*1024)});
    for body in [
        json!({"transcript":{"kind":"page","page":{"epoch":"owner","revision":7,"rows":[row.clone()],"start":1,"end":2,"older":"complete"}}}),
        json!({"transcript_change":{"epoch":"owner","revision":7,"upserts":[row],"removals":[],"appends":[]}}),
    ] {
        let expected = serde_json::to_vec(&body).unwrap();
        let mut response = ok_response(body);
        hydrate_relayed_chat_segments(&mut response);
        assert_eq!(
            serde_json::to_vec(response.data.as_ref().unwrap()).unwrap(),
            expected
        );
    }
}

#[test]
fn hydrates_missing_and_stale_user_segments_without_clobbering_clean_frames() {
    let fence_frame = "<domios from=\"tab\" label=\"Opaque@PEER\" tab=\"a1b2c3d4\" mesh=\"PEER\">Body\n```txt\ncode\n``` <tip>opaque-tip</tip></domios>";
    let mut resp = ok_response(json!({
        "messages": [
            {
                "id": "old-peer-no-segments",
                "type": "user",
                "content": "<domios from=\"tab\" label=\"Opaque\" tab=\"11223344\" peer=\"peer-1\">Opaque text <tip>hint</tip></domios>"
            },
            {
                "id": "v4-partial-frame",
                "type": "user",
                "content": fence_frame,
                "segmentsVersion": 4,
                "segments": [{ "type": "partial_frame", "raw": fence_frame, "attrs": { "from": "tab" }, "body": "Body" }]
            },
            {
                "id": "clean-body-with-existing-frame",
                "type": "user",
                "content": "Clean body only",
                "segmentsVersion": 4,
                "segments": [{ "type": "frame", "kind": "tab", "from": "tab", "attrs": { "from": "tab", "tab": "a" }, "body": "Clean body only", "tip": null }]
            },
            {
                "id": "host-sourced-inbound",
                "type": "user",
                "inboundKind": "tab",
                "content": "Host-sourced body"
            },
            {
                "id": "assistant-row",
                "type": "assistant",
                "content": "<domios from=\"tab\" tab=\"a\">literal</domios>"
            }
        ]
    }));

    hydrate_relayed_chat_segments(&mut resp);
    let rows = resp.data.unwrap()["messages"].as_array().unwrap().clone();

    assert_eq!(rows[0]["segments"][0]["type"], "frame");
    assert_eq!(rows[0]["segments"][0]["kind"], "tab");
    assert_eq!(rows[0]["segmentsVersion"], ENVELOPE_GRAMMAR_VERSION);

    assert_eq!(rows[1]["segments"][0]["type"], "frame");
    assert_eq!(rows[1]["segments"][0]["tip"], "opaque-tip");
    assert_eq!(rows[1]["segmentsVersion"], ENVELOPE_GRAMMAR_VERSION);

    assert_eq!(rows[2]["segments"][0]["type"], "frame");
    assert_eq!(rows[2]["segmentsVersion"], 4);

    assert!(rows[3].get("segments").is_none());
    assert!(rows[4].get("segments").is_none());
}
