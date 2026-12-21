use super::{rpc, RuntimeFailure};
use codeterm_plugin::agent_runtime::RpcCall;
use serde_json::Value;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::Instant;

#[cfg(test)]
mod tests;

pub(super) async fn request(
    client: &rpc::Client,
    call: &RpcCall,
    guard: rpc::PrewriteGuard,
    limit: Duration,
    deadline: Instant,
    tab: &str,
) -> Result<rpc::Reply, RuntimeFailure> {
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .min(limit);
    let host_budget = remaining.saturating_sub(Duration::from_millis(500));
    if host_budget.is_zero() {
        transport_outcome(tab, &RuntimeFailure::Deadline);
        return Err(RuntimeFailure::Deadline);
    }
    let expires_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| RuntimeFailure::InvalidFrame("System clock precedes the Unix epoch".into()))?
        .saturating_add(host_budget);
    let mut call = call.clone();
    let params = call.params.as_object_mut().ok_or_else(|| {
        RuntimeFailure::InvalidFrame("Compaction requires object parameters".into())
    })?;
    params.insert(
        "hostCompactExpiresAtMs".into(),
        Value::from(expires_at.as_millis() as u64),
    );
    let guard = std::sync::Arc::new(move || {
        guard()?;
        if Instant::now() >= deadline {
            return Err(RuntimeFailure::Deadline);
        }
        Ok(())
    });
    let reply = client.request_within(&call, Some(guard), remaining).await;
    match &reply {
        Ok(Ok(value)) => log::debug!(
            "[runtime-compact] tab={tab} admission={:?} command_advertised={:?} boundary={:?}",
            value["compactAdmitted"].as_bool(),
            value["compactCommandAdvertised"].as_bool(),
            value["compactBoundarySeen"].as_bool(),
        ),
        Ok(Err(error)) => {
            let data = error.data.as_ref().unwrap_or(&Value::Null);
            log::debug!(
                "[runtime-compact] tab={tab} admission={:?} command_advertised={:?} assistant_seen={:?} outcome={} boundary={:?}",
                data["compactAdmitted"].as_bool(),
                data["compactCommandAdvertised"].as_bool(),
                data["compactAssistantSeen"].as_bool(),
                outcome(data),
                data["compactBoundarySeen"].as_bool(),
            );
            if outcome(data) == "deadline" {
                return Err(RuntimeFailure::Deadline);
            }
        }
        Err(error) => transport_outcome(tab, error),
    }
    reply
}

pub(super) fn transport_outcome(tab: &str, error: &RuntimeFailure) {
    let outcome = match error {
        RuntimeFailure::Deadline => "timeout",
        RuntimeFailure::PipeEof => "eof",
        RuntimeFailure::PipeFailure { .. } => "pipe_failure",
        _ => return,
    };
    log::debug!("[runtime-compact] tab={tab} admission=unknown outcome={outcome} boundary=unknown");
}

fn outcome(data: &Value) -> &str {
    match data["diagnostic"].as_str() {
        Some(
            code @ ("binding_mismatch"
            | "unpersisted"
            | "already_running"
            | "busy"
            | "background_work"
            | "authority_refused"
            | "deadline"
            | "session_ended"
            | "sdk_error"
            | "status_failed"
            | "result_error"
            | "result_without_boundary"
            | "assistant_without_boundary"
            | "stream_ended"
            | "insufficient_history"),
        ) => code,
        _ => "unknown",
    }
}
