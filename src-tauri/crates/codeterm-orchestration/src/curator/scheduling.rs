use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mirror {
    pub provider: String,
    pub launch_profile: Option<String>,
    pub model: String,
    pub effort: Option<String>,
}

const MAX_MIRROR_CAUSE_CHARS: usize = 480;

/// Why a mirrored launch cannot start; `cause` is what the fallback round shows the owner.
#[derive(Debug)]
pub struct MirrorRefusal {
    pub(super) reason: CuratorFailure,
    pub(crate) cause: Option<String>,
}
impl MirrorRefusal {
    fn profile(cause: impl std::fmt::Display) -> Self {
        Self {
            reason: CuratorFailure::ProfileUnavailable,
            cause: Some(
                cause
                    .to_string()
                    .chars()
                    .take(MAX_MIRROR_CAUSE_CHARS)
                    .collect(),
            ),
        }
    }
}
impl From<CuratorFailure> for MirrorRefusal {
    fn from(reason: CuratorFailure) -> Self {
        Self {
            reason,
            cause: None,
        }
    }
}
impl From<MirrorRefusal> for String {
    fn from(refusal: MirrorRefusal) -> Self {
        refusal.cause.unwrap_or_else(|| refusal.reason.into())
    }
}

pub struct CuratorFireError {
    pub reason: CuratorFailure,
    pub(crate) read_failure: bool,
    pub(crate) cause: Option<String>,
    detail: String,
}
impl From<CuratorFailure> for CuratorFireError {
    fn from(reason: CuratorFailure) -> Self {
        Self {
            reason,
            read_failure: false,
            cause: None,
            detail: reason.as_str().into(),
        }
    }
}
impl From<MirrorRefusal> for CuratorFireError {
    fn from(refusal: MirrorRefusal) -> Self {
        Self {
            reason: refusal.reason,
            read_failure: false,
            detail: refusal
                .cause
                .clone()
                .unwrap_or_else(|| refusal.reason.as_str().into()),
            cause: refusal.cause,
        }
    }
}
impl From<String> for CuratorFireError {
    fn from(detail: String) -> Self {
        Self {
            reason: CuratorFailure::LaunchFailed,
            read_failure: false,
            cause: Some(detail.clone()),
            detail,
        }
    }
}
impl From<codeterm_service_core::service::plan::PlanError> for CuratorFireError {
    fn from(error: codeterm_service_core::service::plan::PlanError) -> Self {
        Self {
            reason: CuratorFailure::LaunchFailed,
            cause: None,
            detail: error.to_string(),
            read_failure: true,
        }
    }
}
impl From<&str> for CuratorFireError {
    fn from(detail: &str) -> Self {
        detail.to_string().into()
    }
}
impl std::fmt::Display for CuratorFireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}

pub fn resolve_mirror(
    tab: &codeterm_service_core::multiplexer::types::Tab,
) -> Result<Mirror, CuratorFailure> {
    if codeterm_service_core::service::heartbeat_gate::binding_digest(tab, None).is_none() {
        return Err(CuratorFailure::OrchestratorUnbound);
    }
    Ok(Mirror {
        provider: tab
            .agent_type
            .clone()
            .filter(|s| !s.is_empty())
            .ok_or(CuratorFailure::MirrorUnavailable)?,
        launch_profile: codeterm_service_core::service::agent_runtime::launch_profile::of_tab(tab),
        model: tab
            .agent_session_model
            .clone()
            .filter(|s| !s.is_empty())
            .ok_or(CuratorFailure::MirrorUnavailable)?,
        effort: tab
            .reasoning_effort_identity
            .actual
            .clone()
            .or_else(|| tab.reasoning_effort_identity.resolved.clone()),
    })
}

/// A Curator registration with an explicit `harness:model`, such as the owner's start-form
/// pick, runs the round on it; otherwise the round mirrors the Orchestrator.
pub fn curator_seat(
    mirror: Mirror,
    registration: Option<&codeterm_types::team::role_registration::RoleRegistration>,
) -> Mirror {
    let Some(registration) = registration else {
        return mirror;
    };
    let Some(codeterm_team_package::ModelPreference::List(models)) = registration.model.as_ref()
    else {
        return mirror;
    };
    let Some((provider, model)) = models.first().and_then(|model| model.split_once(':')) else {
        return mirror;
    };
    Mirror {
        provider: provider.to_string(),
        launch_profile: None,
        model: model.to_string(),
        effort: registration.reasoning.clone(),
    }
}

pub(super) fn waits_for_orchestrator(reason: Option<CuratorFailure>) -> bool {
    matches!(
        reason,
        Some(CuratorFailure::OrchestratorAbsent | CuratorFailure::OrchestratorUnbound)
    )
}

pub(super) fn unscheduled_fallback(reason: Option<CuratorFailure>) -> bool {
    waits_for_orchestrator(reason) || reason == Some(CuratorFailure::ScheduleCreateFailed)
}

/// A Team holds one Curator seat; a live Curator tab blocks a new round until it leaves.
pub(super) fn curator_seat_occupied(service: &ServiceContext, team_id: &Option<String>) -> bool {
    let Some(plan_id) = team_id
        .as_deref()
        .and_then(|team| service.plan_store.plan_id_for_team(team))
    else {
        return false;
    };
    let Ok(plan) = service.plan_store.curator_authority_projection(&plan_id) else {
        return true;
    };
    service.mux.read().all_tabs().any(|tab| {
        &tab.team_id == team_id
            && tab.role_profile.as_deref() == Some("curator")
            && (tab.agent_type.is_some() || tab.agent_booting)
            && !super::recovery::is_orphan(plan.running.as_ref(), &tab.id)
    })
}

pub(super) fn failure_delay(state: &ControlLoop) -> u64 {
    let minimum = state.delay(None);
    let exponent = state.consecutive_failures.saturating_sub(1).min(2);
    state.delay(Some(minimum << exponent))
}

fn reconcile_idle_loop(
    state: &mut ControlLoop,
    mirror_failure: Option<CuratorFailure>,
    group_close: Option<u64>,
    seat_occupied: bool,
    now: u64,
) {
    match mirror_failure {
        Some(reason) => {
            state.fallback_reason = Some(reason);
            state.schedule_error = None;
        }
        None if unscheduled_fallback(state.fallback_reason) => {
            state.fallback_reason = None;
            state.schedule_error = None;
        }
        None => {}
    }
    if waits_for_orchestrator(state.fallback_reason) {
        state.next_at = None;
        return;
    }
    // An occupied seat only re-defers the round; the seat's tab events re-run this reconcile.
    if !seat_occupied
        && state.fallback_reason.is_none()
        && group_close.is_some_and(|at| {
            state
                .last_synthesis_group_close_at
                .is_none_or(|prior| at > prior)
        })
    {
        let wake = now.saturating_add(1000);
        state.next_at = Some(state.next_at.map_or(wake, |next| next.min(wake)));
    }
    let window = state.window();
    let bound = now.saturating_add(window.delay(Some(u64::MAX)) * 1000);
    let recovering = state.fallback_reason.is_some();
    let delay = if recovering {
        failure_delay(state)
    } else {
        window.delay(None)
    };
    let first = now.saturating_add(delay * 1000);
    let next = state
        .next_at
        .filter(|next| state.manual_run_requested || recovering || *next > now)
        .unwrap_or(first)
        .min(bound);
    state.next_at = Some(next);
}

pub(super) fn ended_cron_run(
    cron: &codeterm_service_core::CronState,
    cron_id: Option<&str>,
    run: &CuratorRun,
) -> Option<codeterm_service_core::cron::store::CronRunInfo> {
    let id = cron_id?;
    let store = cron.lock();
    let candidate = run
        .run_id
        .as_deref()
        .and_then(|run_id| store.run_receipt(id, run_id).cloned())
        .or_else(|| {
            store
                .get(id)
                .and_then(|job| job.last_run.clone())
                .filter(|r| r.started_at >= run.started_at)
        })?;
    (!matches!(
        candidate.status,
        CronRunStatus::Running | CronRunStatus::AwaitingOwnerPrompt
    ))
    .then_some(candidate)
}

#[cfg(test)]
mod tests;

impl CuratorSchedulingExt for ServiceContext {
    fn wake_curator_schedule(&self) {
        if let Some(wake) = self.try_ext::<codeterm_service_core::cron::scheduler::CronWake>() {
            wake.notify_all();
        }
    }
    /// The cron launch skips spawn validation, so the profile and its selections are proven here.
    fn available_mirror(&self, mirror: Mirror) -> Result<Mirror, MirrorRefusal> {
        if self
            .agent_registry
            .with_provider(&mirror.provider, |_| ())
            .is_none()
            && !self
                .chatbackend_registry
                .get(&mirror.provider)
                .is_some_and(|backend| backend.spawnable())
        {
            return Err(CuratorFailure::ProviderUnavailable.into());
        }
        self.validate_launch_profile(&mirror.provider, mirror.launch_profile.as_deref())
            .map_err(MirrorRefusal::profile)?;
        let mut selection = codeterm_service_core::service::SpawnAgentParams {
            launch_profile: mirror.launch_profile.clone(),
            model: Some(mirror.model.clone()),
            reasoning_effort: mirror.effort.clone(),
            ..Default::default()
        };
        self.resolve_spawn_profile_options(&mirror.provider, &mut selection)
            .map_err(|error| {
                MirrorRefusal::profile(format!(
                    "{}: {error}",
                    mirror.launch_profile.as_deref().unwrap_or_default()
                ))
            })?;
        Ok(Mirror {
            model: selection.model.unwrap_or(mirror.model),
            effort: selection.reasoning_effort,
            ..mirror
        })
    }
    #[cfg(test)]
    fn curator_fire_failed(
        &self,
        plan_id: &str,
        reason: CuratorFailure,
        now: u64,
    ) -> Result<(), String> {
        self.curator_fire_refused(plan_id, reason, None, now)
    }
    fn curator_fire_refused(
        &self,
        plan_id: &str,
        reason: CuratorFailure,
        cause: Option<&str>,
        now: u64,
    ) -> Result<(), String> {
        if waits_for_orchestrator(Some(reason)) {
            self.plan_store
                .edit_curator_state(plan_id, now, |plan| {
                    plan.control_loop.fallback_reason = Some(reason);
                    plan.control_loop.schedule_error = None;
                    plan.control_loop.manual_run_requested = false;
                    plan.control_loop.next_at = None;
                    Ok(())
                })
                .map_err(|error| error.to_string())?;
            self.request_curator_reconcile_plan(plan_id);
            return Ok(());
        }
        let round = self
            .plan_store
            .edit_curator_round(plan_id, now, |plan| {
                let state = &mut plan.control_loop;
                state.consecutive_failures = state.consecutive_failures.saturating_add(1);
                state.fallback_reason = Some(reason);
                state.schedule_error = None;
                state.manual_run_requested = false;
                let number = state
                    .running
                    .as_ref()
                    .map(|r| r.number)
                    .or_else(|| state.last_round.as_ref().map(|r| r.number + 1))
                    .unwrap_or(1);
                state.running = None;
                let round = CuratorRound {
                    number,
                    started_at: now,
                    ended_at: now,
                    outcome: codeterm_types::plan::CuratorOutcome::Fallback,
                    summary: cause
                        .unwrap_or(reason.as_str())
                        .chars()
                        .take(MAX_MIRROR_CAUSE_CHARS)
                        .collect(),
                    reason: reason.as_str().into(),
                    next_delay_secs: failure_delay(state),
                    ..Default::default()
                };
                plan.append_round(round.clone());
                Ok(round)
            })
            .map_err(|e| e.to_string())?;
        self.journal_curator(plan_id, &round);
        self.emit_committed_plan_changed(plan_id);
        self.request_curator_reconcile_plan(plan_id);
        Ok(())
    }

    fn reconcile_curator_plan(
        &self,
        cron: &codeterm_service_core::CronState,
        read: &codeterm_service_core::service::plan::CuratorScheduleRead,
        now: u64,
    ) -> Result<(), String> {
        let plan = read.metadata();
        let suspended = self.curator_suspended_reason_for_fields(
            &plan.mode,
            &plan.status,
            &plan.team_id,
            read.complete(),
        );
        let eligible = read.eligible(
            self.configuration().orchestration.plan_reminders,
            suspended.is_some(),
        );
        let mut loop_state = plan.control_loop.clone();
        // The Team's registered Curator schedule feeds every delay below and later rounds;
        // the host window stays implicit so default Teams write nothing new.
        let window =
            codeterm_service_core::service::team_roles::curator_window(plan.team_id.as_deref());
        loop_state.curator_window =
            window.filter(|window| *window != codeterm_types::plan::CuratorWindow::HOST);
        if eligible && loop_state.running.is_some() {
            loop_state.agent_states = super::movement_sources::observed_agents(
                self,
                &plan.team_id,
                &plan.control_loop.agent_states,
                now,
            );
        }
        if loop_state.cron_id.is_none() {
            loop_state.cron_id = cron
                .lock()
                .list()
                .iter()
                .find(|job| {
                    job.protected
                        && job.role.as_deref() == Some("curator")
                        && job.team_id == plan.team_id
                        && job.task == plan.id
                })
                .map(|job| job.id.clone());
        }
        loop_state.suspended_reason = suspended;
        if let Some(run) = &loop_state.running {
            let ended = ended_cron_run(cron, loop_state.cron_id.as_deref(), run);
            if ended.is_some() || now.saturating_sub(run.started_at) >= CURATOR_TIMEOUT_MS {
                let restart_reconcile = ended.as_ref().is_some_and(|r| {
                    r.status == CronRunStatus::Cancelled
                        && r.cancel_reason
                            == Some(
                                codeterm_service_core::cron::store::CronCancelReason::RestartReconcile,
                            )
                });
                let deadline =
                    !restart_reconcile && now.saturating_sub(run.started_at) >= CURATOR_TIMEOUT_MS;
                let reason = if restart_reconcile {
                    "restart_reconcile"
                } else if deadline {
                    "deadline"
                } else {
                    "run_ended_without_finish"
                };
                let mut round = CuratorRound {
                    number: run.number,
                    run_id: run.run_id.clone(),
                    tab_id: run.tab_id.clone(),
                    started_at: run.started_at,
                    ended_at: now,
                    outcome: if restart_reconcile || deadline {
                        codeterm_types::plan::CuratorOutcome::Partial
                    } else {
                        codeterm_types::plan::CuratorOutcome::Failed
                    },
                    reason: reason.into(),
                    summary: reason.into(),
                    next_delay_secs: loop_state.delay(None),
                    digest_hash: run.digest_hash.clone(),
                    section_sizes: run.section_sizes.clone(),
                    turns: run.turns,
                    output_tokens: run.output_tokens,
                    save_id: run.save_id.clone(),
                    synthesis: run.synthesis,
                    duration_ms: now.saturating_sub(run.started_at),
                    ..Default::default()
                };
                if run.synthesis_group_close_at.is_some() {
                    loop_state.last_synthesis_group_close_at = run.synthesis_group_close_at;
                }
                loop_state.running = None;
                if !restart_reconcile {
                    loop_state.consecutive_failures =
                        loop_state.consecutive_failures.saturating_add(1);
                    loop_state.fallback_reason = Some(CuratorFailure::ConsecutiveFailures);
                    round.next_delay_secs = failure_delay(&loop_state);
                }
                loop_state.last_real_round_at = Some(now);
                let next = now.saturating_add(round.next_delay_secs * 1000);
                loop_state.next_at = Some(next);
                let applied = self
                    .plan_store
                    .edit_curator_round(&plan.id, now, |p| {
                        if !read.apply_control_loop(&mut p.control_loop, loop_state.clone())? {
                            return Ok(false);
                        }
                        p.append_round(round.clone());
                        Ok(true)
                    })
                    .map_err(|e| e.to_string())?;
                if !applied {
                    self.events
                        .publish_internal("curator-reconcile", json!({"plan_id":plan.id}));
                    return Ok(());
                }
                if eligible && !waits_for_orchestrator(loop_state.fallback_reason) {
                    if let Some(id) = &loop_state.cron_id {
                        let existing = { cron.lock().get(id).cloned() };
                        if let Some(mut job) = existing {
                            if !cron.lock().is_job_running(&job.id)
                                && (job.next_run != Some(next)
                                    || job.next_occurrence_at != Some(next)
                                    || !job.enabled)
                            {
                                job.enabled = true;
                                job.next_run = Some(next);
                                job.next_occurrence_at = Some(next);
                                job.schedule = next.to_string();
                                commit(cron, |_| {
                                    Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
                                })
                                .map_err(|e| e.to_string())?;
                                self.wake_curator_schedule();
                            }
                        }
                    }
                }
                let cleanup_error = if let Some(tab) = round.tab_id.as_deref() {
                    match super::recovery::recover_pad_without_emit(self, &plan.id, tab, now) {
                        Ok(_) => {
                            if self.mux.read().get_tab(tab).is_some() {
                                super::recovery::close_orphan(self, &plan.id, tab).err()
                            } else {
                                None
                            }
                        }
                        Err(error) => Some(error),
                    }
                } else {
                    None
                };
                self.journal_curator(&plan.id, &round);
                self.emit_committed_plan_changed(&plan.id);
                self.events
                    .publish_internal("curator-reconcile", json!({"plan_id":plan.id}));
                if let Some(error) = cleanup_error {
                    return Err(error);
                }
                return Ok(());
            }
        }
        let mut mirror_cause = None;
        if eligible && loop_state.running.is_none() {
            let failure = match self.curator_live_seat(&plan.team_id, plan.owner.tab_id.as_deref())
            {
                Ok(_) => None,
                Err(refusal) => {
                    mirror_cause = refusal.cause;
                    Some(refusal.reason)
                }
            };
            reconcile_idle_loop(
                &mut loop_state,
                failure,
                read.group_close(),
                curator_seat_occupied(self, &plan.team_id),
                now,
            );
        }
        if !eligible || waits_for_orchestrator(loop_state.fallback_reason) {
            loop_state.next_at = None;
            loop_state.schedule_error = None;
            if loop_state.fallback_reason == Some(CuratorFailure::ScheduleCreateFailed) {
                loop_state.fallback_reason = None;
            }
            if let Some(id) = &loop_state.cron_id {
                let job = { cron.lock().get(id).cloned() };
                if let Some(mut job) = job {
                    if job.enabled {
                        job.enabled = false;
                        job.next_run = None;
                        job.next_occurrence_at = None;
                        commit(cron, |_| {
                            Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
                        })
                        .map_err(|e| e.to_string())?;
                        self.wake_curator_schedule();
                    }
                }
            }
        } else if loop_state.running.is_none() {
            let next = loop_state.next_at.ok_or("Curator wake time absent")?;
            let existing = loop_state
                .cron_id
                .as_ref()
                .and_then(|id| cron.lock().get(id).cloned());
            let job_running = existing
                .as_ref()
                .is_some_and(|job| cron.lock().is_job_running(&job.id));
            let team_workspace = plan
                .team_id
                .as_deref()
                .and_then(|team| self.mux.read().team_workspace(team));
            if !job_running
                && existing.as_ref().is_none_or(|job| {
                    job.next_run != Some(next)
                        || job.next_occurrence_at != Some(next)
                        || !job.enabled
                        || team_workspace
                            .as_deref()
                            .is_none_or(|workspace| job.workspace_id != workspace)
                        || job.cwd.as_deref() != Some(plan.project_path.as_str())
                })
            {
                let scheduled: Result<CronJob, String> = (|| {
                    let workspace =
                        team_workspace.ok_or_else(|| "Team workspace absent".to_string())?;
                    let params = CronCreateParams {
                        name: format!("curator:{}", plan.id),
                        workspace_id: workspace.clone(),
                        team_id: plan.team_id.clone(),
                        detach_from_team: false,
                        schedule: next.to_string(),
                        task: plan.id.clone(),
                        description: None,
                        agent: Some("mirror:orchestrator".into()),
                        model: None,
                        reasoning_effort: None,
                        cwd: Some(plan.project_path.clone()),
                        role: Some(
                            codeterm_service_core::service::role_policy::RoleProfile::Curator
                                .as_str()
                                .into(),
                        ),
                        skill: None,
                        creator_tab_id: plan.owner.tab_id.clone(),
                        report_target_tab_id: None,
                        enabled: Some(true),
                        max_history: None,
                        oneshot: Some(true),
                        jitter_max_ms: Some(0),
                        tz: None,
                        timeout_seconds: Some(CURATOR_TIMEOUT_SECS),
                    };
                    let job = commit(cron, |store| {
                        if let Some(mut job) = existing.clone() {
                            job.enabled = true;
                            job.workspace_id = workspace.clone();
                            job.cwd = Some(plan.project_path.clone());
                            job.next_run = Some(next);
                            job.next_occurrence_at = Some(next);
                            job.schedule = next.to_string();
                            Ok(Prepared::new(CronChange::Patch(job.clone()), job))
                        } else {
                            let mut create_params = params.clone();
                            // prepare_create rejects oneshot timestamps <= now_ms (such as manual Run now).
                            create_params.schedule =
                                next.max(store.now_ms().saturating_add(1)).to_string();
                            let mut prepared = store.prepare_create(create_params)?;
                            prepared.value.protected = true;
                            prepared.value.next_run = Some(next);
                            prepared.value.next_occurrence_at = Some(next);
                            prepared.value.schedule = next.to_string();
                            prepared.changes = vec![CronChange::Create(prepared.value.clone())];
                            Ok(prepared)
                        }
                    })
                    .map_err(|e| e.to_string())?
                    .value;
                    Ok(job)
                })();
                match scheduled {
                    Ok(job) => {
                        loop_state.cron_id = Some(job.id);
                        loop_state.schedule_error = None;
                        self.wake_curator_schedule();
                    }
                    Err(cause) => {
                        let cause: String = cause.chars().take(MAX_MIRROR_CAUSE_CHARS).collect();
                        log::warn!("[curator] schedule create failed plan={}: {cause}", plan.id);
                        if let Some(mut job) = existing {
                            if job.enabled {
                                job.enabled = false;
                                job.next_run = None;
                                job.next_occurrence_at = None;
                                let _ = commit(cron, |_| {
                                    Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
                                });
                                self.wake_curator_schedule();
                            }
                        } else {
                            loop_state.cron_id = None;
                        }
                        loop_state.fallback_reason = Some(CuratorFailure::ScheduleCreateFailed);
                        loop_state.schedule_error = Some(cause);
                        loop_state.next_at = None;
                        loop_state.manual_run_requested = false;
                    }
                }
            }
        }
        if loop_state != plan.control_loop {
            // Waiting for the owner or retrying schedule creation is loop state, not a round outcome.
            let fallback = loop_state
                .fallback_reason
                .as_ref()
                .filter(|reason| !unscheduled_fallback(Some(**reason)))
                .filter(|reason| plan.control_loop.fallback_reason.as_ref() != Some(reason))
                .map(|reason| CuratorRound {
                    number: loop_state
                        .last_round
                        .as_ref()
                        .map_or(1, |round| round.number + 1),
                    started_at: now,
                    ended_at: now,
                    outcome: codeterm_types::plan::CuratorOutcome::Fallback,
                    reason: reason.as_str().into(),
                    summary: mirror_cause.as_deref().unwrap_or(reason.as_str()).into(),
                    next_delay_secs: loop_state.delay(None),
                    ..Default::default()
                });
            let applied = self
                .plan_store
                .edit_curator_round(&plan.id, now, |p| {
                    let next = loop_state.next_at;
                    if !read.apply_control_loop(&mut p.control_loop, loop_state)? {
                        return Ok(false);
                    }
                    if let Some(round) = &fallback {
                        p.append_round(round.clone());
                        p.control_loop.next_at = next;
                    }
                    Ok(true)
                })
                .map_err(|e| e.to_string())?;
            if !applied {
                self.events
                    .publish_internal("curator-reconcile", json!({"plan_id":plan.id}));
                return Ok(());
            }
            if let Some(round) = fallback {
                self.journal_curator(&plan.id, &round);
            }
            self.emit_committed_plan_changed(&plan.id);
        }
        Ok(())
    }

    fn prepare_curator_fire(
        &self,
        job: &CronJob,
        now: u64,
    ) -> Result<Option<(Mirror, String)>, CuratorFireError> {
        self.try_ext::<CuratorTabs>()
            .ok_or("Curator runtime is unavailable")?;
        let read = self
            .plan_store
            .curator_digest_projection(&job.task, now)
            .map_err(CuratorFireError::from)?;
        let plan = read.scope().clone();
        if !read.eligible(
            self.configuration().orchestration.plan_reminders,
            self.curator_suspended_reason_for_fields(
                &plan.mode,
                &plan.status,
                &plan.team_id,
                read.complete(),
            )
            .is_some(),
        ) || plan.running
        {
            return Ok(None);
        }
        if curator_seat_occupied(self, &plan.team_id) {
            self.plan_store
                .edit_curator_state(&plan.id, now, |plan| {
                    let delay = plan.control_loop.delay(None);
                    plan.control_loop.next_at = Some(now.saturating_add(delay * 1000));
                    Ok(())
                })
                .map_err(|e| e.to_string())?;
            return Ok(None);
        }
        let owner = plan
            .owner
            .tab_id
            .as_deref()
            .ok_or(CuratorFailure::OrchestratorAbsent)?;
        let tab = self
            .mux
            .read()
            .get_tab(owner)
            .cloned()
            .ok_or(CuratorFailure::OrchestratorAbsent)?;
        let mirror = self.curator_live_seat(&plan.team_id, Some(owner))?;
        let since = read.since();
        let mut rows: std::collections::BTreeMap<String, Vec<digest::Row>> =
            std::collections::BTreeMap::new();
        let notices = super::movement_sources::capture_notices(self, &plan.team_id);
        let candidates = self.curator_save_candidates(&plan.id, &plan.team_id, now)?;
        for (id, episodes) in candidates
            .into_iter()
            .filter(|(_, episodes)| episodes.len() >= 2)
        {
            rows.entry("candidates".into())
                .or_default()
                .push(digest::Row {
                    id,
                    kind: "blueprint".into(),
                    state: "repeated".into(),
                    summary: episodes.into_iter().collect::<Vec<_>>().join(" "),
                });
        }
        super::digest_sources::memory(self, &plan.id, since, &mut rows);
        let mut observation =
            codeterm_service_core::service::heartbeat_gate::Observation::default();
        observation.workers.insert(
            owner.into(),
            codeterm_service_core::service::heartbeat_gate::Worker {
                session_key: plan.owner_session_key.clone(),
                turn_cursor: plan.owner_turn_cursor.clone(),
                ..Default::default()
            },
        );
        let (messages, cursor) =
            codeterm_service_core::service::heartbeat_gate::collect_owner_messages(
                self,
                owner,
                &observation,
            );
        if !messages.is_empty() {
            rows.entry("owner messages".into())
                .or_default()
                .push(digest::Row {
                    id: owner.into(),
                    kind: "owner_messages".into(),
                    state: "count".into(),
                    summary: messages.len().to_string(),
                });
        }
        let flagged = super::digest_sources::blueprints(self, &plan.team_id, since, now, &mut rows);
        let number = plan
            .last_round
            .as_ref()
            .map_or(Some(1), |round| round.number.checked_add(1))
            .ok_or("Curator round number is exhausted")?;
        let counts = read.counts();
        let lanes = read.lanes();
        let handoff_age = read.latest_handoff_at().map(|at| now.saturating_sub(at));
        let mut header=format!("plan {} | {:?} | control loop curator | orchestrator {} activity {:?} | open {} in_progress {} review {} blocked {} | lanes {} pressure {} | handoff_age_ms {:?} | round {}",plan.id,plan.mode,owner,self.resolved_tab_status(&tab),counts.pending,counts.in_progress,counts.in_review,counts.blocked,lanes,if lanes>CURATOR_HIGH_LANES {"high"}else if lanes>CURATOR_ELEVATED_LANES {"elevated"}else{"normal"},handoff_age,number);
        header.push_str(&format!("\nask: {}", super::ask::command(owner)));
        let real_rounds = read.real_rounds_started();
        let group_close = read.group_close().filter(|at| {
            plan.last_synthesis_group_close_at
                .is_none_or(|prior| *at > prior)
        });
        let synthesis =
            curator::synthesis::due(real_rounds, group_close, plan.last_synthesis_group_close_at);
        header.push_str(if synthesis {
            "\nsynthesis: yes"
        } else {
            "\nsynthesis: no"
        });
        let header = if synthesis {
            read.synthesis_context_header(&header)
                .map_err(CuratorFireError::from)?
        } else {
            header
        };
        let digest = read
            .build_digest_with_runtime(&header, &rows, digest::MAX_DIGEST_BYTES, Some(&notices))
            .map_err(CuratorFireError::from)?;
        let action = curator::due_action(
            digest.activity
                || group_close.is_some()
                || plan.manual_run_requested
                || plan.consecutive_failures > 0,
            read.has_actionable().map_err(CuratorFireError::from)?,
            plan.last_real_round_at.or(Some(plan.created_at)),
            now,
        );
        let nudge = if action == DueAction::Nudge {
            Some(read.heartbeat_body().map_err(CuratorFireError::from)?)
        } else {
            None
        };
        drop(read);
        let answers = notices
            .iter()
            .filter(|notice| notice.answered)
            .map(|notice| notice.id.clone())
            .collect();
        self.plan_store
            .edit_curator_state(&plan.id, now, |state| {
                state.control_loop.observed_owner_answers = answers;
                if let Some(cursor) = cursor {
                    state.control_loop.owner_turn_cursor = cursor.turn_cursor;
                    state.control_loop.owner_session_key = cursor.session_key;
                }
                Ok(())
            })
            .map_err(|error| error.to_string())?;
        if action != DueAction::Spawn {
            if let Some(body) = nudge {
                self.deliver_cron_report(owner, super::curator_envelope(), &body)?;
            }
            let round = CuratorRound {
                number,
                started_at: now,
                ended_at: now,
                outcome: if action == DueAction::Quiet {
                    codeterm_types::plan::CuratorOutcome::Quiet
                } else {
                    codeterm_types::plan::CuratorOutcome::Nudged
                },
                reason: "no_activity".into(),
                summary: "No activity in the window".into(),
                next_delay_secs: codeterm_service_core::service::team_roles::curator_window(
                    plan.team_id.as_deref(),
                )
                .unwrap_or_default()
                .delay(None),
                section_sizes: digest.section_sizes,
                ..Default::default()
            };
            self.plan_store
                .record_curator_round(&plan.id, round.clone())
                .map_err(|e| e.to_string())?;
            self.journal_curator(&plan.id, &round);
            return Ok(None);
        }
        let hash = codeterm_service_core::service::supporter::criteria_hash(digest.body.as_bytes());
        self.plan_store
            .edit_curator_state(&plan.id, now, |p| {
                p.control_loop.running = Some(CuratorRun {
                    synthesis,
                    synthesis_group_close_at: group_close,
                    number,
                    started_at: now,
                    digest_hash: hash,
                    section_sizes: digest.section_sizes,
                    flagged_blueprints: flagged,
                    ..Default::default()
                });
                p.control_loop.manual_run_requested = false;
                p.control_loop.next_at = None;
                Ok(())
            })
            .map_err(|e| e.to_string())?;
        Ok(Some((mirror, digest.body)))
    }

    fn curator_spawned(
        &self,
        plan_id: &str,
        tab_id: &str,
        run_id: &str,
        now: u64,
    ) -> Result<(), String> {
        let index = self
            .try_ext::<CuratorTabs>()
            .ok_or("Curator runtime is unavailable")?;
        let number = self.with_curator_plan_gate(plan_id, || {
            index.0.write().insert(tab_id.into(), plan_id.into());
            let prior_rounds = self
                .plan_store
                .curator_real_rounds_projection(plan_id)
                .map_err(|error| match error {
                    codeterm_service_core::service::plan::PlanError::NotFound => {
                        "plan absent".to_string()
                    }
                    error => error.to_string(),
                })?;
            self.plan_store
                .edit_curator_state(plan_id, now, |p| {
                    let run = p.control_loop.running.as_mut().ok_or_else(|| {
                        codeterm_service_core::service::plan::PlanError::Validation(
                            "round absent".into(),
                        )
                    })?;
                    run.tab_id = Some(tab_id.into());
                    run.run_id = Some(run_id.into());
                    let number = run.number;
                    let close = run.synthesis_group_close_at;
                    p.control_loop.real_rounds_started = prior_rounds.saturating_add(1);
                    if close.is_some() {
                        p.control_loop.last_synthesis_group_close_at = close;
                    }
                    Ok(number)
                })
                .map_err(|e| e.to_string())
        })?;
        let plan =
            self.plan_store
                .plan_identity_projection(plan_id)
                .map_err(|error| match error {
                    codeterm_service_core::service::plan::PlanError::NotFound => {
                        "plan absent".to_string()
                    }
                    error => error.to_string(),
                })?;
        self.mux
            .write()
            .set_tab_description(tab_id, Some(format!("Round {number}")))?;
        self.emit_state_changed(codeterm_service_core::service::MuxEmitCause::TabLifecycle);
        self.events
            .publish_internal("curator-reconcile", json!({"plan_id": plan_id}));
        self.bind_curator_session(tab_id)?;
        if let Some(owner) = plan.owner.tab_id {
            let body=format!("Curator round {number} spawned (tab {tab_id}); it may ask you up to three questions in one message; answer with `domios send --tab {tab_id}` or skip; grants: `domios plan curator grant {plan_id} {tab_id} --blueprint <id> | --plan-skill <slug>`.");
            self.deliver_cron_report(&owner, super::curator_started_envelope(number), &body)?;
        }
        Ok(())
    }
}

pub trait CuratorSchedulingExt {
    fn wake_curator_schedule(&self);
    fn available_mirror(&self, mirror: Mirror) -> Result<Mirror, MirrorRefusal>;
    #[cfg(test)]
    fn curator_fire_failed(
        &self,
        plan_id: &str,
        reason: CuratorFailure,
        now: u64,
    ) -> Result<(), String>;
    fn curator_fire_refused(
        &self,
        plan_id: &str,
        reason: CuratorFailure,
        cause: Option<&str>,
        now: u64,
    ) -> Result<(), String>;
    fn reconcile_curator_plan(
        &self,
        cron: &codeterm_service_core::CronState,
        read: &codeterm_service_core::service::plan::CuratorScheduleRead,
        now: u64,
    ) -> Result<(), String>;
    fn prepare_curator_fire(
        &self,
        job: &CronJob,
        now: u64,
    ) -> Result<Option<(Mirror, String)>, CuratorFireError>;
    fn curator_spawned(
        &self,
        plan_id: &str,
        tab_id: &str,
        run_id: &str,
        now: u64,
    ) -> Result<(), String>;
}
