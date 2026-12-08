//! Failures caused by the host or the OS going down are not facts about a tab's
//! session, so a restore must read them as a clean shutdown.

use crate::session::store::AgentIdentitySnapshot;
use codeterm_types::pty::BootStage;

/// DBG_TERMINATE_PROCESS and STATUS_CONTROL_C_EXIT: how Windows ends console
/// providers at logoff or reboot, as `RuntimeFailure::ProcessExited` displays them.
const OS_TERMINATED_EXITS: [&str; 3] = [
    "Runtime exited (code 1073807364)",
    "Runtime exited (code -1073741510)",
    "Runtime exited (code 3221225786)",
];

/// Refusals produced only while Domios itself was stopping, plus the sleeping-tab
/// guard, which never describes the session.
const HOST_REFUSALS: [&str; 3] = [
    "account_provisioning_refused: service is shutting down",
    "launch_account_source_changed: service is shutting down",
    "Tab is sleeping; open or address it to wake",
];

pub fn is_shutdown_failure(reason: &str) -> bool {
    OS_TERMINATED_EXITS
        .iter()
        .chain(HOST_REFUSALS.iter())
        .any(|marker| reason.contains(marker))
}

/// Returns the identity a restore should read: a shutdown-time failure loses its
/// failed launch stage and degraded runtime state, and keeps everything else.
pub(super) fn heal(identity: &AgentIdentitySnapshot) -> AgentIdentitySnapshot {
    let mut healed = identity.clone();
    let runtime_artifact = healed
        .agent_runtime_state
        .as_ref()
        .and_then(|state| state["reason"].as_str())
        .is_some_and(is_shutdown_failure);
    let boot_artifact = healed.boot_stage == Some(BootStage::SpawnFailed)
        && match healed.boot_failure_reason.as_deref() {
            Some(reason) => is_shutdown_failure(reason),
            None => runtime_artifact,
        };
    if boot_artifact {
        healed.boot_stage = None;
        healed.boot_failure_reason = None;
    }
    if runtime_artifact {
        if let Some(state) = healed
            .agent_runtime_state
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
        {
            state.insert("state".into(), "unloaded".into());
            state.remove("reason");
            state.remove("failureCode");
        }
    }
    healed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn identity(stage: &str, boot: Option<&str>, runtime: &str) -> AgentIdentitySnapshot {
        serde_json::from_value(json!({
            "boot_stage": stage,
            "boot_failure_reason": boot,
            "agent_runtime_state": {"state": "degraded", "reason": runtime, "failureCode": "provider_refused"},
        }))
        .expect("identity fixture")
    }

    #[test]
    fn shutdown_failures_restore_as_a_clean_shutdown() {
        for reason in [
            "Provider refused: account_provisioning_refused: service is shutting down",
            "Runtime exited (code 1073807364)",
            "Runtime exited (code -1073741510)",
            "Provider refused: Tab is sleeping; open or address it to wake",
        ] {
            let healed = heal(&identity("spawn_failed", Some(reason), reason));
            assert_eq!(healed.boot_stage, None, "{reason}");
            assert_eq!(healed.boot_failure_reason, None);
            assert_eq!(
                healed.agent_runtime_state,
                Some(json!({"state": "unloaded"}))
            );
        }
    }

    #[test]
    fn genuine_failures_stay_failed() {
        for reason in [
            "Runtime exited (code 1)",
            "Runtime connection closed",
            "Provider refused: invalid settings",
        ] {
            let saved = identity("spawn_failed", Some(reason), reason);
            let healed = heal(&saved);
            assert_eq!(healed.boot_stage, saved.boot_stage, "{reason}");
            assert_eq!(healed.agent_runtime_state, saved.agent_runtime_state);
        }
    }
}
