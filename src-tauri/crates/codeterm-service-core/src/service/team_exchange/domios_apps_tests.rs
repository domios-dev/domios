use std::collections::BTreeMap;
use std::path::Path;

use codeterm_team_package::contracts::TemplateProvenance;
use codeterm_team_package::{
    check_archive, check_folder, check_yaml, payload_items, CheckOptions, ExtensionValue,
    PackageFormat,
};
use codeterm_types::team::Team;

use super::{
    bake, default_package, distill_request, inline_reference, private_context, round_trip,
    run_pipeline, TemplateLibrary,
};
use crate::multiplexer::state::MultiplexerState;
use crate::service::team_template_payload::{
    self, domios_apps, AppSetupSpec, Collected, CollectedTeamApp, TeamBundledAppSpec,
};
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::{
    store as app_store, AppBackendSpec, AppScope, ListAppsFilter, SavedWorkspaceApp,
    WorkspaceAppError, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};

#[test]
fn bundled_workspace_apps_pack_validate_strict_atp_and_materialize_on_fresh_team() {
    let root_a = tempfile::tempdir().unwrap();
    let data_a = root_a.path().canonicalize().unwrap();
    let mut mux_a = MultiplexerState::empty();
    let ws_a = mux_a.create_workspace("TeamA".into(), None);
    let team_a = Team::new(&ws_a.id, 1);
    mux_a.upsert_team(team_a.clone());
    let fixture_a = ServiceFixture::new_at(mux_a, &data_a);

    let knowledge_a = data_a.join("teams").join(&team_a.id).join("knowledge");
    std::fs::create_dir_all(knowledge_a.join("notes")).unwrap();
    std::fs::write(knowledge_a.join("notes/brief.md"), b"# Team brief\n").unwrap();

    let app_src = tempfile::tempdir().unwrap();
    std::fs::write(
        app_src.path().join("index.html"),
        b"<!doctype html><html><body>Office 3D</body></html>",
    )
    .unwrap();
    std::fs::write(
        app_src.path().join("server.mjs"),
        b"export function start() { return 'ok'; }\n",
    )
    .unwrap();
    let binary_bytes: Vec<u8> = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF];
    std::fs::create_dir_all(app_src.path().join("assets")).unwrap();
    std::fs::write(app_src.path().join("assets/sprite.png"), &binary_bytes).unwrap();

    let backend_spec = AppBackendSpec {
        command: "node".into(),
        args: vec!["server.mjs".into()],
        cwd: Some(".".into()),
        env: BTreeMap::from([("NODE_ENV".into(), "production".into())]),
        mount: "/api".into(),
        health_path: Some("/api/health".into()),
        startup_timeout_ms: Some(10_000),
    };
    let team_a_scope = AppScope::Team {
        team_id: team_a.id.clone(),
    };
    app_store::save_dir_app(
        &data_a,
        app_src.path(),
        "index.html",
        SavedWorkspaceApp {
            id: "app_office01".into(),
            slug: "agent-office-3d".into(),
            workspace_id: ws_a.id.clone(),
            scope: team_a_scope.clone(),
            installed_scopes: vec![team_a_scope.clone()],
            bundled_by_team: Some(team_a.id.clone()),
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title: "Agent Office 3D".into(),
            description: "Live 3D office for this team".into(),
            icon: "gamepad".into(),
            open_handles: vec!["scene".into()],
            opens: Vec::new(),
            embeds: Vec::new(),
            when: vec![
                "show live 3d office".into(),
                "visualize team activity".into(),
            ],
            cli: Some(crate::service::workspace_apps::AppCliSpec {
                command: "office-cli".into(),
                entry: None,
                runtime: None,
                help: Some("office-cli --help".into()),
            }),
            skill: Some("agent-office-3d".into()),
            forked_from: None,
            imported_from: None,
            revision: 1,
            source: WorkspaceAppSource::Dir {
                path: String::new(),
                entry: "index.html".into(),
            },
            backend: Some(backend_spec.clone()),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 100,
            updated_at: 100,
        },
    )
    .unwrap();

    // External URL-only and plugin-bundled apps must be excluded when packing.
    app_store::save_url_app(
        &data_a,
        SavedWorkspaceApp {
            id: "app_url00001".into(),
            slug: "dev-vite".into(),
            workspace_id: ws_a.id.clone(),
            scope: team_a_scope.clone(),
            installed_scopes: vec![team_a_scope.clone()],
            bundled_by_team: None,
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title: "Dev Vite".into(),
            description: "External local server".into(),
            icon: "globe".into(),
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
                url: "http://127.0.0.1:5173".into(),
                watch_path: None,
            },
            backend: None,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 101,
            updated_at: 101,
        },
    )
    .unwrap();
    app_store::save_dir_app(
        &data_a,
        app_src.path(),
        "index.html",
        SavedWorkspaceApp {
            id: "app_plug0001".into(),
            slug: "plugin-owned".into(),
            workspace_id: ws_a.id.clone(),
            scope: team_a_scope.clone(),
            installed_scopes: vec![team_a_scope.clone()],
            bundled_by_team: None,
            bundled_by_plugin: Some("dev.domios.plugin".into()),
            bundled_by_plugin_name: Some("Demo Plugin".into()),
            channel_version: None,
            core: false,
            audience: None,
            title: "Plugin Owned".into(),
            description: "Shipped by plugin".into(),
            icon: "box".into(),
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
            created_at: 102,
            updated_at: 102,
        },
    )
    .unwrap();

    let collected = team_template_payload::collect(
        &fixture_a.service,
        &team_a.id,
        &BTreeMap::from([("notes/brief.md".into(), "Team brief".into())]),
    )
    .expect("collect succeeds");
    assert_eq!(collected.apps.len(), 1, "only the directory Team app packs");
    assert_eq!(collected.apps[0].spec.slug, "agent-office-3d");
    assert!(
        collected.apps[0]
            .files
            .iter()
            .all(|(p, _)| p != app_store::MANIFEST_FILE),
        "host-local domios-app.json must never be packed"
    );

    let mut base = default_package().unwrap().clone();
    base.extensions.insert(
        "x-vendor-keep".into(),
        ExtensionValue::Scalar {
            text: "retained".into(),
            plain: false,
        },
    );
    let baked = bake(&distill_request(None), &[], &base, collected);
    assert!(baked.extensions.contains_key("x-vendor-keep"));

    let export_dir = tempfile::tempdir().unwrap();
    let zip_path = export_dir.path().join("office.team");
    let exported_zip = run_pipeline(
        baked.clone(),
        &private_context(),
        PackageFormat::Team,
        Some(zip_path.clone()),
    )
    .expect("team archive export succeeds");
    assert!(exported_zip.check.valid);
    let zip_bytes = std::fs::read(&zip_path).unwrap();
    let checked_zip = check_archive(&zip_bytes, &CheckOptions::default());
    assert!(
        checked_zip.report.valid && checked_zip.report.diagnostics.iter().all(|d| !d.is_error()),
        "unmodified ATP check_archive must pass with 0 errors: {:?}",
        checked_zip.report.diagnostics
    );
    let imported_from_zip = checked_zip.package.expect("checked zip package");
    assert!(
        payload_items(&imported_from_zip)
            .iter()
            .any(|item| item.id == "file:apps/agent-office-3d/server.mjs" && item.executable),
        "executable app scripts must be flagged in payload_items"
    );

    let folder_path = export_dir.path().join("office-folder");
    run_pipeline(
        baked.clone(),
        &private_context(),
        PackageFormat::Folder,
        Some(folder_path.clone()),
    )
    .expect("folder export succeeds");
    let checked_folder = check_folder(&folder_path, &CheckOptions::default());
    assert!(
        checked_folder.report.valid
            && checked_folder
                .report
                .diagnostics
                .iter()
                .all(|d| !d.is_error()),
        "unmodified ATP check_folder must pass with 0 errors: {:?}",
        checked_folder.report.diagnostics
    );

    let yaml_err = run_pipeline(baked, &private_context(), PackageFormat::Yaml, None)
        .err()
        .expect("binary app asset must refuse one-file yaml");
    assert!(yaml_err.message.contains("--format team"), "{yaml_err}");

    let lib_dir = tempfile::tempdir().unwrap();
    let library = TemplateLibrary::new(lib_dir.path().canonicalize().unwrap());
    library
        .save(&imported_from_zip, TemplateProvenance::Imported)
        .unwrap();
    let (loaded_pkg, _) = library
        .load(&imported_from_zip.document.name, Some("1.0.0"))
        .unwrap();
    assert_eq!(
        domios_apps::parse_x_domios_apps(&loaded_pkg.extensions).unwrap(),
        domios_apps::parse_x_domios_apps(&imported_from_zip.extensions).unwrap()
    );

    let root_b = tempfile::tempdir().unwrap();
    let data_b = root_b.path().canonicalize().unwrap();
    let mut mux_b = MultiplexerState::empty();
    let ws_b = mux_b.create_workspace("TeamB".into(), None);
    let team_b = Team::new(&ws_b.id, 2);
    mux_b.upsert_team(team_b.clone());
    let fixture_b = ServiceFixture::new_at(mux_b, &data_b);

    let applied = team_template_payload::apply(&fixture_b.service, &team_b.id, &loaded_pkg, &[]);
    assert!(
        applied.failed.is_empty(),
        "apply failed: {:?}",
        applied.failed
    );
    assert!(applied.applied.contains(&"app:agent-office-3d".to_string()));
    assert!(applied.applied.contains(&"file:notes/brief.md".to_string()));

    let knowledge_b = data_b.join("teams").join(&team_b.id).join("knowledge");
    assert!(knowledge_b.join("notes/brief.md").is_file());
    assert!(
        !knowledge_b.join("apps").exists(),
        "app files must never pollute teams/<team_b>/knowledge/"
    );

    let snapshot = fixture_b
        .service
        .workspace_apps()
        .list(
            &fixture_b.service,
            &ListAppsFilter {
                team_id: Some(team_b.id.clone()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(snapshot.saved.len(), 1);
    let installed = &snapshot.saved[0];
    assert_eq!(installed.slug, "agent-office-3d");
    assert_eq!(
        installed.bundled_by_team.as_deref(),
        Some(team_b.id.as_str())
    );
    assert_eq!(
        installed.scope,
        AppScope::Team {
            team_id: team_b.id.clone()
        }
    );
    assert_eq!(
        installed.installed_scopes,
        vec![AppScope::Team {
            team_id: team_b.id.clone()
        }]
    );
    assert_eq!(installed.title, "Agent Office 3D");
    assert_eq!(installed.description, "Live 3D office for this team");
    assert_eq!(installed.icon, "gamepad");
    assert_eq!(installed.open_handles, vec!["scene".to_string()]);
    assert_eq!(
        installed.when,
        vec![
            "show live 3d office".to_string(),
            "visualize team activity".to_string()
        ]
    );
    assert_eq!(
        installed.cli,
        Some(crate::service::workspace_apps::AppCliSpec {
            command: "office-cli".into(),
            entry: None,
            runtime: None,
            help: Some("office-cli --help".into()),
        })
    );
    assert_eq!(installed.skill.as_deref(), Some("agent-office-3d"));
    assert_eq!(installed.backend.as_ref(), Some(&backend_spec));

    let WorkspaceAppSource::Dir { path, entry } = &installed.source else {
        panic!("expected Dir source");
    };
    assert_eq!(entry, "index.html");
    assert_eq!(
        std::fs::read(Path::new(path).join("index.html")).unwrap(),
        b"<!doctype html><html><body>Office 3D</body></html>"
    );
    assert_eq!(
        std::fs::read(Path::new(path).join("server.mjs")).unwrap(),
        b"export function start() { return 'ok'; }\n"
    );
    assert_eq!(
        std::fs::read(Path::new(path).join("assets/sprite.png")).unwrap(),
        binary_bytes
    );

    let delete_err = fixture_b
        .service
        .workspace_apps()
        .delete_saved(&fixture_b.service, None, None, "agent-office-3d")
        .unwrap_err();
    assert!(
        matches!(delete_err, WorkspaceAppError::AppBundledWithTeam { .. }),
        "delete_saved must refuse bundled team app, got: {delete_err:?}"
    );
}

#[test]
fn packing_strips_dependency_build_vcs_artifacts_and_populates_setup_in_valid_atp_archive() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().canonicalize().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("DepsTeam".into(), None);
    let team = Team::new(&ws.id, 1);
    mux.upsert_team(team.clone());
    let fixture = ServiceFixture::new_at(mux, &data);

    let app_src = tempfile::tempdir().unwrap();
    let keep_files = [
        ("index.html", "<!doctype html><h1>Monitor</h1>\n"),
        ("server.mjs", "console.log('monitor');\n"),
        (
            "package.json",
            r#"{"name":"monitor","dependencies":{"ws":"^8.0.0"}}"#,
        ),
        ("package-lock.json", r#"{"lockfileVersion":3}"#),
        ("requirements.txt", "fastapi==0.115.0\n"),
    ];
    for (rel, body) in keep_files {
        std::fs::write(app_src.path().join(rel), body).unwrap();
    }

    let stripped_files = [
        "node_modules/ws/index.js",
        "sub/node_modules/pkg/index.js",
        ".venv/bin/python",
        "venv/lib/mod.py",
        "__pycache__/server.cpython-312.pyc",
        "api/__pycache__/util.pyo",
        "target/debug/app",
        ".git/HEAD",
        ".next/cache/build.json",
        ".turbo/cache.log",
        ".DS_Store",
        "Thumbs.db",
        "api/stale.pyc",
        "api/stale.pyo",
    ];
    for rel in stripped_files {
        let full = app_src.path().join(rel);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, b"artifact").unwrap();
    }

    let team_scope = AppScope::Team {
        team_id: team.id.clone(),
    };
    app_store::save_dir_app(
        &data,
        app_src.path(),
        "index.html",
        SavedWorkspaceApp {
            id: "app_deps0001".into(),
            slug: "host-monitor".into(),
            workspace_id: ws.id.clone(),
            scope: team_scope.clone(),
            installed_scopes: vec![team_scope],
            bundled_by_team: Some(team.id.clone()),
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title: "Host Monitor".into(),
            description: "Backend app with dependencies".into(),
            icon: "monitor".into(),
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
                env: BTreeMap::new(),
                mount: "/api".into(),
                health_path: Some("/api/health".into()),
                startup_timeout_ms: Some(10_000),
            }),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 200,
            updated_at: 200,
        },
    )
    .unwrap();

    let collected = team_template_payload::collect(&fixture.service, &team.id, &BTreeMap::new())
        .expect("collect succeeds");
    assert_eq!(collected.apps.len(), 1);
    let app = &collected.apps[0];
    let kept: Vec<&str> = app.files.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(
        kept,
        vec![
            "index.html",
            "package-lock.json",
            "package.json",
            "requirements.txt",
            "server.mjs",
        ]
    );
    assert_eq!(
        app.spec.setup,
        Some(AppSetupSpec {
            command: "npm".into(),
            args: vec![
                "ci".into(),
                "--omit=dev".into(),
                "--ignore-scripts".into(),
            ],
        }),
        "node_modules + package.json dependencies + package-lock.json auto-populates npm ci --omit=dev --ignore-scripts"
    );

    let baked = bake(
        &distill_request(None),
        &[],
        default_package().unwrap(),
        collected,
    );
    let export_dir = tempfile::tempdir().unwrap();
    let zip_path = export_dir.path().join("deps.team");
    run_pipeline(
        baked,
        &private_context(),
        PackageFormat::Team,
        Some(zip_path.clone()),
    )
    .expect("export succeeds");
    let checked = check_archive(&std::fs::read(&zip_path).unwrap(), &CheckOptions::default());
    assert!(
        checked.report.valid && checked.report.diagnostics.iter().all(|d| !d.is_error()),
        "unmodified ATP check_archive must pass with 0 errors: {:?}",
        checked.report.diagnostics
    );
    let unpacked = checked.package.unwrap();
    let decoded = domios_apps::parse_x_domios_apps(&unpacked.extensions).unwrap();
    assert_eq!(decoded.len(), 1);
    assert_eq!(
        decoded[0].setup,
        Some(AppSetupSpec {
            command: "npm".into(),
            args: vec!["ci".into(), "--omit=dev".into(), "--ignore-scripts".into(),],
        })
    );

    // Without `package-lock.json`, auto-populated setup falls back to `npm install --omit=dev --ignore-scripts`.
    let saved_dir = app_store::global_saved_app_dir(&data, "host-monitor").unwrap();
    std::fs::remove_file(saved_dir.join("package-lock.json")).unwrap();
    let collected_no_lock =
        team_template_payload::collect(&fixture.service, &team.id, &BTreeMap::new()).unwrap();
    assert_eq!(
        collected_no_lock.apps[0].spec.setup,
        Some(AppSetupSpec {
            command: "npm".into(),
            args: vec![
                "install".into(),
                "--omit=dev".into(),
                "--ignore-scripts".into(),
            ],
        })
    );
}

#[test]
fn utf8_bundled_app_round_trips_through_one_file_yaml_and_failed_setup_reports_cleanly() {
    let base = default_package().unwrap().clone();
    let collected = Collected {
        apps: vec![CollectedTeamApp {
            spec: TeamBundledAppSpec {
                slug: "status-board".into(),
                title: "Status Board".into(),
                description: "Live UTF-8 status board".into(),
                icon: "layout".into(),
                dir: "apps/status-board".into(),
                entry: "index.html".into(),
                auto_open: false,
                open_handles: vec!["status".into()],
                opens: Vec::new(),
                when: vec!["check team status board".into()],
                cli: Some(crate::service::workspace_apps::AppCliSpec {
                    command: "sb".into(),
                    entry: None,
                    runtime: None,
                    help: Some("sb --help".into()),
                }),
                skill: Some("status-board".into()),
                backend: None,
                setup: None,
            },
            files: vec![(
                "index.html".into(),
                b"<!doctype html><h1>Status</h1>\n".to_vec(),
            )],
            secret_env_asks: Vec::new(),
        }],
        ..Default::default()
    };
    let baked = bake(&distill_request(None), &[], &base, collected);
    let yaml_bytes = round_trip(baked, PackageFormat::Yaml, "status-board.team.yaml");
    let yaml_text = String::from_utf8(yaml_bytes[0].1.clone()).unwrap();
    let checked = check_yaml(&yaml_text, &CheckOptions::default());
    assert!(
        checked.report.valid && checked.report.diagnostics.iter().all(|d| !d.is_error()),
        "unmodified ATP check_yaml must pass with 0 errors: {:?}",
        checked.report.diagnostics
    );
    let pkg = checked.package.unwrap();
    assert_eq!(
        domios_apps::parse_x_domios_apps(&pkg.extensions)
            .unwrap()
            .len(),
        1
    );

    let root = tempfile::tempdir().unwrap();
    let data = root.path().canonicalize().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("YamlTeam".into(), None);
    let team = Team::new(&ws.id, 1);
    mux.upsert_team(team.clone());
    let fixture = ServiceFixture::new_at(mux, &data);

    let applied = team_template_payload::apply(&fixture.service, &team.id, &pkg, &[]);
    assert!(applied.failed.is_empty(), "{:?}", applied.failed);
    let snap = fixture
        .service
        .workspace_apps()
        .list(
            &fixture.service,
            &ListAppsFilter {
                team_id: Some(team.id.clone()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(snap.saved.len(), 1);
    assert_eq!(snap.saved[0].slug, "status-board");
    assert_eq!(snap.saved[0].when, vec!["check team status board"]);
    assert_eq!(
        snap.saved[0].cli,
        Some(crate::service::workspace_apps::AppCliSpec {
            command: "sb".into(),
            entry: None,
            runtime: None,
            help: Some("sb --help".into()),
        })
    );
    assert_eq!(snap.saved[0].skill.as_deref(), Some("status-board"));
    assert_eq!(
        snap.saved[0].scope,
        AppScope::Team {
            team_id: team.id.clone()
        }
    );

    // Failed setup reports cleanly in PayloadApplyResult.failed without panicking.
    let bad_setup_pkg = bake(
        &distill_request(None),
        &[],
        &base,
        Collected {
            apps: vec![CollectedTeamApp {
                spec: TeamBundledAppSpec {
                    slug: "broken-setup".into(),
                    title: "Broken Setup".into(),
                    description: "Setup command does not exist".into(),
                    icon: "wrench".into(),
                    dir: "apps/broken-setup".into(),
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
                        args: vec!["--install".into()],
                    }),
                },
                files: vec![("index.html".into(), b"<h1>hi</h1>".to_vec())],
                secret_env_asks: Vec::new(),
            }],
            ..Default::default()
        },
    );
    let failed_apply =
        team_template_payload::apply(&fixture.service, &team.id, &bad_setup_pkg, &[]);
    assert_eq!(failed_apply.failed.len(), 1);
    assert_eq!(failed_apply.failed[0].id, "app:broken-setup");

    // Plain package without `x-domios` continues to work identically.
    let mut plain = inline_reference();
    plain.document.skills.clear();
    plain.document.automation.clear();
    assert!(domios_apps::parse_x_domios_apps(&plain.extensions)
        .unwrap()
        .is_empty());
    let team_plain = Team::new(&ws.id, 2);
    fixture.service.mux.write().upsert_team(team_plain.clone());
    let plain_applied = team_template_payload::apply(&fixture.service, &team_plain.id, &plain, &[]);
    assert!(
        plain_applied.failed.is_empty(),
        "{:?}",
        plain_applied.failed
    );
    assert!(plain_applied
        .applied
        .iter()
        .all(|id| !id.starts_with("app:")));
}
