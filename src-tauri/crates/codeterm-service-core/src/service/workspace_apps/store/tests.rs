use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};

use super::*;
use crate::service::workspace_apps::types::{
    AppBackendSpec, AppScope, SavedWorkspaceApp, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};

fn sample_manifest(slug: &str) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: "app_test0001".into(),
        slug: slug.into(),
        workspace_id: "ws_1".into(),
        scope: AppScope::General,
        installed_scopes: vec![AppScope::General],
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: false,
        audience: None,
        title: "Demo".into(),
        description: "Demo app".into(),
        icon: "box".into(),
        open_handles: vec![],
        opens: vec![],
        embeds: vec![],
        when: vec![],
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
        created_at: 1,
        updated_at: 1,
    }
}

#[test]
fn lifecycle_inventory_preserves_duplicate_slugs_and_rejects_unknown_state() {
    let data = tempfile::tempdir().unwrap();
    let global = data.path().join("apps").join("shared");
    let legacy = data
        .path()
        .join("workspaces")
        .join("ws_1")
        .join("apps")
        .join("shared");
    fs::create_dir_all(&global).unwrap();
    fs::create_dir_all(&legacy).unwrap();
    let mut team_app = sample_manifest("shared");
    team_app.scope = AppScope::Team {
        team_id: "team_a".into(),
    };
    write_manifest(&global, &sample_manifest("shared")).unwrap();
    write_manifest(&legacy, &team_app).unwrap();
    let apps = inventory_saved_apps(data.path()).unwrap();
    assert_eq!(apps.len(), 2);
    assert!(apps.iter().any(|app| app.scope == team_app.scope));

    team_app.scope = AppScope::Team {
        team_id: String::new(),
    };
    write_manifest(&legacy, &team_app).unwrap();
    assert!(inventory_saved_apps(data.path()).is_err());
    fs::write(legacy.join(MANIFEST_FILE), "invalid").unwrap();
    assert!(inventory_saved_apps(data.path()).is_err());
    fs::remove_dir_all(data.path().join("workspaces")).unwrap();
    assert!(inventory_saved_apps(data.path()).is_err());
}

#[test]
fn copy_dir_bounded_skips_dependency_vcs_and_os_artifacts() {
    let data = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();

    fs::write(src.path().join("index.html"), "<h1>Hi</h1>").unwrap();
    fs::write(src.path().join("package.json"), "{}").unwrap();
    fs::write(src.path().join(".DS_Store"), "junk").unwrap();
    fs::write(src.path().join("Thumbs.db"), "junk").unwrap();

    // Put > MAX_SAVE_FILES inside node_modules so save would fail if not skipped.
    let nm = src.path().join("node_modules").join("pkg");
    fs::create_dir_all(&nm).unwrap();
    for i in 0..=MAX_SAVE_FILES {
        fs::write(nm.join(format!("f{i}.js")), "module.exports = 1;").unwrap();
    }

    for skipped_dir in [".venv", "venv", "__pycache__", ".git", "target"] {
        let dir = src.path().join(skipped_dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("artifact.dat"), "ignored").unwrap();
    }

    let nested = src.path().join("src");
    fs::create_dir_all(&nested).unwrap();
    fs::write(nested.join("app.js"), "console.log('ok');").unwrap();
    fs::write(nested.join(".DS_Store"), "nested junk").unwrap();
    fs::create_dir_all(nested.join("__pycache__")).unwrap();
    fs::write(nested.join("__pycache__").join("a.pyc"), "bytecode").unwrap();

    let (saved_dir, _manifest) = save_dir_app(
        data.path(),
        src.path(),
        "index.html",
        sample_manifest("filtered-app"),
    )
    .expect("save should succeed once skipped directories are ignored");

    assert!(saved_dir.join("index.html").is_file());
    assert!(saved_dir.join("package.json").is_file());
    assert!(saved_dir.join("src").join("app.js").is_file());
    assert!(!saved_dir.join(".DS_Store").exists());
    assert!(!saved_dir.join("Thumbs.db").exists());
    assert!(!saved_dir.join("src").join(".DS_Store").exists());
    assert!(!saved_dir.join("src").join("__pycache__").exists());
    for skipped_dir in [
        "node_modules",
        ".venv",
        "venv",
        "__pycache__",
        ".git",
        "target",
    ] {
        assert!(
            !saved_dir.join(skipped_dir).exists(),
            "expected '{skipped_dir}' to be skipped during save"
        );
    }
}

#[test]
fn save_dir_app_with_hooks_triggers_on_commit_failed_when_commit_fails() {
    let data = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    fs::write(src.path().join("index.html"), "<h1>V1</h1>").unwrap();

    // First save succeeds: on_commit_failed must NOT run.
    let before_ok = AtomicBool::new(false);
    let failed_ok = AtomicBool::new(false);
    let (saved_dir, _) = save_dir_app_with_hooks(
        data.path(),
        src.path(),
        "index.html",
        sample_manifest("hook-app"),
        || before_ok.store(true, Ordering::SeqCst),
        || failed_ok.store(true, Ordering::SeqCst),
    )
    .expect("initial save succeeds");
    assert!(before_ok.load(Ordering::SeqCst));
    assert!(!failed_ok.load(Ordering::SeqCst));

    // Force a commit failure inside before_commit by removing target_dir and placing a file
    // or locking/invalidating the staging swap? Instead, simulate same_dir failure by deleting
    // the directory inside before_commit so write_manifest fails cleanly across all OSes.
    let before_fail = AtomicBool::new(false);
    let failed_cb = AtomicBool::new(false);
    let target_for_hook = saved_dir.clone();
    let err = save_dir_app_with_hooks(
        data.path(),
        &saved_dir,
        "index.html",
        sample_manifest("hook-app"),
        || {
            before_fail.store(true, Ordering::SeqCst);
            let _ = fs::remove_dir_all(&target_for_hook);
        },
        || {
            failed_cb.store(true, Ordering::SeqCst);
        },
    );
    assert!(err.is_err(), "expected commit failure after target removed");
    assert!(before_fail.load(Ordering::SeqCst));
    assert!(
        failed_cb.load(Ordering::SeqCst),
        "on_commit_failed must run when commit fails after before_commit"
    );
}

#[test]
fn denied_staged_save_preserves_previous_app_and_cleans_staging() {
    let data = tempfile::tempdir().unwrap();
    let source = tempfile::tempdir().unwrap();
    fs::write(source.path().join("index.html"), "first").unwrap();
    let (saved_dir, _) = save_dir_app(
        data.path(),
        source.path(),
        "index.html",
        sample_manifest("safe-app"),
    )
    .unwrap();
    fs::write(source.path().join("index.html"), "second").unwrap();
    let recovered = AtomicBool::new(false);
    let result = save_dir_app_with_admission(
        data.path(),
        source.path(),
        "index.html",
        sample_manifest("safe-app"),
        || {},
        || recovered.store(true, Ordering::SeqCst),
        |_| Err(WorkspaceAppError::Forbidden("Team removed".into())),
    );
    assert!(matches!(result, Err(WorkspaceAppError::Forbidden(_))));
    assert!(recovered.load(Ordering::SeqCst));
    assert_eq!(
        fs::read_to_string(saved_dir.join("index.html")).unwrap(),
        "first"
    );
    assert!(fs::read_dir(global_saved_apps_root(data.path()))
        .unwrap()
        .all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".tmp-save-")
        }));
}

#[test]
fn staged_save_refuses_team_removed_before_commit() {
    let data = tempfile::tempdir().unwrap();
    let source = tempfile::tempdir().unwrap();
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace = mux.create_workspace("Work".into(), None);
    let team = codeterm_types::team::Team::new(&workspace.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    let scope = AppScope::Team {
        team_id: team_id.clone(),
    };
    let identities =
        super::super::scope::capture_app_team_identities(svc, &[team_id.clone()]).unwrap();
    let mut manifest = sample_manifest("safe-app");
    manifest.scope = scope.clone();
    manifest.installed_scopes = vec![scope.clone()];
    fs::write(source.path().join("index.html"), "first").unwrap();
    let (saved_dir, _) =
        save_dir_app(data.path(), source.path(), "index.html", manifest.clone()).unwrap();
    fs::write(source.path().join("index.html"), "second").unwrap();
    let result = save_dir_app_with_admission(
        data.path(),
        source.path(),
        "index.html",
        manifest,
        || {
            svc.with_app_root_read(|| {
                svc.with_team_lifecycle_admission(&[&team_id], || {
                    assert!(svc.mux.write().remove_team(&team_id).is_some());
                })
                .unwrap()
            })
            .unwrap();
        },
        || {},
        |commit| {
            super::super::scope::with_app_lifecycle_commit(
                svc,
                &identities,
                None,
                Some(&scope),
                || commit(),
            )
        },
    );
    assert!(matches!(result, Err(WorkspaceAppError::NotFound(_))));
    assert_eq!(
        fs::read_to_string(saved_dir.join("index.html")).unwrap(),
        "first"
    );
}

#[test]
fn saved_app_lookup_rejects_unreadable_or_incomplete_roots() {
    let data = tempfile::tempdir().unwrap();
    fs::write(data.path().join("workspaces"), "not a directory").unwrap();
    assert!(matches!(
        load_saved_app_by_slug(data.path(), "safe-app", None),
        Err(WorkspaceAppError::Internal(_))
    ));
    fs::remove_file(data.path().join("workspaces")).unwrap();
    fs::create_dir_all(global_saved_app_dir(data.path(), "safe-app").unwrap()).unwrap();
    assert!(matches!(
        load_saved_app_by_slug(data.path(), "safe-app", None),
        Err(WorkspaceAppError::Internal(_))
    ));
}

fn sample_backend_manifest(slug: &str) -> SavedWorkspaceApp {
    let mut manifest = sample_manifest(slug);
    manifest.backend = Some(AppBackendSpec {
        command: "node".into(),
        args: vec!["server.mjs".into()],
        cwd: Some(".".into()),
        env: BTreeMap::new(),
        mount: "/api".into(),
        health_path: Some("/api/health".into()),
        startup_timeout_ms: None,
    });
    manifest
}

#[test]
fn save_dir_app_preserves_runtime_deps_for_backend_apps_under_separate_budget() {
    let data = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();

    fs::write(src.path().join("index.html"), "<h1>Backend App</h1>").unwrap();
    fs::write(src.path().join("server.mjs"), "console.log('ready');").unwrap();
    fs::write(src.path().join(".DS_Store"), "junk").unwrap();
    fs::write(src.path().join("Thumbs.db"), "junk").unwrap();

    let pkg = src.path().join("node_modules").join("pkg");
    fs::create_dir_all(&pkg).unwrap();
    fs::write(pkg.join("index.js"), "module.exports = 'ok';").unwrap();
    fs::write(pkg.join(".DS_Store"), "nested junk").unwrap();
    fs::create_dir_all(pkg.join("__pycache__")).unwrap();
    fs::write(pkg.join("__pycache__").join("b.pyc"), "bytecode").unwrap();

    // Put > MAX_SAVE_FILES inside node_modules to verify runtime deps use their own budget.
    let bulk = src.path().join("node_modules").join("bulk");
    fs::create_dir_all(&bulk).unwrap();
    for i in 0..=MAX_SAVE_FILES {
        fs::write(bulk.join(format!("f{i}.js")), "module.exports = 1;").unwrap();
    }

    let venv_bin = src.path().join(".venv").join("bin");
    fs::create_dir_all(&venv_bin).unwrap();
    fs::write(venv_bin.join("python"), "#!/usr/bin/env python3\n").unwrap();

    let alt_venv = src.path().join("venv").join("lib");
    fs::create_dir_all(&alt_venv).unwrap();
    fs::write(alt_venv.join("helper.py"), "x = 1\n").unwrap();

    for skipped_dir in ["__pycache__", ".git", "target"] {
        let dir = src.path().join(skipped_dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("artifact.dat"), "ignored").unwrap();
    }

    let (saved_dir, _manifest) = save_dir_app(
        data.path(),
        src.path(),
        "index.html",
        sample_backend_manifest("backend-app"),
    )
    .expect("backend save should preserve runtime deps under separate budget");

    assert!(saved_dir.join("index.html").is_file());
    assert!(saved_dir.join("server.mjs").is_file());
    assert_eq!(
        fs::read_to_string(saved_dir.join("node_modules").join("pkg").join("index.js")).unwrap(),
        "module.exports = 'ok';"
    );
    assert!(saved_dir
        .join("node_modules")
        .join("bulk")
        .join(format!("f{MAX_SAVE_FILES}.js"))
        .is_file());
    assert!(saved_dir.join(".venv").join("bin").join("python").is_file());
    assert!(saved_dir
        .join("venv")
        .join("lib")
        .join("helper.py")
        .is_file());

    assert!(!saved_dir.join(".DS_Store").exists());
    assert!(!saved_dir.join("Thumbs.db").exists());
    assert!(!saved_dir
        .join("node_modules")
        .join("pkg")
        .join(".DS_Store")
        .exists());
    assert!(!saved_dir
        .join("node_modules")
        .join("pkg")
        .join("__pycache__")
        .exists());
    for skipped_dir in ["__pycache__", ".git", "target"] {
        assert!(
            !saved_dir.join(skipped_dir).exists(),
            "expected '{skipped_dir}' to remain skipped for backend save"
        );
    }
}

#[test]
fn copy_regular_file_enforces_runtime_dep_budget_independently_from_source_budget() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("src.js");
    fs::write(&src, "x").unwrap();

    let mut dep_file_limit = CopyStats {
        preserve_runtime_deps: true,
        runtime_dep_files: MAX_RUNTIME_DEP_FILES,
        ..CopyStats::default()
    };
    assert!(matches!(
        copy_regular_file(
            &src,
            &tmp.path().join("d1.js"),
            1,
            true,
            &mut dep_file_limit
        ),
        Err(WorkspaceAppError::BadRequest(_))
    ));

    let mut dep_byte_limit = CopyStats {
        preserve_runtime_deps: true,
        runtime_dep_bytes: MAX_RUNTIME_DEP_BYTES,
        ..CopyStats::default()
    };
    assert!(matches!(
        copy_regular_file(
            &src,
            &tmp.path().join("d2.js"),
            1,
            true,
            &mut dep_byte_limit
        ),
        Err(WorkspaceAppError::BadRequest(_))
    ));

    let mut source_full = CopyStats {
        preserve_runtime_deps: true,
        files: MAX_SAVE_FILES,
        ..CopyStats::default()
    };
    assert!(matches!(
        copy_regular_file(&src, &tmp.path().join("s1.js"), 1, false, &mut source_full),
        Err(WorkspaceAppError::BadRequest(_))
    ));
    assert!(
        copy_regular_file(&src, &tmp.path().join("d3.js"), 1, true, &mut source_full).is_ok(),
        "source file count must not block runtime dependency copies"
    );
}

#[test]
fn invalid_manifest_errors_name_path_and_missing_or_invalid_field() {
    let data = tempfile::tempdir().unwrap();
    let app_dir = global_saved_app_dir(data.path(), "stroika").unwrap();
    fs::create_dir_all(&app_dir).unwrap();
    let manifest_path = app_dir.join(MANIFEST_FILE);

    // 1. Missing required `id` field.
    let mut missing_id = serde_json::to_value(sample_manifest("stroika")).unwrap();
    missing_id.as_object_mut().unwrap().remove("id");
    fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&missing_id).unwrap(),
    )
    .unwrap();
    match load_saved_app_by_slug(data.path(), "stroika", None) {
        Err(WorkspaceAppError::InvalidManifest {
            path,
            field,
            message,
        }) => {
            assert!(path.ends_with(MANIFEST_FILE), "path: {path}");
            assert_eq!(field.as_deref(), Some("id"));
            assert!(
                message.contains(MANIFEST_FILE) && message.contains("'id'"),
                "message: {message}"
            );
        }
        other => panic!("expected InvalidManifest for missing id, got {other:?}"),
    }

    // 2. Empty `id` field.
    let mut empty_id = sample_manifest("stroika");
    empty_id.id = "   ".into();
    write_manifest(&app_dir, &empty_id).unwrap();
    match load_saved_app_by_slug(data.path(), "stroika", None) {
        Err(WorkspaceAppError::InvalidManifest { field, message, .. }) => {
            assert_eq!(field.as_deref(), Some("id"));
            assert!(message.contains("'id'"), "message: {message}");
        }
        other => panic!("expected InvalidManifest for empty id, got {other:?}"),
    }

    // 3. Invalid field type (`protocol_version` is a string instead of u32).
    let mut bad_type = serde_json::to_value(sample_manifest("stroika")).unwrap();
    bad_type["protocol_version"] = serde_json::json!("not-a-number");
    fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&bad_type).unwrap(),
    )
    .unwrap();
    match load_saved_app_by_slug(data.path(), "stroika", None) {
        Err(WorkspaceAppError::InvalidManifest { field, message, .. }) => {
            assert_eq!(field.as_deref(), Some("protocol_version"));
            assert!(
                message.contains(MANIFEST_FILE) && message.contains("'protocol_version'"),
                "message: {message}"
            );
        }
        other => panic!("expected InvalidManifest for bad protocol_version, got {other:?}"),
    }

    // 4. Nested missing field (`cli.command`).
    let mut bad_cli = serde_json::to_value(sample_manifest("stroika")).unwrap();
    bad_cli["cli"] = serde_json::json!({ "entry": "cli/stroika.mjs" });
    fs::write(&manifest_path, serde_json::to_vec_pretty(&bad_cli).unwrap()).unwrap();
    match load_saved_app_by_slug(data.path(), "stroika", None) {
        Err(WorkspaceAppError::InvalidManifest { field, message, .. }) => {
            assert_eq!(field.as_deref(), Some("cli.command"));
            assert!(
                message.contains(MANIFEST_FILE) && message.contains("'cli.command'"),
                "message: {message}"
            );
        }
        other => panic!("expected InvalidManifest for missing cli.command, got {other:?}"),
    }

    // 5. Slug mismatch against storage directory.
    write_manifest(&app_dir, &sample_manifest("other-slug")).unwrap();
    match load_saved_app_by_slug(data.path(), "stroika", None) {
        Err(WorkspaceAppError::InvalidManifest { field, message, .. }) => {
            assert_eq!(field.as_deref(), Some("slug"));
            assert!(
                message.contains(MANIFEST_FILE) && message.contains("'slug'"),
                "message: {message}"
            );
        }
        other => panic!("expected InvalidManifest for slug mismatch, got {other:?}"),
    }

    // 6. Malformed JSON syntax.
    fs::write(&manifest_path, "{ not valid json").unwrap();
    match load_saved_app_by_slug(data.path(), "stroika", None) {
        Err(WorkspaceAppError::InvalidManifest {
            path,
            field,
            message,
        }) => {
            assert!(path.ends_with(MANIFEST_FILE));
            assert_eq!(field, None);
            assert!(message.contains(MANIFEST_FILE), "message: {message}");
        }
        other => panic!("expected InvalidManifest for malformed JSON, got {other:?}"),
    }
}
