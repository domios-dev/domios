use super::*;

#[test]
fn stderr_summary_retains_top_error_headline_above_long_stack_trace() {
    let mut ring = LogRing::default();
    ring.push(
        "Error: listen EADDRINUSE: address already in use 127.0.0.1:59823".into(),
        true,
    );
    for frame in 1..=10 {
        ring.push(
            format!("    at frame_{frame} (node:net:{}:16)", 1900 + frame),
            true,
        );
    }

    let summary = ring.stderr_summary().expect("stderr summary");
    assert!(
        summary.contains("Error: listen EADDRINUSE: address already in use 127.0.0.1:59823"),
        "top error headline should be preserved: {summary}"
    );
    assert!(
        summary.contains("at frame_10"),
        "trailing stack frame should be preserved: {summary}"
    );
    assert!(
        summary.contains(" | ... | "),
        "omitted middle lines should be marked: {summary}"
    );
    assert!(
        summary.len() <= MAX_STDERR_SUMMARY_BYTES + 3,
        "summary should stay bounded: {} bytes",
        summary.len()
    );

    let mut node_ring = LogRing::default();
    for line in [
        "node:events:497",
        "      throw er; // Unhandled 'error' event",
        "      ^",
        "",
        "Error: listen EADDRINUSE: address already in use 127.0.0.1:59823",
        "    at Server.setupListenHandle [as _listen2] (node:net:1908:16)",
        "    at listenInCluster (node:net:1965:12)",
        "    at doListen (node:net:2139:7)",
        "    at process.processTicksAndRejections (node:internal/process/task_queues:83:21)",
        "Emitted 'error' event on Server instance at:",
        "    at emitErrorNT (node:net:1944:8)",
        "    at process.processTicksAndRejections (node:internal/process/task_queues:83:21) {",
        "  code: 'EADDRINUSE',",
        "  errno: -4091,",
        "  syscall: 'listen',",
        "  address: '127.0.0.1',",
        "  port: 59823",
        "}",
        "",
        "Node.js v22.14.0",
    ] {
        node_ring.push(line.into(), true);
    }
    let node_summary = node_ring.stderr_summary().expect("node stderr summary");
    assert!(
        node_summary.contains("Error: listen EADDRINUSE: address already in use 127.0.0.1:59823"),
        "Node.js unhandled error headline should survive blank lines and trailing frames: {node_summary}"
    );
    assert!(
        node_summary.contains("Node.js v22.14.0"),
        "Node.js tail line should be retained: {node_summary}"
    );

    let mut short_ring = LogRing::default();
    for line in ["line-1", "line-2", "line-3", "line-4", "line-5", "line-6"] {
        short_ring.push(line.into(), true);
    }
    assert_eq!(
        short_ring.stderr_summary().as_deref(),
        Some("line-1 | line-2 | line-3 | line-4 | line-5 | line-6")
    );
}

#[test]
fn port_bind_conflict_classifier_distinguishes_bind_errors_from_app_crashes() {
    for retryable in [
        "Error: listen EADDRINUSE: address already in use 127.0.0.1:59823",
        "OSError: [Errno 98] Address already in use",
        "Error: listen EACCES: permission denied 127.0.0.1:59823",
        "Cannot assign requested address",
        "failed to bind 127.0.0.1:59823",
        "bind error while trying to listen on loopback",
        "OSError: [WinError 10048] Only one usage of each socket address",
    ] {
        assert!(
            is_port_bind_conflict(retryable),
            "expected port bind conflict to be retryable: {retryable}"
        );
    }

    for non_retryable in [
        "",
        "SyntaxError: Unexpected token '}'",
        "ReferenceError: handler is not defined",
        "FATAL_BOOT_BOOM",
        "process exited with exit 1",
        "TypeError: Cannot read properties of undefined (reading 'bind')",
        "Error: ENOENT: no such file or directory, open 'config.json'",
    ] {
        assert!(
            !is_port_bind_conflict(non_retryable),
            "expected ordinary error NOT to be classified as port bind conflict: {non_retryable}"
        );
    }
}

#[test]
fn log_ring_detects_port_bind_conflict_only_on_stderr() {
    let mut stdout_only = LogRing::default();
    stdout_only.push(
        "Error: listen EADDRINUSE: address already in use 127.0.0.1:59823".into(),
        false,
    );
    assert!(!stdout_only.has_port_bind_conflict());

    let mut buried_stderr = LogRing::default();
    for i in 1..=6 {
        buried_stderr.push(format!("DeprecationWarning {i}"), true);
    }
    buried_stderr.push("Error: listen EADDRINUSE 127.0.0.1:59823".into(), true);
    for i in 1..=10 {
        buried_stderr.push(format!("    at stack_frame_{i} (app.mjs:{i}:1)"), true);
    }
    assert!(buried_stderr.has_port_bind_conflict());

    let mut crash_ring = LogRing::default();
    crash_ring.push("SyntaxError: Unexpected identifier".into(), true);
    crash_ring.push(
        "    at ModuleLoader (node:internal/modules:10:5)".into(),
        true,
    );
    assert!(!crash_ring.has_port_bind_conflict());
}
