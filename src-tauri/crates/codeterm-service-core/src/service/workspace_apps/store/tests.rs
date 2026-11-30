use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};

use super::*;
use crate::service::workspace_apps::types::{
    AppScope, SavedWorkspaceApp, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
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
        title: "Demo".into(),
        description: "Demo app".into(),
        icon: "box".into(),
        open_handles: vec![],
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
