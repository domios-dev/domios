use super::{engine, RuntimeFailure, ServiceContext, Session};
use crate::service::MuxEmitCause;
use codeterm_plugin::agent_runtime::{
    RuntimeContext, RuntimeOperation, RuntimeResult, RuntimeTurnDetail, RuntimeTurnState,
};
use codeterm_types::pty::TimelineState;
use serde_json::Value;
use std::{collections::HashSet, sync::Arc, time::Duration};

#[path = "compaction_book.rs"]
mod book;

#[path = "compaction_status.rs"]
mod status;

/// Bounds the delivery hold; elapsed time here does not prove that compaction stopped.
pub(in crate::service::agent_runtime) const COMPACTION_HOLD_DEADLINE: Duration =
    Duration::from_secs(180);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CompactionOutcome {
    Unknown,
}

#[derive(Default)]
pub(crate) struct CompactionState {
    epoch: Option<u64>,
    completed: HashSet<String>,
    failed: bool,
    restoring: usize,
    requests: HashSet<String>,
    request_epoch: Option<u64>,
    last_request_typed: Option<(u64, bool)>,
    compacting_epoch: Option<u64>,
    compacting_turn_id: Option<String>,
    compacting_generation: u64,
    compacting_deadline_armed: bool,
    stopping_generation: Option<(u64, u64)>,
    last_outcome: Option<(u64, CompactionOutcome)>,
    presentation: status::Owner,
    pub(in crate::service::agent_runtime) idle: super::super::idle_compaction::IdleState,
}

impl CompactionState {
    pub(crate) fn claim_request(&mut self, epoch: u64, id: &str) -> Result<(), String> {
        if self.request_epoch != Some(epoch) {
            self.request_epoch = Some(epoch);
            self.requests.clear();
        }
        if self.requests.contains(id) {
            return Err(
                "Compaction already requested; do not replay uncertain acknowledgements".into(),
            );
        }
        if self.requests.len() >= 128 {
            return Err("Compaction request capacity reached for this runtime epoch".into());
        }
        self.requests.insert(id.into());
        Ok(())
    }
    pub(crate) fn note_request_typed(&mut self, epoch: u64, typed: bool) {
        self.last_request_typed = Some((epoch, typed));
    }
    pub(crate) fn is_untyped_request(&self, epoch: u64) -> bool {
        self.last_request_typed == Some((epoch, false))
    }
    pub(crate) fn observed(&self, epoch: u64) -> bool {
        self.epoch == Some(epoch) && !self.completed.is_empty()
    }
    fn claim(&mut self, epoch: u64, item: &str) -> bool {
        if self.epoch != Some(epoch) {
            self.epoch = Some(epoch);
            self.completed.clear();
            self.failed = false;
            self.restoring = 0;
        }
        let claimed = self.completed.insert(item.into());
        if claimed {
            self.restoring += 1;
        }
        claimed
    }

    pub(crate) fn held(&self, epoch: u64) -> bool {
        self.epoch == Some(epoch) && (self.failed || self.restoring > 0)
    }

    pub(crate) fn begin_compacting(&mut self, epoch: u64, turn_id: Option<String>) -> Option<u64> {
        if self.compacting_epoch == Some(epoch) {
            if self.compacting_turn_id.is_none() && turn_id.is_some() {
                self.compacting_turn_id = turn_id;
            }
            return None;
        }
        self.compacting_epoch = Some(epoch);
        self.compacting_turn_id = turn_id;
        self.compacting_generation = self.compacting_generation.wrapping_add(1).max(1);
        self.compacting_deadline_armed = false;
        self.stopping_generation = None;
        self.last_outcome = None;
        Some(self.compacting_generation)
    }

    pub(crate) fn compacting_generation(&self, epoch: u64) -> Option<u64> {
        (self.compacting_epoch == Some(epoch)).then_some(self.compacting_generation)
    }

    #[cfg(test)]
    pub(crate) fn has_deadline_watchdog(&self, epoch: u64) -> bool {
        self.compacting_epoch == Some(epoch) && self.compacting_deadline_armed
    }

    pub(crate) fn note_stopping(&mut self, epoch: u64, expected_generation: Option<u64>) {
        if self.compacting_epoch == Some(epoch)
            && expected_generation.is_none_or(|gen| gen == self.compacting_generation)
        {
            self.stopping_generation = Some((epoch, self.compacting_generation));
        }
    }

    pub(crate) fn end_compacting(&mut self, epoch: u64) -> bool {
        self.end_compacting_generation(epoch, None).0
    }

    pub(crate) fn end_compacting_generation(
        &mut self,
        epoch: u64,
        expected_generation: Option<u64>,
    ) -> (bool, bool) {
        if self.compacting_epoch == Some(epoch)
            && expected_generation.is_none_or(|gen| gen == self.compacting_generation)
        {
            let stopping = self.stopping_generation == Some((epoch, self.compacting_generation));
            self.compacting_epoch = None;
            self.compacting_turn_id = None;
            self.compacting_deadline_armed = false;
            self.stopping_generation = None;
            (true, stopping)
        } else {
            (false, false)
        }
    }

    pub(crate) fn expire_compacting(&mut self, epoch: u64, generation: u64) -> bool {
        if self.compacting_epoch == Some(epoch) && self.compacting_generation == generation {
            self.compacting_epoch = None;
            self.compacting_turn_id = None;
            self.compacting_deadline_armed = false;
            self.stopping_generation = None;
            self.last_outcome = Some((epoch, CompactionOutcome::Unknown));
            true
        } else {
            false
        }
    }

    pub(crate) fn mark_outcome_unknown(&mut self, epoch: u64) {
        self.last_outcome = Some((epoch, CompactionOutcome::Unknown));
    }

    #[cfg(test)]
    pub(crate) fn last_outcome(&self, epoch: u64) -> Option<CompactionOutcome> {
        self.last_outcome
            .filter(|(recorded, _)| *recorded == epoch)
            .map(|(_, outcome)| outcome)
    }

    pub(crate) fn clear_compacting(&mut self) -> bool {
        self.compacting_turn_id = None;
        self.compacting_deadline_armed = false;
        self.stopping_generation = None;
        self.compacting_epoch.take().is_some()
    }

    pub(crate) fn is_compacting(&self, epoch: u64) -> bool {
        self.compacting_epoch == Some(epoch)
    }

    pub(crate) fn is_compacting_generation(&self, epoch: u64, generation: u64) -> bool {
        self.compacting_epoch == Some(epoch) && self.compacting_generation == generation
    }

    pub(crate) fn busy(&self, epoch: u64) -> bool {
        self.is_compacting(epoch) || self.held(epoch)
    }

    fn finish(&mut self, epoch: u64, failed: bool) {
        if self.epoch == Some(epoch) {
            self.failed = failed;
            self.restoring = self.restoring.saturating_sub(1);
        }
    }
}

fn should_restore(
    expected: &RuntimeContext,
    current: &RuntimeContext,
    binding_valid: bool,
    has_content: bool,
) -> bool {
    has_content
        && binding_valid
        && expected.epoch == current.epoch
        && expected.tab_id == current.tab_id
        && expected.binding_nonce == current.binding_nonce
        && expected.thread_id.is_some()
        && expected.thread_id == current.thread_id
}

fn publish_compacting_live(svc: &ServiceContext, session: &Session, epoch: u64) {
    if engine::validate_binding(svc, session).is_err() {
        return;
    }
    let context = session.context.lock().clone();
    if context.epoch != epoch || context.active_turn_id.is_some() {
        return;
    }
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    let live = crate::agent::state_verdict::live_state_for_runtime(
        &RuntimeTurnState::Working,
        Some(RuntimeTurnDetail::Compacting),
        None,
    );
    let changed = crate::agent::state_verdict::apply_live(&svc.mux, &context.tab_id, thread, live);
    let started = svc.mark_agent_turn_started(&context.tab_id);
    if changed || started {
        engine::publish(svc, &context.tab_id, session);
        svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
    }
}

pub(in crate::service::agent_runtime) fn clear_compacting_live(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    detail: Option<RuntimeTurnDetail>,
) {
    if engine::validate_binding(svc, session).is_err() {
        return;
    }
    let context = session.context.lock().clone();
    if context.epoch != epoch || context.active_turn_id.is_some() {
        return;
    }
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    let showing_compacting = svc
        .mux
        .read()
        .get_tab(&context.tab_id)
        .and_then(|target| target.agent_state.as_ref())
        .is_some_and(|live| {
            live.state == TimelineState::Working && live.phase.as_deref() == Some("compacting")
        });
    if !showing_compacting {
        return;
    }
    let live =
        crate::agent::state_verdict::live_state_for_runtime(&RuntimeTurnState::Idle, detail, None);
    let changed = crate::agent::state_verdict::apply_live(&svc.mux, &context.tab_id, thread, live);
    let ended = svc.mark_agent_turn_complete(&context.tab_id);
    if changed || ended {
        engine::publish(svc, &context.tab_id, session);
        svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
    }
}

pub(in crate::service::agent_runtime) fn begin_compacting_live(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    turn_id: Option<String>,
    deadline: Option<Duration>,
) -> Option<u64> {
    begin_compacting_live_owned(svc, session, epoch, turn_id, deadline, None)
}

pub(in crate::service::agent_runtime) fn begin_requested_compacting_live(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    turn_id: Option<String>,
    deadline: Option<Duration>,
    operation_id: &str,
) -> Option<u64> {
    begin_compacting_live_owned(svc, session, epoch, turn_id, deadline, Some(operation_id))
}

fn begin_compacting_live_owned(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    turn_id: Option<String>,
    deadline: Option<Duration>,
    operation_id: Option<&str>,
) -> Option<u64> {
    let display_turn = turn_id.clone();
    let generation = match deadline {
        Some(limit) => {
            begin_compacting_with_deadline_owned(svc, session, epoch, turn_id, limit, operation_id)
        }
        None => session.compaction.lock().begin_compacting(epoch, turn_id),
    };
    if let Some(generation) = generation {
        publish_compacting_live(svc, session, epoch);
        if deadline.is_none() {
            status::start(svc, session, epoch, generation, display_turn, operation_id);
        }
    }
    generation
}

pub(in crate::service::agent_runtime) fn finish_compacting(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    detail: Option<RuntimeTurnDetail>,
) -> bool {
    finish_compacting_generation(svc, session, epoch, None, detail)
}

pub(in crate::service::agent_runtime) fn finish_compacting_generation(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    expected_generation: Option<u64>,
    detail: Option<RuntimeTurnDetail>,
) -> bool {
    let (ended, stopping) = session
        .compaction
        .lock()
        .end_compacting_generation(epoch, expected_generation);
    if expected_generation.is_some()
        && matches!(
            detail,
            Some(RuntimeTurnDetail::Failed | RuntimeTurnDetail::Interrupted)
        )
    {
        status::settle(
            svc,
            session,
            epoch,
            expected_generation,
            book::Phase::Unknown,
        );
    }
    if !ended {
        return false;
    }
    let effective = if stopping && detail == Some(RuntimeTurnDetail::Failed) {
        Some(RuntimeTurnDetail::Interrupted)
    } else {
        detail
    };
    clear_compacting_live(svc, session, epoch, effective);
    session.control_changes.send_replace(());
    true
}

pub(in crate::service::agent_runtime) fn clear_on_session_end(
    svc: &ServiceContext,
    session: &Session,
) {
    let epoch = session.context.lock().epoch;
    status::settle(svc, session, epoch, None, book::Phase::Unknown);
    let cleared = session.compaction.lock().clear_compacting();
    let context = session.context.lock().clone();
    if let Some(thread) = context.thread_id.as_deref() {
        let showing_compacting = svc
            .mux
            .read()
            .get_tab(&context.tab_id)
            .and_then(|target| target.agent_state.as_ref())
            .is_some_and(|live| {
                live.state == TimelineState::Working && live.phase.as_deref() == Some("compacting")
            });
        if showing_compacting {
            let live = crate::agent::state_verdict::live_state_for_runtime(
                &RuntimeTurnState::Idle,
                None,
                None,
            );
            let changed =
                crate::agent::state_verdict::apply_live(&svc.mux, &context.tab_id, thread, live);
            let ended = svc.mark_agent_turn_complete(&context.tab_id);
            if changed || ended {
                svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
            }
        }
    }
    if cleared {
        session.control_changes.send_replace(());
    }
}

pub(in crate::service::agent_runtime) fn begin_compacting(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    turn_id: Option<String>,
) {
    let _ = begin_compacting_with_deadline(svc, session, epoch, turn_id, COMPACTION_HOLD_DEADLINE);
}

pub(in crate::service::agent_runtime) fn begin_compacting_with_deadline(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    turn_id: Option<String>,
    deadline: Duration,
) -> Option<u64> {
    begin_compacting_with_deadline_owned(svc, session, epoch, turn_id, deadline, None)
}

fn begin_compacting_with_deadline_owned(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    turn_id: Option<String>,
    deadline: Duration,
    operation_id: Option<&str>,
) -> Option<u64> {
    let display_turn = turn_id.clone();
    let generation = {
        let mut compaction = session.compaction.lock();
        let generation = compaction.begin_compacting(epoch, turn_id)?;
        compaction.compacting_deadline_armed = true;
        generation
    };
    status::start(svc, session, epoch, generation, display_turn, operation_id);
    let svc = svc.clone();
    let session = Arc::clone(session);
    let process = session.process.lock().clone();
    let mut changes = session.control_changes.subscribe();
    let mut ended = process.map(|proc| proc.ended.clone());
    drop(crate::async_runtime::spawn(async move {
        let timer = tokio::time::sleep(deadline);
        tokio::pin!(timer);
        loop {
            if !session
                .compaction
                .lock()
                .is_compacting_generation(epoch, generation)
                || session.context.lock().epoch != epoch
            {
                return;
            }
            if ended.as_ref().is_some_and(|ended| ended.borrow().is_some()) {
                if finish_compacting_generation(
                    &svc,
                    &session,
                    epoch,
                    Some(generation),
                    Some(RuntimeTurnDetail::Failed),
                ) {
                    let tab = session.context.lock().tab_id.clone();
                    svc.wake_user_owner_on_state_change(&tab);
                }
                return;
            }
            tokio::select! {
                _ = &mut timer => break,
                changed = changes.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                changed = async {
                    match ended.as_mut() {
                        Some(ended) => ended.changed().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if changed.is_err() {
                        return;
                    }
                }
            }
        }
        if session.context.lock().epoch != epoch
            || engine::validate_binding(&svc, &session).is_err()
        {
            return;
        }
        if !session
            .compaction
            .lock()
            .expire_compacting(epoch, generation)
        {
            return;
        }
        clear_compacting_live(&svc, &session, epoch, None);
        let tab = session.context.lock().tab_id.clone();
        session.control_changes.send_replace(());
        svc.wake_user_owner_on_state_change(&tab);
    }));
    Some(generation)
}

/// Clears a compaction hold only on a non-retryable terminal error that is either turnless while
/// compaction is active or attributed to the compacting turn itself.
pub(super) fn observe_error_item(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    item: &codeterm_types::agent::chat_types::ChatMsg,
) {
    let terminal_error = match item.kind.as_str() {
        "system" => matches!(
            item.system_subtype.as_deref(),
            Some("api_error" | "turn_stop_reason" | "model_unavailable")
        ),
        "status" => item.system_subtype.as_deref() == Some("turn_stop_reason"),
        _ => false,
    };
    if !terminal_error {
        return;
    }
    let retryable = item
        .tool_input
        .as_ref()
        .and_then(|input| input.get("retryable"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if retryable {
        return;
    }
    let item_turn = item.tool_flow_id.as_deref().filter(|id| !id.is_empty());
    status::ended(svc, session, epoch, item_turn, book::Phase::Unknown);
    let cleared = {
        let mut compaction = session.compaction.lock();
        if !compaction.is_compacting(epoch) {
            return;
        }
        let attributed = match item_turn {
            None => true,
            Some(turn) => compaction.compacting_turn_id.as_deref() == Some(turn),
        };
        attributed && compaction.end_compacting(epoch)
    };
    if cleared {
        clear_compacting_live(svc, session, epoch, Some(RuntimeTurnDetail::Failed));
        let tab = session.context.lock().tab_id.clone();
        session.control_changes.send_replace(());
        svc.wake_user_owner_on_state_change(&tab);
    }
}

pub(super) fn on_completed(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    thread: &str,
    item: &str,
) {
    status::complete(svc, session, epoch, item);
    let ended = finish_compacting(svc, session, epoch, None);
    let restore_task = schedule(svc, session, epoch, thread, item);
    if ended && restore_task.is_none() {
        let tab = session.context.lock().tab_id.clone();
        svc.wake_user_owner_on_state_change(&tab);
    }
}

pub(in crate::service::agent_runtime) fn observe_turn_ended(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    generation: Option<u64>,
) {
    status::settle(svc, session, epoch, generation, book::Phase::Interrupted);
}

pub(in crate::service::agent_runtime) fn request_failed(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    operation_id: &str,
    definite: bool,
) {
    status::settle_operation(
        svc,
        session,
        epoch,
        operation_id,
        if definite {
            book::Phase::Failed
        } else {
            book::Phase::Unknown
        },
    );
}

pub(in crate::service::agent_runtime) fn request_completed(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    operation_id: &str,
) {
    status::settle_operation(svc, session, epoch, operation_id, book::Phase::Completed);
}

pub(in crate::service::agent_runtime) fn observe_turn_finished(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    turn: Option<&str>,
    interrupted: bool,
) {
    status::ended(
        svc,
        session,
        epoch,
        turn,
        if interrupted {
            book::Phase::Interrupted
        } else {
            book::Phase::Unknown
        },
    );
}

pub(in crate::service::agent_runtime) fn observe_native_start(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    item: &codeterm_types::agent::chat_types::ChatMsg,
) -> bool {
    status::native_started(svc, session, epoch, item)
}

pub(in crate::service::agent_runtime) fn settle_restored_status(
    row: &mut codeterm_types::agent::chat_types::ChatMsg,
    at: u64,
) -> bool {
    book::settle_restored(row, at)
}

pub(in crate::service::agent_runtime) fn live_status_row(
    session: &Session,
    id: &str,
    epoch: u64,
) -> Option<codeterm_types::agent::chat_types::ChatMsg> {
    status::live_row(session, id, epoch)
}

pub(super) fn schedule(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    thread: &str,
    item: &str,
) -> Option<crate::async_runtime::JoinHandle<()>> {
    let expected = session.context.lock().clone();
    let restoration = RuntimeOperation::Control {
        thread_id: expected.thread_id.clone(),
        action: "restoreContext".into(),
        value: Value::Null,
    };
    let supports_restoration = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| {
            super::super::model::permits(&capability, &restoration, "thread/inject_items")
        });
    if !supports_restoration {
        return None;
    }
    if expected.epoch != epoch
        || expected.thread_id.as_deref() != Some(thread)
        || !session.compaction.lock().claim(epoch, item)
    {
        return None;
    }
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            let result = restore(&owner, &session, &expected).await;
            let current = session.context.lock().clone();
            if !should_restore(
                &expected,
                &current,
                engine::validate_binding(&owner, &session).is_ok(),
                true,
            ) {
                return;
            }
            session.compaction.lock().finish(epoch, result.is_err());
            if let Err(reason) = result {
                session.state.lock().degrade(epoch, &reason);
                engine::publish_degraded(&owner, &expected.tab_id, &session);
                owner.emit_state_changed(MuxEmitCause::RuntimeSignal);
                log::debug!(
                    "[agent-runtime] tab={} context restore failed: {reason}; sends held",
                    expected.tab_id
                );
            } else {
                owner.wake_user_owner_on_state_change(&expected.tab_id);
            }
        });
    Some(crate::async_runtime::spawn(task))
}

async fn restore(
    svc: &ServiceContext,
    session: &Arc<Session>,
    expected: &RuntimeContext,
) -> Result<(), RuntimeFailure> {
    let _permit = tokio::time::timeout(std::time::Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| RuntimeFailure::Deadline)?
        .map_err(|_| RuntimeFailure::Superseded)?;
    let current = session.context.lock().clone();
    if !should_restore(
        expected,
        &current,
        engine::validate_binding(svc, session).is_ok(),
        true,
    ) {
        return Err(RuntimeFailure::Superseded);
    }
    let value = {
        let mux = svc.mux.read();
        let tab = mux
            .get_tab(&expected.tab_id)
            .ok_or(RuntimeFailure::Superseded)?;
        crate::service::agent_runtime::owned_context::restore_value(
            tab.agent_runtime_config.as_ref().unwrap_or(&Value::Null),
            expected
                .thread_id
                .as_deref()
                .ok_or(RuntimeFailure::Superseded)?,
        )
    };
    let has_content = value["instructions"]
        .as_str()
        .is_some_and(|text| !text.is_empty())
        || value["additionalContext"]
            .as_array()
            .is_some_and(|entries| !entries.is_empty());
    if !should_restore(expected, &current, true, has_content) {
        return Ok(());
    }
    let result = async {
        let process = session
            .process
            .lock()
            .clone()
            .ok_or(RuntimeFailure::PipeEof)?;
        match engine::run(
            svc,
            &session.provider,
            session,
            &process,
            RuntimeOperation::Control {
                thread_id: expected.thread_id.clone(),
                action: "restoreContext".into(),
                value,
            },
        )
        .await?
        {
            RuntimeResult::Done => Ok(()),
            _ => Err(RuntimeFailure::HookFailed(
                "Context restoration returned an invalid result".into(),
            )),
        }
    }
    .await;
    result
}

#[cfg(test)]
#[path = "compaction_tests.rs"]
mod tests;
