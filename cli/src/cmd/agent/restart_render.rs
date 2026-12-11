/// A `202` means admitted: the old agent is gone and the relaunch is running or ready.
pub(super) fn restart_response_outcome(
    status: reqwest::StatusCode,
    val: &serde_json::Value,
) -> Result<(), String> {
    if status.is_success() {
        let ready = val.get("agent_ready").and_then(serde_json::Value::as_bool) == Some(true);
        let admitted = val
            .get("restart_accepted")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
            && matches!(
                val.get("readiness").and_then(serde_json::Value::as_str),
                Some("starting" | "waiting_for_your_answer")
            );
        if !ready && !admitted {
            return Err("restart response did not confirm agent readiness".to_string());
        }
        return match val
            .get("session_action")
            .and_then(serde_json::Value::as_str)
        {
            Some("resumed")
                if val
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|session_id| !session_id.is_empty()) =>
            {
                Ok(())
            }
            Some("fresh_launch") => Ok(()),
            _ => Err("restart response did not confirm the completed action".to_string()),
        };
    }
    let msg = val
        .get("error")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| val.as_str().unwrap_or("restart failed"));
    Err(msg.to_string())
}

pub(super) fn render_restart_success(val: &serde_json::Value, tab_id: &str) -> String {
    let action = val
        .get("session_action")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let full_access = val
        .get("full_access")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let sid = val.get("session_id").and_then(|v| v.as_str());
    let session = match (action, sid) {
        ("resumed", Some(s)) => format!("session_id={s}"),
        ("fresh_launch", _) => "new session".to_string(),
        _ => "session details unavailable".to_string(),
    };
    let status = match val.get("readiness").and_then(|v| v.as_str()) {
        Some("waiting_for_your_answer") => "waiting for your answer",
        Some("starting") => "starting",
        _ => "ready",
    };
    format!(
        "Restarting Tab {}: action={}, {}, full access={}, status={}",
        tab_id,
        action,
        session,
        if full_access { "on" } else { "off" },
        status
    )
}
