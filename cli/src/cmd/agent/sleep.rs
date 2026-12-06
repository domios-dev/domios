use crate::client::SocketClient;
use crate::cmd::print::{exit_with_cli_error, print_json, CliError};
use crate::resolve_tab;

pub(super) fn render_sleep_success(val: &serde_json::Value, tab_id: &str) -> String {
    let resolved = val
        .get("tab_id")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty())
        .unwrap_or(tab_id);
    match val
        .get("session_id")
        .and_then(serde_json::Value::as_str)
        .filter(|sid| !sid.is_empty())
    {
        Some(sid) => format!(
            "Tab {resolved} is now asleep (session_id={sid}); open it or send to it to wake"
        ),
        None => format!("Tab {resolved} is now asleep; open it or send to it to wake"),
    }
}

pub(super) fn handle(client: &mut SocketClient, tab: Option<String>, json: bool) {
    let tab_id = resolve_tab(client, tab);
    match client.call_detailed("tab.sleep", Some(serde_json::json!({ "tab_id": tab_id }))) {
        Ok(val) => {
            if json {
                print_json(&val);
            } else {
                println!("{}", render_sleep_success(&val, &tab_id));
            }
        }
        Err(error) => {
            exit_with_cli_error(json, &CliError::from(error));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_sleep_success_includes_resolved_tab_and_session_id() {
        let with_session = render_sleep_success(
            &serde_json::json!({
                "ok": true,
                "tab_id": "abc12345",
                "session_id": "sess-99",
                "frozen": true
            }),
            "abc",
        );
        assert!(with_session.contains("abc12345"));
        assert!(with_session.contains("session_id=sess-99"));

        let without_session = render_sleep_success(
            &serde_json::json!({
                "ok": true,
                "tab_id": "abc12345",
                "session_id": null,
                "frozen": true
            }),
            "abc",
        );
        assert!(without_session.contains("abc12345"));
        assert!(!without_session.contains("session_id="));
    }
}
