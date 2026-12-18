use std::fs;

use codeterm_types::agent::role_kind::builtins::GENERAL_AGENT;
use codeterm_types::team::Team;
use serde_json::json;

use super::store;
use super::types::{
    AppScope, BindWorkspaceAppRequest, InstallWorkspaceAppRequest, LaunchWorkspaceAppRequest,
    ListAppsFilter, OpenWorkspaceAppRequest, SaveWorkspaceAppRequest, UninstallWorkspaceAppRequest,
    WorkspaceAppError,
};
use super::validation::{validate_required_description, validate_required_icon};
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

struct ScopedFixture {
    fixture: ServiceFixture,
    ws_general: String,
    ws_project: String,
    team_a: String,
    team_b: String,
    tab_general_ws: String,
    tab_general_profile: String,
    tab_a1: String,
    tab_a2: String,
    tab_b1: String,
    tab_outsider: String,
}

fn setup_scoped() -> ScopedFixture {
    let mut mux = MultiplexerState::empty();
    let ws_general = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&ws_general.id, true);
    let ws_project = mux.create_workspace("Project".into(), None);

    let team_a_obj = Team::new(&ws_project.id, 1);
    let team_a = team_a_obj.id.clone();
    mux.upsert_team(team_a_obj);

    let team_b_obj = Team::new(&ws_project.id, 2);
    let team_b = team_b_obj.id.clone();
    mux.upsert_team(team_b_obj);

    let tab_general_ws = mux.create_tab(&ws_general.id).expect("general ws tab");
    let tab_general_profile = mux.create_tab(&ws_project.id).expect("general profile tab");
    let tab_a1 = mux.create_tab(&ws_project.id).expect("team a member 1");
    let tab_a2 = mux.create_tab(&ws_project.id).expect("team a member 2");
    let tab_b1 = mux.create_tab(&ws_project.id).expect("team b member 1");
    let tab_outsider = mux.create_tab(&ws_project.id).expect("outsider tab");

    if let Some(tab) = mux.get_tab_mut(&tab_general_ws) {
        tab.title = "GeneralMain".into();
    }
    if let Some(tab) = mux.get_tab_mut(&tab_general_profile) {
        tab.title = "GeneralHelper".into();
        tab.role_profile = Some(GENERAL_AGENT.into());
    }
    if let Some(tab) = mux.get_tab_mut(&tab_a1) {
        tab.title = "LeadA".into();
        tab.team_id = Some(team_a.clone());
    }
    if let Some(tab) = mux.get_tab_mut(&tab_a2) {
        tab.title = "WorkerA".into();
        tab.team_id = Some(team_a.clone());
    }
    if let Some(tab) = mux.get_tab_mut(&tab_b1) {
        tab.title = "LeadB".into();
        tab.team_id = Some(team_b.clone());
    }
    if let Some(tab) = mux.get_tab_mut(&tab_outsider) {
        tab.title = "Solo".into();
    }

    let fixture = ServiceFixture::new(mux);
    ScopedFixture {
        fixture,
        ws_general: ws_general.id,
        ws_project: ws_project.id,
        team_a,
        team_b,
        tab_general_ws,
        tab_general_profile,
        tab_a1,
        tab_a2,
        tab_b1,
        tab_outsider,
    }
}

#[test]
fn stale_tab_team_does_not_authorize_team_app_scope() {
    let s = setup_scoped();
    let mut mux = s.fixture.service.mux.write();
    mux.get_tab_mut(&s.tab_a1).unwrap().team_id = Some("team_removed".into());
    let result = super::scope::validate_and_resolve_scope(
        &mux,
        Some(&s.tab_a1),
        AppScope::Team {
            team_id: String::new(),
        },
        true,
    );
    assert!(matches!(result, Err(WorkspaceAppError::NotFound(_))));
    drop(mux);
    for caller in [Some(s.tab_a1.as_str()), None] {
        assert!(matches!(
            super::scope::check_bundled_by_team_for_caller(
                &s.fixture.service,
                caller,
                Some("team_removed"),
            ),
            Err(WorkspaceAppError::NotFound(_))
        ));
    }
}

#[test]
fn staged_team_app_commit_refuses_after_team_removal() {
    let s = setup_scoped();
    let svc = s.fixture.service.clone();
    let ids = super::scope::capture_app_team_identities(&svc, &[s.team_a.clone()]).unwrap();
    let team_id = s.team_a.clone();
    let caller = s.tab_a1.clone();
    let (started_tx, started_rx) = std::sync::mpsc::sync_channel(0);
    let writer_svc = svc.clone();
    let writer_team = team_id.clone();
    let writer = svc
        .with_app_root_read(|| {
            svc.with_team_lifecycle_admission(&[&team_id], || {
                let writer = std::thread::spawn(move || {
                    started_tx.send(()).unwrap();
                    let target = AppScope::Team {
                        team_id: writer_team,
                    };
                    super::scope::with_app_lifecycle_commit(
                        &writer_svc,
                        &ids,
                        Some(&caller),
                        Some(&target),
                        || Ok(()),
                    )
                });
                started_rx.recv().unwrap();
                assert!(svc.mux.write().remove_team(&team_id).is_some());
                writer
            })
        })
        .unwrap()
        .unwrap();
    assert!(matches!(
        writer.join().unwrap(),
        Err(WorkspaceAppError::NotFound(_))
    ));
}

#[test]
fn team_app_commit_requires_admission_for_the_target_team() {
    let s = setup_scoped();
    let scope = AppScope::Team {
        team_id: s.team_a.clone(),
    };
    let mut committed = false;
    let result = super::scope::with_app_lifecycle_commit(
        &s.fixture.service,
        &[],
        Some(&s.tab_a1),
        Some(&scope),
        || {
            committed = true;
            Ok(())
        },
    );
    assert!(matches!(result, Err(WorkspaceAppError::Forbidden(_))));
    assert!(!committed);
}

#[test]
fn app_commit_for_an_unrelated_team_can_run_during_admission() {
    let s = setup_scoped();
    let svc = s.fixture.service.clone();
    let ids = super::scope::capture_app_team_identities(&svc, &[s.team_b.clone()]).unwrap();
    let writer_svc = svc.clone();
    let writer_team = s.team_b.clone();
    let caller = s.tab_b1.clone();
    let (committed_tx, committed_rx) = std::sync::mpsc::channel();
    let (writer, observed) = svc
        .with_app_root_read(|| {
            svc.with_team_lifecycle_admission(&[&s.team_a], || {
                let writer = std::thread::spawn(move || {
                    let target = AppScope::Team {
                        team_id: writer_team,
                    };
                    super::scope::with_app_lifecycle_commit(
                        &writer_svc,
                        &ids,
                        Some(&caller),
                        Some(&target),
                        || {
                            committed_tx.send(()).unwrap();
                            Ok(())
                        },
                    )
                });
                let observed = committed_rx.recv_timeout(std::time::Duration::from_secs(5));
                (writer, observed)
            })
            .unwrap()
        })
        .unwrap();
    assert!(writer.join().unwrap().is_ok());
    assert!(observed.is_ok());
}

#[test]
fn required_icon_and_description_validation_enforces_protocol_rules() {
    assert_eq!(
        validate_required_icon(Some(" GamePad ".into())).unwrap(),
        "gamepad"
    );
    assert_eq!(
        validate_required_icon(Some("custom_icon-2".into())).unwrap(),
        "custom_icon-2"
    );
    for bad in [None, Some(""), Some("   "), Some("-bad"), Some("bad icon")] {
        assert!(
            matches!(
                validate_required_icon(bad.map(str::to_owned)),
                Err(WorkspaceAppError::BadRequest(_))
            ),
            "expected icon {bad:?} to be rejected"
        );
    }

    assert_eq!(
        validate_required_description(Some("  Interactive inspector  ".into())).unwrap(),
        "Interactive inspector"
    );
    let max_ok = "a".repeat(240);
    assert!(validate_required_description(Some(max_ok)).is_ok());
    let too_long = "a".repeat(241);
    for bad in [None, Some(""), Some("   "), Some(too_long.as_str())] {
        assert!(
            matches!(
                validate_required_description(bad.map(str::to_owned)),
                Err(WorkspaceAppError::BadRequest(_))
            ),
            "expected description {bad:?} to be rejected"
        );
    }
}

#[test]
fn owner_open_without_scope_is_refused_and_agent_defaults_to_own_tab() {
    let s = setup_scoped();
    let apps = s.fixture.service.workspace_apps();

    let err = apps
        .open(
            &s.fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(s.ws_project.clone()),
                title: Some("Bare Workspace App".into()),
                icon: Some("box".into()),
                description: Some("Should fail without scope".into()),
                url: Some("http://127.0.0.1:4100".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap_err();
    assert!(matches!(err, WorkspaceAppError::BadRequest(_)));

    let missing_icon = apps
        .open(
            &s.fixture.service,
            Some(&s.tab_a1),
            OpenWorkspaceAppRequest {
                title: Some("No Icon".into()),
                description: Some("Has desc".into()),
                url: Some("http://127.0.0.1:4100".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap_err();
    assert!(matches!(missing_icon, WorkspaceAppError::BadRequest(_)));

    let missing_desc = apps
        .open(
            &s.fixture.service,
            Some(&s.tab_a1),
            OpenWorkspaceAppRequest {
                title: Some("No Desc".into()),
                icon: Some("box".into()),
                description: Some("   ".into()),
                url: Some("http://127.0.0.1:4100".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap_err();
    assert!(matches!(missing_desc, WorkspaceAppError::BadRequest(_)));

    let agent_default = apps
        .open(
            &s.fixture.service,
            Some(&s.tab_a1),
            OpenWorkspaceAppRequest {
                title: Some("Personal Scratch".into()),
                icon: Some("sparkles".into()),
                description: Some("Agent tab-tethered app".into()),
                url: Some("http://127.0.0.1:4100".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("agent open defaults to tab scope");
    assert_eq!(
        agent_default.scope,
        AppScope::Tab {
            tab_id: s.tab_a1.clone()
        }
    );
    assert_eq!(
        agent_default.controller_tab_id.as_deref(),
        Some(s.tab_a1.as_str())
    );
}

#[test]
fn team_scoped_app_allows_all_team_members_and_restricts_non_members_to_open_handles() {
    let s = setup_scoped();
    let apps = s.fixture.service.workspace_apps();

    let team_app = apps
        .open(
            &s.fixture.service,
            Some(&s.tab_a1),
            OpenWorkspaceAppRequest {
                title: Some("Team Dashboard".into()),
                icon: Some("monitor".into()),
                description: Some("Shared team dashboard".into()),
                scope: Some(AppScope::Team {
                    team_id: s.team_a.clone(),
                }),
                open_handles: Some(vec!["ping".into()]),
                url: Some("http://127.0.0.1:4200".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("team member opens team app");
    assert_eq!(
        team_app.scope,
        AppScope::Team {
            team_id: s.team_a.clone()
        }
    );
    assert!(team_app.controller_tab_id.is_none());

    // Another member of Team A has full control.
    apps.post_message(
        &s.fixture.service,
        Some(&s.tab_a2),
        &team_app.app_id,
        None,
        json!({"from": "worker_a"}),
    )
    .expect("team member can post without open handle");
    apps.update_state(
        &s.fixture.service,
        Some(&s.tab_a2),
        &team_app.app_id,
        Some(json!({"step": 2})),
    )
    .expect("team member can update state");
    apps.reload(&s.fixture.service, Some(&s.tab_a2), &team_app.app_id)
        .expect("team member can reload");
    let saved = apps
        .save(
            &s.fixture.service,
            Some(&s.tab_a2),
            &team_app.app_id,
            SaveWorkspaceAppRequest {
                slug: "team-dash".into(),
                ..Default::default()
            },
        )
        .expect("team member can save");
    assert_eq!(
        saved.saved_app.scope,
        AppScope::Team {
            team_id: s.team_a.clone()
        }
    );

    // Non-member in same workspace cannot control directly, but may post to declared open handle.
    assert!(matches!(
        apps.post_message(
            &s.fixture.service,
            Some(&s.tab_b1),
            &team_app.app_id,
            None,
            json!({"intrude": true}),
        ),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.reload(&s.fixture.service, Some(&s.tab_b1), &team_app.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.close(&s.fixture.service, Some(&s.tab_b1), &team_app.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    apps.post_message(
        &s.fixture.service,
        Some(&s.tab_b1),
        &team_app.app_id,
        Some("ping"),
        json!({"ok": true}),
    )
    .expect("same-workspace non-member can call declared open handle");

    assert!(matches!(
        apps.close(&s.fixture.service, Some(&s.tab_a2), &team_app.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    apps.close(&s.fixture.service, Some(&s.tab_a1), &team_app.app_id)
        .expect("creator can close");
}

#[test]
fn general_scoped_app_controllable_by_any_general_tab_and_refused_to_non_general() {
    let s = setup_scoped();
    let apps = s.fixture.service.workspace_apps();

    let gen_app = apps
        .open(
            &s.fixture.service,
            None,
            OpenWorkspaceAppRequest {
                title: Some("System Monitor".into()),
                icon: Some("cpu".into()),
                description: Some("Host CPU and memory view".into()),
                scope: Some(AppScope::General),
                url: Some("http://127.0.0.1:4300".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("owner opens general app");
    assert_eq!(gen_app.scope, AppScope::General);
    assert_eq!(gen_app.workspace_id, s.ws_general);

    // Protected General workspace tab controls it.
    apps.post_message(
        &s.fixture.service,
        Some(&s.tab_general_ws),
        &gen_app.app_id,
        None,
        json!({"ok": 1}),
    )
    .expect("protected general workspace tab controls general app");
    apps.reload(&s.fixture.service, Some(&s.tab_general_ws), &gen_app.app_id)
        .expect("protected general tab reloads general app");

    // Tab with role_profile == "general_agent" controls it too.
    apps.update_state(
        &s.fixture.service,
        Some(&s.tab_general_profile),
        &gen_app.app_id,
        Some(json!({"cpu": 12})),
    )
    .expect("general_agent profile tab controls general app");
    apps.get_state(
        &s.fixture.service,
        Some(&s.tab_general_profile),
        &gen_app.app_id,
    )
    .expect("general_agent profile tab reads general app state");

    // Non-general tab is refused.
    assert!(matches!(
        apps.reload(&s.fixture.service, Some(&s.tab_outsider), &gen_app.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.post_message(
            &s.fixture.service,
            Some(&s.tab_outsider),
            &gen_app.app_id,
            None,
            json!({}),
        ),
        Err(WorkspaceAppError::Forbidden(_))
    ));
}

#[test]
fn bind_supports_explicit_scope_and_legacy_controller_detach_to_team_or_general() {
    let s = setup_scoped();
    let apps = s.fixture.service.workspace_apps();

    let app = apps
        .open(
            &s.fixture.service,
            Some(&s.tab_a1),
            OpenWorkspaceAppRequest {
                title: Some("Rebindable".into()),
                icon: Some("layers".into()),
                description: Some("Rebind scope test".into()),
                url: Some("http://127.0.0.1:4400".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open tab app");

    // Unbinding a tab that belongs to Team A detaches to Team A.
    let detached_team = apps
        .bind(
            &s.fixture.service,
            None,
            &app.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: None,
                scope: None,
            },
        )
        .expect("detach tab_a1 to team_a");
    assert_eq!(
        detached_team.scope,
        AppScope::Team {
            team_id: s.team_a.clone()
        }
    );
    assert!(detached_team.controller_tab_id.is_none());

    // Binding explicitly to a non-team tab, then detaching, goes to General.
    let bound_solo = apps
        .bind(
            &s.fixture.service,
            None,
            &app.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: Some(s.tab_outsider.clone()),
                scope: None,
            },
        )
        .expect("bind to solo tab");
    assert_eq!(
        bound_solo.scope,
        AppScope::Tab {
            tab_id: s.tab_outsider.clone()
        }
    );
    assert_eq!(
        bound_solo.controller_tab_id.as_deref(),
        Some(s.tab_outsider.as_str())
    );

    let detached_general = apps
        .bind(
            &s.fixture.service,
            None,
            &app.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: None,
                scope: None,
            },
        )
        .expect("detach solo tab to general");
    assert_eq!(detached_general.scope, AppScope::General);
    assert!(detached_general.controller_tab_id.is_none());

    // Binding explicitly with scope updates both scope and controller_tab_id.
    let bound_scope = apps
        .bind(
            &s.fixture.service,
            None,
            &app.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: None,
                scope: Some(AppScope::Tab {
                    tab_id: s.tab_b1.clone(),
                }),
            },
        )
        .expect("bind explicit tab scope");
    assert_eq!(
        bound_scope.scope,
        AppScope::Tab {
            tab_id: s.tab_b1.clone()
        }
    );
    assert_eq!(
        bound_scope.controller_tab_id.as_deref(),
        Some(s.tab_b1.as_str())
    );
}

#[test]
fn bundled_protection_install_uninstall_and_global_catalog_with_legacy_manifests() {
    let s = setup_scoped();
    let apps = s.fixture.service.workspace_apps();

    // Seed a legacy saved app on disk under <data_dir>/workspaces/<ws>/apps/agent-office-3d/
    // with legacy null icon/description and no scope field.
    let legacy_dir = store::legacy_saved_app_dir(
        &s.fixture.service.agent_pad_data_dir,
        &s.ws_project,
        "agent-office-3d",
    )
    .unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::write(legacy_dir.join("index.html"), "<h1>Legacy Office</h1>").unwrap();
    fs::write(
        legacy_dir.join(store::MANIFEST_FILE),
        serde_json::to_vec_pretty(&json!({
            "id": "app_legacy01",
            "slug": "agent-office-3d",
            "workspace_id": s.ws_project,
            "title": "Agent Office 3D",
            "description": null,
            "icon": null,
            "source": {
                "kind": "dir",
                "path": legacy_dir.to_string_lossy(),
                "entry": "index.html"
            },
            "protocol_version": 1,
            "created_at": 100,
            "updated_at": 100
        }))
        .unwrap(),
    )
    .unwrap();

    // Create a Team A bundled app and save it.
    let bundled_open = apps
        .open(
            &s.fixture.service,
            Some(&s.tab_a1),
            OpenWorkspaceAppRequest {
                title: Some("Office 3D".into()),
                icon: Some("rocket".into()),
                description: Some("Team A bundled 3D office".into()),
                scope: Some(AppScope::Team {
                    team_id: s.team_a.clone(),
                }),
                bundled_by_team: Some(s.team_a.clone()),
                url: Some("http://127.0.0.1:4500".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open bundled app");
    let saved_bundled = apps
        .save(
            &s.fixture.service,
            Some(&s.tab_a1),
            &bundled_open.app_id,
            SaveWorkspaceAppRequest {
                slug: "office-bundle".into(),
                ..Default::default()
            },
        )
        .expect("save bundled app");
    assert_eq!(
        saved_bundled.saved_app.bundled_by_team.as_deref(),
        Some(s.team_a.as_str())
    );
    assert_eq!(
        saved_bundled.saved_app.installed_scopes,
        vec![AppScope::Team {
            team_id: s.team_a.clone()
        }]
    );

    // Create a standalone app and save it.
    let standalone_open = apps
        .open(
            &s.fixture.service,
            None,
            OpenWorkspaceAppRequest {
                title: Some("Standalone Tool".into()),
                icon: Some("wrench".into()),
                description: Some("Deletable standalone tool".into()),
                scope: Some(AppScope::General),
                url: Some("http://127.0.0.1:4501".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open standalone app");
    apps.save(
        &s.fixture.service,
        None,
        &standalone_open.app_id,
        SaveWorkspaceAppRequest {
            slug: "standalone-tool".into(),
            ..Default::default()
        },
    )
    .expect("save standalone app");

    // Team B installs Team A's bundled app into its own scope.
    let installed = apps
        .install(
            &s.fixture.service,
            Some(&s.tab_b1),
            InstallWorkspaceAppRequest {
                slug: "office-bundle".into(),
                scope: Some(AppScope::Team {
                    team_id: s.team_b.clone(),
                }),
                accept_consent: false,
            },
        )
        .expect("team b installs bundled app");
    assert_eq!(installed.installed_scopes.len(), 2);

    // Both Team A and Team B see office-bundle when filtering by team_id.
    let team_a_list = apps
        .list(
            &s.fixture.service,
            &ListAppsFilter {
                team_id: Some(s.team_a.clone()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(team_a_list
        .saved
        .iter()
        .any(|app| app.slug == "office-bundle"));

    let team_b_list = apps
        .list(
            &s.fixture.service,
            &ListAppsFilter {
                team_id: Some(s.team_b.clone()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(team_b_list
        .saved
        .iter()
        .any(|app| app.slug == "office-bundle"));

    // Global unfiltered list returns all saved apps across all scopes including legacy manifest.
    let global = apps
        .list(&s.fixture.service, &ListAppsFilter::default())
        .unwrap();
    let slugs: Vec<&str> = global.saved.iter().map(|a| a.slug.as_str()).collect();
    assert!(slugs.contains(&"agent-office-3d"));
    assert!(slugs.contains(&"office-bundle"));
    assert!(slugs.contains(&"standalone-tool"));
    let legacy = global
        .saved
        .iter()
        .find(|a| a.slug == "agent-office-3d")
        .unwrap();
    assert_eq!(legacy.icon, "box");
    assert_eq!(legacy.description, "Workspace app");
    assert_eq!(legacy.scope, AppScope::General);

    // Team B can launch the legacy app into its own scope.
    let launched_legacy = apps
        .launch(
            &s.fixture.service,
            Some(&s.tab_b1),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::Team {
                    team_id: s.team_b.clone(),
                }),
                slug: "agent-office-3d".into(),
                url: None,
            },
            7686,
        )
        .expect("launch legacy app into team b");
    assert_eq!(
        launched_legacy.scope,
        AppScope::Team {
            team_id: s.team_b.clone()
        }
    );

    // Deleting bundled app is refused with AppBundledWithTeam.
    let del_err = apps
        .delete_saved(&s.fixture.service, None, None, "office-bundle")
        .unwrap_err();
    assert!(matches!(
        del_err,
        WorkspaceAppError::AppBundledWithTeam { ref bundled_by_team, .. }
            if bundled_by_team == &s.team_a
    ));

    // Uninstalling the app's own bundled team scope is refused with AppBundledWithTeam.
    let uninstall_bundled_err = apps
        .uninstall(
            &s.fixture.service,
            None,
            UninstallWorkspaceAppRequest {
                slug: "office-bundle".into(),
                scope: AppScope::Team {
                    team_id: s.team_a.clone(),
                },
            },
        )
        .unwrap_err();
    assert!(matches!(
        uninstall_bundled_err,
        WorkspaceAppError::AppBundledWithTeam { .. }
    ));

    // Uninstalling Team B's secondary install succeeds cleanly.
    let uninstalled = apps
        .uninstall(
            &s.fixture.service,
            Some(&s.tab_b1),
            UninstallWorkspaceAppRequest {
                slug: "office-bundle".into(),
                scope: AppScope::Team {
                    team_id: s.team_b.clone(),
                },
            },
        )
        .expect("uninstall secondary team scope");
    assert_eq!(
        uninstalled.installed_scopes,
        vec![AppScope::Team {
            team_id: s.team_a.clone()
        }]
    );

    // A non-General agent is refused.
    assert!(matches!(
        apps.delete_saved(&s.fixture.service, Some(&s.tab_b1), None, "standalone-tool"),
        Err(WorkspaceAppError::OwnerOnly(_))
    ));

    // Deleting a local app succeeds and leaves no data behind.
    let data = super::paths::AppsPaths::at(&s.fixture.service.agent_pad_data_dir)
        .apps_data_root()
        .join("standalone-tool");
    std::fs::create_dir_all(&data).unwrap();
    apps.delete_saved(&s.fixture.service, None, None, "standalone-tool")
        .expect("delete standalone saved app");
    assert!(!data.exists());
    let after = apps
        .list(&s.fixture.service, &ListAppsFilter::default())
        .unwrap();
    assert!(!after.saved.iter().any(|a| a.slug == "standalone-tool"));
}
