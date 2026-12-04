use std::time::Instant;

use codeterm_service_core::service::ServiceState;

use super::DispatchWaitFailure;

pub(in crate::server) fn await_agent_ready(
    ready_rx: tokio::sync::oneshot::Receiver<Result<(), String>>,
    deadline: Instant,
) -> Result<(), DispatchWaitFailure> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(DispatchWaitFailure::Uncertain(
            "agent readiness deadline expired".into(),
        ));
    }
    match codeterm_service_core::async_runtime::block_on(async move {
        tokio::time::timeout(remaining, ready_rx).await
    }) {
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(Ok(Err(error))) => Err(DispatchWaitFailure::Definitive(error)),
        // A dropped sender only means a newer generation superseded it; the worker may still be starting, so it is not failure evidence.
        Ok(Err(_)) => Err(DispatchWaitFailure::Uncertain(
            "agent readiness channel closed".into(),
        )),
        Err(_) => Err(DispatchWaitFailure::Uncertain(
            "agent readiness deadline expired".into(),
        )),
    }
}

pub(in crate::server) fn wait_for_tab_session(
    svc: &ServiceState,
    tab_id: &str,
    deadline: Instant,
) -> Result<String, DispatchWaitFailure> {
    codeterm_service_core::service::general_agent::binding_wait::wait_for_session_binding(
        deadline,
        || {
            svc.mux
                .read()
                .get_tab(tab_id)
                .and_then(|tab| tab.agent_session_id.clone())
                .filter(|session| !session.trim().is_empty())
        },
    )
    .ok_or_else(|| {
        if svc.mux.read().get_tab(tab_id).is_none() {
            // The tab is confirmed gone: no worker can be alive under it.
            DispatchWaitFailure::Definitive(format!(
                "spawned tab '{tab_id}' was removed before session binding"
            ))
        } else {
            DispatchWaitFailure::Uncertain(format!(
                "spawned tab '{tab_id}' did not bind a session before the deadline"
            ))
        }
    })
}
