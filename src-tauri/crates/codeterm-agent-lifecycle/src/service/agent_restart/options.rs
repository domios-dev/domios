use super::{
    AgentRestartError, RestartAttemptError, RestartMode, RestartOptions, RestartOutcome,
    RestartReturn,
};
use crate::prelude::*;
use crate::service::ServiceContext;

pub trait RestartOptionsExt {
    fn agent_restart_observed_with_options(
        &self,
        tab_id: &str,
        options: RestartOptions,
    ) -> Result<RestartOutcome, RestartAttemptError>;
}

impl RestartOptionsExt for ServiceContext {
    fn agent_restart_observed_with_options(
        &self,
        tab_id: &str,
        options: RestartOptions,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        if let Some(refusal) = self.tab_write_lock(tab_id) {
            return Err(AgentRestartError::BadRequest(refusal.to_string()).into());
        }
        let RestartOptions {
            force,
            grace_secs,
            account_restart,
            target_provider,
            handoff_history,
            fresh,
            retry_refused_start,
            return_on_admission,
        } = options;
        let returns = if return_on_admission {
            RestartReturn::Admission
        } else {
            RestartReturn::Readiness
        };
        let (resolved, current_provider, backing) = {
            let mux = self.mux.read();
            let resolved = mux
                .resolve_tab_id(tab_id)
                .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {tab_id} not found")))?;
            let tab = mux
                .get_tab(&resolved)
                .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {resolved} not found")))?;
            (resolved, tab.agent_type.clone(), tab.backing.clone())
        };
        let in_process_chatbackend = |backing: &crate::multiplexer::types::TabBacking,
                                      provider: Option<&str>| {
            matches!(
                backing,
                crate::multiplexer::types::TabBacking::ChatBackend { .. }
            ) && !provider.is_some_and(|provider| {
                crate::service::agent_runtime::engine::requested(self, provider)
            })
        };
        if in_process_chatbackend(&backing, current_provider.as_deref())
            && (fresh
                || handoff_history
                || account_restart.is_some()
                || target_provider
                    .as_deref()
                    .is_some_and(|target| Some(target) != current_provider.as_deref()))
        {
            return Err(AgentRestartError::BadRequest(
                "A chat backend restart reopens its own session; it cannot start fresh or change provider, account or history".into(),
            )
            .into());
        }
        self.thaw_tab_for_restart(tab_id)
            .map_err(AgentRestartError::BadRequest)?;
        let (current_provider, backing) = {
            let mux = self.mux.read();
            let tab = mux
                .get_tab(&resolved)
                .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {resolved} not found")))?;
            (tab.agent_type.clone(), tab.backing.clone())
        };
        if in_process_chatbackend(&backing, current_provider.as_deref()) {
            return self.restart_chatbackend_session(&resolved, force);
        }
        if let Some(account) = account_restart.as_ref() {
            if fresh || handoff_history || target_provider.is_some() {
                return Err(AgentRestartError::BadRequest(
                    "Account restart cannot start fresh or change provider/history".into(),
                )
                .into());
            }
            account
                .validate_target()
                .map_err(AgentRestartError::BadRequest)?;
            if current_provider.as_deref() != Some(account.expected.provider.as_str()) {
                return Err(AgentRestartError::BadRequest(
                    "Account restart provider changed".into(),
                )
                .into());
            }
            if super::runtime::restart_route(
                crate::service::agent_runtime::engine::requested(self, &account.expected.provider),
                &backing,
            ) == super::runtime::RestartRoute::Runtime
            {
                return self.restart_runtime_agent_with_account(
                    &resolved,
                    force,
                    false,
                    false,
                    Some(account),
                );
            }
            let snap = self.snapshot_tab_for_restart(&resolved)?;
            return self.restart_live_agent_with_account(
                snap,
                force,
                grace_secs,
                None,
                RestartMode::Standard,
                Some(account),
                RestartReturn::Readiness,
            );
        }
        if let Some(source) = current_provider.as_deref() {
            if let Some(target) = target_provider
                .as_deref()
                .filter(|target| *target != source)
            {
                self.require_restart_provider_handoff(source, target)?;
            }
            let declared = crate::service::agent_runtime::engine::requested(self, source);
            if super::runtime::restart_route(declared, &backing)
                == super::runtime::RestartRoute::Runtime
            {
                if fresh && (target_provider.is_some() || handoff_history) {
                    return Err(AgentRestartError::BadRequest(
                        "fresh restart cannot change provider or hand off history".into(),
                    )
                    .into());
                }
                if handoff_history && target_provider.is_none() {
                    return Err(AgentRestartError::BadRequest(
                        "history handoff requires a target provider".into(),
                    )
                    .into());
                }
                return self.restart_runtime_agent(&resolved, force, fresh, retry_refused_start);
            }
        }
        if fresh {
            if target_provider.is_some() || handoff_history {
                return Err(AgentRestartError::BadRequest(
                    "fresh restart cannot change provider or hand off history".into(),
                )
                .into());
            }
            let snap = self.fresh_restart_snapshot(tab_id, force)?;
            return self.restart_live_agent_with_account(
                snap,
                force,
                grace_secs,
                None,
                RestartMode::Fresh,
                None,
                returns,
            );
        }
        if handoff_history && target_provider.is_none() {
            return Err(AgentRestartError::BadRequest(
                "history handoff requires a target provider".into(),
            )
            .into());
        }
        if let Some(target_provider) = target_provider.as_deref() {
            let current_provider = {
                let mux = self.mux.read();
                mux.resolve_tab_id(tab_id)
                    .and_then(|resolved| mux.get_tab(&resolved))
                    .and_then(|tab| tab.agent_type.clone())
            };
            let Some(current_provider) = current_provider else {
                return Err(AgentRestartError::BadRequest(
                    "provider restart requires a live PTY agent Tab".into(),
                )
                .into());
            };
            if current_provider != target_provider {
                let mut snap = self.snapshot_tab_for_restart(tab_id)?;
                self.prepare_provider_change(&mut snap, target_provider, handoff_history)?;
                return self.restart_live_agent_with_account(
                    snap,
                    force,
                    grace_secs,
                    None,
                    RestartMode::Standard,
                    None,
                    returns,
                );
            }
        }
        if let Some(outcome) = self.restart_general_agent_if_target(tab_id, force)? {
            return outcome;
        }
        if let Some(snap) = self.failed_launch_restart_snapshot(tab_id)? {
            return self.restart_live_agent_with_account(
                snap,
                force,
                grace_secs,
                None,
                RestartMode::SkipExit,
                None,
                returns,
            );
        }
        if let Some(snap) = self.unverified_launch_shell_snapshot(tab_id)? {
            return self.restart_live_agent_with_account(
                snap,
                force,
                grace_secs,
                None,
                RestartMode::SkipExit,
                None,
                returns,
            );
        }
        if let Some(exited_tab_id) = self.absent_restart_target(tab_id)? {
            return self.recover_exited_provider(&exited_tab_id, force, false);
        }
        let snap = self.snapshot_tab_for_restart(tab_id)?;
        self.restart_live_agent_with_account(
            snap,
            force,
            grace_secs,
            None,
            RestartMode::Standard,
            None,
            returns,
        )
    }
}
