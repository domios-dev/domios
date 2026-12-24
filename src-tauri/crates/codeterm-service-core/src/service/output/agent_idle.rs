use super::ServiceContext;
use crate::service::MuxEmitCause;

impl ServiceContext {
    pub(crate) fn provider_update_task_state_changed(&self) {
        crate::service::provider_update::task_state_changed(self);
    }

    pub(super) fn force_agent_idle_for_pty(&self, pty_id: &str) {
        let tab_id = self.mux.read().tab_id_for_pty(pty_id);
        if let Some(tab_id) = tab_id {
            self.force_agent_idle_for_tab(&tab_id);
        }
    }

    pub(super) fn force_agent_idle_for_tab(&self, tab_id: &str) {
        use crate::agent::offline_state_classifier::{AgentLiveState, TabVerdict, TimelineState};

        let idle_state: AgentLiveState = TabVerdict {
            state: TimelineState::Idle,
            subtype: None,
        }
        .into();
        let (changed, previous_identity, cleared_prompt) = {
            let mut mux = self.mux.write();
            match mux.get_tab_mut(tab_id) {
                Some(tab) if tab.agent_type.is_some() => {
                    let changed = tab.agent_state.as_ref() != Some(&idle_state)
                        || tab.pending_prompt.is_some();
                    let cleared_prompt = tab.pending_prompt.is_some();
                    let previous_identity =
                        crate::service::prompt_resolution::clear_tab_prompt(Some(tab));
                    tab.record_activity();
                    tab.agent_state = Some(idle_state);
                    (changed, previous_identity, cleared_prompt)
                }
                _ => (false, None, false),
            }
        };
        if cleared_prompt {
            crate::service::launch_readiness::owner_prompt_cleared(tab_id);
            self.release_boot_owner_prompt(tab_id);
        }
        if let Some(identity) = previous_identity {
            self.resolve_prompt_notifications(tab_id, &identity);
        }
        crate::service::provider_update::tab_became_idle(self, tab_id);
        self.apply_staged_model_switch_on_idle(tab_id);
        if changed {
            let at_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            if let Some(tab) = self.mux.write().get_tab_mut(tab_id) {
                crate::service::kpi_hooks::settle_tab_turn_duration(
                    &mut tab.agent_runtime_state,
                    at_ms,
                );
            }
            // Forced idle is still a turn boundary (stop suppress / recovery).
            self.on_agent_turn_settled(tab_id);
            self.record_turn_resume_edge(tab_id);
            crate::service::folder_trust_carryover::tab_became_idle(self.clone(), tab_id);
            self.emit_state_changed(MuxEmitCause::TabStatus);
            self.orchestration().schedule_planner_replay(tab_id);
            self.heal_recovery_state_if_ready();
        }
    }
}
