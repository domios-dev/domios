use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{AgentRole, Tab, TabCloseReason};
use crate::service::close_authority::OwnerTabCloseScope;
use crate::service::tab::TabCloseCleanup;
use crate::service::ServiceContext;
use std::time::Duration;

use super::task_attempts::{ExecutorSourceFields, TaskRespawnDraft};

#[derive(Clone, Copy)]
struct ExecutorSource<'a> {
    plan_id: &'a str,
    task_id: &'a str,
    source_attempt: ExecutorSourceFields<'a>,
    allow_incomplete_binding: bool,
    unacknowledged: bool,
    /// The attempt is closed or retired, or its task is terminal: no live writer
    /// remains whose session identity must be proven before termination.
    settled: bool,
}

impl<'a> From<&'a TaskRespawnDraft> for ExecutorSource<'a> {
    fn from(draft: &'a TaskRespawnDraft) -> Self {
        Self {
            plan_id: &draft.plan_id,
            task_id: &draft.task_id,
            source_attempt: (&draft.source_attempt).into(),
            allow_incomplete_binding: false,
            unacknowledged: draft.source_attempt.acknowledged_at.is_none(),
            settled: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum OrphanBindingCause {
    PlanGone,
    TaskGone,
}

impl OrphanBindingCause {
    fn as_str(self) -> &'static str {
        match self {
            Self::PlanGone => "plan_gone",
            Self::TaskGone => "task_gone",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum BindingLookupOutcome {
    Present,
    PlanNotFound,
    TaskNotFound,
    TransientFailure(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum OrphanBindingDecision {
    KeepBoundPath,
    OrphanClose(OrphanBindingCause),
    RefuseConcurrentReassignment,
    RefuseTransientFailure(String),
}

pub(super) fn decide_orphan_binding_close(
    lookup: &BindingLookupOutcome,
    has_live_attempts_for_tab: Result<bool, &str>,
) -> OrphanBindingDecision {
    let cause = match lookup {
        BindingLookupOutcome::Present => return OrphanBindingDecision::KeepBoundPath,
        BindingLookupOutcome::PlanNotFound => OrphanBindingCause::PlanGone,
        BindingLookupOutcome::TaskNotFound => OrphanBindingCause::TaskGone,
        BindingLookupOutcome::TransientFailure(error) => {
            return OrphanBindingDecision::RefuseTransientFailure(error.clone());
        }
    };
    match has_live_attempts_for_tab {
        Ok(false) => OrphanBindingDecision::OrphanClose(cause),
        Ok(true) => OrphanBindingDecision::RefuseConcurrentReassignment,
        Err(error) => OrphanBindingDecision::RefuseTransientFailure(error.to_string()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum OrphanCloseStage {
    /// Before `prepare_tab_close` ends the tab's lifecycle epoch.
    PrePrepare,
    /// After `prepare_tab_close` runs `record_lifecycle_end` for this close.
    CommitAfterLifecycleEnd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum OrphanCloseIdentityError {
    Protected,
    Changed,
}

pub(super) fn validate_orphan_close_identity(
    snapshot: &Tab,
    current: &Tab,
    stage: OrphanCloseStage,
) -> Result<(), OrphanCloseIdentityError> {
    if current.protected {
        return Err(OrphanCloseIdentityError::Protected);
    }
    let lifecycle_matches = match stage {
        OrphanCloseStage::PrePrepare => {
            current.lifecycle_epoch == snapshot.lifecycle_epoch
                && current.lifecycle_operation_id == snapshot.lifecycle_operation_id
        }
        OrphanCloseStage::CommitAfterLifecycleEnd => {
            current.lifecycle_epoch.is_none() && current.lifecycle_operation_id.is_none()
        }
    };
    if !lifecycle_matches
        || current.role != snapshot.role
        || current.task_binding != snapshot.task_binding
        || current.agent_type != snapshot.agent_type
        || current.agent_session_id != snapshot.agent_session_id
        || current.session_binding_nonce != snapshot.session_binding_nonce
        || current.reported_session_binding_nonce != snapshot.reported_session_binding_nonce
        || current.pty_id != snapshot.pty_id
        || current.backing != snapshot.backing
        || current.protected != snapshot.protected
    {
        return Err(OrphanCloseIdentityError::Changed);
    }
    Ok(())
}

impl ServiceContext {
    /// Atomically delete a plan inside its mutation writer only when no live
    /// Workers remain bound to it in storage or in the local multiplexer.
    pub fn delete_plan(&self, id: &str) -> Result<(), crate::service::plan::PlanError> {
        self.plan_store.delete_checked(id, || {
            let mux = self.mux.read();
            let mut live_tab_ids = std::collections::BTreeSet::new();
            let mut bound_worker_tabs = Vec::new();
            for tab in mux.all_tabs() {
                live_tab_ids.insert(tab.id.clone());
                if tab.role == Some(AgentRole::Worker) {
                    if let Some(binding) = tab
                        .task_binding
                        .as_ref()
                        .filter(|binding| binding.plan_id.as_deref() == Some(id))
                    {
                        bound_worker_tabs.push((
                            tab.id.clone(),
                            binding.task_id.clone(),
                            binding.attempt_id.clone(),
                        ));
                    }
                }
            }
            crate::service::plan::LivePlanTabProbe::Observed {
                live_tab_ids,
                bound_worker_tabs,
            }
        })
    }

    pub fn retire_respawn_executor(&self, draft: &TaskRespawnDraft) -> Result<(), String> {
        self.retire_executor_with(draft.into(), TabCloseReason::AgentRunEnded, |tabs| {
            self.terminate_executor_tabs(tabs, true, false)
        })
    }

    /// Returns false when the UI must confirm closing an unfinished Worker.
    pub async fn close_tab_as_owner_async(
        &self,
        tab_id: &str,
        confirmed: bool,
    ) -> Result<bool, String> {
        self.close_tab_as_owner_async_scoped(tab_id, confirmed, OwnerTabCloseScope::Local)
            .await
    }

    pub async fn close_tab_as_owner_async_scoped(
        &self,
        tab_id: &str,
        confirmed: bool,
        scope: OwnerTabCloseScope,
    ) -> Result<bool, String> {
        let svc = self.clone();
        let tab_id = tab_id.to_string();
        crate::service::blocking::run(move || {
            let (tab_id, is_worker) = {
                let mux = svc.mux.read();
                let id = mux.resolve_tab_id(&tab_id).unwrap_or(tab_id);
                scope.check(&mux, &id)?;
                let is_worker = mux
                    .get_tab(&id)
                    .is_some_and(|tab| tab.role == Some(AgentRole::Worker));
                (id, is_worker)
            };
            if !confirmed
                && (!svc
                    .in_progress_assignments_for_tab(&tab_id)
                    .map_err(|error| error.to_string())?
                    .is_empty()
                    || (!is_worker && crate::service::background_work::has_active(&svc, &tab_id)))
            {
                return Ok(false);
            }
            svc.close_tab_as_owner_scoped(&tab_id, scope)?;
            Ok(true)
        })
        .await
    }

    pub fn tab_close_confirmation_message(&self, tab_id: &str) -> Option<&'static str> {
        let (resolved, is_worker) = {
            let mux = self.mux.read();
            let resolved = mux
                .resolve_tab_id(tab_id)
                .unwrap_or_else(|| tab_id.to_string());
            let is_worker = mux
                .get_tab(&resolved)
                .is_some_and(|tab| tab.role == Some(AgentRole::Worker));
            (resolved, is_worker)
        };
        if is_worker {
            return None;
        }
        let has_assignments = self
            .in_progress_assignments_for_tab(&resolved)
            .map(|items| !items.is_empty())
            .unwrap_or(false);
        (!has_assignments && crate::service::background_work::has_active(self, &resolved))
            .then_some("Background work is running in this tab. Close anyway?")
    }

    pub(crate) fn close_tab_as_owner(&self, tab_id: &str) -> Result<(), String> {
        self.close_tab_as_owner_scoped(tab_id, OwnerTabCloseScope::Local)
    }

    fn close_tab_as_owner_scoped(
        &self,
        tab_id: &str,
        scope: OwnerTabCloseScope,
    ) -> Result<(), String> {
        let reserve = |mux: &mut MultiplexerState, id: &str| scope.reserve(mux, id);
        let tabs = {
            let mux = self.mux.read();
            if !mux
                .get_tab(tab_id)
                .is_some_and(|tab| tab.role == Some(AgentRole::Worker))
            {
                drop(mux);
                return self.close_tab_with_teardown_and_cleanup(
                    tab_id,
                    TabCloseReason::User,
                    |mux, id| {
                        if mux
                            .get_tab(id)
                            .is_some_and(|tab| tab.role == Some(AgentRole::Worker))
                        {
                            return Err("Tab became a Worker before close".into());
                        }
                        reserve(mux, id)
                    },
                    || Ok(()),
                    |_, _| Ok(()),
                    TabCloseCleanup::Standard,
                );
            }
            closing_tabs(&mux, tab_id)
        };
        let tab = tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .ok_or("Tab not found")?;
        let validate = |mux: &MultiplexerState, id: &str| {
            if mux.get_tab(id).is_some_and(|tab| tab.protected) {
                return Err("Cannot close protected Tab".into());
            }
            validate_closing_tabs(mux, id, &tabs)
        };
        let orphan_cause = std::cell::Cell::new(None);
        self.close_tab_with_teardown_and_cleanup(
            tab_id,
            TabCloseReason::User,
            |mux, id| {
                validate(mux, id)?;
                reserve(mux, id)
            },
            || {
                let confirmed_orphan = self.verify_orphan_binding_still_absent(tab).ok();
                orphan_cause.set(confirmed_orphan);
                self.terminate_executor_tabs(&tabs, false, confirmed_orphan.is_some())?;
                validate(&self.mux.read(), tab_id)?;
                self.record_owner_worker_termination(tab)
            },
            |mux, id| {
                validate(mux, id)?;
                if let Some(cause) = orphan_cause.get() {
                    if let Some(current) = mux.get_tab_mut(id) {
                        release_orphan_binding(current, cause.as_str());
                    }
                }
                Ok(())
            },
            TabCloseCleanup::KeepWorkerLane,
        )
    }

    fn record_owner_worker_termination(&self, tab: &Tab) -> Result<(), String> {
        let mut tasks = self
            .plan_store
            .task_bindings_for_owner_tab_close(&tab.id)
            .map_err(|error| error.to_string())?;
        let binding = tab.task_binding.as_ref().and_then(|binding| {
            Some((
                binding.plan_id.as_ref()?,
                binding.task_id.as_ref()?,
                binding.attempt_id.as_deref(),
            ))
        });
        if let Some((plan, task, _)) = binding {
            if !tasks.iter().any(|(p, t)| p == plan && t == task) {
                tasks.push((plan.clone(), task.clone()));
            }
        }
        for (plan, task) in tasks {
            let attempts = match self.plan_store.list_task_attempts(&plan, &task) {
                Err(
                    crate::service::plan::PlanError::NotFound
                    | crate::service::plan::PlanError::TaskNotFound,
                ) => continue,
                result => result.map_err(|error| error.to_string())?,
            };
            for view in attempts {
                let attempt = &view.attempt;
                let bound = binding == Some((&plan, &task, Some(attempt.id.as_str())));
                if attempt.executor_tab_id == tab.id
                    && attempt.mesh_peer.is_none()
                    && (attempt.closed_at.is_none() || bound)
                {
                    let _ = self.record_executor_termination(&plan, &task, attempt.into())?;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn close_bound_worker_executor(
        &self,
        tab_id: &str,
        reason: TabCloseReason,
    ) -> Result<bool, String> {
        let tab = {
            let mux = self.mux.read();
            let canonical = mux
                .resolve_tab_id(tab_id)
                .unwrap_or_else(|| tab_id.to_string());
            mux.get_tab(&canonical).cloned()
        };
        let Some(tab) = tab.filter(|tab| tab.role == Some(AgentRole::Worker)) else {
            return Ok(false);
        };
        let binding = tab.task_binding.clone().unwrap_or_default();
        let projected = match (binding.plan_id.as_deref(), binding.task_id.as_deref()) {
            (Some(plan), Some(task)) => match self.plan_store.executor_source_projection(
                plan,
                task,
                binding.attempt_id.as_deref().unwrap_or_default(),
            ) {
                Err(
                    crate::service::plan::PlanError::NotFound
                    | crate::service::plan::PlanError::TaskNotFound,
                ) => return self.close_orphan_worker_executor(&tab, reason),
                result => result.map_err(|error| error.to_string())?,
            },
            _ => None,
        };
        if binding.attempt_id.is_none() {
            let candidates = self
                .plan_store
                .executor_sources_for_tab_projection(&tab.id)
                .map_err(|error| error.to_string())?;
            let candidate = match candidates.as_slice() {
                [] if binding.plan_id.is_some() && binding.task_id.is_some() => {
                    return self.close_terminal_worker_executor(&tab, reason);
                }
                [] if binding.plan_id.is_some() => {
                    let plan = binding.plan_id.as_deref().unwrap_or_default();
                    if self
                        .plan_store
                        .plan_team_binding_metadata(plan)
                        .map_err(|error| error.to_string())?
                        .is_none()
                    {
                        return self.close_orphan_worker_executor(&tab, reason);
                    }
                    return Err("executor current attempt is unavailable or ambiguous".into());
                }
                [] if binding.plan_id.is_none() && binding.task_id.is_none() => return Ok(false),
                [candidate] => candidate,
                _ => return Err("executor current attempt is unavailable or ambiguous".into()),
            };
            self.retire_bound_executor(
                &tab,
                ExecutorSource {
                    plan_id: &candidate.0,
                    task_id: &candidate.1,
                    source_attempt: (&candidate.2).into(),
                    allow_incomplete_binding: true,
                    unacknowledged: false,
                    settled: false,
                },
                reason,
            )?;
            return Ok(true);
        }
        let (Some(plan_id), Some(task_id)) = (binding.plan_id, binding.task_id) else {
            if let Some(plan) = tab
                .task_binding
                .as_ref()
                .and_then(|binding| binding.plan_id.as_deref())
            {
                if self
                    .plan_store
                    .plan_team_binding_metadata(plan)
                    .map_err(|error| error.to_string())?
                    .is_none()
                {
                    return self.close_orphan_worker_executor(&tab, reason);
                }
            }
            return Err("executor task binding is incomplete".into());
        };
        let attempt = projected.ok_or("executor attempt is unavailable")?;
        let settled = match self.executor_attempt_settled(&plan_id, &task_id, &attempt.id) {
            Err(
                crate::service::plan::PlanError::NotFound
                | crate::service::plan::PlanError::TaskNotFound,
            ) => return self.close_orphan_worker_executor(&tab, reason),
            result => result.map_err(|error| error.to_string())?,
        };
        self.retire_bound_executor(
            &tab,
            ExecutorSource {
                plan_id: &plan_id,
                task_id: &task_id,
                source_attempt: (&attempt).into(),
                allow_incomplete_binding: false,
                unacknowledged: false,
                settled,
            },
            reason,
        )?;
        Ok(true)
    }

    fn executor_attempt_settled(
        &self,
        plan_id: &str,
        task_id: &str,
        attempt_id: &str,
    ) -> Result<bool, crate::service::plan::PlanError> {
        if self
            .plan_store
            .task_status_projection(plan_id, task_id)?
            .is_terminal()
        {
            return Ok(true);
        }
        Ok(self
            .plan_store
            .list_task_attempts(plan_id, task_id)?
            .iter()
            .any(|view| {
                view.attempt.id == attempt_id
                    && (view.attempt.closed_at.is_some() || view.attempt.retired_at.is_some())
            }))
    }

    /// A settled attempt closes without its writer's session proof, but never
    /// while the plan still assigns this tab any other live attempt.
    fn retire_bound_executor(
        &self,
        tab: &Tab,
        source: ExecutorSource<'_>,
        reason: TabCloseReason,
    ) -> Result<(), String> {
        if source.settled {
            let live = self
                .plan_store
                .executor_sources_for_tab_projection(&tab.id)
                .map_err(|error| error.to_string())?;
            if let Some((_, task, attempt)) = live.iter().find(|(plan, task, attempt)| {
                (plan.as_str(), task.as_str(), attempt.id.as_str())
                    != (source.plan_id, source.task_id, source.source_attempt.id)
            }) {
                return Err(format!(
                    "Worker Tab {} still executes live attempt {} of task {task}; settle that task before closing the tab",
                    tab.id, attempt.id
                ));
            }
        }
        validate_source(tab, source).map_err(|_| {
            let status = self
                .plan_store
                .task_status_projection(source.plan_id, source.task_id)
                .ok();
            executor_close_refusal(tab, source, status.as_ref())
        })?;
        self.retire_executor_with(source, reason, |tabs| {
            self.terminate_executor_tabs(tabs, false, false)
        })
    }

    fn close_terminal_worker_executor(
        &self,
        tab: &Tab,
        reason: TabCloseReason,
    ) -> Result<bool, String> {
        let binding = tab
            .task_binding
            .as_ref()
            .ok_or("executor task binding is missing")?;
        let plan_id = binding
            .plan_id
            .as_deref()
            .ok_or("executor plan binding is missing")?;
        let task_id = binding
            .task_id
            .as_deref()
            .ok_or("executor task binding is missing")?;
        let attempts = match self.plan_store.list_task_attempts(plan_id, task_id) {
            Err(
                crate::service::plan::PlanError::NotFound
                | crate::service::plan::PlanError::TaskNotFound,
            ) => return self.close_orphan_worker_executor(tab, reason),
            result => result.map_err(|error| error.to_string())?,
        };
        let candidates = attempts
            .iter()
            .filter(|view| {
                view.attempt.executor_tab_id == tab.id && view.attempt.closed_at.is_some()
            })
            .collect::<Vec<_>>();
        let [candidate] = candidates.as_slice() else {
            return Err("executor terminal attempt is unavailable or ambiguous".into());
        };
        self.retire_bound_executor(
            tab,
            ExecutorSource {
                plan_id,
                task_id,
                source_attempt: (&candidate.attempt).into(),
                allow_incomplete_binding: true,
                unacknowledged: false,
                settled: true,
            },
            reason,
        )?;
        Ok(true)
    }

    fn verify_orphan_binding_still_absent(&self, tab: &Tab) -> Result<OrphanBindingCause, String> {
        let binding = tab.task_binding.as_ref();
        let lookup = match (
            binding.and_then(|binding| binding.plan_id.as_deref()),
            binding.and_then(|binding| binding.task_id.as_deref()),
        ) {
            (Some(plan), Some(task)) => match self.plan_store.executor_source_projection(
                plan,
                task,
                binding
                    .and_then(|binding| binding.attempt_id.as_deref())
                    .unwrap_or_default(),
            ) {
                Ok(_) => BindingLookupOutcome::Present,
                Err(crate::service::plan::PlanError::NotFound) => {
                    BindingLookupOutcome::PlanNotFound
                }
                Err(crate::service::plan::PlanError::TaskNotFound) => {
                    BindingLookupOutcome::TaskNotFound
                }
                Err(error) => BindingLookupOutcome::TransientFailure(error.to_string()),
            },
            (Some(plan), None) => match self.plan_store.plan_team_binding_metadata(plan) {
                Ok(None) => BindingLookupOutcome::PlanNotFound,
                Ok(Some(_)) => BindingLookupOutcome::Present,
                Err(error) => BindingLookupOutcome::TransientFailure(error.to_string()),
            },
            _ => BindingLookupOutcome::Present,
        };
        let live_attempts = self
            .plan_store
            .executor_sources_for_tab_projection(&tab.id)
            .map(|rows| !rows.is_empty())
            .map_err(|error| error.to_string());
        let has_live = match &live_attempts {
            Ok(has_live) => Ok(*has_live),
            Err(error) => Err(error.as_str()),
        };
        match decide_orphan_binding_close(&lookup, has_live) {
            OrphanBindingDecision::OrphanClose(cause) => Ok(cause),
            OrphanBindingDecision::KeepBoundPath => {
                Err("orphan executor binding resolved to a live plan/task during close".into())
            }
            OrphanBindingDecision::RefuseConcurrentReassignment => {
                Err("executor orphan binding conflicts with a live plan/task attempt".into())
            }
            OrphanBindingDecision::RefuseTransientFailure(error) => Err(error),
        }
    }

    fn close_orphan_worker_executor(
        &self,
        tab: &Tab,
        reason: TabCloseReason,
    ) -> Result<bool, String> {
        self.close_orphan_worker_executor_with(tab, reason, |tabs| {
            self.terminate_executor_tabs(tabs, false, true)
        })
    }

    fn close_orphan_worker_executor_with(
        &self,
        tab: &Tab,
        reason: TabCloseReason,
        terminate: impl FnOnce(&[Tab]) -> Result<(), String>,
    ) -> Result<bool, String> {
        let initial_cause = self.verify_orphan_binding_still_absent(tab)?;
        let tabs = closing_tabs(&self.mux.read(), &tab.id);
        let validate = |mux: &MultiplexerState, id: &str, stage: OrphanCloseStage| {
            let current = mux.get_tab(id).ok_or("orphan executor disappeared")?;
            validate_orphan_close_identity(tab, current, stage).map_err(|error| match error {
                OrphanCloseIdentityError::Protected => "Cannot close protected Tab".to_string(),
                OrphanCloseIdentityError::Changed => {
                    "orphan executor identity or assignment changed during close".to_string()
                }
            })?;
            validate_closing_tabs(mux, id, &tabs)
        };
        let confirmed_cause = std::cell::Cell::new(initial_cause);
        self.close_tab_with_teardown(
            &tab.id,
            reason,
            |mux, id| validate(mux, id, OrphanCloseStage::PrePrepare),
            || {
                // Re-confirm under the close reservation before terminating any process.
                confirmed_cause.set(self.verify_orphan_binding_still_absent(tab)?);
                terminate(&tabs)?;
                validate(&self.mux.read(), &tab.id, OrphanCloseStage::PrePrepare)
            },
            |mux, id| {
                validate(mux, id, OrphanCloseStage::CommitAfterLifecycleEnd)?;
                let current = mux.get_tab_mut(id).ok_or("orphan executor disappeared")?;
                release_orphan_binding(current, confirmed_cause.get().as_str());
                Ok(())
            },
        )?;
        Ok(true)
    }

    fn terminate_executor_tabs(
        &self,
        tabs: &[Tab],
        strict_chat_close: bool,
        allow_absent_pty: bool,
    ) -> Result<(), String> {
        for tab in tabs {
            if tab.is_chat_backend() {
                let receipt = if strict_chat_close {
                    self.chatbackend_close_confirmed(&tab.id)?
                } else {
                    self.chatbackend_close_for_tab_close(&tab.id)?
                };
                if receipt.tab_id != tab.id
                    || (strict_chat_close
                        && (tab.agent_session_id.as_deref() != Some(receipt.session_id.as_str())
                            || tab.session_binding_nonce != receipt.binding_nonce))
                {
                    return Err("chat backend retirement receipt identity changed".into());
                }
                log::debug!(
                    "[executor-retirement] tab={} session={} evidence={:?}",
                    receipt.tab_id,
                    receipt.session_id,
                    receipt.evidence
                );
            }
            if let Some(pty_id) = tab.pty_id.as_deref() {
                self.pty_ownership.release_pty(pty_id);
                let reaper = {
                    let mut pty = self.pty.lock();
                    if allow_absent_pty && pty.get_session(pty_id).is_none() {
                        log::debug!(
                            "[executor-retirement] tab={} pty={} already absent during orphan close",
                            tab.id,
                            pty_id
                        );
                        None
                    } else {
                        Some(pty.begin_kill_tree(pty_id)?)
                    }
                };
                if let Some(reaper) = reaper {
                    reaper.wait_for_termination_bounded(Duration::from_secs(5))?;
                }
            }
        }
        Ok(())
    }

    #[cfg(test)]
    fn retire_respawn_executor_with(
        &self,
        draft: &TaskRespawnDraft,
        terminate: impl FnOnce(&[Tab]) -> Result<(), String>,
    ) -> Result<(), String> {
        self.retire_executor_with(draft.into(), TabCloseReason::AgentRunEnded, terminate)
    }

    fn retire_executor_with(
        &self,
        draft: ExecutorSource<'_>,
        reason: TabCloseReason,
        terminate: impl FnOnce(&[Tab]) -> Result<(), String>,
    ) -> Result<(), String> {
        if draft.source_attempt.mesh_peer.is_some() {
            return Err("remote respawn requires peer-owned executor retirement".into());
        }
        let tab_id = draft.source_attempt.executor_tab_id;
        let tabs = {
            let mux = self.mux.read();
            if mux.get_tab(tab_id).is_none()
                && mux.all_tabs().any(|tab| {
                    tab.task_binding.as_ref().is_some_and(|binding| {
                        binding.plan_id.as_deref() == Some(draft.plan_id)
                            && binding.task_id.as_deref() == Some(draft.task_id)
                            && binding.attempt_id.as_deref() == Some(draft.source_attempt.id)
                    })
                })
            {
                return Err("respawn source attempt is claimed by another tab".into());
            }
            mux.get_tab(tab_id)
                .map(|tab| {
                    validate_source(tab, draft)?;
                    Ok::<_, String>(closing_tabs(&mux, tab_id))
                })
                .transpose()?
        };
        let Some(tabs) = tabs else {
            if draft.unacknowledged {
                return Ok(());
            }
            return if self
                .plan_store
                .task_executor_termination_confirmed(
                    draft.plan_id,
                    draft.task_id,
                    draft.source_attempt,
                )
                .map_err(|error| error.to_string())?
            {
                Ok(())
            } else {
                Err("respawn source tab is absent without confirmed executor termination".into())
            };
        };
        let missing_owner = std::cell::Cell::new(None);
        self.close_tab_with_teardown(
            tab_id,
            reason,
            |mux, id| validate_snapshot(mux, id, draft, &tabs),
            || {
                terminate(&tabs)?;
                validate_snapshot(&self.mux.read(), tab_id, draft, &tabs)?;
                missing_owner.set(self.record_executor_termination(
                    draft.plan_id,
                    draft.task_id,
                    draft.source_attempt,
                )?);
                Ok(())
            },
            |mux, id| {
                validate_snapshot(mux, id, draft, &tabs)?;
                if let Some(cause) = missing_owner.get() {
                    let tab = mux
                        .get_tab_mut(id)
                        .ok_or("executor disappeared during close")?;
                    release_orphan_binding(tab, cause);
                }
                Ok(())
            },
        )
        .map_err(|error| format!("respawn executor retirement failed: {error}"))?;
        Ok(())
    }

    fn record_executor_termination(
        &self,
        plan_id: &str,
        task_id: &str,
        source_attempt: ExecutorSourceFields<'_>,
    ) -> Result<Option<&'static str>, String> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_millis() as u64;
        match self.plan_store.record_task_executor_termination(
            plan_id,
            task_id,
            source_attempt,
            now,
        ) {
            Ok(()) => Ok(None),
            Err(crate::service::plan::PlanError::NotFound) => Ok(Some("plan_gone")),
            Err(crate::service::plan::PlanError::TaskNotFound) => Ok(Some("task_gone")),
            Err(error) => Err(format!(
                "executor terminated but termination evidence could not be persisted: {error}"
            )),
        }
    }
}

fn release_orphan_binding(tab: &mut Tab, cause: &str) {
    log::debug!(
        "[executor-retirement] tab={} binding_released=true cause={cause} plan={:?} task={:?}",
        tab.id,
        tab.task_binding
            .as_ref()
            .and_then(|binding| binding.plan_id.as_deref()),
        tab.task_binding
            .as_ref()
            .and_then(|binding| binding.task_id.as_deref())
    );
    tab.task_binding = None;
    tab.worker_id = None;
    tab.restorable_launch.worker_restart = None;
}

fn validate_source(tab: &Tab, draft: ExecutorSource<'_>) -> Result<(), String> {
    if tab.protected || executor_identity_drift(tab, draft).is_some() {
        return Err("respawn source executor identity changed".into());
    }
    Ok(())
}

/// Which identity proof a tab fails for an attempt it claims to execute.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExecutorIdentityDrift {
    Assignment,
    Session,
    LaunchUnreported,
    LaunchRotated,
}

fn executor_identity_drift(tab: &Tab, draft: ExecutorSource<'_>) -> Option<ExecutorIdentityDrift> {
    let source = draft.source_attempt;
    let binding = tab.task_binding.as_ref();
    if tab.id != source.executor_tab_id
        || tab.role != Some(AgentRole::Worker)
        || !binding_field_matches(
            binding.and_then(|binding| binding.plan_id.as_deref()),
            draft.plan_id,
            draft.allow_incomplete_binding,
        )
        || !binding_field_matches(
            binding.and_then(|binding| binding.task_id.as_deref()),
            draft.task_id,
            draft.allow_incomplete_binding,
        )
        || !binding_field_matches(
            binding.and_then(|binding| binding.attempt_id.as_deref()),
            source.id,
            draft.allow_incomplete_binding,
        )
    {
        return Some(ExecutorIdentityDrift::Assignment);
    }
    if draft.settled {
        return None;
    }
    if source
        .session_id
        .is_some_and(|session| tab.agent_session_id.as_deref() != Some(session))
    {
        return Some(ExecutorIdentityDrift::Session);
    }
    source_nonce_drift(tab, source)
}

fn executor_close_refusal(
    tab: &Tab,
    draft: ExecutorSource<'_>,
    task_status: Option<&crate::plan::TaskStatus>,
) -> String {
    let (attempt, task) = (draft.source_attempt.id, draft.task_id);
    if tab.protected {
        return format!("Tab {} is protected; unprotect it before closing", tab.id);
    }
    if draft.settled {
        return format!("Worker Tab {} no longer holds finished attempt {attempt} of task {task}; list the tab again before closing it", tab.id);
    }
    let drift = executor_identity_drift(tab, draft).unwrap_or(ExecutorIdentityDrift::Assignment);
    let cause = match drift {
        ExecutorIdentityDrift::Assignment => "its task binding no longer names that attempt".to_string(),
        ExecutorIdentityDrift::Session => format!(
            "the tab is bound to session {} while the attempt recorded session {}",
            tab.agent_session_id.as_deref().unwrap_or("(none)"),
            draft.source_attempt.session_id.unwrap_or("(none)")
        ),
        ExecutorIdentityDrift::LaunchUnreported => "its current launch has not reported its binding nonce, so the tab cannot be proven to be that attempt's writer".to_string(),
        ExecutorIdentityDrift::LaunchRotated => "its launch binding changed since the attempt recorded it and no same-session restoration links the two".to_string(),
    };
    if task_status == Some(&crate::plan::TaskStatus::InReview) {
        format!("Worker Tab {} holds live attempt {attempt} of task {task}, which is in review, and {cause}; accept, bounce or cancel the task before closing the tab", tab.id)
    } else {
        format!("Worker Tab {} still runs live attempt {attempt} of task {task} and {cause}; settle the task (report, cancel or reassign) before closing the tab", tab.id)
    }
}

fn binding_field_matches(actual: Option<&str>, expected: &str, allow_missing: bool) -> bool {
    actual.map_or(allow_missing, |actual| actual == expected)
}

fn source_nonce_drift<'a>(
    tab: &Tab,
    source: impl Into<ExecutorSourceFields<'a>>,
) -> Option<ExecutorIdentityDrift> {
    let source = source.into();
    let old_nonce = source.session_binding_nonce?;
    let Some(current_nonce) = tab
        .session_binding_nonce
        .as_deref()
        .filter(|current| tab.reported_session_binding_nonce.as_deref() == Some(*current))
    else {
        return Some(ExecutorIdentityDrift::LaunchUnreported);
    };
    if current_nonce == old_nonce {
        return None;
    }
    let restored = source.session_id.is_some_and(|session| {
        source.provider.is_some()
            && source.provider == tab.agent_type.as_deref()
            && tab.agent_session_id.as_deref() == Some(session)
            && crate::service::worker_identity::restore_binding::prove_same_session_restoration(
                &tab.prior_session_binding_nonces,
                old_nonce,
                current_nonce,
                session,
            )
            .is_ok()
    });
    (!restored).then_some(ExecutorIdentityDrift::LaunchRotated)
}

fn closing_tabs(mux: &MultiplexerState, tab_id: &str) -> Vec<Tab> {
    let Some(tab) = mux.get_tab(tab_id) else {
        return Vec::new();
    };
    let mut tabs = vec![tab.clone()];
    for child_id in mux.get_children_ids(tab_id) {
        if let Some(child) = mux.get_tab(&child_id) {
            if child.closes_with_owner()
                || (child.is_utility_shell()
                    && tab.team_id.is_some()
                    && child.team_id == tab.team_id
                    && child.spawned_by_tab_id.as_deref() == Some(tab_id))
            {
                tabs.extend(closing_tabs(mux, &child_id));
            }
        }
    }
    tabs.sort_by(|left, right| left.id.cmp(&right.id));
    tabs
}

fn validate_snapshot(
    mux: &MultiplexerState,
    tab_id: &str,
    draft: ExecutorSource<'_>,
    expected: &[Tab],
) -> Result<(), String> {
    let tab = mux
        .get_tab(tab_id)
        .ok_or("respawn source executor disappeared")?;
    validate_source(tab, draft)?;
    validate_closing_tabs(mux, tab_id, expected)
}

fn validate_closing_tabs(
    mux: &MultiplexerState,
    tab_id: &str,
    expected: &[Tab],
) -> Result<(), String> {
    let current = closing_tabs(mux, tab_id);
    if current.len() != expected.len()
        || current.iter().zip(expected).any(|(current, expected)| {
            current.id != expected.id
                || current.pty_id != expected.pty_id
                || current.agent_type != expected.agent_type
                || current.agent_session_id != expected.agent_session_id
                || current.session_binding_nonce != expected.session_binding_nonce
                || current.task_binding != expected.task_binding
                || current.backing != expected.backing
        })
    {
        return Err("respawn source executor generation changed during retirement".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
