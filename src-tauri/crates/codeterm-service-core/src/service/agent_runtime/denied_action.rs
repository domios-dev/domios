use super::{engine, model::RuntimeFailure};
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
    /// The chat row that offered the approval; what it allows comes from the host's own copy.
    pub message_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    ApproveDenied,
}

const GONE: &str =
    "This blocked action can no longer be approved here. Tell the agent in a message that it may do it.";
const ALREADY: &str = "This action was already approved once.";

fn same_session(context: &RuntimeContext, request: &Request) -> bool {
    context.thread_id.as_ref() == Some(&request.thread_id)
        && context.binding_nonce == request.binding_nonce
        && context.epoch == request.epoch
}

/// Takes the row's single approval, so a second window or click finds it used.
fn claim(row: &mut ChatMsg) -> Result<Value, &'static str> {
    if row.system_subtype.as_deref() != Some("action_denied") {
        return Err(GONE);
    }
    let input = row
        .tool_input
        .as_mut()
        .and_then(Value::as_object_mut)
        .ok_or(GONE)?;
    if input.get("approved") == Some(&Value::Bool(true)) {
        return Err(ALREADY);
    }
    let approval = input.get("approval").cloned().ok_or(GONE)?;
    input.insert("approved".into(), json!(true));
    Ok(approval)
}

/// A clear refusal gives the approval back; after any other failure the agent may already have it.
fn settle(row: &mut ChatMsg, refused: bool) {
    if let Some(input) = row.tool_input.as_mut().and_then(Value::as_object_mut) {
        if refused {
            input.remove("approved");
        } else {
            input.insert("unconfirmed".into(), json!(true));
        }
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
    let mut claimed = Err(GONE);
    super::chat_markers::update(svc, &session, &request.message_id, |row| {
        claimed = claim(row);
    });
    let operation = RuntimeOperation::Control {
        thread_id: Some(request.thread_id),
        action: "approveDenied".into(),
        value: json!({"approval":claimed?}),
    };
    let result = engine::run(svc, &session.provider, &session, &process, operation).await;
    if matches!(result, Ok(RuntimeResult::Done)) {
        // A running turn can try again by itself; a finished one needs a message to start.
        let idle = session.context.lock().active_turn_id.is_none();
        return Ok(json!({"ok":true,"retry":idle}));
    }
    let refused = matches!(
        result,
        Err(RuntimeFailure::Refused(_) | RuntimeFailure::PrewriteRefused(_))
    );
    super::chat_markers::update(svc, &session, &request.message_id, |row| {
        settle(row, refused)
    });
    Err(match result {
        Err(error) => error.to_string(),
        Ok(_) => "The agent did not confirm the approval".into(),
    })
}

#[cfg(test)]
mod tests;
