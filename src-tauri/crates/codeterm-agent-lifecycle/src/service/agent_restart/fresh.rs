use crate::service::MuxEmitCause;
use codeterm_types::pty::{AgentLiveness, BootStage};

use super::{AgentRestartError, RestartAttemptError, TabRestartSnapshot};
use crate::multiplexer::types::Tab;
use crate::prelude::*;
use crate::service::ServiceContext;

fn fresh_restart_guard(
    active: bool,
    force: bool,
    exact_session: bool,
    session_exists: Option<bool>,
) -> Result<(), AgentRestartError> {
    if active && !force {
        return Err(AgentRestartError::BadRequest(
            "fresh restart refused while the agent is live or launching; use --force".into(),
        ));
    }
    if exact_session && session_exists != Some(false) {
        return Err(AgentRestartError::BadRequest(
            "fresh restart refused: the exact restored session exists or could not be checked"
                .into(),
        ));
    }
    Ok(())
}

/// The directory the tab's session history lives under.
pub(in crate::service::agent_restart) fn session_cwd(tab: &Tab) -> Option<&str> {
    tab.close_restore
        .as_ref()
        .filter(|restore| restore.exact_session)
        .and_then(|restore| restore.session_cwd.as_deref())
        .or(tab.cwd.as_deref())
        .or(tab.provisioned_cwd.as_deref())
}

fn clear_fresh_session_binding(tab: &mut Tab) {
    tab.agent_session_id = None;
    tab.agent_session_name = None;
    tab.session_binding_nonce = None;
    tab.reported_session_binding_nonce = None;
    tab.restored_from_snapshot = false;
    tab.prior_session_binding_nonces.clear();
    if let Some(restore) = tab.close_restore.as_mut() {
        restore.exact_session = false;
    }
}

fn failed_runtime_process_absent(svc: &ServiceContext, tab: &Tab) -> bool {
    use crate::service::agent_runtime::{engine, model::RuntimePhase};

    if tab.agent_booting
        || !matches!(&tab.backing, crate::multiplexer::types::TabBacking::ChatBackend { plugin_id, session_id }
            if Some(plugin_id) == tab.agent_type.as_ref() && session_id.is_empty())
        || !tab
            .agent_runtime_state
            .as_ref()
            .is_some_and(|state| state["state"] == "degraded")
    {
        return false;
    }
    engine::for_tab(&tab.id).is_none_or(|session| {
        let context = session.context.lock().clone();
        let degraded = {
            let state = session.state.lock();
            matches!(state.phase, RuntimePhase::Degraded { .. })
                && state.thread_id.as_deref().is_none_or(str::is_empty)
        };
        let process_absent = session
            .process
            .lock()
            .as_ref()
            .is_none_or(|process| process.ended.borrow().is_some());
        session.provider == tab.agent_type.as_deref().unwrap_or_default()
            && context.tab_id == tab.id
            && Some(context.binding_nonce.as_str()) == tab.session_binding_nonce.as_deref()
            && context.thread_id.as_deref().is_none_or(str::is_empty)
            && !session
                .thread_loaded
                .load(std::sync::atomic::Ordering::Acquire)
            && degraded
            && process_absent
    })
}

pub trait FreshRestartExt {
    fn restart_session_exists(
        &self,
        tab: &Tab,
        provider: &str,
        session_id: Option<&str>,
    ) -> Option<bool>;
    fn require_exact_session_restart(
        &self,
        snap: &TabRestartSnapshot,
    ) -> Result<(), AgentRestartError>;
    fn fresh_restart_snapshot(
        &self,
        tab_id: &str,
        force: bool,
    ) -> Result<TabRestartSnapshot, AgentRestartError>;
    fn require_fresh_restart_allowed(
        &self,
        snap: &TabRestartSnapshot,
        force: bool,
    ) -> Result<(), AgentRestartError>;
    fn commit_fresh_restart(&self, snap: &TabRestartSnapshot) -> Result<(), RestartAttemptError>;
}

impl FreshRestartExt for ServiceContext {
    fn restart_session_exists(
        &self,
        tab: &Tab,
        provider: &str,
        session_id: Option<&str>,
    ) -> Option<bool> {
        session_id.zip(session_cwd(tab)).and_then(|(session, cwd)| {
            self.agent_registry
                .with_provider(provider, |p| p.session_exists(cwd, session) == Some(true))
        })
    }

    fn require_exact_session_restart(
        &self,
        snap: &TabRestartSnapshot,
    ) -> Result<(), AgentRestartError> {
        let exact = self
            .mux
            .read()
            .get_tab(&snap.tab_id)
            .and_then(|tab| tab.close_restore.as_ref())
            .is_some_and(|restore| restore.exact_session);
        if exact && !self.session_file_present(snap) {
            return Err(AgentRestartError::BadRequest(
                "the exact restored session is unavailable; an explicit --fresh action is required"
                    .into(),
            ));
        }
        Ok(())
    }

    fn fresh_restart_snapshot(
        &self,
        tab_id: &str,
        force: bool,
    ) -> Result<TabRestartSnapshot, AgentRestartError> {
        let tab = {
            let mux = self.mux.read();
            let resolved = mux
                .resolve_tab_id(tab_id)
                .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {tab_id} not found")))?;
            mux.get_tab(&resolved)
                .cloned()
                .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {resolved} not found")))?
        };
        let provider = tab
            .agent_type
            .as_deref()
            .or(tab.restorable_launch.failed_provider.as_deref())
            .ok_or_else(|| {
                AgentRestartError::BadRequest("no recorded provider in this Tab".into())
            })?;
        if self
            .agent_registry
            .with_provider(provider, |p| p.describe().transport)
            != Some(crate::agent::provider::ProviderTransport::Pty)
        {
            return Err(AgentRestartError::BadRequest(
                "fresh restart requires an available PTY provider".into(),
            ));
        }
        let snap = TabRestartSnapshot {
            tab_id: tab.id.clone(),
            pty_id: tab.pty_id.clone().unwrap_or_default(),
            provider: provider.into(),
            target_provider: None,
            session_id: tab.agent_session_id.clone(),
            cwd: tab.cwd.clone(),
            auto_approve: crate::service::permission_policy::configured_permission_bypass_for(
                self,
                &self.agent_registry,
                provider,
            )
            .map_err(AgentRestartError::BadRequest)?
            .is_some(),
            role: tab.role.map(|role| format!("{role:?}")),
            role_profile: tab.role_profile.clone(),
            handoff_history: None,
        };
        self.require_fresh_restart_allowed(&snap, force)?;
        Ok(snap)
    }

    fn require_fresh_restart_allowed(
        &self,
        snap: &TabRestartSnapshot,
        force: bool,
    ) -> Result<(), AgentRestartError> {
        let tab = self
            .mux
            .read()
            .get_tab(&snap.tab_id)
            .cloned()
            .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {} not found", snap.tab_id)))?;
        if tab.agent_session_id != snap.session_id
            || tab.cwd != snap.cwd
            || tab
                .agent_type
                .as_deref()
                .or(tab.restorable_launch.failed_provider.as_deref())
                != Some(snap.provider.as_str())
        {
            return Err(AgentRestartError::BadRequest(
                "Tab changed before fresh restart".into(),
            ));
        }
        let exact_session = tab
            .close_restore
            .as_ref()
            .is_some_and(|restore| restore.exact_session);
        let session_exists =
            self.restart_session_exists(&tab, &snap.provider, tab.agent_session_id.as_deref());
        let liveness = crate::agent::live_state::observe_tab_liveness(self, &tab.id);
        // A runtime whose thread can never load is degraded, not live, even though its process still runs.
        let load_refused = matches!(
            &tab.backing,
            crate::multiplexer::types::TabBacking::ChatBackend { .. }
        ) && crate::service::agent_runtime::engine::for_tab(&tab.id)
            .is_some_and(|session| {
                crate::service::agent_runtime::engine::conversation_unavailable(self, &session)
            });
        let failed_unbound = crate::service::agent_runtime::start_failure::for_tab(&tab);
        let armed = self.tab_has_armed_launch(&tab);
        let provider_live = super::failed_launch::live_provider_process_present(self, &tab);
        let failed_start = tab.boot_stage == Some(BootStage::SpawnFailed)
            && tab.agent_session_id.as_deref().is_none_or(str::is_empty)
            && tab.reported_session_binding_nonce.is_none()
            && !armed
            && !provider_live
            && (liveness != AgentLiveness::Live || failed_runtime_process_absent(self, &tab));
        let active = armed
            || provider_live
            || (!load_refused
                && !failed_unbound
                && !failed_start
                && (tab.agent_booting
                    || liveness == AgentLiveness::Live
                    || (liveness == AgentLiveness::Unobserved
                        && tab.boot_stage != Some(BootStage::SpawnFailed))));
        fresh_restart_guard(active, force, exact_session, session_exists)
    }

    fn commit_fresh_restart(&self, snap: &TabRestartSnapshot) -> Result<(), RestartAttemptError> {
        let unavailable_restore = {
            let mut mux = self.mux.write();
            let tab = mux.get_tab_mut(&snap.tab_id).ok_or_else(|| {
                AgentRestartError::NotFound(format!("Tab {} not found", snap.tab_id))
            })?;
            let exact = tab
                .close_restore
                .as_ref()
                .is_some_and(|restore| restore.exact_session);
            clear_fresh_session_binding(tab);
            exact
        };
        let cause = if unavailable_restore {
            "fresh session after unavailable restore"
        } else {
            "explicit fresh session restart"
        };
        self.record_lifecycle(
            &snap.tab_id,
            crate::session::lifecycle::LifecycleTransition::RolledBack {
                reason: format!(
                    "{cause}, old session {}",
                    snap.session_id.as_deref().unwrap_or("none")
                ),
            },
        );
        self.schedule_session_persist_debounced();
        self.emit_state_changed(MuxEmitCause::AgentRestart);
        self.request_curator_reconcile_for_tab(&snap.tab_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests;
