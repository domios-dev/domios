use codeterm_types::pty::TimelineState;
use serde_json::Value;

use crate::session::store::AgentIdentitySnapshot;

const ACTIVE_TURN_STARTED_KEY: &str = "active_turn_started_at_ms";
const KPI_UNIT_STARTED_KEY: &str = "kpi_work_unit_started_at_ms";

/// Drops an active-turn timestamp that contradicts the saved snapshot while
/// keeping marks for real interrupted turns (Working/Question or unsettled turn_resume).
pub(super) fn restored_runtime_state(identity: &AgentIdentitySnapshot) -> Option<Value> {
    let mut state = identity.agent_runtime_state.clone()?;
    if stale_active_turn_mark(identity, &state) {
        if let Some(fields) = state.as_object_mut() {
            fields.remove(ACTIVE_TURN_STARTED_KEY);
        }
    }
    Some(state)
}

fn stale_active_turn_mark(identity: &AgentIdentitySnapshot, state: &Value) -> bool {
    let Some(turn_started) = state.get(ACTIVE_TURN_STARTED_KEY).and_then(Value::as_u64) else {
        return false;
    };
    if identity
        .turn_resume
        .as_ref()
        .is_some_and(|mark| mark.settled.is_none())
    {
        return false;
    }
    match identity.agent_state.as_ref().map(|live| live.state) {
        Some(TimelineState::Working | TimelineState::Question) => false,
        Some(TimelineState::Idle) => true,
        None => state.get(KPI_UNIT_STARTED_KEY).and_then(Value::as_u64) == Some(turn_started),
    }
}
