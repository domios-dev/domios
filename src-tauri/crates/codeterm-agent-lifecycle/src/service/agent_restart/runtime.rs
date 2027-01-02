use crate::prelude::*;
use crate::service::MuxEmitCause;
#[cfg(test)]
mod worker_binding {
    use crate::service::agent_lifecycle::worker_binding::*;
    use crate::service::plan::task_attempts::RuntimeRestartMode;

    mod tests;
}

use super::{AgentRestartError, RestartAttemptError, RestartOutcome, TabRestartSnapshot};
use crate::multiplexer::types::TabBacking;
use crate::service::{agent_runtime, ServiceContext};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum RestartRoute {
    Runtime,
    Pty,
}

pub(super) fn restart_route(runtime_declared: bool, backing: &TabBacking) -> RestartRoute {
    if runtime_declared && matches!(backing, TabBacking::ChatBackend { .. }) {
        RestartRoute::Runtime
    } else {
        RestartRoute::Pty
    }
}

pub trait RuntimeRestartExt {
    fn require_restart_provider_handoff(
        &self,
        source: &str,
        target: &str,
    ) -> Result<(), AgentRestartError>;
    fn restart_runtime_agent(
        &self,
        tab_id: &str,
        force: bool,
        fresh: bool,
        retry_refused_start: bool,
    ) -> Result<RestartOutcome, RestartAttemptError>;
    fn restart_runtime_agent_with_selection(
        &self,
        tab_id: &str,
        force: bool,
        fresh: bool,
        retry_refused_start: bool,
        selection: Option<agent_runtime::restart::RestartSelection<'_>>,
    ) -> Result<RestartOutcome, RestartAttemptError>;
    fn restart_runtime_agent_with_account(
        &self,
        tab_id: &str,
        force: bool,
        fresh: bool,
        retry_refused_start: bool,
        account: Option<&crate::service::agent_lifecycle::AccountRestartTarget>,
    ) -> Result<RestartOutcome, RestartAttemptError>;
    /// `/clear`: the tab starts a fresh conversation and the old one stays in its history.
    fn clear_conversation(&self, tab_id: &str, thread: Option<&str>) -> Result<(), String>;
}

impl RuntimeRestartExt for ServiceContext {
    fn require_restart_provider_handoff(
        &self,
        source: &str,
        target: &str,
    ) -> Result<(), AgentRestartError> {
        if source != target
            && (agent_runtime::engine::requested(self, source)
                || agent_runtime::engine::requested(self, target))
        {
            return Err(AgentRestartError::RuntimeProviderHandoffUnsupported);
        }
        Ok(())
    }

    fn restart_runtime_agent(
        &self,
        tab_id: &str,
        force: bool,
        fresh: bool,
        retry_refused_start: bool,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        self.restart_runtime_agent_with_account(tab_id, force, fresh, retry_refused_start, None)
    }

    fn restart_runtime_agent_with_account(
        &self,
        tab_id: &str,
        force: bool,
        fresh: bool,
        retry_refused_start: bool,
        account: Option<&crate::service::agent_lifecycle::AccountRestartTarget>,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        self.restart_runtime_agent_with_selection(
            tab_id,
            force,
            fresh,
            retry_refused_start,
            account.map(agent_runtime::restart::RestartSelection::Account),
        )
    }

    fn restart_runtime_agent_with_selection(
        &self,
        tab_id: &str,
        force: bool,
        fresh: bool,
        retry_refused_start: bool,
        selection: Option<agent_runtime::restart::RestartSelection<'_>>,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        let account = match &selection {
            Some(agent_runtime::restart::RestartSelection::Account(account)) => Some(*account),
            _ => None,
        };
        if account.is_some() && (fresh || retry_refused_start) {
            return Err(AgentRestartError::BadRequest(
                "Account restart requires a same-session restart".into(),
            )
            .into());
        }
        if let Some(refusal) = self.tab_write_lock(tab_id) {
            return Err(AgentRestartError::BadRequest(refusal.to_string()).into());
        }
        // `/clear` has its own check, made once under the session gate.
        let clear = matches!(
            selection,
            Some(agent_runtime::restart::RestartSelection::Clear(_))
        );
        if !clear {
            self.require_background_work_safe(tab_id, force)?;
            if force {
                crate::service::background_work::force_notice(
                    self,
                    tab_id,
                    &crate::service::background_work::running(self, tab_id),
                );
            }
        }
        let login_cleanup = crate::async_runtime::block_on(
            agent_runtime::engine::retry_login_retirement(self, tab_id),
        )
        .map_err(AgentRestartError::BadRequest)?;
        let tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {tab_id} not found")))?;
        let provider = tab
            .agent_type
            .clone()
            .ok_or_else(|| AgentRestartError::BadRequest("Runtime provider absent".into()))?;
        if restart_route(
            agent_runtime::engine::requested(self, &provider),
            &tab.backing,
        ) != RestartRoute::Runtime
        {
            return Err(AgentRestartError::BadRequest("Runtime backing changed".into()).into());
        }
        let unbound_login = login_cleanup && tab.agent_session_id.as_deref().is_none_or(str::is_empty)
            || agent_runtime::engine::for_tab(tab_id).is_some_and(|session| {
            agent_runtime::engine::validate_binding(self, &session).is_ok()
                && matches!(session.state.lock().phase, agent_runtime::model::RuntimePhase::LoginPending)
                && session.state.lock().thread_id.is_none()
                && session.context.lock().thread_id.is_none()
                && tab.reported_session_binding_nonce.is_none()
                && !tab.restored_from_snapshot
                && matches!(&tab.backing, TabBacking::ChatBackend {session_id, ..} if session_id.is_empty())
        });
        if !fresh && !unbound_login && tab.agent_session_id.as_deref().is_none_or(str::is_empty) {
            return Err(AgentRestartError::RuntimeThreadIdentityMissing.into());
        }
        let snap = TabRestartSnapshot {
            tab_id: tab.id.clone(),
            pty_id: String::new(),
            provider: provider.clone(),
            target_provider: None,
            session_id: tab.agent_session_id.clone(),
            cwd: tab.cwd.clone(),
            auto_approve: self.effective_full_access(tab_id),
            role: tab.role.map(|role| format!("{role:?}")),
            role_profile: tab.role_profile.clone(),
            handoff_history: None,
        };
        if fresh && !clear {
            self.require_fresh_restart_allowed(&snap, force)?;
        }
        let failed_unbound = fresh && agent_runtime::start_failure::for_tab(&tab);
        let nonce = match tab.session_binding_nonce {
            Some(nonce) => nonce,
            None if tab.restored_from_snapshot => {
                agent_runtime::restore::tab(self, tab_id).map_err(AgentRestartError::BadRequest)?;
                self.mux
                    .read()
                    .get_tab(tab_id)
                    .and_then(|current| current.session_binding_nonce.clone())
                    .ok_or_else(|| {
                        AgentRestartError::BadRequest("Runtime binding nonce absent".into())
                    })?
            }
            None => {
                return Err(
                    AgentRestartError::BadRequest("Runtime binding nonce absent".into()).into(),
                );
            }
        };
        let authorized = agent_runtime::authority::verifies(self, tab_id, &provider, &nonce);
        let revivable = agent_runtime::liveness::revivable(self, tab_id);
        if !authorized && !failed_unbound && !revivable {
            return Err(AgentRestartError::BadRequest(
                "Runtime restart authority unavailable".into(),
            )
            .into());
        }
        // A failed relaunch of the lost session must not rate-limit the owner's way out of it.
        let replaces_lost_session = fresh
            && agent_runtime::engine::for_tab(tab_id).is_some_and(|session| {
                agent_runtime::engine::conversation_unavailable(self, &session)
            });
        let admission = match &selection {
            Some(agent_runtime::restart::RestartSelection::Model(_)) => {
                super::RestartAdmission::ModelSwitch
            }
            Some(agent_runtime::restart::RestartSelection::Clear(_)) => {
                super::RestartAdmission::ExplicitOverride
            }
            // A dead always-on agent is never held back by the restart cooldown.
            _ if replaces_lost_session || revivable => super::RestartAdmission::ExplicitOverride,
            _ => super::RestartAdmission::Standard,
        };
        let claim = self.claim_restart(tab_id, admission)?;
        if snap
            .session_id
            .as_deref()
            .is_some_and(|thread| fresh && !clear && !thread.is_empty())
        {
            // The replaced session's context is gone, so a held send ends here rather than following it.
            self.end_held_user_sends_for_fresh_restart(tab_id)
                .map_err(AgentRestartError::Internal)?;
        }
        if !authorized {
            if failed_unbound {
                agent_runtime::authority::authorize_failed_start_restart(
                    self, tab_id, &provider, &nonce,
                )
            } else {
                agent_runtime::authority::authorize_revived_restart(self, tab_id, &provider, &nonce)
            }
            .map_err(AgentRestartError::BadRequest)?;
        }
        self.authorize_runtime_restart_binding(tab_id, &provider, &nonce, fresh)
            .map_err(AgentRestartError::BadRequest)?;
        let mut outcome = RestartOutcome::accepted(&snap, fresh, force);
        if fresh {
            outcome.session_id = None;
        }
        let restarting = agent_runtime::restart::restart_with_selection(
            self,
            tab_id,
            &provider,
            &nonce,
            fresh.then_some((&snap, force)),
            retry_refused_start,
            selection,
        );
        let attempt = crate::async_runtime::block_on(async {
            if login_cleanup && unbound_login {
                agent_runtime::engine::with_login_initialization(tab_id, restarting).await
            } else {
                restarting.await
            }
        });
        outcome.source_account_restored = attempt.source_account_restored;
        outcome.account_target_refused = attempt.target_refusal.is_some();
        outcome.account_refusal_nonce = attempt.account_refusal_nonce;
        let target_refusal = attempt.target_refusal;
        let result = attempt.session;
        if clear && result.is_err() {
            claim.release_cooldown();
        }
        if result.as_ref().is_ok_and(|session| {
            matches!(
                session.state.lock().phase,
                agent_runtime::model::RuntimePhase::LoginPending
            )
        }) {
            claim.release_cooldown();
            self.schedule_session_persist_debounced();
            self.emit_state_changed(MuxEmitCause::AgentRestart);
            return Ok(outcome);
        }
        self.clear_runtime_restart_binding(tab_id);
        match result {
            Ok(session) => {
                let context = session.context.lock().clone();
                if !session
                    .thread_loaded
                    .load(std::sync::atomic::Ordering::Acquire)
                {
                    let failure = runtime_process_failure(&session).unwrap_or_else(|| {
                        agent_runtime::model::RuntimeFailure::Refused(
                            "Runtime thread was not loaded".into(),
                        )
                    });
                    let epoch = session.state.lock().epoch;
                    session.state.lock().degrade(epoch, &failure);
                    agent_runtime::engine::publish(self, tab_id, &session);
                    self.emit_state_changed(MuxEmitCause::AgentRestart);
                    return Err(RestartAttemptError::Failed {
                        outcome,
                        reason: failure.to_string(),
                        timed_out: false,
                    });
                }
                outcome.session_id = context.thread_id;
                outcome.agent_ready = true;
                if let Err(reason) =
                    self.restore_caller_binding(tab_id, outcome.session_id.as_deref())
                {
                    let failure = match reason {
                        crate::service::restored_binding::RestoreBindingError::RebindFailed(
                            reason,
                        ) => agent_runtime::plan_warning::PlanBindingFailure::bookkeeping(reason),
                        reason => agent_runtime::plan_warning::PlanBindingFailure::from(
                            reason.to_string(),
                        ),
                    };
                    self.warn_runtime_plan_binding(
                        tab_id,
                        agent_runtime::plan_warning::PlanBindingWarningStage::RestartCallerRestoration,
                        &failure,
                    );
                } else {
                    outcome.binding_restored = true;
                }
                self.schedule_session_persist_debounced();
                self.emit_state_changed(MuxEmitCause::AgentRestart);
                self.request_curator_reconcile_for_tab(tab_id);
                let outcome = seal_runtime_receipt(self, &session, outcome)?;
                if let Some(reason) = target_refusal {
                    return Err(RestartAttemptError::Failed {
                        outcome,
                        reason,
                        timed_out: false,
                    });
                }
                Ok(outcome)
            }
            Err(reason) => {
                let timed_out = matches!(reason, agent_runtime::model::RuntimeFailure::Deadline);
                let reason = match reason {
                    agent_runtime::model::RuntimeFailure::Refused(message)
                        if clear && agent_runtime::clear::refusal_code(&message).is_some() =>
                    {
                        message
                    }
                    other => other.to_string(),
                };
                Err(RestartAttemptError::Failed {
                    outcome,
                    timed_out,
                    reason,
                })
            }
        }
    }

    fn clear_conversation(&self, tab_id: &str, thread: Option<&str>) -> Result<(), String> {
        let task_bound = self
            .plan_store
            .transition_worker_is_task_bound_projection(tab_id)
            .map_err(|error| error.to_string())?;
        if task_bound {
            return Err(agent_runtime::clear::TASK_BOUND.into());
        }
        let supports_clear = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return Err(
                    AgentRestartError::NotFound(format!("Tab {tab_id} not found")).to_string(),
                );
            };
            tab.agent_type.as_deref().is_some_and(|provider| {
                restart_route(
                    agent_runtime::engine::requested(self, provider),
                    &tab.backing,
                ) == RestartRoute::Runtime
                    && self
                        .agent_registry
                        .with_provider(provider, |p| {
                            p.agent_runtime().is_some_and(|cap| {
                                cap.request_methods
                                    .get("openThread")
                                    .is_some_and(|methods| !methods.is_empty())
                            })
                        })
                        .unwrap_or(false)
            })
        };
        if !supports_clear {
            return Err(agent_runtime::clear::UNSUPPORTED.into());
        }
        self.thaw_tab_for_restart(tab_id)?;
        self.restart_runtime_agent_with_selection(
            tab_id,
            false,
            true,
            false,
            Some(agent_runtime::restart::RestartSelection::Clear(thread)),
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    }
}

fn runtime_process_failure(
    session: &agent_runtime::engine::Session,
) -> Option<agent_runtime::model::RuntimeFailure> {
    session.process.lock().as_ref().and_then(|process| {
        process
            .ended
            .borrow()
            .clone()
            .or_else(|| process.client.ended().borrow().clone())
    })
}

fn seal_runtime_receipt(
    svc: &ServiceContext,
    session: &std::sync::Arc<agent_runtime::engine::Session>,
    mut outcome: RestartOutcome,
) -> Result<RestartOutcome, RestartAttemptError> {
    outcome.agent_ready = false;
    let process_failure = runtime_process_failure(session);
    let mux = svc.mux.read();
    let live_binding = mux.get_tab(&outcome.tab_id).is_some_and(|tab| {
        tab.agent_session_id == outcome.session_id
            && tab.launch_session_authenticated()
            && agent_runtime::engine::for_tab(&tab.id)
                .is_some_and(|current| std::sync::Arc::ptr_eq(&current, session))
            && agent_runtime::engine::has_live_bound_session(tab)
    });
    if process_failure.is_none() && live_binding {
        outcome.agent_ready = true;
        return Ok(outcome);
    }
    Err(RestartAttemptError::Failed {
        outcome,
        reason: process_failure.map_or_else(
            || "restart runtime has no live authenticated session binding".into(),
            |failure| failure.to_string(),
        ),
        timed_out: false,
    })
}

#[cfg(test)]
mod tests;
