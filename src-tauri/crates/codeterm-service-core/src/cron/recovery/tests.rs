use std::sync::Arc;
use std::time::Duration;

use super::*;
use parking_lot::Mutex;

use crate::cron::clock::MockClock;
use crate::cron::scheduler::CronState;
use crate::cron::store::{
    commit, CronCreateParams, CronRunInfo, CronRunStatus, CronStorageOptions, CronStore,
};
use crate::storage::{Storage, StorageConfig};

#[test]
fn cron_recovery_preserves_live_prompt_and_recovers_vanished_workspace_run() {
    let temp = tempfile::tempdir().expect("temporary storage root");
    let instance = temp.path().join("instance");
    let logs = temp.path().join("logs");
    let (mut initial_mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace_id = initial_mux
        .create_workspace("restored cron workspace".into(), None)
        .id;
    initial_mux
        .set_active_workspace(&workspace_id)
        .expect("activate restored workspace");
    let live_tab_id = initial_mux
        .create_tab(&workspace_id)
        .expect("create live owner tab");
    let snapshot = initial_mux.to_session_snapshot();
    let storage = Storage::open(&instance, StorageConfig::default()).expect("open storage");
    let cron: CronState = Arc::new(Mutex::new(
        CronStore::open_storage(
            &storage,
            logs.clone(),
            MockClock::starting_at(1_700_000_000_000),
            CronStorageOptions::default(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
        .expect("open cron storage"),
    ));
    let live_job = create_job(&cron, "live-owner", &workspace_id);
    let orphan_job = create_job(&cron, "vanished-owner", "missing-workspace");
    record_active_run(&cron, &live_job.id, "live-run", &live_tab_id);
    record_active_run(&cron, &orphan_job.id, "orphan-run", "vanished-tab");

    storage
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close first storage instance");
    drop(cron);
    drop(storage);

    let reopened = Storage::open(&instance, StorageConfig::default()).expect("reopen storage");
    let cron: CronState = Arc::new(Mutex::new(
        CronStore::open_storage(
            &reopened,
            logs,
            MockClock::starting_at(1_700_000_000_000),
            CronStorageOptions::default(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
        .expect("hydrate cron storage"),
    ));
    let restored_mux =
        crate::multiplexer::state::MultiplexerState::from_session_snapshot(&snapshot);

    let restored = super::RestoredCronSession::from_mux(&restored_mux);
    let (retained, terminalized) = reconcile_restored_runs(&cron, &restored)
        .expect("startup reconciliation commits orphan terminal state");
    assert_eq!((retained, terminalized), (1, 1));
    let owner = cron.lock().get_tab_owner(&live_tab_id).cloned();
    assert_eq!(owner, Some((live_job.id.clone(), "live-run".to_string())));
    assert!(cron.lock().is_job_running(&live_job.id));
    let live = cron.lock().get_history(&live_job.id)[0].clone();
    assert_eq!(live.status, CronRunStatus::AwaitingOwnerPrompt);
    assert_eq!(live.finished_at, None);
    let orphan = cron.lock().get_history(&orphan_job.id)[0].clone();
    assert_eq!(orphan.status, CronRunStatus::Cancelled);
    assert_eq!(
        orphan.cancel_reason,
        Some(crate::cron::store::CronCancelReason::RestartReconcile)
    );
    assert!(!cron.lock().is_job_running(&orphan_job.id));
    assert!(orphan.finished_at.is_some());
    let reason = orphan.summary.expect("terminal reason persisted");
    assert!(reason.contains("vanished-tab"));
    assert!(reason.contains("missing-workspace"));
    assert_eq!(
        restored_spawn_workspace(&restored_mux, "missing-workspace"),
        Some(workspace_id.clone())
    );
    let spawn = crate::cron::spawn_spec::build_cron_spawn_spec(
        &crate::chatbackend::ChatBackendRegistry::new(),
        crate::cron::spawn_spec::CronSpawnInputs {
            job_id: orphan_job.id.clone(),
            run_id: "fixture-run".into(),
            job_name: orphan_job.name.clone(),
            agent: orphan_job.agent.clone(),
            launch_profile: None,
            model: orphan_job.model.clone(),
            reasoning_effort: orphan_job.reasoning_effort.clone(),
            task_text: orphan_job.task.clone(),
            role: orphan_job.role.clone(),
            cwd: orphan_job.cwd.clone(),
            workspace_id: restored_spawn_workspace(&restored_mux, &orphan_job.workspace_id),
            team_id: orphan_job.team_id.clone(),
            creator_tab_id: orphan_job.creator_tab_id.clone(),
            report_target_tab_id: orphan_job.report_target_tab_id.clone(),
        },
    );
    assert_eq!(spawn.workspace_id.as_deref(), Some(workspace_id.as_str()));

    reopened
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close reconciled storage");
    drop(cron);
    drop(reopened);

    let verified = Storage::open(&instance, StorageConfig::default()).expect("verify fresh open");
    let verified_cron = CronStore::open_storage(
        &verified,
        temp.path().join("verify-logs"),
        MockClock::starting_at(1_700_000_000_000),
        CronStorageOptions::default(),
        crate::config::schema::AppConfig::default()
            .general_agent
            .agent_provider,
    )
    .expect("read committed reconciliation");
    let committed_orphan = verified_cron.get_history(&orphan_job.id)[0];
    assert_eq!(committed_orphan.status, CronRunStatus::Cancelled);
    assert_eq!(
        committed_orphan.cancel_reason,
        Some(crate::cron::store::CronCancelReason::RestartReconcile)
    );
    assert!(committed_orphan
        .summary
        .as_deref()
        .is_some_and(|summary| summary.contains("missing-workspace")));
    let committed_live = verified_cron.get_history(&live_job.id)[0];
    assert_eq!(committed_live.status, CronRunStatus::AwaitingOwnerPrompt);
    assert_eq!(committed_live.finished_at, None);
    verified
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close verified storage");
}

fn create_job(cron: &CronState, name: &str, workspace_id: &str) -> crate::cron::store::CronJob {
    commit(cron, |store| {
        store.prepare_create(CronCreateParams {
            name: name.into(),
            workspace_id: workspace_id.into(),
            team_id: None,
            detach_from_team: false,
            schedule: "0 * * * *".into(),
            task: "run the job".into(),
            description: None,
            agent: Some("test-agent".into()),
            model: None,
            reasoning_effort: None,
            cwd: None,
            role: None,
            skill: None,
            creator_tab_id: None,
            report_target_tab_id: None,
            enabled: Some(false),
            max_history: None,
            oneshot: None,
            jitter_max_ms: Some(0),
            tz: None,
            timeout_seconds: None,
        })
    })
    .expect("create cron job")
    .value
}

fn record_active_run(cron: &CronState, job_id: &str, run_id: &str, tab_id: &str) {
    let run = CronRunInfo {
        scheduled_occurrence_at: None,
        fired_at: None,
        late_by_ms: None,
        provider: None,
        owner_instance_id: None,
        cancel_reason: None,
        run_id: run_id.into(),
        started_at: 1_700_000_000_000,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: None,
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    };
    commit(cron, |store| store.prepare_record_run(job_id, run.clone())).expect("record active run");
    commit(cron, |store| {
        Ok(store.prepare_set_run_tab(job_id, run_id, tab_id))
    })
    .expect("record run owner tab");
    cron.lock().register_tab(tab_id, job_id, run_id);
    commit(cron, |store| Ok(store.prepare_owner_prompt(tab_id, true)))
        .expect("record owner prompt state");
}

#[test]
fn restart_reconcile_keeps_curator_and_past_due_schedules_enabled_in_future() {
    use codeterm_types::plan::{CURATOR_MAX_DELAY_SECS, CURATOR_MIN_DELAY_SECS};

    const START: u64 = 1_700_000_000_000;
    const RESTART: u64 = START + 21 * 60 * 60 * 1000;

    let temp = tempfile::tempdir().expect("temporary storage root");
    let instance = temp.path().join("instance");
    let logs = temp.path().join("logs");
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace_id = mux.create_workspace("curator restart".into(), None).id;
    let snapshot = mux.to_session_snapshot();

    let storage = Storage::open(&instance, StorageConfig::default()).expect("open storage");
    let cron: CronState = Arc::new(Mutex::new(
        CronStore::open_storage(
            &storage,
            logs.clone(),
            MockClock::starting_at(START),
            CronStorageOptions::default(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
        .expect("open cron storage"),
    ));

    let curator_job = commit(&cron, |store| {
        store.prepare_create(CronCreateParams {
            name: "curator:pl_restart".into(),
            workspace_id: workspace_id.clone(),
            team_id: Some("team_audio".into()),
            detach_from_team: false,
            schedule: (START + 1_000).to_string(),
            task: "pl_restart".into(),
            description: None,
            agent: Some("mirror:orchestrator".into()),
            model: None,
            reasoning_effort: None,
            cwd: None,
            role: Some("curator".into()),
            skill: None,
            creator_tab_id: None,
            report_target_tab_id: None,
            enabled: Some(true),
            max_history: None,
            oneshot: Some(true),
            jitter_max_ms: Some(0),
            tz: None,
            timeout_seconds: Some(900),
        })
    })
    .expect("create curator job")
    .value;
    commit(&cron, |store| {
        store.prepare_set_protected(&curator_job.id, true)
    })
    .expect("protect curator job");

    let active_recurring = commit(&cron, |store| {
        store.prepare_create(CronCreateParams {
            name: "interrupted-hourly".into(),
            workspace_id: workspace_id.clone(),
            team_id: None,
            detach_from_team: false,
            schedule: "0 * * * *".into(),
            task: "check state".into(),
            description: None,
            agent: Some("test-agent".into()),
            model: None,
            reasoning_effort: None,
            cwd: None,
            role: None,
            skill: None,
            creator_tab_id: None,
            report_target_tab_id: None,
            enabled: Some(true),
            max_history: None,
            oneshot: Some(false),
            jitter_max_ms: Some(0),
            tz: None,
            timeout_seconds: None,
        })
    })
    .expect("create interrupted recurring job")
    .value;

    let idle_past_due = commit(&cron, |store| {
        store.prepare_create(CronCreateParams {
            name: "stale-past-due".into(),
            workspace_id: workspace_id.clone(),
            team_id: None,
            detach_from_team: false,
            schedule: "0 * * * *".into(),
            task: "periodic sweep".into(),
            description: None,
            agent: Some("test-agent".into()),
            model: None,
            reasoning_effort: None,
            cwd: None,
            role: None,
            skill: None,
            creator_tab_id: None,
            report_target_tab_id: None,
            enabled: Some(true),
            max_history: None,
            oneshot: Some(false),
            jitter_max_ms: Some(0),
            tz: None,
            timeout_seconds: None,
        })
    })
    .expect("create idle past-due job")
    .value;

    let unrecorded_run = |run_id: &str| CronRunInfo {
        scheduled_occurrence_at: None,
        fired_at: Some(START),
        late_by_ms: None,
        provider: None,
        owner_instance_id: None,
        cancel_reason: None,
        run_id: run_id.into(),
        started_at: START,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: None,
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    };
    commit(&cron, |store| {
        store.prepare_record_run(&curator_job.id, unrecorded_run("curator-orphan"))
    })
    .expect("record curator run");
    commit(&cron, |store| {
        store.prepare_record_run(&active_recurring.id, unrecorded_run("recurring-orphan"))
    })
    .expect("record recurring run");
    assert_eq!(cron.lock().get(&curator_job.id).unwrap().next_run, None);
    assert!(idle_past_due.next_run.unwrap() < RESTART);

    storage
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close first storage instance");
    drop(cron);
    drop(storage);

    let reopened = Storage::open(&instance, StorageConfig::default()).expect("reopen storage");
    let cron: CronState = Arc::new(Mutex::new(
        CronStore::open_storage(
            &reopened,
            logs,
            MockClock::starting_at(RESTART),
            CronStorageOptions::default(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
        .expect("hydrate cron storage"),
    ));
    let restored_mux =
        crate::multiplexer::state::MultiplexerState::from_session_snapshot(&snapshot);
    let restored = super::RestoredCronSession::from_mux(&restored_mux);
    let (retained, terminalized) = reconcile_restored_runs(&cron, &restored)
        .expect("startup reconciliation commits re-armed schedules");
    assert_eq!((retained, terminalized), (0, 2));

    let assert_state = |store: &CronStore| {
        let curator = store.get(&curator_job.id).expect("curator present");
        assert!(curator.enabled);
        assert_eq!(curator.consecutive_failures, 0);
        let curator_next = curator.next_run.expect("curator next_run in future");
        assert!(curator_next >= RESTART + CURATOR_MIN_DELAY_SECS * 1000);
        assert!(curator_next <= RESTART + CURATOR_MAX_DELAY_SECS * 1000);
        assert_eq!(curator.next_occurrence_at, Some(curator_next));
        assert_eq!(curator.schedule, curator_next.to_string());
        let curator_run = store.get_history(&curator_job.id)[0];
        assert_eq!(curator_run.status, CronRunStatus::Cancelled);
        assert_eq!(
            curator_run.cancel_reason,
            Some(crate::cron::store::CronCancelReason::RestartReconcile)
        );
        assert_eq!(curator_run.finished_at, Some(RESTART));

        for job_id in [&active_recurring.id, &idle_past_due.id] {
            let job = store.get(job_id).expect("recurring job present");
            assert!(job.enabled);
            assert_eq!(job.consecutive_failures, 0);
            let next = job.next_run.expect("recurring next_run in future");
            assert!(next > RESTART);
            assert_eq!(job.next_occurrence_at, Some(next));
        }
    };

    assert_state(&cron.lock());
    reopened
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close reconciled storage");
    drop(cron);
    drop(reopened);

    let verified = Storage::open(&instance, StorageConfig::default()).expect("verify fresh open");
    let verified_cron = CronStore::open_storage(
        &verified,
        temp.path().join("verify-logs"),
        MockClock::starting_at(RESTART),
        CronStorageOptions::default(),
        crate::config::schema::AppConfig::default()
            .general_agent
            .agent_provider,
    )
    .expect("read committed schedules");
    assert_state(&verified_cron);
    verified
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close verified storage");
}

#[test]
fn reconcile_restored_runs_cancels_snapshot_curator_and_retains_ordinary_visible_runs() {
    const START: u64 = 1_700_000_000_000;
    const RESTART: u64 = START + 60_000;

    let temp = tempfile::tempdir().expect("temporary storage root");
    let instance = temp.path().join("instance");
    let logs = temp.path().join("logs");
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace_id = mux.create_workspace("snapshot restart".into(), None).id;
    let curator_tab = mux.create_tab(&workspace_id).expect("curator tab");
    mux.get_tab_mut(&curator_tab).unwrap().role_profile = Some("curator".into());
    let running_non_role_tab = mux.create_tab(&workspace_id).expect("non-role running tab");
    let prompt_tab = mux.create_tab(&workspace_id).expect("owner prompt tab");
    let snapshot = mux.to_session_snapshot();

    let storage = Storage::open(&instance, StorageConfig::default()).expect("open storage");
    let cron: CronState = Arc::new(Mutex::new(
        CronStore::open_storage(
            &storage,
            logs.clone(),
            MockClock::starting_at(START),
            CronStorageOptions::default(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
        .expect("open cron storage"),
    ));

    let curator_job = commit(&cron, |store| {
        store.prepare_create(CronCreateParams {
            name: "curator:pl_snapshot".into(),
            workspace_id: workspace_id.clone(),
            team_id: Some("team_snapshot".into()),
            detach_from_team: false,
            schedule: (START + 1_000).to_string(),
            task: "pl_snapshot".into(),
            description: None,
            agent: Some("mirror:orchestrator".into()),
            model: None,
            reasoning_effort: None,
            cwd: None,
            role: Some("curator".into()),
            skill: None,
            creator_tab_id: None,
            report_target_tab_id: None,
            enabled: Some(true),
            max_history: None,
            oneshot: Some(true),
            jitter_max_ms: Some(0),
            tz: None,
            timeout_seconds: Some(900),
        })
    })
    .expect("create curator job")
    .value;
    commit(&cron, |store| {
        store.prepare_set_protected(&curator_job.id, true)
    })
    .unwrap();

    let non_role_running = create_job(&cron, "visible-running", &workspace_id);
    let non_role_prompt = create_job(&cron, "visible-prompt", &workspace_id);

    let running_record = |run_id: &str, tab_id: &str| CronRunInfo {
        scheduled_occurrence_at: None,
        fired_at: Some(START),
        late_by_ms: None,
        provider: None,
        owner_instance_id: None,
        cancel_reason: None,
        run_id: run_id.into(),
        started_at: START,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: Some(tab_id.into()),
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    };
    commit(&cron, |store| {
        store.prepare_record_run(&curator_job.id, running_record("curator-run", &curator_tab))
    })
    .unwrap();
    commit(&cron, |store| {
        store.prepare_record_run(
            &non_role_running.id,
            running_record("non-role-run", &running_non_role_tab),
        )
    })
    .unwrap();
    record_active_run(&cron, &non_role_prompt.id, "prompt-run", &prompt_tab);

    storage
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close storage");
    drop(cron);
    drop(storage);

    let reopened = Storage::open(&instance, StorageConfig::default()).expect("reopen storage");
    let cron: CronState = Arc::new(Mutex::new(
        CronStore::open_storage(
            &reopened,
            logs,
            MockClock::starting_at(RESTART),
            CronStorageOptions::default(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
        .expect("reopen cron storage"),
    ));
    let restored_mux =
        crate::multiplexer::state::MultiplexerState::from_session_snapshot(&snapshot);
    let restored = super::RestoredCronSession::from_mux(&restored_mux);
    let (retained, terminalized) =
        reconcile_restored_runs(&cron, &restored).expect("reconcile snapshot tabs");
    assert_eq!((retained, terminalized), (2, 1));

    let store = cron.lock();
    let curator_run = store.run_receipt(&curator_job.id, "curator-run").unwrap();
    assert_eq!(curator_run.status, CronRunStatus::Cancelled);
    assert_eq!(
        curator_run.cancel_reason,
        Some(crate::cron::store::CronCancelReason::RestartReconcile)
    );
    let non_role_run = store
        .run_receipt(&non_role_running.id, "non-role-run")
        .unwrap();
    assert_eq!(non_role_run.status, CronRunStatus::Running);
    assert_eq!(non_role_run.finished_at, None);
    assert_eq!(
        store.get_tab_owner(&running_non_role_tab),
        Some(&(non_role_running.id.clone(), "non-role-run".to_string()))
    );
    let prompt_run = store
        .run_receipt(&non_role_prompt.id, "prompt-run")
        .unwrap();
    assert_eq!(prompt_run.status, CronRunStatus::AwaitingOwnerPrompt);
    drop(store);

    reopened
        .shutdown()
        .wait(Duration::from_secs(30))
        .expect("close reopened storage");
}
