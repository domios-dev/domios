use super::*;
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::{json, Map, Value};

pub(super) async fn record(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    request: &RpcId,
    detail: Option<&Value>,
    value: &str,
) -> Result<(), RuntimeFailure> {
    let Some(questions) = super::super::question_answers::asked(detail) else {
        return Ok(());
    };
    let Ok(reply) = serde_json::from_str::<Value>(value) else {
        return Ok(());
    };
    if reply.get("action").and_then(Value::as_str) != Some("answer") {
        return Ok(());
    }
    let Some(given) = reply.get("answers").and_then(Value::as_object) else {
        return Ok(());
    };
    let Some(thread) = context.thread_id.as_deref() else {
        return Ok(());
    };
    let mut answers = Map::new();
    let mut asked = Vec::new();
    for question in questions {
        let Some(answer) = given.get(&question.id) else {
            return Ok(());
        };
        answers.insert(
            question.question.clone(),
            if question.secret {
                Value::String("Hidden answer".into())
            } else {
                answer.clone()
            },
        );
        asked.push(json!({"question":question.question,"secret":question.secret}));
    }
    let at = crate::delayed_send::now_ms();
    let item = ChatMsg {
        id: format!("answered-question:{}", request_token(context, request)),
        kind: "tool_call".into(),
        tool_name: Some("question".into()),
        tool_status: Some("completed".into()),
        tool_flow_id: context.active_turn_id.clone(),
        tool_input: Some(json!({"questions":asked,"answers":answers})),
        timestamp: Some(chrono::Utc::now().to_rfc3339()),
        ..Default::default()
    };
    super::super::subscriber::publish_host_rows(
        svc,
        session,
        context.epoch,
        thread,
        vec![item],
        at,
    )
    .await?;
    super::super::transcript::persist(session).await;
    Ok(())
}
