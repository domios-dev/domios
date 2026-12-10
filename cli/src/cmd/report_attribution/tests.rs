//! The interval a readiness report attributes over, not the repository it reads.
//!
//! Worktree, sha and branch already resolve live, so a test that only checks the
//! repository passes on the broken code and proves nothing. Each case below pins
//! the changed-file SET — the interval — and asserts the repository facts in the
//! same breath, so a failure reads as *wrong interval* and never as *wrong repo*.

use super::{ReportBase, ReportBaseCandidate};
use crate::args::agent::ReportStatusArg;
use crate::cmd::report_guard::{enrich_ready_report, enrich_ready_report_with_base};
use crate::cmd::report_lane::TaskReadinessScope;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {} failed: {}",
        args.join(" "),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn head(dir: &Path) -> String {
    let out = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success());
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(dir: &Path, file: &str, body: &str) -> String {
    let path = dir.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, body).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-m", file]);
    head(dir)
}

/// A tab re-dispatched on a new base inside the same shell: the integration
/// branch moved from `stale_env_base` to `live_base` (carrying `moved_on.rs`),
/// the attempt was re-dispatched onto `live_base`, and the worker committed
/// `lane_only.rs` on top. The launch environment still exports `stale_env_base`.
struct Redispatch {
    _dir: TempDir,
    lane: PathBuf,
    lane_branch: String,
    stale_env_base: String,
    live_base: String,
    owned_sha: String,
}

fn redispatched_lane() -> Redispatch {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    git(&root, &["init", "--initial-branch", "main"]);
    git(&root, &["config", "user.email", "test@example.invalid"]);
    git(&root, &["config", "user.name", "Test User"]);
    let stale_env_base = commit(&root, "README.md", "initial\n");
    let live_base = commit(&root, "moved_on.rs", "landed before the re-dispatch\n");

    let lane = root.join("lane");
    let lane_branch = "lane/redispatched".to_string();
    let lane_str = lane.to_string_lossy().into_owned();
    git(
        &root,
        &["worktree", "add", "-b", &lane_branch, &lane_str, &live_base],
    );
    let owned_sha = commit(&lane, "lane_only.rs", "the work actually done\n");
    Redispatch {
        _dir: dir,
        lane,
        lane_branch,
        stale_env_base,
        live_base,
        owned_sha,
    }
}

impl Redispatch {
    fn scope(&self, base: Option<&str>) -> TaskReadinessScope {
        TaskReadinessScope {
            worktree_path: Some(self.lane.clone()),
            base: base.map(str::to_string),
            requires_repository: true,
            ..TaskReadinessScope::default()
        }
    }

    fn report(
        &self,
        base: ReportBase,
        scope: &TaskReadinessScope,
    ) -> (Option<String>, Option<String>, Vec<String>) {
        let (branch, sha, changed) = enrich_ready_report(
            Some(scope),
            Some(ReportStatusArg::InReview),
            None,
            Some(self.owned_sha.clone()),
            base,
            None,
            false,
        )
        .expect("a clean lane on its own live base must produce a readiness report");
        (branch, sha, changed.unwrap_or_default())
    }

    /// The repository half of the claim, asserted alongside every interval case
    /// so a red test cannot be misread as the lane resolving to the wrong repo.
    fn assert_repo_facts(&self, branch: &Option<String>, sha: &Option<String>) {
        assert_eq!(
            branch.as_deref(),
            Some(self.lane_branch.as_str()),
            "the branch must resolve live from the lane worktree"
        );
        assert_eq!(
            sha.as_deref(),
            Some(self.owned_sha.as_str()),
            "the sha must resolve live from the lane worktree"
        );
    }
}

/// DEFECT TEST 1. Pre-change the environment base wins, so the report attributes
/// `moved_on.rs` — work that landed on the integration branch before this attempt
/// existed — to this worker. The repository facts are right in both worlds.
#[test]
fn changed_files_cover_the_live_attempt_base_after_a_redispatch() {
    let fx = redispatched_lane();
    let scope = fx.scope(Some(&fx.live_base));
    let base = ReportBase::classify(
        Some(fx.stale_env_base.clone()),
        Some(fx.stale_env_base.clone()),
    );

    let (branch, sha, changed) = fx.report(base, &scope);

    fx.assert_repo_facts(&branch, &sha);
    assert_eq!(
        changed,
        vec!["lane_only.rs".to_string()],
        "attribution must cover the live attempt base {}..HEAD, not the stale dispatch base {}..HEAD",
        fx.live_base,
        fx.stale_env_base
    );
}

#[test]
fn base_precedence_uses_explicit_then_live_then_environment() {
    let explicit = |value: &str| Some(ReportBaseCandidate::Explicit(value.to_string()));
    let inherited = |values: &[&str]| {
        Some(ReportBaseCandidate::Inherited(
            values.iter().map(|value| (*value).to_string()).collect(),
        ))
    };
    for (supplied, environment, live, expected) in [
        (Some("typed"), Some("env"), Some("live"), explicit("typed")),
        (
            Some("typed"),
            None,
            Some("stale-task-base"),
            explicit("typed"),
        ),
        (
            Some("env"),
            Some("env"),
            Some("live"),
            inherited(&["live", "env"]),
        ),
        (Some("env"), Some("env"), None, inherited(&["env"])),
        (None, Some("env"), Some("live"), inherited(&["live", "env"])),
        (None, Some("env"), None, inherited(&["env"])),
        (None, None, Some("live"), inherited(&["live"])),
        (None, None, None, None),
        (
            Some(" typed "),
            Some(" env "),
            Some("live"),
            explicit("typed"),
        ),
        (
            Some(" env "),
            Some("env"),
            Some(" live "),
            inherited(&["live", "env"]),
        ),
        (Some(" "), Some("env"), Some(" "), inherited(&["env"])),
        (None, Some(" "), Some(" "), None),
    ] {
        let base = ReportBase::classify(
            supplied.map(str::to_string),
            environment.map(str::to_string),
        );
        assert_eq!(
            base.candidate(live.map(str::to_string), None),
            expected,
            "supplied={supplied:?}, environment={environment:?}, live={live:?}"
        );
    }
}

fn init_repo(dir: &Path) {
    git(dir, &["init", "--initial-branch", "main"]);
    git(dir, &["config", "user.email", "test@example.invalid"]);
    git(dir, &["config", "user.name", "Test User"]);
}

#[test]
fn other_repo_worker_attributes_over_own_default_branch_when_lane_base_is_foreign() {
    let primary = tempfile::tempdir().unwrap();
    init_repo(primary.path());
    let foreign_base = commit(primary.path(), "domios.rs", "primary repo\n");

    let other = tempfile::tempdir().unwrap();
    init_repo(other.path());
    let own_main = commit(other.path(), "README.md", "plugins init\n");
    git(other.path(), &["checkout", "-b", "fix/rotterdom"]);
    let own_head = commit(other.path(), "plugin.js", "export const v = 2;\n");

    let scope = TaskReadinessScope {
        worktree_path: Some(other.path().to_path_buf()),
        canonical_continuation_path: Some(primary.path().to_path_buf()),
        base: Some(foreign_base.clone()),
        requires_repository: true,
        ..TaskReadinessScope::default()
    };
    let report_base = ReportBase::classify(Some(foreign_base.clone()), Some(foreign_base));

    let (branch, sha, changed, resolved_base) = enrich_ready_report_with_base(
        Some(&scope),
        Some(ReportStatusArg::InReview),
        None,
        Some(own_head.clone()),
        report_base,
        None,
        false,
    )
    .expect("a Worker in another repo must attribute over its own default branch base");

    assert_eq!(branch.as_deref(), Some("fix/rotterdom"));
    assert_eq!(sha.as_deref(), Some(own_head.as_str()));
    assert_eq!(changed, Some(vec!["plugin.js".to_string()]));
    assert_eq!(resolved_base.as_deref(), Some(own_main.as_str()));
}

#[test]
fn other_repo_worker_attributes_over_upstream_on_default_branch_and_after_push() {
    let dir = tempfile::tempdir().unwrap();
    let origin = dir.path().join("origin.git");
    fs::create_dir_all(&origin).unwrap();
    git(&origin, &["init", "--bare", "--initial-branch", "main"]);

    let seed = dir.path().join("seed");
    fs::create_dir_all(&seed).unwrap();
    init_repo(&seed);
    let origin_main = commit(&seed, "README.md", "seed\n");
    let origin_str = origin.to_string_lossy().into_owned();
    git(&seed, &["remote", "add", "origin", &origin_str]);
    git(&seed, &["push", "-u", "origin", "main"]);

    let clone = dir.path().join("clone");
    let clone_str = clone.to_string_lossy().into_owned();
    git(dir.path(), &["clone", &origin_str, &clone_str]);
    git(&clone, &["config", "user.email", "test@example.invalid"]);
    git(&clone, &["config", "user.name", "Test User"]);

    let foreign_base = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".to_string();
    let scope = TaskReadinessScope {
        worktree_path: Some(clone.clone()),
        base: Some(foreign_base.clone()),
        requires_repository: true,
        ..TaskReadinessScope::default()
    };

    let main_commit = commit(&clone, "on_main.rs", "unpushed on main\n");
    let (_branch, _sha, changed, resolved_base) = enrich_ready_report_with_base(
        Some(&scope),
        Some(ReportStatusArg::InReview),
        None,
        Some(main_commit),
        ReportBase::classify(Some(foreign_base.clone()), Some(foreign_base.clone())),
        None,
        false,
    )
    .expect("commits on main ahead of origin/main must attribute over origin/main");
    assert_eq!(changed, Some(vec!["on_main.rs".to_string()]));
    assert_eq!(resolved_base.as_deref(), Some(origin_main.as_str()));

    git(&clone, &["reset", "--hard", &origin_main]);
    git(&clone, &["checkout", "-b", "feat/pushed"]);
    let pushed_head = commit(&clone, "pushed.rs", "pushed feature\n");
    git(&clone, &["push", "-u", "origin", "feat/pushed"]);
    let (_branch, _sha, changed, resolved_base) = enrich_ready_report_with_base(
        Some(&scope),
        Some(ReportStatusArg::InReview),
        None,
        Some(pushed_head),
        ReportBase::classify(Some(foreign_base.clone()), Some(foreign_base)),
        None,
        false,
    )
    .expect("pushed feature branch must attribute over origin/HEAD, not empty HEAD..HEAD");
    assert_eq!(changed, Some(vec!["pushed.rs".to_string()]));
    assert_eq!(resolved_base.as_deref(), Some(origin_main.as_str()));
}

#[test]
fn other_repo_worker_refuses_with_missing_base_and_flag_remedy_when_no_base_resolves() {
    let other = tempfile::tempdir().unwrap();
    init_repo(other.path());
    let _init = commit(other.path(), "README.md", "init\n");
    let head_sha = commit(other.path(), "solo.rs", "work\n");
    let foreign_base = "b3798ae000000000000000000000000000000000".to_string();

    let scope = TaskReadinessScope {
        worktree_path: Some(other.path().to_path_buf()),
        base: Some(foreign_base.clone()),
        requires_repository: true,
        ..TaskReadinessScope::default()
    };
    let error = enrich_ready_report(
        Some(&scope),
        Some(ReportStatusArg::InReview),
        None,
        Some(head_sha),
        ReportBase::classify(Some(foreign_base.clone()), Some(foreign_base.clone())),
        None,
        false,
    )
    .expect_err("single-branch repo with no remote and foreign base must refuse");
    let message = error.message();
    assert!(message.contains(&foreign_base), "{message}");
    assert!(message.contains("--base <sha>"), "{message}");
}

#[test]
fn explicit_foreign_base_still_refuses_naming_missing_base_and_flag_remedy() {
    let other = tempfile::tempdir().unwrap();
    init_repo(other.path());
    let _own_main = commit(other.path(), "README.md", "init\n");
    git(other.path(), &["checkout", "-b", "feat/x"]);
    let head_sha = commit(other.path(), "work.rs", "work\n");

    let scope = TaskReadinessScope {
        worktree_path: Some(other.path().to_path_buf()),
        requires_repository: true,
        ..TaskReadinessScope::default()
    };
    let error = enrich_ready_report(
        Some(&scope),
        Some(ReportStatusArg::InReview),
        None,
        Some(head_sha),
        ReportBase::typed("b3798ae"),
        None,
        false,
    )
    .expect_err("explicitly typed foreign --base must refuse");
    let message = error.message();
    assert!(message.contains("b3798ae"), "{message}");
    assert!(message.contains("--base <sha>"), "{message}");
}

#[test]
fn other_repo_worker_partial_push_attributes_both_pushed_and_local_commits() {
    let dir = tempfile::tempdir().unwrap();
    let origin = dir.path().join("origin.git");
    fs::create_dir_all(&origin).unwrap();
    git(&origin, &["init", "--bare", "--initial-branch", "main"]);

    let seed = dir.path().join("seed");
    fs::create_dir_all(&seed).unwrap();
    init_repo(&seed);
    let origin_main = commit(&seed, "README.md", "seed\n");
    let origin_str = origin.to_string_lossy().into_owned();
    git(&seed, &["remote", "add", "origin", &origin_str]);
    git(&seed, &["push", "-u", "origin", "main"]);

    let clone = dir.path().join("clone");
    let clone_str = clone.to_string_lossy().into_owned();
    git(dir.path(), &["clone", &origin_str, &clone_str]);
    git(&clone, &["config", "user.email", "test@example.invalid"]);
    git(&clone, &["config", "user.name", "Test User"]);

    git(&clone, &["checkout", "-b", "feat/partial"]);
    let _pushed = commit(&clone, "part_a.rs", "pushed commit A\n");
    git(&clone, &["push", "-u", "origin", "feat/partial"]);
    let local_head = commit(&clone, "part_b.rs", "local commit B\n");

    let foreign_base = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".to_string();
    let scope = TaskReadinessScope {
        worktree_path: Some(clone),
        base: Some(foreign_base.clone()),
        requires_repository: true,
        ..TaskReadinessScope::default()
    };
    let (_branch, _sha, changed, resolved_base) = enrich_ready_report_with_base(
        Some(&scope),
        Some(ReportStatusArg::InReview),
        None,
        Some(local_head),
        ReportBase::classify(Some(foreign_base.clone()), Some(foreign_base)),
        None,
        false,
    )
    .expect("partial-push feature branch must attribute both pushed and local commits");

    assert_eq!(
        changed,
        Some(vec!["part_a.rs".to_string(), "part_b.rs".to_string()])
    );
    assert_eq!(resolved_base.as_deref(), Some(origin_main.as_str()));
}

#[test]
fn canonical_repo_missing_base_still_refuses_with_flag_remedy() {
    let dir = tempfile::tempdir().unwrap();
    let canonical = dir.path().join("canonical");
    fs::create_dir_all(&canonical).unwrap();
    init_repo(&canonical);
    let main_base = commit(&canonical, "README.md", "canonical\n");

    let lane = dir.path().join("lane");
    let lane_str = lane.to_string_lossy().into_owned();
    git(
        &canonical,
        &["worktree", "add", "-b", "lane/task", &lane_str, &main_base],
    );
    let lane_head = commit(&lane, "work.rs", "lane change\n");
    let missing_base = "b3798ae000000000000000000000000000000000".to_string();

    let scope = TaskReadinessScope {
        worktree_path: Some(lane),
        canonical_continuation_path: Some(canonical),
        base: Some(missing_base.clone()),
        requires_repository: true,
        ..TaskReadinessScope::default()
    };
    let error = enrich_ready_report(
        Some(&scope),
        Some(ReportStatusArg::InReview),
        None,
        Some(lane_head),
        ReportBase::classify(Some(missing_base.clone()), Some(missing_base.clone())),
        None,
        false,
    )
    .expect_err("canonical-repo lane with missing base must refuse without fallback");

    let message = error.message();
    assert!(message.contains(&missing_base), "{message}");
    assert!(message.contains("--base <sha>"), "{message}");
}
