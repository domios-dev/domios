use super::*;

fn row(kind: &str, content: &str) -> ChatMsg {
    ChatMsg {
        kind: kind.into(),
        content: content.into(),
        ..Default::default()
    }
}

#[test]
fn folds_consecutive_tool_calls_results_and_interleaved_thinking_into_one_visible_row() {
    let mut rows = Vec::new();
    for _ in 0..12 {
        rows.push(row("tool_call", ""));
        rows.push(row("tool_result", "ok"));
        rows.push(row("thinking", "checking..."));
    }
    rows.push(row("custom", "report"));
    rows.push(row("assistant", "done"));
    assert_eq!(rows.len(), 38);
    assert_eq!(visible_row_count(&rows), 3);
}

#[test]
fn counts_each_user_assistant_and_system_marker_row() {
    let rows = vec![
        row("user", "hi"),
        row("assistant", "hello"),
        row("system", "context compacted"),
        row("tool_flow", "start"),
        row("tool_call", ""),
        row("tool_result", ""),
        row("tool_flow", "end"),
        row("assistant", "summary"),
    ];
    assert_eq!(visible_row_count(&rows), 5);
    assert!(has_conversation_message(&rows));
}
