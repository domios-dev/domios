//! Interrupted and model-switch timeline rows of a structured runtime, written by the host
//! from its own facts so no provider has to record them.

use super::engine::{self, Session};
use super::events::{self, RuntimeEvent};
use crate::service::ServiceContext;
use codeterm_types::agent::chat_types::ChatMsg;

const INTERRUPTED: &str = "turn_interrupted";
// A provider's own interruption record, rendered as the same marker.
const ABORTED: &str = "turn_aborted";
const MODEL_SWITCH: &str = "model_switch";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Marker<'a> {
    Interrupted { turn: Option<&'a str> },
    ModelSwitch { model: &'a str },
}

fn subtype_is(row: &ChatMsg, wanted: &[&str]) -> bool {
    row.system_subtype
        .as_deref()
        .is_some_and(|subtype| wanted.contains(&subtype))
}

/// The row to append, unless `history` (oldest first) already marks this event. Host and
/// provider evidence of one event share a turn, or name a model with no user row between.
pub(super) fn marker_row<'a>(
    history: impl DoubleEndedIterator<Item = &'a ChatMsg> + Clone,
    marker: &Marker<'_>,
    at: u64,
) -> Option<ChatMsg> {
    let mut recent = history.clone().rev().take_while(|row| row.kind != "user");
    let duplicate = match marker {
        Marker::Interrupted { turn: Some(turn) } => {
            history.clone().any(|row| {
                subtype_is(row, &[INTERRUPTED, ABORTED])
                    && row.tool_flow_id.as_deref() == Some(*turn)
            }) || recent
                .any(|row| subtype_is(row, &[INTERRUPTED, ABORTED]) && row.tool_flow_id.is_none())
        }
        Marker::Interrupted { turn: None } => {
            recent.any(|row| subtype_is(row, &[INTERRUPTED, ABORTED]))
        }
        Marker::ModelSwitch { model } => recent
            .find(|row| subtype_is(row, &[MODEL_SWITCH]))
            .is_some_and(|row| {
                row.tool_input
                    .as_ref()
                    .and_then(|input| input["model"].as_str())
                    == Some(*model)
            }),
    };
    if duplicate {
        return None;
    }
    let timestamp = chrono::DateTime::from_timestamp_millis(at as i64).map(|at| at.to_rfc3339());
    let mut row = ChatMsg {
        kind: "system".into(),
        timestamp,
        ..ChatMsg::default()
    };
    match marker {
        Marker::Interrupted { turn } => {
            row.id = match turn {
                Some(turn) => format!("turn-interrupted:{turn}"),
                None => format!("turn-interrupted:at-{at}"),
            };
            row.system_subtype = Some(INTERRUPTED.into());
            row.tool_flow_id = turn.map(str::to_owned);
        }
        Marker::ModelSwitch { model } => {
            row.id = format!("model-switch:{at}:{model}");
            row.system_subtype = Some(MODEL_SWITCH.into());
            row.tool_input = Some(serde_json::json!({"action": "switched", "model": model}));
        }
    }
    Some(row)
}

/// Appends and publishes the marker on the session's bound thread; false when already marked.
pub(super) fn append(svc: &ServiceContext, session: &Session, marker: Marker<'_>, at: u64) -> bool {
    let context = session.context.lock().clone();
    let Some(thread) = context.thread_id.as_deref() else {
        return false;
    };
    let (row, cursor) = {
        let mut cache = session.cache.lock();
        let Some(row) = marker_row(cache.rows(), &marker, at) else {
            return false;
        };
        let row = cache.reconcile_live(row, at);
        let cursor = cache.items_cursor_for(&row);
        (row, cursor)
    };
    publish(svc, session, &context, thread, row, &cursor);
    true
}

/// Rewrites a row the chat already holds, so the change is also there after a reload.
pub(super) fn update(
    svc: &ServiceContext,
    session: &Session,
    id: &str,
    change: impl FnOnce(&mut ChatMsg),
) -> bool {
    let context = session.context.lock().clone();
    let Some(thread) = context.thread_id.as_deref() else {
        return false;
    };
    let (row, cursor) = {
        let mut cache = session.cache.lock();
        let Some(mut row) = cache.rows().find(|row| row.id == id).cloned() else {
            return false;
        };
        change(&mut row);
        let row = cache.reconcile_live(row, chrono::Utc::now().timestamp_millis().max(0) as u64);
        let cursor = cache.items_cursor_for(&row);
        (row, cursor)
    };
    publish(svc, session, &context, thread, row, &cursor);
    true
}

fn publish(
    svc: &ServiceContext,
    session: &Session,
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
    thread: &str,
    row: ChatMsg,
    cursor: &str,
) {
    events::fold(
        &mut session.maps.lock(),
        context.epoch,
        &RuntimeEvent::ItemUpdated {
            thread_id: thread.into(),
            item: row.clone(),
        },
    );
    crate::service::tab_chat::structured_sink::emit_cached_runtime_chat_msgs(
        svc.ui.as_ref(),
        &context.tab_id,
        &[row],
        Some(cursor),
        Some(thread),
        Some(&context.binding_nonce),
    );
}

/// Alias resolution (short alias -> concrete model id) is the same model, not a switch.
/// Two distinct concrete versions in one family still count as a real switch.
pub(super) fn same_model_for_marker(
    registry: &crate::agent::registry::AgentRegistry,
    provider: &str,
    previous: &str,
    current: &str,
) -> bool {
    let prev = previous.trim();
    let curr = current.trim();
    if prev.eq_ignore_ascii_case(curr) {
        return true;
    }
    if crate::service::spawn::catalogue_models_match(registry, provider, prev, curr) {
        return true;
    }
    let norm_prev = crate::service::spawn::normalize_session_model(prev);
    let norm_curr = crate::service::spawn::normalize_session_model(curr);
    norm_prev.eq_ignore_ascii_case(&norm_curr)
        && (prev.eq_ignore_ascii_case(&norm_prev) || curr.eq_ignore_ascii_case(&norm_curr))
}

/// A model change the host applied to a runtime tab. Blocks on the transcript write, so
/// only synchronous control paths may call it.
pub fn model_switched(svc: &ServiceContext, tab: &str, previous: Option<&str>, current: &str) {
    if current.is_empty() {
        return;
    }
    let Some(session) = engine::for_tab(tab) else {
        return;
    };
    if previous.is_some_and(|prev| {
        same_model_for_marker(&svc.agent_registry, &session.provider, prev, current)
    }) {
        return;
    }
    let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
    // The confirmed settings may already have marked it; the write still has to reach disk.
    append(svc, &session, Marker::ModelSwitch { model: current }, at);
    crate::async_runtime::block_on(super::transcript::persist(&session));
}

#[cfg(test)]
mod tests;
