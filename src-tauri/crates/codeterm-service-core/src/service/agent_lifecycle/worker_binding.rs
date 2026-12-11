use crate::multiplexer::types::{Tab, TaskBinding};
use crate::service::agent_runtime::plan_warning::PlanBindingFailure;
use crate::service::plan::{PlanError, RestartAttemptRead, TaskContinuityRead, TaskRestartQuery};
use crate::service::{
    plan::task_attempts::{RuntimeRestartBinding, RuntimeRestartMode},
    ServiceContext,
};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Weak},
};

type Mux = crate::lock_hold::TimedRwLock<crate::multiplexer::state::MultiplexerState>;

#[cfg(any(test, feature = "test-support"))]
struct SwitchBindingCommit(Mutex<Option<Arc<dyn Fn(&ServiceContext) + Send + Sync>>>);

#[derive(Clone)]
pub struct RestartBindingAuthority {
    authorized_binding: TaskBinding,
    owner: Weak<Mux>,
    request: RuntimeRestartBinding,
    pub carried: bool,
    completed_task: Option<TaskContinuityRead>,
    completed_source: Option<CurrentSession>,
    completed_binding: Option<TaskBinding>,
    completed_target: Option<CurrentSession>,
}
impl RestartBindingAuthority {
    pub fn authorized_task_binding(&self) -> &TaskBinding {
        &self.authorized_binding
    }
}
pub static BINDINGS: LazyLock<Mutex<HashMap<(usize, String), RestartBindingAuthority>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
// Keep BINDINGS -> COMPLETED_SESSIONS -> mux -> runtime ordering to prevent lifecycle deadlocks.

#[derive(Clone)]
struct RuntimeGeneration {
    session: Weak<crate::service::agent_runtime::engine::Session>,
    process: Weak<crate::service::agent_runtime::process::Process>,
    epoch: u64,
}

#[derive(Clone)]
pub struct CurrentSession {
    tab_id: String,
    provider: String,
    thread: String,
    nonce: String,
    lifecycle_epoch: Option<u64>,
    pty_id: Option<String>,
    runtime: Option<RuntimeGeneration>,
}

impl CurrentSession {
    pub fn capture(tab: &crate::multiplexer::types::Tab) -> Result<Self, String> {
        let provider = tab
            .agent_type
            .clone()
            .filter(|id| !id.is_empty())
            .ok_or("Completed continuity provider absent")?;
        let thread = tab
            .agent_session_id
            .clone()
            .filter(|id| !id.is_empty())
            .ok_or("Completed continuity session absent")?;
        let nonce = tab
            .session_binding_nonce
            .clone()
            .filter(|id| !id.is_empty())
            .ok_or("Completed continuity nonce absent")?;
        if tab.reported_session_binding_nonce.as_ref() != Some(&nonce) {
            return Err("Completed continuity session unverified".into());
        }
        let runtime = if matches!(
            &tab.backing,
            crate::multiplexer::types::TabBacking::ChatBackend { .. }
        ) {
            let session = crate::service::agent_runtime::engine::for_tab(&tab.id)
                .ok_or("Completed continuity runtime absent")?;
            let context = session.context.lock().clone();
            if session.provider != provider
                || context.tab_id != tab.id
                || context.thread_id.as_ref() != Some(&thread)
                || context.binding_nonce != nonce
            {
                return Err("Completed continuity runtime changed".into());
            }
            let process = session
                .process
                .lock()
                .as_ref()
                .map(Arc::downgrade)
                .ok_or("Completed continuity runtime process absent")?;
            Some(RuntimeGeneration {
                session: Arc::downgrade(&session),
                process,
                epoch: context.epoch,
            })
        } else if matches!(&tab.backing, crate::multiplexer::types::TabBacking::Pty) {
            if tab.pty_id.as_deref().is_none_or(str::is_empty) || tab.lifecycle_epoch.is_none() {
                return Err("completed_continuity_pty_generation_missing: wake or resume this tab into a verified live PTY, then retry the provider handoff".into());
            }
            None
        } else {
            return Err("Completed continuity transport unavailable".into());
        };
        Ok(Self {
            tab_id: tab.id.clone(),
            provider,
            thread,
            nonce,
            lifecycle_epoch: tab.lifecycle_epoch,
            pty_id: tab.pty_id.clone(),
            runtime,
        })
    }

    pub fn matches(&self, tab: &crate::multiplexer::types::Tab) -> bool {
        let Ok(current) = Self::capture(tab) else {
            return false;
        };
        let runtime_matches = match (&self.runtime, &current.runtime) {
            (None, None) => true,
            (Some(expected), Some(actual)) => {
                expected.epoch == actual.epoch
                    && expected
                        .session
                        .upgrade()
                        .zip(actual.session.upgrade())
                        .is_some_and(|(expected, actual)| Arc::ptr_eq(&expected, &actual))
                    && expected
                        .process
                        .upgrade()
                        .zip(actual.process.upgrade())
                        .is_some_and(|(expected, actual)| Arc::ptr_eq(&expected, &actual))
            }
            _ => false,
        };
        self.tab_id == current.tab_id
            && self.provider == current.provider
            && self.thread == current.thread
            && self.nonce == current.nonce
            && self.lifecycle_epoch == current.lifecycle_epoch
            && self.pty_id == current.pty_id
            && runtime_matches
    }
}

#[derive(Clone)]
struct CompletedSession {
    owner: Weak<Mux>,
    plan_id: String,
    task: TaskContinuityRead,
    binding: TaskBinding,
    current: CurrentSession,
}

static COMPLETED_SESSIONS: LazyLock<Mutex<HashMap<(usize, String), CompletedSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn prune_completed_sessions(sessions: &mut HashMap<(usize, String), CompletedSession>) {
    sessions.retain(|(_, tab), proof| {
        proof
            .owner
            .upgrade()
            .is_some_and(|owner| owner.read().get_tab(tab).is_some())
    });
}

pub fn key(svc: &ServiceContext, tab: &str) -> (usize, String) {
    (Arc::as_ptr(&svc.mux) as usize, tab.into())
}

pub fn completed_attempt_matches(
    tab: &crate::multiplexer::types::Tab,
    attempt: &RestartAttemptRead,
    source: &str,
    nonce: &str,
) -> bool {
    !source.is_empty()
        && !nonce.is_empty()
        && tab.agent_type.as_deref() == Some(source)
        && tab.session_binding_nonce.as_deref() == Some(nonce)
        && tab.reported_session_binding_nonce.as_deref() == Some(nonce)
        && attempt.executor_tab_id == tab.id
        && attempt.closed_at.is_some()
        && attempt.retired_at.is_none()
        && attempt.acknowledged_at.is_some()
        && attempt.provider.as_deref() == Some(source)
        && attempt.session_id == tab.agent_session_id
        && attempt
            .session_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        && attempt.session_binding_nonce.as_deref() == Some(nonce)
}

impl ServiceContext {
    #[cfg(any(test, feature = "test-support"))]
    pub fn before_switch_binding_commit_for_test(
        &self,
        callback: Arc<dyn Fn(&ServiceContext) + Send + Sync>,
    ) -> Result<(), String> {
        let slot = self.ext_or_init(|| SwitchBindingCommit(Mutex::new(None)));
        let mut guard = slot.0.lock();
        if guard.is_some() {
            return Err("switch binding fixture already installed".into());
        }
        *guard = Some(callback);
        Ok(())
    }
    #[cfg(any(test, feature = "test-support"))]
    pub fn forget_completed_session_for_test(&self, tab_id: &str) {
        COMPLETED_SESSIONS.lock().remove(&key(self, tab_id));
    }

    pub fn validate_completed_restart_binding(
        &self,
        tab_id: &str,
        authority: Option<&RestartBindingAuthority>,
    ) -> Result<(), String> {
        if authority.is_some_and(|authority| authority.completed_task.is_some()) {
            self.validate_provider_switch_binding(tab_id, authority)?;
        }
        Ok(())
    }

    fn completed_task_continuity_matches(
        &self,
        expected: &TaskContinuityRead,
    ) -> Result<bool, PlanError> {
        match self
            .plan_store
            .task_continuity_projection(&expected.task_id)
        {
            Ok(current) => Ok(current == *expected),
            Err(PlanError::TaskNotFound) => Ok(false),
            Err(error) => Err(error),
        }
    }

    fn retained_completed_session_matches(
        &self,
        tab_id: &str,
        thread: &str,
        nonce: &str,
    ) -> Result<bool, PlanBindingFailure> {
        let proof = {
            let mut sessions = COMPLETED_SESSIONS.lock();
            prune_completed_sessions(&mut sessions);
            sessions.get(&key(self, tab_id)).cloned()
        };
        let Some(proof) = proof else {
            return Ok(false);
        };
        let tab = self.mux.read().get_tab(tab_id).cloned();
        if tab
            .as_ref()
            .is_none_or(|tab| tab.task_binding.as_ref() != Some(&proof.binding))
        {
            COMPLETED_SESSIONS.lock().remove(&key(self, tab_id));
            return Ok(false);
        }
        let tab = tab.ok_or("Completed continuity tab disappeared")?;
        let exact = proof
            .owner
            .upgrade()
            .is_some_and(|owner| Arc::ptr_eq(&owner, &self.mux))
            && proof.current.thread == thread
            && proof.current.nonce == nonce
            && proof.current.matches(&tab)
            && proof.task.plan_id == proof.plan_id
            && self
                .completed_task_continuity_matches(&proof.task)
                .map_err(PlanBindingFailure::from_plan_error)?
            && self
                .plan_store
                .runtime_unclosed_attempt_bindings_projection(tab_id)
                .map_err(PlanBindingFailure::from_plan_error)?
                .is_empty();
        if !exact {
            return Err("Completed current-session continuity changed".into());
        }
        Ok(true)
    }

    pub fn validate_provider_switch_binding(
        &self,
        tab_id: &str,
        authority: Option<&RestartBindingAuthority>,
    ) -> Result<(), String> {
        let Some(authority) = authority else {
            let bound =
                self.mux.read().get_tab(tab_id).is_none_or(|tab| {
                    super::restart_carries_task_attempt(tab.task_binding.as_ref())
                });
            if bound
                || !self
                    .plan_store
                    .runtime_unclosed_attempt_bindings_projection(tab_id)
                    .map_err(|error| error.to_string())?
                    .is_empty()
            {
                return Err("provider_switch_binding_refused: source task binding changed".into());
            }
            return Ok(());
        };
        let request = &authority.request;
        if request.executor_tab_id != tab_id
            || !authority
                .owner
                .upgrade()
                .is_some_and(|owner| Arc::ptr_eq(&owner, &self.mux))
        {
            return Err("provider_switch_binding_refused: source owner changed".into());
        }
        let tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("provider_switch_binding_refused: tab disappeared")?;
        let exact = tab.agent_type.as_deref() == Some(request.provider.as_str())
            && tab.agent_session_id.as_deref() == Some(request.old_thread.as_str())
            && tab.session_binding_nonce.as_deref() == Some(request.old_nonce.as_str())
            && tab.reported_session_binding_nonce.as_deref() == Some(request.old_nonce.as_str())
            && tab.task_binding.as_ref().is_some_and(|binding| {
                binding.plan_id.as_ref() == Some(&request.plan_id)
                    && binding.task_id.as_ref() == Some(&request.task_id)
                    && binding.attempt_id.as_ref() == Some(&request.attempt_id)
            });
        let unchanged = if let Some(completed) = &authority.completed_task {
            completed.plan_id == request.plan_id
                && self
                    .completed_task_continuity_matches(completed)
                    .map_err(|error| error.to_string())?
                && authority
                    .completed_source
                    .as_ref()
                    .is_some_and(|source| source.matches(&tab))
                && tab.task_binding == authority.completed_binding
                && self
                    .plan_store
                    .runtime_unclosed_attempt_bindings_projection(tab_id)
                    .map_err(|error| error.to_string())?
                    .is_empty()
        } else {
            let detail = self
                .plan_store
                .task_restart_authority_projection(&TaskRestartQuery {
                    task_ref: &request.task_id,
                    attempt_id: &request.attempt_id,
                    executor_tab_id: tab_id,
                    provider: &request.provider,
                    session_id: Some(&request.old_thread),
                    nonce: &request.old_nonce,
                })
                .map_err(|error| format!("provider_switch_binding_refused: {error}"))?;
            detail.plan_id == request.plan_id
                && detail.assigned_tab_id.as_deref() == Some(tab_id)
                && detail.owner_epoch == request.owner_epoch
                && detail.owner_tab_id.as_deref() == Some(tab_id)
                && detail.owner_session_id.as_deref() == Some(request.old_thread.as_str())
                && self
                    .plan_store
                    .open_attempt_task_for_effort_for_tab(
                        tab_id,
                        &request.old_thread,
                        &request.old_nonce,
                    )
                    .map_err(|error| format!("provider_switch_binding_refused: {error}"))?
                    == Some((
                        request.plan_id.clone(),
                        request.task_id.clone(),
                        request.attempt_id.clone(),
                    ))
                && detail.provider_attempts > 0
        };
        if !exact || !unchanged {
            return Err("provider_switch_binding_refused: source task binding changed".into());
        }
        Ok(())
    }

    pub fn authorize_provider_switch_binding(
        &self,
        tab_id: &str,
        source: &str,
        target: &str,
        nonce: &str,
    ) -> Result<Option<RestartBindingAuthority>, String> {
        self.authorize_provider_switch_binding_inner(tab_id, source, target, nonce, None)
    }

    pub(crate) fn authorize_provider_switch_binding_inner(
        &self,
        tab_id: &str,
        source: &str,
        target: &str,
        nonce: &str,
        admitted: Option<&crate::service::messenger::switch_handoff::SwitchSourceAuthority>,
    ) -> Result<Option<RestartBindingAuthority>, String> {
        if let Some(authority) = self.completed_restart_binding(
            tab_id,
            source,
            Some(target),
            nonce,
            RuntimeRestartMode::ProviderSwitch,
        )? {
            if admitted.is_some_and(|source| {
                source.snapshot().task_binding.as_ref() != Some(authority.authorized_task_binding())
            }) {
                return Err(
                    "provider_switch_superseded: completed source task binding changed".into(),
                );
            }
            return Ok(Some(authority));
        }
        let Some(restored) =
            self.restore_provider_switch_task_binding(tab_id, source, nonce, admitted)?
        else {
            return Ok(None);
        };
        let authorized = if let Some(admitted) = admitted {
            let mut expected = admitted.snapshot().clone();
            expected.task_binding = Some(restored.clone());
            if !self.mux.read().get_tab(tab_id).is_some_and(|current| {
                crate::service::messenger::switch_handoff::same_binding(&expected, current)
            }) {
                return Err(
                    "provider_switch_superseded: source changed after authorized task restoration"
                        .into(),
                );
            }
            self.authorize_runtime_restart_snapshot(
                tab_id,
                source,
                nonce,
                RuntimeRestartMode::ProviderSwitch,
                expected,
            )
        } else {
            self.try_authorize_runtime_restart_binding(
                tab_id,
                source,
                nonce,
                RuntimeRestartMode::ProviderSwitch,
            )
        };
        let mut authority = authorized
            .map_err(|failure| format!("provider_switch_binding_refused: {}", failure.reason))?
            .ok_or("provider_switch_binding_refused: task attempt cannot be carried")?;
        authority.request.target_provider = Some(target.into());
        Ok(Some(authority))
    }

    fn completed_restart_binding(
        &self,
        tab_id: &str,
        source: &str,
        target: Option<&str>,
        nonce: &str,
        mode: RuntimeRestartMode,
    ) -> Result<Option<RestartBindingAuthority>, String> {
        let tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("provider_switch_binding_refused: tab not found")?;
        let retained = {
            let mut sessions = COMPLETED_SESSIONS.lock();
            prune_completed_sessions(&mut sessions);
            sessions.get(&key(self, tab_id)).cloned()
        };
        if let Some(retained) = &retained {
            if tab.task_binding.as_ref() != Some(&retained.binding)
                || !retained.current.matches(&tab)
                || !retained
                    .owner
                    .upgrade()
                    .is_some_and(|owner| Arc::ptr_eq(&owner, &self.mux))
            {
                return Err(
                    "provider_switch_binding_refused: completed current-session proof changed"
                        .into(),
                );
            }
        }
        let Some(binding) = tab.task_binding.as_ref() else {
            return Ok(None);
        };
        let (Some(plan), Some(task), Some(attempt)) =
            (&binding.plan_id, &binding.task_id, &binding.attempt_id)
        else {
            return Ok(None);
        };
        let completed = match self
            .plan_store
            .task_completed_restart_projection(&TaskRestartQuery {
                task_ref: task,
                attempt_id: attempt,
                executor_tab_id: tab_id,
                provider: source,
                session_id: tab.agent_session_id.as_deref(),
                nonce,
            }) {
            Ok(Some(read)) => read,
            Ok(None) if retained.is_none() => return Ok(None),
            Ok(None) => {
                return Err(
                    "provider_switch_binding_refused: completed task history changed".into(),
                )
            }
            Err(PlanError::TaskNotFound) if retained.is_none() => return Ok(None),
            Err(PlanError::TaskNotFound) => {
                return Err(
                    "provider_switch_binding_refused: completed task history disappeared".into(),
                )
            }
            Err(error) => return Err(format!("provider_switch_binding_refused: {error}")),
        };
        let continuity = completed.continuity();
        let detail = completed.authority;
        if retained.as_ref().is_some_and(|retained| {
            retained.plan_id != detail.plan_id || retained.task != continuity
        }) {
            return Err("provider_switch_binding_refused: completed task history changed".into());
        }
        if detail.status != crate::plan::TaskStatus::Done {
            return Ok(None);
        }
        if !matches!(
            mode,
            RuntimeRestartMode::ProviderSwitch | RuntimeRestartMode::Resume
        ) {
            return Err("provider_switch_binding_refused: completed history only permits provider handoff or same-session resume".into());
        }
        let valid = detail
            .attempt
            .as_ref()
            .filter(|_| detail.attempt_id_count == 1)
            .is_some_and(|old| {
                completed_attempt_matches(&tab, old, source, nonce)
                    && old.owner_epoch == detail.owner_epoch
            });
        if (retained.is_none() && (!valid || detail.owner_session_id != tab.agent_session_id))
            || detail.plan_id != *plan
            || tab.agent_type.as_deref() != Some(source)
            || tab.session_binding_nonce.as_deref() != Some(nonce)
            || detail.attempt_id_count != 1
            || (retained.is_none() && detail.completed_source_attempts != 1)
            || detail.assigned_tab_id.is_some()
            || detail.owner_epoch == 0
            || detail.owner_tab_id.as_deref() != Some(tab_id)
            || detail.unclosed_attempts > 0
            || !self
                .plan_store
                .runtime_unclosed_attempt_bindings_projection(tab_id)
                .map_err(|error| error.to_string())?
                .is_empty()
        {
            return Err(
                "provider_switch_binding_refused: completed task history is not exact".into(),
            );
        }
        let current = CurrentSession::capture(&tab)
            .map_err(|reason| format!("provider_switch_binding_refused: {reason}"))?;
        Ok(Some(RestartBindingAuthority {
            authorized_binding: binding.clone(),
            owner: Arc::downgrade(&self.mux),
            request: RuntimeRestartBinding {
                plan_id: plan.clone(),
                task_id: task.clone(),
                attempt_id: attempt.clone(),
                executor_tab_id: tab_id.into(),
                provider: source.into(),
                target_provider: target.map(str::to_owned),
                old_thread: tab.agent_session_id.unwrap_or_default(),
                old_nonce: nonce.into(),
                new_thread: String::new(),
                new_nonce: String::new(),
                owner_epoch: detail.owner_epoch,
                mode,
            },
            carried: false,
            completed_task: Some(continuity),
            completed_source: Some(current),
            completed_binding: Some(binding.clone()),
            completed_target: None,
        }))
    }

    fn restore_provider_switch_task_binding(
        &self,
        tab_id: &str,
        source: &str,
        nonce: &str,
        admitted: Option<&crate::service::messenger::switch_handoff::SwitchSourceAuthority>,
    ) -> Result<Option<TaskBinding>, String> {
        let tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("provider_switch_binding_refused: tab not found")?;
        if admitted.is_some_and(|source| !source.matches(&tab)) {
            return Err(
                "provider_switch_superseded: source changed before task restoration".into(),
            );
        }
        let live_attempts = self
            .plan_store
            .runtime_current_attempt_bindings_projection(tab_id)
            .map_err(|error| format!("provider_switch_binding_refused: {error}"))?;
        let task_binding_present = tab.task_binding.as_ref().is_some_and(|binding| {
            binding.plan_id.is_some() || binding.task_id.is_some() || binding.attempt_id.is_some()
        });
        if live_attempts.is_empty() && !task_binding_present {
            return Ok(None);
        }
        if tab.agent_type.as_deref() != Some(source)
            || tab.session_binding_nonce.as_deref() != Some(nonce)
        {
            return Err("provider_switch_binding_refused: source session changed".into());
        }
        let current = match tab.agent_session_id.as_deref() {
            Some(session_id) => self
                .plan_store
                .open_attempt_task_for_effort_for_tab(tab_id, session_id, nonce)
                .map_err(|error| format!("provider_switch_binding_refused: {error}"))?,
            None => None,
        };
        let Some((plan_id, task_id, attempt_id)) = current else {
            return Err(
                "provider_switch_binding_refused: no unique open task attempt matches this session and binding nonce".into(),
            );
        };
        if tab.agent_session_id.is_none()
            || tab.reported_session_binding_nonce.as_deref() != Some(nonce)
            || live_attempts.len() != 1
            || live_attempts[0].plan_id != plan_id
            || live_attempts[0].task_id != task_id
            || live_attempts[0].attempt_id != attempt_id
        {
            return Err(
                "provider_switch_binding_refused: current task attempt is ambiguous or unverified"
                    .into(),
            );
        }
        let prior = tab.task_binding.clone().unwrap_or_default();
        let detail = self
            .plan_store
            .task_restart_authority_projection(&TaskRestartQuery {
                task_ref: &task_id,
                attempt_id: &attempt_id,
                executor_tab_id: tab_id,
                provider: source,
                session_id: tab.agent_session_id.as_deref(),
                nonce,
            })
            .map_err(|error| format!("provider_switch_binding_refused: {error}"))?;
        if detail.attempt_id_count != 1
            || detail
                .attempt
                .as_ref()
                .is_none_or(|attempt| attempt.provider.as_deref() != Some(source))
            || detail.assigned_tab_id.as_deref() != Some(tab_id)
            || detail.owner_epoch == 0
            || detail.owner_tab_id.as_deref() != Some(tab_id)
            || detail.owner_session_id != tab.agent_session_id
            || detail.other_open_attempts > 0
        {
            return Err("provider_switch_binding_refused: source task owner changed".into());
        }
        if prior
            .plan_id
            .as_deref()
            .is_some_and(|bound| bound != plan_id)
            || prior
                .task_id
                .as_deref()
                .is_some_and(|bound| bound != task_id)
            || prior
                .attempt_id
                .as_deref()
                .is_some_and(|bound| bound != attempt_id)
        {
            return Err(
                "provider_switch_binding_refused: tab task binding conflicts with its attempt"
                    .into(),
            );
        }
        let bound_at = if prior.bound_at == 0 {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis() as u64)
                .unwrap_or_default()
        } else {
            prior.bound_at
        };
        let restored = TaskBinding {
            plan_id: Some(plan_id),
            task_id: Some(task_id),
            attempt_id: Some(attempt_id),
            spawn_handle: prior.spawn_handle,
            bound_at,
        };
        if tab.task_binding.as_ref() != Some(&restored) {
            #[cfg(any(test, feature = "test-support"))]
            if let Some(boundary) = self.try_ext::<SwitchBindingCommit>() {
                let callback = boundary.0.lock().take();
                if let Some(callback) = callback {
                    callback(self);
                }
            }
            let mut mux = self.mux.write();
            let current = mux
                .get_tab_mut(tab_id)
                .ok_or("provider_switch_binding_refused: tab disappeared")?;
            if admitted.is_some_and(|admitted| !admitted.matches(current))
                || current.agent_type != tab.agent_type
                || current.agent_session_id != tab.agent_session_id
                || current.session_binding_nonce != tab.session_binding_nonce
                || current.reported_session_binding_nonce != tab.reported_session_binding_nonce
                || current.task_binding != tab.task_binding
            {
                return Err("provider_switch_binding_refused: source task binding changed".into());
            }
            current.task_binding = Some(restored.clone());
        }
        Ok(Some(restored))
    }

    pub fn authorize_runtime_restart_binding(
        &self,
        tab_id: &str,
        provider: &str,
        nonce: &str,
        fresh: bool,
    ) -> Result<Option<RestartBindingAuthority>, String> {
        self.authorize_restart_binding_mode(
            tab_id,
            provider,
            nonce,
            if fresh {
                RuntimeRestartMode::AuthorizedFresh
            } else {
                RuntimeRestartMode::Resume
            },
        )
    }

    pub fn authorize_model_switch_restart_binding(
        &self,
        tab_id: &str,
        provider: &str,
        nonce: &str,
    ) -> Result<Option<RestartBindingAuthority>, String> {
        self.authorize_restart_binding_mode(
            tab_id,
            provider,
            nonce,
            RuntimeRestartMode::ModelSwitch,
        )
    }

    pub fn authorize_restart_binding_mode(
        &self,
        tab_id: &str,
        provider: &str,
        nonce: &str,
        mode: RuntimeRestartMode,
    ) -> Result<Option<RestartBindingAuthority>, String> {
        if let Some(history) =
            self.completed_restart_binding(tab_id, provider, None, nonce, mode)?
        {
            return Ok(Some(history));
        }
        match self.try_authorize_runtime_restart_binding(tab_id, provider, nonce, mode) {
            Ok(authority) => Ok(authority),
            Err(reason) => {
                self.warn_runtime_plan_binding(
                    tab_id,
                    crate::service::agent_runtime::plan_warning::PlanBindingWarningStage::RestartAuthorization,
                    &reason,
                );
                Ok(None)
            }
        }
    }

    pub fn try_authorize_runtime_restart_binding(
        &self,
        tab_id: &str,
        provider: &str,
        nonce: &str,
        mode: RuntimeRestartMode,
    ) -> Result<Option<RestartBindingAuthority>, PlanBindingFailure> {
        let mut tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("Runtime tab disappeared")?;
        if tab.agent_type.as_deref() != Some(provider)
            || tab.session_binding_nonce.as_deref() != Some(nonce)
        {
            return Err("Runtime restart binding changed".into());
        }
        self.restore_restart_attempt_binding(tab_id)?;
        tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("Runtime tab disappeared")?;
        if tab.agent_type.as_deref() != Some(provider)
            || tab.session_binding_nonce.as_deref() != Some(nonce)
        {
            return Err("Runtime restart binding changed".into());
        }
        self.authorize_runtime_restart_snapshot(tab_id, provider, nonce, mode, tab)
    }

    fn authorize_runtime_restart_snapshot(
        &self,
        tab_id: &str,
        provider: &str,
        nonce: &str,
        mode: RuntimeRestartMode,
        tab: Tab,
    ) -> Result<Option<RestartBindingAuthority>, PlanBindingFailure> {
        let Some(binding) = tab.task_binding else {
            return Ok(None);
        };
        if binding.plan_id.is_none() && binding.task_id.is_none() && binding.attempt_id.is_none() {
            return Ok(None);
        }
        let authorized_binding = binding.clone();
        let (Some(plan), Some(task), Some(attempt)) =
            (binding.plan_id, binding.task_id, binding.attempt_id)
        else {
            return Err("Runtime restart task binding incomplete".into());
        };
        let thread = tab
            .agent_session_id
            .ok_or("Runtime restart thread absent")?;
        let detail = self
            .plan_store
            .task_restart_authority_projection(&TaskRestartQuery {
                task_ref: &task,
                attempt_id: &attempt,
                executor_tab_id: tab_id,
                provider,
                session_id: Some(&thread),
                nonce,
            })
            .map_err(PlanBindingFailure::from_plan_error)?;
        let old = detail
            .attempt
            .as_ref()
            .ok_or("Runtime restart attempt changed")?;
        if detail.plan_id != plan
            || old.retired_at.is_some()
            || (matches!(
                mode,
                RuntimeRestartMode::AuthorizedFresh | RuntimeRestartMode::ProviderSwitch
            ) && old.closed_at.is_some())
            || old.session_id.as_deref() != Some(thread.as_str())
            || old.session_binding_nonce.as_deref() != Some(nonce)
            || old.provider.as_deref() != Some(provider)
        {
            return Err("Runtime restart previous task binding changed".into());
        }
        Ok(Some(RestartBindingAuthority {
            authorized_binding,
            owner: Arc::downgrade(&self.mux),
            request: RuntimeRestartBinding {
                plan_id: plan,
                task_id: task,
                attempt_id: attempt,
                executor_tab_id: tab_id.into(),
                provider: provider.into(),
                target_provider: None,
                old_thread: thread,
                old_nonce: nonce.into(),
                new_thread: String::new(),
                new_nonce: String::new(),
                owner_epoch: detail.owner_epoch,
                mode,
            },
            carried: false,
            completed_task: None,
            completed_source: None,
            completed_binding: None,
            completed_target: None,
        }))
    }

    pub fn stage_runtime_restart_binding(
        &self,
        tab_id: &str,
        authority: Option<RestartBindingAuthority>,
    ) {
        let mut bindings = BINDINGS.lock();
        bindings.retain(|_, entry| entry.owner.strong_count() > 0);
        if let Some(authority) = authority {
            bindings.insert(key(self, tab_id), authority);
        } else {
            bindings.remove(&key(self, tab_id));
        }
    }

    pub fn restart_carries_worker_interruption(&self, tab_id: &str) -> bool {
        let authority = BINDINGS.lock().get(&key(self, tab_id)).cloned();
        authority.is_some_and(|authority| {
            authority.completed_task.is_none()
                && self
                    .ext::<super::RestartTracker>()
                    .lock()
                    .in_progress
                    .contains(tab_id)
                && authority
                    .owner
                    .upgrade()
                    .is_some_and(|owner| Arc::ptr_eq(&owner, &self.mux))
        })
    }

    pub fn clear_runtime_restart_binding(&self, tab_id: &str) {
        BINDINGS.lock().remove(&key(self, tab_id));
    }

    pub fn carry_authorized_runtime_restart_binding(
        &self,
        tab_id: &str,
        thread: &str,
        nonce: &str,
    ) -> Result<bool, PlanBindingFailure> {
        self.try_carry_authorized_runtime_restart_binding(tab_id, thread, nonce)
            .inspect_err(|_| self.clear_runtime_restart_binding(tab_id))
    }

    fn try_carry_authorized_runtime_restart_binding(
        &self,
        tab_id: &str,
        thread: &str,
        nonce: &str,
    ) -> Result<bool, PlanBindingFailure> {
        let mut bindings = BINDINGS.lock();
        let Some(authority) = bindings.get(&key(self, tab_id)).cloned() else {
            drop(bindings);
            return self.retained_completed_session_matches(tab_id, thread, nonce);
        };
        if !authority
            .owner
            .upgrade()
            .is_some_and(|owner| Arc::ptr_eq(&owner, &self.mux))
        {
            return Err("Runtime restart authorization changed".into());
        }
        let request = &authority.request;
        let exact = self.mux.read().get_tab(tab_id).is_some_and(|tab| {
            tab.agent_type.as_deref()
                == Some(
                    request
                        .target_provider
                        .as_deref()
                        .unwrap_or(&request.provider),
                )
                && tab.agent_session_id.as_deref() == Some(thread)
                && tab.session_binding_nonce.as_deref() == Some(nonce)
                && tab.reported_session_binding_nonce.as_deref() == Some(nonce)
                && tab.task_binding.as_ref().is_some_and(|binding| {
                    binding.plan_id.as_deref() == Some(request.plan_id.as_str())
                        && binding.task_id.as_deref() == Some(request.task_id.as_str())
                        && binding.attempt_id.as_deref() == Some(request.attempt_id.as_str())
                })
        });
        if !exact {
            return Err("Runtime restart loaded task binding changed".into());
        }
        if let Some(completed) = &authority.completed_task {
            if thread.is_empty() || nonce.is_empty() || nonce == request.old_nonce {
                return Err("Completed provider switch target is unverified".into());
            }
            if completed.plan_id != request.plan_id
                || !self
                    .completed_task_continuity_matches(completed)
                    .map_err(PlanBindingFailure::from_plan_error)?
                || !self
                    .plan_store
                    .runtime_unclosed_attempt_bindings_projection(tab_id)
                    .map_err(PlanBindingFailure::from_plan_error)?
                    .is_empty()
            {
                return Err("Completed provider switch history changed".into());
            }
            if authority.carried && (request.new_thread != thread || request.new_nonce != nonce) {
                return Err("Completed provider switch target changed".into());
            }
            if request.mode == RuntimeRestartMode::Resume && thread != request.old_thread {
                return Err("Completed resume changed the current session".into());
            }
            let tab = self
                .mux
                .read()
                .get_tab(tab_id)
                .cloned()
                .ok_or("Completed continuity tab disappeared")?;
            if tab.task_binding != authority.completed_binding
                || (authority.carried
                    && !authority
                        .completed_target
                        .as_ref()
                        .is_some_and(|target| target.matches(&tab)))
            {
                return Err("Completed continuity generation or binding changed".into());
            }
            let current = CurrentSession::capture(&tab).map_err(PlanBindingFailure::from)?;
            let binding = authority
                .completed_binding
                .clone()
                .ok_or("Completed continuity historical binding absent")?;
            let mut sessions = COMPLETED_SESSIONS.lock();
            prune_completed_sessions(&mut sessions);
            sessions.insert(
                key(self, tab_id),
                CompletedSession {
                    owner: authority.owner.clone(),
                    plan_id: request.plan_id.clone(),
                    task: completed.clone(),
                    binding,
                    current: current.clone(),
                },
            );
            drop(sessions);
            let stored = bindings
                .get_mut(&key(self, tab_id))
                .ok_or("Completed provider switch continuity disappeared")?;
            stored.request.new_thread = thread.into();
            stored.request.new_nonce = nonce.into();
            stored.carried = true;
            stored.completed_target = Some(current);
            return Ok(true);
        }
        if authority.carried {
            if request.new_thread == thread
                && request.new_nonce == nonce
                && self
                    .runtime_restart_attempt_matches(request)
                    .map_err(PlanBindingFailure::from_plan_error)?
            {
                return Ok(true);
            }
            return Err("Runtime restart authorization changed".into());
        }
        let mut request = request.clone();
        request.new_thread = thread.into();
        request.new_nonce = nonce.into();
        self.plan_store
            .rebind_runtime_restart(
                request.clone(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_millis() as u64)
                    .unwrap_or_default(),
            )
            .map_err(PlanBindingFailure::from_plan_error)?;
        let Some(stored) = bindings.get_mut(&key(self, tab_id)) else {
            return Err("Runtime restart authorization changed".into());
        };
        stored.request = request.clone();
        stored.carried = true;
        drop(bindings);
        self.persist_current_attempt_session_model(tab_id);
        let tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("Restart tab disappeared while recording its effort")?;
        self.plan_store
            .update_dispatched_attempt_reasoning_effort(
                &request.plan_id,
                &request.task_id,
                tab_id,
                &request.attempt_id,
                tab.reasoning_effort_identity.resolved.clone(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_millis() as u64)
                    .unwrap_or_default(),
            )
            .map_err(PlanBindingFailure::from_plan_error)?;
        self.record_session_reasoning_effort(
            tab_id,
            tab.agent_type.as_deref().unwrap_or_default(),
            thread,
            Some(nonce),
            tab.reasoning_effort_identity.actual,
        );
        Ok(true)
    }

    pub fn finalize_authorized_runtime_restart_binding(
        &self,
        tab_id: &str,
        thread: &str,
        nonce: &str,
    ) -> Result<bool, PlanBindingFailure> {
        if !self.carry_authorized_runtime_restart_binding(tab_id, thread, nonce)? {
            return Ok(false);
        }
        let binding_key = key(self, tab_id);
        let mut bindings = BINDINGS.lock();
        let Some(authority) = bindings.get(&binding_key) else {
            return Ok(false);
        };
        if !authority.carried
            || authority.request.new_thread != thread
            || authority.request.new_nonce != nonce
        {
            return Err("Runtime restart authorization changed".into());
        }
        bindings.remove(&binding_key);
        Ok(true)
    }

    fn runtime_restart_attempt_matches(
        &self,
        request: &RuntimeRestartBinding,
    ) -> Result<bool, PlanError> {
        let detail = match self
            .plan_store
            .task_restart_authority_projection(&TaskRestartQuery {
                task_ref: &request.task_id,
                attempt_id: &request.attempt_id,
                executor_tab_id: &request.executor_tab_id,
                provider: request
                    .target_provider
                    .as_deref()
                    .unwrap_or(&request.provider),
                session_id: Some(&request.new_thread),
                nonce: &request.new_nonce,
            }) {
            Ok(read) => read,
            Err(PlanError::TaskNotFound) => return Ok(false),
            Err(error) => return Err(error),
        };
        Ok(detail.plan_id == request.plan_id
            && detail.assigned_tab_id.as_deref() == Some(request.executor_tab_id.as_str())
            && detail.owner_epoch == request.owner_epoch
            && detail.owner_tab_id.as_deref() == Some(request.executor_tab_id.as_str())
            && detail.owner_session_id.as_deref() == Some(request.new_thread.as_str())
            && detail.runtime_attempts > 0)
    }
}
