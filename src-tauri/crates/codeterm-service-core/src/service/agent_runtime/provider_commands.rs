//! Keeps the provider's own commands, such as a person's skills, in the composer menu.

use super::{engine, model::RuntimeFailure};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeAuthState, RuntimeOperation, RuntimeResult};
use std::sync::Arc;

const LIST_METHOD: &str = "skills/list";
const LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Reads the list in the background after the start gate settles; a provider without one is left alone.
pub(super) fn refresh(svc: &ServiceContext, session: &Arc<engine::Session>) {
    let context = session.context.lock().clone();
    let operation = RuntimeOperation::Control {
        thread_id: context.thread_id,
        action: "commands".into(),
        value: serde_json::Value::Null,
    };
    let supported = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| super::model::permits(&capability, &operation, LIST_METHOD));
    if !supported {
        return;
    }
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            if let Err(reason) = read(&owner, &session, context.epoch, operation).await {
                log::debug!("Provider command list unavailable: {reason}");
            }
        });
    drop(crate::async_runtime::spawn(task));
}

/// Another account can have other models, so the running agent is asked again.
pub(super) fn refresh_models(svc: &ServiceContext, session: &Arc<engine::Session>) {
    let epoch = session.context.lock().epoch;
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            let wait = super::controls::GATE_WAIT;
            let Ok(Ok(_permit)) = tokio::time::timeout(wait, session.gate.acquire()).await else {
                return;
            };
            if engine::validate_binding(&owner, &session).is_err()
                || session.context.lock().epoch != epoch
            {
                return;
            }
            if let Err(reason) = super::controls::refresh_service_tiers(&owner, &session).await {
                log::debug!("Model list after sign-in unavailable: {reason}");
            }
        });
    drop(crate::async_runtime::spawn(task));
}

/// A new sign-in in a loaded session; the first load reads the list by itself.
pub(super) fn models_may_differ(
    previous: &RuntimeAuthState,
    now: &RuntimeAuthState,
    authority_changed: bool,
    loaded: bool,
) -> bool {
    loaded
        && matches!(now, RuntimeAuthState::SignedIn)
        && (authority_changed || matches!(previous, RuntimeAuthState::SignedOut))
}

async fn read(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    epoch: u64,
    operation: RuntimeOperation,
) -> Result<(), RuntimeFailure> {
    let permit = tokio::time::timeout(std::time::Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| RuntimeFailure::Deadline)?
        .map_err(|_| RuntimeFailure::Superseded)?;
    engine::validate_binding(svc, session)?;
    if session.context.lock().epoch != epoch {
        return Err(RuntimeFailure::Superseded);
    }
    let process = session
        .process
        .lock()
        .clone()
        .ok_or(RuntimeFailure::PipeEof)?;
    // Release the gate before the RPC so an unresponsive agent never blocks user sends or Stop.
    drop(permit);
    match tokio::time::timeout(
        LIST_TIMEOUT,
        engine::run(svc, &session.provider, session, &process, operation),
    )
    .await
    .map_err(|_| RuntimeFailure::Deadline)??
    {
        RuntimeResult::Done => Ok(()),
        _ => Err(RuntimeFailure::HookFailed(
            "Command list returned an invalid result".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use RuntimeAuthState::{SignedIn, SignedOut, Unknown};

    #[test]
    fn only_a_new_sign_in_of_a_loaded_session_asks_for_the_models_again() {
        assert!(models_may_differ(&SignedOut, &SignedIn, false, true));
        assert!(models_may_differ(&SignedIn, &SignedIn, true, true));
        assert!(!models_may_differ(&SignedIn, &SignedIn, false, true));
        assert!(!models_may_differ(&SignedOut, &SignedIn, true, false));
        assert!(!models_may_differ(&SignedIn, &SignedOut, true, true));
        assert!(!models_may_differ(&SignedOut, &Unknown, true, true));
    }
}
