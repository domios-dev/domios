use super::*;
use serde_json::json;

fn reply(rows: Value) -> Value {
    json!({"ok":true,"status":200,"error":null,"data":{
        "subscription_id":"reader","transcript":{"kind":"page","page":{
            "epoch":"owning","revision":17,"start":9,"end":12,"older":"available","rows":rows
        }}
    }})
}

#[test]
fn cloud_projection_omits_largest_images_only_and_preserves_the_owning_envelope() {
    let original = reply(json!([
        {"id":"answer","seq":9,"kind":"assistant","content":"answer behind images"},
        {"id":"large","seq":10,"kind":"image","imageData":"a".repeat(3*1024*1024)},
        {"id":"small","seq":11,"kind":"image","imageData":"b".repeat(64*1024)}
    ]));
    let input = serde_json::to_vec(&original).unwrap();
    let output = project(&input, 1024 * 1024).unwrap();
    assert!(output.len() <= 1024 * 1024);
    let projected: Value = serde_json::from_slice(&output).unwrap();
    let mut expected = original.clone();
    expected["data"]["transcript"]["page"]["rows"][1]["imageData"] =
        json!(format!("[image omitted: {} bytes]", 3 * 1024 * 1024));
    assert_eq!(projected, expected);
    assert_eq!(
        original["data"]["transcript"]["page"]["rows"][1]["imageData"]
            .as_str()
            .unwrap()
            .len(),
        3 * 1024 * 1024
    );
}

#[test]
fn cloud_projection_takes_images_from_the_largest_row_first() {
    let original = reply(json!([
        {"id":"two-images","seq":1,"attachments":[{"data":"a".repeat(600*1024)},{"data":"b".repeat(600*1024)}]},
        {"id":"one-image","seq":2,"imageData":"c".repeat(900*1024)}
    ]));
    let projected: Value = serde_json::from_slice(
        &project(&serde_json::to_vec(&original).unwrap(), 1024 * 1024).unwrap(),
    )
    .unwrap();
    let rows = &projected["data"]["transcript"]["page"]["rows"];
    assert!(rows[0]["attachments"][0]["data"]
        .as_str()
        .unwrap()
        .starts_with("[image omitted:"));
    assert!(rows[0]["attachments"][1]["data"]
        .as_str()
        .unwrap()
        .starts_with("[image omitted:"));
    assert_eq!(rows[1], original["data"]["transcript"]["page"]["rows"][1]);
}

#[test]
fn cloud_change_projection_keeps_revision_identity_order_and_removals() {
    let original = json!({"data":{"transcript_change":{
        "epoch":"owning","revision":18,"removals":["orphan"],"appends":[],
        "upserts":[{"id":"live-image","seq":12,"imageData":"x".repeat(5*1024*1024)}]
    }}});
    let projected: Value = serde_json::from_slice(
        &project(&serde_json::to_vec(&original).unwrap(), 1024 * 1024).unwrap(),
    )
    .unwrap();
    let mut expected = original;
    expected["data"]["transcript_change"]["upserts"][0]["imageData"] =
        json!(format!("[image omitted: {} bytes]", 5 * 1024 * 1024));
    assert_eq!(projected, expected);
}

#[test]
fn cloud_text_fallback_is_last_and_does_not_change_ids_or_unicode_boundaries() {
    let original = reply(
        json!([{"id":"exact","seq":1,"type":"tool_call","toolStatus":"completed","content":"界".repeat(1024*1024)}]),
    );
    let projected: Value = serde_json::from_slice(
        &project(&serde_json::to_vec(&original).unwrap(), 1024 * 1024).unwrap(),
    )
    .unwrap();
    let row = &projected["data"]["transcript"]["page"]["rows"][0];
    assert_eq!(row["id"], "exact");
    assert_eq!(row["seq"], 1);
    assert_eq!(
        row["content"],
        format!(
            "{}\n[content truncated: {} bytes total]",
            "界".repeat(2048),
            3 * 1024 * 1024
        )
    );
}

#[test]
fn growing_text_and_append_bases_are_never_projected_into_a_different_stream() {
    let original = reply(
        json!([{"id":"growing","seq":1,"type":"assistant","content":"x".repeat(2*1024*1024)}]),
    );
    assert!(project(&serde_json::to_vec(&original).unwrap(), 1024 * 1024).is_err());
    let append = json!({"data":{"transcript_change":{"epoch":"owner","revision":3,"upserts":[],"removals":[],"appends":[{"id":"growing","seq":1,"field":"content","base_len":9,"base_hash":"exact","append":"x".repeat(2*1024*1024)}]}}});
    assert!(project(&serde_json::to_vec(&append).unwrap(), 1024 * 1024).is_err());
}

#[test]
fn projection_is_scoped_to_cloud_chat_reads_and_small_replies_stay_byte_identical() {
    for operation in ["start", "resume", "page", "backfill"] {
        assert!(is_chat_read(
            &json!({"method":"POST","path":format!("/api/tabs/tab/chat-raw/{operation}?opaque=1")})
        ));
    }
    for path in [
        "/api/tabs/tab/chat-raw/send",
        "/api/tabs/tab/chat-raw/stop",
        "/api/files",
        "/api/tabs/a/b/chat-raw/page",
    ] {
        assert!(!is_chat_read(&json!({"method":"POST","path":path})));
    }
    assert!(!is_chat_read(
        &json!({"method":"GET","path":"/api/tabs/tab/chat-raw/page"})
    ));
    let bytes =
        b"{ \"data\": {\"transcript\": {\"kind\": \"unavailable\", \"reason\": \"missing\"}}}";
    assert_eq!(project(bytes, 1024).unwrap(), bytes);
}
