use serde_json::Value;

/// True for a transcript line that hands the model a request to answer: an owner
/// message or a tool result. Generation time is measured from the last such line.
pub fn line_is_request_input(value: &Value) -> bool {
    let line_type = value.get("type").and_then(Value::as_str);
    let payload = value.get("payload");
    let payload_type = payload
        .and_then(|payload| payload.get("type"))
        .and_then(Value::as_str);
    match (line_type, payload_type) {
        (Some("user"), _) => true,
        // The model call itself, written beside the resume header. Blobs and
        // route lines are not the request.
        (Some("api-request"), _) => true,
        (Some("event_msg"), Some("user_message")) => true,
        (Some("response_item"), Some("function_call_output" | "custom_tool_call_output")) => true,
        (Some("response_item"), Some("message")) => {
            payload.and_then(|payload| payload.get("role")) == Some(&Value::from("user"))
        }
        _ => {
            value.get("role").and_then(Value::as_str) == Some("user")
                || update_kind(value) == Some("user_message_chunk")
        }
    }
}

/// Claude writes this block when a session resumes after compaction. A turn
/// span must not start from an input that sits before it.
pub fn line_is_resume_boundary(value: &Value) -> bool {
    matches!(
        value.get("type").and_then(Value::as_str),
        Some("last-prompt" | "mode" | "permission-mode" | "session-owner")
    )
}

/// True only for the request line, so the header block that follows it in the
/// file does not discard the stamp. `api-request-blob` is the echoed payload.
pub fn line_retains_across_resume(value: &Value) -> bool {
    value.get("type").and_then(Value::as_str) == Some("api-request")
}

fn update_kind(value: &Value) -> Option<&str> {
    value
        .get("params")?
        .get("update")?
        .get("sessionUpdate")?
        .as_str()
}

#[cfg(test)]
mod tests {
    use super::line_is_request_input;
    use serde_json::json;

    #[test]
    fn owner_and_tool_result_lines_are_inputs_and_model_output_is_not() {
        for input in [
            json!({"type":"user","message":{"role":"user"}}),
            json!({"type":"api-request","timestamp":"2026-12-11T13:12:12.561Z"}),
            json!({"type":"event_msg","payload":{"type":"user_message"}}),
            json!({"type":"response_item","payload":{"type":"function_call_output"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user"}}),
            json!({"role":"user","time":{"created":1}}),
            json!({"params":{"update":{"sessionUpdate":"user_message_chunk"}}}),
        ] {
            assert!(line_is_request_input(&input), "{input}");
        }
        for output in [
            json!({"type":"assistant","message":{"role":"assistant"}}),
            json!({"type":"api-request-blob"}),
            json!({"type":"last-prompt"}),
            json!({"type":"mode"}),
            json!({"type":"permission-mode"}),
            json!({"type":"session-owner"}),
            json!({"type":"event_msg","payload":{"type":"agent_message"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant"}}),
            json!({"type":"event_msg","payload":{"type":"token_count"}}),
            json!({"role":"assistant"}),
        ] {
            assert!(!line_is_request_input(&output), "{output}");
        }
    }
}
