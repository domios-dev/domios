use super::*;
use codeterm_types::agent::chat_types::MessageBlock;
use serde_json::json;

fn tool_use(status: &str) -> RichMessage {
    RichMessage {
        role: "assistant".into(),
        blocks: vec![MessageBlock {
            kind: "tool_use".into(),
            data: json!({"id": "tool-1", "name": "Bash", "tool_status": status}),
        }],
        ..Default::default()
    }
}

#[test]
fn tool_use_lifecycle_status_reaches_chat_msg_tool_status() {
    for (status, error) in [
        ("running", None),
        ("completed", Some(false)),
        ("failed", Some(true)),
        ("interrupted", None),
    ] {
        let msgs = rich_to_chat_msgs(&tool_use(status), 0);
        assert_eq!(msgs[0].tool_status.as_deref(), Some(status), "{status}");
        assert_eq!(msgs[0].tool_error, error, "{status}");
    }
}

#[test]
fn legacy_success_and_error_keep_tool_error_without_lifecycle_status() {
    for (status, error) in [("success", Some(false)), ("error", Some(true))] {
        let msgs = rich_to_chat_msgs(&tool_use(status), 0);
        assert_eq!(msgs[0].tool_status, None, "{status}");
        assert_eq!(msgs[0].tool_error, error, "{status}");
    }
}
