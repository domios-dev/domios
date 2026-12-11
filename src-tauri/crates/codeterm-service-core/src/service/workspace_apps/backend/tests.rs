use super::*;
use crate::service::workspace_apps::reveal::app_data_dirs_for;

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

#[test]
fn build_backend_command_scrubs_codeterm_control_env_vars() {
    use std::collections::BTreeMap;

    let tmp = tempfile::tempdir().unwrap();
    let host_data_dir = tmp.path().join("host-data");
    let mut env = BTreeMap::new();
    env.insert("APP_MODE".into(), "demo".into());
    let spec = AppBackendSpec {
        command: "node".into(),
        args: vec!["server.mjs".into()],
        cwd: None,
        env,
        mount: "/api".into(),
        health_path: None,
        startup_timeout_ms: None,
    };
    let ctx = BackendLaunchContext {
        app_id: "app_12345678",
        slug: Some("demo-app"),
        app_dir: tmp.path(),
        cwd: tmp.path(),
        data_dir: &host_data_dir,
        app_url: Some("http://127.0.0.1:17685/apps/app_12345678/"),
    };

    let cmd = build_backend_command(&spec, &ctx, 45678);
    let mut removed = Vec::new();
    let mut set_vars = BTreeMap::new();
    for (key, value) in cmd.get_envs() {
        let key_str = key.to_string_lossy().into_owned();
        match value {
            None => removed.push(key_str),
            Some(val) => {
                set_vars.insert(key_str, val.to_string_lossy().into_owned());
            }
        }
    }

    for key in SCRUBBED_CONTROL_ENV_VARS {
        assert!(
            removed.iter().any(|k| k == key),
            "expected control env var '{key}' to be scrubbed via env_remove; removed={removed:?}"
        );
        assert!(
            !set_vars.contains_key(*key),
            "control env var '{key}' must not be set on spawned backend"
        );
    }
    assert!(
        removed.iter().any(|k| k == "CODETERM_DATA_DIR")
            && !set_vars.contains_key("CODETERM_DATA_DIR"),
        "CODETERM_DATA_DIR must remain scrubbed"
    );

    let expected_slug_root = app_data_dirs_for(&host_data_dir, "app_12345678", Some("demo-app"))
        .into_iter()
        .next()
        .expect("primary reveal app data dir");
    let expected_slug_dir =
        codeterm_paths::strip_verbatim_prefix(&expected_slug_root.to_string_lossy());
    assert_eq!(set_vars.get("PORT").map(String::as_str), Some("45678"));
    assert_eq!(
        set_vars.get("DOMIOS_APP_PORT").map(String::as_str),
        Some("45678")
    );
    assert_eq!(
        set_vars.get("DOMIOS_APP_HOST").map(String::as_str),
        Some("127.0.0.1")
    );
    assert_eq!(
        set_vars.get("DOMIOS_APP_ID").map(String::as_str),
        Some("app_12345678")
    );
    assert_eq!(
        set_vars.get("DOMIOS_APP_SLUG").map(String::as_str),
        Some("demo-app")
    );
    assert_eq!(
        set_vars.get("DOMIOS_APP_DATA_DIR").map(String::as_str),
        Some(expected_slug_dir.as_str())
    );
    assert_eq!(set_vars.get("APP_MODE").map(String::as_str), Some("demo"));
    assert_eq!(
        set_vars.get("DOMIOS_APP_URL").map(String::as_str),
        Some("http://127.0.0.1:17685/apps/app_12345678/"),
        "the backend learns its process-facing app URL"
    );

    assert!(!expected_slug_root.exists());
    let created = ensure_app_data_dir(&host_data_dir, "app_12345678", Some("demo-app"))
        .unwrap()
        .expect("created app data dir");
    assert_eq!(created, expected_slug_root);
    assert!(expected_slug_root.is_dir());

    let unsaved_ctx = BackendLaunchContext {
        app_id: "app_12345678",
        slug: None,
        app_dir: tmp.path(),
        cwd: tmp.path(),
        data_dir: &host_data_dir,
        app_url: None,
    };
    let unsaved_cmd = build_backend_command(&spec, &unsaved_ctx, 45678);
    let mut unsaved_set = BTreeMap::new();
    for (key, value) in unsaved_cmd.get_envs() {
        if let Some(val) = value {
            unsaved_set.insert(
                key.to_string_lossy().into_owned(),
                val.to_string_lossy().into_owned(),
            );
        }
    }
    let expected_id_root = app_data_dirs_for(&host_data_dir, "app_12345678", None)
        .into_iter()
        .next()
        .expect("fallback reveal app data dir by app_id");
    let expected_id_dir =
        codeterm_paths::strip_verbatim_prefix(&expected_id_root.to_string_lossy());
    assert_eq!(
        unsaved_set.get("DOMIOS_APP_DATA_DIR").map(String::as_str),
        Some(expected_id_dir.as_str())
    );
    assert!(!unsaved_set.contains_key("CODETERM_DATA_DIR"));
    assert!(!unsaved_set.contains_key("DOMIOS_APP_URL"));

    #[cfg(windows)]
    {
        let verbatim_data_dir = Path::new(r"\\?\C:\custom-domios");
        let verbatim_ctx = BackendLaunchContext {
            app_id: "app_12345678",
            slug: Some("demo-app"),
            app_dir: tmp.path(),
            cwd: tmp.path(),
            data_dir: verbatim_data_dir,
            app_url: None,
        };
        let verbatim_cmd = build_backend_command(&spec, &verbatim_ctx, 45678);
        let verbatim_val = verbatim_cmd
            .get_envs()
            .find(|(k, _)| k.to_string_lossy() == "DOMIOS_APP_DATA_DIR")
            .and_then(|(_, v)| v.map(|val| val.to_string_lossy().into_owned()));
        let expected = verbatim_data_dir.join("apps-data").join("demo-app");
        let expected = codeterm_paths::strip_verbatim_prefix(&expected.to_string_lossy());
        assert_eq!(verbatim_val.as_deref(), Some(expected.as_str()));
    }
}

#[test]
fn resolve_command_path_uses_merged_search_path() {
    let tmp = tempfile::tempdir().unwrap();
    let bin_dir = tmp.path().join("custom-bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    #[cfg(windows)]
    let bin_name = "domios-fake-tool.cmd";
    #[cfg(not(windows))]
    let bin_name = "domios-fake-tool";

    let bin_path = bin_dir.join(bin_name);
    std::fs::write(&bin_path, "echo ok\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let search = std::env::join_paths([&bin_dir]).unwrap();
    let resolved = resolve_command_path("domios-fake-tool", tmp.path(), Some(search.as_os_str()));
    assert_eq!(
        resolved.canonicalize().unwrap(),
        bin_path.canonicalize().unwrap()
    );
}
