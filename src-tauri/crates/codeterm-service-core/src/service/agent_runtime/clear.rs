use super::engine::Session;
use crate::service::ServiceContext;

pub const WORKING: &str = r#"{"ok":false,"error":{"code":"clear_agent_working","message":"The agent is working. Stop it or wait, then clear."}}"#;
pub const QUESTION: &str = r#"{"ok":false,"error":{"code":"clear_waiting_for_answer","message":"Answer the question first, then clear."}}"#;
pub const MESSAGE: &str = r#"{"ok":false,"error":{"code":"clear_message_in_flight","message":"A message is still being sent. Wait for it, then clear."}}"#;
pub const MOVED: &str = r#"{"ok":false,"error":{"code":"clear_conversation_moved","message":"This chat already shows another conversation. Look at it, then try again."}}"#;
pub const TASK_BOUND: &str = r#"{"ok":false,"error":{"code":"clear_task_bound","message":"This chat works on a task and needs its history. Open a new chat."}}"#;
pub const UNSUPPORTED: &str = r#"{"ok":false,"error":{"code":"clear_unsupported","message":"This agent can't clear its context here. Open a new chat instead."}}"#;
pub const EXTRA_INPUT: &str = r#"{"ok":false,"error":{"code":"clear_extra_input","message":"/clear takes no text after it"}}"#;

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
                !tab.provider_signals.background.running.is_empty()
            }
            _ => return Some(MOVED),
        }
    };
    if session.is_some_and(|session| !session.prompts.lock().is_empty()) {
        return Some(QUESTION);
    }
    if background || session.is_some_and(super::restart::model_restart_busy) {
        return Some(WORKING);
    }
    let held = svc
        .pending_delivery_payloads
        .user_sends
        .queued(tab_id)
        .map_or(true, |queued| !queued.is_empty());
    (held || svc.chat_send_ledger.has_unsettled_update_input(tab_id)).then_some(MESSAGE)
}
