use super::persistence_test_support::{
    desk_delta_snapshot, stop_test_worker, test_snapshot, test_worker,
};
use super::*;
use crate::storage::{Storage, StorageConfig};
use std::sync::mpsc::TryRecvError;
use std::sync::Arc;

fn test_adapter(root: &std::path::Path) -> crate::session::store::StorageDeskAdapter {
    let storage = Storage::open(root, StorageConfig::default()).expect("Storage owner");
    crate::session::store::StorageDeskAdapter::from_storage(storage)
}

fn fixture_snapshot(id: &str) -> crate::session::SessionSnapshot {
    serde_json::from_value(serde_json::json!({
        "version":"3", "timestamp":37, "active_workspace_id":format!("ws-{id}"),
        "workspaces":[{"id":format!("ws-{id}"), "name":id, "active_tab_id":id,
            "tabs":[{"id":id,"title":"Fixture","split_tree":{"type":"Leaf","tab_id":id,
                "agent_type":"fixture-provider","agent_session_id":format!("session-{id}"),
                "role":"worker", "agent_identity":{"session_binding_nonce":format!("nonce-{id}"),
                    "reported_session_binding_nonce":format!("nonce-{id}"),
                    "prior_session_bindings":[], "agent_runtime_config":{"systemPrompt":"opaque-prompt"},
                    "restorable_launch":{"identity_instructions":"opaque-identity"}}}}]}]
    })).unwrap()
}

fn fixture_desk() -> (
    crate::service::test_fixture::ServiceFixture,
    tempfile::TempDir,
    Storage,
    PersistenceBackend,
) {
    let current = fixture_snapshot("current");
    let service = crate::service::test_fixture::ServiceFixture::new(
        crate::multiplexer::state::MultiplexerState::from_session_snapshot(&current),
    );
    let root = tempfile::tempdir().unwrap();
    let storage = Storage::open(root.path(), StorageConfig::default()).unwrap();
    let adapter = crate::session::store::StorageDeskAdapter::from_storage(storage.clone());
    adapter
        .import_snapshot(&current, desk_agent_session_identities(&current))
        .unwrap();
    for name in ["One", "Two", "Three"] {
        let state = adapter.state().unwrap();
        adapter
            .rename_workspace(
                "ws-current".into(),
                state.workspace_revisions["ws-current"],
                name.into(),
            )
            .unwrap();
    }
    let revision = adapter.state().unwrap().revision;
    (
        service,
        root,
        storage,
        PersistenceBackend::Storage { adapter, revision },
    )
}

#[test]
fn fixture_import_into_initialized_revision_preserves_existing_and_reopens_exact_bindings() {
    let (fixture, root, storage, mut backend) = fixture_desk();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut("current")
        .unwrap()
        .hidden = true;
    let hidden_before =
        serde_json::to_value(fixture.service.mux.read().get_tab("current").unwrap()).unwrap();
    let mut incoming = fixture_snapshot("imported");
    incoming
        .workspaces
        .extend(fixture_snapshot("another").workspaces);
    incoming.teams.push(codeterm_types::team::Team {
        id: "fixture-team".into(),
        name: Some("Fixture".into()),
        lifecycle: codeterm_types::team::TeamLifecycle::Active,
        created_at: 37,
        workspace_id: "ws-imported".into(),
        locked: false,
    });
    let binding = crate::multiplexer::types::TaskBinding {
        plan_id: Some("fixture-plan".into()),
        task_id: Some("fixture-task".into()),
        bound_at: 37,
        ..Default::default()
    };
    if let crate::session::store::SplitNodeSnapshot::Leaf {
        team_id,
        agent_identity,
        ..
    } = &mut incoming.workspaces[0].tabs[0].split_tree
    {
        *team_id = Some("fixture-team".into());
        agent_identity.as_mut().unwrap().task_binding = Some(binding.clone());
    }
    let mut plan = codeterm_types::plan::Plan::new(
        "Fixture".into(),
        fixture.temp.path().to_string_lossy().into_owned(),
        Default::default(),
    );
    plan.id = "fixture-plan".into();
    plan.team_id = Some("fixture-team".into());
    plan.tasks.push(
        serde_json::from_value(
            serde_json::json!({"id":"fixture-task","name":"Fixture task",
        "type":"implementation","status":"in_progress","assigned_tab_id":"imported"}),
        )
        .unwrap(),
    );
    let expected = validate_fixture_snapshot(&incoming).unwrap();
    let prior = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap()
        .value;
    assert_ne!(prior.revision.to_string(), "r0");
    assert_eq!(
        commit_fixture(
            &fixture.service,
            &mut backend,
            incoming,
            &[plan.clone()],
            || Ok(()),
            || {}
        )
        .unwrap()
        .tabs,
        2
    );
    let saved = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap()
        .value;
    assert_eq!(saved.snapshot.workspaces[0], prior.snapshot.workspaces[0]);
    assert_eq!(saved.snapshot.workspaces[1], expected.workspaces[0]);
    assert_eq!(saved.snapshot.workspaces[2], expected.workspaces[1]);
    assert_eq!(saved.snapshot.teams, expected.teams);
    assert_eq!(saved.snapshot.agent_session_identities.len(), 3);
    assert_eq!(fixture.service.plan_store.get("fixture-plan"), Some(plan));
    assert_eq!(
        serde_json::to_value(fixture.service.mux.read().get_tab("current").unwrap()).unwrap(),
        hidden_before
    );
    let live = fixture.service.mux.read();
    let imported = live.get_tab("imported").unwrap();
    assert_eq!(
        imported.agent_session_id.as_deref(),
        Some("session-imported")
    );
    assert_eq!(
        imported.session_binding_nonce.as_deref(),
        Some("nonce-imported")
    );
    assert_eq!(
        imported.reported_session_binding_nonce.as_deref(),
        Some("nonce-imported")
    );
    assert_eq!(
        imported.restorable_launch.identity_instructions.as_deref(),
        Some("opaque-identity")
    );
    assert_eq!(imported.task_binding.as_ref(), Some(&binding));
    drop(live);
    drop(backend);
    storage.shutdown().wait(Duration::from_secs(5)).unwrap();
    drop(storage);
    let reopened = Storage::open(root.path(), StorageConfig::default()).unwrap();
    let adapter = crate::session::store::StorageDeskAdapter::from_storage(reopened.clone());
    assert_eq!(adapter.state().unwrap(), saved);
    let restored = crate::multiplexer::state::MultiplexerState::from_session_snapshot(
        &adapter.snapshot().unwrap(),
    );
    let imported = restored.get_tab("imported").unwrap();
    assert_eq!(
        imported.agent_session_id.as_deref(),
        Some("session-imported")
    );
    assert_eq!(
        imported.reported_session_binding_nonce.as_deref(),
        Some("nonce-imported")
    );
    assert_eq!(
        imported.agent_runtime_config.as_ref().unwrap()["systemPrompt"],
        "opaque-prompt"
    );
    assert_eq!(
        imported.restorable_launch.identity_instructions.as_deref(),
        Some("opaque-identity")
    );
    assert_eq!(imported.task_binding.as_ref(), Some(&binding));
}

#[test]
fn fixture_precommit_collisions_references_and_plan_text_preserve_desk_and_mux() {
    for case in [
        "workspace",
        "tab",
        "session",
        "session-cross-provider",
        "team",
        "reference",
        "plan-text",
        "pty",
        "preparation",
    ] {
        let (fixture, _root, storage, mut backend) = fixture_desk();
        let mut incoming = serde_json::to_value(fixture_snapshot("imported")).unwrap();
        let mut plans = Vec::new();
        match case {
            "workspace" => {
                incoming["workspaces"][0]["id"] = serde_json::json!("ws-current");
                incoming["active_workspace_id"] = serde_json::json!("ws-current");
            }
            "tab" => {
                incoming["workspaces"][0]["tabs"][0]["id"] = serde_json::json!("current");
                incoming["workspaces"][0]["tabs"][0]["split_tree"]["tab_id"] =
                    serde_json::json!("current");
                incoming["workspaces"][0]["active_tab_id"] = serde_json::json!("current");
            }
            "session" => {
                incoming["workspaces"][0]["tabs"][0]["split_tree"]["agent_session_id"] =
                    serde_json::json!("session-current")
            }
            "session-cross-provider" => {
                incoming["workspaces"][0]["tabs"][0]["split_tree"]["agent_session_id"] =
                    serde_json::json!("session-current");
                incoming["workspaces"][0]["tabs"][0]["split_tree"]["agent_type"] =
                    serde_json::json!("another-provider");
            }
            "team" => {
                fixture
                    .service
                    .mux
                    .write()
                    .upsert_team(codeterm_types::team::Team {
                        id: "team".into(),
                        name: None,
                        lifecycle: codeterm_types::team::TeamLifecycle::Active,
                        created_at: 1,
                        workspace_id: "ws-current".into(),
                        locked: false,
                    });
                incoming["teams"] = serde_json::json!([{"id":"team","workspace_id":"ws-imported","created_at":1,"lifecycle":"active"}]);
            }
            "reference" => {
                incoming["workspaces"][0]["active_tab_id"] = serde_json::json!("missing")
            }
            "plan-text" => {
                let mut plan = codeterm_types::plan::Plan::new(
                    "x".repeat(257),
                    "/fixture".into(),
                    Default::default(),
                );
                plan.id = "invalid-plan".into();
                plans.push(plan);
            }
            "pty" => {
                fixture
                    .service
                    .mux
                    .write()
                    .link_pty("current", "live-pty".into());
            }
            "preparation" => {}
            _ => unreachable!(),
        }
        let before = storage
            .desk()
            .snapshot()
            .wait(Duration::from_secs(5))
            .unwrap()
            .value;
        let mux_before = fixture_mux_value(&fixture.service.mux.read()).unwrap();
        let error = commit_fixture(
            &fixture.service,
            &mut backend,
            serde_json::from_value(incoming).unwrap(),
            &plans,
            || {
                if case == "preparation" {
                    Err("Injected fixture directory failure".into())
                } else {
                    Ok(())
                }
            },
            || {},
        )
        .unwrap_err();
        assert!(!error.terminal, "{case}: {}", error.reason);
        assert_eq!(
            storage
                .desk()
                .snapshot()
                .wait(Duration::from_secs(5))
                .unwrap()
                .value,
            before,
            "{case}"
        );
        assert_eq!(
            fixture_mux_value(&fixture.service.mux.read()).unwrap(),
            mux_before,
            "{case}"
        );
        assert!(fixture.service.plan_store.get("invalid-plan").is_none());
    }
}

#[test]
fn fixture_competing_revision_refuses_without_fixture_rows_or_retry() {
    let (fixture, _root, storage, mut backend) = fixture_desk();
    let competing = crate::session::store::StorageDeskAdapter::from_storage(storage.clone());
    let mut after_competitor = None;
    let error = commit_fixture(
        &fixture.service,
        &mut backend,
        fixture_snapshot("imported"),
        &[],
        || {
            let before = competing.state().unwrap();
            competing
                .rename_workspace(
                    "ws-current".into(),
                    before.workspace_revisions["ws-current"],
                    "Competing".into(),
                )
                .unwrap();
            after_competitor = Some(competing.state().unwrap());
            Ok(())
        },
        || {},
    )
    .unwrap_err();
    assert!(!error.terminal);
    assert!(error.reason.contains("competing desk revision"));
    assert_eq!(competing.state().unwrap(), after_competitor.unwrap());
    assert!(fixture.service.mux.read().get_tab("imported").is_none());
}

#[test]
fn fixture_catalogue_only_collision_preserves_the_initialized_desk() {
    let (fixture, _root, storage, mut backend) = fixture_desk();
    let mut before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap()
        .value;
    before
        .snapshot
        .agent_session_identities
        .push(codeterm_storage::DeskAgentSessionIdentity {
            provider: "fixture-provider".into(),
            session_id: "session-imported".into(),
            record_provider: "fixture-provider".into(),
            role: "Worker".into(),
            role_profile: None,
            parent_tab_id: None,
            can_spawn: false,
        });
    storage
        .desk()
        .save_preserving(before.snapshot, before.revision)
        .wait(Duration::from_secs(5))
        .unwrap();
    let before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap()
        .value;
    let error = commit_fixture(
        &fixture.service,
        &mut backend,
        fixture_snapshot("imported"),
        &[],
        || Ok(()),
        || {},
    )
    .unwrap_err();
    assert!(!error.terminal);
    assert!(error.reason.contains("identity collision"));
    assert_eq!(
        storage
            .desk()
            .snapshot()
            .wait(Duration::from_secs(5))
            .unwrap()
            .value,
        before
    );
}

#[test]
fn fixture_before_submission_pty_race_refuses_without_fixture_writes() {
    let (fixture, _root, storage, mut backend) = fixture_desk();
    let before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap()
        .value;
    let error = commit_fixture(
        &fixture.service,
        &mut backend,
        fixture_snapshot("imported"),
        &[],
        || {
            fixture
                .service
                .mux
                .write()
                .link_pty("current", "admission-race-pty".into());
            Ok(())
        },
        || panic!("a changed mux must refuse before submission"),
    )
    .unwrap_err();
    assert!(!error.terminal);
    assert!(error.reason.contains("mux changed before submission"));
    assert_eq!(
        storage
            .desk()
            .snapshot()
            .wait(Duration::from_secs(5))
            .unwrap()
            .value,
        before
    );
    let live = fixture.service.mux.read();
    assert_eq!(
        live.get_tab("current").unwrap().pty_id.as_deref(),
        Some("admission-race-pty")
    );
    assert!(live.get_tab("imported").is_none());
}

#[test]
fn fixture_desk_commit_failure_reports_uncertain_once_without_plan_or_mux_publication() {
    let (fixture, _root, storage, mut backend) = fixture_desk();
    let before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap()
        .value;
    storage
        .inject_fault(codeterm_storage::Fault::FailNextCommit)
        .wait(Duration::from_secs(5))
        .unwrap();
    let submissions = std::cell::Cell::new(0);
    let error = commit_fixture(
        &fixture.service,
        &mut backend,
        fixture_snapshot("imported"),
        &[],
        || Ok(()),
        || {
            submissions.set(submissions.get() + 1);
        },
    )
    .unwrap_err();
    assert!(error.terminal);
    assert!(error
        .reason
        .contains("stage=desk desk=uncertain plans=not_started mux=not_published"));
    assert_eq!(submissions.get(), 1);
    assert_eq!(
        storage
            .desk()
            .snapshot()
            .wait(Duration::from_secs(5))
            .unwrap()
            .value,
        before
    );
    assert!(fixture.service.mux.read().get_tab("imported").is_none());
}

#[test]
fn fixture_public_import_acknowledges_only_unchanged_committed_shutdown_state_without_write() {
    let (fixture, _root, storage, backend) = fixture_desk();
    let mailbox = Arc::new(PersistenceMailbox::default());
    let worker = SessionPersistenceWorker {
        mailbox: mailbox.clone(),
        next_revision: Arc::new(AtomicU64::new(0)),
        submission_order: Arc::new(parking_lot::Mutex::new(())),
    };
    assert!(fixture.service.set_ext(worker.clone()).is_ok());
    std::thread::spawn(move || run_worker(mailbox, None, backend));
    assert_eq!(
        import_fixture(
            &fixture.service,
            fixture_snapshot("imported"),
            vec![],
            || Ok(())
        )
        .unwrap(),
        1
    );
    let committed = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap()
        .value;
    assert!(matches!(
        write_session_snapshot(&fixture.service, &fixture.service.mux),
        Ok(SaveOutcome::Saved)
    ));
    assert_eq!(
        storage
            .desk()
            .snapshot()
            .wait(Duration::from_secs(5))
            .unwrap()
            .value,
        committed
    );
    let captured = fixture.service.mux.read().to_session_snapshot();
    assert!(worker
        .submit_snapshot(captured, SaveIntent::AuthorizedReduction, true)
        .unwrap_err()
        .contains("restart required"));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut("current")
        .unwrap()
        .title = "Changed after import".into();
    assert!(
        write_session_snapshot(&fixture.service, &fixture.service.mux)
            .unwrap_err()
            .contains("restart required")
    );
    assert_eq!(
        storage
            .desk()
            .snapshot()
            .wait(Duration::from_secs(5))
            .unwrap()
            .value,
        committed
    );
    stop_worker(&fixture.service).unwrap();
}

#[test]
fn fixture_post_submission_pty_race_keeps_live_mux_and_reports_committed_stages() {
    let (fixture, _root, storage, backend) = fixture_desk();
    let mux = fixture.service.mux.clone();
    let (submitted_tx, submitted_rx) = mpsc::channel();
    let (changed_tx, changed_rx) = mpsc::channel();
    let race = std::thread::spawn(move || {
        submitted_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        mux.write().link_pty("current", "racing-pty".into());
        let state = fixture_mux_value(&mux.read()).unwrap();
        changed_tx.send(()).unwrap();
        state
    });
    let mailbox = Arc::new(PersistenceMailbox::default());
    let worker = SessionPersistenceWorker {
        mailbox: mailbox.clone(),
        next_revision: Arc::new(AtomicU64::new(0)),
        submission_order: Arc::new(parking_lot::Mutex::new(())),
    };
    std::thread::spawn(move || run_worker(mailbox, None, backend));
    let service = fixture.service.weak_self().upgrade().unwrap();
    let (response, completion) = mpsc::channel();
    worker
        .configure(WorkerMessage::Fixture {
            response,
            operation: Box::new(move |backend| {
                commit_fixture(
                    &service,
                    backend,
                    fixture_snapshot("imported"),
                    &[],
                    || Ok(()),
                    || {
                        submitted_tx.send(()).unwrap();
                        changed_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    },
                )
            }),
        })
        .unwrap();
    let error = completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap()
        .unwrap_err();
    let racing_state = race.join().unwrap();
    assert!(error.contains("stage=publication desk=committed plans=committed mux=not_published"));
    assert_eq!(
        fixture_mux_value(&fixture.service.mux.read()).unwrap(),
        racing_state
    );
    assert_eq!(
        worker
            .submit_snapshot(test_snapshot(1), SaveIntent::AuthorizedReduction, false)
            .unwrap_err(),
        error
    );
    assert_eq!(worker.flush().unwrap_err(), error);
    assert!(fixture.service.mux.read().get_tab("imported").is_none());
    assert_eq!(
        storage
            .desk()
            .snapshot()
            .wait(Duration::from_secs(5))
            .unwrap()
            .value
            .snapshot
            .workspaces
            .len(),
        2
    );
    stop_test_worker(&worker);
}

#[test]
fn fixture_owner_drains_normal_and_reduction_then_freezes_stale_requests_and_stops() {
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let committed = Arc::new(AtomicU64::new(0));
    let written = committed.clone();
    let worker = test_worker(move |revision| {
        started_tx.send(revision).unwrap();
        if revision == 1 {
            release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        }
        written.store(revision, Ordering::SeqCst);
        Ok(SaveOutcome::Saved)
    });
    worker
        .submit_snapshot(test_snapshot(1), SaveIntent::PreserveDesk, false)
        .unwrap();
    assert_eq!(started_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
    let completion = worker
        .submit_snapshot_ordered(
            test_snapshot(2),
            SaveIntent::AuthorizedReduction,
            true,
            false,
        )
        .unwrap()
        .unwrap();
    let (response, imported) = mpsc::channel();
    worker
        .configure(WorkerMessage::Fixture {
            operation: Box::new(move |_| {
                assert_eq!(committed.load(Ordering::SeqCst), 2);
                Ok(super::fixture_import::FixtureCommitted {
                    tabs: 1,
                    mux: serde_json::Value::Null,
                })
            }),
            response,
        })
        .unwrap();
    assert!(matches!(imported.try_recv(), Err(TryRecvError::Empty)));
    assert!(worker
        .submit_snapshot(test_snapshot(2), SaveIntent::AuthorizedReduction, false)
        .unwrap_err()
        .contains("suspended"));
    release_tx.send(()).unwrap();
    assert_eq!(started_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 2);
    assert!(matches!(
        completion.recv_timeout(Duration::from_secs(5)).unwrap(),
        Ok(SaveOutcome::Saved)
    ));
    assert_eq!(
        imported
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap(),
        1
    );
    assert!(worker
        .submit_snapshot(test_snapshot(3), SaveIntent::AuthorizedReduction, false)
        .unwrap_err()
        .contains("restart required"));
    assert!(worker.flush().unwrap_err().contains("restart required"));
    stop_test_worker(&worker);
}

fn pending_worker() -> SessionPersistenceWorker {
    let mailbox = Arc::new(PersistenceMailbox::default());
    let worker = SessionPersistenceWorker {
        mailbox: mailbox.clone(),
        next_revision: Arc::new(AtomicU64::new(0)),
        submission_order: Arc::new(parking_lot::Mutex::new(())),
    };
    std::thread::spawn(move || run_worker(mailbox, None, PersistenceBackend::Pending));
    worker
}

#[test]
fn mutation_submitted_before_storage_init_is_committed_and_restored_after_restart() {
    let root = tempfile::tempdir().expect("storage root");
    let authority = crate::startup::open_instance_storage_at(root.path());
    let storage = authority
        .require_ready()
        .expect("real startup initializes storage")
        .clone();
    let adapter = crate::session::store::StorageDeskAdapter::from_storage(storage.clone());
    assert!(adapter
        .snapshot()
        .expect("real startup seeds the empty desk")
        .workspaces
        .is_empty());
    let worker = pending_worker();
    let (state, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace_id = state.list_workspaces()[0].id.clone();
    let mux = Arc::new(codeterm_util::lock_hold::TimedRwLock::new(
        "preinit-persistence-test",
        state,
    ));

    mux.write()
        .rename_workspace(&workspace_id, "Mutation before storage init")
        .expect("pre-init mutation");
    worker
        .submit_current(&mux, SaveIntent::PreserveDesk, false)
        .expect("retain first pre-init revision");
    mux.write()
        .rename_workspace(&workspace_id, "Latest pre-init mutation")
        .expect("latest pre-init mutation");
    worker
        .submit_current(&mux, SaveIntent::PreserveDesk, false)
        .expect("retain latest pre-init revision");

    worker
        .configure(WorkerMessage::InstallStorage(adapter))
        .expect("initialize Storage desk backend");
    worker.flush().expect("flush retained pre-init mutation");
    stop_test_worker(&worker);
    storage
        .shutdown()
        .wait(PERSISTENCE_DEADLINE)
        .expect("close first Storage owner");
    drop(authority);

    let restarted_authority = crate::startup::open_instance_storage_at(root.path());
    let restarted_storage = restarted_authority
        .require_ready()
        .expect("restart opens initialized Storage")
        .clone();
    let restarted =
        crate::session::store::StorageDeskAdapter::from_storage(restarted_storage.clone());
    let snapshot = restarted.snapshot().expect("restored Storage desk");
    let restored = crate::multiplexer::state::MultiplexerState::from_session_snapshot(&snapshot);
    assert_eq!(
        restored.list_workspaces()[0].name,
        "Latest pre-init mutation",
        "the latest mutation submitted before backend initialization survives restart"
    );
    restarted_storage
        .shutdown()
        .wait(PERSISTENCE_DEADLINE)
        .expect("close restarted Storage owner");
    drop(restarted_authority);
}

#[test]
fn session_persist_projection_drops_only_orphan_teams_deterministically() {
    let mut snapshot = desk_delta_snapshot(1);
    let valid_team = codeterm_types::team::Team::new("ws-0", 1);
    let orphan_team = codeterm_types::team::Team::new("removed-workspace", 2);
    let valid_id = valid_team.id.clone();
    snapshot.teams = vec![valid_team, orphan_team];

    let first = crate::session::store::project_snapshot(&snapshot, Vec::new()).unwrap();
    let second = crate::session::store::project_snapshot(&snapshot, Vec::new()).unwrap();

    assert_eq!(first, second);
    assert_eq!(first.workspaces.len(), 1);
    assert_eq!(
        first
            .teams
            .iter()
            .map(|team| team.id.as_str())
            .collect::<Vec<_>>(),
        vec![valid_id.as_str()]
    );
}

#[test]
fn runtime_team_projection_preserves_persisted_order_and_appends_new_teams() {
    use codeterm_types::team::{Team, TeamLifecycle};

    let mut persisted = desk_delta_snapshot(1);
    persisted.teams = ["team-z", "team-a"]
        .into_iter()
        .enumerate()
        .map(|(index, id)| Team {
            locked: false,
            id: id.into(),
            name: None,
            lifecycle: TeamLifecycle::Active,
            created_at: index as u64,
            workspace_id: "ws-0".into(),
        })
        .collect();
    let mut mux = crate::multiplexer::state::MultiplexerState::from_session_snapshot(&persisted);
    assert_eq!(
        mux.to_session_snapshot()
            .teams
            .iter()
            .map(|team| team.id.as_str())
            .collect::<Vec<_>>(),
        vec!["team-z", "team-a"]
    );

    mux.upsert_team(Team {
        locked: false,
        id: "team-new".into(),
        name: None,
        lifecycle: TeamLifecycle::Forming,
        created_at: 3,
        workspace_id: "ws-0".into(),
    });
    let projected =
        crate::session::store::project_snapshot(&mux.to_session_snapshot(), Vec::new()).unwrap();
    assert_eq!(
        projected
            .teams
            .iter()
            .map(|team| team.id.as_str())
            .collect::<Vec<_>>(),
        vec!["team-z", "team-a", "team-new"]
    );
}

fn queue_barrier(
    worker: &SessionPersistenceWorker,
    snapshot: crate::session::SessionSnapshot,
) -> Receiver<Result<SaveOutcome, String>> {
    let _submission = worker.submission_order.lock();
    let (response, completion) = mpsc::channel();
    let revision = worker.next_revision.fetch_add(1, Ordering::Relaxed) + 1;
    worker
        .mailbox
        .push(WorkerMessage::Persist(PersistRequest {
            revision,
            snapshot,
            intent: SaveIntent::PreserveDesk,
            paced: false,
            responses: vec![response],
        }))
        .unwrap();
    completion
}

#[test]
fn desk_facade_coalesces_by_revision() {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (written_tx, written_rx) = mpsc::channel();
    let writer = move |revision| {
        written_tx.send(revision).unwrap();
        if revision == 1 {
            entered_tx.send(()).unwrap();
            release_rx
                .recv_timeout(Duration::from_secs(5))
                .map_err(|error| error.to_string())?;
        }
        Ok(SaveOutcome::Saved)
    };
    let worker = test_worker(writer);

    assert!(worker
        .submit_snapshot(test_snapshot(1), SaveIntent::PreserveDesk, false)
        .unwrap()
        .is_none());
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    worker
        .submit_snapshot(test_snapshot(2), SaveIntent::PreserveDesk, false)
        .unwrap();
    worker
        .submit_snapshot(test_snapshot(3), SaveIntent::PreserveDesk, false)
        .unwrap();
    release_tx.send(()).unwrap();

    assert_eq!(written_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
    assert_eq!(written_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 3);
    stop_test_worker(&worker);
}

#[test]
fn desk_facade_flush_barrier_waits_off_runtime() {
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let writer = move |_revision| {
        started_tx.send(()).unwrap();
        release_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|error| error.to_string())?;
        Ok(SaveOutcome::Saved)
    };
    let worker = test_worker(writer);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let barrier_worker = worker.clone();
    let barrier = runtime.spawn_blocking(move || {
        barrier_worker.submit_snapshot(test_snapshot(1), SaveIntent::PreserveDesk, true)
    });

    runtime.block_on(async move {
        tokio::task::spawn_blocking(move || {
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap()
        })
        .await
        .unwrap();
        assert!(!barrier.is_finished());
        release_tx.send(()).unwrap();
        assert!(matches!(
            barrier.await.unwrap(),
            Ok(Some(SaveOutcome::Saved))
        ));
    });
    stop_test_worker(&worker);
}

#[test]
fn desk_facade_held_writer_keeps_ipc_responsive() {
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (written_tx, written_rx) = mpsc::channel();
    let writer = move |revision| {
        written_tx.send(revision).unwrap();
        if revision == 1 {
            started_tx.send(()).unwrap();
            release_rx
                .recv_timeout(Duration::from_secs(5))
                .map_err(|error| error.to_string())?;
        }
        Ok(SaveOutcome::Saved)
    };
    let worker = test_worker(writer);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    runtime.block_on(async {
        assert!(worker
            .submit_snapshot(test_snapshot(1), SaveIntent::PreserveDesk, false)
            .unwrap()
            .is_none());
        tokio::task::spawn_blocking(move || {
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap()
        })
        .await
        .unwrap();
        assert!(worker
            .submit_snapshot(test_snapshot(2), SaveIntent::PreserveDesk, false)
            .unwrap()
            .is_none());
        let (ipc_tx, ipc_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let _ = ipc_tx.send(());
        });
        ipc_rx.await.unwrap();
    });

    release_tx.send(()).unwrap();
    assert_eq!(written_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
    assert_eq!(written_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 2);
    stop_test_worker(&worker);
}

#[test]
fn desk_facade_never_reports_durable_before_commit() {
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let writer = move |_revision| {
        started_tx.send(()).unwrap();
        release_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|error| error.to_string())?;
        Ok(SaveOutcome::Saved)
    };
    let worker = test_worker(writer);
    let completion = queue_barrier(&worker, test_snapshot(1));
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();

    assert!(matches!(completion.try_recv(), Err(TryRecvError::Empty)));
    release_tx.send(()).unwrap();
    assert!(matches!(
        completion.recv_timeout(Duration::from_secs(5)).unwrap(),
        Ok(SaveOutcome::Saved)
    ));
    stop_test_worker(&worker);
}

#[test]
fn failed_boot_resync_is_retried_by_the_next_mutation() {
    let (attempt_tx, attempt_rx) = mpsc::channel();
    let writer = move |revision| {
        attempt_tx.send(revision).unwrap();
        if revision == 1 {
            Err("temporary commit failure".to_string())
        } else {
            Ok(SaveOutcome::Saved)
        }
    };
    let worker = test_worker(writer);

    assert_eq!(
        worker
            .submit_snapshot(test_snapshot(1), SaveIntent::AuthorizedReduction, true)
            .unwrap_err(),
        "temporary commit failure"
    );
    assert_eq!(attempt_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 1);

    assert!(matches!(
        worker.submit_snapshot(test_snapshot(2), SaveIntent::PreserveDesk, true),
        Ok(Some(SaveOutcome::Saved))
    ));
    assert_eq!(attempt_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 2);
    assert!(matches!(attempt_rx.try_recv(), Err(TryRecvError::Empty)));
    worker.flush().unwrap();
    stop_test_worker(&worker);
}

#[test]
fn paced_persistence_coalesces_volatile_burst_and_promotes_prompt_and_shutdown_at_once() {
    let mailbox = PersistenceMailbox::default();
    let base = Instant::now();

    // 20 paced non-structural snapshots coalesce into one paced entry.
    for revision in 1..=20u64 {
        mailbox
            .push(WorkerMessage::Persist(PersistRequest {
                revision,
                snapshot: test_snapshot(revision),
                intent: SaveIntent::PreserveDesk,
                paced: true,
                responses: Vec::new(),
            }))
            .unwrap();
    }
    {
        let state = mailbox.state.lock();
        assert_eq!(state.pending.len(), 1);
        assert_eq!(
            state.pop_delay(None, DESK_PACE_INTERVAL, base),
            None,
            "first paced write after quiet commits at once"
        );
        assert_eq!(
            state.pop_delay(
                Some(base),
                DESK_PACE_INTERVAL,
                base + Duration::from_millis(500)
            ),
            Some(Duration::from_millis(1500)),
            "burst inside pace window waits for remaining interval"
        );
        assert_eq!(
            state.pop_delay(Some(base), DESK_PACE_INTERVAL, base + DESK_PACE_INTERVAL),
            None
        );
    }

    // A prompt structural mutation promotes the coalesced entry to immediate (0ms).
    mailbox
        .push(WorkerMessage::Persist(PersistRequest {
            revision: 21,
            snapshot: test_snapshot(21),
            intent: SaveIntent::PreserveDesk,
            paced: false,
            responses: Vec::new(),
        }))
        .unwrap();
    {
        let state = mailbox.state.lock();
        assert_eq!(state.pending.len(), 1);
        assert_eq!(
            state.pop_delay(
                Some(base),
                DESK_PACE_INTERVAL,
                base + Duration::from_millis(10)
            ),
            None,
            "prompt structural write must never wait behind paced write"
        );
    }

    // Shutdown behind a paced write also flushes at once.
    let mailbox2 = PersistenceMailbox::default();
    mailbox2
        .push(WorkerMessage::Persist(PersistRequest {
            revision: 1,
            snapshot: test_snapshot(1),
            intent: SaveIntent::PreserveDesk,
            paced: true,
            responses: Vec::new(),
        }))
        .unwrap();
    let (stop_tx, _stop_rx) = mpsc::channel();
    mailbox2.push(WorkerMessage::Stop(stop_tx)).unwrap();
    assert_eq!(
        mailbox2.state.lock().pop_delay(
            Some(base),
            DESK_PACE_INTERVAL,
            base + Duration::from_millis(10)
        ),
        None,
        "shutdown must flush pending paced write immediately"
    );
}

#[test]
fn final_snapshot_and_stop_fences_all_subsequent_session_writes() {
    let (fixture, _root, storage, _backend) = fixture_desk();
    let adapter = crate::session::store::StorageDeskAdapter::from_storage(storage.clone());
    install_storage_desk_adapter(&fixture.service, adapter).unwrap();
    let outcome = commit_final_snapshot_and_stop_bounded(
        &fixture.service,
        &fixture.service.mux,
        Duration::from_secs(5),
    )
    .expect("final snapshot and stop");
    assert!(matches!(outcome, SaveOutcome::Saved));

    let late = submit_session_snapshot_with_intent(
        &fixture.service,
        &fixture.service.mux,
        SaveIntent::PreserveDesk,
    )
    .unwrap_err();
    assert!(late.contains("stopping"), "unexpected error: {late}");
    storage.shutdown().wait(PERSISTENCE_DEADLINE).unwrap();
}

mod storage_desk;
