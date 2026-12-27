use super::*;
use crate::worker_lane::{
    git_value, provision_lane_for_test, provision_lane_with_settings_for_test, run_git,
    verify_worker_lane, LaneProtection,
};

const PROVIDER_FILES: [&str; 2] = [
    ".fixture-agent/settings.json",
    ".fixture-agent/settings.local.json",
];
const PROVIDER_PLUGIN: &str = "fixture-lsp@fixture-market";

fn provider_settings() -> Vec<WorkerLaneSetting> {
    PROVIDER_FILES
        .iter()
        .map(|path| WorkerLaneSetting {
            path: (*path).to_string(),
            patch: json!({ "enabledPlugins": { PROVIDER_PLUGIN: false } }),
        })
        .collect()
}

fn fixture() -> (tempfile::TempDir, String) {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let cwd = project.to_str().unwrap().to_string();
    run_git(&cwd, ["init", "-q"]).unwrap();
    run_git(&cwd, ["config", "core.autocrlf", "false"]).unwrap();
    run_git(&cwd, ["config", "user.email", "test@example.com"]).unwrap();
    run_git(&cwd, ["config", "user.name", "Test"]).unwrap();
    std::fs::write(project.join("README.md"), "fixture").unwrap();
    (root, cwd)
}

fn commit(cwd: &str) {
    run_git(cwd, ["add", "-A"]).unwrap();
    run_git(cwd, ["commit", "-qm", "fixture"]).unwrap();
}

fn read_json(cwd: &str, relative: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(Path::new(cwd).join(relative)).unwrap()).unwrap()
}

#[test]
fn provisioning_disables_lane_builds_without_dirt_or_canonical_settings() {
    let (_root, cwd) = fixture();
    commit(&cwd);
    let lane =
        provision_lane_with_settings_for_test(&cwd, "no-build", &provider_settings()).unwrap();
    for relative in SETTINGS_FILES.iter().chain(&PROVIDER_FILES) {
        assert!(Path::new(&lane.cwd).join(relative).is_file());
        assert!(!Path::new(&cwd).join(relative).exists());
    }
    for relative in PROVIDER_FILES {
        assert_eq!(
            read_json(&lane.cwd, relative)["enabledPlugins"][PROVIDER_PLUGIN],
            false
        );
    }
    let vscode = read_json(&lane.cwd, SETTINGS_FILES[0]);
    assert_eq!(vscode["rust-analyzer.checkOnSave"], false);
    assert_eq!(vscode["rust-analyzer.cargo.buildScripts.enable"], false);
    assert_eq!(
        vscode["rust-analyzer.cargo.buildScripts.rebuildOnSave"],
        false
    );
    assert_eq!(vscode["rust-analyzer.procMacro.enable"], false);
    let analyzer: toml::Value = toml::from_str(
        &std::fs::read_to_string(Path::new(&lane.cwd).join(SETTINGS_FILES[1])).unwrap(),
    )
    .unwrap();
    assert_eq!(analyzer["checkOnSave"].as_bool(), Some(false));
    assert_eq!(
        analyzer["cargo"]["buildScripts"]["enable"].as_bool(),
        Some(false)
    );
    assert_eq!(
        analyzer["cargo"]["buildScripts"]["overrideCommand"][0].as_str(),
        Some("git")
    );
    assert_eq!(
        analyzer["cargo"]["buildScripts"]["overrideCommand"][1].as_str(),
        Some("--version")
    );
    assert!(git_value(&lane.cwd, ["status", "--porcelain"])
        .unwrap()
        .is_empty());
    run_git(&lane.cwd, ["add", "-A"]).unwrap();
    assert!(git_value(&lane.cwd, ["diff", "--cached", "--name-only"])
        .unwrap()
        .is_empty());
    assert!(!Path::new(&cwd).join(".gitignore").exists());
    assert!(!Path::new(&lane.cwd).join(".gitignore").exists());
    let exclude = std::fs::read_to_string(Path::new(&cwd).join(".git/info/exclude")).unwrap();
    assert!(exclude.contains(EXCLUDE_START_MARKER));
    assert!(exclude.contains("/.vscode/settings.json"));
    assert!(exclude.contains("/rust-analyzer.toml"));
    assert!(!exclude.contains("/.gitignore"));
    lane.cleanup().unwrap();
}

#[test]
fn tracked_files_are_never_modified_and_merging_main_gitignore_changes_works() {
    let (_root, cwd) = fixture();
    let files = [
        (
            ".fixture-agent/settings.local.json",
            r#"{"permissions":{"allow":["Read"]}}"#,
        ),
        (".gitignore", "node_modules/\n"),
    ];
    for (relative, content) in files {
        let path = Path::new(&cwd).join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
    commit(&cwd);
    let main_branch = git_value(&cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).unwrap();

    let lane =
        provision_lane_with_settings_for_test(&cwd, "tracked", &provider_settings()).unwrap();
    // Tracked files stay byte-identical and never receive skip-worktree.
    for (relative, content) in files {
        assert_eq!(
            std::fs::read_to_string(Path::new(&lane.cwd).join(relative)).unwrap(),
            content
        );
        let ls = git_value(&lane.cwd, ["ls-files", "-v", "--", relative]).unwrap();
        assert!(
            !ls.starts_with("S "),
            "tracked file {relative} must not have skip-worktree: {ls}"
        );
    }
    // Untracked settings were still written and excluded.
    assert!(Path::new(&lane.cwd)
        .join(".fixture-agent/settings.json")
        .is_file());
    assert!(Path::new(&lane.cwd).join(".vscode/settings.json").is_file());

    // Main changes .gitignore and tracked settings.local.json; merging into the lane must work.
    std::fs::write(Path::new(&cwd).join(".gitignore"), "node_modules/\ndist/\n").unwrap();
    std::fs::write(
        Path::new(&cwd).join(".fixture-agent/settings.local.json"),
        r#"{"permissions":{"allow":["Read","Edit"]}}"#,
    )
    .unwrap();
    commit(&cwd);

    run_git(&lane.cwd, ["merge", "--no-edit", &main_branch]).unwrap();
    assert_eq!(
        std::fs::read_to_string(Path::new(&lane.cwd).join(".gitignore")).unwrap(),
        "node_modules/\ndist/\n"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&lane.cwd).join(".fixture-agent/settings.local.json"))
            .unwrap(),
        r#"{"permissions":{"allow":["Read","Edit"]}}"#
    );
    assert!(git_value(&lane.cwd, ["status", "--porcelain"])
        .unwrap()
        .is_empty());
    lane.cleanup().unwrap();
}

#[test]
fn repair_legacy_gitignore_restores_exact_domios_block_and_allows_merge() {
    let (_root, cwd) = fixture();
    std::fs::write(Path::new(&cwd).join(".gitignore"), "node_modules/\n").unwrap();
    commit(&cwd);
    let main_branch = git_value(&cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).unwrap();

    let lane = provision_lane_for_test(&cwd, "legacy-repair").unwrap();
    // Simulate a legacy lane created before Part D.
    std::fs::write(
        Path::new(&lane.cwd).join(".gitignore"),
        "node_modules/\n\n# Worker lane language-server settings stay out of integration.\n/.gitignore\n/.vscode/settings.json\n/rust-analyzer.toml\n",
    )
    .unwrap();
    run_git(
        &lane.cwd,
        ["update-index", "--skip-worktree", "--", ".gitignore"],
    )
    .unwrap();
    // Remove common exclude so repair must migrate them back cleanly.
    let _ = std::fs::remove_file(Path::new(&cwd).join(".git/info/exclude"));

    // Next open via verify_worker_lane repairs the legacy skip-worktree .gitignore.
    verify_worker_lane(
        &cwd,
        &lane.cwd,
        Some(&lane.branch),
        None,
        LaneProtection::Enforced,
    )
    .unwrap();
    let ls = git_value(&lane.cwd, ["ls-files", "-v", "--", ".gitignore"]).unwrap();
    assert!(
        !ls.starts_with("S "),
        "skip-worktree should be cleared: {ls}"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&lane.cwd).join(".gitignore")).unwrap(),
        "node_modules/\n"
    );
    assert!(git_value(&lane.cwd, ["status", "--porcelain"])
        .unwrap()
        .is_empty());

    // Main changes .gitignore; merge in the repaired lane now succeeds cleanly.
    std::fs::write(
        Path::new(&cwd).join(".gitignore"),
        "node_modules/\ntarget/\n",
    )
    .unwrap();
    commit(&cwd);
    run_git(&lane.cwd, ["merge", "--no-edit", &main_branch]).unwrap();
    assert_eq!(
        std::fs::read_to_string(Path::new(&lane.cwd).join(".gitignore")).unwrap(),
        "node_modules/\ntarget/\n"
    );
    assert!(git_value(&lane.cwd, ["status", "--porcelain"])
        .unwrap()
        .is_empty());
    lane.cleanup().unwrap();
}

#[test]
fn repair_legacy_gitignore_leaves_user_modified_gitignore_alone() {
    let (_root, cwd) = fixture();
    std::fs::write(Path::new(&cwd).join(".gitignore"), "node_modules/\n").unwrap();
    commit(&cwd);

    let lane = provision_lane_for_test(&cwd, "legacy-user-edit").unwrap();
    // Even a .json file (/private.json) must not be mistaken for a Domios lane setting.
    let custom = "node_modules/\n\n# Worker lane language-server settings stay out of integration.\n/.gitignore\n/.vscode/settings.json\n/private.json\n";
    std::fs::write(Path::new(&lane.cwd).join(".gitignore"), custom).unwrap();
    run_git(
        &lane.cwd,
        ["update-index", "--skip-worktree", "--", ".gitignore"],
    )
    .unwrap();

    let outcome = repair_legacy_gitignore(&lane.cwd, &provider_settings()).unwrap();
    assert!(
        matches!(outcome, LegacyGitignoreRepair::SkippedModified { .. }),
        "expected SkippedModified for unknown /private.json line, got {outcome:?}"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&lane.cwd).join(".gitignore")).unwrap(),
        custom
    );
    let ls = git_value(&lane.cwd, ["ls-files", "-v", "--", ".gitignore"]).unwrap();
    assert!(
        ls.starts_with("S "),
        "user-modified skip-worktree stays untouched"
    );
    lane.cleanup().unwrap();
}

#[test]
fn repair_legacy_gitignore_recognizes_declared_provider_paths_only() {
    let (_root, cwd) = fixture();
    std::fs::write(Path::new(&cwd).join(".gitignore"), "node_modules/\n").unwrap();
    commit(&cwd);

    let lane = provision_lane_with_settings_for_test(&cwd, "legacy-provider", &provider_settings())
        .unwrap();
    let legacy = "node_modules/\n\n# Worker lane language-server settings stay out of integration.\n/.gitignore\n/.vscode/settings.json\n/rust-analyzer.toml\n/.fixture-agent/settings.json\n/.fixture-agent/settings.local.json\n";
    std::fs::write(Path::new(&lane.cwd).join(".gitignore"), legacy).unwrap();
    run_git(
        &lane.cwd,
        ["update-index", "--skip-worktree", "--", ".gitignore"],
    )
    .unwrap();

    // Without declared provider settings, the unknown provider paths are not guessed away.
    assert!(matches!(
        repair_legacy_gitignore(&lane.cwd, &[]).unwrap(),
        LegacyGitignoreRepair::SkippedModified { .. }
    ));

    // With declared provider settings, the exact block is repaired cleanly.
    assert!(matches!(
        repair_legacy_gitignore(&lane.cwd, &provider_settings()).unwrap(),
        LegacyGitignoreRepair::Repaired { .. }
    ));
    assert_eq!(
        std::fs::read_to_string(Path::new(&lane.cwd).join(".gitignore")).unwrap(),
        "node_modules/\n"
    );
    lane.cleanup().unwrap();
}

#[test]
fn repair_legacy_gitignore_preserves_crlf_line_endings() {
    let (_root, cwd) = fixture();
    let crlf_content = "node_modules/\r\ndist/\r\n";
    std::fs::write(Path::new(&cwd).join(".gitignore"), crlf_content).unwrap();
    commit(&cwd);

    let lane = provision_lane_for_test(&cwd, "legacy-crlf").unwrap();
    let appended = format!(
        "{crlf_content}\n# Worker lane language-server settings stay out of integration.\n/.gitignore\n/.vscode/settings.json\n"
    );
    std::fs::write(Path::new(&lane.cwd).join(".gitignore"), appended).unwrap();
    run_git(
        &lane.cwd,
        ["update-index", "--skip-worktree", "--", ".gitignore"],
    )
    .unwrap();

    assert!(matches!(
        repair_legacy_gitignore(&lane.cwd, &[]).unwrap(),
        LegacyGitignoreRepair::Repaired { .. }
    ));
    assert_eq!(
        std::fs::read_to_string(Path::new(&lane.cwd).join(".gitignore")).unwrap(),
        crlf_content
    );
    lane.cleanup().unwrap();
}

#[test]
fn concurrent_common_exclude_updates_preserve_every_lane_entry() {
    let (_root, cwd) = fixture();
    commit(&cwd);
    let lane = provision_lane_for_test(&cwd, "concurrent-exclude").unwrap();

    let paths = [
        ".lane-a/settings.json",
        ".lane-b/settings.json",
        ".lane-c/settings.json",
        ".lane-d/settings.json",
    ];
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(paths.len()));
    let handles: Vec<_> = paths
        .iter()
        .map(|relative| {
            let cwd = lane.cwd.clone();
            let relative = (*relative).to_string();
            let barrier = std::sync::Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                ensure_common_excludes(&cwd, &[relative]).unwrap();
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }

    let exclude = std::fs::read_to_string(Path::new(&cwd).join(".git/info/exclude")).unwrap();
    for relative in paths {
        assert!(
            exclude.contains(&format!("/{relative}")),
            "missing /{relative} after concurrent updates:\n{exclude}"
        );
    }
    lane.cleanup().unwrap();
}

#[test]
fn invalid_untracked_settings_refuse_configure() {
    let (_root, cwd) = fixture();
    commit(&cwd);
    let lane = provision_lane_for_test(&cwd, "invalid").unwrap();
    std::fs::write(
        Path::new(&lane.cwd).join(".vscode/settings.json"),
        "invalid",
    )
    .unwrap();
    assert!(configure(&lane.cwd, &[]).is_err());
    lane.cleanup().unwrap();
}

#[cfg(unix)]
#[test]
fn symlinked_settings_refuse_provisioning_without_writing_the_target() {
    let (_root, cwd) = fixture();
    let target = tempfile::tempdir().unwrap();
    let settings = target.path().join("settings.json");
    std::fs::write(&settings, "{}").unwrap();
    std::os::unix::fs::symlink(target.path(), Path::new(&cwd).join(".fixture-agent")).unwrap();
    commit(&cwd);
    assert!(
        provision_lane_with_settings_for_test(&cwd, "symlink", &provider_settings())
            .unwrap_err()
            .contains("symlink")
    );
    assert_eq!(std::fs::read_to_string(settings).unwrap(), "{}");
}

#[test]
fn provider_settings_outside_the_lane_refuse_provisioning() {
    let (root, cwd) = fixture();
    commit(&cwd);
    let escaping = [WorkerLaneSetting {
        path: "../outside.json".into(),
        patch: json!({ "enabledPlugins": { PROVIDER_PLUGIN: false } }),
    }];
    assert!(
        provision_lane_with_settings_for_test(&cwd, "escape", &escaping)
            .unwrap_err()
            .contains("inside the lane")
    );
    assert!(!root.path().join("project-worktrees/outside.json").exists());
    assert!(git_value(&cwd, ["branch", "--list", "lane/*"])
        .unwrap()
        .is_empty());
}
