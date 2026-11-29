use std::collections::BTreeMap;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use super::app_server::matches_backend_mount;
use super::backend::is_http_2xx_or_3xx;
use super::store;
use super::types::{
    AppBackendSpec, AppBackendStatus, AppScope, LaunchWorkspaceAppRequest, ListAppsFilter,
    OpenWorkspaceAppRequest, SaveWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppSource,
};
use super::validation::{resolve_backend_cwd, validate_backend_spec};
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

fn base_spec() -> AppBackendSpec {
    AppBackendSpec {
        command: "node".into(),
        args: vec!["server.mjs".into()],
        cwd: None,
        env: BTreeMap::new(),
        mount: "/api".into(),
        health_path: Some("/api/health".into()),
        startup_timeout_ms: Some(5_000),
    }
}

fn fixture_with_tab() -> (ServiceFixture, String, String) {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Main".into(), None);
    let tab = mux.create_tab(&ws.id).expect("tab");
    if let Some(t) = mux.get_tab_mut(&tab) {
        t.title = "Worker".into();
    }
    let fixture = ServiceFixture::new(mux);
    (fixture, ws.id, tab)
}

fn detect_script_runtime() -> Option<(&'static str, &'static str)> {
    if which::which("node").is_ok() {
        return Some(("node", "server.mjs"));
    }
    if which::which("python3").is_ok() {
        return Some(("python3", "server.py"));
    }
    if which::which("python").is_ok() {
        return Some(("python", "server.py"));
    }
    None
}

fn write_test_server(dir: &std::path::Path, script_name: &str) {
    if script_name.ends_with(".mjs") {
        let script = r#"import http from "node:http";
const port = Number(process.env.DOMIOS_APP_PORT || process.env.PORT);
const host = process.env.DOMIOS_APP_HOST || "127.0.0.1";
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${host}:${port}`);
  if (url.pathname === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === "/api/ping") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({
      pong: true,
      query: url.searchParams.get("x"),
      appId: process.env.DOMIOS_APP_ID,
      slug: process.env.DOMIOS_APP_SLUG || null,
      custom: process.env.APP_CUSTOM_FLAG || null,
    }));
  }
  if (url.pathname === "/api/echo" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ echoed: Buffer.concat(chunks).toString("utf8") }));
    });
    return;
  }
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end("<!doctype html><html><head><title>Pure Backend</title></head><body>Hi</body></html>");
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(port, host, () => {
  console.log(`TEST_BACKEND_READY port=${port} id=${process.env.DOMIOS_APP_ID}`);
});
"#;
        fs::write(dir.join(script_name), script).expect("write node server");
    } else {
        let script = r#"import json, os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

port = int(os.environ.get("DOMIOS_APP_PORT") or os.environ["PORT"])
host = os.environ.get("DOMIOS_APP_HOST", "127.0.0.1")

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            body = json.dumps({"ok": True}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/api/ping":
            qs = parse_qs(parsed.query)
            body = json.dumps({
                "pong": True,
                "query": qs.get("x", [None])[0],
                "appId": os.environ.get("DOMIOS_APP_ID"),
                "slug": os.environ.get("DOMIOS_APP_SLUG"),
                "custom": os.environ.get("APP_CUSTOM_FLAG"),
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/":
            body = b"<!doctype html><html><head><title>Pure Backend</title></head><body>Hi</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()
    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/echo":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            body = json.dumps({"echoed": raw}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

srv = HTTPServer((host, port), H)
print(f"TEST_BACKEND_READY port={port} id={os.environ.get('DOMIOS_APP_ID')}", flush=True)
srv.serve_forever()
"#;
        fs::write(dir.join(script_name), script).expect("write python server");
    }
}

#[test]
fn backend_spec_validation_enforces_security_and_bounds() {
    let valid = validate_backend_spec(&base_spec()).expect("valid spec");
    assert_eq!(valid.mount, "/api");

    let mut empty_cmd = base_spec();
    empty_cmd.command = "   ".into();
    assert!(matches!(
        validate_backend_spec(&empty_cmd),
        Err(WorkspaceAppError::BadRequest(_))
    ));

    let mut nul_cmd = base_spec();
    nul_cmd.command = "node\0evil".into();
    assert!(validate_backend_spec(&nul_cmd).is_err());

    let mut too_many_args = base_spec();
    too_many_args.args = vec!["a".into(); 65];
    assert!(validate_backend_spec(&too_many_args).is_err());

    for bad_mount in [
        "",
        "/",
        "api",
        "/api/../secret",
        "/api?x=1",
        "/api#frag",
        "/api space",
        "//double",
        &format!("/{}", "a".repeat(65)),
    ] {
        let mut s = base_spec();
        s.mount = bad_mount.into();
        assert!(
            validate_backend_spec(&s).is_err(),
            "expected mount '{bad_mount}' to be rejected"
        );
    }

    for bad_health in ["", "health", "/api/../health", "/api health", "/api\n"] {
        let mut s = base_spec();
        s.health_path = Some(bad_health.into());
        assert!(
            validate_backend_spec(&s).is_err(),
            "expected health_path '{bad_health}' to be rejected"
        );
    }

    for bad_timeout in [0, 30_001] {
        let mut s = base_spec();
        s.startup_timeout_ms = Some(bad_timeout);
        assert!(validate_backend_spec(&s).is_err());
    }

    for forbidden_var in [
        "LD_PRELOAD",
        "ld_preload",
        "LD_LIBRARY_PATH",
        "DYLD_INSERT_LIBRARIES",
        "DYLD_LIBRARY_PATH",
        "NODE_OPTIONS",
        "PYTHONSTARTUP",
        "PYTHONPATH",
        "PATH",
    ] {
        let mut s = base_spec();
        s.env.insert(forbidden_var.into(), "/tmp/evil".into());
        assert!(
            validate_backend_spec(&s).is_err(),
            "expected env var '{forbidden_var}' to be rejected"
        );
    }

    let mut bad_key = base_spec();
    bad_key.env.insert("1BAD-KEY".into(), "ok".into());
    assert!(validate_backend_spec(&bad_key).is_err());

    let mut dotdot_cwd = base_spec();
    dotdot_cwd.cwd = Some("../escape".into());
    assert!(validate_backend_spec(&dotdot_cwd).is_err());

    let temp = tempfile::tempdir().unwrap();
    let app_dir = temp.path().join("app");
    let sub = app_dir.join("server");
    fs::create_dir_all(&sub).unwrap();
    assert!(resolve_backend_cwd(Some("server"), Some(&app_dir), None).is_ok());
    assert!(resolve_backend_cwd(Some("../outside"), Some(&app_dir), None).is_err());
}

#[test]
fn mount_matching_and_http_probe_parser_behave_precisely() {
    assert!(matches_backend_mount("api", "/api"));
    assert!(matches_backend_mount("api/ping", "/api"));
    assert!(matches_backend_mount("/api/v1/stats", "/api"));
    assert!(!matches_backend_mount("apricot.js", "/api"));
    assert!(!matches_backend_mount("api-client.js", "/api"));
    assert!(!matches_backend_mount("index.html", "/api"));

    assert!(is_http_2xx_or_3xx(
        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n"
    ));
    assert!(is_http_2xx_or_3xx(b"HTTP/1.0 302 Found\r\n"));
    assert!(!is_http_2xx_or_3xx(
        b"HTTP/1.1 500 Internal Server Error\r\n"
    ));
    assert!(!is_http_2xx_or_3xx(b"NOT_HTTP 200 OK\r\n"));
}

#[tokio::test]
async fn managed_backend_lifecycle_proxy_reload_save_launch_and_teardown() {
    let Some((runtime_cmd, script_name)) = detect_script_runtime() else {
        return;
    };

    let (fixture, ws_id, tab_id) = fixture_with_tab();
    let apps = fixture.service.workspace_apps();
    let temp = tempfile::tempdir().unwrap();
    let app_dir = temp.path().join("pc-mon");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(
        app_dir.join("index.html"),
        "<!doctype html><html><head><title>Mon</title></head><body>Static UI</body></html>",
    )
    .unwrap();
    write_test_server(&app_dir, script_name);

    let mut env = BTreeMap::new();
    env.insert("APP_CUSTOM_FLAG".into(), "enabled".into());
    let spec = AppBackendSpec {
        command: runtime_cmd.into(),
        args: vec![script_name.into()],
        cwd: None,
        env,
        mount: "/api".into(),
        health_path: Some("/api/health".into()),
        startup_timeout_ms: Some(10_000),
    };

    let svc = fixture.service.clone();
    let app_dir_str = app_dir.to_string_lossy().to_string();
    let ws_clone = ws_id.clone();
    let spec_clone = spec.clone();
    let opened = tokio::task::spawn_blocking(move || {
        svc.workspace_apps().open(
            &svc,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_clone),
                scope: Some(AppScope::General),
                title: Some("PC Monitor".into()),
                description: Some("Live system telemetry".into()),
                icon: Some("monitor".into()),
                dir: Some(app_dir_str),
                backend: Some(spec_clone),
                ..Default::default()
            },
            7686,
        )
    })
    .await
    .unwrap()
    .expect("open app with managed backend");

    let runtime = opened.backend_runtime.clone().expect("backend_runtime");
    assert_eq!(runtime.status, AppBackendStatus::Running);
    let initial_port = runtime.port.expect("allocated backend port");

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let html_resp = client.get(&opened.serve_url).send().await.unwrap();
    assert_eq!(html_resp.status(), 200);
    let html = html_resp.text().await.unwrap();
    assert!(html.contains("/__domios/bridge.js"));
    assert!(html.contains("Static UI"));

    let base_app_url = opened
        .serve_url
        .trim_end_matches("index.html")
        .trim_end_matches('/');
    let ping_resp = client
        .get(format!("{base_app_url}/api/ping?x=hello"))
        .send()
        .await
        .unwrap();
    assert_eq!(ping_resp.status(), 200);
    let ping_json: serde_json::Value = ping_resp.json().await.unwrap();
    assert_eq!(ping_json["pong"], true);
    assert_eq!(ping_json["query"], "hello");
    assert_eq!(ping_json["appId"], opened.app_id);
    assert_eq!(ping_json["custom"], "enabled");

    let echo_resp = client
        .post(format!("{base_app_url}/api/echo"))
        .header("content-type", "text/plain")
        .body("payload-42")
        .send()
        .await
        .unwrap();
    assert_eq!(echo_resp.status(), 200);
    let echo_json: serde_json::Value = echo_resp.json().await.unwrap();
    assert_eq!(echo_json["echoed"], "payload-42");

    let logs = apps.backend_logs(&opened.app_id, 50).expect("backend logs");
    assert!(
        logs.iter().any(|line| line.contains("TEST_BACKEND_READY")),
        "expected startup log line, got: {logs:?}"
    );

    let svc_reload = fixture.service.clone();
    let app_id_reload = opened.app_id.clone();
    let reloaded = tokio::task::spawn_blocking(move || {
        svc_reload
            .workspace_apps()
            .reload(&svc_reload, None, &app_id_reload)
    })
    .await
    .unwrap()
    .expect("reload restarts managed backend");
    assert_eq!(reloaded.revision, 2);
    let reloaded_port = reloaded
        .backend_runtime
        .as_ref()
        .and_then(|r| r.port)
        .expect("reloaded port");
    assert!(
        TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], initial_port)),
            Duration::from_millis(150),
        )
        .is_err(),
        "old backend port {initial_port} should be closed after reload"
    );

    let saved = apps
        .save(
            &fixture.service,
            None,
            &opened.app_id,
            SaveWorkspaceAppRequest {
                slug: "pc-monitor".into(),
                title: None,
                description: None,
                icon: None,
                open_handles: None,
                bundled_by_team: None,
                backend: None,
            },
        )
        .expect("save app with backend");
    assert_eq!(saved.saved_app.backend.as_ref(), Some(&spec));
    let saved_dir =
        store::global_saved_app_dir(&fixture.service.agent_pad_data_dir, "pc-monitor").unwrap();
    assert!(saved_dir.join(script_name).is_file());
    assert!(saved_dir.join("domios-app.json").is_file());

    let svc_close = fixture.service.clone();
    let app_id_close = opened.app_id.clone();
    tokio::task::spawn_blocking(move || {
        svc_close
            .workspace_apps()
            .close(&svc_close, None, &app_id_close)
    })
    .await
    .unwrap()
    .expect("close app");

    assert!(
        TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], reloaded_port)),
            Duration::from_millis(150),
        )
        .is_err(),
        "backend port {reloaded_port} should stop accepting connections after close()"
    );

    let svc_launch = fixture.service.clone();
    let ws_launch = ws_id.clone();
    let launched = tokio::task::spawn_blocking(move || {
        svc_launch.workspace_apps().launch(
            &svc_launch,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_launch),
                scope: Some(AppScope::General),
                slug: "pc-monitor".into(),
            },
            7686,
        )
    })
    .await
    .unwrap()
    .expect("launch restores and starts managed backend");
    let launch_port = launched
        .backend_runtime
        .as_ref()
        .and_then(|r| r.port)
        .expect("launched port");
    let launch_base = launched
        .serve_url
        .trim_end_matches("index.html")
        .trim_end_matches('/');
    let launch_ping: serde_json::Value = client
        .get(format!("{launch_base}/api/ping?x=saved"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(launch_ping["slug"], "pc-monitor");
    assert_eq!(launch_ping["query"], "saved");

    let svc_close2 = fixture.service.clone();
    let launched_id = launched.app_id.clone();
    tokio::task::spawn_blocking(move || {
        svc_close2
            .workspace_apps()
            .close(&svc_close2, None, &launched_id)
    })
    .await
    .unwrap()
    .expect("close launched app");
    assert!(TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], launch_port)),
        Duration::from_millis(150),
    )
    .is_err());

    let pure_dir = temp.path().join("pure-backend");
    fs::create_dir_all(&pure_dir).unwrap();
    write_test_server(&pure_dir, script_name);
    let pure_spec = AppBackendSpec {
        command: runtime_cmd.into(),
        args: vec![script_name.into()],
        cwd: Some(pure_dir.to_string_lossy().to_string()),
        env: BTreeMap::new(),
        mount: "/api".into(),
        health_path: Some("/api/health".into()),
        startup_timeout_ms: Some(10_000),
    };
    let svc_pure = fixture.service.clone();
    let pure_app = tokio::task::spawn_blocking(move || {
        svc_pure.workspace_apps().open(
            &svc_pure,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::Tab { tab_id }),
                title: Some("Pure Backend".into()),
                description: Some("Backend serves HTML and API".into()),
                icon: Some("cpu".into()),
                backend: Some(pure_spec),
                ..Default::default()
            },
            7686,
        )
    })
    .await
    .unwrap()
    .expect("open pure backend app");
    assert_eq!(pure_app.source, WorkspaceAppSource::Backend);
    let pure_html = client
        .get(&pure_app.serve_url)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(pure_html.contains("/__domios/bridge.js"));
    assert!(pure_html.contains("Pure Backend"));
    let svc_close3 = fixture.service.clone();
    let pure_id = pure_app.app_id.clone();
    tokio::task::spawn_blocking(move || {
        svc_close3
            .workspace_apps()
            .close(&svc_close3, None, &pure_id)
    })
    .await
    .unwrap()
    .expect("close pure app");
}

#[tokio::test]
async fn failing_backend_returns_stderr_and_leaves_no_ghost_app() {
    let Some((runtime_cmd, script_name)) = detect_script_runtime() else {
        return;
    };
    let (fixture, ws_id, _) = fixture_with_tab();
    let temp = tempfile::tempdir().unwrap();
    let crash_args = if script_name.ends_with(".mjs") {
        vec![
            "-e".into(),
            "console.error('FATAL_BOOT_BOOM'); process.exit(7);".into(),
        ]
    } else {
        vec![
            "-c".into(),
            "import sys; sys.stderr.write('FATAL_BOOT_BOOM\\n'); sys.exit(7)".into(),
        ]
    };
    let spec = AppBackendSpec {
        command: runtime_cmd.into(),
        args: crash_args,
        cwd: Some(temp.path().to_string_lossy().to_string()),
        env: BTreeMap::new(),
        mount: "/api".into(),
        health_path: None,
        startup_timeout_ms: Some(5_000),
    };
    let svc = fixture.service.clone();
    let result = tokio::task::spawn_blocking(move || {
        svc.workspace_apps().open(
            &svc,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::General),
                title: Some("Crasher".into()),
                description: Some("Should fail cleanly".into()),
                icon: Some("zap".into()),
                backend: Some(spec),
                ..Default::default()
            },
            7686,
        )
    })
    .await
    .unwrap();

    match result {
        Err(WorkspaceAppError::BackendStartFailed(msg)) => {
            assert!(
                msg.contains("FATAL_BOOT_BOOM"),
                "missing stderr tail: {msg}"
            );
            assert!(msg.contains('7'), "missing exit code: {msg}");
        }
        other => panic!("expected BackendStartFailed, got {other:?}"),
    }

    let snap = fixture
        .service
        .workspace_apps()
        .list(&fixture.service, &ListAppsFilter::default())
        .unwrap();
    assert!(
        snap.active.is_empty(),
        "failed backend must not leave ghost app"
    );
}
