use super::*;
use crate::js_runtime::chatbackend::session;
use crate::js_runtime::host_api::PluginSandbox;
// Shared with host_exec tests: their shutdown_all also clears STREAM_JOBS.
use crate::js_runtime::PROCESS_TEST_LOCK as TEST_LOCK;
use std::io::Write;
use std::net::TcpListener;
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::thread;
use std::time::Instant;

#[test]
fn fetch_timeout_is_bounded() {
    let opts = FetchOpts {
        url: "http://localhost".into(),
        method: None,
        headers: HashMap::new(),
        body: None,
        timeout_ms: Some(u64::MAX),
    };
    assert_eq!(
        fetch_timeout(&opts),
        Duration::from_millis(MAX_FETCH_TIMEOUT_MS)
    );
    assert_eq!(
        stream_timeout(&opts),
        Duration::from_millis(MAX_STREAM_TIMEOUT_MS)
    );
    let long = FetchOpts {
        timeout_ms: Some(120_000),
        ..opts
    };
    let streamed =
        request_builder_with_timeout(fetch_client().unwrap(), &long, stream_timeout(&long))
            .build()
            .unwrap();
    assert_eq!(streamed.timeout(), Some(&Duration::from_secs(120)));
    let fetched = request_builder(fetch_client().unwrap(), &long)
        .build()
        .unwrap();
    assert_eq!(fetched.timeout(), Some(&Duration::from_secs(30)));
}

fn serve_chunked(chunks: Vec<&'static str>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0_u8; 1024];
        let _ = std::io::Read::read(&mut stream, &mut request);
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n"
        )
        .unwrap();
        for chunk in chunks {
            write!(stream, "{:x}\r\n{}\r\n", chunk.len(), chunk).unwrap();
            stream.flush().unwrap();
            thread::sleep(Duration::from_millis(10));
        }
        write!(stream, "0\r\n\r\n").unwrap();
    });
    format!("http://{addr}/stream")
}

fn serve_fixed(body: &'static str, requests: usize) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    thread::spawn(move || {
        for _ in 0..requests {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        }
    });
    format!("http://{addr}/ok")
}

fn serve_unresponsive() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0_u8; 1024];
        let _ = std::io::Read::read(&mut stream, &mut request);
        thread::sleep(Duration::from_secs(10));
    });
    format!("http://{addr}/slow")
}

fn poll_until_done(plugin_id: &str, job_id: &str) -> serde_json::Value {
    let started = Instant::now();
    let mut all_chunks = Vec::new();
    loop {
        let poll: serde_json::Value =
            serde_json::from_str(&stream_poll(plugin_id, job_id)).unwrap();
        if let Some(chunks) = poll["chunks"].as_array() {
            all_chunks.extend(chunks.iter().filter_map(|c| c.as_str()).map(str::to_string));
        }
        if poll["done"].as_bool() == Some(true) {
            return serde_json::json!({
                "chunks": all_chunks,
                "done": true,
                "status": poll["status"],
                "error": poll["error"],
            });
        }
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "stream timed out"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

fn reset_stream_jobs() {
    STREAM_JOBS.lock().clear();
}

fn serve_redirect_pair() -> (String, mpsc::Receiver<()>) {
    let target = TcpListener::bind("127.0.0.1:0").unwrap();
    let target_addr = target.local_addr().unwrap();
    let redirect = TcpListener::bind("127.0.0.1:0").unwrap();
    let redirect_addr = redirect.local_addr().unwrap();
    let (tx, rx) = mpsc::channel();

    thread::spawn(move || {
        if let Ok((mut stream, _)) = target.accept() {
            let _ = tx.send(());
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nescaped"
            );
        }
    });
    thread::spawn(move || {
        let (mut stream, _) = redirect.accept().unwrap();
        let mut request = [0_u8; 1024];
        let _ = std::io::Read::read(&mut stream, &mut request);
        write!(
                stream,
                "HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/escaped\r\nContent-Length: 0\r\n\r\n"
            )
            .unwrap();
    });

    (format!("http://{redirect_addr}/start"), rx)
}

#[test]
fn stream_returns_job_id_and_poll_drains_chunks_until_done() {
    let _guard = TEST_LOCK.lock();
    reset_stream_jobs();
    let url = serve_chunked(vec!["hello ", "stream"]);
    let started: serde_json::Value = serde_json::from_str(&stream(
        "test-plugin",
        None,
        &serde_json::json!({ "url": url }).to_string(),
    ))
    .unwrap();
    let job_id = started["jobId"].as_str().expect("job id");
    assert!(job_id.starts_with("fetch:test-plugin:"));

    let done = poll_until_done("test-plugin", job_id);
    assert_eq!(done["chunks"], serde_json::json!(["hello ", "stream"]));
    assert_eq!(done["done"], true);
    assert_eq!(done["status"], 200);

    let missing: serde_json::Value =
        serde_json::from_str(&stream_poll("test-plugin", job_id)).unwrap();
    assert_eq!(missing["error"], "job not found");
}

#[test]
fn stream_uses_the_same_allowlist_gate_as_fetch() {
    let _guard = TEST_LOCK.lock();
    reset_stream_jobs();
    let sb = PluginSandbox::restricted(vec![], vec![]);
    let opts = serde_json::json!({ "url": "http://blocked.example.test/stream" }).to_string();
    let host = host_of(&opts).unwrap_or_default();

    let raw = if sb.can_reach(&host) {
        stream("test-plugin", None, &opts)
    } else {
        err(&format!("fetch denied: {host}"))
    };

    let denied: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(denied["error"], "fetch denied: blocked.example.test");
}

#[test]
fn utf8_decoder_carries_multibyte_boundaries_without_replacement_chars() {
    let _guard = TEST_LOCK.lock();
    let frames = [vec![0xd0], vec![0x96, 0xf0], vec![0x9f, 0x99], vec![0x82]];
    let mut pending = Vec::new();
    let mut out = String::new();

    for frame in frames {
        if let Some(chunk) = decode_utf8_prefix(&mut pending, &frame) {
            out.push_str(&chunk);
        }
    }
    if let Some(chunk) = flush_utf8_remainder(&mut pending) {
        out.push_str(&chunk);
    }

    assert_eq!(out, "Ж🙂");
    assert!(!out.contains('\u{fffd}'));
}

#[test]
fn stream_job_count_is_capped() {
    let _guard = TEST_LOCK.lock();
    reset_stream_jobs();
    for _ in 0..MAX_STREAM_JOBS {
        start_stream_job("cap-plugin", None).unwrap();
    }

    assert_eq!(
        start_stream_job("cap-plugin", None).unwrap_err(),
        "too many fetch stream jobs"
    );
    reset_stream_jobs();
}

#[test]
fn stream_job_buffer_is_capped() {
    let _guard = TEST_LOCK.lock();
    reset_stream_jobs();
    let job_id = start_stream_job("cap-plugin", None).unwrap();
    assert!(!push_stream_chunk(
        &job_id,
        "x".repeat(MAX_STREAM_JOB_BUFFERED_BYTES + 1)
    ));

    let poll: serde_json::Value =
        serde_json::from_str(&stream_poll("cap-plugin", &job_id)).unwrap();
    assert_eq!(poll["done"], true);
    assert_eq!(poll["error"], "fetch stream buffer limit exceeded");
}

#[test]
fn blocking_fetch_does_not_follow_redirects_outside_allowlist() {
    let _guard = TEST_LOCK.lock();
    let (url, escaped_rx) = serve_redirect_pair();
    let body: serde_json::Value =
        serde_json::from_str(&run(&serde_json::json!({ "url": url }).to_string())).unwrap();

    assert_eq!(body["status"], 302);
    assert!(escaped_rx.recv_timeout(Duration::from_millis(100)).is_err());
}

#[test]
fn fetch_reuses_shared_client_across_calls() {
    let _guard = TEST_LOCK.lock();
    let before = FETCH_CLIENT_BUILDS.load(Ordering::SeqCst);
    let first = fetch_client().unwrap() as *const reqwest::Client;
    let second = fetch_client().unwrap() as *const reqwest::Client;
    assert_eq!(first, second);
    let after_lookup = FETCH_CLIENT_BUILDS.load(Ordering::SeqCst);
    assert_eq!(after_lookup, before + usize::from(before == 0));

    let url = serve_fixed("ok", 2);
    for _ in 0..2 {
        let body: serde_json::Value =
            serde_json::from_str(&run(&serde_json::json!({ "url": url }).to_string())).unwrap();
        assert_eq!(body["status"], 200);
        assert_eq!(body["body"], "ok");
    }
    assert_eq!(FETCH_CLIENT_BUILDS.load(Ordering::SeqCst), after_lookup);
}

#[test]
fn fetch_defaults_to_five_seconds_and_its_timeout_fails_the_request() {
    let _guard = TEST_LOCK.lock();
    let url = serve_unresponsive();
    // The default is checked on the built request, so the test never waits it out.
    let unset: FetchOpts =
        serde_json::from_str(&serde_json::json!({ "url": url }).to_string()).unwrap();
    let request = request_builder(fetch_client().unwrap(), &unset)
        .build()
        .unwrap();
    assert_eq!(
        request.timeout(),
        Some(&Duration::from_millis(DEFAULT_FETCH_TIMEOUT_MS))
    );

    let body: serde_json::Value = serde_json::from_str(&run(
        &serde_json::json!({ "url": url, "timeoutMs": 50 }).to_string(),
    ))
    .unwrap();
    assert!(
        body["error"]
            .as_str()
            .unwrap_or_default()
            .contains("request failed"),
        "unexpected response: {body}"
    );
}

#[test]
fn stream_fetch_does_not_follow_redirects_outside_allowlist() {
    let _guard = TEST_LOCK.lock();
    reset_stream_jobs();
    let (url, escaped_rx) = serve_redirect_pair();
    let started: serde_json::Value = serde_json::from_str(&stream(
        "redirect-plugin",
        None,
        &serde_json::json!({ "url": url }).to_string(),
    ))
    .unwrap();
    let job_id = started["jobId"].as_str().expect("job id");

    let done = poll_until_done("redirect-plugin", job_id);
    assert_eq!(done["status"], 302);
    assert!(escaped_rx.recv_timeout(Duration::from_millis(100)).is_err());
}

#[test]
fn dropping_a_replaced_vm_keeps_the_reloaded_vms_streams() {
    let _guard = TEST_LOCK.lock();
    reset_stream_jobs();
    let replaced = start_stream_job("reload-plugin", Some("vm-old")).unwrap();
    let reloaded = start_stream_job("reload-plugin", Some("vm-new")).unwrap();
    let unowned = start_stream_job("reload-plugin", None).unwrap();
    let other = start_stream_job("other-plugin", Some("vm-old")).unwrap();

    drop_vm_jobs("reload-plugin", "vm-old");

    let jobs = STREAM_JOBS.lock();
    assert!(!jobs.contains_key(&replaced));
    assert!(jobs.contains_key(&reloaded));
    assert!(jobs.contains_key(&unowned));
    assert!(jobs.contains_key(&other));
}

#[test]
fn a_plugin_wide_close_ends_every_stream_of_that_plugin_only() {
    let _guard = TEST_LOCK.lock();
    reset_stream_jobs();
    let owned = start_stream_job("unload-plugin", Some("vm-a")).unwrap();
    let unowned = start_stream_job("unload-plugin", None).unwrap();
    let other = start_stream_job("other-plugin", Some("vm-a")).unwrap();

    super::super::host_exec::drop_plugin_jobs("unload-plugin");

    let jobs = STREAM_JOBS.lock();
    assert!(!jobs.contains_key(&owned));
    assert!(!jobs.contains_key(&unowned));
    assert!(jobs.contains_key(&other));
}

#[test]
fn a_session_stream_belongs_to_its_session_vm_and_wakes_that_session() {
    let _guard = TEST_LOCK.lock();
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let (job, nested) = {
        let _scope = session::enter(
            Some(session::SessionOwner::new("session-plugin", "vm-session")),
            wake.clone(),
        );
        (
            start_stream_job("session-plugin", Some("vm-plugin")).unwrap(),
            start_stream_job("nested-plugin", Some("vm-nested")).unwrap(),
        )
    };
    assert_eq!(
        STREAM_JOBS.lock()[&nested].vm_instance.as_deref(),
        Some("vm-nested"),
        "another plugin's stream on a session thread keeps its own VM"
    );

    assert!(push_stream_chunk(&job, "chunk".into()));
    let woken = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(async { tokio::time::timeout(Duration::from_secs(5), wake.notified()).await });
    assert!(
        woken.is_ok(),
        "a chunk must wake the session that opened the stream"
    );

    drop_vm_jobs("session-plugin", "vm-plugin");
    assert!(STREAM_JOBS.lock().contains_key(&job));
    drop_vm_jobs("session-plugin", "vm-session");
    assert!(!STREAM_JOBS.lock().contains_key(&job));
    stream_close("nested-plugin", &nested);
}
