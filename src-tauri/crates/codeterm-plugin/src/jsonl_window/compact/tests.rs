use super::*;
use serde_json::json;
use std::io::Write;

fn synthetic_png_base64(len: usize) -> String {
    let prefix = "iVBORw0KGgoAAAANSUhEUgAABAAAAAIACAYAAAB";
    let tile = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(len);
    out.push_str(prefix);
    while out.len() < len {
        let take = (len - out.len()).min(tile.len());
        out.push_str(&tile[..take]);
    }
    out
}

fn synthetic_token_base64(len: usize) -> String {
    let tile = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
    let mut out = String::with_capacity(len);
    while out.len() < len {
        let take = (len - out.len()).min(tile.len());
        out.push_str(&tile[..take]);
    }
    out
}

#[test]
fn compacts_large_data_uri_and_structural_payload_fields_while_preserving_text_tokens_and_pem() {
    let b64 = synthetic_png_base64(64 * 1024);
    let data_uri = format!("data:image/png;base64,{b64}");
    let embedded_json = format!(r#"{{"output":"captured {data_uri} ok"}}"#);
    let long_token = synthetic_token_base64(48 * 1024);
    let long_pem = format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----",
        synthetic_token_base64(48 * 1024)
    );
    let record = json!({
        "type": "response_item",
        "payload": {
            "type": "function_call_output",
            "direct_uri": data_uri,
            "embedded_uri": embedded_json,
            "source": { "media_type": "image/png", "data": b64 },
            "result": b64,
            "text": long_token,
            "content": long_pem,
            "prose": "two words ".repeat(4_000),
            "padding": "x".repeat(40 * 1024),
        }
    })
    .to_string()
        + "\n";

    let compacted = compact_encoded_json_line(record.as_bytes());
    let parsed: serde_json::Value = serde_json::from_slice(&compacted).unwrap();
    let payload = &parsed["payload"];
    assert!(payload["direct_uri"]
        .as_str()
        .unwrap()
        .starts_with("[image omitted: "));
    assert!(payload["embedded_uri"]
        .as_str()
        .unwrap()
        .contains("[image omitted: "));
    assert!(payload["source"]["data"]
        .as_str()
        .unwrap()
        .starts_with("[image omitted: "));
    assert!(payload["result"]
        .as_str()
        .unwrap()
        .starts_with("[image omitted: "));
    // Non-picture text/content fields keep long base64 tokens, PEM blocks, prose, and padding untouched.
    assert_eq!(payload["text"].as_str().unwrap(), long_token);
    assert_eq!(payload["content"].as_str().unwrap(), long_pem);
    assert_eq!(
        payload["prose"].as_str().unwrap(),
        "two words ".repeat(4_000)
    );
    assert_eq!(payload["padding"].as_str().unwrap(), "x".repeat(40 * 1024));
    assert_eq!(
        effective_json_line_bytes(record.as_bytes()),
        compacted.len() as u64
    );
}

#[test]
fn preserves_4_to_32kb_tool_images_for_claude_stored_history() {
    let b64_16k = synthetic_png_base64(16 * 1024);
    let b64_24k = synthetic_png_base64(24 * 1024);
    let data_uri_16k = format!("data:image/png;base64,{b64_16k}");
    let record = json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "tool-1",
                    "content": [
                        { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64_24k } },
                        { "type": "image_url", "image_url": { "url": data_uri_16k } }
                    ]
                }
            ]
        }
    })
    .to_string()
        + "\n";
    assert!(record.len() > MIN_COMPACT_LINE_BYTES);
    let compacted = compact_encoded_json_line(record.as_bytes());
    assert_eq!(compacted.as_ref(), record.as_bytes());
}

#[test]
fn handles_escaped_slashes_and_multiple_images_in_one_string() {
    let b64 = synthetic_png_base64(40 * 1024).replace('/', "\\/");
    let raw = format!(
        "{{\"out\":\"a data:image\\/png;base64,{b64} middle data:image\\/jpeg;base64,{b64} tail\"}}\n"
    );
    let compacted = compact_encoded_json_line(raw.as_bytes());
    let parsed: serde_json::Value = serde_json::from_slice(&compacted).unwrap();
    let out = parsed["out"].as_str().unwrap();
    assert_eq!(out.matches("[image omitted:").count(), 2);
    assert!(out.starts_with("a [image omitted:"));
    assert!(out.ends_with("] tail"));
    assert_eq!(
        effective_json_line_bytes(raw.as_bytes()),
        compacted.len() as u64
    );
}

#[test]
fn compacted_backward_page_skips_picture_weight_and_preserves_exact_disk_offsets() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let b64 = synthetic_png_base64(300 * 1024);
    let mut expected_offsets = Vec::new();
    let mut cursor = 0u64;
    {
        let mut handle = file.reopen().unwrap();
        for index in 0..10usize {
            let line = if index % 2 == 0 {
                format!("{{\"id\":\"pic-{index}\",\"img\":\"data:image/png;base64,{b64}\"}}\n")
            } else {
                format!("{{\"id\":\"msg-{index}\",\"text\":\"hello {index}\"}}\n")
            };
            expected_offsets.push((cursor, line.len() as u64, index));
            cursor += line.len() as u64;
            handle.write_all(line.as_bytes()).unwrap();
        }
        handle.write_all(b"{\"partial\":").unwrap();
    }
    let total = std::fs::metadata(file.path()).unwrap().len();

    // All 10 records (~1.5 MB raw, ~1 KB effective) fit cleanly inside a 64 KiB effective budget.
    let page = read_compacted_page_before(file.path(), total, 64 * 1024, 4 * 1024 * 1024).unwrap();
    assert_eq!(page.start, 0);
    assert_eq!(page.end, cursor);
    assert_eq!(page.raw_bytes, cursor);
    assert!(page.effective_bytes < 4 * 1024);
    assert_eq!(page.lines.len(), 10);
    for (line, &(offset, raw_len, _)) in page.lines.iter().zip(&expected_offsets) {
        assert_eq!(line.offset, offset);
        assert_eq!(line.raw_len, raw_len);
    }

    // Counting-only pager returns the exact same disk range while keeping file bytes untouched.
    let counted =
        page_before_excluding_encoded(file.path(), total, 64 * 1024, 4 * 1024 * 1024).unwrap();
    assert_eq!(
        counted,
        RecordPage {
            start: 0,
            end: cursor
        }
    );
}

#[test]
fn compacted_backward_page_respects_raw_scan_cap_and_joins_without_gaps() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let b64 = synthetic_png_base64(100 * 1024);
    {
        let mut handle = file.reopen().unwrap();
        for index in 0..8usize {
            let line =
                format!("{{\"id\":\"r-{index}\",\"img\":\"data:image/png;base64,{b64}\"}}\n");
            handle.write_all(line.as_bytes()).unwrap();
        }
    }
    let mut cursor = std::fs::metadata(file.path()).unwrap().len();
    let mut seen_ids = Vec::new();
    while cursor > 0 {
        let page = read_compacted_page_before(file.path(), cursor, 128 * 1024, 250 * 1024).unwrap();
        assert_eq!(page.end, cursor);
        assert!(page.start < cursor);
        assert!(page.raw_bytes <= 250 * 1024);
        let mut ids: Vec<String> = page
            .lines
            .iter()
            .map(|line| {
                let value: serde_json::Value = serde_json::from_slice(&line.bytes).unwrap();
                value["id"].as_str().unwrap().to_owned()
            })
            .collect();
        ids.reverse();
        seen_ids.extend(ids);
        cursor = page.start;
    }
    seen_ids.reverse();
    let expected: Vec<String> = (0..8usize).map(|i| format!("r-{i}")).collect();
    assert_eq!(seen_ids, expected);
}
