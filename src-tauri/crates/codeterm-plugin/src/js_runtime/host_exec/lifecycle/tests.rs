use super::*;
use crate::js_runtime::host_api::PluginSandbox;
use crate::js_runtime::PROCESS_TEST_LOCK as TEST_LOCK;

fn entry(
    job_id: &str,
    plugin_id: &str,
    detached: bool,
    scoped: bool,
    invocation: Option<&str>,
    vm_instance: Option<&str>,
) -> ExecOwnership {
    ExecOwnership {
        job_id: job_id.into(),
        plugin_id: plugin_id.into(),
        detached,
        scoped,
        invocation: invocation.map(str::to_owned),
        vm_instance: vm_instance.map(str::to_owned),
    }
}

#[test]
fn exec_close_selects_own_foreground_and_detached_and_refuses_foreign() {
    let entries = vec![
        entry("fg-a", "plugin-a", false, false, None, Some("vm-1")),
        entry("det-a", "plugin-a", true, false, None, Some("vm-1")),
        entry("det-b", "plugin-b", true, false, None, Some("vm-2")),
    ];

    assert_eq!(
        select_execs_to_close(
            &entries,
            &CloseTarget::Job {
                plugin_id: "plugin-a".into(),
                job_id: "det-a".into(),
                invocation: Some("cancel-invocation".into()),
            }
        ),
        vec!["det-a"]
    );
    assert_eq!(
        select_execs_to_close(
            &entries,
            &CloseTarget::Job {
                plugin_id: "plugin-a".into(),
                job_id: "fg-a".into(),
                invocation: None,
            }
        ),
        vec!["fg-a"]
    );
    assert!(select_execs_to_close(
        &entries,
        &CloseTarget::Job {
            plugin_id: "plugin-a".into(),
            job_id: "det-b".into(),
            invocation: None,
        }
    )
    .is_empty());
}

#[test]
fn exec_close_enforces_bound_invocation_while_allowing_unbound_detached_close() {
    let entries = vec![
        entry(
            "bound",
            "plugin-a",
            false,
            true,
            Some("inv-1"),
            Some("vm-1"),
        ),
        entry("detached", "plugin-a", true, false, None, Some("vm-1")),
    ];

    assert!(select_execs_to_close(
        &entries,
        &CloseTarget::Job {
            plugin_id: "plugin-a".into(),
            job_id: "bound".into(),
            invocation: Some("inv-2".into()),
        }
    )
    .is_empty());
    assert_eq!(
        select_execs_to_close(
            &entries,
            &CloseTarget::Job {
                plugin_id: "plugin-a".into(),
                job_id: "bound".into(),
                invocation: Some("inv-1".into()),
            }
        ),
        vec!["bound"]
    );
    assert_eq!(
        select_execs_to_close(
            &entries,
            &CloseTarget::Job {
                plugin_id: "plugin-a".into(),
                job_id: "detached".into(),
                invocation: Some("inv-2".into()),
            }
        ),
        vec!["detached"]
    );
}

#[test]
fn plugin_unload_selects_all_owned_foreground_and_detached_execs_only() {
    let entries = vec![
        entry("fg-a", "plugin-a", false, false, None, Some("vm-1")),
        entry("det-a", "plugin-a", true, false, None, Some("vm-1")),
        entry(
            "scoped-a",
            "plugin-a",
            false,
            true,
            Some("inv-1"),
            Some("vm-1"),
        ),
        entry("det-b", "plugin-b", true, false, None, Some("vm-2")),
    ];

    let selected = select_execs_to_close(
        &entries,
        &CloseTarget::Plugin {
            plugin_id: "plugin-a".into(),
            vm_instance: None,
        },
    );
    assert_eq!(selected, vec!["fg-a", "det-a"]);
}

#[test]
fn vm_drop_selects_only_that_vms_jobs_and_plugin_close_selects_unbound_too() {
    let entries = vec![
        entry("old-det", "telegram", true, false, None, Some("vm-1")),
        entry("new-det", "telegram", true, false, None, Some("vm-2")),
        entry("unbound", "telegram", false, false, None, None),
        entry("other", "other", true, false, None, Some("vm-1")),
    ];

    let selected = select_execs_to_close(
        &entries,
        &CloseTarget::Plugin {
            plugin_id: "telegram".into(),
            vm_instance: Some("vm-1".into()),
        },
    );
    assert_eq!(selected, vec!["old-det"]);

    let selected = select_execs_to_close(
        &entries,
        &CloseTarget::Plugin {
            plugin_id: "telegram".into(),
            vm_instance: None,
        },
    );
    assert_eq!(selected, vec!["old-det", "new-det", "unbound"]);
}

#[test]
fn a_session_thread_stamps_only_its_own_plugins_json_jobs_with_the_session_vm() {
    let _guard = TEST_LOCK.lock();
    let owner = |job: &str| {
        super::super::EXEC_JOBS
            .lock()
            .get(job)
            .and_then(|job| job.vm_instance.clone())
    };
    let (session_job, nested_job) = {
        let _scope = crate::js_runtime::chatbackend::session::enter(
            Some(crate::js_runtime::chatbackend::session::SessionOwner::new(
                "session-json-plugin",
                "vm-session",
            )),
            Arc::new(tokio::sync::Notify::new()),
        );
        (
            super::super::start_json_job("session-json-plugin", Some("vm-parent"), || "{}".into())
                .unwrap(),
            super::super::start_json_job("nested-json-plugin", Some("vm-nested"), || "{}".into())
                .unwrap(),
        )
    };
    assert_eq!(owner(&session_job).as_deref(), Some("vm-session"));
    assert_eq!(owner(&nested_job).as_deref(), Some("vm-nested"));
    super::super::drop_plugin_jobs("session-json-plugin");
    super::super::drop_plugin_jobs("nested-json-plugin");
}

#[test]
fn replaced_vm_drop_spares_the_new_vms_json_job_and_plugin_close_still_ends_it() {
    let _guard = TEST_LOCK.lock();
    super::super::EXEC_JOBS.lock().clear();
    let plugin = "reload-json-fixture";
    let old_vm = PluginSandbox::unrestricted().with_identity(plugin);
    old_vm.set_vm_instance("vm-old");
    let new_vm = PluginSandbox::unrestricted().with_identity(plugin);
    new_vm.set_vm_instance("vm-new");

    let replaced =
        super::super::start_json_job(plugin, old_vm.vm_instance(), || "{}".into()).unwrap();
    let (release, gate) = std::sync::mpsc::channel::<()>();
    let in_flight = super::super::start_json_job(plugin, new_vm.vm_instance(), move || {
        let _ = gate.recv();
        r#"{"status":200}"#.into()
    })
    .unwrap();

    super::super::drop_vm_jobs(plugin, "vm-old");
    {
        let jobs = super::super::EXEC_JOBS.lock();
        assert!(!jobs.contains_key(&replaced));
        assert!(jobs.contains_key(&in_flight));
    }
    release.send(()).unwrap();
    match super::super::wait_json(plugin, &in_flight) {
        super::super::WaitResult::Completed(raw) => {
            let done: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(done["status"], 200, "{done}");
        }
        super::super::WaitResult::TimedOut => panic!("new VM's job timed out"),
    }

    let (_hold, gate) = std::sync::mpsc::channel::<()>();
    let pending = super::super::start_json_job(plugin, new_vm.vm_instance(), move || {
        let _ = gate.recv();
        "{}".into()
    })
    .unwrap();
    super::super::drop_plugin_jobs(plugin);
    assert!(!super::super::EXEC_JOBS.lock().contains_key(&pending));
}

#[test]
fn daemon_shutdown_selects_every_exec_across_all_plugins() {
    let entries = vec![
        entry("fg-a", "plugin-a", false, false, None, Some("vm-1")),
        entry("det-a", "plugin-a", true, false, None, Some("vm-1")),
        entry(
            "scoped-a",
            "plugin-a",
            false,
            true,
            Some("inv-1"),
            Some("vm-1"),
        ),
        entry("det-b", "plugin-b", true, false, None, Some("vm-2")),
    ];

    assert_eq!(
        select_execs_to_close(&entries, &CloseTarget::All),
        vec!["fg-a", "det-a", "scoped-a", "det-b"]
    );
}

#[test]
fn settings_and_config_disable_detectors_match_explicit_false_only() {
    assert!(settings_disables_plugin(r#"{"enabled":false}"#));
    assert!(!settings_disables_plugin(r#"{"enabled":true}"#));
    assert!(!settings_disables_plugin(r#"{}"#));
    assert!(!settings_disables_plugin("null"));

    let before = HashMap::from([
        ("a".into(), serde_json::json!({"enabled": true})),
        ("b".into(), serde_json::json!({"enabled": false})),
    ]);
    let after = HashMap::from([
        ("a".into(), serde_json::json!({"enabled": false})),
        ("b".into(), serde_json::json!({"enabled": false})),
        ("c".into(), serde_json::json!({"enabled": false})),
        ("d".into(), serde_json::json!({"enabled": true})),
    ]);
    assert_eq!(disabled_plugin_ids(&before, &after), vec!["a", "c"]);
}

fn detached_sleep_opts() -> serde_json::Value {
    #[cfg(windows)]
    {
        serde_json::json!({
            "bin": "powershell",
            "args": [
                "-NoProfile",
                "-Command",
                "$null = ([System.Threading.ManualResetEvent]::new($false)).WaitOne()"
            ],
            "detach": true,
        })
    }
    #[cfg(not(windows))]
    {
        serde_json::json!({
            "bin": "sh",
            "args": ["-c", "tail -f /dev/null"],
            "detach": true,
        })
    }
}

fn wait_detached_started(plugin_id: &str, job_id: &str) -> serde_json::Value {
    match super::super::wait_json(plugin_id, job_id) {
        super::super::WaitResult::Completed(raw) => serde_json::from_str(&raw).unwrap(),
        super::super::WaitResult::TimedOut => panic!("detached start timed out"),
    }
}

#[test]
fn detached_exec_close_works_even_after_poll_removes_job_entry() {
    let _guard = TEST_LOCK.lock();
    super::super::EXEC_JOBS.lock().clear();
    clear_detached();
    let plugin = "detached-close-fixture";
    let sandbox = Arc::new(PluginSandbox::unrestricted().with_identity(plugin));
    sandbox.set_vm_instance("vm-close");
    let started: serde_json::Value = serde_json::from_str(&super::super::start_with_host_env(
        plugin,
        &detached_sleep_opts().to_string(),
        &HashMap::new(),
        sandbox,
    ))
    .unwrap();
    let job_id = started["jobId"].as_str().expect("job id");

    let done = wait_detached_started(plugin, job_id);
    assert_eq!(done["code"], 0, "{done}");
    assert!(
        done["pid"].as_u64().is_some(),
        "detached pid must survive poll: {done}"
    );
    assert_eq!(super::super::plugin_job_count(plugin), 0);
    assert_eq!(detached_count(plugin), 1);

    // Foreign plugin cannot close it.
    super::super::close_owned("other-plugin", job_id);
    assert_eq!(detached_count(plugin), 1);

    // Owner plugin closes it even after poll consumed EXEC_JOBS.
    super::super::close_owned(plugin, job_id);
    assert_eq!(detached_count(plugin), 0);
}

#[test]
fn plugin_unload_vm_drop_and_shutdown_close_owned_detached_execs() {
    let _guard = TEST_LOCK.lock();
    super::super::EXEC_JOBS.lock().clear();
    clear_detached();

    let sb_a1 = Arc::new(PluginSandbox::unrestricted().with_identity("plugin-a"));
    sb_a1.set_vm_instance("vm-a1");
    let job_a1: serde_json::Value = serde_json::from_str(&super::super::start_with_host_env(
        "plugin-a",
        &detached_sleep_opts().to_string(),
        &HashMap::new(),
        sb_a1,
    ))
    .unwrap();
    let _ = wait_detached_started("plugin-a", job_a1["jobId"].as_str().unwrap());

    let sb_b = Arc::new(PluginSandbox::unrestricted().with_identity("plugin-b"));
    sb_b.set_vm_instance("vm-b1");
    let job_b: serde_json::Value = serde_json::from_str(&super::super::start_with_host_env(
        "plugin-b",
        &detached_sleep_opts().to_string(),
        &HashMap::new(),
        sb_b,
    ))
    .unwrap();
    let _ = wait_detached_started("plugin-b", job_b["jobId"].as_str().unwrap());

    assert_eq!(detached_count("plugin-a"), 1);
    assert_eq!(detached_count("plugin-b"), 1);

    // Unload/reload plugin-a closes plugin-a only.
    super::super::drop_plugin_jobs("plugin-a");
    assert_eq!(detached_count("plugin-a"), 0);
    assert_eq!(detached_count("plugin-b"), 1);

    // Reloaded plugin-a VM starts a new detached exec; dropping superseded vm-a1 spares vm-a2.
    let sb_a2 = Arc::new(PluginSandbox::unrestricted().with_identity("plugin-a"));
    sb_a2.set_vm_instance("vm-a2");
    let job_a2: serde_json::Value = serde_json::from_str(&super::super::start_with_host_env(
        "plugin-a",
        &detached_sleep_opts().to_string(),
        &HashMap::new(),
        sb_a2,
    ))
    .unwrap();
    let _ = wait_detached_started("plugin-a", job_a2["jobId"].as_str().unwrap());
    super::super::drop_vm_jobs("plugin-a", "vm-a1");
    assert_eq!(detached_count("plugin-a"), 1);

    // Daemon shutdown closes every remaining plugin exec.
    let closed = super::super::shutdown_all();
    assert_eq!(closed, 2);
    assert_eq!(detached_count("plugin-a"), 0);
    assert_eq!(detached_count("plugin-b"), 0);
}

#[test]
fn detached_stdin_parser_accepts_only_null_or_pipe_without_echoing_input() {
    assert_eq!(parse_detached_stdin(None), Ok(DetachedStdinMode::Null));
    assert_eq!(
        parse_detached_stdin(Some("pipe")),
        Ok(DetachedStdinMode::Pipe)
    );
    let opaque = "opaque-stdin-fragment-7c91e3";
    let error = parse_detached_stdin(Some(opaque)).unwrap_err();
    assert!(!error.contains(opaque));
}

#[test]
fn exec_write_never_leaks_opaque_secret_to_logs_or_errors() {
    struct CaptureLogs(Mutex<Vec<String>>);
    impl log::Log for CaptureLogs {
        fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
            true
        }
        fn log(&self, record: &log::Record<'_>) {
            self.0.lock().push(format!("{}", record.args()));
        }
        fn flush(&self) {}
    }
    static CAPTURE_LOGS: LazyLock<CaptureLogs> =
        LazyLock::new(|| CaptureLogs(Mutex::new(Vec::new())));

    let _guard = TEST_LOCK.lock();
    let _ = log::set_logger(&*CAPTURE_LOGS);
    log::set_max_level(log::LevelFilter::Trace);
    CAPTURE_LOGS.0.lock().clear();
    super::super::EXEC_JOBS.lock().clear();
    clear_detached();

    let opaque = "opaque-2fa-secret-9e4b1c7a";
    let plugin = "exec-write-secret-audit";

    let assert_clean = |result: &ExecWriteResult| {
        let json = serde_json::to_string(result).unwrap();
        let debug = format!("{result:?}");
        assert!(!json.contains(opaque), "secret leaked in JSON: {json}");
        assert!(!debug.contains(opaque), "secret leaked in Debug: {debug}");
        if let Some(error) = &result.error {
            assert!(!error.contains(opaque), "secret leaked in error: {error}");
        }
    };

    // 1. NotFound refusal
    let not_found = super::super::write_owned(plugin, "missing-job", opaque, false);
    assert_eq!(not_found.code, Some(ExecWriteErrorCode::NotFound));
    assert_clean(&not_found);

    // 2. DataTooLarge refusal with opaque fragment embedded
    let oversized = format!("{opaque}{}", "x".repeat(MAX_EXEC_WRITE_BYTES));
    let too_large = super::super::write_owned(plugin, "missing-job", &oversized, false);
    assert_eq!(too_large.code, Some(ExecWriteErrorCode::DataTooLarge));
    assert_clean(&too_large);

    // 3. NotPiped refusal on default detached exec (stdin: null)
    let sandbox = Arc::new(PluginSandbox::unrestricted().with_identity(plugin));
    let default_started: serde_json::Value =
        serde_json::from_str(&super::super::start_with_host_env(
            plugin,
            &detached_sleep_opts().to_string(),
            &HashMap::new(),
            sandbox.clone(),
        ))
        .unwrap();
    let default_job = default_started["jobId"].as_str().unwrap();
    let _ = wait_detached_started(plugin, default_job);
    let not_piped = super::super::write_owned(plugin, default_job, opaque, false);
    assert_eq!(not_piped.code, Some(ExecWriteErrorCode::NotPiped));
    assert_clean(&not_piped);
    super::super::close_owned(plugin, default_job);

    // 4. Piped detached exec: success, StdinClosed, foreign NotFound, then ProcessExited/NotFound
    let mut piped_opts = detached_sleep_opts();
    piped_opts["stdin"] = serde_json::json!("pipe");
    let piped_started: serde_json::Value =
        serde_json::from_str(&super::super::start_with_host_env(
            plugin,
            &piped_opts.to_string(),
            &HashMap::new(),
            sandbox,
        ))
        .unwrap();
    let piped_job = piped_started["jobId"].as_str().unwrap();
    let _ = wait_detached_started(plugin, piped_job);

    let foreign = super::super::write_owned("foreign-plugin", piped_job, opaque, false);
    assert_eq!(foreign.code, Some(ExecWriteErrorCode::NotFound));
    assert_clean(&foreign);

    let written = super::super::write_owned(plugin, piped_job, &format!("{opaque}\n"), true);
    assert!(written.ok, "{written:?}");
    assert_eq!(written.bytes_written, Some(opaque.len() + 1));
    assert_clean(&written);

    let closed = super::super::write_owned(plugin, piped_job, opaque, false);
    assert_eq!(closed.code, Some(ExecWriteErrorCode::StdinClosed));
    assert_clean(&closed);

    super::super::drop_plugin_jobs(plugin);
    assert_eq!(detached_count(plugin), 0);

    let captured = CAPTURE_LOGS.0.lock().join("\n");
    assert!(
        !captured.contains(opaque),
        "opaque secret must never appear in any log record"
    );
}
