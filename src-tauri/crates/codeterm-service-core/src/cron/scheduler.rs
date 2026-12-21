//! Background cron scheduler — fires cron jobs and spawns agents.
//!
//! Time comes exclusively from the store's injected Clock, never from
//! SystemTime directly — that's what makes cron time-travel testable.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

#[cfg(test)]
use codeterm_cron::occurrence::STALE_FIRE_MS;
use codeterm_cron::occurrence::{FireDecision, Occurrence};

use super::store::{commit, CronCommitError, CronJob, CronRunInfo, CronRunStatus};
use crate::service::ServiceState;

pub use codeterm_agent_model::cron::CronState;

/// Notification channel to wake the scheduler when cron jobs are modified.
pub type CronWake = Arc<super::wake::CronWakeSignal>;
const FAILURE_DEADLINE_MS: u64 = 60_000;

/// Start the cron scheduler in a background thread.
pub fn start(cron_state: CronState, cron_wake: CronWake, service: ServiceState) {
    codeterm_util::named_thread::spawn("cron-scheduler", move || {
        log::info!("Cron scheduler started");
        if let Err(error) = service
            .run_watcher
            .ensure_cron_recovery(&service, &cron_state)
        {
            service.log_system_notice(
                "Cron recovery requires attention".into(),
                Some(error),
                Some("error"),
            );
        }
        loop {
            let observed = cron_wake.observe();
            let wait = tick(&cron_state, &service);
            match wait {
                TickWait::Until(wait_ms) => {
                    cron_wake.wait_after(observed, Duration::from_millis(wait_ms));
                }
                TickWait::Settlement => {
                    if cron_state.lock().scheduler_settlement_ready() {
                        continue;
                    }
                    let notified =
                        cron_wake.wait_after(observed, Duration::from_millis(FAILURE_DEADLINE_MS));
                    if !notified {
                        let mut store = cron_state.lock();
                        if store.scheduler_settlement_ready() {
                            continue;
                        }
                        store.mark_scheduler_unavailable(
                            "cron storage settlement deadline expired".to_string(),
                        );
                    }
                }
                TickWait::Unavailable => {
                    cron_wake.wait_after(observed, Duration::from_millis(FAILURE_DEADLINE_MS));
                }
            }
        }
    });
}

#[derive(Clone)]
struct FireSpec {
    job_id: String,
    occurrence: Option<Occurrence>,
    agent: String,
    launch_profile: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    task: String,
    cwd: Option<String>,
    role: Option<String>,
    workspace_id: String,
    team_id: Option<String>,
    creator_tab_id: Option<String>,
    report_target_tab_id: Option<String>,
    timeout_seconds: Option<u64>,
    skill: Option<String>,
}

fn fire_spec(job: &CronJob) -> FireSpec {
    FireSpec {
        job_id: job.id.clone(),
        occurrence: job.occurrence(),
        agent: job.agent.clone(),
        launch_profile: None,
        model: job.model.clone(),
        reasoning_effort: job.reasoning_effort.clone(),
        task: job.task.clone(),
        cwd: job.cwd.clone(),
        role: job.role.clone(),
        workspace_id: job.workspace_id.clone(),
        team_id: job.team_id.clone(),
        creator_tab_id: job.creator_tab_id.clone(),
        report_target_tab_id: job.report_target_tab_id.clone(),
        timeout_seconds: job.timeout_seconds,
        skill: job.skill.clone(),
    }
}

/// Fires overdue jobs and selects the next wake condition.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TickWait {
    Until(u64),
    Settlement,
    Unavailable,
}

fn tick(cron_state: &CronState, service: &ServiceState) -> TickWait {
    tick_with(
        cron_state,
        |spec| fire_job(cron_state, service, spec),
        || service.emit_cron_changed(),
    )
}

fn tick_with(
    cron_state: &CronState,
    mut fire: impl FnMut(&FireSpec) -> FireStart,
    mut on_missed: impl FnMut(),
) -> TickWait {
    if scheduler_unavailable(cron_state) {
        return TickWait::Unavailable;
    }
    let needs_occurrence: Vec<_> = cron_state
        .lock()
        .list_enabled()
        .into_iter()
        .filter(|job| job.next_run.is_some() && job.occurrence().is_none())
        .map(|job| job.id.clone())
        .collect();
    for job_id in needs_occurrence {
        if let Err(error) = commit(cron_state, |store| {
            store.prepare_restore_occurrence(&job_id)
        }) {
            match refused_start(cron_state, &error) {
                FireStart::Fenced => return TickWait::Settlement,
                _ if scheduler_unavailable(cron_state) => return TickWait::Unavailable,
                _ => {}
            }
        }
    }

    let mut due: Vec<_> = {
        let store = cron_state.lock();
        let now = store.now_ms();
        store
            .list_enabled()
            .into_iter()
            .filter_map(|job| {
                let occurrence = job.occurrence()?;
                let decision = occurrence.decision(now, job.oneshot, store.job_has_active_run(job));
                (!matches!(decision, FireDecision::WaitUntil(_)))
                    .then(|| (occurrence, decision, fire_spec(job)))
            })
            .collect()
    };
    due.sort_by_key(|(slot, _, _)| slot.due_at);

    let mut refused = HashSet::new();
    let mut deferred = HashMap::new();
    for (occurrence, decision, spec) in due {
        let outcome = match decision {
            FireDecision::Missed => record_scheduled_fire(
                cron_state,
                &spec.job_id,
                &uuid::Uuid::new_v4().to_string(),
                occurrence,
                None,
            ),
            _ => fire(&spec),
        };
        match outcome {
            FireStart::Recorded => {}
            FireStart::Deferred => {
                deferred.insert(spec.job_id, occurrence);
            }
            FireStart::Missed => on_missed(),
            FireStart::Refused => {
                if scheduler_unavailable(cron_state) {
                    return TickWait::Unavailable;
                }
                refused.insert(spec.job_id);
            }
            FireStart::Fenced => return TickWait::Settlement,
        }
    }

    let store = cron_state.lock();
    let now = store.now_ms();
    let wait = store
        .list_enabled()
        .into_iter()
        .filter_map(|job| {
            let slot = job.occurrence()?;
            match slot.decision(now, job.oneshot, store.job_has_active_run(job)) {
                FireDecision::WaitUntil(at) => Some(at.saturating_sub(now)),
                _ => (!refused.contains(&job.id) && deferred.get(&job.id) != Some(&slot))
                    .then_some(100),
            }
        })
        .min()
        .unwrap_or(FAILURE_DEADLINE_MS);
    TickWait::Until(wait.min(FAILURE_DEADLINE_MS))
}

fn scheduler_unavailable(cron_state: &CronState) -> bool {
    let mut store = cron_state.lock();
    let unavailable = store.scheduler_unavailable();
    let incident = store.take_scheduler_unavailable_incident();
    drop(store);
    if let Some(reason) = incident {
        log::error!("[cron] scheduler unavailable: {reason}");
    }
    unavailable
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FireStart {
    Recorded,
    Deferred,
    Missed,
    Refused,
    Fenced,
}

#[cfg(test)]
impl std::ops::Not for FireStart {
    type Output = bool;

    fn not(self) -> Self::Output {
        !matches!(self, FireStart::Recorded)
    }
}

fn fire_job(cron_state: &CronState, service: &ServiceState, spec: &FireSpec) -> FireStart {
    let Some(policy) = crate::service::role_policy::resolve(spec.role.as_deref()) else {
        return fire_job_with_spawn(cron_state, service, spec, |spec| {
            service
                .spawn_tab(spec)
                .map_err(crate::service::provider_accounts::refusal::readable)
        });
    };
    let Some(job) = cron_state.lock().get(&spec.job_id).cloned() else {
        return FireStart::Refused;
    };
    let now = cron_state.lock().now_ms();
    settle_prepared_cron(&job.id, policy.prepare_cron(service, &job, now), |launch| {
        fire_job_with_spawn(
            cron_state,
            service,
            &role_launch_spec(spec, launch),
            |spec| {
                service
                    .spawn_tab(spec)
                    .map_err(crate::service::provider_accounts::refusal::readable)
            },
        )
    })
}

fn settle_prepared_cron<T>(
    job_id: &str,
    prepared: Result<Option<T>, String>,
    spawn: impl FnOnce(T) -> FireStart,
) -> FireStart {
    match prepared {
        Ok(Some(launch)) => spawn(launch),
        Ok(None) => FireStart::Deferred,
        Err(error) => {
            log::debug!("[cron] prepare {job_id}: {error}");
            FireStart::Refused
        }
    }
}

fn role_launch_spec(spec: &FireSpec, launch: crate::service::role_policy::CronLaunch) -> FireSpec {
    FireSpec {
        agent: launch.provider,
        launch_profile: launch.launch_profile,
        model: Some(launch.model),
        reasoning_effort: launch.effort,
        task: launch.task,
        ..spec.clone()
    }
}

fn fire_job_with_spawn(
    cron_state: &CronState,
    service: &ServiceState,
    spec: &FireSpec,
    spawn: impl FnOnce(
        crate::service::spawn::SpawnTabSpec,
    ) -> Result<crate::service::spawn::TabHandle, String>,
) -> FireStart {
    let job_id = spec.job_id.as_str();
    let agent = spec.agent.as_str();
    let model = spec.model.as_deref();
    let reasoning_effort = spec.reasoning_effort.as_deref();
    let task = spec.task.as_str();
    let cwd = spec.cwd.as_deref();
    let role = spec.role.as_deref();
    let workspace_id = spec.workspace_id.as_str();
    let report_target_tab_id = spec.report_target_tab_id.as_deref();
    let job_timeout = spec.timeout_seconds;

    let run_id = uuid::Uuid::new_v4().to_string();
    let Some(occurrence) = spec.occurrence else {
        return FireStart::Refused;
    };
    // Spawn agent via the unified spawn_tab surface.
    let skill_block = spec
        .skill
        .as_deref()
        .map(crate::cron::skill_block::cron_skill_block);
    let task_text = if crate::service::role_policy::resolve(spec.role.as_deref())
        .is_some_and(|policy| policy.raw_task())
    {
        task.to_string()
    } else {
        crate::cron::task_text::build_cron_task_text(
            task,
            skill_block.as_deref(),
            report_target_tab_id,
            &run_id,
        )
    };
    let policy = crate::service::role_policy::resolve(role);
    let resume_system_prompt = crate::service::provider_launch_task(
        &service.agent_registry,
        agent,
        Some(&task_text),
        policy.map(|policy| policy.spawn_role()).or(role),
        policy.map(|policy| policy.profile().as_str()),
        None,
    );

    // (shared default). Resolved against `agent`'s own catalog so a cron job
    // fired without a stored model still gets a model that provider accepts.
    let model = model.map(|s| s.to_string()).or_else(|| {
        let mem_cfg = service.configuration().memory;
        let (resolved, _fell_back) = codeterm_mem::worker_agent::resolve_worker_model(
            &mem_cfg.dreaming_model,
            &mem_cfg.worker_model,
            agent,
            &crate::service::spawn::CatalogBackgroundModelPort,
        );
        (!resolved.is_empty()).then_some(resolved)
    });

    let job_name = cron_state
        .lock()
        .get(job_id)
        .map(|j| j.name.clone())
        .unwrap_or_else(|| job_id.to_string());

    // Routes through SpawnTabSpec::from_agent_params_with_chatbackends so a scheduled
    // agent and a CLI-spawned one agree on which runtime serves the provider.
    let runtime_owner_prebound = crate::service::agent_runtime::engine::requested(service, agent);
    let spawn_spec = crate::cron::spawn_spec::build_cron_spawn_spec(
        service.chatbackend_registry.as_ref(),
        crate::cron::spawn_spec::CronSpawnInputs {
            job_id: job_id.to_string(),
            run_id: run_id.clone(),
            job_name,
            agent: agent.to_string(),
            launch_profile: spec.launch_profile.clone(),
            model,
            reasoning_effort: reasoning_effort.map(str::to_string),
            task_text,
            role: role.map(|s| s.to_string()),
            cwd: cwd.map(|s| s.to_string()),
            workspace_id: crate::cron::recovery::restored_spawn_workspace(
                &service.mux.read(),
                workspace_id,
            ),
            team_id: spec.team_id.clone(),
            creator_tab_id: spec.creator_tab_id.clone(),
            report_target_tab_id: report_target_tab_id.map(str::to_string),
        },
    );

    if let Err(error) = service
        .run_watcher
        .reserve_cron_slot(service, cron_state, job_id, &run_id)
    {
        service.log_system_notice(
            "Cron launch admission refused".into(),
            Some(error.clone()),
            Some("error"),
        );
        report_role_launch_failure(service, cron_state, spec, &error);
        return FireStart::Refused;
    }
    let fired_at = cron_state.lock().now_ms();
    match record_scheduled_fire_with_admission(
        cron_state,
        job_id,
        &run_id,
        occurrence,
        Some(fired_at),
        Some(agent),
        || !service.run_watcher.cron_job_finalizing(job_id),
    ) {
        FireStart::Recorded => {}
        outcome => {
            if matches!(outcome, FireStart::Refused | FireStart::Missed) {
                if let Err(error) = service
                    .run_watcher
                    .release_unfired_cron_slot(cron_state, job_id, &run_id)
                {
                    log::error!("[cron] unfired reservation retained {job_id}/{run_id}: {error}");
                }
            }
            report_role_launch_failure(
                service,
                cron_state,
                spec,
                "Cron could not record the scheduled occurrence",
            );
            return outcome;
        }
    }
    log::info!(
        "Cron fired: job={job_id}, run={run_id}, scheduled_at={}, fired_at={fired_at}",
        occurrence.scheduled_at,
    );
    crate::flow_trace::record(&run_id, "cron.started", "", "", "fired", None);

    match spawn(spawn_spec) {
        Ok(handle) => {
            crate::flow_trace::record(&run_id, "cron.spawned", &handle.tab_id, "", "spawned", None);
            log::info!(
                "Cron agent spawned: job={}, tab={}, tab={}",
                job_id,
                handle.tab_id,
                handle.tab_id
            );

            let prebound = runtime_owner_prebound
                || cron_state
                    .lock()
                    .get_tab_owner(&handle.tab_id)
                    .is_some_and(|(own_job, own_run)| own_job == job_id && own_run == &run_id);
            let launch_owner = if !prebound {
                match service.admit_cron_handle(cron_state, &handle, job_id, &run_id) {
                    Ok(owner) => Some(owner),
                    Err(error) => {
                        service.log_system_notice(
                            format!("Cron launch admission ended: {job_id}"),
                            Some(error),
                            Some("error"),
                        );
                        return FireStart::Recorded;
                    }
                }
            } else {
                None
            };
            service.sync_cron_owner_prompt_state(&handle.tab_id);

            // Register with the auto-complete watcher (cron flavor).
            if let Some(owner) = launch_owner.filter(|owner| owner.pty_id().is_some()) {
                let global_timeout = service.configuration().memory.worker_timeout_seconds;
                let timeout = job_timeout.unwrap_or(global_timeout);
                if job_timeout.is_some() {
                    log::info!(
                        "[cron] fire {} run={} timeout={}s (per-job override)",
                        job_id,
                        run_id,
                        timeout
                    );
                }
                if let Err(error) = service.run_watcher.register_cron(
                    (**service).clone(),
                    &owner,
                    timeout,
                    resume_system_prompt.clone(),
                ) {
                    service.close_owned_cron_launch(
                        &owner,
                        crate::multiplexer::types::TabCloseReason::Cancelled,
                    );
                    service.log_system_notice(
                        format!("Cron watcher admission ended: {job_id}"),
                        Some(error),
                        Some("error"),
                    );
                    return FireStart::Recorded;
                }
            }

            if let Some(policy) = crate::service::role_policy::resolve(spec.role.as_deref()) {
                let job = { cron_state.lock().get(job_id).cloned() };
                let now = cron_state.lock().now_ms();
                if let Some(job) = job {
                    if let Err(error) = policy.spawned(service, &job, &handle.tab_id, &run_id, now)
                    {
                        log::debug!("[cron] launch hook {}: {error}", job.id);
                        service.log_system_notice(
                            format!("Cron launch failed: {}", job.id),
                            Some(error.clone()),
                            Some("error"),
                        );
                        report_role_launch_failure(service, cron_state, spec, &error);
                        if let Err(cleanup) = service
                            .run_watcher
                            .settle_cron_spawn_refusal(service, cron_state, job_id, &run_id, &error)
                        {
                            service.log_system_notice(
                                "Cron role launch cleanup requires recovery".into(),
                                Some(cleanup),
                                Some("error"),
                            );
                        }
                        return FireStart::Recorded;
                    }
                }
            }
            crate::service::cron::emit_cron_fired(service, job_id, &run_id, &handle.tab_id);
            service.emit_cron_changed();
        }
        Err(e) => {
            log::error!("Cron agent spawn failed: job={}, error={}", job_id, e);
            report_role_launch_failure(service, cron_state, spec, &e);

            if let Err(error) = service
                .run_watcher
                .settle_cron_spawn_refusal(service, cron_state, job_id, &run_id, &e)
            {
                service.log_system_notice(
                    "Cron spawn refusal requires recovery".into(),
                    Some(error),
                    Some("error"),
                );
            }
            service.log_system_notice(format!("Cron failed: {}", job_id), Some(e), Some("error"));
        }
    }
    FireStart::Recorded
}

fn report_role_launch_failure(
    service: &ServiceState,
    cron: &CronState,
    spec: &FireSpec,
    cause: &str,
) {
    let Some(policy) = crate::service::role_policy::resolve(spec.role.as_deref()) else {
        return;
    };
    let (job, now) = {
        let store = cron.lock();
        (store.get(&spec.job_id).cloned(), store.now_ms())
    };
    if let Some(job) = job {
        if let Err(error) = policy.launch_failed(service, &job, cause, now) {
            log::error!("[cron] roll back launch {}: {error}", job.id);
        }
    }
}

/// Keep the concrete provider because a role job can store a launch alias.
fn run_to_record(
    store: &super::store::CronStore,
    job_id: &str,
    run_id: &str,
    launched_provider: Option<&str>,
) -> CronRunInfo {
    CronRunInfo {
        provider: launched_provider
            .map(str::to_string)
            .or_else(|| store.get(job_id).map(|job| job.agent.clone())),
        owner_instance_id: Some(crate::paths::codeterm_instance_id().to_string()),
        cancel_reason: None,
        run_id: run_id.to_string(),
        scheduled_occurrence_at: None,
        fired_at: None,
        late_by_ms: None,
        started_at: store.now_ms(),
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: None,
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    }
}

fn record_scheduled_fire(
    cron: &CronState,
    job_id: &str,
    run_id: &str,
    occurrence: Occurrence,
    fired_at: Option<u64>,
) -> FireStart {
    record_scheduled_fire_with_admission(cron, job_id, run_id, occurrence, fired_at, None, || true)
}

fn record_scheduled_fire_with_admission(
    cron: &CronState,
    job_id: &str,
    run_id: &str,
    occurrence: Occurrence,
    fired_at: Option<u64>,
    launched_provider: Option<&str>,
    admit: impl Fn() -> bool,
) -> FireStart {
    let mut decision = None;
    let recorded = commit(cron, |store| {
        if !admit() {
            return Err("Cron terminal effects require settlement before another launch".into());
        }
        let mut run = run_to_record(store, job_id, run_id, launched_provider);
        run.fired_at = fired_at;
        let prepared = store.prepare_scheduled_run(job_id, occurrence, run)?;
        decision = prepared.value;
        Ok(prepared)
    });
    if let Err(error) = recorded {
        if !error.applied() {
            return refused_start(cron, &error);
        }
        log::error!("Failed to save cron scheduler history: {error}");
    }
    match decision {
        Some(FireDecision::Fire { .. }) => FireStart::Recorded,
        Some(FireDecision::Missed) => {
            log::info!(
                "[cron] missed job={job_id}, run={run_id}, scheduled_at={}",
                occurrence.scheduled_at
            );
            FireStart::Missed
        }
        _ => FireStart::Refused,
    }
}

fn refused_start(cron: &CronState, error: &CronCommitError) -> FireStart {
    log::error!("Failed to record cron scheduler change: {error}");
    if scheduler_unavailable(cron) {
        return FireStart::Refused;
    }
    if matches!(
        error,
        CronCommitError::Fenced(_) | CronCommitError::Unconfirmed(_)
    ) {
        FireStart::Fenced
    } else {
        FireStart::Refused
    }
}

#[cfg(test)]
pub(crate) fn record_fire_start(cron: &CronState, job_id: &str, run_id: &str) -> FireStart {
    match commit(cron, |store| {
        store.prepare_record_run(job_id, run_to_record(store, job_id, run_id, None))
    }) {
        Ok(_) => FireStart::Recorded,
        Err(error) if error.applied() => FireStart::Recorded,
        Err(error) => refused_start(cron, &error),
    }
}

// ── Tests ──────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "scheduler/process_split_contract.rs"]
mod process_split_contract;

#[cfg(test)]
#[path = "scheduler/load_tests.rs"]
mod load_tests;

#[cfg(test)]
#[path = "scheduler/deferred_tests.rs"]
mod deferred_tests;

#[cfg(test)]
mod tests {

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
            "agent": "claude",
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
}
