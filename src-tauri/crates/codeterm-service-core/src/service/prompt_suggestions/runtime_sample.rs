use crate::service::agent_runtime::{engine::Session, rpc::Client};
use codeterm_plugin::agent_runtime::RpcCall;
use serde_json::{json, Value};
use std::time::Duration;

const THREAD_SAMPLE_METHOD: &str = "thread/sample";
const THREAD_SAMPLE_PROMPT: &str = "Predict the next message the user will send in this conversation. Reply with only that message, written in the user's language and style, in 2 to 12 words. Do not use tools. If there is no clear next step, reply with nothing.";
const THREAD_SAMPLE_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) fn supports_thread_sample(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .as_ref()
        .and_then(|provider| provider.agent_runtime())
        .and_then(|cap| cap.request_methods.get("control").cloned())
        .is_some_and(|methods| methods.iter().any(|method| method == THREAD_SAMPLE_METHOD))
}

pub(crate) async fn sample_turn(
    session: &Session,
    thread_id: &str,
    turn_id: &str,
) -> Option<String> {
    if !supports_thread_sample(session) {
        return None;
    }
    let process = session.process.lock().clone()?;
    if process.ended.borrow().is_some() {
        return None;
    }
    sample_turn_via_client(&process.client, thread_id, turn_id).await
}

pub(crate) async fn sample_turn_via_client(
    client: &Client,
    thread_id: &str,
    turn_id: &str,
) -> Option<String> {
    let call = RpcCall {
        method: THREAD_SAMPLE_METHOD.to_string(),
        params: json!({
            "threadId": thread_id,
            "expectedTurnId": turn_id,
            "prompt": THREAD_SAMPLE_PROMPT,
            "effort": "low",
        }),
        target: None,
    };
    match client
        .request_with_timeout(&call, THREAD_SAMPLE_TIMEOUT)
        .await
    {
        Ok(Ok(value)) => {
            let text = value.get("text").and_then(Value::as_str)?;
            super::filter::accept_suggestion(text)
        }
        Ok(Err(rpc_error)) => {
            log::debug!(
                "[prompt-suggestion] thread/sample rpc error code={} message={}",
                rpc_error.code,
                rpc_error.message
            );
            None
        }
        Err(runtime_error) => {
            log::debug!("[prompt-suggestion] thread/sample failed: {runtime_error}");
            None
        }
    }
}
