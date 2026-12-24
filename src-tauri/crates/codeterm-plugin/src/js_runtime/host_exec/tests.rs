use super::*;

#[test]
fn async_child_and_descendant_keep_the_trusted_tab_credential() {
    let _guard = TEST_LOCK.lock();
    #[cfg(windows)]
    let mut opts = serde_json::json!({
        "bin": "powershell",
        "args": ["-NoProfile", "-Command", "& powershell -NoProfile -Command '[Console]::Out.Write(($env:CODETERM_API_TOKEN, $env:CODETERM_TAB_ID, $env:CODETERM_SESSION_BINDING_NONCE -join [char]124))'"],
        "timeoutMs": 15000,
    });
    #[cfg(not(windows))]
    let mut opts = serde_json::json!({
        "bin": "sh",
        "args": ["-c", "sh -c 'printf %s \"$CODETERM_API_TOKEN|$CODETERM_TAB_ID|$CODETERM_SESSION_BINDING_NONCE\"'"],
        "timeoutMs": 15000,
    });
    opts["env"] = serde_json::json!({"CODETERM_API_TOKEN":"owner-secret"});
    let host_env = HashMap::from([
        ("CODETERM_API_TOKEN".into(), "tab-token".into()),
        ("CODETERM_TAB_ID".into(), "own-tab".into()),
        ("CODETERM_SESSION_BINDING_NONCE".into(), "own-nonce".into()),
    ]);
    let started: serde_json::Value = serde_json::from_str(&start_with_host_env(
        "async-credential-probe",
        &opts.to_string(),
        &host_env,
        Arc::new(PluginSandbox::unrestricted()),
    ))
    .unwrap();
    let job = started["jobId"].as_str().expect("async job started");
    let cancellation = crate::converter::ConversionCancellation::default();
    let WaitResult::Completed(result) = wait_json_interruptible(
        "async-credential-probe",
        job,
        &cancellation,
        Instant::now() + Duration::from_secs(20),
    ) else {
        panic!("async credential child timed out")
    };
    let result: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["code"], 0, "{result}");
    assert_eq!(result["stdout"], "tab-token|own-tab|own-nonce");
}

#[test]
fn agent_task_wait_observes_cancellation_without_waiting_for_job_completion() {
    let (release, held) = std::sync::mpsc::channel();
    let id = start_gated_job("cancel-fixture", move || {
        let _ = held.recv();
    });
    let cancellation = crate::converter::ConversionCancellation::default();
    cancellation.cancel();
    assert!(matches!(
        wait_json_interruptible(
            "cancel-fixture",
            &id,
            &cancellation,
            Instant::now() + Duration::from_secs(10)
        ),
        WaitResult::TimedOut
    ));
    release.send(()).unwrap();
    assert!(
        serde_json::from_str::<serde_json::Value>(&poll("cancel-fixture", &id)).unwrap()["error"]
            .is_string()
    );
}

#[test]
fn exec_output_retains_only_the_bounded_prefix() {
    let bytes = vec![b'x'; 256 * 1024];
    let mut reader = std::io::Cursor::new(bytes);
    let result = output::result(0, output::capture(&mut reader), Default::default(), None);
    assert_eq!(result.stdout.unwrap().len(), 128 * 1024);
    assert_eq!(result.truncated, Some(true));
    assert_eq!(reader.position(), 256 * 1024);
}

#[test]
fn exec_output_at_the_cap_is_complete() {
    let mut reader = std::io::Cursor::new(vec![b'x'; 128 * 1024]);
    let result = output::result(0, output::capture(&mut reader), Default::default(), None);
    assert_eq!(result.stdout.unwrap().len(), 128 * 1024);
    assert!(result.truncated.is_none());
}

#[test]
fn async_exec_preserves_truncation_in_completion() {
    let _guard = TEST_LOCK.lock();
    let id = start_exec_job("truncation-fixture", None).unwrap();
    finish_exec_job(
        &id,
        &serde_json::json!({
            "code": 0, "stdout": "prefix", "stderr": "", "truncated": true
        }),
    );
    let result = match wait_json("truncation-fixture", &id) {
        WaitResult::Completed(result) => result,
        WaitResult::TimedOut => panic!("completed job timed out"),
    };
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&result).unwrap(),
        serde_json::json!({
            "done": true, "code": 0, "stdout": "prefix", "stderr": "", "truncated": true
        })
    );
}
use crate::js_runtime::host_api::PluginSandbox;
use crate::js_runtime::PROCESS_TEST_LOCK as TEST_LOCK;
use std::time::Instant;

fn reset_exec_jobs() {
    EXEC_JOBS.lock().clear();
    lifecycle::clear_detached();
}

fn print_hello_opts() -> serde_json::Value {
    #[cfg(windows)]
    {
        serde_json::json!({
            "bin": "powershell",
            "args": ["-NoProfile", "-Command", "[Console]::Out.Write('hello')"],
        })
    }
    #[cfg(not(windows))]
    {
        serde_json::json!({ "bin": "sh", "args": ["-c", "printf hello"] })
    }
}

fn sleep_opts() -> serde_json::Value {
    #[cfg(windows)]
    {
        serde_json::json!({
            "bin": "powershell",
            "args": ["-NoProfile", "-Command", "Start-Sleep -Seconds 2"],
        })
    }
    #[cfg(not(windows))]
    {
        serde_json::json!({ "bin": "sh", "args": ["-c", "sleep 2"] })
    }
}

fn poll_until_done(plugin_id: &str, job_id: &str) -> serde_json::Value {
    let started = Instant::now();
    loop {
        let v: serde_json::Value = serde_json::from_str(&poll(plugin_id, job_id)).unwrap();
        if v["done"].as_bool() == Some(true) {
            return v;
        }
        // A bounded failure deadline, not a performance budget: five seconds
        // measured machine load and failed under verify.
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "exec timed out"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn start_then_poll_yields_done_and_stdout() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    let started: serde_json::Value =
        serde_json::from_str(&start("test-plugin", &print_hello_opts().to_string())).unwrap();
    let job_id = started["jobId"].as_str().expect("job id");
    assert!(job_id.starts_with("exec:test-plugin:"));

    let done = poll_until_done("test-plugin", job_id);
    assert_eq!(done["done"], true);
    assert_eq!(done["code"], 0);
    assert_eq!(done["stdout"], "hello");

    let missing: serde_json::Value = serde_json::from_str(&poll("test-plugin", job_id)).unwrap();
    assert_eq!(missing["error"], "job not found");
}

#[test]
fn non_allowlisted_cmd_is_denied_by_same_gate_as_blocking_exec() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    let sb = PluginSandbox::restricted(vec![], vec![]);
    let opts = serde_json::json!({ "bin": "rm", "args": ["-rf", "/"] }).to_string();
    let bin = bin_of(&opts).unwrap_or_default();

    let raw = if sb.can_exec(&bin) {
        start("test-plugin", &opts)
    } else {
        err(&format!("exec denied: {bin}"))
    };

    let denied: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(denied["error"], "exec denied: rm");
}

#[test]
fn exec_cwd_must_be_readable_and_is_refused_when_detached() {
    let readable = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let sandbox = PluginSandbox::restricted(vec![readable.path().to_path_buf()], vec![]);
    let refused = |cwd: &std::path::Path, detach: bool| {
        let opts = serde_json::json!({ "bin": "never-run", "cwd": cwd, "detach": detach });
        let out = run_with_host_env(&opts.to_string(), &HashMap::new(), &sandbox);
        serde_json::from_str::<serde_json::Value>(&out).unwrap()["error"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    };

    assert!(refused(outside.path(), false).contains("exec cwd denied"));
    assert!(refused(readable.path(), true).contains("not supported for a detached process"));
}

#[test]
fn detached_exec_rejects_log_paths_outside_plugin_write_roots() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    let temp = tempfile::tempdir().unwrap();
    let allowed = temp.path().join("allowed");
    std::fs::create_dir_all(&allowed).unwrap();
    let outside = temp.path().join("outside.log");
    let outside_path = outside.to_string_lossy().into_owned();
    let sandbox = PluginSandbox::restricted(vec![], vec![allowed]);
    let opts = serde_json::json!({
        "bin": "missing-executable",
        "detach": true,
        "logFile": outside_path,
    });
    let opts_json = opts.to_string();
    let expected = format!(
        "detached exec log denied: {} is outside plugin write roots",
        outside.display()
    );

    let result: serde_json::Value =
        serde_json::from_str(&run_with_host_env(&opts_json, &HashMap::new(), &sandbox)).unwrap();
    let async_result: serde_json::Value = serde_json::from_str(&start_with_host_env(
        "log-denial-plugin",
        &opts_json,
        &HashMap::new(),
        Arc::new(PluginSandbox::restricted(
            vec![],
            vec![temp.path().join("allowed")],
        )),
    ))
    .unwrap();

    assert_eq!(result["error"].as_str(), Some(expected.as_str()));
    assert_eq!(async_result["error"].as_str(), Some(expected.as_str()));
    assert!(EXEC_JOBS.lock().is_empty());
    assert!(!outside.exists());
}

#[test]
fn host_exec_env_overrides_plugin_env_for_identity() {
    let opts = serde_json::json!({
        "bin": "codeterm",
        "env": {
            "CODETERM_API_TOKEN": "plugin-token",
            "CODETERM_TAB_ID": "spoofed",
            "PLUGIN_VAR": "kept"
        }
    })
    .to_string();
    let host_env = HashMap::from([
        ("CODETERM_API_TOKEN".to_string(), "tab-token".to_string()),
        ("CODETERM_TAB_ID".to_string(), "chat-tab".to_string()),
        (
            "CODETERM_SOCKET_PATH".to_string(),
            "/tmp/domios.sock".to_string(),
        ),
    ]);

    let merged = with_host_env(serde_json::from_str(&opts).unwrap(), &host_env);

    assert_eq!(
        merged.env.get("CODETERM_API_TOKEN").map(String::as_str),
        Some("tab-token")
    );
    let unbound = with_host_env(serde_json::from_str(&opts).unwrap(), &HashMap::new());
    assert_eq!(unbound.env["CODETERM_API_TOKEN"], "");
    assert_eq!(
        merged.env.get("CODETERM_TAB_ID").map(String::as_str),
        Some("chat-tab")
    );
    assert_eq!(
        merged.env.get("CODETERM_SOCKET_PATH").map(String::as_str),
        Some("/tmp/domios.sock")
    );
    assert_eq!(
        merged.env.get("PLUGIN_VAR").map(String::as_str),
        Some("kept")
    );
}

#[test]
fn start_returns_immediately_without_holding_the_caller_for_the_command_duration() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    let t = Instant::now();
    let started: serde_json::Value =
        serde_json::from_str(&start("slow-plugin", &sleep_opts().to_string())).unwrap();
    let elapsed = t.elapsed();
    let job_id = started["jobId"].as_str().expect("job id");

    assert!(
        elapsed < Duration::from_millis(500),
        "start blocked for {elapsed:?} — VM lock would be held for the exec duration"
    );

    let poll1: serde_json::Value = serde_json::from_str(&poll("slow-plugin", job_id)).unwrap();
    assert_eq!(poll1["done"], false);

    close("slow-plugin", job_id);
}

#[test]
fn poll_returns_partial_stdout_while_the_process_is_still_running() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    #[cfg(windows)]
    let opts = serde_json::json!({
        "bin": "powershell",
        "args": ["-NoProfile", "-Command",
            "[Console]::Out.Write('partial-out'); [Console]::Out.Flush(); Start-Sleep -Seconds 60"],
        "timeoutMs": 120000,
    });
    #[cfg(not(windows))]
    let opts = serde_json::json!({
        "bin": "sh",
        "args": ["-c", "printf 'partial-out'; sleep 60"],
        "timeoutMs": 120000,
    });
    let started: serde_json::Value =
        serde_json::from_str(&start("live-plugin", &opts.to_string())).unwrap();
    let job_id = started["jobId"].as_str().expect("job id");
    let deadline = Instant::now() + Duration::from_secs(60);
    let running = loop {
        let v: serde_json::Value = serde_json::from_str(&poll("live-plugin", job_id)).unwrap();
        assert_eq!(v["done"], false, "the child sleeps until closed: {v}");
        if v.get("stdout").is_some() && v["stdout"] == "partial-out" {
            break v;
        }
        assert!(Instant::now() < deadline, "no partial stdout arrived: {v}");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert!(running.get("code").is_none());
    let again: serde_json::Value = serde_json::from_str(&poll("live-plugin", job_id)).unwrap();
    assert_eq!(
        again["stdout"], "partial-out",
        "a repeat poll restates, never appends"
    );
    close("live-plugin", job_id);
}

#[test]
fn exec_job_cap_is_per_plugin() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    for _ in 0..MAX_EXEC_JOBS_PER_PLUGIN {
        start_exec_job("cap-plugin", None).unwrap();
    }
    assert_eq!(
        start_exec_job("cap-plugin", None).unwrap_err(),
        format!("plugin cap-plugin reached the exec job limit ({MAX_EXEC_JOBS_PER_PLUGIN})")
    );
    let other_plugin_job = start_exec_job("other-plugin", None).unwrap();
    close("other-plugin", &other_plugin_job);
    drop_plugin_jobs("cap-plugin");
}

#[test]
fn completed_job_survives_an_unrelated_start_until_polled() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    let completed = start_exec_job("owner-plugin", None).unwrap();
    finish_exec_job(
        &completed,
        &serde_json::json!({ "code": 0, "stdout": "owned", "stderr": "" }),
    );

    let unrelated = start_exec_job("other-plugin", None).unwrap();
    let result: serde_json::Value =
        serde_json::from_str(&poll("owner-plugin", &completed)).unwrap();

    assert_eq!(result["code"], 0);
    assert_eq!(result["stdout"], "owned");
    close("other-plugin", &unrelated);
}

#[test]
fn insertion_reaps_completed_unpolled_jobs_past_retention() {
    let _guard = TEST_LOCK.lock();
    reset_exec_jobs();
    let completed = start_exec_job("leaky-plugin", None).unwrap();
    finish_exec_job(
        &completed,
        &serde_json::json!({ "code": 0, "stdout": "done", "stderr": "" }),
    );
    EXEC_JOBS.lock().get_mut(&completed).unwrap().finished_at =
        Some(Instant::now() - EXEC_JOB_RETENTION - Duration::from_millis(1));

    let next = start_exec_job("leaky-plugin", None).unwrap();
    let result: serde_json::Value =
        serde_json::from_str(&poll("leaky-plugin", &completed)).unwrap();

    assert_eq!(result["error"], "job not found");
    close("leaky-plugin", &next);
}

#[test]
fn run_drains_output_larger_than_pipe_buffer_without_deadlock() {
    #[cfg(windows)]
    let opts = serde_json::json!({
        "bin": "powershell",
        "args": ["-NoProfile", "-Command", "[Console]::Out.Write('x' * 200000)"],
        "timeoutMs": 10000,
    });
    #[cfg(not(windows))]
    let opts = serde_json::json!({
        "bin": "sh",
        "args": ["-c", "head -c 200000 /dev/zero | tr '\\0' x"],
        "timeoutMs": 10000,
    });

    // A deadlocked pipe cannot reach the assertions below, which is the proof.
    // Wall-clock is not: it measured machine load and flaked at 6.6s.
    let out: serde_json::Value = serde_json::from_str(&run(&opts.to_string())).unwrap();
    assert!(out["error"]
        .as_str()
        .unwrap()
        .starts_with("output_too_large:"));
    assert_eq!(
        out["outputTooLarge"],
        serde_json::json!({
            "stream": "stdout", "limitBytes": 131072, "actualBytes": 200000
        })
    );
    assert_eq!(out["code"], 0);
    assert_eq!(out["stdout"].as_str().map(str::len), Some(128 * 1024));
    assert_eq!(out["truncated"], true);
}

#[test]
fn conversation_keeps_stdin_open_until_each_response_arrives() {
    #[cfg(windows)]
    let opts = serde_json::json!({
        "bin": "powershell",
        "args": ["-NoProfile", "-Command", r#"$line = $null; while (($line = [Console]::In.ReadLine()) -ne $null) { if ($line.Contains('"id":1')) { [Console]::Out.WriteLine('{"id":1,"result":{}}') }; if ($line.Contains('"id":2')) { [Console]::Out.WriteLine('{"id":2,"result":{}}') } }"#],
        "conversation": [
            { "stdin": "{\"method\":\"initialize\",\"id\":1}\n", "awaitResponseIds": [1] },
            { "stdin": "{\"method\":\"hooks/list\",\"id\":2}\n", "awaitResponseIds": [2] }
        ],
        "timeoutMs": 10000
    });
    #[cfg(not(windows))]
    let opts = serde_json::json!({
        "bin": "sh",
        "args": ["-c", r#"while IFS= read -r line; do case "$line" in *'"id":1'*) printf '%s\n' '{"id":1,"result":{}}';; *'"id":2'*) printf '%s\n' '{"id":2,"result":{}}';; esac; done"#],
        "conversation": [
            { "stdin": "{\"method\":\"initialize\",\"id\":1}\n", "awaitResponseIds": [1] },
            { "stdin": "{\"method\":\"hooks/list\",\"id\":2}\n", "awaitResponseIds": [2] }
        ],
        "timeoutMs": 10000
    });

    let out: serde_json::Value = serde_json::from_str(&run(&opts.to_string())).unwrap();
    assert_eq!(
        out["code"], 0,
        "conversation process must exit cleanly: {out}"
    );
    assert!(
        out.get("error").is_none(),
        "conversation must complete: {out}"
    );
    let stdout = out["stdout"].as_str().unwrap_or_default();
    assert!(stdout.contains("\"id\":1"));
    assert!(stdout.contains("\"id\":2"));
}

#[test]
fn run_times_out_blocking_process() {
    // The grandchild outsleeps any PowerShell startup jitter, so run()
    // blocking on it reads as a 30s outlier, not a boundary value.
    #[cfg(windows)]
    let opts = serde_json::json!({
        "bin": "powershell",
        "args": [
            "-NoProfile",
            "-Command",
            r#"$p = Start-Process -FilePath powershell -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 30') -NoNewWindow -PassThru; Wait-Process -Id $p.Id"#
        ],
        "timeoutMs": 50,
    });
    #[cfg(not(windows))]
    let opts = serde_json::json!({
        "bin": "sh",
        "args": ["-c", "sleep 2"],
        "timeoutMs": 50,
    });

    // Windows: budget for slow PowerShell interpreter startup under CI
    // contention (measured well before the 30s a real regression would take).
    #[cfg(windows)]
    let max_elapsed = Duration::from_secs(8);
    #[cfg(not(windows))]
    let max_elapsed = Duration::from_secs(1);

    let started = Instant::now();
    let out: serde_json::Value = serde_json::from_str(&run(&opts.to_string())).unwrap();
    assert!(
        started.elapsed() < max_elapsed,
        "timeout waited for descendant pipe handles to close: {:?}",
        started.elapsed()
    );
    assert!(out
        .get("error")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .contains("timed out"));
}
