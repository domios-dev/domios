use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::*;
use crate::worker_lane::provision_lane_for_test;
use codeterm_plan::service_plan::lane_ownership::FOREIGN_CHECKOUT;

struct NullRepoEvents;

impl codeterm_repowatch::RepoEventSink for NullRepoEvents {
    fn repository_changed(&self, _: &str) {}

    fn repository_unavailable(&self, _: &str, _: codeterm_repowatch::RepoWatchUnavailable) {}
}

fn repo_watch() -> codeterm_repowatch::RepoWatchRegistryHandle {
    Arc::new(codeterm_repowatch::RepoWatchRegistry::new(Arc::new(
        NullRepoEvents,
    )))
}

fn git(dir: &Path, args: &[&str]) {
    let mut command = codeterm_util::process_util::git_command();
    let output = command.current_dir(dir).args(args).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn fixture_project(root: &Path) -> std::path::PathBuf {
    let project = root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    git(&project, &["init", "-q"]);
    git(&project, &["config", "user.email", "test@example.com"]);
    git(&project, &["config", "user.name", "Test"]);
    std::fs::write(project.join("README.md"), "fixture").unwrap();
    std::fs::write(
        project.join(".gitignore"),
        "canonical-link\nnode_modules/\n",
    )
    .unwrap();
    git(&project, &["add", "README.md", ".gitignore"]);
    git(&project, &["commit", "-qm", "fixture"]);
    project
}

fn branch_exists(project: &Path, branch: &str) -> bool {
    let mut command = codeterm_util::process_util::git_command();
    command
        .current_dir(project)
        .args(["rev-parse", "--verify", "--quiet", branch])
        .output()
        .unwrap()
        .status
        .success()
}

fn link_dir(link: &Path, target: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("create directory symlink");
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("cmd");
        codeterm_util::process_util::no_window_std(&mut command);

        let output = command
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn lane_removal_links_preserves_canonical_marker_and_removes_lane() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let marker = project.join("canonical-marker");
    std::fs::create_dir(&marker).unwrap();
    let marker_file = marker.join("proof.bin");
    let bytes = [0, 1, 2, 127, 128, 254, 255];
    std::fs::write(&marker_file, bytes).unwrap();
    let lane = provision_lane_for_test(project.to_str().unwrap(), "link-marker").unwrap();
    link_dir(&Path::new(&lane.cwd).join("canonical-link"), &marker);

    remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: Some(lane.branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .expect("lane with a link to canonical content removes safely");

    assert!(!Path::new(&lane.cwd).exists());
    assert_eq!(std::fs::read(marker_file).unwrap(), bytes);
}

#[test]
fn lane_removal_links_refuses_a_lane_with_leftover_content() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "leftover-content").unwrap();
    let leftover = Path::new(&lane.cwd).join("untracked-leftover");
    std::fs::write(&leftover, "retain this lane content").unwrap();

    let error = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: Some(lane.branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .unwrap_err();

    assert!(error.contains("lane removal failed"), "{error}");
    assert!(error.contains(&lane.cwd), "{error}");
    assert_eq!(
        std::fs::read_to_string(leftover).unwrap(),
        "retain this lane content"
    );
    assert!(Path::new(&lane.cwd).is_dir());
}

#[test]
fn lane_removal_force_still_protects_dirty_source() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "dirty-force").unwrap();
    let source = Path::new(&lane.cwd).join("README.md");
    std::fs::write(&source, "uncommitted work").unwrap();
    let error = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: Some(lane.branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: true,
        },
        &[],
    )
    .unwrap_err();
    assert!(error.contains("protected"));
    assert_eq!(std::fs::read_to_string(source).unwrap(), "uncommitted work");
    assert!(branch_exists(&project, &lane.branch));
}

#[test]
fn lane_removal_without_branch_still_protects_unmerged_work() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "unmerged-no-branch").unwrap();
    git(
        Path::new(&lane.cwd),
        &["commit", "--allow-empty", "-qm", "retained work"],
    );
    let error = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: None,
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .unwrap_err();
    assert!(error.contains("not merged"));
    assert!(Path::new(&lane.cwd).exists());
    assert!(branch_exists(&project, &lane.branch));
}

#[test]
fn lane_removal_links_force_cleans_internal_node_modules_junctions() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let outside_marker = project.join("outside-marker");
    std::fs::create_dir(&outside_marker).unwrap();
    let marker_file = outside_marker.join("proof.bin");
    let marker_bytes = [9, 0, 37, 128, 255];
    std::fs::write(&marker_file, marker_bytes).unwrap();

    let lane = provision_lane_for_test(project.to_str().unwrap(), "node-modules-links").unwrap();
    let modules = Path::new(&lane.cwd).join("node_modules");
    let packages = modules.join(".pnpm");
    let internal_target = packages.join("internal-target");
    std::fs::create_dir_all(&internal_target).unwrap();
    std::fs::write(internal_target.join("package.bin"), [4, 5, 6]).unwrap();
    for index in 0..4 {
        link_dir(
            &packages.join(format!("package-link-{index}")),
            &internal_target,
        );
    }
    link_dir(&modules.join("outside-marker-link"), &outside_marker);
    std::fs::write(modules.join("untracked-package.bin"), [1, 2, 3]).unwrap();

    remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: Some(lane.branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: true,
        },
        &[],
    )
    .expect("forced lane removal unlinks internal and external junctions first");

    assert!(!Path::new(&lane.cwd).exists());
    assert_eq!(std::fs::read(marker_file).unwrap(), marker_bytes);
}

fn task_store(root: &Path, project: &Path) -> (PlanStore, String, String) {
    let store = PlanStore::new_for_test(root);
    let plan = store
        .create_plan_for_team(
            "Lane removal".into(),
            project.display().to_string(),
            codeterm_plan::plan::OrchestratorRef::from_tab("orch"),
            "team".into(),
            vec![],
            1,
        )
        .unwrap();
    let task = store
        .add_task(
            &plan.id,
            codeterm_plan::service_plan::NewTask {
                name: "worker".into(),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    (store, plan.id, task)
}

fn record_lane(
    store: &PlanStore,
    plan: &str,
    task: &str,
    lane: &crate::worker_lane::ProvisionedWorkerLane,
) {
    store
        .update_task_lane(
            plan,
            task,
            TaskLaneUpdate {
                tab_id: Some(Some("worker-tab".into())),
                workspace_id: Some(Some("workspace".into())),
                workspace_name: Some(Some("Worker".into())),
                worktree_path: Some(Some(lane.cwd.clone())),
                branch: Some(Some(lane.branch.clone())),
                base: Some(Some(lane.base().to_string())),
                destination: Some(Some(lane.base().to_string())),
                ..Default::default()
            },
            3,
        )
        .unwrap();
}

#[test]
fn lane_removal_refuses_when_tab_holds_worktree() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "holder").unwrap();

    let nested = Path::new(&lane.cwd).join("src");
    std::fs::create_dir_all(&nested).unwrap();
    let holder = LiveTabCwd {
        id: "tab_holder".into(),
        title: "Planck".into(),
        cwd: nested.display().to_string(),
    };
    let elsewhere = LiveTabCwd {
        id: "tab_other".into(),
        title: "Canonical".into(),
        cwd: project.display().to_string(),
    };

    let error = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: Some(lane.branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[elsewhere, holder],
    )
    .unwrap_err();

    assert!(error.contains("tab_holder"), "{error}");
    assert!(error.contains("Planck"), "{error}");
    assert!(error.contains("still in use"), "{error}");
    assert!(
        error.contains("domios tab close --tab tab_holder"),
        "{error}"
    );
    assert!(
        Path::new(&lane.cwd).is_dir(),
        "a refused removal must leave the worktree on disk"
    );
    assert!(branch_exists(&project, &lane.branch));
    lane.cleanup().unwrap();
}

#[test]
fn lane_removal_succeeds_when_worktree_unheld() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "unheld").unwrap();
    let branch = lane.branch.clone();
    let lane_cwd = lane.cwd.clone();

    // A tab in the canonical checkout and one in a sibling path that merely
    // shares the lane's name prefix are not holders of this worktree.
    let live_tabs = vec![
        LiveTabCwd {
            id: "tab_canonical".into(),
            title: "Canonical".into(),
            cwd: project.display().to_string(),
        },
        LiveTabCwd {
            id: "tab_sibling".into(),
            title: "Sibling".into(),
            cwd: format!("{lane_cwd}-sibling"),
        },
    ];

    let outcome = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane_cwd.clone(),
            branch: Some(branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &live_tabs,
    )
    .expect("an unheld owned lane removes through the existing cleanup path");

    assert_eq!(outcome.branch.as_deref(), Some(branch.as_str()));
    assert!(!Path::new(&lane_cwd).exists());
    assert!(!branch_exists(&project, &branch));
}

#[test]
fn lane_removal_refuses_unmerged_branch_before_deleting_worktree() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "unmerged").unwrap();
    std::fs::write(Path::new(&lane.cwd).join("work.txt"), "unmerged work").unwrap();
    git(Path::new(&lane.cwd), &["add", "work.txt"]);
    git(Path::new(&lane.cwd), &["commit", "-qm", "unmerged work"]);

    let error = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: Some(lane.branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .unwrap_err();

    assert!(error.contains("commits not merged"), "{error}");
    assert!(error.contains("domios plan lane-remove"), "{error}");
    assert!(!error.contains("branch -D"), "{error}");
    assert!(Path::new(&lane.cwd).is_dir());
    assert!(branch_exists(&project, &lane.branch));
}

#[test]
fn only_git_exit_one_reports_a_lane_as_unmerged() {
    assert_eq!(ancestry_answer(Some(0)), Some(true));
    assert_eq!(ancestry_answer(Some(1)), Some(false));
    for unanswered in [Some(128), Some(129), None] {
        assert_eq!(ancestry_answer(unanswered), None, "{unanswered:?}");
    }
}

#[test]
fn lane_removal_never_calls_an_unreadable_lane_unmerged() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "unreadable").unwrap();
    std::fs::remove_file(Path::new(&lane.cwd).join(".git")).unwrap();

    let error = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane.cwd.clone(),
            branch: Some(lane.branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .unwrap_err();

    assert!(!error.contains("not merged"), "{error}");
    assert!(error.contains("cannot verify"), "{error}");
    assert!(Path::new(&lane.cwd).is_dir());
    assert!(branch_exists(&project, &lane.branch));
}

#[test]
fn concurrent_lane_removals_both_report_the_removal() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "concurrent").unwrap();
    let request = LaneRemovalRequest {
        worktree_path: lane.cwd.clone(),
        branch: Some(lane.branch.clone()),
        canonical_cwd: Some(project.display().to_string()),
        ownership: None,
        force: false,
    };
    let start = std::sync::Barrier::new(2);
    let remove = || {
        start.wait();
        remove_lane(&request, &[]).expect("a merged lane never refuses its second remover")
    };

    let (first, second) = std::thread::scope(|scope| {
        let other = scope.spawn(remove);
        (remove(), other.join().unwrap())
    });

    assert_ne!(
        first.worktree_already_removed,
        second.worktree_already_removed
    );
    assert_ne!(first.branch_already_removed, second.branch_already_removed);
    assert!(!Path::new(&lane.cwd).exists());
    assert!(!branch_exists(&project, &lane.branch));
}

#[test]
fn canonical_checkout_is_refused_as_a_lane() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(&root.path().canonicalize().unwrap());

    let error = remove_lane(
        &LaneRemovalRequest {
            worktree_path: project.display().to_string(),
            branch: None,
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .unwrap_err();

    assert!(error.contains("canonical checkout"), "{error}");
    assert!(project.is_dir());
}

#[test]
fn lane_remove_is_idempotent_for_an_already_removed_worktree() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "already-removed").unwrap();
    let lane_path = lane.cwd.clone();
    let branch = lane.branch.clone();
    let (store, plan_id, task_id) = task_store(root.path(), &project);
    record_lane(&store, &plan_id, &task_id, &lane);
    store
        .edit_plan_fixture(&plan_id, 4, |plan| {
            plan.tasks
                .iter_mut()
                .find(|task| task.id == task_id)
                .expect("fixture task")
                .execution_attempts
                .push(codeterm_plan::plan::TaskExecutionAttempt {
                    actual_reasoning_effort: None,
                    id: "attempt-kept".into(),
                    executor_tab_id: "worker-tab".into(),
                    branch: Some(branch.clone()),
                    worktree_path: Some(lane_path.clone()),
                    lane_ownership: Some(LaneOwnership::DomiosLane),
                    ..Default::default()
                });
            Ok(())
        })
        .unwrap();
    git(&project, &["worktree", "remove", "--force", &lane_path]);
    git(&project, &["branch", "-D", &branch]);

    let outcome = remove_lane_and_clear_task_references(
        &store,
        &repo_watch(),
        &LaneRemovalRequest {
            worktree_path: lane_path.clone(),
            branch: Some(branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .expect("repeating lane removal succeeds when the worktree and branch are gone");

    assert!(outcome.worktree_already_removed);
    assert!(outcome.branch_already_removed);
    let task = store.inspect_task_for_test(&task_id).unwrap().task;
    assert!(task.assigned_tab_id.is_none());
    assert!(task.lane.tab_id.is_none());
    assert!(task.lane.workspace_id.is_none());
    assert!(task.lane.workspace_name.is_none());
    assert!(task.lane.worktree_path.is_none());
    assert!(task.lane.branch.is_none());
    assert_eq!(task.lane.cleanup_status.as_deref(), Some("done"));
    assert_eq!(task.execution_attempts.len(), 1);
    assert_eq!(
        task.execution_attempts[0].worktree_path.as_deref(),
        Some(lane_path.as_str())
    );
}

#[test]
fn lane_checkpoint_refs_are_deleted_when_lane_is_removed() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "checkpoint-cleanup").unwrap();
    let lane_path = lane.cwd.clone();
    let branch = lane.branch.clone();
    let (store, plan_id, task_id) = task_store(root.path(), &project);
    record_lane(&store, &plan_id, &task_id, &lane);
    store
        .edit_plan_fixture(&plan_id, 4, |plan| {
            plan.tasks
                .iter_mut()
                .find(|task| task.id == task_id)
                .expect("fixture task")
                .execution_attempts
                .push(codeterm_plan::plan::TaskExecutionAttempt {
                    id: "attempt-cleanup".into(),
                    executor_tab_id: "worker-tab".into(),
                    worktree_path: Some(lane_path.clone()),
                    ..Default::default()
                });
            Ok(())
        })
        .unwrap();
    git(
        &project,
        &[
            "update-ref",
            "refs/domios/checkpoints/attempt-cleanup/1",
            "HEAD",
        ],
    );

    remove_lane_and_clear_task_references(
        &store,
        &repo_watch(),
        &LaneRemovalRequest {
            worktree_path: lane_path,
            branch: Some(branch),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .unwrap();

    let refs = codeterm_util::process_util::git_command()
        .current_dir(&project)
        .args([
            "for-each-ref",
            "--format=%(refname)",
            "refs/domios/checkpoints",
        ])
        .output()
        .unwrap();
    assert!(refs.status.success());
    assert!(refs.stdout.is_empty());
}

#[test]
fn lane_remove_prunes_a_registration_for_an_already_missing_worktree() {
    let root = tempfile::tempdir().unwrap();
    // Kept unresolved on purpose: hosted Windows TEMP is an 8.3 short path and macOS
    // TEMP sits behind /var, while git records the long, resolved path.
    let root_path = root.path().to_path_buf();
    let project = fixture_project(&root_path);
    let lane = provision_lane_for_test(project.to_str().unwrap(), "missing-directory").unwrap();
    let lane_path = lane.cwd.clone();
    let branch = lane.branch.clone();
    let unrelated_path = root_path.join("other-stale-worktree");
    git(
        &project,
        &[
            "worktree",
            "add",
            "--detach",
            "-q",
            unrelated_path.to_str().unwrap(),
            "HEAD",
        ],
    );
    std::fs::remove_dir_all(&lane_path).unwrap();
    std::fs::remove_dir_all(&unrelated_path).unwrap();
    assert!(worktree_registered(project.to_str().unwrap(), &lane_path).unwrap());
    #[cfg(windows)]
    {
        let verbatim_path = format!("\\\\?\\{}", lane_path.replace('/', "\\"));
        assert!(worktree_registered(project.to_str().unwrap(), &verbatim_path).unwrap());
    }
    assert!(worktree_registered(
        project.to_str().unwrap(),
        &unrelated_path.display().to_string()
    )
    .unwrap());

    let outcome = remove_lane(
        &LaneRemovalRequest {
            worktree_path: lane_path.clone(),
            branch: Some(branch.clone()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: None,
            force: false,
        },
        &[],
    )
    .expect("a missing worktree directory can be pruned idempotently");

    assert!(outcome.worktree_already_removed);
    assert!(!outcome.branch_already_removed);
    assert!(!worktree_registered(project.to_str().unwrap(), &lane_path).unwrap());
    assert!(worktree_registered(
        project.to_str().unwrap(),
        &unrelated_path.display().to_string()
    )
    .unwrap());
    assert!(!branch_exists(&project, &branch));
}

#[test]
fn lane_remove_reports_a_missing_branch_as_already_removed() {
    let root = tempfile::tempdir().unwrap();
    let root_path = PathBuf::from(codeterm_paths::canonical_cwd(
        &root.path().to_string_lossy(),
    ));
    let project = fixture_project(&root_path);
    let worktree = root_path.join("project-worktrees").join("already-gone");
    git(
        &project,
        &[
            "worktree",
            "add",
            "--detach",
            "-q",
            worktree.to_str().unwrap(),
            "HEAD",
        ],
    );

    let outcome = remove_lane(
        &LaneRemovalRequest {
            worktree_path: worktree.display().to_string(),
            branch: Some("lane/already-gone".into()),
            canonical_cwd: Some(project.display().to_string()),
            ownership: Some(LaneOwnership::DomiosLane),
            force: false,
        },
        &[],
    )
    .expect("missing branch is an idempotent success");

    assert!(!outcome.worktree_already_removed);
    assert!(outcome.branch_already_removed);
    assert!(!worktree.exists());
}

#[test]
fn cleanup_status_done_clears_vanished_lane_references() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "cleanup-done").unwrap();
    let lane_path = lane.cwd.clone();
    let branch = lane.branch.clone();
    let (store, plan_id, task_id) = task_store(root.path(), &project);
    record_lane(&store, &plan_id, &task_id, &lane);
    store
        .edit_plan_fixture(&plan_id, 4, |plan| {
            plan.tasks
                .iter_mut()
                .find(|task| task.id == task_id)
                .expect("fixture task")
                .execution_attempts
                .push(codeterm_plan::plan::TaskExecutionAttempt {
                    actual_reasoning_effort: None,
                    id: "attempt-kept".into(),
                    executor_tab_id: "worker-tab".into(),
                    branch: Some(branch.clone()),
                    worktree_path: Some(lane_path.clone()),
                    lane_ownership: Some(LaneOwnership::DomiosLane),
                    ..Default::default()
                });
            Ok(())
        })
        .unwrap();
    git(&project, &["worktree", "remove", "--force", &lane_path]);
    git(&project, &["branch", "-D", &branch]);

    let update = clear_vanished_lane_on_cleanup_done(
        &store,
        &plan_id,
        &task_id,
        Some(TaskLaneUpdate {
            cleanup_status: Some(Some("done".into())),
            ..Default::default()
        }),
    )
    .unwrap()
    .unwrap();
    store
        .update_task_lane(&plan_id, &task_id, update, 5)
        .unwrap();

    let task = store.inspect_task_for_test(&task_id).unwrap().task;
    assert!(task.lane.tab_id.is_none());
    assert!(task.lane.workspace_id.is_none());
    assert!(task.lane.workspace_name.is_none());
    assert!(task.lane.worktree_path.is_none());
    assert!(task.lane.branch.is_none());
    assert!(task.assigned_tab_id.is_none());
    assert_eq!(task.lane.cleanup_status.as_deref(), Some("done"));
    assert_eq!(task.execution_attempts.len(), 1);
    assert_eq!(
        task.execution_attempts[0].worktree_path.as_deref(),
        Some(lane_path.as_str())
    );
}

#[test]
fn cleanup_status_done_clears_removed_worktree_with_merged_branch_kept() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "merged-branch-kept").unwrap();
    let lane_path = lane.cwd.clone();
    let branch = lane.branch.clone();
    let (store, plan_id, task_id) = task_store(root.path(), &project);
    record_lane(&store, &plan_id, &task_id, &lane);
    git(&project, &["worktree", "remove", "--force", &lane_path]);

    let update = clear_vanished_lane_on_cleanup_done(
        &store,
        &plan_id,
        &task_id,
        Some(TaskLaneUpdate {
            cleanup_status: Some(Some("done".into())),
            ..Default::default()
        }),
    )
    .unwrap()
    .unwrap();
    store
        .update_task_lane(&plan_id, &task_id, update, 5)
        .unwrap();

    let task = store.inspect_task_for_test(&task_id).unwrap().task;
    assert!(branch_exists(&project, &branch));
    assert!(task.assigned_tab_id.is_none());
    assert!(task.lane.tab_id.is_none());
    assert!(task.lane.worktree_path.is_none());
    assert!(task.lane.branch.is_none());
    assert_eq!(task.lane.cleanup_status.as_deref(), Some("done"));
}

mod consumer_loads {
    use super::*;
    use codeterm_plan::plan::TaskStatus;
    use codeterm_plan::service_plan::load_audit::{
        assert_never_loaded, attempt, execution_plan, seed, start, task,
    };

    /// One plan whose task records the removed lane and one recording another lane.
    fn seeded(dir: &Path, removed: &str) -> (PlanStore, String, String) {
        let store = PlanStore::new_for_test(dir);
        let mut holder = task("task_h", TaskStatus::Done, None);
        holder.lane.worktree_path = Some(removed.into());
        let holder = seed(&store, execution_plan(dir, "holder", "owner", vec![holder]));
        let mut other = task("task_o", TaskStatus::InProgress, Some("worker"));
        other.lane.worktree_path = Some(format!("{removed}-sibling"));
        let mut other_attempt = attempt("att_o", "worker");
        other_attempt.worktree_path = Some(format!("{removed}-sibling"));
        other.execution_attempts.push(other_attempt);
        let other = seed(&store, execution_plan(dir, "other", "owner", vec![other]));
        start(&store);
        (store, holder, other)
    }

    fn outcome(dir: &Path, removed: &str) -> LaneRemovalOutcome {
        LaneRemovalOutcome {
            canonical_cwd: dir.display().to_string(),
            worktree_path: removed.into(),
            branch: None,
            worktree_already_removed: true,
            branch_already_removed: true,
        }
    }

    #[test]
    fn project_for_recorded_lane_never_loads_unmatched_plans() {
        let dir = tempfile::tempdir().unwrap();
        let removed = dir.path().join("lane").display().to_string();
        let (store, holder, other) = seeded(dir.path(), &removed);

        assert_eq!(
            project_for_recorded_lane(&store, &removed).unwrap(),
            Some(dir.path().display().to_string())
        );
        assert!(store.plan_loads_for_test().is_empty());
        assert_never_loaded(&store, &[&holder]);
        assert_never_loaded(&store, &[&other]);
    }

    #[test]
    fn clear_removed_task_lane_references_never_loads_unmatched_plans() {
        let dir = tempfile::tempdir().unwrap();
        let removed = dir.path().join("lane").display().to_string();
        let (store, holder, other) = seeded(dir.path(), &removed);

        clear_removed_task_lane_references(&store, &outcome(dir.path(), &removed)).unwrap();
        assert!(store.get(&holder).unwrap().tasks[0]
            .lane
            .worktree_path
            .is_none());
        assert_never_loaded(&store, &[&other]);
    }

    #[test]
    fn finalize_lane_removal_never_loads_unmatched_plans() {
        let dir = tempfile::tempdir().unwrap();
        let removed = dir.path().join("lane").display().to_string();
        let (store, holder, other) = seeded(dir.path(), &removed);

        finalize_lane_removal(&store, &repo_watch(), &outcome(dir.path(), &removed)).unwrap();
        assert!(store.get(&holder).unwrap().tasks[0]
            .lane
            .worktree_path
            .is_none());
        assert_never_loaded(&store, &[&other]);
    }
}

fn refs(repository: &Path) -> String {
    let mut command = codeterm_util::process_util::git_command();
    let output = command
        .current_dir(repository)
        .args(["for-each-ref", "--format=%(objectname) %(refname)"])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[test]
fn lane_remove_refuses_a_foreign_repository_root_and_a_user_worktree() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let foreign = fixture_project(&root.path().join("foreign"));
    let user_worktree = root.path().join("user-feature");
    git(
        &foreign,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feature",
            user_worktree.to_str().unwrap(),
        ],
    );
    let before = (refs(&project), refs(&foreign));
    let cases = [
        (
            foreign.clone(),
            Some("main"),
            Some(LaneOwnership::ForeignCheckout),
            Some(&foreign),
        ),
        (foreign.clone(), Some("main"), None, None),
        (user_worktree.clone(), Some("feature"), None, Some(&foreign)),
        (
            user_worktree.clone(),
            None,
            Some(LaneOwnership::ForeignCheckout),
            None,
        ),
        (
            user_worktree.clone(),
            Some("lane/feature"),
            Some(LaneOwnership::DomiosLane),
            Some(&project),
        ),
    ];
    for (worktree, branch, ownership, canonical) in cases {
        let request = LaneRemovalRequest {
            worktree_path: worktree.display().to_string(),
            branch: branch.map(str::to_string),
            force: true,
            canonical_cwd: canonical.map(|path| path.display().to_string()),
            ownership,
        };
        for removal in [
            remove_lane(&request, &[]),
            remove_cancelled_worktree(
                &LaneRemovalRequest {
                    branch: None,
                    force: false,
                    ..request.clone()
                },
                &[],
            ),
        ] {
            let error = removal.unwrap_err();
            assert!(
                error.contains("not managed") || error.contains("canonical checkout"),
                "{request:?}: {error}"
            );
        }
    }
    assert_eq!((refs(&project), refs(&foreign)), before);
    assert!(user_worktree.join("README.md").is_file());
    assert!(foreign.join("README.md").is_file());
}

#[test]
fn lane_remove_honours_a_recorded_foreign_claim_over_a_lane_shaped_path() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "claimed").unwrap();
    let (store, plan, task) = task_store(root.path(), &project);
    record_lane(&store, &plan, &task, &lane);
    store
        .edit_plan_fixture(&plan, 4, |plan| {
            let task = plan.tasks.iter_mut().find(|t| t.id == task).unwrap();
            task.lane.ownership = Some(LaneOwnership::ForeignCheckout);
            Ok(())
        })
        .unwrap();
    let request = LaneRemovalRequest {
        worktree_path: lane.cwd.clone(),
        branch: Some(lane.branch.clone()),
        force: false,
        canonical_cwd: Some(project.display().to_string()),
        ownership: Some(LaneOwnership::DomiosLane),
    };

    let error =
        remove_lane_and_clear_task_references(&store, &repo_watch(), &request, &[]).unwrap_err();

    assert!(error.contains(FOREIGN_CHECKOUT), "{error}");
    assert!(Path::new(&lane.cwd).is_dir());
    assert!(branch_exists(&project, &lane.branch));
}

#[test]
fn lane_remove_still_removes_an_unrecorded_provisioned_lane_by_its_fingerprint() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let lane = provision_lane_for_test(project.to_str().unwrap(), "legacy").unwrap();
    let (store, plan, task) = task_store(root.path(), &project);
    record_lane(&store, &plan, &task, &lane);
    let request = LaneRemovalRequest {
        worktree_path: lane.cwd.clone(),
        branch: Some(lane.branch.clone()),
        force: false,
        canonical_cwd: None,
        ownership: None,
    };

    remove_lane_and_clear_task_references(&store, &repo_watch(), &request, &[])
        .expect("a provisioned lane without an ownership record keeps cleaning");

    assert!(!Path::new(&lane.cwd).exists());
    assert!(!branch_exists(&project, &lane.branch));
}

#[test]
fn lane_removal_removes_the_lane_root_only_once_it_is_empty() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture_project(root.path());
    let first = provision_lane_for_test(project.to_str().unwrap(), "root-first").unwrap();
    let second = provision_lane_for_test(project.to_str().unwrap(), "root-second").unwrap();
    let lane_root = Path::new(&first.cwd).parent().unwrap().to_path_buf();
    let remove = |worktree: &str, branch: &str| {
        remove_lane(
            &LaneRemovalRequest {
                worktree_path: worktree.into(),
                branch: Some(branch.into()),
                canonical_cwd: Some(project.display().to_string()),
                ownership: None,
                force: false,
            },
            &[],
        )
        .unwrap();
    };

    remove(&first.cwd, &first.branch);
    assert!(lane_root.is_dir(), "a root still holding a lane stays");
    remove(&second.cwd, &second.branch);
    assert!(!lane_root.exists());
}
