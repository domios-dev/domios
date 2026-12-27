use super::*;
use std::fs;
use std::process::Command;
use std::process::Output;

// Failure deadline only: each checkpoint spawns several git processes, slow under a loaded Windows runner.
const CHECKPOINT_DEADLINE: Duration = Duration::from_secs(60);

fn repository() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    git(root.path(), &["init"]);
    git(root.path(), &["config", "user.name", "Lane Stats Test"]);
    git(
        root.path(),
        &["config", "user.email", "lane-stats@example.invalid"],
    );
    fs::write(root.path().join("tracked.txt"), "base\n").unwrap();
    git(root.path(), &["add", "tracked.txt"]);
    git(root.path(), &["commit", "-m", "base"]);
    root
}

fn git(cwd: &Path, args: &[&str]) -> Output {
    let mut command = Command::new("git");
    crate::process_util::no_window_std(&mut command);
    let output = command.current_dir(cwd).args(args).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn git_text(cwd: &Path, args: &[&str]) -> String {
    let output = git(cwd, args);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

#[test]
fn lane_turn_stats_capture_unstaged_staged_and_untracked_files() {
    let root = repository();
    let index = root.path().join(".git").join("index");
    let tracked = root.path().join("tracked.txt");
    let rewritten_at = fs::metadata(&index).unwrap().modified().unwrap() + Duration::from_secs(2);
    fs::write(&tracked, "base\n").unwrap();
    fs::File::options()
        .write(true)
        .open(&tracked)
        .unwrap()
        .set_modified(rewritten_at)
        .unwrap();
    let before = fs::read(&index).unwrap();

    let (unstaged, staged, _) =
        capture_change_stats(root.path(), Instant::now() + CHECKPOINT_DEADLINE).unwrap();

    assert_eq!(fs::read(&index).unwrap(), before);
    assert!(unstaged.trim().is_empty(), "{unstaged}");
    assert!(staged.trim().is_empty(), "{staged}");

    fs::write(root.path().join("tracked.txt"), "base\nstaged\n").unwrap();
    git(root.path(), &["add", "tracked.txt"]);
    fs::write(root.path().join("tracked.txt"), "base\nstaged\nunstaged\n").unwrap();
    fs::write(root.path().join("new.txt"), "untracked\n").unwrap();

    let (unstaged, staged, untracked) =
        capture_change_stats(root.path(), Instant::now() + CHECKPOINT_DEADLINE).unwrap();

    assert!(unstaged.starts_with("1\t0\ttracked.txt"));
    assert!(staged.starts_with("1\t0\ttracked.txt"));
    assert_eq!(untracked, 1);
}

#[test]
fn lane_turn_stats_deduplicates_repeated_settlement_for_same_transcript_turn() {
    let messages = vec![crate::agent::chat_types::ChatMsg {
        id: "assistant-message-1".into(),
        kind: "assistant".into(),
        seq: 4,
        content: "completed response".into(),
        ..Default::default()
    }];
    let first = transcript_turn_key("codex", "session-1", &messages).unwrap();
    let repeated = transcript_turn_key("codex", "session-1", &messages).unwrap();
    let next = transcript_turn_key(
        "codex",
        "session-1",
        &[crate::agent::chat_types::ChatMsg {
            id: "assistant-message-2".into(),
            kind: "assistant".into(),
            seq: 5,
            content: "next completed response".into(),
            ..Default::default()
        }],
    )
    .unwrap();
    let stats = vec![LaneTurnChangeStats {
        transcript_turn_key: Some(first.clone()),
        ..Default::default()
    }];

    assert_eq!(first, repeated);
    assert_ne!(first, next);
    assert!(is_duplicate_transcript_turn(&stats, Some(&repeated)));
    assert!(!is_duplicate_transcript_turn(&stats, Some(&next)));
    assert!(!is_duplicate_transcript_turn(&stats, None));
}

struct CheckpointRepository<'a>(GitCheckpoint<'a>);

fn checkpoint_repository(cwd: &Path) -> CheckpointRepository<'_> {
    CheckpointRepository(GitCheckpoint {
        cwd,
        deadline: Instant::now() + CHECKPOINT_DEADLINE,
        index: None,
    })
}

impl checkpoint::Repository for CheckpointRepository<'_> {
    fn uses_lfs(&mut self) -> Result<bool, CaptureFailure> {
        Ok(false)
    }

    fn non_cone_sparse(&mut self) -> Result<bool, CaptureFailure> {
        Ok(false)
    }

    fn run(&mut self, args: &[&str], isolated_index: bool) -> Result<String, CaptureFailure> {
        self.0.run(args, isolated_index)
    }
}

#[test]
fn lane_checkpoint_preserves_user_index_worktree_branches_and_stash() {
    let root = repository();
    fs::write(root.path().join("tracked.txt"), "base\nstaged\n").unwrap();
    git(root.path(), &["add", "tracked.txt"]);
    fs::write(root.path().join("tracked.txt"), "base\nstaged\nunstaged\n").unwrap();
    fs::write(root.path().join("new.txt"), "untracked\n").unwrap();
    let index = fs::read(root.path().join(".git").join("index")).unwrap();
    let status = git(root.path(), &["status", "--porcelain", "-z"]).stdout;
    let branches = git_text(
        root.path(),
        &["for-each-ref", "--format=%(refname)", "refs/heads"],
    );
    let stash = git_text(root.path(), &["stash", "list"]);

    let result =
        checkpoint::create(&mut checkpoint_repository(root.path()), "attempt_safe", 1).unwrap();

    assert!(
        matches!(result, CheckpointResult::Created(ref name) if name == "refs/domios/checkpoints/attempt_safe/1")
    );
    assert_eq!(
        fs::read(root.path().join(".git").join("index")).unwrap(),
        index
    );
    assert_eq!(
        git(root.path(), &["status", "--porcelain", "-z"]).stdout,
        status
    );
    assert_eq!(
        git_text(
            root.path(),
            &["for-each-ref", "--format=%(refname)", "refs/heads"]
        ),
        branches
    );
    assert_eq!(git_text(root.path(), &["stash", "list"]), stash);
    assert_eq!(
        git_text(
            root.path(),
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/domios/checkpoints"
            ]
        ),
        "refs/domios/checkpoints/attempt_safe/1"
    );
}

#[derive(Default)]
struct FixedRepository {
    lfs: bool,
    sparse: bool,
    refs: String,
    commands: Vec<(Vec<String>, bool)>,
}

impl checkpoint::Repository for FixedRepository {
    fn uses_lfs(&mut self) -> Result<bool, CaptureFailure> {
        Ok(self.lfs)
    }
    fn non_cone_sparse(&mut self) -> Result<bool, CaptureFailure> {
        Ok(self.sparse)
    }
    fn run(&mut self, args: &[&str], isolated_index: bool) -> Result<String, CaptureFailure> {
        self.commands.push((
            args.iter().map(|arg| (*arg).to_owned()).collect(),
            isolated_index,
        ));
        Ok(match args[0] {
            "write-tree" => "tree-object\n".into(),
            "-c" => "commit-object\n".into(),
            "for-each-ref" => self.refs.clone(),
            _ => String::new(),
        })
    }
}

#[test]
fn lane_checkpoint_refuses_lfs_repository() {
    let mut repository = FixedRepository {
        lfs: true,
        ..Default::default()
    };
    assert!(matches!(
        checkpoint::create(&mut repository, "attempt_lfs", 1).unwrap(),
        CheckpointResult::Refused(LaneCheckpointRefusal::LfsRepository)
    ));
    assert!(repository.commands.is_empty());
}

#[test]
fn lane_checkpoint_refuses_non_cone_sparse_checkout() {
    let mut repository = FixedRepository {
        sparse: true,
        ..Default::default()
    };
    assert!(matches!(
        checkpoint::create(&mut repository, "attempt_sparse", 1).unwrap(),
        CheckpointResult::Refused(LaneCheckpointRefusal::NonConeSparseCheckout)
    ));
    assert!(repository.commands.is_empty());
}

#[test]
fn lane_checkpoint_retains_latest_twenty_turn_refs() {
    let prefix = "refs/domios/checkpoints/attempt_retention";
    let refs = (1..=23)
        .rev()
        .map(|turn| format!("{prefix}/{turn}\n"))
        .collect::<String>()
        + &format!("{prefix}/metadata\nrefs/domios/checkpoints/foreign/1\n{prefix}/1/nested\n");
    let mut repository = FixedRepository {
        refs,
        ..Default::default()
    };
    assert!(
        matches!(checkpoint::create(&mut repository, "attempt_retention", 23).unwrap(),
        CheckpointResult::Created(name) if name == format!("{prefix}/23"))
    );
    let deleted: Vec<_> = repository
        .commands
        .iter()
        .filter(|(args, _)| args.starts_with(&["update-ref".into(), "-d".into()]))
        .map(|(args, _)| args[2].clone())
        .collect();
    let retained: Vec<_> = repository
        .refs
        .lines()
        .filter(|reference| !deleted.iter().any(|deleted| deleted == reference))
        .filter_map(|reference| checkpoint_turn(prefix, reference))
        .collect();
    assert_eq!(retained.len(), CHECKPOINTS_PER_ATTEMPT);
    assert_eq!(retained.iter().min(), Some(&4));
    assert_eq!(retained.iter().max(), Some(&23));
    assert!(repository
        .refs
        .lines()
        .filter(|reference| !deleted.iter().any(|deleted| deleted == reference))
        .any(|reference| reference == format!("{prefix}/metadata")));
    assert_eq!(
        deleted,
        (1..=3)
            .map(|turn| format!("{prefix}/{turn}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        repository
            .commands
            .iter()
            .filter(|(_, isolated)| *isolated)
            .count(),
        3
    );
    assert_eq!(
        repository.commands[0],
        (vec!["read-tree".into(), "HEAD".into()], true)
    );
    assert_eq!(
        repository.commands[1],
        (
            vec!["add".into(), "-A".into(), "--".into(), ".".into()],
            true
        )
    );
    assert!(repository.commands[3].0.contains(&"tree-object".into()));
    assert_eq!(
        repository.commands[4],
        (
            vec![
                "update-ref".into(),
                format!("{prefix}/23"),
                "commit-object".into()
            ],
            false
        )
    );
}

#[test]
fn lane_checkpoint_deletes_only_the_named_attempt_refs() {
    let root = repository();
    for (attempt, turn) in [("attempt_remove", 1), ("attempt_keep", 1)] {
        checkpoint::create(&mut checkpoint_repository(root.path()), attempt, turn).unwrap();
    }

    delete_attempt_checkpoint_refs(root.path(), "attempt_remove").unwrap();

    assert_eq!(
        git_text(
            root.path(),
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/domios/checkpoints"
            ]
        ),
        "refs/domios/checkpoints/attempt_keep/1"
    );
}

fn turn_target(
    canonical: &Path,
    worktree: &Path,
    branch: &str,
    ownership: Option<crate::plan::LaneOwnership>,
) -> LaneAttemptTarget {
    LaneAttemptTarget {
        plan_id: "plan".into(),
        task_id: "task".into(),
        attempt_id: "attempt_turn".into(),
        worktree_path: worktree.to_string_lossy().into_owned(),
        canonical_path: canonical.to_string_lossy().into_owned(),
        turn: 1,
        branch: Some(branch.into()),
        ownership,
    }
}

fn captured_turn(target: &LaneAttemptTarget) -> LaneTurnChangeStats {
    let mut stats = LaneTurnChangeStats::default();
    capture_turn(target, &mut stats, Instant::now() + CHECKPOINT_DEADLINE);
    stats
}

#[test]
fn lane_turn_writes_no_refs_or_objects_into_a_foreign_checkout() {
    let canonical = repository();
    let foreign = repository();
    fs::write(foreign.path().join("tracked.txt"), "base\nedited\n").unwrap();
    fs::write(foreign.path().join("new.txt"), "untracked\n").unwrap();
    let objects = || git_text(foreign.path(), &["count-objects", "-v"]);
    let before = objects();

    for ownership in [Some(crate::plan::LaneOwnership::ForeignCheckout), None] {
        let target = turn_target(canonical.path(), foreign.path(), "feature", ownership);
        let stats = captured_turn(&target);

        assert!(stats
            .numstat
            .is_some_and(|numstat| numstat.contains("tracked.txt")));
        assert_eq!(stats.checkpoint_ref, None);
        assert_eq!(stats.checkpoint_refusal, None);
    }
    assert_eq!(
        git_text(foreign.path(), &["for-each-ref", "refs/domios"]),
        ""
    );
    assert_eq!(objects(), before);
}

#[test]
fn lane_turn_still_checkpoints_a_domios_lane() {
    let parent = tempfile::tempdir().unwrap();
    let canonical = parent.path().join("project");
    fs::create_dir(&canonical).unwrap();
    git(&canonical, &["init"]);
    git(&canonical, &["config", "user.name", "Lane Stats Test"]);
    git(
        &canonical,
        &["config", "user.email", "lane-stats@example.invalid"],
    );
    fs::write(canonical.join("tracked.txt"), "base\n").unwrap();
    git(&canonical, &["add", "tracked.txt"]);
    git(&canonical, &["commit", "-m", "base"]);
    let lane = parent.path().join("project-worktrees").join("slug");
    git(
        &canonical,
        &[
            "worktree",
            "add",
            "-b",
            "lane/slug",
            &lane.to_string_lossy(),
        ],
    );
    fs::write(lane.join("tracked.txt"), "base\nlane\n").unwrap();

    for ownership in [Some(crate::plan::LaneOwnership::DomiosLane), None] {
        let target = turn_target(&canonical, &lane, "lane/slug", ownership);
        let mut stats = LaneTurnChangeStats {
            numstat: Some("1\t0\ttracked.txt\n".into()),
            ..Default::default()
        };
        let mut repository = FixedRepository::default();
        checkpoint_captured_turn(&target, &mut stats, |cwd, attempt_id, turn| {
            assert_eq!(cwd, lane.as_path());
            checkpoint::create(&mut repository, attempt_id, turn)
        });
        assert_eq!(
            stats.checkpoint_ref.as_deref(),
            Some("refs/domios/checkpoints/attempt_turn/1")
        );
        assert_eq!(stats.checkpoint_refusal, None);
        assert!(repository.commands.contains(&(
            vec![
                "update-ref".into(),
                "refs/domios/checkpoints/attempt_turn/1".into(),
                "commit-object".into(),
            ],
            false,
        )));
    }
}

#[test]
fn settled_transcript_turn_key_reads_only_current_transcript_ignoring_archived_epochs() {
    use crate::agent::chat_types::{MessageBlock, RichMessage, SessionDelta};
    use crate::agent::provider::{
        AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery,
    };
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::{
        ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport,
    };
    use crate::service::test_fixture::ServiceFixture;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    struct JsonlFixtureProvider {
        id: &'static str,
        lookups: Arc<AtomicUsize>,
    }

    impl AgentProvider for JsonlFixtureProvider {
        fn id(&self) -> &str {
            self.id
        }
        fn display_name(&self) -> &str {
            self.id
        }
        fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
            String::new()
        }
        fn readiness_strategy(&self) -> ReadinessStrategy {
            ReadinessStrategy::FixedDelay {
                duration: Duration::ZERO,
            }
        }
        fn task_delivery(&self) -> TaskDelivery {
            TaskDelivery::PtyInput
        }
        fn detect_from_title(&self, _: &str) -> bool {
            false
        }
        fn detect_from_output(&self, _: &str) -> bool {
            false
        }
        fn session_file_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
            self.lookups.fetch_add(1, Ordering::SeqCst);
            Some(Path::new(cwd).join(format!("{session}.jsonl")))
        }
        fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
            self.session_file_path(cwd, session)
        }
        fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
            None
        }
        fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
            None
        }
        fn parse_session_delta_bounded(
            &self,
            path: &Path,
            from: u64,
            budget: u64,
        ) -> Option<SessionDelta> {
            let chunk =
                codeterm_plugin::jsonl_window::read_records_from(path, from, budget.max(1)).ok()?;
            let mut offset = from;
            let mut messages = Vec::new();
            for line in chunk.bytes.split_inclusive(|byte| *byte == b'\n') {
                let record: serde_json::Value = serde_json::from_slice(line).ok()?;
                messages.push(RichMessage {
                    role: record["role"].as_str().unwrap_or("user").into(),
                    uuid: record["uuid"].as_str().map(str::to_owned),
                    blocks: vec![MessageBlock {
                        kind: "text".into(),
                        data: serde_json::json!({"text": record["text"]}),
                    }],
                    record_start: Some(offset),
                    ..Default::default()
                });
                offset += line.len() as u64;
            }
            Some(SessionDelta {
                new_offset: chunk.new_offset,
                messages,
            })
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    fs::write(
        dir.path().join("current.jsonl"),
        "{\"role\":\"assistant\",\"uuid\":\"cur-a1\",\"text\":\"done\"}\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("current-user-only.jsonl"),
        "{\"role\":\"user\",\"uuid\":\"cur-u1\",\"text\":\"hello\"}\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("archived.jsonl"),
        "{\"role\":\"assistant\",\"uuid\":\"arc-a1\",\"text\":\"old\"}\n",
    )
    .unwrap();

    let current_lookups = Arc::new(AtomicUsize::new(0));
    let archive_lookups = Arc::new(AtomicUsize::new(0));
    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("lane-current".into());
        tab.agent_session_id = Some("current".into());
        tab.cwd = Some(cwd.clone());
        tab.context_epoch_archives = vec![ContextEpochArchive {
            provider: "lane-archived".into(),
            cwd: cwd.clone(),
            session_id: "archived".into(),
            transport: ContextEpochTransport::AgentProvider,
            boundary: ContextEpochBoundary::ContextReset,
            visit: None,
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        }];
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsonlFixtureProvider {
            id: "lane-current",
            lookups: current_lookups.clone(),
        }));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsonlFixtureProvider {
            id: "lane-archived",
            lookups: archive_lookups.clone(),
        }));

    let key = settled_transcript_turn_key(&fixture.service, &tab_id);
    assert!(key.is_some());
    assert!(current_lookups.load(Ordering::SeqCst) > 0);
    assert_eq!(
        archive_lookups.load(Ordering::SeqCst),
        0,
        "lane turn key must not materialize archived context epochs"
    );

    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_session_id = Some("current-user-only".into());
    assert_eq!(settled_transcript_turn_key(&fixture.service, &tab_id), None);
    assert_eq!(archive_lookups.load(Ordering::SeqCst), 0);
}
