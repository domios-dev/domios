//! Starts the provider's own code review on the tab's current thread.

use super::{engine, model::RuntimeFailure};
use crate::service::{messenger::WorkOrigin, ServiceContext};
use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeOperation, RuntimeResult};
use serde::Deserialize;
use serde_json::{json, Value};

const MAX_ARGUMENT_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub action: Action,
    pub thread_id: String,
    pub binding_nonce: String,
    pub epoch: u64,
    /// What the person typed after the command; the provider decides what it means.
    pub argument: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Review,
}

/// A review replaces the running turn, so it starts only while the agent is free.
fn admit(context: &RuntimeContext, request: &Request) -> Result<(), &'static str> {
    if context.thread_id.as_ref() != Some(&request.thread_id)
        || context.binding_nonce != request.binding_nonce
        || context.epoch != request.epoch
    {
        return Err("The session changed. Send /review again.");
    }
    if context.active_turn_id.is_some() {
        return Err("The agent is still working. Wait until it finishes or stop it, then send /review again.");
    }
    if request.argument.len() > MAX_ARGUMENT_BYTES {
        return Err("The review instructions are too long.");
    }
    Ok(())
}

pub async fn operate(svc: &ServiceContext, tab: &str, request: Request) -> Result<Value, String> {
    svc.require_managed_send_allowed(tab, None)?;
    let session = engine::for_tab(tab).ok_or("The agent is not running")?;
    let _permit = tokio::time::timeout(super::controls::GATE_WAIT, session.gate.acquire())
        .await
        .map_err(|_| super::declared_controls::RUNTIME_BUSY_MESSAGE)?
        .map_err(|_| "The agent is not running")?;
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    if !session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return Err("The agent is still starting. Send /review again in a moment.".into());
    }
    admit(&session.context.lock(), &request)?;
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("The agent is not running")?;
    let (result, _) = engine::run_submit_with_origin(
        svc,
        &session,
        &process,
        RuntimeOperation::Control {
            thread_id: Some(request.thread_id),
            action: "review".into(),
            value: json!({"argument":request.argument}),
        },
        WorkOrigin::Owner,
    )
    .await;
    match result {
        Ok(RuntimeResult::Done) => Ok(json!({"ok":true,"status":"requested"})),
        Err(RuntimeFailure::Deadline) => Err(
            "The agent did not confirm the review. Check the chat before you send it again.".into(),
        ),
        Err(RuntimeFailure::Refused(reason)) => Err(reason),
        Err(error) => Err(error.to_string()),
        Ok(_) => Err("The agent did not confirm the review".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_review_needs_the_same_session_and_a_free_agent() {
        let request: Request = serde_json::from_value(json!({"action":"review",
            "threadId":"root","bindingNonce":"nonce","epoch":3,"argument":"branch main"}))
        .unwrap();
        let mut context = RuntimeContext {
            thread_id: Some("root".into()),
            binding_nonce: "nonce".into(),
            epoch: 3,
            ..Default::default()
        };
        assert!(admit(&context, &request).is_ok());
        context.active_turn_id = Some("turn".into());
        assert!(admit(&context, &request).is_err());
        context.active_turn_id = None;
        context.epoch = 4;
        assert!(admit(&context, &request).is_err());
    }
}
