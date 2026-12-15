use super::ServiceContext;

fn runtime_tab_busy(tab: &crate::multiplexer::types::Tab, id: &str) -> bool {
    if tab.agent_booting || tab.pending_prompt.is_some() {
        return true;
    }
    if let Some(state) = tab.agent_runtime_state.as_ref() {
        if state
            .get("active_turn_started_at_ms")
            .is_some_and(|value| !value.is_null())
            || matches!(
                state.get("status").and_then(serde_json::Value::as_str),
                Some("working" | "running" | "streaming")
            )
            || matches!(
                state.get("state").and_then(serde_json::Value::as_str),
                Some("loading" | "loginPending")
            )
        {
            return true;
        }
    }
    if let Some(session) = crate::service::agent_runtime::engine::for_tab(id) {
        let context_busy = {
            let ctx = session.context.lock();
            ctx.active_turn_id.is_some() || !ctx.active_turns.is_empty()
        };
        if context_busy
            || session.state.lock().active_turn_started_at_ms.is_some()
            || !session.prompts.lock().is_empty()
        {
            return true;
        }
    }
    false
}

pub(super) fn provider_busy(service: &ServiceContext, provider: &str) -> bool {
    let snapshot = service.snapshot_with_reconciled_status();
    snapshot.tabs.iter().any(|(id, tab)| {
        if tab.agent_type.as_deref() != Some(provider) {
            return false;
        }
        if crate::service::background_work::has_active_for_tab(tab)
            || !crate::service::background_work::running(service, id).is_empty()
        {
            return true;
        }
        if runtime_tab_busy(tab, id) {
            return true;
        }
        let status = crate::multiplexer::state::effective_tab_status(
            tab,
            snapshot.tab_statuses.get(id).copied(),
        );
        !matches!(
            status,
            codeterm_types::pty::TabStatus::Idle | codeterm_types::pty::TabStatus::Dead
        )
    })
}
