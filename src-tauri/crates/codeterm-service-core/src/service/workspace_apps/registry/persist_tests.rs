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
fn staged_team_bundle_refuses_removed_team_and_keeps_app_data() {
    let (mux, _, _, team_id) = mux_with_tab_and_team(None);
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let paths = crate::service::workspace_apps::paths::AppsPaths::from_service(svc);
    let data = paths.apps_data_root().join("team-board");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("keep.txt"), "preserve").unwrap();
    let spec = TeamBundledAppSpec {
        slug: "team-board".into(),
        title: "Team Board".into(),
        description: "Team board".into(),
        icon: "layout".into(),
        dir: "apps/team-board".into(),
        entry: "index.html".into(),
        auto_open: false,
        open_handles: vec![],
        opens: vec![],
        when: vec![],
        cli: None,
        skill: None,
        backend: None,
        setup: None,
    };
    let files = vec![("index.html".to_string(), b"<h1>Board</h1>".to_vec())];
    let result = svc.workspace_apps().register_team_bundled_app_with_hook(
        svc,
        &team_id,
        &spec,
        &files,
        || {
            svc.with_app_root_read(|| {
                svc.with_team_lifecycle_admission(&[&team_id], || {
                    assert!(svc.mux.write().remove_team(&team_id).is_some());
                })
                .unwrap()
            })
            .unwrap();
        },
    );
    assert!(matches!(
        result,
        Err(crate::service::workspace_apps::types::WorkspaceAppError::NotFound(_))
    ));
    assert!(!paths.saved_app_dir("team-board").unwrap().exists());
    assert_eq!(
        fs::read_to_string(data.join("keep.txt")).unwrap(),
        "preserve"
    );
}

#[test]
fn lifecycle_persisted_inventory_rejects_unavailable_and_corrupt_rows() {
    let unavailable = ServiceFixture::new(MultiplexerState::empty());
    assert!(unavailable
        .service
        .workspace_apps()
        .inventory_persisted_app_scopes(&unavailable.service)
        .is_err());

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(data_dir.join("apps")).unwrap();
    fs::create_dir_all(data_dir.join("workspaces")).unwrap();
    let (mux, ws_id, tab_id, team_id) = mux_with_tab_and_team(None);
    let (fixture, storage) =
        open_fixture_with_storage(mux, &data_dir, &tmp.path().join("storage-root"));
    let scope = AppScope::Team {
        team_id: team_id.clone(),
    };
    let apps = fixture.service.workspace_apps();
    assert!(!apps
        .team_has_app_associations(&fixture.service, &team_id)
        .unwrap());
    crate::service::workspace_apps::scope_visibility::add_scope_for_slug(
        &data_dir,
        "canvas",
        scope.clone(),
    )
    .unwrap();
    assert!(apps
        .team_has_app_associations(&fixture.service, &team_id)
        .unwrap());
    crate::service::workspace_apps::scope_visibility::remove_scope_for_slug(
        &data_dir, "canvas", &scope,
    )
    .unwrap();
    assert!(!apps
        .team_has_app_associations(&fixture.service, &team_id)
        .unwrap());
    let mut row = DeskWorkspaceApp {
        app_id: "app_inventory".into(),
        slug: None,
        workspace_id: ws_id,
        scope_json: serde_json::to_string(&scope).unwrap(),
        bundled_by_team: Some(team_id.clone()),
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        title: "App".into(),
        description: "App".into(),
        icon: "box".into(),
        open_handles_json: "[]".into(),
        saved: false,
        source_json: serde_json::to_string(&WorkspaceAppSource::Backend).unwrap(),
        backend_spec_json: None,
        backend_base_dir: None,
        controller_tab_id: None,
        controller_tab_title: None,
        revision: 1,
        state_json: None,
        created_at: 1,
    };
    storage
        .desk()
        .upsert_workspace_app(row.clone())
        .wait(DEADLINE)
        .unwrap();
    assert_eq!(
        apps.inventory_persisted_app_scopes(&fixture.service)
            .unwrap(),
        vec![super::AppAssociationEvidence {
            scope,
            bundled_by_team: Some(team_id.clone()),
            controller_tab_id: None,
        }]
    );
    assert!(apps
        .team_has_app_associations(&fixture.service, &team_id)
        .unwrap());
    row.scope_json = serde_json::to_string(&AppScope::General).unwrap();
    row.bundled_by_team = None;
    row.controller_tab_id = Some(tab_id);
    storage
        .desk()
        .upsert_workspace_app(row.clone())
        .wait(DEADLINE)
        .unwrap();
    assert!(apps
        .team_has_app_associations(&fixture.service, &team_id)
        .unwrap());
    row.controller_tab_id = Some("missing_tab".into());
    storage
        .desk()
        .upsert_workspace_app(row.clone())
        .wait(DEADLINE)
        .unwrap();
    assert!(apps
        .team_has_app_associations(&fixture.service, &team_id)
        .is_err());
    // Storage admits only well-formed JSON; corruption here is a scope the service cannot decode.
    row.scope_json = r#"{"kind":"invalid"}"#.into();
    storage
        .desk()
        .upsert_workspace_app(row)
        .wait(DEADLINE)
        .unwrap();
    assert!(apps
        .inventory_persisted_app_scopes(&fixture.service)
        .is_err());
    assert!(apps
        .team_has_app_associations(&fixture.service, &team_id)
        .is_err());
    storage.shutdown().wait(DEADLINE).unwrap();
}

#[test]
fn restore_keeps_team_app_after_creator_disappears() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");
    let (mut mux, workspace_id, creator, team_id) = mux_with_tab_and_team(None);
    let teammate = mux.create_tab(&workspace_id).unwrap();
    mux.get_tab_mut(&teammate).unwrap().team_id = Some(team_id.clone());
    let mut snapshot = rebuild_mux_from_snapshot(&mux);
    snapshot
        .close_tab_with_reason(
            &creator,
            crate::multiplexer::types::TabCloseReason::AgentRunEnded,
        )
        .unwrap();
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);
    let svc = &fixture.service;
    let app = svc
        .workspace_apps()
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
                url: Some("http://127.0.0.1:4302".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap();
    storage.desk().flush().wait(DEADLINE).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
    drop(storage);
    drop(fixture);

    let (restored, storage) = open_fixture_with_storage(snapshot, &data_dir, &storage_root);
    let svc = &restored.service;
    let registry = svc.workspace_apps();
    assert_eq!(registry.restore_from_storage(svc), 1);
    assert_eq!(
        registry.resolve_content_scope(&app.app_id),
        Some(AppScope::Team { team_id })
    );
    registry.close(svc, None, &app.app_id).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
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
fn restore_retains_missing_dir_and_unrestored_controller_tab_rows() {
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
    assert!(rows.iter().any(|row| row.app_id == missing_dir_app.app_id));
    assert!(rows.iter().any(|row| row.app_id == tab_scoped_app.app_id));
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
        opens: vec![],
        when: vec![],
        cli: None,
        skill: None,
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
            plugin_version: "1.0.0".into(),
            slug: "vault".into(),
            title: "Vault".into(),
            description: "Plugin bundled vault".into(),
            icon: "shield".into(),
            dir: plugin_app_dir.canonicalize().unwrap(),
            entry: "index.html".into(),
            open_handles: vec![],
            opens: vec![],
            backend: None,
            when: vec![],
            cli: None,
            skill: None,
            embeds: vec![],
            audience: None,
            revision: 1,
            content_revision: 1,
            official_channel: false,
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
                url: None,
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
                ..Default::default()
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

#[test]
fn restore_deduplicates_persisted_live_transcript_singletons() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");

    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let ws = mux.create_workspace("Work".into(), None);
    let tab_a = mux.create_tab(&ws.id).expect("tab a");
    let tab_b = mux.create_tab(&ws.id).expect("tab b");
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);

    let mk_row = |app_id: &str, tab_id: &str, created_at: u64| DeskWorkspaceApp {
        app_id: app_id.into(),
        slug: Some("live-transcript".into()),
        workspace_id: ws.id.clone(),
        scope_json: serde_json::to_string(&AppScope::Tab {
            tab_id: tab_id.into(),
        })
        .unwrap(),
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        title: "Live Transcript".into(),
        description: "Live speech transcript bound to its owner tab".into(),
        icon: "audio-lines".into(),
        open_handles_json: serde_json::to_string(&vec!["live_transcript"]).unwrap(),
        saved: true,
        source_json: serde_json::to_string(&WorkspaceAppSource::Builtin {
            id: "live-transcript".into(),
        })
        .unwrap(),
        backend_spec_json: None,
        backend_base_dir: None,
        controller_tab_id: Some(tab_id.into()),
        controller_tab_title: Some("Tab".into()),
        revision: 1,
        state_json: None,
        created_at,
    };

    // Seed two stale persisted Live Transcript rows (older on tab_a, newer on tab_b).
    storage
        .desk()
        .upsert_workspace_app(mk_row("app_lt_old", &tab_a, 1_000))
        .wait(DEADLINE)
        .unwrap();
    storage
        .desk()
        .upsert_workspace_app(mk_row("app_lt_new", &tab_b, 2_000))
        .wait(DEADLINE)
        .unwrap();
    storage.desk().flush().wait(DEADLINE).unwrap();

    let restored = fixture
        .service
        .workspace_apps()
        .restore_from_storage(&fixture.service);
    assert_eq!(restored, 1);

    let active = fixture
        .service
        .workspace_apps()
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list")
        .active;
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].app_id, "app_lt_new");
    assert_eq!(active[0].controller_tab_id.as_deref(), Some(tab_b.as_str()));

    storage.desk().flush().wait(DEADLINE).unwrap();
    let persisted = storage
        .desk()
        .list_workspace_apps()
        .wait(DEADLINE)
        .unwrap()
        .value;
    assert_eq!(persisted.len(), 2);
    assert!(persisted.iter().any(|row| row.app_id == "app_lt_new"));
    storage.shutdown().wait(DEADLINE).unwrap();
}

#[test]
fn saved_fork_provenance_survives_open_and_restore() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let storage_root = tmp.path().join("storage-root");
    let (mux, _, _, _) = mux_with_tab_and_team(None);
    let snapshot_mux = rebuild_mux_from_snapshot(&mux);
    let (fixture, storage) = open_fixture_with_storage(mux, &data_dir, &storage_root);
    let apps = fixture.service.workspace_apps();
    let request = || OpenWorkspaceAppRequest {
        scope: Some(AppScope::General),
        title: Some("Canvas".into()),
        description: Some("A board".into()),
        icon: Some("layout".into()),
        html: Some("<html>Canvas</html>".into()),
        save: true,
        slug: Some("canvas-shadow".into()),
        ..Default::default()
    };
    let first = apps.open(&fixture.service, None, request(), 7686).unwrap();
    apps.close(&fixture.service, None, &first.app_id).unwrap();
    let apps_root = super::super::paths::AppsPaths::from_service(&fixture.service);
    let manifest = super::super::store::global_saved_app_dir(apps_root.root(), "canvas-shadow")
        .unwrap()
        .join("domios-app.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    saved["forked_from"] = json!({"slug": "canvas", "revision": 2});
    fs::write(&manifest, serde_json::to_vec(&saved).unwrap()).unwrap();
    let opened = apps.open(&fixture.service, None, request(), 7686).unwrap();
    assert_eq!(opened.forked_from.as_ref().unwrap().slug, "canvas");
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
    let snapshot = restored_apps
        .list(&restored_fixture.service, &ListAppsFilter::default())
        .unwrap();
    let restored = snapshot
        .active
        .iter()
        .find(|app| app.app_id == opened.app_id)
        .unwrap();
    assert_eq!(restored.forked_from.as_ref().unwrap().slug, "canvas");
    restored_storage.shutdown().wait(DEADLINE).unwrap();
}
#[test]
fn channel_core_app_restores_to_core_when_plugin_is_absent() {
    use crate::service::workspace_apps::core_apps;
    use include_dir::{Dir, DirEntry, File};
    static ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new(
            "board/domios-app.json",
            br#"{"title":"Board","description":"Board","icon":"layout","revision":1}"#,
        )),
        DirEntry::File(File::new("board/index.html", b"board")),
    ];
    static ROOT: Dir<'static> = Dir::new("", &[DirEntry::Dir(Dir::new("board", ENTRIES))]);
    static HASHES: &[(&str, &str)] = &[("board", "hash")];
    let _bundle = core_apps::install_for_test(HASHES, &ROOT);
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let storage_root = tmp.path().join("storage");
    let app_dir = tmp.path().join("plugin");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("index.html"), "updated").unwrap();
    let (mux, _, _, _) = mux_with_tab_and_team(None);
    let restored_mux = rebuild_mux_from_snapshot(&mux);
    let (fixture, storage) = open_fixture_with_storage(mux, &data, &storage_root);
    let desc = PluginBundledAppDescriptor {
        plugin_id: "board-channel".into(),
        plugin_display_name: "Board".into(),
        plugin_version: "1.1.0".into(),
        slug: "board".into(),
        title: "Board".into(),
        description: "Board".into(),
        icon: "layout".into(),
        dir: app_dir,
        entry: "index.html".into(),
        open_handles: vec![],
        opens: vec![],
        backend: None,
        when: vec![],
        cli: None,
        skill: None,
        embeds: vec![],
        audience: None,
        revision: 2,
        content_revision: 10,
        official_channel: true,
    };
    fixture
        .service
        .ext::<BundledAppRegistryHandle>()
        .register("board-channel", Arc::new(vec![desc]));
    let launched = fixture
        .service
        .workspace_apps()
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "board".into(),
                url: None,
            },
            7686,
        )
        .unwrap();
    storage.desk().flush().wait(DEADLINE).unwrap();
    storage.shutdown().wait(DEADLINE).unwrap();
    drop(storage);
    drop(fixture);
    let (restored, storage) = open_fixture_with_storage(restored_mux, &data, &storage_root);
    let apps = restored.service.workspace_apps();
    assert_eq!(apps.restore_from_storage(&restored.service), 1);
    let active = apps
        .list(&restored.service, &ListAppsFilter::default())
        .unwrap()
        .active;
    assert_eq!(active[0].app_id, launched.app_id);
    assert_eq!(active[0].scope, launched.scope);
    assert!(matches!(active[0].source, WorkspaceAppSource::Core { .. }));
    assert!(active[0].bundled_by_plugin.is_none());
    storage.shutdown().wait(DEADLINE).unwrap();
}
