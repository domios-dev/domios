use std::fs;

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::{
    AppCliSpec, LaunchWorkspaceAppRequest, OpenWorkspaceAppRequest, SaveWorkspaceAppRequest,
    WorkspaceAppError, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};
use crate::service::workspace_apps::validation::{
    validate_cli_spec, validate_optional_skill, validate_skill_slug, validate_when,
};
use codeterm_types::team::Team;

fn saved_fixture(
    slug: &str,
    scope: AppScope,
    installed_scopes: Vec<AppScope>,
) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: format!("id_{slug}"),
        slug: slug.to_string(),
        workspace_id: "ws_1".to_string(),
        scope,
        installed_scopes,
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: false,
        audience: None,
        title: format!("Title {slug}"),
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
fn discovery_metadata_validation_normalizes_valid_inputs_and_rejects_bad_ones() {
    assert_eq!(
        validate_when(&[
            "  make a short video  ".into(),
            "edit video".into(),
            "make a short video".into(),
        ])
        .unwrap(),
        vec!["make a short video", "edit video"]
    );
    assert!(validate_when(&["   ".into()]).is_err());
    assert!(validate_when(&["bad\nline".into()]).is_err());
    assert!(validate_when(&["x".repeat(121)]).is_err());
    let too_many: Vec<String> = (0..17).map(|i| format!("trigger {i}")).collect();
    assert!(validate_when(&too_many).is_err());

    assert_eq!(
        validate_cli_spec(&AppCliSpec {
            command: " vs ".into(),
            entry: None,
            runtime: None,
            help: Some(" vs --help ".into()),
        })
        .unwrap(),
        AppCliSpec {
            command: "vs".into(),
            entry: None,
            runtime: None,
            help: Some("vs --help".into()),
        }
    );
    assert_eq!(
        validate_cli_spec(&AppCliSpec {
            command: "vs".into(),
            entry: None,
            runtime: None,
            help: Some("   ".into()),
        })
        .unwrap(),
        AppCliSpec {
            command: "vs".into(),
            entry: None,
            runtime: None,
            help: None,
        }
    );
    assert_eq!(
        validate_cli_spec(&AppCliSpec {
            command: "stroika".into(),
            entry: Some("cli/stroika.mjs".into()),
            runtime: None,
            help: Some("stroika --help".into()),
        })
        .unwrap(),
        AppCliSpec {
            command: "stroika".into(),
            entry: Some("cli/stroika.mjs".into()),
            runtime: None,
            help: Some("stroika --help".into()),
        }
    );
    assert!(validate_cli_spec(&AppCliSpec {
        command: "stroika".into(),
        entry: Some("../escape.mjs".into()),
        runtime: None,
        help: None,
    })
    .is_err());
    assert!(validate_cli_spec(&AppCliSpec {
        command: "stroika".into(),
        entry: Some("/abs/stroika.mjs".into()),
        runtime: None,
        help: None,
    })
    .is_err());
    assert!(validate_cli_spec(&AppCliSpec {
        command: "stroika".into(),
        entry: None,
        runtime: Some("node".into()),
        help: None,
    })
    .is_err());
    assert!(validate_cli_spec(&AppCliSpec {
        command: "   ".into(),
        entry: None,
        runtime: None,
        help: None,
    })
    .is_err());
    assert!(validate_cli_spec(&AppCliSpec {
        command: "vs\nrm".into(),
        entry: None,
        runtime: None,
        help: None,
    })
    .is_err());

    assert_eq!(validate_skill_slug("video-studio").unwrap(), "video-studio");
    assert_eq!(validate_skill_slug("app_v1.2").unwrap(), "app_v1.2");
    assert!(validate_skill_slug("").is_err());
    assert!(validate_skill_slug("UpperCase").is_err());
    assert!(validate_skill_slug("../escape").is_err());
    assert!(validate_skill_slug("a..b").is_err());
    assert!(validate_skill_slug("con").is_err());
    assert!(validate_optional_skill(Some("  ".into())).is_err());
    assert_eq!(validate_optional_skill(None).unwrap(), None);
}

#[test]
fn projection_filters_apps_scopes_and_running_instances_by_caller_visibility() {
    let mut general_app = saved_fixture(
        "media-studio",
        AppScope::General,
        vec![
            AppScope::General,
            AppScope::Team {
                team_id: "team_a".into(),
            },
            AppScope::Team {
                team_id: "team_b".into(),
            },
        ],
    );
    general_app.when = vec!["make a short video".into()];
    general_app.cli = Some(AppCliSpec {
        command: "vs".into(),
        entry: None,
        runtime: None,
        help: Some("vs --help".into()),
    });
    general_app.skill = Some("media-studio".into());

    let team_a_app = saved_fixture(
        "alpha-board",
        AppScope::Team {
            team_id: "team_a".into(),
        },
        vec![AppScope::Team {
            team_id: "team_a".into(),
        }],
    );
    let team_b_app = saved_fixture(
        "beta-board",
        AppScope::Team {
            team_id: "team_b".into(),
        },
        vec![AppScope::Team {
            team_id: "team_b".into(),
        }],
    );
    let tab_a1_app = saved_fixture(
        "private-scratch",
        AppScope::Tab {
            tab_id: "tab_a1".into(),
        },
        vec![],
    );

    let saved = vec![team_b_app, tab_a1_app, general_app, team_a_app];
    let active = vec![
        ActiveAppRef {
            app_id: "app_gen1".into(),
            slug: "media-studio".into(),
            scope: AppScope::General,
        },
        ActiveAppRef {
            app_id: "app_ta1".into(),
            slug: "media-studio".into(),
            scope: AppScope::Team {
                team_id: "team_a".into(),
            },
        },
        ActiveAppRef {
            app_id: "app_tb1".into(),
            slug: "media-studio".into(),
            scope: AppScope::Team {
                team_id: "team_b".into(),
            },
        },
        ActiveAppRef {
            app_id: "app_priv".into(),
            slug: "private-scratch".into(),
            scope: AppScope::Tab {
                tab_id: "tab_a1".into(),
            },
        },
    ];

    // Team A tab `tab_a1` sees General + Team A + own Tab, never Team B.
    let vis_a1 = CallerScopeVisibility::Agent {
        tab_id: "tab_a1".into(),
        team_id: Some("team_a".into()),
    };
    let a1 = project_capability_apps(&saved, &active, &vis_a1);
    let a1_slugs: Vec<&str> = a1.iter().map(|e| e.slug.as_str()).collect();
    assert_eq!(
        a1_slugs,
        vec!["alpha-board", "media-studio", "private-scratch"]
    );
    let media_a1 = a1.iter().find(|e| e.slug == "media-studio").unwrap();
    assert_eq!(media_a1.installed_scopes, vec!["general", "team:team_a"]);
    assert_eq!(media_a1.running, vec!["app_gen1", "app_ta1"]);
    assert_eq!(media_a1.when, vec!["make a short video"]);
    assert_eq!(
        media_a1.cli,
        Some(AppCliSpec {
            command: "vs".into(),
            entry: None,
            runtime: None,
            help: Some("vs --help".into()),
        })
    );
    assert_eq!(media_a1.skill.as_deref(), Some("media-studio"));
    assert_eq!(
        media_a1.launch,
        "domios app launch media-studio --scope team|general|tab"
    );

    // Another Team A tab `tab_a2` does NOT see `tab_a1`'s private tab app.
    let vis_a2 = CallerScopeVisibility::Agent {
        tab_id: "tab_a2".into(),
        team_id: Some("team_a".into()),
    };
    let a2_slugs: Vec<String> = project_capability_apps(&saved, &active, &vis_a2)
        .into_iter()
        .map(|e| e.slug)
        .collect();
    assert_eq!(a2_slugs, vec!["alpha-board", "media-studio"]);

    // Team B tab sees General + Team B (and only General + Team B running instances).
    let vis_b1 = CallerScopeVisibility::Agent {
        tab_id: "tab_b1".into(),
        team_id: Some("team_b".into()),
    };
    let b1 = project_capability_apps(&saved, &active, &vis_b1);
    let b1_slugs: Vec<&str> = b1.iter().map(|e| e.slug.as_str()).collect();
    assert_eq!(b1_slugs, vec!["beta-board", "media-studio"]);
    let media_b1 = b1.iter().find(|e| e.slug == "media-studio").unwrap();
    assert_eq!(media_b1.installed_scopes, vec!["general", "team:team_b"]);
    assert_eq!(media_b1.running, vec!["app_gen1", "app_tb1"]);

    // General-only tab (no team) sees only General apps.
    let vis_gen = CallerScopeVisibility::Agent {
        tab_id: "tab_general".into(),
        team_id: None,
    };
    let gen = project_capability_apps(&saved, &active, &vis_gen);
    assert_eq!(gen.len(), 1);
    assert_eq!(gen[0].slug, "media-studio");
    assert_eq!(gen[0].installed_scopes, vec!["general"]);
    assert_eq!(gen[0].running, vec!["app_gen1"]);

    let remote = project_capability_apps(&saved, &active, &CallerScopeVisibility::General);
    assert_eq!(remote.len(), 1);
    assert_eq!(remote[0].slug, "media-studio");
    assert_eq!(remote[0].installed_scopes, vec!["general"]);
    assert_eq!(remote[0].running, vec!["app_gen1"]);

    // Owner sees every app, scope, and running instance.
    let owner = project_capability_apps(&saved, &active, &CallerScopeVisibility::Owner);
    assert_eq!(owner.len(), 4);
    let media_owner = owner.iter().find(|e| e.slug == "media-studio").unwrap();
    assert_eq!(
        media_owner.installed_scopes,
        vec!["general", "team:team_a", "team:team_b"]
    );
    assert_eq!(media_owner.running, vec!["app_gen1", "app_ta1", "app_tb1"]);
}

#[test]
fn projection_is_bounded_to_max_capability_apps() {
    let saved: Vec<SavedWorkspaceApp> = (0..(MAX_CAPABILITY_APPS + 10))
        .map(|i| saved_fixture(&format!("app-{i:03}"), AppScope::General, vec![]))
        .collect();
    let out = project_capability_apps(&saved, &[], &CallerScopeVisibility::Owner);
    assert_eq!(out.len(), MAX_CAPABILITY_APPS);
    assert_eq!(out[0].slug, "app-000");
}

#[test]
fn manifest_when_cli_skill_round_trip_through_save_hot_upgrade_launch_and_capabilities() {
    let root = tempfile::tempdir().unwrap();
    let app_v1 = root.path().join("v1");
    let app_v2 = root.path().join("v2");
    fs::create_dir_all(&app_v1).unwrap();
    fs::create_dir_all(&app_v2).unwrap();
    fs::write(app_v1.join("index.html"), "<h1>v1</h1>").unwrap();
    fs::write(app_v2.join("index.html"), "<h1>v2</h1>").unwrap();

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

    // 1. Open + save with when/cli/skill into Team A.
    let opened = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Video Studio".into()),
                icon: Some("film".into()),
                description: Some("Multi-track video editor".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.id.clone(),
                }),
                dir: Some(app_v1.to_string_lossy().into_owned()),
                save: true,
                slug: Some("video-studio".into()),
                when: Some(vec!["make a short video".into(), "edit video".into()]),
                cli: Some(AppCliSpec {
                    command: "vs".into(),
                    entry: None,
                    runtime: None,
                    help: Some("vs --help".into()),
                }),
                skill: Some("video-studio".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open and save");
    assert_eq!(opened.when, vec!["make a short video", "edit video"]);
    assert_eq!(
        opened.cli,
        Some(AppCliSpec {
            command: "vs".into(),
            entry: None,
            runtime: None,
            help: Some("vs --help".into()),
        })
    );
    assert_eq!(opened.skill.as_deref(), Some("video-studio"));

    // 2. Hot-upgrade via `open --dir v2 --save --slug video-studio` WITHOUT repeating when/cli/skill.
    let upgraded = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Video Studio".into()),
                icon: Some("film".into()),
                description: Some("Multi-track video editor v2".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.id.clone(),
                }),
                dir: Some(app_v2.to_string_lossy().into_owned()),
                save: true,
                slug: Some("video-studio".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("hot-upgrade preserves discovery metadata");
    assert_eq!(upgraded.app_id, opened.app_id);
    assert_eq!(upgraded.when, vec!["make a short video", "edit video"]);
    assert_eq!(
        upgraded.cli,
        Some(AppCliSpec {
            command: "vs".into(),
            entry: None,
            runtime: None,
            help: Some("vs --help".into()),
        })
    );
    assert_eq!(upgraded.skill.as_deref(), Some("video-studio"));

    // 3. Re-save on running instance updating `when` while omitting `slug`, `cli`, and `skill`.
    let resaved = apps
        .save(
            &fixture.service,
            Some(&tab_a),
            &opened.app_id,
            SaveWorkspaceAppRequest {
                slug: String::new(),
                when: Some(vec!["create a promo video".into()]),
                ..Default::default()
            },
        )
        .expect("re-save updates when and preserves cli/skill/slug");
    assert_eq!(resaved.saved_app.slug, "video-studio");
    assert_eq!(resaved.saved_app.when, vec!["create a promo video"]);
    assert_eq!(resaved.saved_app.cli, opened.cli);
    assert_eq!(resaved.saved_app.skill.as_deref(), Some("video-studio"));
    assert_eq!(resaved.instance.when, vec!["create a promo video"]);

    // 4. Capabilities projection: Team A sees video-studio; Team B does NOT.
    let caps_a = apps.capabilities_projection(&fixture.service, Some(&tab_a));
    let vs_a = caps_a
        .iter()
        .find(|e| e.slug == "video-studio")
        .expect("team A sees video-studio");
    assert_eq!(vs_a.when, vec!["create a promo video"]);
    assert_eq!(vs_a.running, vec![opened.app_id.clone()]);
    assert_eq!(vs_a.cli, opened.cli);
    assert_eq!(vs_a.skill.as_deref(), Some("video-studio"));

    let caps_b = apps.capabilities_projection(&fixture.service, Some(&tab_b));
    assert!(
        caps_b.iter().all(|e| e.slug != "video-studio"),
        "team B must not see team A's private app"
    );

    // 5. Launch preserves metadata onto new instance.
    let launched = apps
        .launch(
            &fixture.service,
            Some(&tab_a),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::Tab {
                    tab_id: tab_a.clone(),
                }),
                slug: "video-studio".into(),
                url: None,
            },
            7686,
        )
        .expect("launch saved app");
    assert_eq!(launched.when, vec!["create a promo video"]);
    assert_eq!(launched.cli, opened.cli);
    assert_eq!(launched.skill.as_deref(), Some("video-studio"));

    // Reject invalid skill on save.
    let bad = apps.save(
        &fixture.service,
        Some(&tab_a),
        &opened.app_id,
        SaveWorkspaceAppRequest {
            slug: "video-studio".into(),
            skill: Some("../bad".into()),
            ..Default::default()
        },
    );
    assert!(matches!(bad, Err(WorkspaceAppError::BadRequest(_))));
}

#[test]
fn surface_app_projects_open_command_and_no_fork_hint() {
    let mut browser = saved_fixture("browser", AppScope::General, vec![AppScope::General]);
    browser.bundled_by_plugin = Some("browser".into());
    browser.source = WorkspaceAppSource::Surface {
        plugin_id: "browser".into(),
        surface_id: "browser".into(),
        tab_id: None,
    };
    let entries = project_capability_apps(
        &[browser],
        &[ActiveAppRef {
            app_id: "surface:tab-9".into(),
            slug: "browser".into(),
            scope: AppScope::General,
        }],
        &CallerScopeVisibility::Owner,
    );
    assert_eq!(entries.len(), 1);
    assert!(!entries[0].editable);
    assert_eq!(entries[0].fork_hint, None);
    assert_eq!(entries[0].launch, "domios app open browser [--url <url>]");
    assert_eq!(entries[0].running, vec!["surface:tab-9"]);
}
