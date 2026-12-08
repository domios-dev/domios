use std::fs;

use codeterm_types::team::Team;
use serde_json::json;

use super::{
    admit_target_app_in_scope, build_open_link_payload, emit_app_open, install_hint_for_scope,
    select_reusable_instance, ActiveAppCandidate,
};
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::{
    AppScope, OpenAppLinkRequest, OpenWorkspaceAppRequest, SavedWorkspaceApp, WorkspaceAppError,
    WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};
use crate::service::workspace_apps::validation::{validate_open_link_object, validate_opens};

fn saved_app(
    slug: &str,
    scope: AppScope,
    installed_scopes: Vec<AppScope>,
    bundled_by_team: Option<&str>,
) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: format!("id_{slug}"),
        slug: slug.to_string(),
        workspace_id: "ws_1".to_string(),
        scope,
        installed_scopes,
        bundled_by_team: bundled_by_team.map(str::to_string),
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: false,
        audience: None,
        title: format!("App {slug}"),
        description: format!("Desc {slug}"),
        icon: "box".to_string(),
        open_handles: Vec::new(),
        opens: Vec::new(),
        embeds: Vec::new(),
        when: Vec::new(),
        cli: None,
        skill: None,
        forked_from: None,
        imported_from: None,
        revision: 1,
        source: WorkspaceAppSource::Url {
            url: "http://127.0.0.1:4100".to_string(),
            watch_path: None,
        },
        backend: None,
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        created_at: 1,
        updated_at: 1,
    }
}

#[test]
fn scope_admission_allows_visible_scopes_and_refuses_missing_or_foreign_with_install_hint() {
    let team_a = AppScope::Team {
        team_id: "team_a".into(),
    };
    let team_b = AppScope::Team {
        team_id: "team_b".into(),
    };
    let tab_1 = AppScope::Tab {
        tab_id: "tab_1".into(),
    };

    // Missing app refuses with app_not_available and scope-matched install hint.
    let missing = admit_target_app_in_scope("audio-studio", None, &team_a, None)
        .expect_err("missing app must be refused");
    match missing {
        WorkspaceAppError::AppNotAvailable {
            slug,
            install_hint,
            message,
        } => {
            assert_eq!(slug, "audio-studio");
            assert_eq!(
                install_hint,
                "domios app install audio-studio --scope team --team team_a"
            );
            assert!(message.contains(&install_hint));
        }
        other => panic!("expected AppNotAvailable, got {other:?}"),
    }
    assert_eq!(
        install_hint_for_scope("canvas", &AppScope::General),
        "domios app install canvas --scope general"
    );
    assert_eq!(
        install_hint_for_scope("canvas", &tab_1),
        "domios app install canvas --scope tab --tab tab_1"
    );

    // Team A app is visible to Team A and tabs in Team A, but refused for Team B, General, and tabs in Team B.
    let audio_team_a = saved_app("audio-studio", team_a.clone(), vec![team_a.clone()], None);
    assert!(admit_target_app_in_scope("audio-studio", Some(&audio_team_a), &team_a, None).is_ok());
    assert!(
        admit_target_app_in_scope("audio-studio", Some(&audio_team_a), &tab_1, Some("team_a"))
            .is_ok()
    );
    assert!(matches!(
        admit_target_app_in_scope("audio-studio", Some(&audio_team_a), &team_b, None),
        Err(WorkspaceAppError::AppNotAvailable { .. })
    ));
    assert!(matches!(
        admit_target_app_in_scope(
            "audio-studio",
            Some(&audio_team_a),
            &AppScope::General,
            None
        ),
        Err(WorkspaceAppError::AppNotAvailable { .. })
    ));
    assert!(matches!(
        admit_target_app_in_scope("audio-studio", Some(&audio_team_a), &tab_1, Some("team_b")),
        Err(WorkspaceAppError::AppNotAvailable { .. })
    ));

    // General catalog app is visible in General, any Team, and any Tab.
    let general_canvas = saved_app("canvas", AppScope::General, vec![AppScope::General], None);
    assert!(
        admit_target_app_in_scope("canvas", Some(&general_canvas), &AppScope::General, None)
            .is_ok()
    );
    assert!(admit_target_app_in_scope("canvas", Some(&general_canvas), &team_a, None).is_ok());
    assert!(admit_target_app_in_scope("canvas", Some(&general_canvas), &tab_1, None).is_ok());

    // Secondary installed_scopes makes an app visible in the installed Team.
    let shared = saved_app(
        "audio-studio",
        team_a.clone(),
        vec![team_a, team_b.clone()],
        None,
    );
    assert!(admit_target_app_in_scope("audio-studio", Some(&shared), &team_b, None).is_ok());
}

#[test]
fn reuse_decision_matches_exact_slug_and_scope_only() {
    let team_a = AppScope::Team {
        team_id: "team_a".into(),
    };
    let team_b = AppScope::Team {
        team_id: "team_b".into(),
    };
    let active = vec![
        ActiveAppCandidate {
            app_id: "app_b_other_team".into(),
            slug: Some("audio-studio".into()),
            scope: team_b.clone(),
        },
        ActiveAppCandidate {
            app_id: "app_b_general".into(),
            slug: Some("audio-studio".into()),
            scope: AppScope::General,
        },
        ActiveAppCandidate {
            app_id: "app_other_slug".into(),
            slug: Some("video-studio".into()),
            scope: team_a.clone(),
        },
        ActiveAppCandidate {
            app_id: "app_b_team_a".into(),
            slug: Some("audio-studio".into()),
            scope: team_a.clone(),
        },
    ];

    assert_eq!(
        select_reusable_instance(&active, "audio-studio", &team_a).as_deref(),
        Some("app_b_team_a")
    );
    assert_eq!(
        select_reusable_instance(&active, "audio-studio", &team_b).as_deref(),
        Some("app_b_other_team")
    );
    assert_eq!(
        select_reusable_instance(&active, "audio-studio", &AppScope::General).as_deref(),
        Some("app_b_general")
    );
    assert_eq!(
        select_reusable_instance(
            &active,
            "audio-studio",
            &AppScope::Tab {
                tab_id: "tab_1".into()
            }
        ),
        None
    );
    assert_eq!(select_reusable_instance(&active, "missing", &team_a), None);
}

#[test]
fn reuse_is_independent_of_saved_app_kind_and_exact_in_scope() {
    let scopes = [
        AppScope::General,
        AppScope::Team {
            team_id: "team".into(),
        },
        AppScope::Tab {
            tab_id: "tab".into(),
        },
    ];
    for slug in ["core-canvas", "saved-directory", "managed-backend"] {
        let active: Vec<_> = scopes
            .iter()
            .enumerate()
            .map(|(index, scope)| ActiveAppCandidate {
                app_id: format!("{slug}-{index}"),
                slug: Some(slug.into()),
                scope: scope.clone(),
            })
            .collect();
        for (index, scope) in scopes.iter().enumerate() {
            assert_eq!(
                select_reusable_instance(&active, slug, scope),
                Some(format!("{slug}-{index}"))
            );
        }
        assert_eq!(
            select_reusable_instance(
                &active,
                slug,
                &AppScope::Tab {
                    tab_id: "other".into()
                }
            ),
            None
        );
        assert_eq!(
            select_reusable_instance(&[], slug, &AppScope::General),
            None
        );
    }
}

#[test]
fn validates_opens_object_kinds_and_link_payloads() {
    assert_eq!(
        validate_opens(&[
            "Audio-Project".into(),
            "board".into(),
            "audio-project".into()
        ])
        .unwrap(),
        vec!["audio-project", "board"]
    );
    assert!(validate_opens(&["   ".into()]).is_err());
    assert!(validate_opens(&["*".into()]).is_err());
    assert!(validate_opens(&["bad kind".into()]).is_err());

    assert_eq!(validate_open_link_object("  proj_x  ").unwrap(), "proj_x");
    assert!(validate_open_link_object("   ").is_err());
    assert!(validate_open_link_object("bad\nobj").is_err());

    assert_eq!(build_open_link_payload("x", None), json!({ "object": "x" }));
    assert_eq!(
        build_open_link_payload("x", Some(json!({ "gain": 2 }))),
        json!({ "object": "x", "payload": { "gain": 2 } })
    );
}

#[test]
fn open_link_launches_reuses_delivers_and_enforces_scope_for_apps_and_agents() {
    let root = tempfile::tempdir().unwrap();
    let dir_a = root.path().join("app-a");
    let dir_b = root.path().join("app-b");
    let dir_c = root.path().join("app-c");
    for d in [&dir_a, &dir_b, &dir_c] {
        fs::create_dir_all(d).unwrap();
        fs::write(d.join("index.html"), "<h1>app</h1>").unwrap();
    }

    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace(
        "Studio".into(),
        Some(root.path().to_string_lossy().into_owned()),
    );
    let team_a = Team::new(&ws.id, 1);
    let team_b = Team::new(&ws.id, 2);
    mux.upsert_team(team_a.clone());
    mux.upsert_team(team_b.clone());
    let tab_a = mux.create_tab(&ws.id).unwrap();
    let tab_b = mux.create_tab(&ws.id).unwrap();
    mux.get_tab_mut(&tab_a).unwrap().team_id = Some(team_a.id.clone());
    mux.get_tab_mut(&tab_b).unwrap().team_id = Some(team_b.id.clone());

    let fixture = ServiceFixture::new(mux);
    let apps = fixture.service.workspace_apps();

    // Save App A and App B in Team A (with `opens` metadata on B), and App C only in Team B.
    let app_a = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Video Studio".into()),
                icon: Some("film".into()),
                description: Some("Video editor".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.id.clone(),
                }),
                dir: Some(dir_a.to_string_lossy().into_owned()),
                save: true,
                slug: Some("video-studio".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open app a");

    let app_b_initial = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Audio Studio".into()),
                icon: Some("music".into()),
                description: Some("Audio editor".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.id.clone(),
                }),
                dir: Some(dir_b.to_string_lossy().into_owned()),
                save: true,
                slug: Some("audio-studio".into()),
                opens: Some(vec!["audio-project".into(), "audio-clip".into()]),
                ..Default::default()
            },
            7686,
        )
        .expect("open app b");
    assert_eq!(app_b_initial.opens, vec!["audio-project", "audio-clip"]);
    // Close B so the first open_link has to launch it fresh.
    apps.close(&fixture.service, Some(&tab_a), &app_b_initial.app_id)
        .expect("close app b");

    let _app_c = apps
        .open(
            &fixture.service,
            Some(&tab_b),
            OpenWorkspaceAppRequest {
                title: Some("Secret B".into()),
                icon: Some("shield".into()),
                description: Some("Team B only".into()),
                scope: Some(AppScope::Team {
                    team_id: team_b.id.clone(),
                }),
                dir: Some(dir_c.to_string_lossy().into_owned()),
                save: true,
                slug: Some("secret-b".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open app c in team b");

    // Capabilities projection includes `opens` for audio-studio.
    let caps = apps.capabilities_projection(&fixture.service, Some(&tab_a));
    let audio_cap = caps
        .iter()
        .find(|entry| entry.slug == "audio-studio")
        .expect("audio-studio visible in capabilities");
    assert_eq!(audio_cap.opens, vec!["audio-project", "audio-clip"]);

    // 1. App A opens App B on object "x" -> launches fresh in Team A and delivers on handle "open".
    let first = apps
        .open_link(
            &fixture.service,
            None,
            OpenAppLinkRequest {
                slug: "audio-studio".into(),
                object: "x".into(),
                payload: Some(json!({ "clip": "intro" })),
                caller_app_id: Some(app_a.app_id.clone()),
                ..Default::default()
            },
            7686,
        )
        .expect("first open_link launches B");
    assert!(!first.reused);
    assert_eq!(first.slug, "audio-studio");
    assert_eq!(first.handle, "open");
    assert_eq!(first.object, "x");
    assert_eq!(
        first.instance.scope,
        AppScope::Team {
            team_id: team_a.id.clone()
        }
    );

    let events = std::mem::take(&mut *fixture.ui.0.lock());
    let msg = events
        .iter()
        .find(|(ev, _)| ev == "workspace-app-message")
        .expect("workspace-app-message emitted");
    assert_eq!(msg.1["app_id"], first.app_id);
    assert_eq!(msg.1["handle"], "open");
    assert_eq!(
        msg.1["payload"],
        json!({ "object": "x", "payload": { "clip": "intro" } })
    );
    let link_ev = events
        .iter()
        .find(|(ev, _)| ev == "workspace-app-open-link")
        .expect("workspace-app-open-link emitted");
    assert_eq!(link_ev.1["app_id"], first.app_id);
    assert_eq!(link_ev.1["reused"], false);
    assert_eq!(link_ev.1["focus"], true);

    // 2. Second open_link from App A reuses the exact same App B instance.
    let second = apps
        .open_link(
            &fixture.service,
            None,
            OpenAppLinkRequest {
                slug: "audio-studio".into(),
                object: "y".into(),
                caller_app_id: Some(app_a.app_id.clone()),
                ..Default::default()
            },
            7686,
        )
        .expect("second open_link reuses B");
    assert!(second.reused);
    assert_eq!(second.app_id, first.app_id);

    // 3. App A cannot open Team B's private app -> app_not_available with Team A install hint.
    let foreign_err = apps
        .open_link(
            &fixture.service,
            None,
            OpenAppLinkRequest {
                slug: "secret-b".into(),
                object: "z".into(),
                caller_app_id: Some(app_a.app_id.clone()),
                ..Default::default()
            },
            7686,
        )
        .expect_err("foreign team app must be refused");
    assert!(matches!(
        foreign_err,
        WorkspaceAppError::AppNotAvailable { ref slug, ref install_hint, .. }
            if slug == "secret-b" && install_hint.contains(&team_a.id)
    ));

    // 4. Agent tab in Team A opens audio-studio without a gesture -> reuses Team A instance without taking focus.
    fixture.ui.0.lock().clear();
    let agent_open = apps
        .open_link(
            &fixture.service,
            Some(&tab_a),
            OpenAppLinkRequest {
                slug: "audio-studio".into(),
                object: "agent_obj".into(),
                ..Default::default()
            },
            7686,
        )
        .expect("agent open-link in own team succeeds");
    assert!(agent_open.reused);
    assert_eq!(agent_open.app_id, first.app_id);
    let agent_events = std::mem::take(&mut *fixture.ui.0.lock());
    let agent_link_ev = agent_events
        .iter()
        .find(|(ev, _)| ev == "workspace-app-open-link")
        .expect("agent workspace-app-open-link emitted");
    assert_eq!(agent_link_ev.1["app_id"], first.app_id);
    assert_eq!(agent_link_ev.1["focus"], false);

    emit_app_open(&fixture.service, &agent_open.instance, false);
    emit_app_open(&fixture.service, &agent_open.instance, true);
    let open_events = std::mem::take(&mut *fixture.ui.0.lock());
    let focus_flags: Vec<Option<bool>> = open_events
        .iter()
        .filter(|(ev, _)| ev == "workspace-app-open-link")
        .map(|(_, payload)| payload["focus"].as_bool())
        .collect();
    assert_eq!(focus_flags, vec![Some(false), Some(true)]);

    // 5. Agent tab in Team A trying to target Team B explicitly -> Forbidden (launch authority).
    let agent_cross_team = apps
        .open_link(
            &fixture.service,
            Some(&tab_a),
            OpenAppLinkRequest {
                slug: "secret-b".into(),
                object: "z".into(),
                scope: Some(AppScope::Team {
                    team_id: team_b.id.clone(),
                }),
                ..Default::default()
            },
            7686,
        )
        .expect_err("agent cannot target foreign team");
    assert!(matches!(agent_cross_team, WorkspaceAppError::Forbidden(_)));
}
