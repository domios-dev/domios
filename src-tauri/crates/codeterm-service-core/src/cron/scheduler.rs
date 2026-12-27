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

mod admission;
use admission::settle_prepared_cron;
#[cfg(feature = "test-support")]
pub mod test_support;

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
            let wait = tick(&cron_state, &service, |spec| {
                service
                    .spawn_tab(spec)
                    .map_err(crate::service::provider_accounts::refusal::readable)
            });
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

fn tick(
    cron_state: &CronState,
    service: &ServiceState,
    mut spawn: impl FnMut(
        crate::service::spawn::SpawnTabSpec,
    ) -> Result<crate::service::spawn::TabHandle, String>,
) -> TickWait {
    if let Some(wait) = admission::settle_pending(cron_state, service) {
        return wait;
    }
    tick_with(
        cron_state,
        |spec| fire_job(cron_state, service, spec, &mut spawn),
        || service.emit_cron_changed(),
    )
}

fn tick_with(
    cron_state: &CronState,
    mut fire: impl FnMut(&FireSpec) -> FireStart,
    mut on_missed: impl FnMut(),
) -> TickWait {
    if crate::crash::is_shutting_down() {
        return TickWait::Until(FAILURE_DEADLINE_MS);
    }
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

fn fire_job(
    cron_state: &CronState,
    service: &ServiceState,
    spec: &FireSpec,
    spawn: impl FnOnce(
        crate::service::spawn::SpawnTabSpec,
    ) -> Result<crate::service::spawn::TabHandle, String>,
) -> FireStart {
    let Some(policy) = crate::service::role_policy::resolve(spec.role.as_deref()) else {
        return fire_job_with_spawn(cron_state, service, spec, spawn);
    };
    let Some(job) = cron_state.lock().get(&spec.job_id).cloned() else {
        return FireStart::Refused;
    };
    let now = cron_state.lock().now_ms();
    settle_prepared_cron(&job.id, policy.prepare_cron(service, &job, now), |launch| {
        fire_job_with_spawn(cron_state, service, &role_launch_spec(spec, launch), spawn)
    })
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
    match record_scheduled_fire_with_fence(
        cron_state,
        job_id,
        &run_id,
        occurrence,
        Some(fired_at),
        Some(agent),
        || !service.run_watcher.cron_job_finalizing(job_id),
        |prepared| {
            // Role preparation can already own durable work before tab allocation.
            if policy.is_none()
                && prepared
                    .value
                    .is_some_and(|decision| matches!(decision, FireDecision::Fire { .. }))
            {
                let job = prepared
                    .changes
                    .iter()
                    .find_map(|change| match change {
                        super::store::CronChange::StartRun { job, .. } => Some(job),
                        _ => None,
                    })
                    .ok_or("Cron scheduled admission has no post-state")?;
                service
                    .run_watcher
                    .journal_unallocated_cron(job, &run_id, occurrence)?;
            }
            Ok(())
        },
    ) {
        FireStart::Recorded => {}
        outcome => {
            report_role_launch_failure(
                service,
                cron_state,
                spec,
                "Cron could not record the scheduled occurrence",
            );
            return admission::settle_unspawned(cron_state, service, job_id, &run_id, outcome);
        }
    }
    log::info!(
        "Cron fired: job={job_id}, run={run_id}, scheduled_at={}, fired_at={fired_at}",
        occurrence.scheduled_at,
    );
    crate::flow_trace::record(&run_id, "cron.started", "", "", "fired", None);

    let spawned = if crate::crash::is_shutting_down() {
        Err("Server is shutting down".into())
    } else {
        spawn(spawn_spec)
    };
    match spawned {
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
            if crate::crash::is_shutting_down() {
                match service
                    .run_watcher
                    .defer_unallocated_cron_for_shutdown(cron_state, job_id, &run_id)
                {
                    Ok(true) => {
                        service.emit_cron_changed();
                        return FireStart::Deferred;
                    }
                    Ok(false) => {}
                    Err(error) => {
                        service.log_system_notice(
                            "Cron unallocated shutdown admission retained".into(),
                            Some(error),
                            Some("error"),
                        );
                        return FireStart::Fenced;
                    }
                }
            }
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
    record_scheduled_fire_with_fence(
        cron,
        job_id,
        run_id,
        occurrence,
        fired_at,
        launched_provider,
        admit,
        |_| Ok(()),
    )
}

fn record_scheduled_fire_with_fence(
    cron: &CronState,
    job_id: &str,
    run_id: &str,
    occurrence: Occurrence,
    fired_at: Option<u64>,
    launched_provider: Option<&str>,
    admit: impl Fn() -> bool,
    fence: impl Fn(&super::store::Prepared<Option<FireDecision>>) -> Result<(), String>,
) -> FireStart {
    let mut decision = None;
    let recorded = commit(cron, |store| {
        if !admit() {
            return Err("Cron terminal effects require settlement before another launch".into());
        }
        let mut run = run_to_record(store, job_id, run_id, launched_provider);
        run.fired_at = fired_at;
        let prepared = store.prepare_scheduled_run(job_id, occurrence, run)?;
        fence(&prepared)?;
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
mod tests;

#[cfg(test)]
mod shutdown_tests;
