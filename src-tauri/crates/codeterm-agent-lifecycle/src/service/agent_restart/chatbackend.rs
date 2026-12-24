//! Same-session restart of an in-process chatBackend Tab: close its session and reopen it
//! on the registered backend through the restore path, so history and config carry over.

use super::{AgentRestartError, RestartAdmission, RestartAttemptError, RestartOutcome};
use super::{AgentRestartExt, TabRestartSnapshot};
use crate::service::tab_transport_chat::ChatBackendReopenError;
use crate::service::{MuxEmitCause, ServiceContext};

pub trait ChatBackendRestartExt {
    fn restart_chatbackend_session(
        &self,
        tab_id: &str,
        force: bool,
    ) -> Result<RestartOutcome, RestartAttemptError>;
}

impl ChatBackendRestartExt for ServiceContext {
    fn restart_chatbackend_session(
        &self,
        tab_id: &str,
        force: bool,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        self.require_background_work_safe(tab_id, force)?;
        let auto_approve = self.effective_full_access(tab_id);
        let snap = {
            let mux = self.mux.read();
            let tab = mux
                .get_tab(tab_id)
                .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {tab_id} not found")))?;
            TabRestartSnapshot {
                tab_id: tab.id.clone(),
                pty_id: String::new(),
                provider: tab.agent_type.clone().unwrap_or_default(),
                target_provider: None,
                session_id: tab.agent_session_id.clone(),
                cwd: tab.cwd.clone(),
                auto_approve,
                role: tab.role.as_ref().map(|role| format!("{role:?}")),
                role_profile: tab.role_profile.clone(),
                handoff_history: None,
            }
        };
        let claim = self.claim_restart(tab_id, RestartAdmission::Standard)?;
        let mut outcome = RestartOutcome::accepted(&snap, false, force);
        match self.chatbackend_restart_session(tab_id, force) {
            Ok(session) => {
                outcome.session_id = Some(session);
                outcome.agent_ready = true;
                self.schedule_session_persist_debounced();
                self.emit_state_changed(MuxEmitCause::AgentRestart);
                self.request_curator_reconcile_for_tab(tab_id);
                Ok(outcome)
            }
            Err(ChatBackendReopenError::Refused(reason)) => {
                // Nothing restarted, so the suggested `--force` retry is not rate-limited.
                claim.release_cooldown();
                Err(AgentRestartError::BadRequest(reason).into())
            }
            Err(ChatBackendReopenError::Failed(reason)) => {
                self.emit_state_changed(MuxEmitCause::AgentRestart);
                self.request_curator_reconcile_for_tab(tab_id);
                Err(RestartAttemptError::Failed {
                    outcome,
                    reason,
                    timed_out: false,
                })
            }
        }
    }
}

#[cfg(test)]
mod tests;
