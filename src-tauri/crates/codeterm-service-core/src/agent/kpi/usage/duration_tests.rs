//! A response is timed from the last request-bearing input before it to its last
//! line, never from block to block.

use super::*;
use crate::agent::kpi::recorder::response_span_ms;

fn spans_of(name: &str, transcript: &str) -> Vec<(String, Option<(u64, u64)>)> {
    let dir = std::env::temp_dir().join(format!("kpi-span-{name}-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("transcript.jsonl");
    std::fs::write(&path, transcript).unwrap();
    let batch = UsageIngestor::default()
        .ingest(&UsageSource::new(path))
        .unwrap();
    std::fs::remove_dir_all(&dir).ok();
    batch
        .records
        .iter()
        .map(|record| (record.key.clone(), response_span_ms(record)))
        .collect()
}

fn user_line(at: &str) -> String {
    format!(r#"{{"type":"user","message":{{"role":"user","content":"go"}},"timestamp":"{at}"}}"#)
}

fn assistant_block(id: &str, at: &str, output: u64) -> String {
    format!(
        r#"{{"type":"assistant","requestId":"req","message":{{"id":"{id}","role":"assistant","usage":{{"input_tokens":5,"output_tokens":{output}}}}},"timestamp":"{at}"}}"#
    )
}

fn join(lines: &[String]) -> String {
    lines.join("\n") + "\n"
}

#[test]
fn streamed_response_spans_from_the_owner_message_to_its_last_block() {
    let transcript = join(&[
        user_line("2026-05-21T06:00:00.000Z"),
        assistant_block("m1", "2026-05-21T06:00:09.000Z", 1),
        assistant_block("m1", "2026-05-21T06:00:09.002Z", 400),
    ]);
    let spans = spans_of("owner-span", &transcript);
    assert_eq!(spans.len(), 1);
    let (start, end) = spans[0].1.unwrap();
    assert_eq!(end - start, 9_002, "block-to-block gap is not the duration");
}

#[test]
fn streamed_response_after_a_tool_result_starts_at_the_tool_result() {
    let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result"}]},"timestamp":"2026-05-21T06:00:30.000Z"}"#;
    let transcript = join(&[
        user_line("2026-05-21T06:00:00.000Z"),
        assistant_block("m1", "2026-05-21T06:00:09.000Z", 50),
        tool_result.to_string(),
        assistant_block("m2", "2026-05-21T06:00:40.500Z", 300),
    ]);
    let spans = spans_of("tool-span", &transcript);
    let second = spans.iter().find(|(key, _)| key.contains("m2")).unwrap();
    let (start, end) = second.1.unwrap();
    assert_eq!(end - start, 10_500);
}

#[test]
fn token_count_event_spans_from_the_last_user_or_tool_output_line() {
    let count = |at: &str, total: u64, output: u64| {
        format!(
            r#"{{"timestamp":"{at}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{total},"cached_input_tokens":0,"output_tokens":{output},"total_tokens":{}}},"last_token_usage":{{"input_tokens":{total},"cached_input_tokens":0,"output_tokens":{output},"total_tokens":{}}}}}}}}}"#,
            total + output,
            total + output
        )
    };
    let transcript = join(&[
        r#"{"timestamp":"2026-05-21T06:00:00.000Z","type":"event_msg","payload":{"type":"user_message","message":"go"}}"#.into(),
        r#"{"timestamp":"2026-05-21T06:00:20.000Z","type":"response_item","payload":{"type":"function_call","name":"shell"}}"#.into(),
        r#"{"timestamp":"2026-05-21T06:00:20.004Z","type":"event_msg","payload":{"type":"agent_message","message":"run"}}"#.into(),
        count("2026-05-21T06:00:20.006Z", 100, 300),
        r#"{"timestamp":"2026-05-21T06:00:25.000Z","type":"response_item","payload":{"type":"function_call_output","output":"ok"}}"#.into(),
        count("2026-05-21T06:00:31.250Z", 500, 700),
    ]);
    let spans = spans_of("token-count", &transcript);
    let durations: Vec<u64> = spans
        .iter()
        .map(|(_, span)| span.map(|(start, end)| end - start).unwrap())
        .collect();
    assert_eq!(durations, vec![20_006, 6_250]);
}

fn resume_headers() -> Vec<String> {
    ["last-prompt", "mode", "permission-mode", "session-owner"]
        .into_iter()
        .map(|kind| format!(r#"{{"type":"{kind}","sessionId":"s"}}"#))
        .collect()
}

#[test]
fn a_resume_header_stops_the_span_at_the_following_request() {
    let mut lines = vec![user_line("2026-05-21T04:00:00.000Z")];
    lines.extend(resume_headers());
    lines.push(r#"{"type":"api-request","timestamp":"2026-05-21T06:00:12.000Z"}"#.to_string());
    lines.push(assistant_block("m-resume", "2026-05-21T06:00:14.000Z", 200));
    let spans = spans_of("resume-after-header", &join(&lines));
    let (start, end) = spans
        .iter()
        .find(|(key, _)| key.contains("m-resume"))
        .unwrap()
        .1
        .unwrap();
    assert_eq!(end - start, 2_000);
}

#[test]
fn an_api_request_written_before_the_resume_header_still_starts_the_span() {
    let mut lines = vec![
        user_line("2026-05-21T04:00:00.000Z"),
        assistant_block("m-old", "2026-05-21T04:00:09.000Z", 10),
        r#"{"type":"api-request","timestamp":"2026-12-11T13:12:12.561Z"}"#.to_string(),
    ];
    lines.extend(resume_headers());
    lines.push(assistant_block("m-cited", "2026-12-11T13:12:14.753Z", 200));
    let spans = spans_of("resume-before-header", &join(&lines));
    let (start, end) = spans
        .iter()
        .find(|(key, _)| key.contains("m-cited"))
        .unwrap()
        .1
        .unwrap();
    assert_eq!(end - start, 2_192);
}

#[test]
fn a_response_with_no_input_before_it_has_no_span() {
    let transcript = join(&[assistant_block("m1", "2026-05-21T06:00:09.000Z", 40)]);
    assert_eq!(spans_of("no-anchor", &transcript)[0].1, None);
}
