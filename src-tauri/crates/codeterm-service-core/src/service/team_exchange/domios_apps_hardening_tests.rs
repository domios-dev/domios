use std::collections::BTreeMap;
use std::path::Path;

use codeterm_team_package::PackageFormat;
use codeterm_types::team::Team;

use super::{bake, default_package, distill_request, private_context, run_pipeline};
use crate::multiplexer::state::MultiplexerState;
use crate::service::team_template_payload::{
    self, AppSetupSpec, Collected, CollectedTeamApp, TeamBundledAppSpec,
};
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::{
    store as app_store, AppBackendSpec, AppScope, ListAppsFilter, SavedWorkspaceApp,
    WorkspaceAppError, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};

#[test]
fn bake_preserves_app_bytes_strips_runtime_secrets_infers_python_venv_and_refuses_leaked_secrets() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().canonicalize().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("ScrubTeam".into(), None);
    let team = Team::new(&ws.id, 1);
    mux.upsert_team(team.clone());
    let fixture = ServiceFixture::new_at(mux, &data);

    let index_html = concat!(
        "<!doctype html><html><head>",
        "<link href=\"https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap\" rel=\"stylesheet\">",
        "<script src=\"https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.js\"></script>",
        "</head><body><script>const token = 1234567; console.log(token);</script></body></html>\n"
    );
    let package_lock = concat!(
        "{\n",
        "  \"name\": \"chart-app\",\n",
        "  \"lockfileVersion\": 3,\n",
        "  \"packages\": {\n",
        "    \"node_modules/@babel/core\": {\n",
        "      \"resolved\": \"https://registry.npmjs.org/@babel/core/-/core-7.24.0.tgz\",\n",
        "      \"integrity\": \"sha512-abcdef1234567890\"\n",
        "    }\n",
        "  }\n",
        "}\n"
    );

    let app_src = tempfile::tempdir().unwrap();
    std::fs::write(app_src.path().join("index.html"), index_html).unwrap();
    std::fs::write(
        app_src.path().join("package.json"),
        r#"{"name":"chart-app","dependencies":{"ws":"^8.0.0"}}"#,
    )
    .unwrap();
    std::fs::write(app_src.path().join("package-lock.json"), package_lock).unwrap();
    for stripped in [
        ".env",
        ".env.local",
        ".env.production",
        "data.db",
        "data.sqlite",
        "data.sqlite3",
        "data.sqlite-wal",
        "data.sqlite-shm",
        "server.log",
        "tls.pem",
        "private.key",
        "bundle.p12",
        "bundle.pfx",
        "node_modules/ws/index.js",
    ] {
        let full = app_src.path().join(stripped);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, b"SECRET_OR_RUNTIME_STATE").unwrap();
    }

    let team_scope = AppScope::Team {
        team_id: team.id.clone(),
    };
    app_store::save_dir_app(
        &data,
        app_src.path(),
        "index.html",
        SavedWorkspaceApp {
            id: "app_chart001".into(),
            slug: "chart-app".into(),
            workspace_id: ws.id.clone(),
            scope: team_scope.clone(),
            installed_scopes: vec![team_scope.clone()],
            bundled_by_team: Some(team.id.clone()),
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title: "Chart App".into(),
            description: "Charting dashboard".into(),
            icon: "chart".into(),
            open_handles: Vec::new(),
            opens: Vec::new(),
            embeds: Vec::new(),
            when: Vec::new(),
            cli: None,
            skill: None,
            forked_from: None,
            imported_from: None,
            revision: 1,
            source: WorkspaceAppSource::Dir {
                path: String::new(),
                entry: "index.html".into(),
            },
            backend: Some(AppBackendSpec {
                command: "node".into(),
                args: vec!["server.mjs".into()],
                cwd: Some(".".into()),
                env: BTreeMap::from([
                    ("NODE_ENV".into(), "production".into()),
                    ("OPENAI_API_KEY".into(), "sk-proj-secret1234567890".into()),
                ]),
                mount: "/api".into(),
                health_path: Some("/api/health".into()),
                startup_timeout_ms: None,
            }),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 300,
            updated_at: 300,
        },
    )
    .unwrap();

    // Also add a Python backend app with `.venv/` and `requirements.txt`.
    let py_src = tempfile::tempdir().unwrap();
    std::fs::write(py_src.path().join("index.html"), b"<h1>Py</h1>").unwrap();
    std::fs::write(
        py_src.path().join("requirements.txt"),
        b"fastapi==0.115.0\n",
    )
    .unwrap();
    std::fs::create_dir_all(py_src.path().join(".venv/bin")).unwrap();
    std::fs::write(py_src.path().join(".venv/bin/python"), b"stub").unwrap();
    app_store::save_dir_app(
        &data,
        py_src.path(),
        "index.html",
        SavedWorkspaceApp {
            id: "app_py000001".into(),
            slug: "py-tool".into(),
            workspace_id: ws.id.clone(),
            scope: team_scope.clone(),
            installed_scopes: vec![team_scope],
            bundled_by_team: Some(team.id.clone()),
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title: "Py Tool".into(),
            description: "Python backend app".into(),
            icon: "cpu".into(),
            open_handles: Vec::new(),
            opens: Vec::new(),
            embeds: Vec::new(),
            when: Vec::new(),
            cli: None,
            skill: None,
            forked_from: None,
            imported_from: None,
            revision: 1,
            source: WorkspaceAppSource::Dir {
                path: String::new(),
                entry: "index.html".into(),
            },
            backend: Some(AppBackendSpec {
                command: "python3".into(),
                args: vec!["server.py".into()],
                cwd: Some(".".into()),
                env: BTreeMap::new(),
                mount: "/api".into(),
                health_path: None,
                startup_timeout_ms: None,
            }),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 301,
            updated_at: 301,
        },
    )
    .unwrap();

    let collected = team_template_payload::collect(&fixture.service, &team.id, &BTreeMap::new())
        .expect("collect succeeds");
    let chart = collected
        .apps
        .iter()
        .find(|a| a.spec.slug == "chart-app")
        .expect("chart-app collected");
    let chart_paths: Vec<&str> = chart.files.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(
        chart_paths,
        vec!["index.html", "package-lock.json", "package.json"],
        "runtime state and secret files must be stripped"
    );
    assert_eq!(
        chart.spec.setup,
        Some(AppSetupSpec {
            command: "npm".into(),
            args: vec!["ci".into(), "--omit=dev".into(), "--ignore-scripts".into(),],
        })
    );
    let chart_env = &chart.spec.backend.as_ref().unwrap().env;
    assert_eq!(
        chart_env.get("NODE_ENV").map(String::as_str),
        Some("production")
    );
    assert!(
        !chart_env.contains_key("OPENAI_API_KEY"),
        "raw secret backend.env must never be exported"
    );
    assert_eq!(chart.secret_env_asks, vec!["OPENAI_API_KEY".to_string()]);

    let py_app = collected
        .apps
        .iter()
        .find(|a| a.spec.slug == "py-tool")
        .expect("py-tool collected");
    let py_setup = py_app
        .spec
        .setup
        .as_ref()
        .expect("python venv setup must be inferred");
    assert_eq!(py_setup.command, "python3");
    assert!(
        py_setup
            .args
            .iter()
            .any(|arg| arg.contains("'-m', 'venv', '.venv'")
                && arg.contains("'-m', 'pip', 'install', '-r', 'requirements.txt'")),
        "unexpected python setup args: {:?}",
        py_setup.args
    );

    let baked = bake(
        &distill_request(None),
        &[],
        default_package().unwrap(),
        collected,
    );
    assert!(
        baked
            .document
            .secrets
            .iter()
            .any(|s| s.name == "OPENAI_API_KEY"),
        "stripped backend.env secret key must become a package secret ask"
    );

    let exported = run_pipeline(baked, &private_context(), PackageFormat::Team, None)
        .expect("export succeeds with zero scrubber corruption");
    assert_eq!(
        exported
            .package
            .file_bytes("apps/chart-app/index.html")
            .unwrap(),
        index_html.as_bytes(),
        "CDN URL with @version and Google Fonts ?family= must stay byte-identical"
    );
    assert_eq!(
        exported
            .package
            .file_bytes("apps/chart-app/package-lock.json")
            .unwrap(),
        package_lock.as_bytes(),
        "package-lock.json with @scope URL must stay byte-identical"
    );

    // Real secret inside apps/** must refuse the bake and name the offending file.
    let mut leaked_pkg = exported.package;
    leaked_pkg.entries.insert(
        "apps/chart-app/index.html".into(),
        b"<script>const tok = 'ghp_abcdefghijklmnopqrstuvwxyz0123';</script>".to_vec(),
    );
    let err = run_pipeline(leaked_pkg, &private_context(), PackageFormat::Team, None)
        .err()
        .expect("bake must refuse leaked secret in app source");
    assert!(
        err.message.contains("apps/chart-app/index.html"),
        "error must name offending app file: {err}"
    );
}

#[test]
fn team_start_never_clobbers_other_teams_or_users_slug_and_team_close_cleans_up() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().canonicalize().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("SharedWs".into(), None);
    let team_a = Team::new(&ws.id, 1);
    let team_b = Team::new(&ws.id, 2);
    mux.upsert_team(team_a.clone());
    mux.upsert_team(team_b.clone());
    let fixture = ServiceFixture::new_at(mux, &data);

    // Existing personal/user saved app at slug `shared-board`.
    let user_src = tempfile::tempdir().unwrap();
    std::fs::write(user_src.path().join("index.html"), b"USER_APP_BYTES").unwrap();
    app_store::save_dir_app(
        &data,
        user_src.path(),
        "index.html",
        SavedWorkspaceApp {
            id: "app_user0001".into(),
            slug: "shared-board".into(),
            workspace_id: ws.id.clone(),
            scope: AppScope::General,
            installed_scopes: vec![AppScope::General],
            bundled_by_team: None,
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title: "User Board".into(),
            description: "Personal board".into(),
            icon: "layout".into(),
            open_handles: Vec::new(),
            opens: Vec::new(),
            embeds: Vec::new(),
            when: Vec::new(),
            cli: None,
            skill: None,
            forked_from: None,
            imported_from: None,
            revision: 1,
            source: WorkspaceAppSource::Dir {
                path: String::new(),
                entry: "index.html".into(),
            },
            backend: None,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 100,
            updated_at: 100,
        },
    )
    .unwrap();

    let pkg = bake(
        &distill_request(None),
        &[],
        default_package().unwrap(),
        Collected {
            apps: vec![
                CollectedTeamApp {
                    spec: TeamBundledAppSpec {
                        slug: "shared-board".into(),
                        title: "Bundled Shared".into(),
                        description: "Collides with user app".into(),
                        icon: "layout".into(),
                        dir: "apps/shared-board".into(),
                        entry: "index.html".into(),
                        auto_open: false,
                        open_handles: Vec::new(),
                        opens: Vec::new(),
                        when: Vec::new(),
                        cli: None,
                        skill: None,
                        backend: None,
                        setup: None,
                    },
                    files: vec![("index.html".into(), b"TEAM_SHARED_BYTES".to_vec())],
                    secret_env_asks: Vec::new(),
                },
                CollectedTeamApp {
                    spec: TeamBundledAppSpec {
                        slug: "team-board".into(),
                        title: "Team Board".into(),
                        description: "Team sprint board".into(),
                        icon: "layout".into(),
                        dir: "apps/team-board".into(),
                        entry: "index.html".into(),
                        auto_open: false,
                        open_handles: Vec::new(),
                        opens: Vec::new(),
                        when: Vec::new(),
                        cli: None,
                        skill: None,
                        backend: None,
                        setup: None,
                    },
                    files: vec![("index.html".into(), b"TEAM_A_OR_B_BYTES".to_vec())],
                    secret_env_asks: Vec::new(),
                },
            ],
            ..Default::default()
        },
    );

    let applied_a = team_template_payload::apply(&fixture.service, &team_a.id, &pkg, &[]);
    assert!(applied_a.failed.is_empty(), "{:?}", applied_a.failed);

    // User's `shared-board` must remain 100% untouched.
    let user_after_a = app_store::load_saved_app_by_slug(&data, "shared-board", None).unwrap();
    assert_eq!(user_after_a.title, "User Board");
    assert_eq!(user_after_a.bundled_by_team, None);
    let WorkspaceAppSource::Dir {
        path: user_path, ..
    } = &user_after_a.source
    else {
        panic!("expected Dir");
    };
    assert_eq!(
        std::fs::read(Path::new(user_path).join("index.html")).unwrap(),
        b"USER_APP_BYTES"
    );

    // Team A claimed `team-board`; Team B starting with the same slug must NOT overwrite Team A.
    let team_a_board = app_store::load_saved_app_by_slug(&data, "team-board", None).unwrap();
    assert_eq!(
        team_a_board.bundled_by_team.as_deref(),
        Some(team_a.id.as_str())
    );

    let applied_b = team_template_payload::apply(&fixture.service, &team_b.id, &pkg, &[]);
    assert!(applied_b.failed.is_empty(), "{:?}", applied_b.failed);

    let team_a_board_after = app_store::load_saved_app_by_slug(&data, "team-board", None).unwrap();
    assert_eq!(
        team_a_board_after.bundled_by_team.as_deref(),
        Some(team_a.id.as_str()),
        "Team B must never hijack Team A's bundled_by_team"
    );
    let team_b_apps = fixture
        .service
        .workspace_apps()
        .list(
            &fixture.service,
            &ListAppsFilter {
                team_id: Some(team_b.id.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .saved;
    assert_eq!(team_b_apps.len(), 2);
    assert!(
        team_b_apps
            .iter()
            .any(|app| app.slug.starts_with("team-board-")
                && app.bundled_by_team.as_deref() == Some(team_b.id.as_str())),
        "Team B should install under a deterministic disambiguated slug: {team_b_apps:?}"
    );

    // Closing Team A cleans up Team A's unshared bundled apps without touching user or Team B.
    let cleaned = crate::service::workspace_apps::WorkspaceAppsRegistry::cleanup_team_bundled_apps(
        &data, &team_a.id,
    )
    .unwrap();
    assert_eq!(cleaned, 2);
    assert!(app_store::load_saved_app_by_slug(&data, "team-board", None).is_err());
    assert!(app_store::load_saved_app_by_slug(&data, "shared-board", None).is_ok());
    let team_b_after_close = fixture
        .service
        .workspace_apps()
        .list(
            &fixture.service,
            &ListAppsFilter {
                team_id: Some(team_b.id.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .saved;
    assert_eq!(team_b_after_close.len(), 2);
}

#[test]
fn failed_setup_in_staging_leaves_existing_working_app_untouched() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().canonicalize().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("StageWs".into(), None);
    let team = Team::new(&ws.id, 1);
    mux.upsert_team(team.clone());
    let fixture = ServiceFixture::new_at(mux, &data);

    let v1_pkg = bake(
        &distill_request(None),
        &[],
        default_package().unwrap(),
        Collected {
            apps: vec![CollectedTeamApp {
                spec: TeamBundledAppSpec {
                    slug: "live-app".into(),
                    title: "Live App v1".into(),
                    description: "Working version".into(),
                    icon: "rocket".into(),
                    dir: "apps/live-app".into(),
                    entry: "index.html".into(),
                    auto_open: false,
                    open_handles: Vec::new(),
                    opens: Vec::new(),
                    when: Vec::new(),
                    cli: None,
                    skill: None,
                    backend: None,
                    setup: None,
                },
                files: vec![("index.html".into(), b"<h1>Working v1</h1>".to_vec())],
                secret_env_asks: Vec::new(),
            }],
            ..Default::default()
        },
    );
    let ok_apply = team_template_payload::apply(&fixture.service, &team.id, &v1_pkg, &[]);
    assert!(ok_apply.failed.is_empty(), "{:?}", ok_apply.failed);

    let v2_failing_pkg = bake(
        &distill_request(None),
        &[],
        default_package().unwrap(),
        Collected {
            apps: vec![CollectedTeamApp {
                spec: TeamBundledAppSpec {
                    slug: "live-app".into(),
                    title: "Live App v2".into(),
                    description: "Broken setup version".into(),
                    icon: "rocket".into(),
                    dir: "apps/live-app".into(),
                    entry: "index.html".into(),
                    auto_open: false,
                    open_handles: Vec::new(),
                    opens: Vec::new(),
                    when: Vec::new(),
                    cli: None,
                    skill: None,
                    backend: None,
                    setup: Some(AppSetupSpec {
                        command: "domios-nonexistent-setup-binary-xyz".into(),
                        args: vec!["--fail".into()],
                    }),
                },
                files: vec![("index.html".into(), b"<h1>Broken v2</h1>".to_vec())],
                secret_env_asks: Vec::new(),
            }],
            ..Default::default()
        },
    );
    let failed_apply =
        team_template_payload::apply(&fixture.service, &team.id, &v2_failing_pkg, &[]);
    assert_eq!(failed_apply.failed.len(), 1);
    assert_eq!(failed_apply.failed[0].id, "app:live-app");

    // Existing working v1 app must still be intact on disk and in manifest!
    let still_v1 = app_store::load_saved_app_by_slug(&data, "live-app", None).unwrap();
    assert_eq!(still_v1.title, "Live App v1");
    let WorkspaceAppSource::Dir { path, .. } = &still_v1.source else {
        panic!("expected Dir");
    };
    assert_eq!(
        std::fs::read(Path::new(path).join("index.html")).unwrap(),
        b"<h1>Working v1</h1>"
    );

    // No leaked temporary staging folders left behind under `<data>/apps/`.
    let leftover_staging: Vec<_> = std::fs::read_dir(app_store::global_saved_apps_root(&data))
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(".tmp-"))
        .collect();
    assert!(
        leftover_staging.is_empty(),
        "staging directories must be cleaned up on failure: {leftover_staging:?}"
    );
}

#[test]
fn agent_save_and_open_save_enforce_slug_ownership_and_bundled_by_team() {
    use crate::service::workspace_apps::{OpenWorkspaceAppRequest, SaveWorkspaceAppRequest};

    let root = tempfile::tempdir().unwrap();
    let data = root.path().canonicalize().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("OwnWs".into(), Some(data.to_string_lossy().into_owned()));
    let team_a = Team::new(&ws.id, 1);
    let team_b = Team::new(&ws.id, 2);
    mux.upsert_team(team_a.clone());
    mux.upsert_team(team_b.clone());
    let tab_a = mux.create_tab(&ws.id).unwrap();
    let tab_b = mux.create_tab(&ws.id).unwrap();
    mux.get_tab_mut(&tab_a).unwrap().team_id = Some(team_a.id.clone());
    mux.get_tab_mut(&tab_b).unwrap().team_id = Some(team_b.id.clone());
    let fixture = ServiceFixture::new_at(mux, &data);
    let apps = fixture.service.workspace_apps();

    // Team A opens & saves `team-a-tool` bundled to Team A.
    let saved_a = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Team A Tool".into()),
                icon: Some("wrench".into()),
                description: Some("Owned by Team A".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.id.clone(),
                }),
                bundled_by_team: Some(team_a.id.clone()),
                url: Some("http://127.0.0.1:4600".into()),
                save: true,
                slug: Some("team-a-tool".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("team A saves its own bundled app");
    assert_eq!(saved_a.slug.as_deref(), Some("team-a-tool"));

    // Team B cannot overwrite `team-a-tool` via `open --save --slug`.
    let hijack_open = apps.open(
        &fixture.service,
        Some(&tab_b),
        OpenWorkspaceAppRequest {
            title: Some("Hijacked".into()),
            icon: Some("wrench".into()),
            description: Some("Unauthorized overwrite".into()),
            scope: Some(AppScope::Team {
                team_id: team_b.id.clone(),
            }),
            url: Some("http://127.0.0.1:4601".into()),
            save: true,
            slug: Some("team-a-tool".into()),
            ..Default::default()
        },
        7686,
    );
    assert!(
        matches!(hijack_open, Err(WorkspaceAppError::Forbidden(_))),
        "expected Forbidden overwriting another team's slug via open --save, got {hijack_open:?}"
    );

    // Team B cannot forge `bundled_by_team` for Team A on `open --save`.
    let forge_open = apps.open(
        &fixture.service,
        Some(&tab_b),
        OpenWorkspaceAppRequest {
            title: Some("Forged".into()),
            icon: Some("wrench".into()),
            description: Some("Forged bundle".into()),
            scope: Some(AppScope::Team {
                team_id: team_b.id.clone(),
            }),
            bundled_by_team: Some(team_a.id.clone()),
            url: Some("http://127.0.0.1:4602".into()),
            save: true,
            slug: Some("team-b-forged".into()),
            ..Default::default()
        },
        7686,
    );
    assert!(
        matches!(forge_open, Err(WorkspaceAppError::Forbidden(_))),
        "expected Forbidden forging bundled_by_team, got {forge_open:?}"
    );

    // Team B opens an ephemeral app and tries to `save` over `team-a-tool` or forge `bundled_by_team`.
    let inst_b = apps
        .open(
            &fixture.service,
            Some(&tab_b),
            OpenWorkspaceAppRequest {
                title: Some("Team B App".into()),
                icon: Some("wrench".into()),
                description: Some("Owned by Team B".into()),
                scope: Some(AppScope::Team {
                    team_id: team_b.id.clone(),
                }),
                url: Some("http://127.0.0.1:4603".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open team B app");
    let hijack_save = apps.save(
        &fixture.service,
        Some(&tab_b),
        &inst_b.app_id,
        SaveWorkspaceAppRequest {
            slug: "team-a-tool".into(),
            ..Default::default()
        },
    );
    assert!(
        matches!(hijack_save, Err(WorkspaceAppError::Forbidden(_))),
        "expected Forbidden overwriting another team's slug via save, got {hijack_save:?}"
    );
    let forge_save = apps.save(
        &fixture.service,
        Some(&tab_b),
        &inst_b.app_id,
        SaveWorkspaceAppRequest {
            slug: "team-b-own".into(),
            bundled_by_team: Some(team_a.id.clone()),
            ..Default::default()
        },
    );
    assert!(
        matches!(forge_save, Err(WorkspaceAppError::Forbidden(_))),
        "expected Forbidden forging bundled_by_team via save, got {forge_save:?}"
    );

    // Team A's saved app stays intact.
    let intact = app_store::load_saved_app_by_slug(&data, "team-a-tool", None).unwrap();
    assert_eq!(intact.title, "Team A Tool");
    assert_eq!(intact.bundled_by_team.as_deref(), Some(team_a.id.as_str()));
}
