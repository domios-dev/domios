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
    let Ok(reply) = serde_json::from_str::<Value>(value) else {
        return Ok(());
    };
    let action = reply.get("action").and_then(Value::as_str);
    let (questions, given) = match action {
        Some("answer") => (
            super::super::question_answers::asked(detail),
            reply.get("answers"),
        ),
        Some("accept") => (form_questions(detail), reply.get("content")),
        _ => return Ok(()),
    };
    let (Some(questions), Some(given)) = (questions, given.and_then(Value::as_object)) else {
        return Ok(());
    };
    let Some(thread) = context.thread_id.as_deref() else {
        return Ok(());
    };
    let mut answers = Map::new();
    let mut asked = Vec::new();
    for question in questions {
        let Some(answer) = given.get(&question.id) else {
            if action == Some("accept") {
                continue;
            }
            return Ok(());
        };
        answers.insert(
            question.question.clone(),
            if question.secret {
                Value::String("Hidden answer".into())
            } else if answer.is_string() || answer.is_array() {
                answer.clone()
            } else {
                Value::String(answer.to_string())
            },
        );
        asked.push(json!({"question":question.question,"secret":question.secret}));
    }
    if asked.is_empty() {
        return Ok(());
    }
    if context.active_turn_id.as_ref().is_some_and(|turn| {
        session.cache.lock().rows().any(|row| {
            !row.id.starts_with("answered-question:")
                && row.kind == "tool_call"
                && row.tool_flow_id.as_ref() == Some(turn)
                && row
                    .tool_input
                    .as_ref()
                    .and_then(|input| input.get("questions"))
                    .and_then(Value::as_array)
                    .is_some_and(|questions| {
                        asked.iter().all(|asked| {
                            questions
                                .iter()
                                .any(|native| native.get("question") == asked.get("question"))
                        })
                    })
        })
    }) {
        return Ok(());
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

fn form_questions(detail: Option<&Value>) -> Option<Vec<super::super::question_answers::Question>> {
    let form = detail?.get("elicitation")?;
    if form.get("mode")?.as_str()? != "form" {
        return None;
    }
    let message = form
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default();
    Some(form.get("fields")?.as_array()?.iter().filter_map(|field| {
        let name = field.get("name")?.as_str()?;
        let label = field.get("label").or_else(|| field.get("title")).and_then(Value::as_str).unwrap_or(name);
        let question = if message.is_empty() { label.to_owned() } else { format!("{message} · {label}") };
        serde_json::from_value(json!({"id":name,"question":question,"secret":field.get("format").and_then(Value::as_str) == Some("password")})).ok()
    }).collect())
}
