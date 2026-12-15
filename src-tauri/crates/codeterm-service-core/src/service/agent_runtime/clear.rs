use super::engine::Session;
use crate::service::ServiceContext;

pub const WORKING: &str = "The agent is working. Stop it or wait, then clear.";
pub const BACKGROUND_WORK: &str = "Background work is running. Stop it or wait, then clear.";
pub const QUESTION: &str = "Answer the question first, then clear.";
pub const MESSAGE: &str = "A message is still being sent. Wait for it, then clear.";
pub const MOVED: &str = "This chat already shows another conversation. Look at it, then try again.";
pub const TASK_BOUND: &str = "This chat works on a task and needs its history. Open a new chat.";
pub const UNSUPPORTED: &str = "This agent can't clear its context here. Open a new chat instead.";
pub const EXTRA_INPUT: &str = "/clear takes no text after it";

pub fn refusal_code(reason: &str) -> Option<&'static str> {
    match reason {
        WORKING => Some("clear_agent_working"),
        BACKGROUND_WORK => Some("clear_background_work"),
        QUESTION => Some("clear_waiting_for_answer"),
        MESSAGE => Some("clear_message_in_flight"),
        MOVED => Some("clear_conversation_moved"),
        TASK_BOUND => Some("clear_task_bound"),
        UNSUPPORTED => Some("clear_unsupported"),
        EXTRA_INPUT => Some("clear_extra_input"),
        _ => None,
    }
}

pub fn refusal_json(reason: &str) -> String {
    match refusal_code(reason) {
        Some(code) => serde_json::json!({
            "ok": false,
            "error": {
                "code": code,
                "message": reason,
            }
        })
        .to_string(),
        None => reason.to_owned(),
    }
}

pub(super) fn is_command(text: &str) -> bool {
    text.split_whitespace()
        .next()
        .is_some_and(|word| word.eq_ignore_ascii_case("/clear"))
}

/// Why `/clear` must leave this chat alone. The caller holds the session gate, so no send can start meanwhile.
pub(super) fn refusal(
    svc: &ServiceContext,
    tab_id: &str,
    session: Option<&Session>,
    thread: Option<&str>,
) -> Option<&'static str> {
    let background = {
        let mux = svc.mux.read();
        match mux.get_tab(tab_id) {
            Some(tab) if tab.agent_session_id.as_deref() == thread => {
                crate::service::background_work::has_active_for_tab(tab)
            }
            _ => return Some(MOVED),
        }
    };
    if session.is_some_and(|session| !session.prompts.lock().is_empty()) {
        return Some(QUESTION);
    }
    if session.is_some_and(super::restart::model_restart_busy) {
        return Some(WORKING);
    }
    if background {
        return Some(BACKGROUND_WORK);
    }
    let held = svc
        .pending_delivery_payloads
        .user_sends
        .queued(tab_id)
        .map_or(true, |queued| {
            queued.iter().any(|record| !record.held_after_stop)
        });
    (held || svc.chat_send_ledger.has_unsettled_update_input(tab_id)).then_some(MESSAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_refusals_keep_plain_text_and_map_to_typed_codes() {
        for (text, expected_code) in [
            (WORKING, "clear_agent_working"),
            (BACKGROUND_WORK, "clear_background_work"),
            (QUESTION, "clear_waiting_for_answer"),
            (MESSAGE, "clear_message_in_flight"),
            (MOVED, "clear_conversation_moved"),
            (TASK_BOUND, "clear_task_bound"),
            (UNSUPPORTED, "clear_unsupported"),
            (EXTRA_INPUT, "clear_extra_input"),
        ] {
            assert!(!text.trim_start().starts_with('{'), "{text}");
            assert_eq!(refusal_code(text), Some(expected_code));
            let parsed: serde_json::Value =
                serde_json::from_str(&refusal_json(text)).expect("http json");
            assert_eq!(parsed["error"]["code"], expected_code);
            assert_eq!(parsed["error"]["message"], text);
        }
        assert_eq!(refusal_code("other"), None);
        assert_eq!(refusal_json("other"), "other");
    }
}
