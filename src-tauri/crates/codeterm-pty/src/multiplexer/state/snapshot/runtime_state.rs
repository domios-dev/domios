use codeterm_types::pty::TimelineState;
use serde_json::Value;

use crate::session::store::AgentIdentitySnapshot;

const ACTIVE_TURN_STARTED_KEY: &str = "active_turn_started_at_ms";
const KPI_UNIT_STARTED_KEY: &str = "kpi_work_unit_started_at_ms";

/// Drops an active-turn timestamp that contradicts the saved snapshot while
/// keeping marks for real interrupted turns (Working/Question or unsettled turn_resume).
pub(super) fn restored_runtime_state(
    identity: &AgentIdentitySnapshot,
    provider: Option<&str>,
) -> Option<Value> {
    let mut state = identity.agent_runtime_state.clone()?;
    let previous = state.clone();
    let required = previous["authentication"]["state"] == "needs_auth"
        || previous["auth"] == "signedOut" && previous["authentication"].is_object()
        || previous.get("signInRequirement").is_some();
    if required {
        state["auth"] = "unknown".into();
        if state["authentication"].is_object() {
            state["authentication"]["state"] = "unknown".into();
        }
        if let Some(provider) = provider {
            crate::multiplexer::types::retain_runtime_signin_requirement(
                Some(&previous),
                &mut state,
                provider,
                identity
                    .restorable_launch
                    .account_id
                    .as_deref()
                    .unwrap_or("default"),
                identity.restorable_launch.account_namespace.as_deref(),
                false,
            );
        }
        if let Some(fields) = state.as_object_mut() {
            for field in [
                "login",
                "startId",
                "loginBinding",
                "loginIdentity",
                "codeSubmission",
                "loginCodeInput",
                "authAuthority",
                "accountInUse",
            ] {
                fields.remove(field);
            }
        }
        if state["state"] == "loginPending" {
            state["state"] = "unloaded".into();
        }
    }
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
