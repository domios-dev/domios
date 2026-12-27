use std::sync::Arc;

use codeterm_plugin::surfaces::{
    SurfaceDecl, SurfaceRegistryHandle, SurfaceRenderer, SurfaceRestore,
};
use codeterm_types::team::Team;
use include_dir::{Dir, DirEntry, File};

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::core_apps::install_for_test;
use crate::service::workspace_apps::types::{
    InstallWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter,
    UninstallWorkspaceAppRequest, WORKSPACE_APP_PROTOCOL_VERSION,
};

#[test]
fn lifecycle_override_inventory_rejects_corruption_and_missing_root() {
    let data = tempfile::tempdir().unwrap();
    assert!(inventory_overrides(data.path()).is_err());
    let root = store::global_saved_apps_root(data.path());
    std::fs::create_dir_all(&root).unwrap();
    assert!(inventory_overrides(data.path()).unwrap().is_empty());
    let team_scope = AppScope::Team {
        team_id: "team_a".into(),
    };
    add_scope_for_slug(data.path(), "canvas", team_scope.clone()).unwrap();
    assert!(inventory_overrides(data.path()).unwrap()["canvas"].contains(&team_scope));
    std::fs::write(
        root.join(SCOPE_VISIBILITY_FILE),
        r#"{"version":1,"scopes":{"canvas":[{"kind":"team","team_id":""}]}}"#,
    )
    .unwrap();
    assert!(inventory_overrides(data.path()).is_err());
    std::fs::write(root.join(SCOPE_VISIBILITY_FILE), "not json").unwrap();
    assert!(inventory_overrides(data.path()).is_err());
    assert!(add_scope_for_slug(data.path(), "canvas", AppScope::General).is_err());
    assert_eq!(
        std::fs::read_to_string(root.join(SCOPE_VISIBILITY_FILE)).unwrap(),
        "not json"
    );
    std::fs::write(
        root.join(SCOPE_VISIBILITY_FILE),
        r#"{"version":99,"scopes":{}}"#,
    )
    .unwrap();
    assert!(inventory_overrides(data.path()).is_err());
}

#[test]
fn scope_reads_preserve_files_and_a_team_created_after_the_reader_snapshot() {
    let (fixture, _, _, live_team) = setup_fixture();
    let paths = AppsPaths::from_service(&fixture.service);
    let dead = AppScope::Team {
        team_id: "team_closed".into(),
    };
    let live = AppScope::Team { team_id: live_team };
    for slug in ["canvas", "video-studio"] {
        add_scope_for_slug(paths.root(), slug, dead.clone()).unwrap();
        add_scope_for_slug(paths.root(), slug, live.clone()).unwrap();
    }
    remove_scope_for_slug(paths.root(), "video-studio", &AppScope::General).unwrap();
    remove_scope_for_slug(paths.root(), "video-studio", &live).unwrap();
    remove_scope_for_slug(paths.root(), "hidden", &AppScope::General).unwrap();
    let before = std::fs::read(visibility_file_path(paths.root())).unwrap();
    let healed = load_service_overrides(&fixture.service);
    assert!(!healed["canvas"].contains(&dead));
    assert!(healed["canvas"].contains(&live));
    assert_eq!(
        resolve_scopes_for_slug(&healed, "video-studio"),
        vec![AppScope::General]
    );
    assert!(healed["hidden"].is_empty());
    assert_eq!(
        std::fs::read(visibility_file_path(paths.root())).unwrap(),
        before
    );
    let mut stale_snapshot = load_overrides(paths.root());
    let workspace_id = fixture.service.mux.read().list_workspaces()[0].id.clone();
    let mut forming = Team::new(workspace_id, 2);
    forming.id = "team_closed".into();
    fixture.service.mux.write().upsert_team(forming);
    prune_team_scopes(&mut stale_snapshot, |id| id == "team_closed");
    assert_eq!(
        std::fs::read(visibility_file_path(paths.root())).unwrap(),
        before
    );
    assert!(load_service_overrides(&fixture.service)["canvas"].contains(&dead));
    let AppScope::Team { team_id } = live else {
        unreachable!()
    };
    remove_team_scopes(paths.root(), &team_id).unwrap();
    let persisted = load_overrides(paths.root());
    assert!(!persisted["canvas"].contains(&AppScope::Team { team_id }));
    assert!(persisted["canvas"].contains(&dead));
}

static CANVAS_TEST_ENTRIES: &[DirEntry<'static>] = &[
    DirEntry::File(File::new(
        "canvas/domios-app.json",
        br#"{
            "slug": "canvas",
            "title": "Canvas",
            "description": "Visual board",
            "icon": "layout",
            "entry": "index.html"
        }"#,
    )),
    DirEntry::File(File::new(
        "canvas/index.html",
        b"<!doctype html><html><body>Canvas</body></html>",
    )),
];

static CANVAS_TEST_ROOT: Dir<'static> = Dir::new(
    "",
    &[DirEntry::Dir(Dir::new("canvas", CANVAS_TEST_ENTRIES))],
);

static CANVAS_TEST_HASHES: &[(&str, &str)] = &[(
    "canvas",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
)];

fn setup_fixture() -> (ServiceFixture, String, String, String) {
    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let general_tab = mux.create_tab(&general_ws.id).expect("general tab");
    let project_ws = mux.create_workspace("Project".into(), None);
    let team_tab = mux.create_tab(&project_ws.id).expect("team tab");
    let team = Team::new(&project_ws.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    if let Some(tab) = mux.get_tab_mut(&team_tab) {
        tab.team_id = Some(team_id.clone());
    }
    let fixture = ServiceFixture::new(mux);
    (fixture, general_tab, team_tab, team_id)
}

fn register_browser_surface(svc: &ServiceContext) {
    let decl = SurfaceDecl {
        id: "browser".to_string(),
        title: "Browser".to_string(),
        renderer: SurfaceRenderer::Stream,
        agent_bound: true,
        restore: SurfaceRestore::Relaunch,
        runtime: Some("browser".to_string()),
        chrome: None,
        icon: Some("globe".to_string()),
        agent_verbs: Vec::new(),
        state_invalidation: false,
    };
    svc.ext::<SurfaceRegistryHandle>()
        .register("browser", Arc::new(vec![decl]));
}

fn sample_core_saved(installed_scopes: Vec<AppScope>) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: "core:canvas".to_string(),
        slug: "canvas".to_string(),
        workspace_id: "ws_general".to_string(),
        scope: AppScope::General,
        installed_scopes,
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: true,
        audience: None,
        title: "Canvas".to_string(),
        description: "Visual board".to_string(),
        icon: "layout".to_string(),
        open_handles: Vec::new(),
        opens: Vec::new(),
        embeds: Vec::new(),
        when: Vec::new(),
        cli: None,
        skill: None,
        forked_from: None,
        imported_from: None,
        revision: 1,
        source: WorkspaceAppSource::Core {
            slug: "canvas".to_string(),
            entry: "index.html".to_string(),
        },
        backend: None,
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        created_at: 0,
        updated_at: 0,
    }
}

#[test]
fn pure_scope_visibility_transitions_preserve_empty_and_restore_default() {
    let mut overrides: BTreeMap<String, Vec<AppScope>> = BTreeMap::new();
    let team_a = AppScope::Team {
        team_id: "team_a".to_string(),
    };

    assert_eq!(
        resolve_scopes_for_slug(&overrides, "canvas"),
        vec![AppScope::General]
    );

    let after_remove = apply_remove_scope(&mut overrides, "canvas", &AppScope::General);
    assert!(after_remove.is_empty());
    assert_eq!(overrides.get("canvas"), Some(&Vec::new()));
    assert!(resolve_scopes_for_slug(&overrides, "canvas").is_empty());

    let after_team = apply_add_scope(&mut overrides, "canvas", team_a.clone());
    assert_eq!(after_team, vec![team_a.clone()]);

    let after_readd = apply_add_scope(&mut overrides, "canvas", AppScope::General);
    assert_eq!(after_readd, vec![team_a.clone(), AppScope::General]);

    let back_to_default = apply_remove_scope(&mut overrides, "canvas", &team_a);
    assert_eq!(back_to_default, vec![AppScope::General]);
    assert!(
        !overrides.contains_key("canvas"),
        "returning to default [General] should clear redundant override entry"
    );
}

#[test]
fn check_catalog_launch_visibility_names_store_and_cli_when_removed() {
    let hidden_canvas = sample_core_saved(Vec::new());
    let err = check_catalog_launch_visibility(&hidden_canvas, &AppScope::General, None)
        .expect_err("removed core app must refuse agent launch");
    match err {
        WorkspaceAppError::AppNotAvailable {
            slug,
            install_hint,
            message,
        } => {
            assert_eq!(slug, "canvas");
            assert_eq!(install_hint, "domios app install canvas --scope general");
            assert!(message.contains("Store → Apps (Core)"), "{message}");
            assert!(message.contains(&install_hint), "{message}");
        }
        other => panic!("expected AppNotAvailable, got {other:?}"),
    }

    let team_only = sample_core_saved(vec![AppScope::Team {
        team_id: "team_a".to_string(),
    }]);
    assert!(check_catalog_launch_visibility(
        &team_only,
        &AppScope::Tab {
            tab_id: "tab_1".to_string()
        },
        Some("team_a"),
    )
    .is_ok());
    assert!(check_catalog_launch_visibility(
        &team_only,
        &AppScope::Tab {
            tab_id: "tab_2".to_string()
        },
        Some("team_b"),
    )
    .is_err());
}

#[test]
fn disk_round_trip_persists_removed_and_readded_catalog_scopes() {
    let tmp = tempfile::tempdir().expect("tempdir");
    assert_eq!(
        resolve_scopes_for_slug(&load_overrides(tmp.path()), "canvas"),
        vec![AppScope::General]
    );

    let removed = remove_scope_for_slug(tmp.path(), "canvas", &AppScope::General)
        .expect("remove canvas from general");
    assert!(removed.is_empty());
    assert!(resolve_scopes_for_slug(&load_overrides(tmp.path()), "canvas").is_empty());

    let restored =
        add_scope_for_slug(tmp.path(), "canvas", AppScope::General).expect("re-add canvas");
    assert_eq!(restored, vec![AppScope::General]);
    assert_eq!(
        resolve_scopes_for_slug(&load_overrides(tmp.path()), "canvas"),
        vec![AppScope::General]
    );
}

#[test]
fn owner_can_remove_and_readd_core_app_while_hiding_from_scope_list_capabilities_and_agent_open() {
    let _guard = install_for_test(CANVAS_TEST_HASHES, &CANVAS_TEST_ROOT);
    let (fixture, general_tab, team_tab, team_id) = setup_fixture();
    let registry = fixture.service.workspace_apps();

    // Launch a running Canvas instance before removal to verify removal never kills running apps.
    let running = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "canvas".to_string(),
                url: None,
            },
            0,
        )
        .expect("owner launch canvas");

    // Owner removes Canvas from General.
    let removed = registry
        .uninstall(
            &fixture.service,
            None,
            UninstallWorkspaceAppRequest {
                slug: "canvas".to_string(),
                scope: AppScope::General,
            },
        )
        .expect("owner removes canvas from general");
    assert!(removed.installed_scopes.is_empty());

    // Running instance stays alive until stopped.
    let owner_all = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("owner global list");
    assert!(owner_all
        .active
        .iter()
        .any(|inst| inst.app_id == running.app_id));
    // Global owner catalog still contains Canvas (with empty installed_scopes) so Store can re-add it.
    let store_canvas = owner_all
        .saved
        .iter()
        .find(|app| app.slug == "canvas")
        .expect("canvas remains in Store catalog");
    assert!(store_canvas.installed_scopes.is_empty());

    // General scope filter and agent app lists hide removed Canvas.
    let general_list = registry
        .list(
            &fixture.service,
            &ListAppsFilter {
                scope: Some("general".to_string()),
                ..Default::default()
            },
        )
        .expect("general filtered list");
    assert!(!general_list.saved.iter().any(|app| app.slug == "canvas"));

    let agent_list = registry
        .list_for_caller(
            &fixture.service,
            Some(&general_tab),
            &ListAppsFilter::default(),
        )
        .expect("agent bare list");
    assert!(!agent_list.saved.iter().any(|app| app.slug == "canvas"));

    // Capabilities for agents in General and Team hide removed Canvas.
    let gen_caps = registry.capabilities_projection(&fixture.service, Some(&general_tab));
    assert!(!gen_caps.iter().any(|app| app.slug == "canvas"));
    let team_caps = registry.capabilities_projection(&fixture.service, Some(&team_tab));
    assert!(!team_caps.iter().any(|app| app.slug == "canvas"));

    // Agent `app open canvas` fails with AppNotAvailable pointing to Store and install command.
    let open_err = registry
        .launch(
            &fixture.service,
            Some(&general_tab),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: None,
                slug: "canvas".to_string(),
                url: None,
            },
            0,
        )
        .unwrap_err();
    assert!(matches!(
        open_err,
        WorkspaceAppError::AppNotAvailable { ref slug, ref message, .. }
            if slug == "canvas" && message.contains("Store → Apps (Core)")
    ));

    // Delete protection remains enforced for core apps even when removed from General.
    let delete_err = registry
        .delete_saved(&fixture.service, None, None, "canvas")
        .unwrap_err();
    assert!(matches!(delete_err, WorkspaceAppError::AppIsCore { .. }));

    // Adding Canvas to Team makes it visible only in that team, not General.
    let team_added = registry
        .install(
            &fixture.service,
            None,
            InstallWorkspaceAppRequest {
                slug: "canvas".to_string(),
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                accept_consent: false,
            },
        )
        .expect("add canvas to team");
    assert_eq!(
        team_added.installed_scopes,
        vec![AppScope::Team {
            team_id: team_id.clone()
        }]
    );
    assert!(registry
        .capabilities_projection(&fixture.service, Some(&team_tab))
        .iter()
        .any(|app| app.slug == "canvas"));
    assert!(!registry
        .capabilities_projection(&fixture.service, Some(&general_tab))
        .iter()
        .any(|app| app.slug == "canvas"));

    // Re-adding Canvas to General restores visibility everywhere.
    let restored = registry
        .install(
            &fixture.service,
            None,
            InstallWorkspaceAppRequest {
                slug: "canvas".to_string(),
                scope: Some(AppScope::General),
                accept_consent: false,
            },
        )
        .expect("re-add canvas to general");
    assert!(restored.installed_scopes.contains(&AppScope::General));
    assert!(registry
        .capabilities_projection(&fixture.service, Some(&general_tab))
        .iter()
        .any(|app| app.slug == "canvas"));
    assert!(registry
        .launch(
            &fixture.service,
            Some(&general_tab),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: None,
                slug: "canvas".to_string(),
                url: None,
            },
            0,
        )
        .is_ok());
}

#[test]
fn owner_can_remove_and_readd_browser_surface_app_in_general() {
    let (fixture, general_tab, _team_tab, _team_id) = setup_fixture();
    register_browser_surface(&fixture.service);
    let registry = fixture.service.workspace_apps();

    assert!(registry
        .capabilities_projection(&fixture.service, Some(&general_tab))
        .iter()
        .any(|app| app.slug == "browser"));

    // Owner removes Browser from General.
    let removed = registry
        .uninstall(
            &fixture.service,
            None,
            UninstallWorkspaceAppRequest {
                slug: "browser".to_string(),
                scope: AppScope::General,
            },
        )
        .expect("owner removes browser from general");
    assert!(removed.installed_scopes.is_empty());

    // Agent cannot see Browser in list or capabilities, and agent open returns AppNotAvailable.
    assert!(!registry
        .list_for_caller(
            &fixture.service,
            Some(&general_tab),
            &ListAppsFilter::default(),
        )
        .expect("agent list")
        .saved
        .iter()
        .any(|app| app.slug == "browser"));
    assert!(!registry
        .capabilities_projection(&fixture.service, Some(&general_tab))
        .iter()
        .any(|app| app.slug == "browser"));
    let launch_err = registry
        .launch(
            &fixture.service,
            Some(&general_tab),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: None,
                slug: "browser".to_string(),
                url: None,
            },
            0,
        )
        .unwrap_err();
    assert!(matches!(
        launch_err,
        WorkspaceAppError::AppNotAvailable { ref slug, .. } if slug == "browser"
    ));

    // Permanent delete remains blocked for surface apps.
    let delete_err = registry
        .delete_saved(&fixture.service, None, None, "browser")
        .unwrap_err();
    assert!(matches!(
        delete_err,
        WorkspaceAppError::AppBundledWithPlugin { .. }
    ));

    // Owner re-adds Browser to General from Store.
    let restored = registry
        .install(
            &fixture.service,
            None,
            InstallWorkspaceAppRequest {
                slug: "browser".to_string(),
                scope: Some(AppScope::General),
                accept_consent: false,
            },
        )
        .expect("re-add browser to general");
    assert_eq!(restored.installed_scopes, vec![AppScope::General]);
    assert!(registry
        .capabilities_projection(&fixture.service, Some(&general_tab))
        .iter()
        .any(|app| app.slug == "browser"));
}
