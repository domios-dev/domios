use super::{rpc, RuntimeFailure, RuntimeResult, Session};
use codeterm_plugin::agent_runtime::RpcCall;
use serde_json::Value;
use std::time::Duration;
use tokio::time::Instant;

pub(super) struct Call {
    deadline: Instant,
    pending: Option<rpc::CompactRequest>,
}

impl Call {
    pub(super) fn new(deadline: Instant) -> Self {
        Self {
            deadline,
            pending: None,
        }
    }

    pub(super) async fn request(
        &mut self,
        client: &rpc::Client,
        call: &RpcCall,
        guard: rpc::PrewriteGuard,
        limit: Duration,
        tab: &str,
    ) -> Result<rpc::Reply, RuntimeFailure> {
        let remaining = self.deadline.saturating_duration_since(Instant::now()).min(limit);
        let host_ms = remaining.saturating_sub(Duration::from_millis(500)).as_millis() as u64;
        if host_ms == 0 {
            transport_outcome(tab, &RuntimeFailure::Deadline);
            return Err(RuntimeFailure::Deadline);
        }
        let pending = client.begin_compact(self.deadline)?;
        let mut call = call.clone();
        let params = call.params.as_object_mut().ok_or_else(|| {
            RuntimeFailure::InvalidFrame("Compaction requires object parameters".into())
        })?;
        params.insert("hostCompactTimeoutMs".into(), Value::from(host_ms));
        params.insert("hostCompactOperationId".into(), Value::from(pending.id()));
        self.pending = Some(pending);
        let deadline = self.deadline;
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
            }
            Err(error) => {
                transport_outcome(tab, error);
                drop(self.pending.take());
            }
        }
        reply
    }

    pub(super) fn finish(
        self,
        result: Result<RuntimeResult, RuntimeFailure>,
        session: &Session,
    ) -> Result<RuntimeResult, RuntimeFailure> {
        if let Some(pending) = self.pending {
            match &result {
                Ok(RuntimeResult::Done) => pending.finish()?,
                Err(error) => transport_outcome(&session.context.lock().tab_id, error),
                _ => {}
            }
        }
        result
    }
}

fn transport_outcome(tab: &str, error: &RuntimeFailure) {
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
        Some(code @ ("binding_mismatch"
        | "unpersisted"
        | "already_running"
        | "busy"
        | "background_work"
        | "authority_refused"
        | "deadline"
        | "session_ended"
        | "request_cancelled"
        | "sdk_error"
        | "status_failed"
        | "result_error"
        | "result_without_boundary"
        | "assistant_without_boundary"
        | "stream_ended"
        | "insufficient_history")) => code,
        _ => "unknown",
    }
}
