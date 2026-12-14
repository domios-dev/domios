use super::engine::Session;
use crate::service::ServiceContext;

pub const WORKING: &str = "The agent is still working. Stop it first or open a new chat.";
const QUESTION: &str =
    "The agent is waiting for your answer to a question. Answer it first or open a new chat.";
const MESSAGE: &str =
    "A message in this chat is still waiting or not confirmed. Wait for it or open a new chat.";
const MOVED: &str = "This chat already shows another conversation. Look at it, then try again.";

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
