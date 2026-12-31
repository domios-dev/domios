use super::super::chat_markers::{self, Marker};
use super::super::engine::{self, Session};
use super::super::events::{self, RuntimeEvent};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeTurnDetail, RuntimeTurnState};
use codeterm_types::agent::chat_types::ChatMsg;
use codeterm_types::pty::TimelineState;

/// A degraded runtime can no longer report a turn end, so nothing may keep waiting on one.
pub(in crate::service::agent_runtime) fn release_lost_turn(
    svc: &ServiceContext,
    session: &Session,
) {
    let (expired, turn) = {
        let mut context = session.context.lock();
        context.active_turns.clear();
        let turn = context.active_turn_id.take();
        (context.clone(), turn)
    };
    let cleared_compacting = session.compaction.lock().clear_compacting();
    session.state.lock().tool_boundary.clear();
    super::super::prompt_answers::expire(svc, session, &expired);
    let Some(thread) = expired.thread_id else {
        if cleared_compacting {
            svc.wake_user_owner_on_state_change(&expired.tab_id);
        }
        return;
    };
    let tab = expired.tab_id;
    let shown_active = svc
        .mux
        .read()
        .get_tab(&tab)
        .and_then(|target| target.agent_state.as_ref())
        .is_some_and(|live| live.state != TimelineState::Idle);
    if turn.is_none() && !shown_active {
        if cleared_compacting {
            svc.wake_user_owner_on_state_change(&tab);
        }
        return;
    }
    if turn.is_some() {
        engine::record_completed_turn(session, &thread, turn.as_deref());
        // A provider may name no turn on its tool rows, and nothing can report any of them now.
        settle_replaced_session(svc, session);
    }
    let detail = turn.is_some().then_some(RuntimeTurnDetail::Failed);
    let live =
        crate::agent::state_verdict::live_state_for_runtime(&RuntimeTurnState::Idle, detail, None);
    crate::agent::state_verdict::apply_live(&svc.mux, &tab, &thread, live);
    svc.mark_agent_turn_complete(&tab);
}

pub(in crate::service::agent_runtime) fn reconcile_finished_item(
    session: &Session,
    thread: &str,
    item: &mut ChatMsg,
) {
    if item.tool_status.as_deref() != Some("running")
        || !item
            .tool_flow_id
            .as_deref()
            .is_some_and(|turn| session.completions.lock().contains(thread, turn))
    {
        return;
    }
    let cache = session.cache.lock();
    let previous = cache.get(&item.id).filter(|row| {
        row.tool_status
            .as_deref()
            .is_some_and(|status| status != "running")
    });
    item.tool_status = previous
        .and_then(|row| row.tool_status.clone())
        .or_else(|| Some("interrupted".into()));
    item.tool_completed_at_ms = previous.and_then(|row| row.tool_completed_at_ms);
    item.tool_interrupted = previous.map_or(Some(true), |row| row.tool_interrupted);
}

pub(super) fn prepare(
    svc: &ServiceContext,
    session: &Session,
    at: u64,
    event: &mut RuntimeEvent,
) -> bool {
    if let RuntimeEvent::ItemUpdated { thread_id, item } = event {
        reconcile_finished_item(session, thread_id, item);
        // Providers forget finished tools, so only the host can tell a late start from a new one.
        return !session.cache.lock().reopens(item);
    }
    let RuntimeEvent::TurnUpdated {
        thread_id,
        turn_id,
        state,
        detail,
        ..
    } = event
    else {
        return true;
    };
    let context = session.context.lock().clone();
    let root = context.thread_id.as_ref() == Some(thread_id);
    let current = if root {
        context.active_turn_id.as_deref()
    } else {
        context
            .active_turns
            .iter()
            .find(|turn| &turn.thread_id == thread_id)
            .map(|turn| turn.turn_id.as_str())
    };
    if turn_id.is_none() {
        *turn_id = current.map(str::to_string);
    }
    if !matches!(state, RuntimeTurnState::Idle) {
        if turn_id
            .as_deref()
            .is_some_and(|turn| session.completions.lock().contains(thread_id, turn))
            || (matches!(state, RuntimeTurnState::Working)
                && turn_id.is_none()
                && !matches!(detail, Some(RuntimeTurnDetail::Compacting)))
        {
            return false;
        }
        if let Some(previous) = current.filter(|previous| Some(*previous) != turn_id.as_deref()) {
            engine::record_completed_turn(session, thread_id, Some(previous));
            if root {
                settle_tools(svc, session, Some(previous), true, "abandoned", at);
            }
        }
    } else if root {
        // A reply or a history read may report an end that its own event already reported.
        if turn_id.as_deref().is_some_and(|turn| {
            current != Some(turn) && session.completions.lock().contains(thread_id, turn)
        }) {
            return false;
        }
        let include_unscoped =
            super::super::model::accepts_turn_transition(current, turn_id.as_deref(), state);
        settle_tools(
            svc,
            session,
            turn_id.as_deref(),
            include_unscoped,
            "interrupted",
            at,
        );
        // Only a turn seen running: a replayed past outcome must not mark the tail.
        let running = current.is_some() && current == turn_id.as_deref();
        if running && matches!(detail, Some(RuntimeTurnDetail::Interrupted)) {
            let marker = Marker::Interrupted {
                turn: turn_id.as_deref(),
            };
            chat_markers::append(svc, session, marker, at);
        }
    }
    true
}

/// A session being replaced can no longer report its tools, so none of them stays running.
pub(in crate::service::agent_runtime) fn settle_replaced_session(
    svc: &ServiceContext,
    session: &Session,
) {
    let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
    settle_tools(svc, session, None, true, "interrupted", at);
}

pub(super) fn should_settle_tool(
    row: &ChatMsg,
    turn: Option<&str>,
    include_unscoped: bool,
) -> bool {
    let backgrounded = row
        .tool_input
        .as_ref()
        .and_then(|input| input.get("background_is_backgrounded"))
        .and_then(serde_json::Value::as_bool)
        == Some(true);
    row.tool_status.as_deref() == Some("running")
        && match (turn, row.tool_flow_id.as_deref()) {
            (None, _) => true,
            (Some(_), _) if backgrounded => false,
            (Some(ended), Some(flow)) => flow == ended,
            (Some(_), None) => include_unscoped,
        }
}

pub(super) fn settle_tools(
    svc: &ServiceContext,
    session: &Session,
    turn: Option<&str>,
    include_unscoped: bool,
    status: &str,
    at: u64,
) {
    let context = session.context.lock().clone();
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    let rows = {
        let mut cache = session.cache.lock();
        cache
            .snapshot()
            .into_iter()
            .filter(|row| should_settle_tool(row, turn, include_unscoped))
            .map(|mut row| {
                row.tool_status = Some(status.into());
                row.tool_interrupted = Some(true);
                row.tool_completed_at_ms = Some(at);
                let item = cache.reconcile_live(row, at);
                let cursor = cache.items_cursor_for(&item);
                (item, cursor)
            })
            .collect::<Vec<_>>()
    };
    if rows.is_empty() {
        return;
    }
    for (item, _) in &rows {
        events::fold(
            &mut session.maps.lock(),
            context.epoch,
            &RuntimeEvent::ItemUpdated {
                thread_id: thread.into(),
                item: item.clone(),
            },
        );
    }
    for (row, cursor) in rows {
        crate::service::tab_chat::structured_sink::emit_cached_runtime_chat_msgs(
            svc.ui.as_ref(),
            &context.tab_id,
            &[row],
            Some(&cursor),
            Some(thread),
            Some(&context.binding_nonce),
        );
    }
}
