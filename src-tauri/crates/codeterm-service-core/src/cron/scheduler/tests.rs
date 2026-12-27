use std::sync::{
    atomic::{AtomicUsize, Ordering},
    mpsc, Arc,
};
use std::time::Duration;

use parking_lot::Mutex;

use crate::cron::clock::{Clock, MockClock, SystemClock};
use crate::cron::store::{
    commit, compute_next_run, CronCommitError, CronCreateParams, CronStorageOptions, CronStore,
    CronUpdateParams,
};
use crate::storage::{Storage, StorageConfig};

const TEST_DEADLINE: Duration = Duration::from_secs(3);
const TEST_START: u64 = 1_700_000_000_000;

struct StorageFixture {
    cron: super::CronState,
    storage: Storage,
    clock: Arc<MockClock>,
    _temp: tempfile::TempDir,
}

fn storage_fixture() -> StorageFixture {
    let temp = tempfile::tempdir().unwrap();
    let storage = Storage::open(temp.path().join("instance"), StorageConfig::default())
        .expect("open typed storage");
    let clock = MockClock::starting_at(TEST_START);
    let cron = CronStore::open_storage(
        &storage,
        temp.path().join("crons"),
        clock.clone(),
        CronStorageOptions::default(),
        crate::config::schema::AppConfig::default()
            .general_agent
            .agent_provider,
    )
    .expect("hydrate cron store");
    StorageFixture {
        cron: Arc::new(Mutex::new(cron)),
        storage,
        clock,
        _temp: temp,
    }
}

fn create_due_job(fixture: &StorageFixture) -> String {
    let params: CronCreateParams = serde_json::from_value(serde_json::json!({
        "name": "Due",
        "workspace_id": "workspace",
        "schedule": "* * * * *",
        "task": "run once",
        "agent": "fixture-agent",
        "jitter_max_ms": 0
    }))
    .unwrap();
    let job = commit(&fixture.cron, |store| store.prepare_create(params.clone()))
        .expect("create cron job")
        .value;
    fixture
        .clock
        .set_ms(job.next_run.expect("enabled job schedule"));
    job.id
}

#[test]
fn recurring_slot_missed_past_stale_window_moves_to_next_slot_without_firing() {
    let fixture = storage_fixture();
    let job_id = create_due_job(&fixture);
    let slot = fixture
        .cron
        .lock()
        .get(&job_id)
        .and_then(|job| job.next_run);
    let late = slot.expect("due slot") + super::STALE_FIRE_MS + 60_000;
    fixture.clock.set_ms(late);
    let fired = AtomicUsize::new(0);
    super::tick_with(
        &fixture.cron,
        |_| {
            fired.fetch_add(1, Ordering::SeqCst);
            super::FireStart::Recorded
        },
        || {},
    );
    assert_eq!(fired.load(Ordering::SeqCst), 0);
    let store = fixture.cron.lock();
    let next = store.get(&job_id).and_then(|job| job.next_run);
    assert!(next.is_some_and(|next| next > late));
    let history = store.get_history(&job_id);
    let missed = history.first().expect("missed occurrence persisted");
    assert_eq!(missed.scheduled_occurrence_at, slot);
    assert_eq!(missed.fired_at, None);
    assert_eq!(missed.finished_at, Some(late));
    drop(store);
    fixture.storage.shutdown().wait(TEST_DEADLINE).unwrap();
}

#[test]
fn recurring_slot_late_inside_stale_window_still_fires() {
    let fixture = storage_fixture();
    let job_id = create_due_job(&fixture);
    let slot = fixture
        .cron
        .lock()
        .get(&job_id)
        .and_then(|job| job.next_run);
    fixture.clock.set_ms(slot.expect("due slot") + 60_000);
    let fired = AtomicUsize::new(0);
    super::tick_with(
        &fixture.cron,
        |spec| {
            fired.fetch_add(1, Ordering::SeqCst);
            let fired_at = fixture.cron.lock().now_ms();
            super::record_scheduled_fire(
                &fixture.cron,
                &spec.job_id,
                "late-run",
                spec.occurrence.unwrap(),
                Some(fired_at),
            )
        },
        || {},
    );
    assert_eq!(fired.load(Ordering::SeqCst), 1);
    let store = fixture.cron.lock();
    let history = store.get_history(&job_id);
    let run = history.first().expect("late occurrence persisted");
    assert_eq!(run.scheduled_occurrence_at, slot);
    assert_eq!(run.fired_at, slot.map(|at| at + 60_000));
    assert_eq!(run.late_by_ms, Some(60_000));
    drop(store);
    let snapshot = fixture
        .storage
        .crons()
        .snapshot()
        .wait(TEST_DEADLINE)
        .unwrap()
        .value;
    let stored = &snapshot.states[0].history[0];
    assert_eq!(stored.scheduled_occurrence_at, slot);
    assert_eq!(stored.fired_at, slot.map(|at| at + 60_000));
    assert_eq!(stored.late_by_ms, Some(60_000));
    fixture.storage.shutdown().wait(TEST_DEADLINE).unwrap();
}

#[test]
fn launched_provider_is_recorded_instead_of_the_job_agent() {
    let fixture = storage_fixture();
    let job_id = create_due_job(&fixture);
    let slot = fixture
        .cron
        .lock()
        .get(&job_id)
        .and_then(|job| job.next_run)
        .expect("due slot");
    fixture.clock.set_ms(slot + 60_000);
    super::tick_with(
        &fixture.cron,
        |spec| {
            let fired_at = fixture.cron.lock().now_ms();
            super::record_scheduled_fire_with_admission(
                &fixture.cron,
                &spec.job_id,
                "resolved-run",
                spec.occurrence.unwrap(),
                Some(fired_at),
                Some("resolved-provider"),
                || true,
            )
        },
        || {},
    );
    let store = fixture.cron.lock();
    let run = store.get_history(&job_id).into_iter().next().expect("run");
    assert_eq!(run.provider.as_deref(), Some("resolved-provider"));
    drop(store);
    fixture.storage.shutdown().wait(TEST_DEADLINE).unwrap();
}

#[test]
fn active_job_does_not_delay_other_slots_due_at_the_same_time() {
    let fixture = storage_fixture();
    let active_id = create_due_job(&fixture);
    let active_slot = fixture
        .cron
        .lock()
        .get(&active_id)
        .unwrap()
        .occurrence()
        .unwrap();
    assert_eq!(
        super::record_scheduled_fire(
            &fixture.cron,
            &active_id,
            "already-running",
            active_slot,
            Some(active_slot.due_at),
        ),
        super::FireStart::Recorded,
    );
    let first = create_due_job(&fixture);
    fixture.clock.set_ms(active_slot.due_at);
    let second = create_due_job(&fixture);
    let due_at = fixture.cron.lock().now_ms();
    let mut dispatched = Vec::new();
    super::tick_with(
        &fixture.cron,
        |spec| {
            dispatched.push(spec.job_id.clone());
            super::record_scheduled_fire(
                &fixture.cron,
                &spec.job_id,
                &format!("run-{}", spec.job_id),
                spec.occurrence.unwrap(),
                Some(due_at),
            )
        },
        || {},
    );

    dispatched.sort();
    let mut expected = vec![first, second];
    expected.sort();
    assert_eq!(dispatched, expected);
    let store = fixture.cron.lock();
    assert_eq!(store.get_history(&active_id).len(), 1);
    for id in expected {
        let history = store.get_history(&id);
        let run = history.first().expect("admitted run");
        assert_eq!(run.scheduled_occurrence_at, Some(due_at));
        assert_eq!(run.fired_at, Some(due_at));
        assert_eq!(run.started_at, due_at);
        assert_eq!(run.late_by_ms, None);
    }
    drop(store);
    fixture.storage.shutdown().wait(TEST_DEADLINE).unwrap();
}

#[test]
fn test_compute_next_fire_soonest() {
    let next = compute_next_run("* * * * *").unwrap().unwrap();
    let now_ms = SystemClock.now_ms();
    assert!(next > now_ms);
    assert!(next - now_ms <= 60_000 + 1000);
}

#[test]
fn test_disabled_not_in_enabled_list() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("crons.json");
    let mut store = CronStore::new_with_path(path);

    store
        .create(CronCreateParams {
            name: "Enabled".into(),
            workspace_id: "ws".into(),
            team_id: None,
            detach_from_team: false,
            schedule: "0 * * * *".into(),
            task: "test".into(),
            description: None,
            agent: None,
            model: None,
            reasoning_effort: None,
            cwd: None,
            role: None,
            skill: None,
            creator_tab_id: None,
            report_target_tab_id: None,
            enabled: Some(true),
            max_history: None,
            oneshot: None,
            jitter_max_ms: Some(0),
            tz: None,
            timeout_seconds: None,
        })
        .unwrap();

    store
        .create(CronCreateParams {
            name: "Disabled".into(),
            workspace_id: "ws".into(),
            team_id: None,
            detach_from_team: false,
            schedule: "0 * * * *".into(),
            task: "test".into(),
            description: None,
            agent: None,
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
        .unwrap();

    let enabled = store.list_enabled();
    assert_eq!(enabled.len(), 1);
    assert_eq!(enabled[0].name, "Enabled");
}

#[test]
fn cron_old_job_without_reasoning_effort_fires_at_provider_default() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("crons.json");
    let mut store = CronStore::new_with_path(path.clone());
    let job = store
        .create(CronCreateParams {
            name: "legacy".into(),
            workspace_id: "ws".into(),
            team_id: None,
            detach_from_team: false,
            schedule: "0 * * * *".into(),
            task: "run once".into(),
            description: None,
            agent: Some("tiered".into()),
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
        .unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("reasoning_effort"));

    let loaded = CronStore::new_with_path(path);
    let fire = super::fire_spec(loaded.get(&job.id).unwrap());
    assert_eq!(fire.reasoning_effort, None);

    let spec = crate::cron::spawn_spec::build_cron_spawn_spec(
        &crate::chatbackend::ChatBackendRegistry::new(),
        crate::cron::spawn_spec::CronSpawnInputs {
            job_id: fire.job_id,
            run_id: "fixture-run".into(),
            job_name: "legacy".into(),
            agent: fire.agent,
            launch_profile: fire.launch_profile,
            model: fire.model,
            reasoning_effort: fire.reasoning_effort,
            task_text: fire.task,
            role: fire.role,
            cwd: fire.cwd,
            workspace_id: Some(fire.workspace_id),
            team_id: fire.team_id,
            creator_tab_id: fire.creator_tab_id,
            report_target_tab_id: fire.report_target_tab_id,
        },
    );
    match spec.command {
        crate::service::spawn::TabCommand::Agent(agent) => {
            assert_eq!(agent.reasoning_effort, None)
        }
        other => panic!("expected PTY agent spawn, got {other:?}"),
    }
}

#[test]
fn cron_fence_scheduler_waits_for_settlement_event_and_records_once() {
    let fixture = storage_fixture();
    let job_id = create_due_job(&fixture);
    let (settled_tx, settled_rx) = mpsc::channel();
    fixture.cron.lock().set_fence_notifier(move || {
        let _ = settled_tx.send(());
    });
    let hold = fixture.storage.hold_writer().expect("hold writer");
    hold.wait_held(TEST_DEADLINE).expect("writer hold reached");
    fixture
        .cron
        .lock()
        .set_storage_deadline(Duration::from_millis(1));
    let pending = commit(&fixture.cron, |store| {
        store.prepare_update(
            &job_id,
            serde_json::from_value::<CronUpdateParams>(serde_json::json!({
                "name": "Pending rename"
            }))
            .unwrap(),
        )
    });
    assert!(matches!(pending, Err(CronCommitError::Unconfirmed(_))));

    let attempts = Arc::new(AtomicUsize::new(0));
    let first_attempts = attempts.clone();
    assert_eq!(
        super::tick_with(
            &fixture.cron,
            |spec| {
                first_attempts.fetch_add(1, Ordering::SeqCst);
                let fired_at = fixture.cron.lock().now_ms();
                super::record_scheduled_fire(
                    &fixture.cron,
                    &spec.job_id,
                    "settled-run",
                    spec.occurrence.unwrap(),
                    Some(fired_at),
                )
            },
            || {}
        ),
        super::TickWait::Settlement
    );
    assert_eq!(attempts.load(Ordering::SeqCst), 1);

    fixture
        .cron
        .lock()
        .set_storage_deadline(CronStorageOptions::default().deadline);
    hold.release();
    settled_rx
        .recv_timeout(TEST_DEADLINE)
        .expect("settlement wakes the scheduler signal");
    let second_attempts = attempts.clone();
    super::tick_with(
        &fixture.cron,
        |spec| {
            second_attempts.fetch_add(1, Ordering::SeqCst);
            let fired_at = fixture.cron.lock().now_ms();
            super::record_scheduled_fire(
                &fixture.cron,
                &spec.job_id,
                "settled-run",
                spec.occurrence.unwrap(),
                Some(fired_at),
            )
        },
        || {},
    );

    let store = fixture.cron.lock();
    let run = store
        .get(&job_id)
        .and_then(|job| job.last_run.as_ref())
        .expect("run start published");
    assert_eq!(run.run_id, "settled-run");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    drop(store);
    fixture.storage.shutdown().wait(TEST_DEADLINE).unwrap();
}

#[test]
fn cron_fence_closed_storage_marks_scheduler_unavailable_without_retry() {
    let fixture = storage_fixture();
    let job_id = create_due_job(&fixture);
    fixture.storage.shutdown().wait(TEST_DEADLINE).unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let first_attempts = attempts.clone();

    assert_eq!(
        super::tick_with(
            &fixture.cron,
            |spec| {
                first_attempts.fetch_add(1, Ordering::SeqCst);
                let fired_at = fixture.cron.lock().now_ms();
                super::record_scheduled_fire(
                    &fixture.cron,
                    &spec.job_id,
                    "closed-run",
                    spec.occurrence.unwrap(),
                    Some(fired_at),
                )
            },
            || {}
        ),
        super::TickWait::Unavailable
    );
    let second_attempts = attempts.clone();
    assert_eq!(
        super::tick_with(
            &fixture.cron,
            |spec| {
                second_attempts.fetch_add(1, Ordering::SeqCst);
                let fired_at = fixture.cron.lock().now_ms();
                super::record_scheduled_fire(
                    &fixture.cron,
                    &spec.job_id,
                    "closed-run",
                    spec.occurrence.unwrap(),
                    Some(fired_at),
                )
            },
            || {}
        ),
        super::TickWait::Unavailable
    );

    let store = fixture.cron.lock();
    assert!(store.scheduler_unavailable());
    assert!(store.get(&job_id).unwrap().last_run.is_none());
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}
