use std::collections::BTreeMap;
use std::fs;
use std::sync::mpsc;
use std::time::Duration;

use codeterm_types::team::Team;

use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{
    AppBackendSpec, AppBackendStatus, AppScope, InstallWorkspaceAppRequest, ListAppsFilter,
    OpenWorkspaceAppRequest, WorkspaceAppError,
};

fn setup_team_fixture() -> (ServiceFixture, String, String, String) {
    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let work_ws = mux.create_workspace("Work".into(), None);
    let tab_id = mux.create_tab(&work_ws.id).expect("work tab");
    let team = Team::new(&work_ws.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    if let Some(tab) = mux.get_tab_mut(&tab_id) {
        tab.title = "Lead".into();
        tab.team_id = Some(team_id.clone());
    }
    let fixture = ServiceFixture::new(mux);
    (fixture, work_ws.id, team_id, tab_id)
}

#[test]
fn staged_open_cannot_publish_after_team_removal() {
    let (fixture, workspace_id, team_id, _) = setup_team_fixture();
    let svc = &fixture.service;
    let registry = svc.workspace_apps();
    let mut staged = registry
        .open(
            svc,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::General),
                workspace_id: Some(workspace_id.clone()),
                title: Some("Draft".into()),
                description: Some("Draft app".into()),
                icon: Some("box".into()),
                html: Some("<h1>Draft</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap();
    staged.app_id = "app_staged".into();
    staged.scope = AppScope::Team {
        team_id: team_id.clone(),
    };
    staged.workspace_id = workspace_id;
    let team_ids = vec![team_id.clone()];
    let identities = super::super::scope::capture_app_team_identities(svc, &team_ids).unwrap();
    let paths = super::super::paths::AppsPaths::from_service(svc);
    svc.mux.write().remove_team(&team_id).unwrap();
    let result = registry.publish_open_instance(
        svc,
        super::lifecycle::OpenInstancePublication {
            caller_tab_id: None,
            requested_workspace_id: None,
            identities: &identities,
            team_ids: &team_ids,
            instance: &staged,
            apps_root: paths.root(),
            ephemeral_dir: None,
            managed_backend: None,
            backend_base_dir: None,
        },
    );
    assert!(matches!(result, Err(WorkspaceAppError::NotFound(_))));
    assert!(!registry.inner.lock().active.contains_key("app_staged"));
}

#[test]
fn staged_launch_cannot_publish_after_team_removal() {
    let (fixture, workspace_id, team_id, _) = setup_team_fixture();
    let svc = &fixture.service;
    let registry = svc.workspace_apps();
    let mut staged = registry
        .open(
            svc,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::General),
                workspace_id: Some(workspace_id.clone()),
                title: Some("Draft".into()),
                description: Some("Draft app".into()),
                icon: Some("box".into()),
                html: Some("<h1>Draft</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap();
    staged.app_id = "app_staged_launch".into();
    staged.scope = AppScope::Team {
        team_id: team_id.clone(),
    };
    staged.workspace_id = workspace_id;
    let saved = super::super::builtin_apps::find_builtin_app_by_slug(
        svc,
        super::super::builtin_apps::LIVE_TRANSCRIPT_SLUG,
    )
    .unwrap()
    .0;
    let team_ids = vec![team_id.clone()];
    let identities = super::super::scope::capture_app_team_identities(svc, &team_ids).unwrap();
    let paths = super::super::paths::AppsPaths::from_service(svc);
    svc.mux.write().remove_team(&team_id).unwrap();
    let result = registry.publish_launch_instance(
        svc,
        super::lifecycle::LaunchInstancePublication {
            caller_tab_id: None,
            requested_workspace_id: None,
            identities: &identities,
            team_ids: &team_ids,
            instance: &staged,
            saved: &saved,
            apps_root: paths.root(),
            singleton_builtin_id: None,
            managed_backend: None,
            backend_base_dir: None,
        },
    );
    assert!(matches!(result, Err(WorkspaceAppError::NotFound(_))));
    assert!(!registry
        .inner
        .lock()
        .active
        .contains_key("app_staged_launch"));
}

#[test]
fn close_team_apps_closes_instances_prunes_scopes_and_releases_bundled_apps() {
    let (fixture, _ws_id, team_id, _tab_id) = setup_team_fixture();
    let registry = fixture.service.workspace_apps();
    let src = tempfile::tempdir().unwrap();
    fs::write(src.path().join("index.html"), "<h1>Team App</h1>").unwrap();

    // 1. Ephemeral team-scoped instance (should close + delete ephemeral dir).
    let ephemeral_team = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                title: Some("Scratch".into()),
                description: Some("Ephemeral team app".into()),
                icon: Some("box".into()),
                html: Some("<h1>Scratch</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open ephemeral team app");

    // 2. Saved app bundled ONLY with team_id (should be deleted completely on close_team_apps).
    let bundled_only = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                bundled_by_team: Some(team_id.clone()),
                title: Some("Only Team".into()),
                description: Some("Team-only bundled app".into()),
                icon: Some("users".into()),
                dir: Some(src.path().to_string_lossy().into_owned()),
                save: true,
                slug: Some("only-team".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open bundled-only app");

    // 3. Saved app bundled with team_id AND also installed in General (should survive with
    //    Team scope removed and bundled_by_team cleared so it becomes deletable).
    let _bundled_shared = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                bundled_by_team: Some(team_id.clone()),
                title: Some("Shared Bundled".into()),
                description: Some("Shared team app".into()),
                icon: Some("layers".into()),
                dir: Some(src.path().to_string_lossy().into_owned()),
                save: true,
                slug: Some("shared-bundled".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open shared bundled app");
    registry
        .install(
            &fixture.service,
            None,
            InstallWorkspaceAppRequest {
                slug: "shared-bundled".into(),
                scope: Some(AppScope::General),
                accept_consent: false,
            },
        )
        .expect("install into general");

    // 4. Unrelated General instance (must remain open).
    let general_inst = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::General),
                title: Some("General App".into()),
                description: Some("Stays open".into()),
                icon: Some("globe".into()),
                html: Some("<h1>General</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open general app");

    // Before close_team_apps, shared-bundled refuses deletion with AppBundledWithTeam.
    assert!(matches!(
        registry.delete_saved(&fixture.service, None, None, "shared-bundled"),
        Err(WorkspaceAppError::AppBundledWithTeam { .. })
    ));

    registry.close_team_apps(&fixture.service, &team_id);

    let after = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list after close_team_apps");
    assert_eq!(after.active.len(), 1);
    assert_eq!(after.active[0].app_id, general_inst.app_id);
    assert!(!after
        .active
        .iter()
        .any(|a| a.app_id == ephemeral_team.app_id || a.app_id == bundled_only.app_id));

    // only-team was removed completely from saved catalog.
    assert!(
        store::load_saved_app_by_slug(&fixture.service.agent_pad_data_dir, "only-team", None)
            .is_err()
    );

    // shared-bundled survived with Team scope removed and bundled_by_team cleared.
    let surviving =
        store::load_saved_app_by_slug(&fixture.service.agent_pad_data_dir, "shared-bundled", None)
            .expect("shared-bundled should remain saved");
    assert_eq!(surviving.bundled_by_team, None);
    assert_eq!(surviving.scope, AppScope::General);
    assert_eq!(surviving.installed_scopes, vec![AppScope::General]);

    // Now shared-bundled is no longer orphaned undeletable.
    registry
        .delete_saved(&fixture.service, None, None, "shared-bundled")
        .expect("released bundled app should now delete cleanly");
}

#[test]
fn missing_team_app_is_projected_without_writes_and_does_not_deadlock_deletion() {
    use crate::service::workspace_apps::types::LaunchWorkspaceAppRequest;
    let (fixture, _, team_id, _) = setup_team_fixture();
    let svc = &fixture.service;
    let registry = svc.workspace_apps();
    let src = tempfile::tempdir().unwrap();
    fs::write(src.path().join("index.html"), "owner-app-data").unwrap();
    for slug in ["closed-user-app", "stale-user-app"] {
        registry
            .open(
                svc,
                None,
                OpenWorkspaceAppRequest {
                    scope: Some(AppScope::Team {
                        team_id: team_id.clone(),
                    }),
                    title: Some("User app".into()),
                    description: Some("Preserve user files".into()),
                    icon: Some("box".into()),
                    dir: Some(src.path().display().to_string()),
                    save: true,
                    slug: Some(slug.into()),
                    ..Default::default()
                },
                7686,
            )
            .unwrap();
    }
    let paths = super::super::paths::AppsPaths::from_service(svc);
    let (stale_dir, stale) =
        store::load_saved_app_with_dir(paths.root(), "stale-user-app", None).unwrap();
    registry.close_team_apps(svc, &team_id);
    let closed = store::load_saved_app_by_slug(paths.root(), "closed-user-app", None).unwrap();
    assert_eq!(closed.scope, AppScope::General);
    assert_eq!(closed.installed_scopes, vec![AppScope::General]);
    store::write_manifest(&stale_dir, &stale).unwrap();
    svc.mux.write().remove_team(&team_id).unwrap();
    let before = fs::read(stale_dir.join(store::MANIFEST_FILE)).unwrap();
    registry
        .delete_saved(svc, None, None, "closed-user-app")
        .unwrap();
    assert_eq!(
        fs::read(stale_dir.join(store::MANIFEST_FILE)).unwrap(),
        before
    );
    let listing = registry.list(svc, &ListAppsFilter::default()).unwrap();
    assert_eq!(
        listing
            .saved
            .iter()
            .find(|app| app.slug == "stale-user-app")
            .unwrap()
            .scope,
        AppScope::General
    );
    let launched = registry
        .launch(
            svc,
            None,
            LaunchWorkspaceAppRequest {
                slug: "stale-user-app".into(),
                ..Default::default()
            },
            7686,
        )
        .unwrap();
    assert_eq!(launched.scope, AppScope::General);
    assert_eq!(
        fs::read(stale_dir.join(store::MANIFEST_FILE)).unwrap(),
        before
    );
    let error = registry
        .launch(
            svc,
            None,
            LaunchWorkspaceAppRequest {
                slug: "stale-user-app".into(),
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                ..Default::default()
            },
            7686,
        )
        .unwrap_err();
    assert!(error.to_string().contains(&team_id));
    assert_eq!(
        fs::read(stale_dir.join(store::MANIFEST_FILE)).unwrap(),
        before
    );
    assert_eq!(
        fs::read_to_string(stale_dir.join("index.html")).unwrap(),
        "owner-app-data"
    );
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

fn write_crashable_server(dir: &std::path::Path, script_name: &str) {
    if script_name.ends_with(".mjs") {
        let script = r#"import http from "node:http";
const port = Number(process.env.DOMIOS_APP_PORT || process.env.PORT);
const host = process.env.DOMIOS_APP_HOST || "127.0.0.1";
const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.url === "/api/crash") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("crashing");
    console.error("FATAL_CRASH_SENTINEL");
    setImmediate(() => process.exit(42));
    return;
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
});
server.listen(port, host);
"#;
        fs::write(dir.join(script_name), script).unwrap();
    } else {
        let script = r#"import os, sys, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

port = int(os.environ.get("DOMIOS_APP_PORT") or os.environ["PORT"])
host = os.environ.get("DOMIOS_APP_HOST", "127.0.0.1")

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
    def do_GET(self):
        if self.path == "/api/crash":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"crashing")
            sys.stderr.write("FATAL_CRASH_SENTINEL\n")
            sys.stderr.flush()
            threading.Thread(target=lambda: os._exit(42), daemon=True).start()
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

HTTPServer((host, port), H).serve_forever()
"#;
        fs::write(dir.join(script_name), script).unwrap();
    }
}

#[test]
fn crashed_backend_emits_updated_event_serves_502_and_recovers_after_stop() {
    let Some((cmd, script_name)) = detect_script_runtime() else {
        return;
    };
    let (fixture, _ws_id, _team_id, _tab_id) = setup_team_fixture();
    let registry = fixture.service.workspace_apps();
    let app_dir = tempfile::tempdir().unwrap();
    fs::write(app_dir.path().join("index.html"), "<h1>App</h1>").unwrap();
    write_crashable_server(app_dir.path(), script_name);

    let (tx, rx) = mpsc::channel::<serde_json::Value>();
    let listener_id = fixture.ui.listen("workspace-app-updated", move |payload| {
        let _ = tx.send(payload.clone());
    });

    let inst = registry
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::General),
                title: Some("Crashable".into()),
                description: Some("Crash detection test".into()),
                icon: Some("cpu".into()),
                dir: Some(app_dir.path().to_string_lossy().into_owned()),
                save: true,
                slug: Some("crashable-app".into()),
                backend: Some(AppBackendSpec {
                    command: cmd.into(),
                    args: vec![script_name.into()],
                    cwd: None,
                    env: BTreeMap::new(),
                    mount: "/api".into(),
                    health_path: Some("/api/health".into()),
                    startup_timeout_ms: Some(5_000),
                }),
                ..Default::default()
            },
            7686,
        )
        .expect("open crashable app");
    // Attach exit listener explicitly in case open_and_save_upgrade path (in registry_ops.rs)
    // created the backend before registry_ops.rs is wired post-merge.
    let maybe_backend = {
        let guard = registry.inner.lock();
        guard
            .active
            .get(&inst.app_id)
            .and_then(|e| e.backend.clone())
    };
    if let Some(backend) = maybe_backend {
        registry.attach_backend_exit_listener(&fixture.service, &inst.app_id, &backend);
    }

    let app_base = inst
        .serve_url
        .split_once("/apps/")
        .map(|(origin, _)| origin.to_string())
        .expect("app serve URL");
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();

    // Trigger unexpected backend crash.
    let crash_url = format!("{app_base}/apps/{}/api/crash", inst.app_id);
    let _ = client.get(&crash_url).send();

    // Exit waiter should emit workspace-app-updated with Exited status automatically.
    let updated = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("expected workspace-app-updated event on unexpected backend exit");
    assert_eq!(updated["app_id"], inst.app_id);
    assert_eq!(updated["instance"]["backend_runtime"]["status"], "exited");
    let err_text = updated["instance"]["backend_runtime"]["error"]
        .as_str()
        .unwrap_or("");
    assert!(
        err_text.contains("FATAL_CRASH_SENTINEL"),
        "expected stderr sentinel in runtime error, got: {err_text}"
    );

    // Mount route must return 502 Bad Gateway with stderr summary, not 404.
    let ping_url = format!("{app_base}/apps/{}/api/health", inst.app_id);
    let resp = client.get(&ping_url).send().expect("request after crash");
    assert_eq!(resp.status(), reqwest::StatusCode::BAD_GATEWAY);
    let body = resp.text().unwrap();
    assert!(
        body.contains("FATAL_CRASH_SENTINEL"),
        "expected 502 body to include stderr summary, got: {body}"
    );

    // Static asset still serves 200 OK.
    let index_resp = client
        .get(&inst.serve_url)
        .send()
        .expect("static index request");
    assert_eq!(index_resp.status(), reqwest::StatusCode::OK);

    // Simulate failed hot-upgrade: stop backend, then recover_stopped_backends_for_saved_dir
    // brings it back to Running.
    let saved_dir =
        store::global_saved_app_dir(&fixture.service.agent_pad_data_dir, "crashable-app").unwrap();
    registry.stop_backends_for_saved_dir("crashable-app", &saved_dir, Some(&inst.app_id));
    registry.recover_stopped_backends_for_saved_dir(
        &fixture.service,
        "crashable-app",
        &saved_dir,
        Some(&inst.app_id),
    );
    let recovered = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .unwrap();
    let recovered_inst = recovered
        .active
        .iter()
        .find(|a| a.app_id == inst.app_id)
        .expect("app still active");
    assert_eq!(
        recovered_inst.backend_runtime.as_ref().map(|r| r.status),
        Some(AppBackendStatus::Running)
    );

    fixture.ui.unlisten(listener_id);
    let _ = registry.close(&fixture.service, None, &inst.app_id);
}

#[test]
fn registration_requires_live_tab_only_for_tab_scope() {
    use super::super::types::AppScope;
    let tab = AppScope::Tab { tab_id: "a".into() };
    assert!(super::scope_can_register(&tab, |id| id == "a"));
    assert!(!super::scope_can_register(&tab, |_| false));
    assert!(super::scope_can_register(
        &AppScope::Team {
            team_id: "a".into()
        },
        |_| false
    ));
    assert!(super::scope_can_register(&AppScope::General, |_| false));
}

#[test]
fn cleanup_selects_ended_or_missing_tab_scopes_only() {
    use super::super::types::AppScope;
    let ended = vec!["a".to_string()];
    let a = AppScope::Tab { tab_id: "a".into() };
    let b = AppScope::Tab { tab_id: "b".into() };
    assert!(super::scope_should_close(&a, &ended, |_| true));
    assert!(super::scope_should_close(&b, &ended, |_| false));
    assert!(!super::scope_should_close(&b, &ended, |_| true));
    assert!(!super::scope_should_close(
        &AppScope::Team {
            team_id: "a".into()
        },
        &ended,
        |_| false
    ));
    assert!(!super::scope_should_close(
        &AppScope::General,
        &ended,
        |_| false
    ));
}

#[test]
fn orphan_stop_requires_general_or_manager_of_its_live_team() {
    use super::super::scope::can_manage_orphaned_app;
    assert!(can_manage_orphaned_app(true, None, None, false));
    assert!(can_manage_orphaned_app(false, Some("a"), Some("a"), true));
    assert!(!can_manage_orphaned_app(false, Some("a"), Some("a"), false));
    assert!(!can_manage_orphaned_app(false, Some("a"), Some("b"), true));
    assert!(!can_manage_orphaned_app(false, None, None, true));
}

#[test]
fn team_app_survives_creator_close_and_stops_with_its_team() {
    let (fixture, workspace_id, team_id, creator) = setup_team_fixture();
    let svc = &fixture.service;
    let registry = svc.workspace_apps();
    let (member, manager) = {
        let mut mux = svc.mux.write();
        let member = mux.create_tab(&workspace_id).unwrap();
        mux.get_tab_mut(&member).unwrap().team_id = Some(team_id.clone());
        let manager = mux.create_tab(&workspace_id).unwrap();
        let manager_tab = mux.get_tab_mut(&manager).unwrap();
        manager_tab.team_id = Some(team_id.clone());
        manager_tab.role = Some(codeterm_types::agent::roles::AgentRole::Manager);
        manager_tab.role_profile = Some("orchestrator".into());
        (member, manager)
    };
    let app = registry
        .open(
            svc,
            Some(&creator),
            OpenWorkspaceAppRequest {
                title: Some("Team Draft".into()),
                description: Some("Shared draft".into()),
                icon: Some("box".into()),
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                workspace_id: Some(workspace_id),
                html: Some("<h1>Draft</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap();
    let dir = registry.inner.lock().active[&app.app_id]
        .ephemeral_dir
        .clone()
        .unwrap();
    svc.mux
        .write()
        .close_tab_with_reason(
            &creator,
            crate::multiplexer::types::TabCloseReason::AgentRunEnded,
        )
        .unwrap();
    svc.dispose_closed_surface_runtimes();
    let guard = registry.inner.lock();
    assert!(guard.active.contains_key(&app.app_id));
    assert!(guard.order.contains(&app.app_id));
    drop(guard);
    assert!(dir.exists());
    assert!(matches!(
        registry.close(svc, Some(&member), &app.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    {
        let mux = svc.mux.read();
        let guard = registry.inner.lock();
        assert!(super::lifecycle::can_stop_instance(
            &mux,
            Some(&manager),
            &guard.active[&app.app_id],
            None,
        ));
    }
    registry.close_team_apps(svc, &team_id);
    assert!(!registry.inner.lock().active.contains_key(&app.app_id));
    assert!(!dir.exists());
}

#[test]
fn rebind_transfers_stop_authority_and_keeps_app_after_creator_closes() {
    use crate::service::workspace_apps::types::BindWorkspaceAppRequest;

    let (fixture, workspace_id, old_team, creator) = setup_team_fixture();
    let svc = &fixture.service;
    let registry = svc.workspace_apps();
    let holder = svc.mux.write().create_tab(&workspace_id).unwrap();
    let app = registry
        .open(
            svc,
            Some(&creator),
            OpenWorkspaceAppRequest {
                title: Some("Draft".into()),
                description: Some("Shared draft".into()),
                icon: Some("box".into()),
                html: Some("<h1>Draft</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap();
    let dir = registry.inner.lock().active[&app.app_id]
        .ephemeral_dir
        .clone()
        .unwrap();
    registry
        .bind(
            svc,
            None,
            &app.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: Some(holder.clone()),
                scope: None,
            },
        )
        .unwrap();
    assert!(matches!(
        registry.close(svc, Some(&creator), &app.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    svc.mux
        .write()
        .close_tab_with_reason(
            &creator,
            crate::multiplexer::types::TabCloseReason::AgentRunEnded,
        )
        .unwrap();
    svc.dispose_closed_surface_runtimes();
    registry.close_team_apps(svc, &old_team);
    assert!(registry.inner.lock().active.contains_key(&app.app_id));
    assert!(dir.exists());
    registry.close(svc, Some(&holder), &app.app_id).unwrap();
    assert!(!dir.exists());
}

#[test]
fn owner_deletes_saved_folder_with_damaged_or_missing_manifest() {
    let (fixture, _, _, _) = setup_team_fixture();
    let svc = &fixture.service;
    let paths = super::super::paths::AppsPaths::from_service(svc);
    for (slug, manifest) in [("broken-app", Some("{")), ("missing-manifest", None)] {
        let dir = store::global_saved_app_dir(paths.root(), slug).unwrap();
        fs::create_dir_all(&dir).unwrap();
        if let Some(contents) = manifest {
            fs::write(dir.join(store::MANIFEST_FILE), contents).unwrap();
        }
        svc.workspace_apps()
            .delete_saved(svc, None, None, slug)
            .unwrap();
        assert!(!dir.exists());
    }
}
