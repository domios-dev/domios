use super::{RestartAttemptError, RestartOutcome, ServiceContext};
use crate::service::boot_stage::{first_turn_input_is_ready, BootStage};
use crate::service::process_tree::ProviderTreeState;

pub(super) fn seal_terminal_receipt(
    svc: &ServiceContext,
    mut outcome: RestartOutcome,
) -> Result<RestartOutcome, RestartAttemptError> {
    outcome.agent_ready = false;
    let inspected = svc.mux.read().get_tab(&outcome.tab_id).cloned();
    let tree = inspected
        .as_ref()
        .and_then(|tab| svc.observe_provider_process_tree(&tab.id, tab.pty_id.as_deref()?));
    let mux = svc.mux.read();
    let tab = mux.get_tab(&outcome.tab_id);
    let result = (|| {
        let tab = tab.ok_or_else(|| "Tab disappeared during restart".to_string())?;
        if tab.boot_stage == Some(BootStage::SpawnFailed) {
            return Err(tab
                .boot_failure_reason
                .clone()
                .unwrap_or_else(|| "new agent launch failed".into()));
        }
        let inspected = inspected.as_ref().ok_or("restart launch disappeared")?;
        if tab.pty_id != outcome.new_pty_id
            || tab.pty_id != inspected.pty_id
            || tab.session_binding_nonce != inspected.session_binding_nonce
            || tab.agent_session_id != inspected.agent_session_id
            || tab.agent_type != inspected.agent_type
            || tab.agent_type.as_deref() != Some(outcome.provider.as_str())
        {
            return Err("restart launch changed before its receipt".into());
        }
        if tab.exit_suspected_at.is_some() {
            return Err("provider process exited before restart receipt".into());
        }
        if tab.frozen {
            return Err("restart frontend is frozen".into());
        }
        let tree = tree
            .as_ref()
            .ok_or("restart frontend liveness is unobserved")?;
        if tree.state() != ProviderTreeState::Present {
            return Err(format!("restart frontend is not live: {}", tree.evidence()));
        }
        if tab.boot_stage == Some(BootStage::AgentReady)
            && !tab.agent_booting
            && tab.launch_session_authenticated()
        {
            return Ok(tab.agent_session_id.clone());
        }
        if first_turn_input_is_ready(tab) {
            return Ok(None);
        }
        Err("restart frontend has no authenticated session binding".into())
    })();
    match result {
        Ok(session_id) => {
            outcome.session_was_stale |= outcome.session_id.is_none();
            outcome.session_id = session_id;
            outcome.agent_ready = true;
            Ok(outcome)
        }
        Err(reason) => Err(RestartAttemptError::Failed {
            outcome,
            reason,
            timed_out: false,
        }),
    }
}

#[cfg(test)]
mod tests;
