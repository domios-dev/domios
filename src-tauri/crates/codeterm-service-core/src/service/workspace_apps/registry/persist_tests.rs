use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use codeterm_plugin::bundled_apps::{BundledAppRegistryHandle, PluginBundledAppDescriptor};
use codeterm_storage::{DeskWorkspaceApp, Storage, StorageConfig};
use codeterm_types::team::Team;
use serde_json::json;

use crate::multiplexer::state::MultiplexerState;
use crate::service::team_template_payload::TeamBundledAppSpec;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::{
    AppBackendStatus, AppScope, BindWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter,
    OpenWorkspaceAppRequest, SaveWorkspaceAppRequest, WorkspaceAppSource,
};
use crate::startup::StorageAuthority;

const DEADLINE: Duration = Duration::from_secs(5);

fn open_fixture_with_storage(
    mux: MultiplexerState,
    data_dir: &Path,
    storage_root: &Path,
) -> (ServiceFixture, Storage) {
    if !storage_root.join("storage").join("state.db").exists() {
        crate::storage::test_support::seed_empty_root(storage_root);
    }
    let storage = Storage::open(storage_root, StorageConfig::default()).expect("open test storage");
    let fixture = ServiceFixture::new_at(mux, data_dir);
    let _ = fixture
        .service
        .set_ext(StorageAuthority::Ready(storage.clone()));
    (fixture, storage)
}

fn mux_with_tab_and_team(ws_cwd: Option<String>) -> (MultiplexerState, String, String, String) {
    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let ws = mux.create_workspace("Work".into(), ws_cwd);
    let tab_id = mux.create_tab(&ws.id).expect("work tab");
    let team = Team::new(&ws.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    if let Some(tab) = mux.get_tab_mut(&tab_id) {
        tab.title = "Builder".into();
        tab.team_id = Some(team_id.clone());
    }
    (mux, ws.id, tab_id, team_id)
}

fn rebuild_mux_from_snapshot(mux: &MultiplexerState) -> MultiplexerState {
    MultiplexerState::from_session_snapshot(&mux.to_session_snapshot())
}

#[test]
fn persist_and_restore_preserves_app_id_scope_controller_revision_state_and_is_idempotent() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");
    let ws_dir = tmp.path().join("project");
    fs::create_dir_all(&ws_dir).unwrap();

    let (mux, ws_id, tab_id, _team_id) =
        mux_with_tab_and_team(Some(ws_dir.to_string_lossy().to_string()));
    let snapshot_mux = rebuild_mux_from_snapshot(&mux);
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);

    let apps = fixture.service.workspace_apps();
    let opened = apps
        .open(
            &fixture.service,
            Some(&tab_id),
            OpenWorkspaceAppRequest {
                title: Some("Metrics Board".into()),
                description: Some("Live workspace metrics".into()),
                icon: Some("chart".into()),
                html: Some("<!doctype html><h1>Metrics</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open ephemeral app");

    let state_payload = json!({ "view": "cpu", "selected": [1, 2, 3] });
    apps.update_state(
        &fixture.service,
        Some(&tab_id),
        &opened.app_id,
        Some(state_payload.clone()),
    )
    .expect("update state");

    let reloaded = apps
        .reload(&fixture.service, Some(&tab_id), &opened.app_id)
        .expect("reload bumps revision");
    assert_eq!(reloaded.revision, 2);

    let bound = apps
        .bind(
            &fixture.service,
            None,
            &opened.app_id,
            BindWorkspaceAppRequest {
                scope: Some(AppScope::Tab {
                    tab_id: tab_id.clone(),
                }),
                controller_tab_id: None,
            },
        )
        .expect("bind");
    assert_eq!(bound.workspace_id, ws_id);

    storage.desk().flush().wait(DEADLINE).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
    drop(storage);
    drop(fixture);

    let (restored_fixture, restored_storage) =
        open_fixture_with_storage(snapshot_mux, &data_dir, &storage_root);
    let restored_apps = restored_fixture.service.workspace_apps();
    assert_eq!(
        restored_apps.restore_from_storage(&restored_fixture.service),
        1
    );
    assert_eq!(
        restored_apps.restore_from_storage(&restored_fixture.service),
        0
    );

    let snapshot = restored_apps
        .list(&restored_fixture.service, &ListAppsFilter::default())
        .expect("list restored apps");
    assert_eq!(snapshot.active.len(), 1);
    let inst = &snapshot.active[0];
    assert_eq!(inst.app_id, opened.app_id);
    assert_eq!(
        inst.scope,
        AppScope::Tab {
            tab_id: tab_id.clone()
        }
    );
    assert_eq!(inst.controller_tab_id.as_deref(), Some(tab_id.as_str()));
    assert_eq!(inst.revision, 2);
    assert_eq!(inst.state, Some(state_payload));
    assert_eq!(inst.backend, None);
    assert_eq!(inst.backend_runtime, None);

    restored_apps
        .close(&restored_fixture.service, None, &opened.app_id)
        .expect("close restored app");
    restored_storage.desk().flush().wait(DEADLINE).unwrap();
    let remaining = restored_storage
        .desk()
        .list_workspace_apps()
        .wait(DEADLINE)
        .unwrap()
        .value;
    assert!(remaining.is_empty());
    restored_storage.shutdown().wait(DEADLINE).unwrap();
}

#[test]
fn restore_drops_missing_dir_and_unrestored_controller_tab_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");
    let app_dir = tmp.path().join("ephemeral-dir");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("index.html"), "<h1>Temp</h1>").unwrap();

    let (mux, _ws_id, tab_id, _team_id) =
        mux_with_tab_and_team(Some(tmp.path().to_string_lossy().to_string()));
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);

    let apps = fixture.service.workspace_apps();
    let missing_dir_app = apps
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::General),
                title: Some("Will Vanish".into()),
                description: Some("Dir will be removed".into()),
                icon: Some("box".into()),
                dir: Some(app_dir.to_string_lossy().to_string()),
                ..Default::default()
            },
            7686,
        )
        .expect("open dir app");

    let tab_scoped_app = apps
        .open(
            &fixture.service,
            Some(&tab_id),
            OpenWorkspaceAppRequest {
                title: Some("Tab Bound".into()),
                description: Some("Controller tab will disappear".into()),
                icon: Some("terminal".into()),
                html: Some("<h1>Tab</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open tab app");

    storage.desk().flush().wait(DEADLINE).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
    drop(storage);
    drop(fixture);

    fs::remove_dir_all(&app_dir).unwrap();

    let mut empty_mux = MultiplexerState::empty();
    let general_ws = empty_mux.create_workspace("General".into(), None);
    empty_mux.set_workspace_protected(&general_ws.id, true);

    let (restored_fixture, restored_storage) =
        open_fixture_with_storage(empty_mux, &data_dir, &storage_root);
    let restored_apps = restored_fixture.service.workspace_apps();
    assert_eq!(
        restored_apps.restore_from_storage(&restored_fixture.service),
        0
    );

    let snapshot = restored_apps
        .list(&restored_fixture.service, &ListAppsFilter::default())
        .expect("list");
    assert!(snapshot.active.is_empty());

    restored_storage.desk().flush().wait(DEADLINE).unwrap();
    let rows = restored_storage
        .desk()
        .list_workspace_apps()
        .wait(DEADLINE)
        .unwrap()
        .value;
    assert!(
        rows.is_empty(),
        "expected both {} and {} to be dropped from state.db, found {rows:?}",
        missing_dir_app.app_id,
        tab_scoped_app.app_id
    );
    restored_storage.shutdown().wait(DEADLINE).unwrap();
}

#[test]
fn restored_team_app_plus_auto_open_keeps_single_instance_without_error() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");

    let (mux, _ws_id, _tab_id, team_id) = mux_with_tab_and_team(None);
    let snapshot_mux = rebuild_mux_from_snapshot(&mux);
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);

    let spec = TeamBundledAppSpec {
        slug: "team-board".into(),
        title: "Team Board".into(),
        description: "Shared board for the team".into(),
        icon: "layout".into(),
        dir: "apps/team-board".into(),
        entry: "index.html".into(),
        auto_open: true,
        open_handles: vec![],
        backend: None,
        setup: None,
    };
    let files = vec![("index.html".to_string(), b"<h1>Board</h1>".to_vec())];

    let apps = fixture.service.workspace_apps();
    apps.register_team_bundled_app(&fixture.service, &team_id, &spec, &files)
        .expect("initial team bundled register");
    let initial = apps
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list initial");
    assert_eq!(initial.active.len(), 1);
    let original_id = initial.active[0].app_id.clone();

    storage.desk().flush().wait(DEADLINE).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
    drop(storage);
    drop(fixture);

    let (restored_fixture, restored_storage) =
        open_fixture_with_storage(snapshot_mux, &data_dir, &storage_root);
    let restored_apps = restored_fixture.service.workspace_apps();
    assert_eq!(
        restored_apps.restore_from_storage(&restored_fixture.service),
        1
    );

    restored_apps
        .register_team_bundled_app(&restored_fixture.service, &team_id, &spec, &files)
        .expect("idempotent team bundled register after restore");

    let after = restored_apps
        .list(&restored_fixture.service, &ListAppsFilter::default())
        .expect("list after auto_open");
    assert_eq!(after.active.len(), 1);
    assert_eq!(after.active[0].app_id, original_id);
    assert_eq!(
        after.active[0].scope,
        AppScope::Team {
            team_id: team_id.clone()
        }
    );
    restored_storage.shutdown().wait(DEADLINE).unwrap();
}

#[test]
fn restored_plugin_app_reconciles_idempotently_and_deletes_on_uninstall() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");
    let plugin_app_dir = tmp.path().join("plugin-app");
    fs::create_dir_all(&plugin_app_dir).unwrap();
    fs::write(plugin_app_dir.join("index.html"), "<h1>Vault</h1>").unwrap();

    let register_plugin = |fixture: &ServiceFixture| {
        let desc = PluginBundledAppDescriptor {
            plugin_id: "vault".into(),
            plugin_display_name: "Vault".into(),
            slug: "vault".into(),
            title: "Vault".into(),
            description: "Plugin bundled vault".into(),
            icon: "shield".into(),
            dir: plugin_app_dir.canonicalize().unwrap(),
            entry: "index.html".into(),
            open_handles: vec![],
            backend: None,
        };
        fixture
            .service
            .ext::<BundledAppRegistryHandle>()
            .register("vault", Arc::new(vec![desc]));
    };

    let (mux, _ws_id, _tab_id, _team_id) = mux_with_tab_and_team(None);
    let snapshot_mux = rebuild_mux_from_snapshot(&mux);
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);
    register_plugin(&fixture);

    let launched = fixture
        .service
        .workspace_apps()
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "vault".into(),
            },
            7686,
        )
        .expect("launch plugin app");

    storage.desk().flush().wait(DEADLINE).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
    drop(storage);
    drop(fixture);

    let (restored_fixture, restored_storage) =
        open_fixture_with_storage(snapshot_mux, &data_dir, &storage_root);
    register_plugin(&restored_fixture);

    let restored_apps = restored_fixture.service.workspace_apps();
    assert_eq!(
        restored_apps.restore_from_storage(&restored_fixture.service),
        1
    );

    restored_apps.reconcile_plugin_bundled_apps(&restored_fixture.service, "vault", false);
    let after_keep = restored_apps
        .list(&restored_fixture.service, &ListAppsFilter::default())
        .expect("list after keep");
    assert_eq!(after_keep.active.len(), 1);
    assert_eq!(after_keep.active[0].app_id, launched.app_id);

    restored_fixture
        .service
        .ext::<BundledAppRegistryHandle>()
        .unregister("vault");
    restored_apps.reconcile_plugin_bundled_apps(&restored_fixture.service, "vault", true);
    restored_storage.desk().flush().wait(DEADLINE).unwrap();

    let after_remove = restored_apps
        .list(&restored_fixture.service, &ListAppsFilter::default())
        .expect("list after remove");
    assert!(after_remove.active.is_empty());
    let persisted = restored_storage
        .desk()
        .list_workspace_apps()
        .wait(DEADLINE)
        .unwrap()
        .value;
    assert!(persisted.is_empty());
    restored_storage.shutdown().wait(DEADLINE).unwrap();
}

#[test]
fn failed_backend_start_on_restore_keeps_app_visible_with_failed_status_and_one_sentence() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");
    let app_dir = tmp.path().join("broken-backend-app");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("index.html"), "<h1>Broken Backend</h1>").unwrap();

    let (mux, ws_id, _tab_id, _team_id) = mux_with_tab_and_team(None);
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);

    let source_json = serde_json::to_string(&WorkspaceAppSource::Dir {
        path: app_dir.to_string_lossy().to_string(),
        entry: "index.html".into(),
    })
    .unwrap();
    let row = DeskWorkspaceApp {
        app_id: "app_deadbeef".into(),
        slug: Some("broken-api".into()),
        workspace_id: ws_id,
        scope_json: r#"{"kind":"general"}"#.into(),
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        title: "Broken API".into(),
        description: "App with missing backend executable".into(),
        icon: "cpu".into(),
        open_handles_json: "[]".into(),
        saved: true,
        source_json,
        backend_spec_json: Some(
            r#"{"command":"domios-nonexistent-backend-binary-9999","args":[],"mount":"/api"}"#
                .into(),
        ),
        backend_base_dir: Some(app_dir.to_string_lossy().to_string()),
        controller_tab_id: None,
        controller_tab_title: None,
        revision: 5,
        state_json: Some(r#"{"saved_cursor":7}"#.into()),
        created_at: 1_700_000_000_000,
    };
    storage
        .desk()
        .upsert_workspace_app(row)
        .wait(DEADLINE)
        .unwrap();

    let apps = fixture.service.workspace_apps();
    assert_eq!(apps.restore_from_storage(&fixture.service), 1);

    let snapshot = apps
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list");
    assert_eq!(snapshot.active.len(), 1);
    let inst = &snapshot.active[0];
    assert_eq!(inst.app_id, "app_deadbeef");
    assert_eq!(inst.revision, 5);
    assert_eq!(inst.state, Some(json!({ "saved_cursor": 7 })));

    let runtime = inst
        .backend_runtime
        .as_ref()
        .expect("failed backend runtime info");
    assert_eq!(runtime.status, AppBackendStatus::Failed);
    let error = runtime.error.as_deref().expect("human error sentence");
    assert!(!error.is_empty());
    assert!(!error.contains('\n'));
    assert!(error.ends_with('.'));

    storage.shutdown().wait(DEADLINE).unwrap();
}

#[test]
fn save_rename_persists_updated_title_and_revision_across_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");

    let (mux, _ws_id, tab_id, _team_id) = mux_with_tab_and_team(None);
    let snapshot_mux = rebuild_mux_from_snapshot(&mux);
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);

    let apps = fixture.service.workspace_apps();
    let opened = apps
        .open(
            &fixture.service,
            Some(&tab_id),
            OpenWorkspaceAppRequest {
                title: Some("Original Name".into()),
                description: Some("First version".into()),
                icon: Some("box".into()),
                html: Some("<h1>V1</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open");

    let saved = apps
        .save(
            &fixture.service,
            Some(&tab_id),
            &opened.app_id,
            SaveWorkspaceAppRequest {
                slug: "renamed-app".into(),
                title: Some("Renamed App".into()),
                description: None,
                icon: None,
                open_handles: None,
                bundled_by_team: None,
                backend: None,
                watch_path: None,
            },
        )
        .expect("save rename");
    assert_eq!(saved.instance.title, "Renamed App");
    assert_eq!(saved.instance.revision, 2);

    storage.desk().flush().wait(DEADLINE).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
    drop(storage);
    drop(fixture);

    let (restored_fixture, restored_storage) =
        open_fixture_with_storage(snapshot_mux, &data_dir, &storage_root);
    assert_eq!(
        restored_fixture
            .service
            .workspace_apps()
            .restore_from_storage(&restored_fixture.service),
        1
    );
    let list = restored_fixture
        .service
        .workspace_apps()
        .list(&restored_fixture.service, &ListAppsFilter::default())
        .expect("list");
    assert_eq!(list.active.len(), 1);
    assert_eq!(list.active[0].app_id, opened.app_id);
    assert_eq!(list.active[0].title, "Renamed App");
    assert_eq!(list.active[0].slug.as_deref(), Some("renamed-app"));
    assert!(list.active[0].saved);
    assert_eq!(list.active[0].revision, 2);
    restored_storage.shutdown().wait(DEADLINE).unwrap();
}
