use std::fs;

use tempfile::TempDir;

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{AgentRole, Tab, TabCloseReason};
use crate::session::store::{
    AgentIdentitySnapshot, SessionSnapshot, SplitNodeSnapshot, TabSnapshot, WorkspaceSnapshot,
};

mod compaction_replay;
mod journal_repair;
mod permission_auto_confirm;
mod runtime_exit;

#[test]
fn failed_resume_target_survives_compaction_without_granting_binding_authority() {
    use super::reduce::sealed_checkpoints;
    let (journal, _dir) = new_journal();
    let operation = key("owned-tab", 1, "failed-resume");
    for transition in [
        LifecycleTransition::EpochOpened,
        LifecycleTransition::ResumeTargetRecorded {
            session_id: "owned-session".into(),
        },
        LifecycleTransition::RolledBack {
            reason: "opaque-failure".into(),
        },
    ] {
        journal.append(operation.clone(), transition).unwrap();
    }
    journal.compact().unwrap();
    let load = journal.load();
    assert!(sealed_checkpoints(&load.records).is_empty());
    assert!(load.records.iter().any(|record| matches!(record,
        JournalRecord::Transition { entry }
            if matches!(&entry.transition, LifecycleTransition::ResumeTargetRecorded { session_id } if session_id == "owned-session")
    )));
}

fn new_journal() -> (TabLifecycleJournal, TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let journal = TabLifecycleJournal::for_dir(dir.path().to_path_buf());
    (journal, dir)
}

fn key(tab_id: &str, epoch: u64, operation: &str) -> LifecycleKey {
    LifecycleKey::new(tab_id, LifecycleEpoch(epoch), operation)
}

fn full_launch_transitions(session_id: &str) -> [LifecycleTransition; 6] {
    [
        LifecycleTransition::EpochOpened,
        LifecycleTransition::ProviderIdentityCommitted {
            provider: "claude".into(),
        },
        LifecycleTransition::SessionBound {
            session_id: session_id.into(),
            binding_nonce: "nonce-1".into(),
            source: Default::default(),
        },
        LifecycleTransition::RoleBinding {
            role: Some("Manager".into()),
            role_profile: Some("orchestrator".into()),
            can_spawn: true,
            depth: 1,
        },
        LifecycleTransition::TeamBinding {
            team_id: Some("team-1".into()),
            parent_tab_id: None,
        },
        LifecycleTransition::LaunchReady,
    ]
}

fn commit_full_launch(journal: &TabLifecycleJournal, key: &LifecycleKey, session_id: &str) {
    for transition in full_launch_transitions(session_id) {
        journal.append(key.clone(), transition).unwrap();
    }
}

fn identity(epoch: Option<u64>, operation: Option<&str>) -> AgentIdentitySnapshot {
    AgentIdentitySnapshot {
        context_reading: None,
        description_origin: Default::default(),
        agent_runtime_state: None,
        agent_runtime_config: None,
        agent_runtime_questions: None,
        provisioned_cwd: None,
        session_binding_nonce: Some("nonce-1".into()),
        reported_session_binding_nonce: Some("nonce-1".into()),
        agent_state: None,
        turn_resume: None,
        boot_stage: None,
        boot_failure_reason: None,
        reasoning_effort: Default::default(),
        restorable_launch: Default::default(),
        context_epochs: vec![],
        prior_session_bindings: vec![],
        task_binding: None,
        roleless_tracked: false,
        managed: None,
        role_label: None,
        lifecycle_epoch: epoch,
        lifecycle_operation_id: operation.map(str::to_string),
    }
}

fn leaf(tab_id: &str) -> SplitNodeSnapshot {
    SplitNodeSnapshot::Leaf {
        created_at_ms: 0,
        purpose: Default::default(),
        icon: None,
        shell_profile: None,
        utility_created_at: 0,
        close_restore: None,
        tab_id: tab_id.into(),
        cwd: Some("D:/Developer/codeterm".into()),
        title: Some("claude — orchestrator".into()),
        description: None,
        title_level: Some("User".into()),
        agent_type: None,
        agent_type_locked: false,
        agent_session_id: None,
        agent_identity: None,
        role: None,
        role_profile: None,
        team_id: None,
        parent_tab_id: None,
        spawned_by_tab_id: None,
        neighbor_authority: None,
        report_target_tab_id: None,
        report_target_mesh_peer: None,
        ownership: None,
        remote_origin_peer_id: None,
        can_spawn: false,
        depth: 0,
        chat_view: None,
        auto_approve: false,
        permission_auto_confirm: false,
        audience: crate::multiplexer::types::TabAudience::Automation,
        agent_session_model: None,
        agent_planned_model: None,
        agent_requested_model: None,
        agent_provider_resolved_model: None,
        model_fallback: None,
        model_identity_mismatch: None,
        chatbackend_plugin_id: None,
        chatbackend_session_id: None,
        surface: None,
        watcher: None,
        pending_delivery: None,
    }
}

/// A tab that reached the end of a launch with every field committed.
fn committed_leaf(
    tab_id: &str,
    epoch: u64,
    operation: &str,
    session_id: &str,
) -> SplitNodeSnapshot {
    let mut node = leaf(tab_id);
    if let SplitNodeSnapshot::Leaf {
        agent_type,
        agent_type_locked,
        agent_session_id,
        agent_identity,
        role,
        role_profile,
        team_id,
        parent_tab_id,
        can_spawn,
        depth,
        ..
    } = &mut node
    {
        *agent_type = Some("claude".into());
        *agent_type_locked = true;
        *agent_session_id = Some(session_id.into());
        *agent_identity = Some(identity(Some(epoch), Some(operation)));
        *role = Some("Manager".into());
        *role_profile = Some("orchestrator".into());
        *team_id = Some("team-1".into());
        *parent_tab_id = Some("tab-parent".into());
        *can_spawn = true;
        *depth = 1;
    }
    node
}

/// Residue of a launch that never completed: role authority and a launch
/// nonce, with no provider or session ever committed.
fn partial_launch_leaf(tab_id: &str) -> SplitNodeSnapshot {
    let mut node = leaf(tab_id);
    if let SplitNodeSnapshot::Leaf {
        agent_identity,
        role,
        team_id,
        can_spawn,
        depth,
        ..
    } = &mut node
    {
        *agent_identity = Some(AgentIdentitySnapshot {
            reported_session_binding_nonce: None,
            restorable_launch: Default::default(),
            ..identity(None, None)
        });
        *role = Some("Worker".into());
        *team_id = Some("team-1".into());
        *can_spawn = true;
        *depth = 1;
    }
    node
}

/// A chatBackend-backed tab. Its transport commits no lifecycle transitions,
/// so any lineage it carries is journal-alien.
fn chat_backend_leaf(tab_id: &str, lineage: Option<(u64, &str)>) -> SplitNodeSnapshot {
    let mut node = leaf(tab_id);
    if let SplitNodeSnapshot::Leaf {
        chatbackend_plugin_id,
        chatbackend_session_id,
        agent_type,
        agent_session_id,
        agent_identity,
        role,
        role_profile,
        team_id,
        can_spawn,
        depth,
        ..
    } = &mut node
    {
        *chatbackend_plugin_id = Some("lmstudio".into());
        *chatbackend_session_id = Some("plugin-session".into());
        *agent_type = Some("lmstudio".into());
        *agent_session_id = Some("plugin-session".into());
        *agent_identity = Some(identity(
            lineage.map(|(epoch, _)| epoch),
            lineage.map(|(_, operation)| operation),
        ));
        *role = Some("Worker".into());
        *role_profile = Some("executor".into());
        *team_id = Some("team-1".into());
        *can_spawn = false;
        *depth = 2;
    }
    node
}

fn snapshot(leaves: Vec<SplitNodeSnapshot>) -> SessionSnapshot {
    SessionSnapshot {
        version: "test".into(),
        timestamp: 0,
        active_workspace_id: Some("ws".into()),
        teams: vec![],
        workspaces: vec![WorkspaceSnapshot {
            created_at_ms: 0,
            task_keys: Default::default(),
            id: "ws".into(),
            name: "Main".into(),
            active_tab_id: None,
            cwd: None,
            provisioned_cwd: None,
            protected: false,
            sort_order: 0,
            tabs: leaves
                .into_iter()
                .enumerate()
                .map(|(index, split_tree)| TabSnapshot {
                    last_active_at_ms: None,
                    last_opened_at_ms: None,
                    id: split_tree_tab_id(&split_tree),
                    title: "tab".into(),
                    description: None,
                    split_tree,
                    sort_order: index as i32,
                })
                .collect(),
        }],
    }
}

fn split_tree_tab_id(node: &SplitNodeSnapshot) -> String {
    match node {
        SplitNodeSnapshot::Leaf { tab_id, .. } => tab_id.clone(),
        SplitNodeSnapshot::Split { .. } => "split".into(),
    }
}

/// The real restore path. It takes no journal: restore is unconditional.
fn restored_tab(leaves: Vec<SplitNodeSnapshot>, tab_id: &str) -> Tab {
    MultiplexerState::from_session_snapshot(&snapshot(leaves))
        .get_tab(tab_id)
        .cloned()
        .expect("tab survives restore")
}

fn assert_full_authority(tab: &Tab, session_id: &str) {
    assert_eq!(tab.agent_type.as_deref(), Some("claude"));
    assert_eq!(tab.agent_session_id.as_deref(), Some(session_id));
    assert_eq!(tab.role, Some(AgentRole::Manager));
    assert_eq!(tab.role_profile.as_deref(), Some("orchestrator"));
    assert_eq!(tab.team_id.as_deref(), Some("team-1"));
    assert_eq!(tab.parent_tab_id.as_deref(), Some("tab-parent"));
    assert!(tab.can_spawn);
    assert_eq!(tab.depth, 1);
    assert_eq!(
        tab.reported_session_binding_nonce.as_deref(),
        Some("nonce-1")
    );
}

// The journal is telemetry; restore never consults it.

#[test]
fn restore_keeps_every_authority_field_with_no_journal_at_all() {
    let (journal, _dir) = new_journal();
    assert!(checkpoints(&journal.load()).is_empty());

    let tab = restored_tab(
        vec![committed_leaf("tab-a", 1, "op-a", "session-a")],
        "tab-a",
    );

    assert_full_authority(&tab, "session-a");
    assert_eq!(tab.lifecycle_epoch, Some(1));
    assert_eq!(tab.lifecycle_operation_id.as_deref(), Some("op-a"));
}

#[test]
fn restore_keeps_authority_when_the_journal_was_rebuilt() {
    let dir = tempfile::tempdir().unwrap();
    let first = TabLifecycleJournal::for_dir(dir.path().to_path_buf());
    commit_full_launch(&first, &key("tab-a", 1, "op-a"), "session-a");
    fs::remove_file(dir.path().join(JOURNAL_FILE_NAME)).unwrap();
    let rebuilt = TabLifecycleJournal::for_dir(dir.path().to_path_buf());
    assert!(checkpoints(&rebuilt.load()).is_empty());

    let tab = restored_tab(
        vec![committed_leaf("tab-a", 1, "op-a", "session-a")],
        "tab-a",
    );

    assert_full_authority(&tab, "session-a");
}

#[test]
fn restore_keeps_authority_across_epoch_and_operation_mismatch() {
    let (journal, _dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 2, "op-b"), "session-b");

    let tab = restored_tab(
        vec![committed_leaf("tab-a", 1, "op-a", "session-a")],
        "tab-a",
    );

    assert_full_authority(&tab, "session-a");
    assert_eq!(tab.lifecycle_epoch, Some(1));
    assert_eq!(tab.lifecycle_operation_id.as_deref(), Some("op-a"));
}

#[test]
fn restore_keeps_authority_with_a_refused_journal_tail() {
    let (journal, dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    let path = dir.path().join(JOURNAL_FILE_NAME);
    let mut body = fs::read_to_string(&path).unwrap();
    body.push_str("{\"record\":\"transition\",\"entry\":{\"seq\":99,\"key\"");
    fs::write(&path, body).unwrap();
    assert!(!journal.load().tail.is_intact());

    let tab = restored_tab(
        vec![committed_leaf("tab-a", 1, "op-a", "session-a")],
        "tab-a",
    );

    assert_full_authority(&tab, "session-a");
}

#[test]
fn restore_keeps_pre_journal_authority_without_stripping() {
    let mut node = committed_leaf("tab-legacy", 1, "op-legacy", "session-legacy");
    if let SplitNodeSnapshot::Leaf { agent_identity, .. } = &mut node {
        *agent_identity = Some(identity(None, None));
    }

    let tab = restored_tab(vec![node], "tab-legacy");

    assert_full_authority(&tab, "session-legacy");
    assert_eq!(tab.lifecycle_epoch, None);
    assert_eq!(tab.lifecycle_operation_id, None);
}

#[test]
fn restore_keeps_authority_with_half_a_lineage() {
    let mut node = committed_leaf("tab-a", 1, "op-a", "session-a");
    if let SplitNodeSnapshot::Leaf { agent_identity, .. } = &mut node {
        *agent_identity = Some(identity(Some(1), None));
    }

    let tab = restored_tab(vec![node], "tab-a");

    assert_full_authority(&tab, "session-a");
    assert_eq!(tab.lifecycle_epoch, Some(1));
    assert_eq!(tab.lifecycle_operation_id, None);
}

#[test]
fn restore_keeps_a_rolled_back_operations_snapshot_fields() {
    let (journal, _dir) = new_journal();
    let key = key("tab-a", 1, "op-a");
    commit_full_launch(&journal, &key, "session-a");
    journal
        .append(
            key.clone(),
            LifecycleTransition::RolledBack {
                reason: "agent exited".into(),
            },
        )
        .unwrap();
    assert!(checkpoints(&journal.load()).is_empty());

    let tab = restored_tab(
        vec![committed_leaf("tab-a", 1, "op-a", "session-a")],
        "tab-a",
    );

    assert_full_authority(&tab, "session-a");
}

#[test]
fn restore_keeps_a_role_claim_without_provider_identity() {
    let (journal, _dir) = new_journal();
    journal
        .append(
            key("tab-partial", 1, "op-partial"),
            LifecycleTransition::EpochOpened,
        )
        .unwrap();

    let tab = restored_tab(vec![partial_launch_leaf("tab-partial")], "tab-partial");

    assert_eq!(tab.role, Some(AgentRole::Worker));
    assert_eq!(tab.team_id.as_deref(), Some("team-1"));
    assert!(tab.can_spawn);
    assert_eq!(tab.depth, 1);
    assert_eq!(tab.agent_type, None, "no provider is ever invented");
}

#[test]
fn restore_keeps_a_chat_backend_tab_with_lineage() {
    let tab = restored_tab(
        vec![chat_backend_leaf("tab-chat", Some((1, "op-chat")))],
        "tab-chat",
    );

    assert!(tab.is_chat_backend());
    assert_eq!(tab.agent_type.as_deref(), Some("lmstudio"));
    assert_eq!(tab.agent_session_id.as_deref(), Some("plugin-session"));
    assert_eq!(tab.role, Some(AgentRole::Worker));
    assert_eq!(tab.role_profile.as_deref(), Some("executor"));
    assert_eq!(tab.team_id.as_deref(), Some("team-1"));
    assert_eq!(tab.depth, 2);
}

#[test]
fn a_plain_shell_restores_as_a_plain_shell() {
    let tab = restored_tab(vec![leaf("plain-shell")], "plain-shell");

    assert_eq!(tab.agent_type, None);
    assert_eq!(tab.agent_session_id, None);
    assert_eq!(tab.role, None);
    assert_eq!(tab.team_id, None);
    assert!(!tab.can_spawn);
    assert_eq!(tab.depth, 0);
}

#[test]
fn agent_type_write_provenance_does_not_change_committed_authority() {
    let (journal, _dir) = new_journal();
    let key = key("tab-a", 1, "op-a");
    commit_full_launch(&journal, &key, "session-a");
    journal
        .append(
            key,
            LifecycleTransition::AgentTypeWrite {
                origin: AgentTypeWriteOrigin::Parser,
                previous_provider: Some("claude".into()),
                new_provider: Some("claude".into()),
                attempted_provider: Some("codex".into()),
                caller_tab_id: Some("tab-caller".into()),
                session_id: Some("session-a".into()),
                nonce_verified: true,
                applied: false,
            },
        )
        .unwrap();

    let load = journal.load();
    let write = load.records.iter().find_map(|record| match record {
        JournalRecord::Transition { entry }
            if matches!(
                &entry.transition,
                LifecycleTransition::AgentTypeWrite { .. }
            ) =>
        {
            Some(&entry.transition)
        }
        _ => None,
    });
    assert!(matches!(
        write,
        Some(LifecycleTransition::AgentTypeWrite {
            origin: AgentTypeWriteOrigin::Parser,
            previous_provider: Some(previous),
            new_provider: Some(new),
            attempted_provider: Some(attempted),
            caller_tab_id: Some(caller),
            session_id: Some(session),
            nonce_verified: true,
            applied: false,
        }) if previous == "claude"
            && new == "claude"
            && attempted == "codex"
            && caller == "tab-caller"
            && session == "session-a"
    ));
    assert_eq!(checkpoints(&load)[0].authority.provider, "claude");
    assert!(checkpoints(&load)[0].agent_type_write.is_none());
}

#[test]
fn verified_identity_write_advances_checkpoint_and_survives_compaction() {
    let (journal, _dir) = new_journal();
    let key = key("tab-a", 1, "op-a");
    commit_full_launch(&journal, &key, "session-a");
    journal
        .append(
            key.clone(),
            LifecycleTransition::AgentTypeWrite {
                origin: AgentTypeWriteOrigin::Repair,
                previous_provider: Some("claude".into()),
                new_provider: Some("codex".into()),
                attempted_provider: Some("codex".into()),
                caller_tab_id: Some("repair-tab".into()),
                session_id: Some("session-a".into()),
                nonce_verified: true,
                applied: true,
            },
        )
        .unwrap();
    journal
        .append(
            key.clone(),
            LifecycleTransition::ProviderIdentityCommitted {
                provider: "codex".into(),
            },
        )
        .unwrap();
    journal
        .append(
            key,
            LifecycleTransition::SessionBound {
                session_id: "session-a".into(),
                binding_nonce: "nonce-1".into(),
                source: Default::default(),
            },
        )
        .unwrap();

    let history = checkpoint_history(&journal.load(), "tab-a");
    assert_eq!(history.first().unwrap().authority.provider, "codex");
    assert_eq!(
        history
            .first()
            .unwrap()
            .agent_type_write
            .as_ref()
            .unwrap()
            .origin,
        AgentTypeWriteOrigin::Repair
    );
    assert_eq!(history.last().unwrap().authority.provider, "claude");

    journal.compact().unwrap();
    let load = journal.load();
    assert_eq!(checkpoints(&load)[0].authority.provider, "codex");
    assert_eq!(
        checkpoints(&load)[0]
            .agent_type_write
            .as_ref()
            .unwrap()
            .origin,
        AgentTypeWriteOrigin::Repair
    );
    let compacted_history = checkpoint_history(&load, "tab-a");
    assert_eq!(
        compacted_history.last().unwrap().authority.provider,
        "claude"
    );
    assert!(compacted_history.len() <= PRIOR_CHECKPOINT_LIMIT + 1);
    assert!(load.records.iter().any(|record| matches!(
        record,
        JournalRecord::Transition { entry }
            if matches!(
                &entry.transition,
                LifecycleTransition::AgentTypeWrite {
                    origin: AgentTypeWriteOrigin::Repair,
                    applied: true,
                    ..
                }
            )
    )));
}

#[test]
fn compaction_retains_the_bounded_recent_checkpoint_lineage() {
    let (journal, _dir) = new_journal();
    for epoch in 1..=20 {
        commit_full_launch(
            &journal,
            &key("tab-a", epoch, &format!("op-{epoch}")),
            &format!("session-{epoch}"),
        );
    }

    let before = checkpoint_history(&journal.load(), "tab-a");
    assert_eq!(before.len(), PRIOR_CHECKPOINT_LIMIT + 1);
    assert_eq!(before.first().unwrap().key.epoch, LifecycleEpoch(20));
    assert_eq!(before.last().unwrap().key.epoch, LifecycleEpoch(4));

    journal.compact().unwrap();
    let after = checkpoint_history(&journal.load(), "tab-a");
    assert_eq!(after, before);
}

#[test]
fn unsealed_launch_never_becomes_a_checkpoint() {
    let (journal, _dir) = new_journal();
    let key = key("tab-a", 1, "op-a");
    journal
        .append(
            key.clone(),
            LifecycleTransition::ProviderIdentityCommitted {
                provider: "claude".into(),
            },
        )
        .unwrap();
    journal
        .append(
            key.clone(),
            LifecycleTransition::SessionBound {
                session_id: "session-a".into(),
                binding_nonce: "nonce-1".into(),
                source: Default::default(),
            },
        )
        .unwrap();

    assert!(checkpoints(&journal.load()).is_empty());
}

#[test]
fn rollback_withdraws_the_checkpoint() {
    let (journal, _dir) = new_journal();
    let key = key("tab-a", 1, "op-a");
    commit_full_launch(&journal, &key, "session-a");
    assert_eq!(checkpoints(&journal.load()).len(), 1);

    journal
        .append(
            key.clone(),
            LifecycleTransition::RolledBack {
                reason: "agent exited".into(),
            },
        )
        .unwrap();

    assert!(checkpoints(&journal.load()).is_empty());
}

#[test]
fn non_monotonic_sequence_refuses_the_rest_of_the_file() {
    let (journal, dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    let path = dir.path().join(JOURNAL_FILE_NAME);
    let body = fs::read_to_string(&path).unwrap();
    let mut lines = body.lines();
    let first = lines.next().unwrap().to_string();
    let second = lines.next().unwrap().to_string();
    fs::write(&path, format!("{second}\n{first}\n{second}\n")).unwrap();

    let load = journal.load();
    assert_eq!(load.records.len(), 1);
    assert!(matches!(load.tail, TailStatus::Refused { line: 2, .. }));
}

#[test]
fn repeated_sequence_keeps_the_last_record_instead_of_refusing() {
    let (journal, dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    let path = dir.path().join(JOURNAL_FILE_NAME);
    let first = fs::read_to_string(&path)
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_string();
    fs::write(&path, format!("{first}\n{first}\n")).unwrap();

    let load = journal.load();
    assert_eq!(load.records.len(), 1);
    assert_eq!(load.duplicate_seqs, 1);
    assert!(load.tail.is_intact());
}

#[test]
fn compaction_preserves_checkpoints_and_bounds_the_file() {
    let (journal, dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    commit_full_launch(&journal, &key("tab-b", 1, "op-b"), "session-b");
    journal
        .append(
            key("tab-b", 1, "op-b"),
            LifecycleTransition::Closed {
                reason: "user".to_string(),
            },
        )
        .unwrap();
    let before = checkpoints(&journal.load());
    let raw_records = journal.load().records.len();

    let written = journal.compact().unwrap();
    let after_load = journal.load();

    assert!(after_load.tail.is_intact());
    assert!(written < raw_records, "compaction must shrink the file");
    assert_eq!(checkpoints(&after_load), before);
    assert!(
        after_load
            .records
            .iter()
            .all(|record| record.tab_id() != "tab-b"),
        "a closed tab leaves no residue behind"
    );
    let path = dir.path().join(JOURNAL_FILE_NAME);
    assert!(fs::read_to_string(path).unwrap().ends_with('\n'));
}

#[test]
fn compaction_preserves_latest_verified_session_per_tab() {
    let mut history = Vec::new();
    let mut append = |key: LifecycleKey, transition| {
        history.push(JournalRecord::Transition {
            entry: LifecycleEntry {
                seq: history.len() as u64 + 1,
                key,
                transition,
                recorded_at: String::new(),
            },
        });
    };
    for (epoch, operation, session) in [(1, "op-a", "session-old"), (2, "op-b", "session-a")] {
        for transition in full_launch_transitions(session) {
            append(key("tab-a", epoch, operation), transition);
        }
    }
    let restored = key("tab-a", 3, "op-c");
    append(restored.clone(), LifecycleTransition::EpochOpened);
    append(
        restored.clone(),
        LifecycleTransition::RolledBack {
            reason: "restored without a live agent".into(),
        },
    );
    append(
        restored,
        LifecycleTransition::RestoreAwaitingAgentRestart {
            session_id: "session-a".into(),
        },
    );

    // The journal API cannot emit a sessionless checkpoint, so seed the reducer
    // input with the reported compacted shape.
    let checkpoint_seq = history.len() as u64 + 1;
    history.push(JournalRecord::Checkpoint {
        checkpoint: LifecycleCheckpoint {
            key: key("tab-a", 4, "identity-cleared"),
            committed_through: checkpoint_seq,
            authority: CommittedAuthority {
                provider: "codex".into(),
                session_id: String::new(),
                binding_nonce: String::new(),
                role: None,
                role_profile: None,
                team_id: None,
                parent_tab_id: None,
                can_spawn: false,
                depth: 0,
            },
            agent_type_write: None,
            prior_checkpoints: Vec::new(),
            sealed_at: String::new(),
        },
    });
    history.sort_by_key(JournalRecord::seq);

    let compacted = super::reduce::compact_records(&history);
    assert!(compacted.iter().any(|record| matches!(
        record,
        JournalRecord::Checkpoint { checkpoint }
            if checkpoint.authority.session_id.is_empty()
    )));
    assert!(!compacted.iter().any(|record| matches!(
        record,
        JournalRecord::Checkpoint { checkpoint }
            if checkpoint.authority.session_id == "session-a"
                || checkpoint.authority.session_id == "session-old"
    )));
    assert!(compacted.iter().any(|record| matches!(
        record,
        JournalRecord::Transition { entry }
            if entry.key.tab_id == "tab-a"
                && matches!(
                    &entry.transition,
                    LifecycleTransition::SessionBound { session_id, binding_nonce, .. }
                        if session_id == "session-a" && binding_nonce == "nonce-1"
                )
    )));
    assert!(!compacted.iter().any(|record| matches!(
        record,
        JournalRecord::Transition { entry }
            if matches!(
                &entry.transition,
                LifecycleTransition::SessionBound { session_id, .. }
                    if session_id == "session-old"
            )
    )));
}

#[test]
fn repeated_compaction_replaces_in_place_and_leaves_no_temp() {
    let (journal, dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    journal.compact().unwrap();
    commit_full_launch(&journal, &key("tab-a", 2, "op-b"), "session-b");
    journal.compact().unwrap();

    let residue: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert!(residue.is_empty(), "temp files left behind: {residue:?}");

    let after_compaction = journal.load();
    assert!(after_compaction.tail.is_intact());
    assert_eq!(checkpoints(&after_compaction).len(), 1);
    let seq = journal
        .append(key("tab-a", 3, "op-c"), LifecycleTransition::EpochOpened)
        .unwrap();
    assert!(seq > after_compaction.last_seq());
    assert!(journal.load().tail.is_intact());
}

#[test]
fn compaction_reaches_the_same_checkpoints_as_the_full_history() {
    let (journal, _dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    commit_full_launch(&journal, &key("tab-a", 2, "op-b"), "session-b");
    journal
        .append(key("tab-a", 3, "op-c"), LifecycleTransition::EpochOpened)
        .unwrap();

    let before = checkpoints(&journal.load());
    journal.compact().unwrap();
    let after = checkpoints(&journal.load());

    assert_eq!(before.len(), 1);
    assert_eq!(before, after);
}

#[test]
fn appends_continue_the_sequence_after_compaction() {
    let (journal, _dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    let highest = journal.load().last_seq();
    journal.compact().unwrap();

    let seq = journal
        .append(key("tab-a", 2, "op-b"), LifecycleTransition::EpochOpened)
        .unwrap();

    assert!(seq > highest);
    assert!(journal.load().tail.is_intact());
}

#[test]
fn next_epoch_follows_the_tabs_own_history() {
    let (journal, _dir) = new_journal();
    commit_full_launch(&journal, &key("tab-a", 1, "op-a"), "session-a");
    commit_full_launch(&journal, &key("tab-b", 7, "op-b"), "session-b");

    let load = journal.load();
    assert_eq!(next_epoch_for(&load, "tab-a"), LifecycleEpoch(2));
    assert_eq!(next_epoch_for(&load, "tab-b"), LifecycleEpoch(8));
    assert_eq!(next_epoch_for(&load, "tab-fresh"), LifecycleEpoch::first());
}

#[test]
fn next_epoch_for_tab_tracks_the_cached_journal_cursor() {
    let (journal, dir) = new_journal();
    assert_eq!(journal.next_epoch_for_tab("tab-a"), LifecycleEpoch::first());
    journal
        .append(key("tab-a", 7, "op-a"), LifecycleTransition::EpochOpened)
        .unwrap();
    assert_eq!(journal.next_epoch_for_tab("tab-a"), LifecycleEpoch(8));
    assert_eq!(journal.next_epoch_for_tab("tab-b"), LifecycleEpoch::first());

    let reopened = TabLifecycleJournal::for_dir(dir.path().to_path_buf());
    assert_eq!(reopened.next_epoch_for_tab("tab-a"), LifecycleEpoch(8));
}

#[test]
fn a_close_reason_survives_the_journal_round_trip() {
    let (journal, _dir) = new_journal();
    let k = key("tab-a", 1, "op-a");
    commit_full_launch(&journal, &k, "session-a");
    journal
        .append(
            k.clone(),
            LifecycleTransition::Closed {
                reason: TabCloseReason::Watchdog.label().to_string(),
            },
        )
        .unwrap();

    // Bind the load: `closed` borrows from it, so it must outlive the statement.
    let loaded = journal.load();
    let closed: Vec<&LifecycleTransition> = loaded
        .records
        .iter()
        .filter_map(|record| match record {
            JournalRecord::Transition { entry } => Some(&entry.transition),
            _ => None,
        })
        .filter(|transition| matches!(transition, LifecycleTransition::Closed { .. }))
        .collect();
    assert_eq!(closed.len(), 1);
    assert_eq!(
        closed[0],
        &LifecycleTransition::Closed {
            reason: TabCloseReason::Watchdog.label().to_string(),
        },
        "the journal must name the seam that closed the tab"
    );
}

#[test]
fn remote_ownership_release_is_a_diagnostic_and_survives_compaction() {
    use super::reduce::{compact_records, sealed_checkpoints};

    let (journal, _dir) = new_journal();
    let launch = key("tab-a", 1, "op-a");
    commit_full_launch(&journal, &launch, "session-a");
    journal
        .append(
            launch.clone(),
            LifecycleTransition::RemoteOwnershipReleased {
                peer_id: "peer-eight".into(),
                peer_name: "eight".into(),
                caller_tab_id: Some("orchestrator".into()),
            },
        )
        .unwrap();

    let loaded = journal.load();
    let release = loaded.records.iter().find_map(|record| match record {
        JournalRecord::Transition { entry } => match &entry.transition {
            LifecycleTransition::RemoteOwnershipReleased { .. } => Some(entry.transition.clone()),
            _ => None,
        },
        JournalRecord::Checkpoint { .. } => None,
    });
    assert_eq!(
        release,
        Some(LifecycleTransition::RemoteOwnershipReleased {
            peer_id: "peer-eight".into(),
            peer_name: "eight".into(),
            caller_tab_id: Some("orchestrator".into()),
        })
    );
    assert_eq!(
        sealed_checkpoints(&loaded.records),
        sealed_checkpoints(&compact_records(&loaded.records))
    );
}

#[test]
fn a_close_record_written_before_attribution_reads_as_unattributed() {
    let decoded: LifecycleTransition = serde_json::from_str(r#"{"transition":"closed"}"#).unwrap();
    assert_eq!(
        decoded,
        LifecycleTransition::Closed {
            reason: "unattributed".to_string(),
        },
        "a pre-attribution journal line still loads, and says so"
    );
    assert_ne!(
        decoded,
        LifecycleTransition::Closed {
            reason: TabCloseReason::User.label().to_string(),
        },
        "an unattributed close must never be read back as a user close"
    );
}

fn at(seq: u64, key: &LifecycleKey, transition: LifecycleTransition) -> JournalRecord {
    JournalRecord::Transition {
        entry: LifecycleEntry {
            seq,
            key: key.clone(),
            transition,
            recorded_at: String::new(),
        },
    }
}

fn sealed_launch(first_seq: u64, key: &LifecycleKey, session_id: &str) -> Vec<JournalRecord> {
    [
        LifecycleTransition::EpochOpened,
        LifecycleTransition::ProviderIdentityCommitted {
            provider: "claude".into(),
        },
        LifecycleTransition::SessionBound {
            session_id: session_id.into(),
            binding_nonce: format!("nonce-{session_id}"),
            source: Default::default(),
        },
        LifecycleTransition::LaunchReady,
    ]
    .into_iter()
    .enumerate()
    .map(|(offset, transition)| at(first_seq + offset as u64, key, transition))
    .collect()
}

#[test]
fn restore_contract_awaiting_agent_restart_never_creates_or_alters_a_checkpoint() {
    use super::reduce::{compact_records, sealed_checkpoints};

    let first = key("tab-a", 1, "op-a");
    let decision = LifecycleTransition::RestoreAwaitingAgentRestart {
        session_id: "session-a".into(),
    };
    assert!(
        sealed_checkpoints(&[at(
            1,
            &key("tab-a", 2, "restore-decision"),
            decision.clone()
        )])
        .is_empty(),
        "a diagnostic alone never seals"
    );

    let mut plain = sealed_launch(1, &first, "session-a");
    let mut diagnosed = plain.clone();
    diagnosed.push(at(10, &first, decision.clone()));
    diagnosed.push(at(11, &key("tab-a", 2, "restore-decision"), decision));
    assert!(!sealed_checkpoints(&plain).is_empty());
    assert_eq!(sealed_checkpoints(&diagnosed), sealed_checkpoints(&plain));

    let later = sealed_launch(20, &key("tab-a", 3, "op-c"), "session-c");
    plain.extend(later.clone());
    diagnosed.extend(later);
    let expected = sealed_checkpoints(&plain);
    assert_eq!(expected[0].authority.session_id, "session-c");
    assert_eq!(sealed_checkpoints(&diagnosed), expected);
    assert_eq!(sealed_checkpoints(&compact_records(&diagnosed)), expected);
}
