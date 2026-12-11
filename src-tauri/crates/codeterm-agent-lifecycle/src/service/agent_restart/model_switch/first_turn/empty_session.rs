//! A bound session without history may be replaced by a fresh launch on the
//! new model, only while its launch provably admitted no user input. A missing
//! history file alone never proves that; resuming real history stays strict.

use super::*;
use crate::multiplexer::types::Tab;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::service::agent_restart) struct BoundEmptyLaunch<'a> {
    pub requested_session: &'a str,
    pub bound_session: Option<&'a str>,
    pub launch_owned: bool,
    pub binding_nonce: Option<&'a str>,
    pub reported_nonce: Option<&'a str>,
    pub launch_ready: bool,
    pub launch_admitted_input: bool,
    pub user_sends_recorded: bool,
    /// The provider's own answer: `Some(false)` is confirmed absence.
    pub history: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::service::agent_restart) enum BoundEmptyRefusal {
    BindingChanged,
    BindingUnconfirmed,
    LaunchNotReady,
    InputAdmitted,
    HistoryPresent,
    HistoryUnknown,
}

pub(in crate::service::agent_restart) fn bound_empty_relaunch(
    launch: &BoundEmptyLaunch,
) -> Result<(), BoundEmptyRefusal> {
    if !launch.launch_owned || launch.bound_session != Some(launch.requested_session) {
        return Err(BoundEmptyRefusal::BindingChanged);
    }
    if launch.binding_nonce.is_none() || launch.binding_nonce != launch.reported_nonce {
        return Err(BoundEmptyRefusal::BindingUnconfirmed);
    }
    if !launch.launch_ready {
        return Err(BoundEmptyRefusal::LaunchNotReady);
    }
    if launch.launch_admitted_input || launch.user_sends_recorded {
        return Err(BoundEmptyRefusal::InputAdmitted);
    }
    match launch.history {
        Some(false) => Ok(()),
        Some(true) => Err(BoundEmptyRefusal::HistoryPresent),
        None => Err(BoundEmptyRefusal::HistoryUnknown),
    }
}

/// Evidence read outside the mux lock: provider history and durable user sends.
pub(in crate::service::agent_restart) struct OffTabEvidence {
    history: Option<bool>,
    user_sends_recorded: bool,
}

impl OffTabEvidence {
    pub(in crate::service::agent_restart) fn gather(
        svc: &ServiceContext,
        snap: &TabRestartSnapshot,
        session: &str,
    ) -> Self {
        let cwd = svc.mux.read().get_tab(&snap.tab_id).and_then(|tab| {
            crate::service::agent_restart::fresh::session_cwd(tab).map(str::to_owned)
        });
        let history = cwd.as_deref().and_then(|cwd| {
            svc.agent_registry
                .with_provider(&snap.provider, |provider| {
                    provider.session_exists(cwd, session)
                })
                .flatten()
        });
        let user_sends_recorded = svc.chat_send_ledger.has_records_for_tab(&snap.tab_id)
            || !svc
                .pending_delivery_payloads
                .user_sends
                .records(&snap.tab_id)
                .is_ok_and(|records| records.is_empty());
        Self {
            history,
            user_sends_recorded,
        }
    }

    pub(in crate::service::agent_restart) fn admits(
        &self,
        tab: &Tab,
        snap: &TabRestartSnapshot,
        session: &str,
    ) -> Result<(), BoundEmptyRefusal> {
        bound_empty_relaunch(&BoundEmptyLaunch {
            requested_session: session,
            bound_session: tab.agent_session_id.as_deref(),
            launch_owned: tab.pty_id.as_deref() == Some(snap.pty_id.as_str())
                && tab.agent_type.as_deref() == Some(snap.provider.as_str()),
            binding_nonce: tab.session_binding_nonce.as_deref(),
            reported_nonce: tab.reported_session_binding_nonce.as_deref(),
            launch_ready: tab.boot_stage == Some(crate::service::boot_stage::BootStage::AgentReady),
            launch_admitted_input: crate::service::launch_input_mark::current_launch_admitted_input(
                tab,
            ),
            user_sends_recorded: self.user_sends_recorded,
            history: self.history,
        })
    }
}

/// The empty session ends with its process; the relaunch binds its own.
pub(in crate::service::agent_restart) fn retire_empty_session(tab: &mut Tab) {
    tab.agent_session_id = None;
    tab.agent_session_name = None;
    tab.agent_session_model = None;
    tab.agent_session_model_identity = None;
    tab.reported_session_binding_nonce = None;
    tab.pending_model_switch_observation = None;
}

#[cfg(test)]
mod tests;
