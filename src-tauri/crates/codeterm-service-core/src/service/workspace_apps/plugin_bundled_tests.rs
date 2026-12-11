use std::fs;
use std::sync::Arc;

use codeterm_plugin::bundled_apps::{BundledAppRegistryHandle, PluginBundledAppDescriptor};
use codeterm_types::team::Team;

use super::types::{
    AppScope, InstallWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter,
    UninstallWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppSource,
};
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

fn setup_plugin_app_fixture() -> (ServiceFixture, tempfile::TempDir, String, String, String) {
    let tmp = tempfile::tempdir().unwrap();
    let app_dir = tmp.path().join("bitwarden").join("app");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("index.html"), "<!doctype html><h1>Vault</h1>").unwrap();

    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let work_ws = mux.create_workspace("Work".into(), None);
    let tab_id = mux.create_tab(&work_ws.id).expect("work tab");
    let team = Team::new(&work_ws.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    if let Some(tab) = mux.get_tab_mut(&tab_id) {
        tab.title = "Builder".into();
        tab.team_id = Some(team_id.clone());
    }

    let fixture = ServiceFixture::new(mux);
    let desc = PluginBundledAppDescriptor {
        plugin_id: "bitwarden".into(),
        plugin_display_name: "Bitwarden".into(),
        plugin_version: "1.0.0".into(),
        slug: "bitwarden".into(),
        title: "Bitwarden".into(),
        description: "Browse, reveal, copy, and manage your Bitwarden vault inside Domios.".into(),
        icon: "shield".into(),
        dir: app_dir.canonicalize().unwrap(),
        entry: "index.html".into(),
        open_handles: vec![],
        opens: vec![],
        backend: None,
        when: vec!["open vault".into()],
        cli: Some(super::types::AppCliSpec {
            command: "vault".into(),
            entry: None,
            runtime: None,
            help: None,
        }),
        skill: Some("vault".into()),
        embeds: vec![super::types::AppEmbedSpec {
            id: "vault".into(),
            title: "Vault".into(),
            description: None,
            route: "/".into(),
            params: None,
            height: None,
            live: false,
            throttle_ms: None,
            open_object: None,
        }],
        audience: Some(super::types::CoreAppAudience::All),
        revision: 2,
        content_revision: 42,
        official_channel: false,
    };
    fixture
        .service
        .ext::<BundledAppRegistryHandle>()
        .register("bitwarden", Arc::new(vec![desc]));

    (fixture, tmp, general_ws.id, team_id, tab_id)
}

#[test]
fn plugin_bundled_app_lists_launches_with_general_default_and_refuses_delete() {
    let (fixture, _tmp, general_ws_id, team_id, tab_id) = setup_plugin_app_fixture();
    let registry = fixture.service.workspace_apps();

    let snapshot = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list apps");
    let saved = snapshot
        .saved
        .iter()
        .find(|app| app.slug == "bitwarden")
        .expect("bitwarden bundled app listed");
    assert_eq!(saved.scope, AppScope::General);
    assert_eq!(saved.bundled_by_plugin.as_deref(), Some("bitwarden"));
    assert_eq!(saved.when, vec!["open vault"]);
    assert_eq!(saved.cli.as_ref().unwrap().command, "vault");
    assert_eq!(saved.skill.as_deref(), Some("vault"));
    assert_eq!(saved.embeds[0].id, "vault");
    assert_eq!(saved.audience, Some(super::types::CoreAppAudience::All));
    assert_eq!(saved.revision, 42);
    assert_eq!(saved.bundled_by_plugin_name.as_deref(), Some("Bitwarden"));
    assert!(matches!(saved.source, WorkspaceAppSource::Dir { .. }));

    // Launching with omitted scope defaults to General.
    let general_inst = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: None,
                slug: "bitwarden".into(),
                url: None,
            },
            7686,
        )
        .expect("launch default general");
    assert_eq!(general_inst.scope, AppScope::General);
    assert_eq!(general_inst.workspace_id, general_ws_id);
    assert_eq!(general_inst.bundled_by_plugin.as_deref(), Some("bitwarden"));
    assert_eq!(
        general_inst.bundled_by_plugin_name.as_deref(),
        Some("Bitwarden")
    );

    // Explicit team and tab scopes also launch cleanly.
    let team_inst = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                slug: "bitwarden".into(),
                url: None,
            },
            7686,
        )
        .expect("launch team scope");
    assert_eq!(team_inst.scope, AppScope::Team { team_id });

    let tab_inst = registry
        .launch(
            &fixture.service,
            Some(&tab_id),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::Tab {
                    tab_id: tab_id.clone(),
                }),
                slug: "bitwarden".into(),
                url: None,
            },
            7686,
        )
        .expect("launch tab scope");
    assert_eq!(
        tab_inst.scope,
        AppScope::Tab {
            tab_id: tab_id.clone()
        }
    );

    // Deleting via delete_saved MUST refuse with AppBundledWithPlugin.
    let del_err = registry
        .delete_saved(&fixture.service, None, None, "bitwarden")
        .unwrap_err();
    assert!(
        matches!(
            del_err,
            WorkspaceAppError::AppBundledWithPlugin {
                ref bundled_by_plugin,
                ..
            } if bundled_by_plugin == "bitwarden"
        ),
        "expected AppBundledWithPlugin, got {del_err:?}"
    );

    let agent_uninstall_err = registry
        .uninstall(
            &fixture.service,
            Some(&tab_id),
            UninstallWorkspaceAppRequest {
                slug: "bitwarden".into(),
                scope: AppScope::Tab {
                    tab_id: tab_id.clone(),
                },
            },
        )
        .unwrap_err();
    assert!(matches!(
        agent_uninstall_err,
        WorkspaceAppError::AppBundledWithPlugin { .. }
    ));

    // Owner scope removal hides the plugin app from General and install brings it back.
    let hidden = registry
        .uninstall(
            &fixture.service,
            None,
            UninstallWorkspaceAppRequest {
                slug: "bitwarden".into(),
                scope: AppScope::General,
            },
        )
        .expect("owner removes bitwarden from general");
    assert!(hidden.installed_scopes.is_empty());
    let restored = registry
        .install(
            &fixture.service,
            None,
            InstallWorkspaceAppRequest {
                slug: "bitwarden".into(),
                scope: Some(AppScope::General),
                accept_consent: false,
            },
        )
        .expect("owner re-adds bitwarden to general");
    assert_eq!(restored.installed_scopes, vec![AppScope::General]);

    // Plugin uninstall removes bundled app from catalog and closes running instances.
    fixture
        .service
        .ext::<BundledAppRegistryHandle>()
        .unregister("bitwarden");
    registry.reconcile_plugin_bundled_apps(&fixture.service, "bitwarden", true);

    let after = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list after uninstall");
    assert!(!after.saved.iter().any(|app| app.slug == "bitwarden"));
    assert!(after.active.is_empty());
}
