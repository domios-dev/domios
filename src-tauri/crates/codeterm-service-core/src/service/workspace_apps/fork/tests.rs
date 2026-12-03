use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use codeterm_plugin::bundled_apps::{BundledAppRegistryHandle, PluginBundledAppDescriptor};

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::team_template_payload::TeamBundledAppSpec;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::{
    AppCliSpec, OpenWorkspaceAppRequest, SaveWorkspaceAppRequest,
};
use codeterm_types::team::Team;

fn setup_workspace_fixture() -> (
    tempfile::TempDir,
    ServiceFixture,
    String,
    String,
    String,
    String,
) {
    let ws_dir = tempfile::tempdir().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace(
        "Studio".into(),
        Some(ws_dir.path().to_string_lossy().into_owned()),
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
    (ws_dir, fixture, ws.id, team_a.id, tab_a, tab_b)
}

#[test]
fn bundled_team_app_refuses_agent_inplace_mutation_and_fork_creates_editable_stripped_copy() {
    let (ws_dir, fixture, _ws_id, team_a, tab_a, tab_b) = setup_workspace_fixture();
    let apps = fixture.service.workspace_apps();

    let spec = TeamBundledAppSpec {
        slug: "sprint-board".into(),
        title: "Sprint Board".into(),
        description: "Team sprint dashboard".into(),
        icon: "layout".into(),
        dir: "apps/sprint-board".into(),
        entry: "index.html".into(),
        auto_open: false,
        open_handles: vec!["checkin".into()],
        opens: Vec::new(),
        when: vec!["track team sprints".into()],
        cli: Some(AppCliSpec {
            command: "sb".into(),
            help: Some("sb --help".into()),
        }),
        skill: Some("sprint-board".into()),
        backend: Some(AppBackendSpec {
            command: "node".into(),
            args: vec!["server.mjs".into()],
            cwd: Some(".".into()),
            env: BTreeMap::from([
                ("NODE_ENV".into(), "production".into()),
                ("OPENAI_API_KEY".into(), "sk-proj-secret1234567890".into()),
            ]),
            mount: "/api".into(),
            health_path: None,
            startup_timeout_ms: None,
        }),
        setup: None,
    };
    let files = vec![
        (
            "index.html".into(),
            b"<h1>Original Sprint Board</h1>".to_vec(),
        ),
        ("app.js".into(), b"console.log('v1');".to_vec()),
    ];
    let saved_orig = apps
        .register_team_bundled_app(&fixture.service, &team_a, &spec, &files)
        .expect("register team bundled app");
    assert_eq!(saved_orig.revision, 1);

    // Plant stripped artifacts inside the original saved directory to prove fork strips them.
    let orig_dir = match &saved_orig.source {
        WorkspaceAppSource::Dir { path, .. } => PathBuf::from(path),
        other => panic!("expected Dir source, got {other:?}"),
    };
    fs::create_dir_all(orig_dir.join("node_modules/pkg")).unwrap();
    fs::write(orig_dir.join("node_modules/pkg/index.js"), "dep").unwrap();
    fs::write(orig_dir.join(".env"), "SECRET=1").unwrap();
    fs::write(orig_dir.join(".env.local"), "SECRET2=2").unwrap();
    fs::write(orig_dir.join("state.db"), "sqlite-bytes").unwrap();
    fs::write(orig_dir.join("data.sqlite"), "sqlite-bytes").unwrap();
    fs::write(orig_dir.join("tls.key"), "private-key").unwrap();

    // Agent in the SAME team cannot hot-upgrade bundled app in place via open --save --slug.
    let alt_dir = ws_dir.path().join("edit-attempt");
    fs::create_dir_all(&alt_dir).unwrap();
    fs::write(alt_dir.join("index.html"), "<h1>Hacked</h1>").unwrap();
    let err_open = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Sprint Board".into()),
                icon: Some("layout".into()),
                description: Some("Attempted in-place overwrite".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.clone(),
                }),
                dir: Some(alt_dir.to_string_lossy().into_owned()),
                save: true,
                slug: Some("sprint-board".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap_err();
    match err_open {
        WorkspaceAppError::AppBundledWithTeam { message, .. } => {
            assert!(
                message.contains("domios app fork sprint-board"),
                "expected fork hint, got: {message}"
            );
        }
        other => panic!("expected AppBundledWithTeam, got {other:?}"),
    }

    // Launch an ephemeral app and try `save --slug sprint-board` as an agent: also refused!
    let eph = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Temp".into()),
                icon: Some("layout".into()),
                description: Some("Temp app".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.clone(),
                }),
                html: Some("<h1>Temp</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open ephemeral");
    let err_save = apps
        .save(
            &fixture.service,
            Some(&tab_a),
            &eph.app_id,
            SaveWorkspaceAppRequest {
                slug: "sprint-board".into(),
                ..Default::default()
            },
        )
        .unwrap_err();
    match err_save {
        WorkspaceAppError::AppBundledWithTeam { message, .. } => {
            assert!(
                message.contains("domios app fork sprint-board"),
                "expected fork hint, got: {message}"
            );
        }
        other => panic!("expected AppBundledWithTeam, got {other:?}"),
    }
    apps.close(&fixture.service, Some(&tab_a), &eph.app_id)
        .unwrap();

    // Agent in another team cannot fork Team A's private app.
    let err_foreign = apps.fork(
        &fixture.service,
        Some(&tab_b),
        ForkWorkspaceAppRequest {
            slug: "sprint-board".into(),
            ..Default::default()
        },
        7686,
    );
    assert!(matches!(err_foreign, Err(WorkspaceAppError::Forbidden(_))));

    // Agent in Team A forks `sprint-board` with default slug/dest/title (and no backend launch needed).
    let forked = apps
        .fork(
            &fixture.service,
            Some(&tab_a),
            ForkWorkspaceAppRequest {
                slug: "sprint-board".into(),
                scope: Some(AppScope::Team {
                    team_id: team_a.clone(),
                }),
                launch: false,
                ..Default::default()
            },
            7686,
        )
        .expect("fork bundled app");

    assert!(forked.instance.is_none());
    let saved_fork = &forked.saved_app;
    assert_eq!(saved_fork.slug, "sprint-board-fork");
    assert_eq!(saved_fork.title, "Sprint Board (fork)");
    assert!(saved_fork.bundled_by_team.is_none());
    assert!(saved_fork.bundled_by_plugin.is_none());
    assert_eq!(saved_fork.when, vec!["track team sprints"]);
    assert_eq!(saved_fork.cli, spec.cli);
    assert_eq!(saved_fork.skill.as_deref(), Some("sprint-board"));
    assert_eq!(
        saved_fork.forked_from,
        Some(AppForkProvenance {
            slug: "sprint-board".into(),
            revision: 1,
        })
    );

    // Default dest is `<workspace>/apps/sprint-board-fork/`, and stripped artifacts are excluded.
    let expected_dest = ws_dir
        .path()
        .join("apps")
        .join("sprint-board-fork")
        .canonicalize()
        .unwrap();
    let actual_dest = PathBuf::from(&forked.dir).canonicalize().unwrap();
    assert_eq!(actual_dest, expected_dest);
    assert!(actual_dest.join("index.html").is_file());
    assert!(actual_dest.join("app.js").is_file());
    assert!(!actual_dest.join("node_modules").exists());
    assert!(!actual_dest.join(".env").exists());
    assert!(!actual_dest.join(".env.local").exists());
    assert!(!actual_dest.join("state.db").exists());
    assert!(!actual_dest.join("data.sqlite").exists());
    assert!(!actual_dest.join("tls.key").exists());
    assert!(!actual_dest.join(store::MANIFEST_FILE).exists());

    // Backend env kept safe NODE_ENV and stripped secret OPENAI_API_KEY.
    let fork_env = &saved_fork.backend.as_ref().unwrap().env;
    assert_eq!(
        fork_env.get("NODE_ENV").map(String::as_str),
        Some("production")
    );
    assert!(!fork_env.contains_key("OPENAI_API_KEY"));

    // Capabilities projection marks original bundled (with fork hint) and fork editable with forked_from!
    let caps = apps.capabilities_projection(&fixture.service, Some(&tab_a));
    let orig_cap = caps.iter().find(|e| e.slug == "sprint-board").unwrap();
    assert!(!orig_cap.editable);
    assert_eq!(
        orig_cap.fork_hint.as_deref(),
        Some("domios app fork sprint-board")
    );
    assert!(orig_cap.forked_from.is_none());

    let fork_cap = caps.iter().find(|e| e.slug == "sprint-board-fork").unwrap();
    assert!(fork_cap.editable);
    assert!(fork_cap.fork_hint.is_none());
    assert_eq!(
        fork_cap.forked_from,
        Some(AppForkProvenance {
            slug: "sprint-board".into(),
            revision: 1,
        })
    );

    // Fork is editable: agent can edit `<dest>` and save/upgrade the fork while original stays untouched!
    fs::write(actual_dest.join("index.html"), "<h1>Custom Fork v2</h1>").unwrap();
    let upgraded_fork = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Sprint Board Custom".into()),
                icon: Some("layout".into()),
                description: Some("Customized sprint board".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.clone(),
                }),
                dir: Some(actual_dest.to_string_lossy().into_owned()),
                save: true,
                slug: Some("sprint-board-fork".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("agent can edit and save fork");
    assert_eq!(
        upgraded_fork.forked_from,
        Some(AppForkProvenance {
            slug: "sprint-board".into(),
            revision: 1,
        })
    );

    // Original stays untouched on disk.
    assert_eq!(
        fs::read_to_string(orig_dir.join("index.html")).unwrap(),
        "<h1>Original Sprint Board</h1>"
    );
}

#[test]
fn plugin_bundled_app_refuses_overwrite_with_fork_hint_and_forks_with_launch() {
    let (ws_dir, fixture, _ws_id, team_a, tab_a, _tab_b) = setup_workspace_fixture();
    let plugin_app_dir = tempfile::tempdir().unwrap();
    fs::write(
        plugin_app_dir.path().join("index.html"),
        "<h1>Plugin UI</h1>",
    )
    .unwrap();

    let desc = PluginBundledAppDescriptor {
        plugin_id: "demo-plugin".into(),
        plugin_display_name: "Demo Plugin".into(),
        slug: "demo-viewer".into(),
        title: "Demo Viewer".into(),
        description: "Bundled plugin viewer".into(),
        icon: "sparkles".into(),
        dir: plugin_app_dir.path().canonicalize().unwrap(),
        entry: "index.html".into(),
        open_handles: vec![],
        opens: vec![],
        backend: None,
    };
    fixture
        .service
        .ext::<BundledAppRegistryHandle>()
        .register("demo-plugin", Arc::new(vec![desc]));

    let apps = fixture.service.workspace_apps();
    let err = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Demo Viewer".into()),
                icon: Some("sparkles".into()),
                description: Some("Attempt overwrite".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.clone(),
                }),
                html: Some("<h1>No</h1>".into()),
                save: true,
                slug: Some("demo-viewer".into()),
                ..Default::default()
            },
            7686,
        )
        .unwrap_err();
    match err {
        WorkspaceAppError::AppBundledWithPlugin { message, .. } => {
            assert!(
                message.contains("domios app fork demo-viewer"),
                "expected fork hint, got: {message}"
            );
        }
        other => panic!("expected AppBundledWithPlugin, got {other:?}"),
    }

    let custom_dest = ws_dir.path().join("custom-fork");
    let forked = apps
        .fork(
            &fixture.service,
            Some(&tab_a),
            ForkWorkspaceAppRequest {
                slug: "demo-viewer".into(),
                new_slug: Some("my-viewer".into()),
                dir: Some(custom_dest.to_string_lossy().into_owned()),
                title: Some("My Viewer".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.clone(),
                }),
                workspace_id: None,
                launch: true,
            },
            7686,
        )
        .expect("fork plugin app with launch");

    assert_eq!(forked.saved_app.slug, "my-viewer");
    assert_eq!(forked.saved_app.title, "My Viewer");
    assert!(forked.saved_app.bundled_by_plugin.is_none());
    let inst = forked.instance.expect("launched instance");
    assert_eq!(inst.slug.as_deref(), Some("my-viewer"));
    assert_eq!(
        inst.forked_from,
        Some(AppForkProvenance {
            slug: "demo-viewer".into(),
            revision: 1,
        })
    );
    match &inst.source {
        WorkspaceAppSource::Dir { path, entry } => {
            assert_eq!(
                PathBuf::from(path).canonicalize().unwrap(),
                custom_dest.canonicalize().unwrap()
            );
            assert_eq!(entry, "index.html");
        }
        other => panic!("expected Dir source pointing to fork dest, got {other:?}"),
    }
}
