//! Shared capability queries and foreground tool-boundary state for mid-turn batch delivery.

use super::Session;
use codeterm_plugin::agent_runtime::{AgentRuntimeCapability, RuntimeMidTurnReply};
use codeterm_types::agent::chat_types::ChatMsg;
use std::collections::HashSet;

fn runtime_capability(session: &Session) -> Option<AgentRuntimeCapability> {
    session
        .adapter
        .lock()
        .clone()
        .and_then(|adapter| adapter.agent_runtime())
}

pub(in crate::service::agent_runtime) fn holds_busy_submits(session: &Session) -> bool {
    runtime_capability(session).is_some_and(|capability| capability.holds_busy_submits())
}

pub(in crate::service::agent_runtime) fn has_tool_boundary(session: &Session) -> bool {
    runtime_capability(session).is_some_and(|capability| capability.tool_boundary)
}

pub(in crate::service::agent_runtime) fn has_async_compaction(session: &Session) -> bool {
    runtime_capability(session).is_some_and(|capability| capability.async_compaction)
}

pub(in crate::service::agent_runtime) fn accepts_mid_turn_input(session: &Session) -> bool {
    session.state.lock().mid_turn_input
        || runtime_capability(session).is_some_and(|capability| capability.mid_turn_input)
}

pub(in crate::service::agent_runtime) fn effective_mid_turn_reply(
    session: &Session,
) -> RuntimeMidTurnReply {
    let state = session.state.lock();
    if state.mid_turn_input || state.mid_turn_reply != RuntimeMidTurnReply::default() {
        return state.mid_turn_reply;
    }
    drop(state);
    runtime_capability(session).map_or_else(Default::default, |capability| {
        if capability.mid_turn_input {
            capability.mid_turn_reply
        } else {
            RuntimeMidTurnReply::default()
        }
    })
}

pub(in crate::service::agent_runtime) fn proves_withdrawal(session: &Session) -> bool {
    accepts_mid_turn_input(session)
        && runtime_capability(session).is_some_and(|capability| capability.proves_withdrawal)
}

/// Holds new submits while a runtime is compacting, or while a busy-holding runtime has a turn
/// running or waiting.
pub(crate) fn holds_new_submit(session: &Session) -> bool {
    let (active, epoch) = {
        let context = session.context.lock();
        (context.active_turn_id.is_some(), context.epoch)
    };
    if session.compaction.lock().busy(epoch) {
        return true;
    }
    if !holds_busy_submits(session) {
        return false;
    }
    active || super::waiting(session, epoch)
}

/// Input joins a running turn only when declared, not compacting, not stopped, not a slash
/// command, and (when `toolBoundary` is declared) at the runtime's declared flush boundary.
pub(crate) fn joins_running_turn(session: &Session, text: &str) -> bool {
    if text.starts_with('/')
        || !accepts_mid_turn_input(session)
        || !holds_busy_submits(session)
        || super::joined::stopped(session)
    {
        return false;
    }
    let (active_turn_id, epoch) = {
        let context = session.context.lock();
        (context.active_turn_id.clone(), context.epoch)
    };
    if active_turn_id.is_none() || session.compaction.lock().busy(epoch) {
        return false;
    }
    let needs_owner = effective_mid_turn_reply(session) != RuntimeMidTurnReply::Queued;
    if needs_owner && !super::waiting(session, epoch) {
        return false;
    }
    if has_tool_boundary(session) {
        let withdraws = proves_withdrawal(session);
        return session.state.lock().tool_boundary.allows_mid_turn_join(
            epoch,
            active_turn_id.as_deref(),
            withdraws,
        );
    }
    true
}

pub(crate) fn holds_submit(session: &Session, text: &str) -> bool {
    holds_new_submit(session) && !joins_running_turn(session, text)
}

#[derive(Clone, Default, Debug, PartialEq, Eq)]
enum CompletionFlush {
    #[default]
    Idle,
    /// Last foreground tool completed; drain captures the eligible snapshot ceiling on entry.
    Armed,
    /// Flushing the captured snapshot: tracks owner and envelope passes separately until both finish.
    Draining {
        through: u64,
        owners_done: bool,
        envelopes_done: bool,
    },
}

#[derive(Clone, Default, Debug, PartialEq, Eq)]
pub(in crate::service::agent_runtime) struct ToolBoundaryState {
    epoch: u64,
    turn_id: Option<String>,
    open_tools: HashSet<String>,
    completion_flush: CompletionFlush,
    /// Highest acceptance sequence of an older queued envelope already passed by one owner batch.
    envelope_priority_through: Option<u64>,
}

impl ToolBoundaryState {
    pub(in crate::service::agent_runtime) fn observe_turn(
        &mut self,
        epoch: u64,
        active_turn_id: Option<&str>,
    ) {
        if self.epoch != epoch {
            self.envelope_priority_through = None;
        }
        if self.epoch != epoch || self.turn_id.as_deref() != active_turn_id {
            self.epoch = epoch;
            self.turn_id = active_turn_id.map(str::to_owned);
            self.open_tools.clear();
            self.completion_flush = CompletionFlush::Idle;
        }
    }

    pub(in crate::service::agent_runtime) fn clear(&mut self) {
        self.turn_id = None;
        self.open_tools.clear();
        self.completion_flush = CompletionFlush::Idle;
        self.envelope_priority_through = None;
    }

    pub(in crate::service::agent_runtime) fn envelope_priority_through(
        &self,
        epoch: u64,
    ) -> Option<u64> {
        (self.epoch == epoch)
            .then_some(self.envelope_priority_through)
            .flatten()
    }

    pub(in crate::service::agent_runtime) fn note_passed_envelopes(
        &mut self,
        epoch: u64,
        through: u64,
    ) {
        if self.epoch != epoch {
            self.epoch = epoch;
            self.turn_id = None;
            self.open_tools.clear();
            self.completion_flush = CompletionFlush::Idle;
            self.envelope_priority_through = Some(through);
        } else {
            self.envelope_priority_through = Some(
                self.envelope_priority_through
                    .map_or(through, |current| current.max(through)),
            );
        }
    }

    pub(in crate::service::agent_runtime) fn clear_envelope_priority(&mut self, epoch: u64) {
        if self.epoch == epoch {
            self.envelope_priority_through = None;
        }
    }

    /// Observes a normalized `ChatMsg` on the active turn.
    /// Returns `true` when the runtime crossed a flush boundary and should wake `user_delivery`.
    pub(in crate::service::agent_runtime) fn observe_item(
        &mut self,
        epoch: u64,
        active_turn_id: Option<&str>,
        item: &ChatMsg,
        proves_withdrawal: bool,
        has_queued: bool,
    ) -> bool {
        let Some(active) = active_turn_id else {
            return false;
        };
        if item.kind != "tool_call" {
            return false;
        }
        if item
            .tool_flow_id
            .as_deref()
            .is_some_and(|flow| flow != active)
        {
            return false;
        }
        self.observe_turn(epoch, Some(active));
        let backgrounded = item
            .tool_input
            .as_ref()
            .and_then(|input| input.get("background_is_backgrounded"))
            .and_then(serde_json::Value::as_bool)
            == Some(true);
        match (backgrounded, item.tool_status.as_deref()) {
            (false, Some("running")) => {
                let was_empty = self.open_tools.is_empty();
                self.open_tools.insert(item.id.clone());
                self.completion_flush = CompletionFlush::Idle;
                proves_withdrawal && was_empty && has_queued
            }
            (true, _)
            | (false, Some("completed" | "failed" | "error" | "interrupted" | "abandoned")) => {
                let removed = self.open_tools.remove(&item.id);
                if removed && self.open_tools.is_empty() && !proves_withdrawal && has_queued {
                    self.completion_flush = CompletionFlush::Armed;
                    true
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    pub(in crate::service::agent_runtime) fn allows_mid_turn_join(
        &self,
        epoch: u64,
        active_turn_id: Option<&str>,
        proves_withdrawal: bool,
    ) -> bool {
        if active_turn_id.is_none()
            || self.epoch != epoch
            || self.turn_id.as_deref() != active_turn_id
        {
            return false;
        }
        if proves_withdrawal {
            !self.open_tools.is_empty()
        } else {
            self.open_tools.is_empty() && !matches!(self.completion_flush, CompletionFlush::Idle)
        }
    }

    pub(in crate::service::agent_runtime) fn begin_completion_snapshot(
        &mut self,
        epoch: u64,
        active_turn_id: Option<&str>,
        max_sequence: u64,
    ) -> Option<(u64, bool, bool)> {
        if active_turn_id.is_none()
            || self.epoch != epoch
            || self.turn_id.as_deref() != active_turn_id
            || !self.open_tools.is_empty()
        {
            return None;
        }
        match self.completion_flush {
            CompletionFlush::Idle => None,
            CompletionFlush::Armed => {
                self.completion_flush = CompletionFlush::Draining {
                    through: max_sequence,
                    owners_done: false,
                    envelopes_done: false,
                };
                Some((max_sequence, false, false))
            }
            CompletionFlush::Draining {
                through,
                owners_done,
                envelopes_done,
            } => Some((through, owners_done, envelopes_done)),
        }
    }

    pub(in crate::service::agent_runtime) fn mark_completion_owner_done(&mut self) {
        if let CompletionFlush::Draining { owners_done, .. } = &mut self.completion_flush {
            *owners_done = true;
        }
    }

    pub(in crate::service::agent_runtime) fn mark_completion_envelope_done(&mut self) {
        if let CompletionFlush::Draining { envelopes_done, .. } = &mut self.completion_flush {
            *envelopes_done = true;
        }
    }

    pub(in crate::service::agent_runtime) fn consume_completion_flush(&mut self) {
        self.completion_flush = CompletionFlush::Idle;
    }
}

pub(in crate::service::agent_runtime) fn observe_item(
    svc: &crate::service::ServiceContext,
    session: &Session,
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
    item: &ChatMsg,
) {
    if !has_tool_boundary(session) || !accepts_mid_turn_input(session) {
        return;
    }
    if session
        .prompts_cancelled
        .load(std::sync::atomic::Ordering::Acquire)
        || session.compaction.lock().busy(context.epoch)
    {
        return;
    }
    let withdraws = proves_withdrawal(session);
    // In-memory atomic check keeps blocking queue reads off the async subscriber path.
    let has_queued = svc
        .pending_delivery_payloads
        .user_sends
        .has_unsettled(&context.tab_id);
    let should_wake = session.state.lock().tool_boundary.observe_item(
        context.epoch,
        context.active_turn_id.as_deref(),
        item,
        withdraws,
        has_queued,
    );
    if should_wake {
        svc.wake_user_owner_on_state_change(&context.tab_id);
    }
}

pub(in crate::service::agent_runtime) fn observe_turn_update(
    svc: &crate::service::ServiceContext,
    session: &std::sync::Arc<Session>,
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
    state: &codeterm_plugin::agent_runtime::RuntimeTurnState,
    detail: Option<codeterm_plugin::agent_runtime::RuntimeTurnDetail>,
    turn_id: Option<&str>,
) {
    use codeterm_plugin::agent_runtime::{RuntimeTurnDetail, RuntimeTurnState};
    match state {
        RuntimeTurnState::Working => {
            if detail == Some(RuntimeTurnDetail::Compacting) {
                super::super::subscriber::compaction::begin_compacting(
                    svc,
                    session,
                    context.epoch,
                    turn_id
                        .map(str::to_owned)
                        .or_else(|| context.active_turn_id.clone()),
                );
            } else if session.compaction.lock().end_compacting(context.epoch) {
                session.control_changes.send_replace(());
                svc.wake_user_owner_on_state_change(&context.tab_id);
            }
            let active = turn_id.or(context.active_turn_id.as_deref());
            session
                .state
                .lock()
                .tool_boundary
                .observe_turn(context.epoch, active);
        }
        RuntimeTurnState::Idle => {
            super::super::subscriber::compaction::observe_turn_finished(
                svc,
                session,
                context.epoch,
                turn_id.or(context.active_turn_id.as_deref()),
                detail == Some(RuntimeTurnDetail::Interrupted),
            );
            if session.compaction.lock().end_compacting(context.epoch) {
                session.control_changes.send_replace(());
            }
            session
                .state
                .lock()
                .tool_boundary
                .observe_turn(context.epoch, None);
        }
        RuntimeTurnState::NeedsInput => {}
    }
}
