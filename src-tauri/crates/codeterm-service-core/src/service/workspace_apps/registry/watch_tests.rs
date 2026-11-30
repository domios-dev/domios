use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::TryRecvError;
use std::sync::Arc;
use std::time::Duration;

use codeterm_storage::{Storage, StorageConfig};
use notify::event::{AccessKind, AccessMode, ModifyKind};
use notify::{Event, EventKind, RecursiveMode};
use parking_lot::Mutex;

use super::watch::{refresh_content_revision, PathWatcher};
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{
    AppBackendSpec, AppScope, LaunchWorkspaceAppRequest, OpenWorkspaceAppRequest,
    SaveWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppSource,
};
use crate::startup::StorageAuthority;

#[derive(Default)]
struct FakeWatcherLog {
    watched: HashMap<PathBuf, RecursiveMode>,
    unwatched: Vec<PathBuf>,
    fail_watch: bool,
}

struct FakePathWatcher {
    log: Arc<Mutex<FakeWatcherLog>>,
}

impl FakePathWatcher {
    fn new(fail_watch: bool) -> (Self, Arc<Mutex<FakeWatcherLog>>) {
        let log = Arc::new(Mutex::new(FakeWatcherLog {
            fail_watch,
            ..FakeWatcherLog::default()
        }));
        (
            Self {
                log: Arc::clone(&log),
            },
            log,
        )
    }
}

impl PathWatcher for FakePathWatcher {
    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
        let mut log = self.log.lock();
        if log.fail_watch {
            return Err(notify::Error::generic("injected watch failure"));
        }
        log.watched.insert(path.to_path_buf(), mode);
        Ok(())
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        let mut log = self.log.lock();
        log.watched.remove(path);
        log.unwatched.push(path.to_path_buf());
        Ok(())
    }
}

fn setup_fixture_with_cwd(cwd: Option<String>) -> (ServiceFixture, String, String) {
    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let work_ws = mux.create_workspace("Work".into(), cwd.clone());
    let tab_id = mux.create_tab(&work_ws.id).expect("work tab");
    if let Some(tab) = mux.get_tab_mut(&tab_id) {
        tab.title = "Agent".into();
        tab.cwd = cwd;
    }
    let fixture = ServiceFixture::new(mux);
    (fixture, work_ws.id, tab_id)
}

fn modify_event(path: PathBuf) -> notify::Result<Event> {
    let mut event = Event::new(EventKind::Modify(ModifyKind::Any));
    event.paths.push(path);
    Ok(event)
}

#[test]
fn burst_of_writes_coalesces_into_one_wake_and_one_revision_bump() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("index.html"), "<h1>v1</h1>").unwrap();
    let (fixture, ws_id, _tab_id) =
        setup_fixture_with_cwd(Some(dir.path().to_string_lossy().into_owned()));
    let registry = fixture.service.workspace_apps();
    let (fake, log) = FakePathWatcher::new(false);
    let (event_state, wake_rx) = registry.install_test_watcher(&fixture.service, Box::new(fake));

    let app = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::General),
                title: Some("Coalesce".into()),
                description: Some("Burst coalescing test".into()),
                icon: Some("code".into()),
                dir: Some(dir.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
            7686,
        )
        .expect("open dir app");
    assert_eq!(app.revision, 1);
    assert!(!log.lock().watched.is_empty());

    let canonical_root = dir.path().canonicalize().unwrap();
    for i in 0..25 {
        event_state.publish(modify_event(canonical_root.join(format!("file_{i}.js"))));
    }

    assert!(wake_rx.try_recv().is_ok());
    assert!(matches!(wake_rx.try_recv(), Err(TryRecvError::Empty)));

    let dirty = event_state.drain_dirty();
    assert_eq!(dirty, vec![(app.app_id.clone(), 1)]);
    assert!(refresh_content_revision(
        &registry.inner,
        &fixture.service.mux,
        &fixture.service.ui,
        &app.app_id,
        1,
    ));

    let rev = registry
        .get_state(&fixture.service, None, &app.app_id)
        .expect("state after refresh")
        .revision;
    assert_eq!(rev, 2);
}

#[test]
fn ignored_dirs_produce_no_wake_while_dot_ancestor_still_wakes() {
    let temp = tempfile::tempdir().unwrap();
    let app_root = temp
        .path()
        .join(".domios")
        .join("runtime")
        .join("apps")
        .join("app_1");
    fs::create_dir_all(app_root.join(".git")).unwrap();
    fs::create_dir_all(app_root.join("node_modules").join("pkg")).unwrap();
    fs::create_dir_all(app_root.join(".cache")).unwrap();
    fs::create_dir_all(app_root.join("src")).unwrap();
    fs::write(app_root.join("index.html"), "<h1>App</h1>").unwrap();

    let (fixture, ws_id, _tab_id) = setup_fixture_with_cwd(None);
    let registry = fixture.service.workspace_apps();
    let (fake, log) = FakePathWatcher::new(false);
    let (event_state, wake_rx) = registry.install_test_watcher(&fixture.service, Box::new(fake));

    let _app = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::General),
                title: Some("Ignore Test".into()),
                description: Some("Ignores .git, node_modules, dot-dirs".into()),
                icon: Some("code".into()),
                dir: Some(app_root.to_string_lossy().into_owned()),
                ..Default::default()
            },
            7686,
        )
        .expect("open dir app");

    let canonical_root = app_root.canonicalize().unwrap();
    {
        let watched = &log.lock().watched;
        assert_eq!(
            watched.get(&canonical_root),
            Some(&RecursiveMode::NonRecursive)
        );
        assert_eq!(
            watched.get(&canonical_root.join("src")),
            Some(&RecursiveMode::Recursive)
        );
        assert!(!watched.contains_key(&canonical_root.join(".git")));
        assert!(!watched.contains_key(&canonical_root.join("node_modules")));
        assert!(!watched.contains_key(&canonical_root.join(".cache")));
    }

    event_state.publish(modify_event(canonical_root.join(".git").join("HEAD")));
    event_state.publish(modify_event(
        canonical_root
            .join("node_modules")
            .join("pkg")
            .join("index.js"),
    ));
    event_state.publish(modify_event(canonical_root.join(".cache").join("tmp.bin")));
    event_state.publish(modify_event(canonical_root.join(store::MANIFEST_FILE)));
    let mut read_access = Event::new(EventKind::Access(AccessKind::Read));
    read_access.paths.push(canonical_root.join("index.html"));
    event_state.publish(Ok(read_access));

    assert!(matches!(wake_rx.try_recv(), Err(TryRecvError::Empty)));
    assert!(event_state.drain_dirty().is_empty());

    event_state.publish(modify_event(canonical_root.join("src").join("app.js")));
    assert!(wake_rx.try_recv().is_ok());

    let mut close_write = Event::new(EventKind::Access(AccessKind::Close(AccessMode::Write)));
    close_write.paths.push(canonical_root.join("index.html"));
    event_state.publish(Ok(close_write));
    assert!(wake_rx.try_recv().is_ok());
}

#[test]
fn close_unregisters_watch_and_ignores_subsequent_events() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("index.html"), "<h1>Close</h1>").unwrap();
    let (fixture, ws_id, _tab_id) = setup_fixture_with_cwd(None);
    let registry = fixture.service.workspace_apps();
    let (fake, log) = FakePathWatcher::new(false);
    let (event_state, wake_rx) = registry.install_test_watcher(&fixture.service, Box::new(fake));

    let app = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::General),
                title: Some("Closable".into()),
                description: Some("Unwatches on close".into()),
                icon: Some("box".into()),
                dir: Some(dir.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
            7686,
        )
        .expect("open app");
    let canonical_root = dir.path().canonicalize().unwrap();
    assert!(log.lock().watched.contains_key(&canonical_root));

    registry
        .close(&fixture.service, None, &app.app_id)
        .expect("close app");
    assert!(log.lock().watched.is_empty());
    assert!(log.lock().unwatched.contains(&canonical_root));

    event_state.publish(modify_event(canonical_root.join("index.html")));
    assert!(matches!(wake_rx.try_recv(), Err(TryRecvError::Empty)));
}

#[test]
fn url_source_watches_only_when_watch_path_is_declared_and_persists_on_save() {
    let workspace = tempfile::tempdir().unwrap();
    let watch_dir = workspace.path().join("frontend");
    fs::create_dir_all(&watch_dir).unwrap();
    let (fixture, ws_id, tab_id) =
        setup_fixture_with_cwd(Some(workspace.path().to_string_lossy().into_owned()));
    let registry = fixture.service.workspace_apps();
    let (fake, log) = FakePathWatcher::new(false);
    let (event_state, wake_rx) = registry.install_test_watcher(&fixture.service, Box::new(fake));

    let plain_url = registry
        .open(
            &fixture.service,
            Some(&tab_id),
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_id.clone(),
                }),
                title: Some("Vite Plain".into()),
                description: Some("Unwatched URL app".into()),
                icon: Some("globe".into()),
                url: Some("http://127.0.0.1:5173".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open url app without watch_path");
    assert!(log.lock().watched.is_empty());
    assert!(matches!(
        plain_url.source,
        WorkspaceAppSource::Url {
            watch_path: None,
            ..
        }
    ));

    let watched_url = registry
        .open(
            &fixture.service,
            Some(&tab_id),
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_id.clone(),
                }),
                title: Some("Vite Watched".into()),
                description: Some("Watched URL app".into()),
                icon: Some("globe".into()),
                url: Some("http://127.0.0.1:5174".into()),
                watch_path: Some("frontend".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open url app with relative watch_path");
    let canonical_watch = watch_dir.canonicalize().unwrap();
    assert!(log.lock().watched.contains_key(&canonical_watch));
    assert!(matches!(
        watched_url.source,
        WorkspaceAppSource::Url {
            watch_path: Some(_),
            ..
        }
    ));

    event_state.publish(modify_event(canonical_watch.join("App.tsx")));
    assert!(wake_rx.try_recv().is_ok());
    assert_eq!(
        event_state.drain_dirty(),
        vec![(watched_url.app_id.clone(), 1)]
    );

    let saved = registry
        .save(
            &fixture.service,
            Some(&tab_id),
            &watched_url.app_id,
            SaveWorkspaceAppRequest {
                slug: "vite-watched".into(),
                title: None,
                description: None,
                icon: None,
                open_handles: None,
                bundled_by_team: None,
                backend: None,
                watch_path: None,
            },
        )
        .expect("save watched url app");
    assert!(matches!(
        saved.saved_app.source,
        WorkspaceAppSource::Url {
            watch_path: Some(_),
            ..
        }
    ));
    let on_disk = store::load_saved_app_by_slug(
        &fixture.service.agent_pad_data_dir,
        "vite-watched",
        Some(&ws_id),
    )
    .expect("load saved url app");
    assert_eq!(on_disk.source, saved.saved_app.source);

    registry
        .close(&fixture.service, Some(&tab_id), &watched_url.app_id)
        .expect("close before launch");
    assert!(log.lock().watched.is_empty());

    let relaunched = registry
        .launch(
            &fixture.service,
            Some(&tab_id),
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_id.clone(),
                }),
                slug: "vite-watched".into(),
            },
            7686,
        )
        .expect("relaunch saved url app");
    assert_eq!(relaunched.source, saved.saved_app.source);
    assert!(log.lock().watched.contains_key(&canonical_watch));

    let save_with_watch = registry
        .save(
            &fixture.service,
            Some(&tab_id),
            &plain_url.app_id,
            SaveWorkspaceAppRequest {
                slug: "vite-plain".into(),
                title: None,
                description: None,
                icon: None,
                open_handles: None,
                bundled_by_team: None,
                backend: None,
                watch_path: Some("frontend".into()),
            },
        )
        .expect("save plain url app adding watch_path");
    assert!(matches!(
        save_with_watch.instance.source,
        WorkspaceAppSource::Url {
            watch_path: Some(_),
            ..
        }
    ));

    let dir_err = registry.open(
        &fixture.service,
        Some(&tab_id),
        OpenWorkspaceAppRequest {
            workspace_id: Some(ws_id),
            scope: Some(AppScope::Tab {
                tab_id: tab_id.clone(),
            }),
            title: Some("Bad Watch".into()),
            description: Some("Dir with watch_path".into()),
            icon: Some("box".into()),
            dir: Some(watch_dir.to_string_lossy().into_owned()),
            watch_path: Some("frontend".into()),
            ..Default::default()
        },
        7686,
    );
    assert!(matches!(dir_err, Err(WorkspaceAppError::BadRequest(_))));
}

#[test]
fn watch_failure_degrades_gracefully_and_manual_reload_still_works() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("index.html"), "<h1>Fallback</h1>").unwrap();
    let (fixture, ws_id, _tab_id) = setup_fixture_with_cwd(None);
    let registry = fixture.service.workspace_apps();
    let (fake, _log) = FakePathWatcher::new(true);
    let (_event_state, _wake_rx) = registry.install_test_watcher(&fixture.service, Box::new(fake));

    let app = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::General),
                title: Some("Fallback".into()),
                description: Some("Manual reload works when watch fails".into()),
                icon: Some("box".into()),
                dir: Some(dir.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
            7686,
        )
        .expect("open succeeds even when watch fails");
    let reloaded = registry
        .reload(&fixture.service, None, &app.app_id)
        .expect("manual reload succeeds");
    assert_eq!(reloaded.revision, 2);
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

fn write_health_server(dir: &Path, script_name: &str) {
    if script_name.ends_with(".mjs") {
        let script = r#"import http from "node:http";
const port = Number(process.env.DOMIOS_APP_PORT || process.env.PORT);
const host = process.env.DOMIOS_APP_HOST || "127.0.0.1";
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, pid: process.pid }));
});
server.listen(port, host);
"#;
        fs::write(dir.join(script_name), script).unwrap();
    } else {
        let script = r#"import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer
port = int(os.environ.get("DOMIOS_APP_PORT") or os.environ["PORT"])
host = os.environ.get("DOMIOS_APP_HOST", "127.0.0.1")
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"ok": True, "pid": os.getpid()}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
HTTPServer((host, port), H).serve_forever()
"#;
        fs::write(dir.join(script_name), script).unwrap();
    }
}

#[test]
fn file_change_refresh_preserves_managed_backend_while_reload_restarts_it() {
    let Some((runtime, script_name)) = detect_script_runtime() else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("index.html"), "<h1>With Backend</h1>").unwrap();
    write_health_server(dir.path(), script_name);

    let (fixture, ws_id, _tab_id) = setup_fixture_with_cwd(None);
    let registry = fixture.service.workspace_apps();
    let (fake, _log) = FakePathWatcher::new(false);
    let (event_state, refreshed_rx) =
        registry.install_live_test_watcher(&fixture.service, Box::new(fake));

    let app = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::General),
                title: Some("Backend Live".into()),
                description: Some("Dir + managed backend live refresh".into()),
                icon: Some("cpu".into()),
                dir: Some(dir.path().to_string_lossy().into_owned()),
                backend: Some(AppBackendSpec {
                    command: runtime.into(),
                    args: vec![script_name.into()],
                    cwd: None,
                    env: BTreeMap::new(),
                    mount: "/api".into(),
                    health_path: Some("/api/health".into()),
                    startup_timeout_ms: Some(10_000),
                }),
                ..Default::default()
            },
            7686,
        )
        .expect("open dir app with backend");

    registry
        .update_state(
            &fixture.service,
            None,
            &app.app_id,
            Some(serde_json::json!({ "counter": 7 })),
        )
        .expect("set state");

    let backend_before = {
        let guard = registry.inner.lock();
        Arc::clone(
            guard
                .active
                .get(&app.app_id)
                .and_then(|e| e.backend.as_ref())
                .expect("running backend"),
        )
    };
    let port_before = backend_before.runtime_info().port;

    let canonical_root = dir.path().canonicalize().unwrap();
    event_state.publish(modify_event(canonical_root.join("index.html")));

    let refreshed_id = refreshed_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("watcher refreshes app revision");
    assert_eq!(refreshed_id, app.app_id);

    let recorded = fixture.ui.0.lock().clone();
    let updated = recorded
        .iter()
        .rev()
        .find_map(|(ev, payload)| {
            (ev == "workspace-app-updated"
                && payload.get("app_id").and_then(|v| v.as_str()) == Some(app.app_id.as_str()))
            .then_some(payload)
        })
        .expect("workspace-app-updated emitted");
    assert_eq!(updated["revision"], 2);
    assert_eq!(
        updated["instance"]["state"],
        serde_json::json!({ "counter": 7 })
    );

    let backend_after_watch = {
        let guard = registry.inner.lock();
        Arc::clone(
            guard
                .active
                .get(&app.app_id)
                .and_then(|e| e.backend.as_ref())
                .expect("backend still running"),
        )
    };
    assert!(Arc::ptr_eq(&backend_before, &backend_after_watch));
    assert_eq!(backend_after_watch.runtime_info().port, port_before);

    let reloaded = registry
        .reload(&fixture.service, None, &app.app_id)
        .expect("manual reload restarts backend");
    assert_eq!(reloaded.revision, 3);
    let backend_after_reload = {
        let guard = registry.inner.lock();
        Arc::clone(
            guard
                .active
                .get(&app.app_id)
                .and_then(|e| e.backend.as_ref())
                .expect("restarted backend"),
        )
    };
    assert!(!Arc::ptr_eq(&backend_before, &backend_after_reload));

    let _ = registry.close(&fixture.service, None, &app.app_id);
}

#[test]
fn restored_dir_app_is_watched_and_bumps_revision_on_change() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");
    let app_dir = tmp.path().join("app");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("index.html"), "<h1>Restored</h1>").unwrap();

    crate::storage::test_support::seed_empty_root(&storage_root);
    let storage =
        Storage::open(&storage_root, StorageConfig::default()).expect("open test storage");

    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let ws = mux.create_workspace("Work".into(), Some(app_dir.to_string_lossy().into_owned()));
    let snapshot_mux = MultiplexerState::from_session_snapshot(&mux.to_session_snapshot());

    let fixture1 = ServiceFixture::new_at(mux, &data_dir);
    let _ = fixture1
        .service
        .set_ext(StorageAuthority::Ready(storage.clone()));
    let opened = fixture1
        .service
        .workspace_apps()
        .open(
            &fixture1.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws.id),
                scope: Some(AppScope::General),
                title: Some("Restored Live".into()),
                description: Some("Restored dir app stays watched".into()),
                icon: Some("code".into()),
                dir: Some(app_dir.to_string_lossy().into_owned()),
                ..Default::default()
            },
            7686,
        )
        .expect("open dir app");

    let deadline = Duration::from_secs(5);
    storage.desk().flush().wait(deadline).unwrap();
    storage.shutdown().wait(deadline).unwrap();
    drop(storage);
    drop(fixture1);

    let storage2 =
        Storage::open(&storage_root, StorageConfig::default()).expect("reopen test storage");
    let fixture2 = ServiceFixture::new_at(snapshot_mux, &data_dir);
    let _ = fixture2
        .service
        .set_ext(StorageAuthority::Ready(storage2.clone()));
    let registry2 = fixture2.service.workspace_apps();
    let (fake, log) = FakePathWatcher::new(false);
    let (event_state, wake_rx) = registry2.install_test_watcher(&fixture2.service, Box::new(fake));

    let restored_count = registry2.restore_from_storage(&fixture2.service);
    assert_eq!(restored_count, 1);

    let canonical_root = app_dir.canonicalize().unwrap();
    assert!(log.lock().watched.contains_key(&canonical_root));

    event_state.publish(modify_event(canonical_root.join("index.html")));
    assert!(wake_rx.try_recv().is_ok());
    assert_eq!(event_state.drain_dirty(), vec![(opened.app_id.clone(), 1)]);
    assert!(refresh_content_revision(
        &registry2.inner,
        &fixture2.service.mux,
        &fixture2.service.ui,
        &opened.app_id,
        1,
    ));
    let rev = registry2
        .get_state(&fixture2.service, None, &opened.app_id)
        .expect("restored app state")
        .revision;
    assert_eq!(rev, 2);

    storage2.shutdown().wait(deadline).unwrap();
}

#[test]
fn save_ephemeral_app_unregisters_old_watch_before_cleanup_and_bumps_revision_once() {
    let (fixture, _ws_id, tab_id) = setup_fixture_with_cwd(None);
    let registry = fixture.service.workspace_apps();
    let (fake, log) = FakePathWatcher::new(false);
    let (event_state, refreshed_rx) =
        registry.install_live_test_watcher(&fixture.service, Box::new(fake));

    let opened = registry
        .open(
            &fixture.service,
            Some(&tab_id),
            OpenWorkspaceAppRequest {
                title: Some("Original".into()),
                description: Some("Ephemeral app before save".into()),
                icon: Some("box".into()),
                html: Some("<h1>V1</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open ephemeral app");
    assert_eq!(opened.revision, 1);

    let ephemeral_dir = match &opened.source {
        WorkspaceAppSource::Dir { path, .. } => PathBuf::from(path).canonicalize().unwrap(),
        other => panic!("expected Dir source, got {other:?}"),
    };
    assert!(log.lock().watched.contains_key(&ephemeral_dir));

    let saved = registry
        .save(
            &fixture.service,
            Some(&tab_id),
            &opened.app_id,
            SaveWorkspaceAppRequest {
                slug: "saved-once".into(),
                title: Some("Saved Once".into()),
                description: None,
                icon: None,
                open_handles: None,
                bundled_by_team: None,
                backend: None,
                watch_path: None,
            },
        )
        .expect("save ephemeral app");
    assert_eq!(saved.instance.revision, 2);
    assert!(!ephemeral_dir.exists());

    let saved_dir = match &saved.instance.source {
        WorkspaceAppSource::Dir { path, .. } => PathBuf::from(path).canonicalize().unwrap(),
        other => panic!("expected saved Dir source, got {other:?}"),
    };
    {
        let log = log.lock();
        assert!(log.unwatched.contains(&ephemeral_dir));
        assert!(!log.watched.contains_key(&ephemeral_dir));
        assert!(log.watched.contains_key(&saved_dir));
    }

    let update_revisions: Vec<u64> = fixture
        .ui
        .0
        .lock()
        .iter()
        .filter_map(|(ev, payload)| {
            (ev == "workspace-app-updated"
                && payload.get("app_id").and_then(|v| v.as_str()) == Some(opened.app_id.as_str()))
            .then(|| payload.get("revision").and_then(|v| v.as_u64()))
            .flatten()
        })
        .collect();
    assert_eq!(update_revisions, vec![2]);

    // A stale in-flight event carrying the pre-save watch generation must not bump revision.
    assert!(!refresh_content_revision(
        &registry.inner,
        &fixture.service.mux,
        &fixture.service.ui,
        &opened.app_id,
        1,
    ));
    let after_stale = registry
        .get_state(&fixture.service, Some(&tab_id), &opened.app_id)
        .expect("state after stale event");
    assert_eq!(after_stale.revision, 2);

    // Subsequent edits inside the new saved directory continue to live-refresh once.
    event_state.publish(modify_event(saved_dir.join("index.html")));
    let refreshed_id = refreshed_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("watcher refreshes saved app on subsequent edit");
    assert_eq!(refreshed_id, opened.app_id);
    let after_edit = registry
        .get_state(&fixture.service, Some(&tab_id), &opened.app_id)
        .expect("state after real edit");
    assert_eq!(after_edit.revision, 3);
}
