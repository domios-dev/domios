use super::engine;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeOperation, RuntimeResult};
use serde::Deserialize;
use serde_json::{json, Value};

/// One action the provider's automatic review blocked and the owner allows once.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub action: Action,
    pub thread_id: String,
    pub binding_nonce: String,
    pub epoch: u64,
    /// The provider's own description of the blocked action, returned to it unchanged.
    pub approval: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    ApproveDenied,
}

fn same_session(context: &RuntimeContext, request: &Request) -> bool {
    context.thread_id.as_ref() == Some(&request.thread_id)
        && context.binding_nonce == request.binding_nonce
        && context.epoch == request.epoch
}

fn operation(request: Request) -> RuntimeOperation {
    RuntimeOperation::Control {
        thread_id: Some(request.thread_id),
        action: "approveDenied".into(),
        value: json!({"approval":request.approval}),
    }
}

pub async fn operate(svc: &ServiceContext, tab: &str, request: Request) -> Result<Value, String> {
    let session = engine::for_tab(tab).ok_or("The agent is not running")?;
    let _permit = tokio::time::timeout(super::controls::GATE_WAIT, session.gate.acquire())
        .await
        .map_err(|_| super::declared_controls::RUNTIME_BUSY_MESSAGE)?
        .map_err(|_| "The agent is not running")?;
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    if !same_session(&session.context.lock(), &request) {
        return Err("This blocked action belongs to an earlier session".into());
    }
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("The agent is not running")?;
    let result = engine::run(
        svc,
        &session.provider,
        &session,
        &process,
        operation(request),
    )
    .await
    .map_err(|error| error.to_string())?;
    if !matches!(result, RuntimeResult::Done) {
        return Err("The agent did not confirm the approval".into());
    }
    Ok(json!({"ok":true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_providers_description_reaches_the_control_unchanged() {
        let approval = json!({"threadId":"child","event":{"id":"review","status":"denied"}});
        let request: Request = serde_json::from_value(json!({"action":"approveDenied",
            "threadId":"root","bindingNonce":"nonce","epoch":3,"approval":approval}))
        .unwrap();
        let RuntimeOperation::Control {
            thread_id,
            action,
            value,
        } = operation(request)
        else {
            panic!("approval must be a control");
        };
        assert_eq!(thread_id.as_deref(), Some("root"));
        assert_eq!(action, "approveDenied");
        assert_eq!(value["approval"], approval);
    }
}
