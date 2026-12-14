use crate::service::MuxEmitCause;
use std::collections::HashMap;
use std::sync::Arc;

use super::ServiceContext;
use crate::agent::status::TabStatus;

fn status_transition(previous: Option<TabStatus>, current: TabStatus) -> Option<TabStatus> {
    (previous != Some(current)).then_some(current)
}

pub(super) fn publish_statuses(
    previous: &mut HashMap<String, TabStatus>,
    current: &HashMap<String, TabStatus>,
    mut publish: impl FnMut(&str, serde_json::Value),
    mut on_idle: impl FnMut(&str),
) {
    previous.retain(|tab_id, _| current.contains_key(tab_id));
    for (tab_id, status) in current {
        if let Some(status) = status_transition(previous.get(tab_id).copied(), *status) {
            previous.insert(tab_id.clone(), status);
            if status == TabStatus::Idle {
                on_idle(tab_id);
            }
            log::debug!("[status-publish] tab={tab_id} authoritative={status:?}");
            publish(
                "tab-status-changed",
                serde_json::json!({
                    "tab_id": tab_id,
                    "status": format!("{status:?}"),
                }),
            );
        }
    }
}

impl ServiceContext {
    pub(crate) fn publish_authoritative_tab_statuses(&self) {
        // Serialize snapshot capture with publication so concurrent producers cannot publish stale state.
        let mut published = self.ext::<crate::service::PublishedTabStatuses>().0.lock();
        let Some(statuses) = super::status_reconciliation::try_reconciled_tab_statuses(
            &self.mux,
            &self.agent_tracker,
            &self.agent_registry,
        ) else {
            drop(published);
            Arc::new(self.clone())
                .emit_state_changed_when_snapshot_readable(MuxEmitCause::TabStatus);
            return;
        };
        let transitioned: Vec<(String, TabStatus)> = statuses
            .iter()
            .filter_map(|(tab_id, status)| {
                status_transition(published.get(tab_id).copied(), *status)
                    .map(|status| (tab_id.clone(), status))
            })
            .collect();
        let working_clear_tabs: Vec<String> = statuses
            .iter()
            .filter(|(tab_id, status)| {
                matches!(status, TabStatus::Working)
                    && status_transition(published.get(*tab_id).copied(), **status).is_some()
            })
            .map(|(tab_id, _)| tab_id.clone())
            .collect();
        let waiting_clear_tabs: Vec<String> = statuses
            .iter()
            .filter(|(tab_id, status)| {
                matches!(status, TabStatus::Waiting)
                    && status_transition(published.get(*tab_id).copied(), **status).is_some()
            })
            .map(|(tab_id, _)| tab_id.clone())
            .collect();
        let working_to_idle_tabs: Vec<String> = statuses
            .iter()
            .filter(|(tab_id, status)| {
                **status == TabStatus::Idle && published.get(*tab_id) == Some(&TabStatus::Working)
            })
            .map(|(tab_id, _)| tab_id.clone())
            .collect();
        let mut idle_tabs = Vec::new();
        publish_statuses(
            &mut published,
            &statuses,
            |event, payload| {
                self.ui
                    .emit(event, serde_json::to_value(payload).unwrap_or_default());
            },
            |tab_id| {
                self.pending_delivery_payloads
                    .agent_deliveries
                    .state_changed(tab_id);
                idle_tabs.push(tab_id.to_string());
            },
        );
        drop(published);
        for tab_id in working_clear_tabs {
            self.clear_displayed_prompt_suggestion(&tab_id);
        }
        for tab_id in waiting_clear_tabs {
            self.clear_prompt_suggestion(&tab_id);
        }
        // A turn boundary follows its transcript write; re-read without waiting on FSEvents.
        for (tab_id, status) in &transitioned {
            self.chat_registry.wake(tab_id);
            // Neighbors turn edges follow the authoritative status: a raw screen
            // flap mid-turn would otherwise end the turn and publish a false no_reply.
            self.neighbors()
                .observe_neighbor_pty_handling(tab_id, *status);
        }
        for tab_id in idle_tabs {
            log::debug!("[agent-delivery] tab={tab_id} wake=authoritative_idle");
            // A finished turn proves the agent is live; it recovers a launch whose binding
            // arrived before a later stage reset left the tab looking like it is still starting.
            self.reconcile_boot_stage_with_session_binding(&tab_id);
            self.schedule_agent_delivery_flush(&tab_id);
            self.wake_live_transcript_on_router_idle(&tab_id);
        }
        for tab_id in working_to_idle_tabs {
            if crate::service::agent_runtime::engine::for_tab(&tab_id).is_none() {
                crate::service::prompt_suggestions::on_pty_turn_completed(self, &tab_id);
            }
        }
    }
}

#[cfg(test)]
mod tests;
