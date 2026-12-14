//! Keeps the provider's own commands, such as a person's skills, in the composer menu.

use super::{engine, model::RuntimeFailure};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeOperation, RuntimeResult};
use std::sync::Arc;

const LIST_METHOD: &str = "skills/list";

/// Reads the list behind the session gate; a provider without one is left alone.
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

async fn read(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    epoch: u64,
    operation: RuntimeOperation,
) -> Result<(), RuntimeFailure> {
    let _permit = tokio::time::timeout(std::time::Duration::from_secs(30), session.gate.acquire())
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
    match engine::run(svc, &session.provider, session, &process, operation).await? {
        RuntimeResult::Done => Ok(()),
        _ => Err(RuntimeFailure::HookFailed(
            "Command list returned an invalid result".into(),
        )),
    }
}
