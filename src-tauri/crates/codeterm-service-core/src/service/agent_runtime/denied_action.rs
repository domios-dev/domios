use super::engine;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeOperation, RuntimeResult};
use codeterm_types::agent::chat_types::ChatMsg;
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
    /// The chat row that offered the approval.
    pub message_id: String,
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
    let message_id = request.message_id.clone();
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
    super::chat_markers::update(svc, &session, &message_id, mark_approved);
    Ok(json!({"ok":true}))
}

fn mark_approved(row: &mut ChatMsg) {
    if row.system_subtype.as_deref() != Some("action_denied") {
        return;
    }
    if let Some(input) = row.tool_input.as_mut().and_then(Value::as_object_mut) {
        input.insert("approved".into(), json!(true));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_providers_description_reaches_the_control_unchanged() {
        let approval = json!({"threadId":"child","event":{"id":"review","status":"denied"}});
        let request: Request = serde_json::from_value(json!({"action":"approveDenied",
            "threadId":"root","bindingNonce":"nonce","epoch":3,"messageId":"row","approval":approval}))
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

    #[test]
    fn only_a_blocked_action_is_marked_and_its_words_stay() {
        let mut row = ChatMsg {
            system_subtype: Some("action_denied".into()),
            tool_input: Some(json!({"title":"opaque"})),
            ..ChatMsg::default()
        };
        mark_approved(&mut row);
        assert_eq!(
            row.tool_input,
            Some(json!({"title":"opaque","approved":true}))
        );
        row.system_subtype = Some("other".into());
        row.tool_input = Some(json!({}));
        mark_approved(&mut row);
        assert_eq!(row.tool_input, Some(json!({})));
    }
}
