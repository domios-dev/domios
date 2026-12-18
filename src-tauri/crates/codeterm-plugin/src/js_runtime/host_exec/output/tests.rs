use super::*;
use crate::js_runtime::{
    host_exec,
    vm::{call_json, PluginVm},
};
use serde_json::{json, Value};

#[test]
fn oversized_fake_exec_result_reaches_plugin_with_size_and_limit() {
    let plugin = "oversized-exec-output";
    let payload = "λ".repeat(LIMIT);
    let output = result(
        0,
        capture(&mut payload.as_bytes()),
        Capture::default(),
        None,
    );
    let job = host_exec::start_exec_job(plugin, None).unwrap();
    host_exec::finish_exec_job(&job, &json!(output));
    let vm = PluginVm::from_source(
        plugin,
        r#"module.exports = {
        read(job) { return host.awaitJob(job, function(result) { return result; }); }
    };"#
        .into(),
    )
    .unwrap();
    let reply = call_json::<Value>(&vm, "read", &[json!(job)]).unwrap();
    assert_eq!(
        reply["outputTooLarge"],
        json!({
            "stream":"stdout", "limitBytes":131072, "actualBytes":262144
        })
    );
    assert!(reply["error"]
        .as_str()
        .unwrap()
        .starts_with("output_too_large:"));
    assert_eq!(host_exec::plugin_job_count(plugin), 0);
}

#[test]
fn output_bound_counts_bytes_and_accepts_reported_dialog_size() {
    for bytes in [85_854, LIMIT, LIMIT + 1] {
        let payload = vec![b'x'; bytes];
        let output = result(
            0,
            capture(&mut payload.as_slice()),
            Capture::default(),
            None,
        );
        assert_eq!(output.stdout.unwrap().len(), bytes.min(LIMIT));
        assert_eq!(output.output_too_large.is_some(), bytes > LIMIT);
        assert_eq!(output.error.is_some(), bytes > LIMIT);
    }
    let payload = vec![b'x'; LIMIT + 9];
    let output = result(
        0,
        Capture::default(),
        capture(&mut payload.as_slice()),
        None,
    );
    assert_eq!(output.output_too_large.unwrap().stream, "stderr");
}

#[test]
fn live_snapshot_mirrors_the_bounded_prefix_and_holds_back_a_split_character() {
    let live = Live::default();
    let payload = "ab-λ".as_bytes();
    capture_live(&mut &payload[..payload.len() - 1], Some(&live.stdout));
    let partial = live.snapshot();
    assert_eq!(partial.stdout.as_deref(), Some("ab-"));
    assert!(partial.stderr.is_none() && partial.code.is_none());

    capture_live(&mut &payload[payload.len() - 1..], Some(&live.stdout));
    assert_eq!(live.snapshot().stdout.as_deref(), Some("ab-λ"));

    let oversized = vec![b'x'; LIMIT + 7];
    let live = Live::default();
    let captured = capture_live(&mut oversized.as_slice(), Some(&live.stderr));
    assert_eq!(live.snapshot().stderr.map(|text| text.len()), Some(LIMIT));
    assert_eq!(captured.bytes, LIMIT + 7);
}

#[test]
fn conversation_output_is_bounded_while_it_is_read() {
    let noise = format!("{}\n", "x".repeat(1024)).repeat(LIMIT / 1024 + 8);
    let reply = "{\"id\":1,\"result\":{}}\n";
    let stdout = format!("{noise}{reply}");
    let (sender, received) = std::sync::mpsc::channel();
    forward_lines(stdout.as_bytes(), &sender);
    drop(sender);
    let lines: Vec<String> = received.iter().collect();
    assert!(lines.iter().map(String::len).sum::<usize>() <= LIMIT + reply.len());
    assert_eq!(
        lines.last().map(String::as_str),
        Some(reply),
        "a reply survives the noise before it"
    );

    let mut stderr = vec![b'x'; 3 * LIMIT];
    stderr.extend_from_slice(b"\xff reason");
    let tail = tail_text(stderr.as_slice());
    assert!(tail.len() <= LIMIT + 2);
    assert!(tail.ends_with(" reason"));
}
