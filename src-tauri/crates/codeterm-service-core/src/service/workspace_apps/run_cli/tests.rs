use std::fs;

use codeterm_types::agent::role_kind::builtins::GENERAL_AGENT;
use codeterm_types::team::Team;

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::{
    AppBackendRuntimeInfo, AppBackendStatus, AppCliSpec, OpenWorkspaceAppRequest,
};

fn candidate(
    app_id: &str,
    slug: &str,
    scope: AppScope,
    authorized: bool,
) -> RunningInstanceCandidate {
    RunningInstanceCandidate {
        app_id: app_id.to_string(),
        slug: Some(slug.to_string()),
        scope,
        controller_tab_id: None,
        controller_tab_title: None,
        authorized,
    }
}

#[test]
fn entry_path_validation_confines_script_strictly_inside_payload_dir() {
    let root = tempfile::tempdir().unwrap();
    let payload = root.path().join("stroika");
    let cli_dir = payload.join("cli");
    fs::create_dir_all(&cli_dir).unwrap();
    let script = cli_dir.join("stroika.mjs");
    fs::write(&script, "console.log('ok');\n").unwrap();
    let outside_dir = root.path().join("outside");
    fs::create_dir_all(&outside_dir).unwrap();
    let outside = outside_dir.join("outside.mjs");
    fs::write(&outside, "console.log('escape');\n").unwrap();

    let resolved = resolve_contained_cli_entry(&payload, "cli/stroika.mjs").unwrap();
    assert_eq!(resolved, fs::canonicalize(&script).unwrap());

    for bad in [
        "",
        "   ",
        "../outside/outside.mjs",
        "cli/../../outside/outside.mjs",
        "cli/./stroika.mjs",
        "/etc/passwd",
        "C:\\evil.mjs",
        "cli\\stroika.mjs",
        "cli/NUL.mjs",
        "cli/",
        "cli/missing.mjs",
        "cli",
    ] {
        assert!(
            resolve_contained_cli_entry(&payload, bad).is_err(),
            "expected '{bad}' to be rejected"
        );
    }

    #[cfg(unix)]
    {
        let link = cli_dir.join("escape.mjs");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let err = resolve_contained_cli_entry(&payload, "cli/escape.mjs").unwrap_err();
        assert!(matches!(err, WorkspaceAppError::Forbidden(_)));
    }

    #[cfg(windows)]
    {
        let junction = cli_dir.join("escape_dir");
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction.to_string_lossy(),
                &outside_dir.to_string_lossy(),
            ])
            .status()
            .expect("create NTFS junction");
        assert!(status.success(), "mklink /J failed");
        let err = resolve_contained_cli_entry(&payload, "cli/escape_dir/outside.mjs").unwrap_err();
        assert!(matches!(err, WorkspaceAppError::Forbidden(_)));
    }
}

#[test]
fn instance_resolution_follows_tab_then_team_then_general_and_refuses_ambiguity() {
    let caller = RunCallerContext {
        tab_id: Some("tab_1".into()),
        team_id: Some("team_a".into()),
        agent_name: Some("Eight".into()),
        is_general: true,
    };

    let tab_inst = candidate(
        "app_tab",
        "stroika",
        AppScope::Tab {
            tab_id: "tab_1".into(),
        },
        true,
    );
    let team_inst = candidate(
        "app_team",
        "stroika",
        AppScope::Team {
            team_id: "team_a".into(),
        },
        true,
    );
    let gen_inst = candidate("app_gen", "stroika", AppScope::General, true);
    let foreign_team = candidate(
        "app_team_b",
        "stroika",
        AppScope::Team {
            team_id: "team_b".into(),
        },
        false,
    );
    let other_app = candidate("app_other", "canvas", AppScope::General, true);

    // Tab beats Team and General.
    assert_eq!(
        select_running_instance(
            "stroika",
            &[
                gen_inst.clone(),
                team_inst.clone(),
                tab_inst.clone(),
                foreign_team.clone(),
                other_app.clone(),
            ],
            &caller,
            None,
        )
        .unwrap(),
        "app_tab"
    );

    // Team beats General when no Tab instance is running.
    assert_eq!(
        select_running_instance(
            "stroika",
            &[gen_inst.clone(), team_inst.clone(), foreign_team.clone()],
            &caller,
            None,
        )
        .unwrap(),
        "app_team"
    );

    // General is picked when authorized and no Tab or Team instance exists.
    assert_eq!(
        select_running_instance(
            "stroika",
            &[gen_inst.clone(), foreign_team.clone()],
            &caller,
            None
        )
        .unwrap(),
        "app_gen"
    );

    // Unauthorized General-only instance is skipped and returns AppNotRunning.
    let unauthorized_gen = candidate("app_gen", "stroika", AppScope::General, false);
    let non_general_caller = RunCallerContext {
        is_general: false,
        ..caller.clone()
    };
    let err = select_running_instance("stroika", &[unauthorized_gen], &non_general_caller, None)
        .unwrap_err();
    assert!(matches!(
        err,
        WorkspaceAppError::AppNotRunning { ref slug, ref message }
            if slug == "stroika" && message.contains("domios app launch stroika")
    ));

    // Explicit --instance picks a specific authorized instance even when a nearer one exists.
    assert_eq!(
        select_running_instance(
            "stroika",
            &[tab_inst.clone(), team_inst.clone()],
            &caller,
            Some("app_team"),
        )
        .unwrap(),
        "app_team"
    );

    // Explicit --instance pointing at a foreign team or wrong slug is refused.
    assert!(matches!(
        select_running_instance(
            "stroika",
            &[foreign_team.clone()],
            &caller,
            Some("app_team_b")
        ),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        select_running_instance("stroika", &[other_app], &caller, Some("app_other")),
        Err(WorkspaceAppError::BadRequest(_))
    ));

    // Two instances in the same nearest tier refuse and list both candidates.
    let team_inst_2 = candidate(
        "app_team_2",
        "stroika",
        AppScope::Team {
            team_id: "team_a".into(),
        },
        true,
    );
    let err = select_running_instance(
        "stroika",
        &[team_inst.clone(), team_inst_2, gen_inst.clone()],
        &caller,
        None,
    )
    .unwrap_err();
    match err {
        WorkspaceAppError::AmbiguousInstance {
            slug,
            candidates,
            message,
        } => {
            assert_eq!(slug, "stroika");
            let ids: Vec<&str> = candidates.iter().map(|c| c.app_id.as_str()).collect();
            assert_eq!(ids, vec!["app_team", "app_team_2"]);
            assert!(message.contains("app_team"));
            assert!(message.contains("app_team_2"));
            assert!(message.contains("--instance"));
        }
        other => panic!("expected AmbiguousInstance, got {other:?}"),
    }

    // Owner with one running instance succeeds; with two running instances refuses as ambiguous.
    let owner = RunCallerContext {
        tab_id: None,
        team_id: None,
        agent_name: None,
        is_general: true,
    };
    assert_eq!(
        select_running_instance("stroika", &[team_inst.clone()], &owner, None).unwrap(),
        "app_team"
    );
    assert!(matches!(
        select_running_instance("stroika", &[team_inst, gen_inst], &owner, None),
        Err(WorkspaceAppError::AmbiguousInstance { .. })
    ));
}

#[test]
fn resolve_cli_run_injects_env_refuses_unbacked_or_stopped_backend_and_missing_entry() {
    let dir = tempfile::tempdir().unwrap();
    let app_dir = dir.path().join("stroika-src");
    fs::create_dir_all(app_dir.join("cli")).unwrap();
    fs::write(app_dir.join("index.html"), "<h1>Stroika</h1>").unwrap();
    fs::write(app_dir.join("cli/stroika.mjs"), "console.log('hi');\n").unwrap();

    let no_entry_dir = dir.path().join("plain-src");
    fs::create_dir_all(&no_entry_dir).unwrap();
    fs::write(no_entry_dir.join("index.html"), "<h1>Plain</h1>").unwrap();

    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace(
        "Game".into(),
        Some(dir.path().to_string_lossy().into_owned()),
    );
    let team = Team::new(&ws.id, 1);
    mux.upsert_team(team.clone());
    let tab_agent = mux.create_tab(&ws.id).unwrap();
    if let Some(tab) = mux.get_tab_mut(&tab_agent) {
        tab.title = "Eight".into();
        tab.team_id = Some(team.id.clone());
    }
    let tab_general = mux.create_tab(&ws.id).unwrap();
    if let Some(tab) = mux.get_tab_mut(&tab_general) {
        tab.title = "General".into();
        tab.role_profile = Some(GENERAL_AGENT.into());
    }

    let fixture = ServiceFixture::new(mux);
    let apps = fixture.service.workspace_apps();

    let opened = apps
        .open(
            &fixture.service,
            Some(&tab_agent),
            OpenWorkspaceAppRequest {
                title: Some("Stroika".into()),
                icon: Some("home".into()),
                description: Some("Town builder".into()),
                scope: Some(AppScope::Team {
                    team_id: team.id.clone(),
                }),
                dir: Some(app_dir.to_string_lossy().into_owned()),
                save: true,
                slug: Some("stroika".into()),
                cli: Some(AppCliSpec {
                    command: "stroika".into(),
                    entry: Some("cli/stroika.mjs".into()),
                    runtime: None,
                    help: Some("stroika --help".into()),
                }),
                ..Default::default()
            },
            7686,
        )
        .expect("open stroika");

    let expected_app_url = origin::app_base_url(&opened.serve_url, &opened.app_id)
        .expect("dir app has serve_url app tree");

    // Static app (no managed backend): DOMIOS_APP_URL is origin::app_base_url, backend vars unset.
    let plan = apps
        .resolve_cli_run(
            &fixture.service,
            Some(&tab_agent),
            ResolveAppCliRequest {
                slug: "stroika".into(),
                instance: None,
            },
        )
        .expect("resolve cli run");
    assert_eq!(plan.app_id, opened.app_id);
    assert_eq!(plan.slug, "stroika");
    assert_eq!(
        plan.env.get("DOMIOS_APP_URL").map(String::as_str),
        Some(expected_app_url.as_str())
    );
    assert!(!plan.env.contains_key("DOMIOS_APP_BACKEND_URL"));
    assert!(plan
        .unset_env
        .contains(&"DOMIOS_APP_BACKEND_URL".to_string()));
    assert!(plan.unset_env.contains(&"DOMIOS_APP_PORT".to_string()));
    assert_eq!(
        plan.env.get("DOMIOS_CALLER_TAB_ID").map(String::as_str),
        Some(tab_agent.as_str())
    );
    assert_eq!(
        plan.env.get("DOMIOS_CALLER_AGENT").map(String::as_str),
        Some("Eight")
    );
    assert!(plan
        .env
        .get("DOMIOS_APP_DATA_DIR")
        .is_some_and(|p| p.ends_with("stroika")));
    assert!(plan.entry_path.ends_with("stroika.mjs"));

    // With a live backend port, DOMIOS_APP_URL stays the app base URL and direct URL goes in DOMIOS_APP_BACKEND_URL.
    let (backend_env, _) = build_cli_env(
        &opened,
        "stroika",
        &app_dir,
        dir.path(),
        Some(55611),
        &RunCallerContext {
            tab_id: Some(tab_agent.clone()),
            team_id: Some(team.id.clone()),
            agent_name: Some("Eight".into()),
            is_general: false,
        },
    );
    assert_eq!(
        backend_env.get("DOMIOS_APP_URL").map(String::as_str),
        Some(expected_app_url.as_str())
    );
    assert_eq!(
        backend_env
            .get("DOMIOS_APP_BACKEND_URL")
            .map(String::as_str),
        Some("http://127.0.0.1:55611")
    );
    assert_eq!(
        backend_env.get("DOMIOS_APP_PORT").map(String::as_str),
        Some("55611")
    );

    // Owner call unsets caller tab/agent env vars.
    let owner_plan = apps
        .resolve_cli_run(
            &fixture.service,
            None,
            ResolveAppCliRequest {
                slug: "stroika".into(),
                instance: None,
            },
        )
        .expect("owner resolve cli run");
    assert!(!owner_plan.env.contains_key("DOMIOS_CALLER_TAB_ID"));
    assert!(!owner_plan.env.contains_key("DOMIOS_CALLER_AGENT"));
    assert!(owner_plan
        .unset_env
        .contains(&"DOMIOS_CALLER_TAB_ID".to_string()));
    assert!(owner_plan
        .unset_env
        .contains(&"DOMIOS_CALLER_AGENT".to_string()));

    // A stored Running status without a live ManagedBackend handle must still refuse with BackendNotRunning.
    {
        let mut guard = apps.inner.lock();
        let entry = guard.active.get_mut(&opened.app_id).unwrap();
        entry.instance.backend_runtime = Some(AppBackendRuntimeInfo {
            status: AppBackendStatus::Running,
            requirement: None,
            port: Some(55611),
            exit_code: None,
            error: None,
        });
    }
    let backend_err = apps
        .resolve_cli_run(
            &fixture.service,
            Some(&tab_agent),
            ResolveAppCliRequest {
                slug: "stroika".into(),
                instance: None,
            },
        )
        .unwrap_err();
    assert!(matches!(
        backend_err,
        WorkspaceAppError::BackendNotRunning { ref slug, ref app_id, ref message }
            if slug == "stroika"
                && app_id == &opened.app_id
                && message.contains("domios app reload")
                && message.contains("domios app launch stroika")
    ));

    // Closing the instance yields AppNotRunning naming `domios app launch stroika`.
    apps.close(&fixture.service, Some(&tab_agent), &opened.app_id)
        .expect("close stroika");
    let stopped_err = apps
        .resolve_cli_run(
            &fixture.service,
            Some(&tab_agent),
            ResolveAppCliRequest {
                slug: "stroika".into(),
                instance: None,
            },
        )
        .unwrap_err();
    assert!(matches!(
        stopped_err,
        WorkspaceAppError::AppNotRunning { ref message, .. }
            if message.contains("domios app launch stroika")
    ));

    // App without cli.entry refuses with CliEntryMissing.
    apps.open(
        &fixture.service,
        Some(&tab_agent),
        OpenWorkspaceAppRequest {
            title: Some("Plain".into()),
            icon: Some("box".into()),
            description: Some("No cli entry".into()),
            scope: Some(AppScope::Team { team_id: team.id }),
            dir: Some(no_entry_dir.to_string_lossy().into_owned()),
            save: true,
            slug: Some("plain".into()),
            cli: Some(AppCliSpec {
                command: "plain".into(),
                entry: None,
                runtime: None,
                help: Some("plain --help".into()),
            }),
            ..Default::default()
        },
        7686,
    )
    .expect("open plain");
    let missing_err = apps
        .resolve_cli_run(
            &fixture.service,
            Some(&tab_agent),
            ResolveAppCliRequest {
                slug: "plain".into(),
                instance: None,
            },
        )
        .unwrap_err();
    assert!(matches!(
        missing_err,
        WorkspaceAppError::CliEntryMissing { ref slug, .. } if slug == "plain"
    ));
}
