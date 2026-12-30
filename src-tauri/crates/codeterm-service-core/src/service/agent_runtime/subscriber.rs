use super::{
    engine::{self, Session},
    model::{RuntimeFailure, RuntimePhase},
    process::Process,
};
use crate::service::MuxEmitCause;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use std::sync::Arc;

#[path = "subscriber/compaction.rs"]
pub(in crate::service::agent_runtime) mod compaction;
pub(super) use compaction::CompactionState;

#[path = "subscriber/apply.rs"]
mod apply;
#[cfg(test)]
pub(super) use apply::publish_live_events;
pub(super) use apply::{
    publish_events, publish_guarded_events, publish_host_rows, publish_turn_reply,
};

#[path = "subscriber/turn_lifecycle.rs"]
mod turn_lifecycle;
pub(super) use turn_lifecycle::{
    reconcile_finished_item, release_lost_turn, settle_replaced_session,
};

#[path = "subscriber/bookkeeping.rs"]
mod bookkeeping;
pub(super) use bookkeeping::{tell, tell_in_turn, Gap as BookkeepingGap};

#[path = "subscriber/reduce.rs"]
mod reduce;

#[path = "subscriber/batch.rs"]
mod batch;

pub fn start(
    svc: ServiceContext,
    _provider: String,
    session: Arc<Session>,
    process: Arc<Process>,
) -> crate::async_runtime::JoinHandle<()> {
    super::background::watch(&svc, &session, &process);
    process.mark_subscriber_started();
    process.client.trace_binding(&session.context.lock());
    let mut events = process.client.subscribe();
    let mut ended = process.client.ended();
    let mut exited = process.ended.clone();
    let epoch = session.context.lock().epoch;
    crate::async_runtime::spawn(async move {
        struct SubscriberDrainGuard(Arc<Process>);
        impl Drop for SubscriberDrainGuard {
            fn drop(&mut self) {
                self.0.mark_subscriber_drained(false);
            }
        }
        let _drain_guard = SubscriberDrainGuard(process.clone());
        let mut saw_incomplete = false;
        let mut coalescer = batch::DeltaCoalescer::default();
        loop {
            if session.context.lock().epoch != epoch
                || engine::validate_binding(&svc, &session).is_err()
            {
                saw_incomplete = true;
                break;
            }
            let first = match events.try_recv() {
                Ok(frame) => batch::Poll::Frame(frame),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    if ended.borrow().is_some() || exited.borrow().is_some() {
                        break;
                    }
                    match tokio::select! {
                        biased;
                        event = events.recv() => event,
                        _ = ended.changed() => continue,
                        _ = exited.changed() => continue,
                    } {
                        Ok(frame) => batch::Poll::Frame(frame),
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            batch::Poll::Lagged
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            batch::Poll::Closed
                        }
                    }
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => batch::Poll::Lagged,
                Err(tokio::sync::broadcast::error::TryRecvError::Closed) => batch::Poll::Closed,
            };
            let drained = batch::drain_ready(
                first,
                || match events.try_recv() {
                    Ok(frame) => batch::Poll::Frame(frame),
                    Err(tokio::sync::broadcast::error::TryRecvError::Empty) => batch::Poll::Empty,
                    Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {
                        batch::Poll::Lagged
                    }
                    Err(tokio::sync::broadcast::error::TryRecvError::Closed) => batch::Poll::Closed,
                },
                MAX_RUNTIME_BATCH,
            );
            let drained = match drained {
                batch::Drained::Ready {
                    frames,
                    lagged: false,
                } if coalescer.should_hold(
                    &frames,
                    MAX_RUNTIME_BATCH,
                    tokio::time::Instant::now(),
                ) =>
                {
                    batch::collect_delta_window(
                        frames,
                        &mut events,
                        &mut ended,
                        &mut exited,
                        MAX_RUNTIME_BATCH,
                        batch::DELTA_COALESCE_WINDOW,
                    )
                    .await
                }
                other => other,
            };
            let step = match drained {
                batch::Drained::Closed { frames } => {
                    if !frames.is_empty() {
                        let _ =
                            batch::handle_stamped(&svc, &session, &process, epoch, frames, false)
                                .await;
                    }
                    process.client.close(RuntimeFailure::PipeFailure {
                        stream: "events".into(),
                        reason: "event broadcast closed".into(),
                    });
                    break;
                }
                batch::Drained::Ready { frames, lagged } => {
                    if lagged || frames.iter().any(|frame| frame.frame.is_none()) {
                        saw_incomplete = true;
                    }
                    let deltas_only = !lagged
                        && !frames.is_empty()
                        && frames.iter().all(batch::is_coalescable_delta);
                    let step =
                        batch::handle_stamped(&svc, &session, &process, epoch, frames, lagged)
                            .await;
                    coalescer.note_flushed(deltas_only, tokio::time::Instant::now());
                    step
                }
            };
            match step {
                bookkeeping::Step::Continue => {}
                bookkeeping::Step::Break => {
                    saw_incomplete = true;
                    break;
                }
            }
        }
        process.mark_subscriber_drained(!saw_incomplete);
        if session.context.lock().epoch == epoch {
            let client_failure = ended.borrow().clone();
            let observed = observed_exit(
                exited.borrow().clone(),
                client_failure.clone(),
                process.stop_requested(),
            );
            let unexpected = unexpected_exit(observed.as_ref());
            if unexpected {
                super::login::record_login_exit(&svc, &session);
            }
            let was_ready = matches!(session.state.lock().phase, RuntimePhase::Ready);
            let before_exit = session.context.lock().clone();
            let idle = engine::recovery::idle(&svc, &session, &before_exit);
            let recovery_cancelled = session.recovery.observe();
            let exit_handling = (unexpected && !session.gate.is_closed()).then(|| {
                let tab = session.context.lock().tab_id.clone();
                svc.begin_runtime_exit(&tab)
            });
            let interrupted = session.context.lock().active_turn_id.is_some();
            if unexpected {
                let owner = svc.clone();
                let context = session.context.lock().clone();
                if let Some(thread) = context.thread_id.as_deref().filter(|_| interrupted) {
                    svc.record_lost_runtime_turn(&context.tab_id, thread);
                }
                let reason = observed
                    .as_ref()
                    .unwrap_or(&RuntimeFailure::PipeEof)
                    .to_string();
                let recorded = tokio::task::spawn_blocking(move || {
                    owner.record_runtime_interruption_for_tab(
                        &context.tab_id,
                        context.thread_id.as_deref().unwrap_or_default(),
                        &context.binding_nonce,
                        epoch,
                        &reason,
                    )
                })
                .await;
                if let Err(error) = recorded
                    .map_err(|error| error.to_string())
                    .and_then(|result| result.map(|_| ()))
                {
                    log::error!(
                        "[agent-runtime] cannot persist interruption before cleanup: {error}"
                    );
                }
            }
            let owns_process = || {
                if session.context.lock().epoch != epoch {
                    return false;
                }
                session
                    .process
                    .lock()
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &process))
            };
            // Only hold session.gate for cleanup of a process still mounted on the session.
            let permit = owns_process()
                .then(|| session.gate.try_acquire().ok())
                .flatten()
                .filter(|_| owns_process());
            let bridge_cleanup =
                super::client_bridge::cancel_all(&svc, &session, &process, true).await;
            if let Err(reason) = bridge_cleanup {
                log::error!("[agent-runtime] client bridge cleanup failed: {reason}");
            }
            let cleanup = super::background::cleanup(
                &svc,
                &session,
                &process,
                super::background::Mode::Failure,
                Vec::new(),
                permit.is_some(),
            )
            .await;
            let expired = {
                let context = session.context.lock();
                if context.epoch != epoch {
                    return;
                }
                context.clone()
            };
            let reason = observed_exit(
                exited.borrow().clone(),
                ended.borrow().clone(),
                process.stop_requested(),
            )
            .unwrap_or(RuntimeFailure::PipeEof);
            // Also after a wanted stop: nobody answers for its Workers until it runs again.
            super::agent_left(&svc, &expired.tab_id);
            if crate::service::background_work::invalidate_runtime_session(
                &svc,
                &expired.tab_id,
                expired.thread_id.as_deref(),
                &expired.binding_nonce,
            ) {
                session.control_changes.send_replace(());
            }
            session.maps.lock().retire_digests(&expired);
            let diagnostics = format!("epoch={epoch} thread={:?} turn={:?} after_compaction={} unexpected={unexpected} observed={observed:?} exit={reason:?} cleanup={cleanup:?}", expired.thread_id, expired.active_turn_id, session.compaction.lock().observed(epoch));
            let journal = svc.lifecycle_journal.clone();
            let tab = expired.tab_id.clone();
            if let Err(reason) = cleanup {
                if session.context.lock().epoch != epoch {
                    return;
                }
                svc.chat_send_ledger
                    .mark_rpc_launch_ended(&expired.tab_id, Some(&expired.binding_nonce));
                session.state.lock().degrade(epoch, &reason);
                engine::publish(&svc, &expired.tab_id, &session);
                svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
                log::error!(
                    "[agent-runtime] tab={} owned process cleanup failed: {reason}",
                    expired.tab_id
                );
                drop(permit);
                let _ = tokio::task::spawn_blocking(move || {
                    crate::service::tab_lifecycle::append_minted(
                        &journal,
                        &tab,
                        "runtime-exit",
                        crate::session::lifecycle::LifecycleTransition::RuntimeExited {
                            diagnostics,
                        },
                    );
                })
                .await;
                if unexpected
                    && was_ready
                    && idle
                    && engine::recovery::transient(&reason)
                    && session.context.lock().epoch == epoch
                {
                    engine::recovery::after_idle_exit(
                        svc.clone(),
                        session.clone(),
                        expired,
                        reason,
                        recovery_cancelled,
                        exit_handling,
                    );
                }
                return;
            }
            // Re-check epoch with no await before clearing session state (covers permit == None too).
            if session.context.lock().epoch != epoch {
                return;
            }
            super::login::forget(&session);
            session.login.lock().login = None;
            super::prompt_answers::clear(&svc, &expired);
            session.prompts.lock().clear();
            if unload_retaining_degradation(&mut session.state.lock(), epoch, &reason) {
                if unexpected && !session.gate.is_closed() {
                    publish_runtime_ended(&svc, &session, &expired, epoch, &reason);
                }
                session
                    .thread_loaded
                    .store(false, std::sync::atomic::Ordering::Release);
                {
                    let mut context = session.context.lock();
                    context.active_turns.clear();
                    context.thread_parents.clear();
                    context.active_turn_id = None;
                }
                let context = session.context.lock().clone();
                for status in svc
                    .chat_send_ledger
                    .rpc_uncertain_for_launch(&context.tab_id, Some(&context.binding_nonce))
                {
                    svc.ui.emit(
                        "chat-send-status",
                        serde_json::to_value(status).unwrap_or_default(),
                    );
                }
                engine::publish(&svc, &context.tab_id, &session);
                svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
                svc.request_curator_reconcile_for_tab(&context.tab_id);
            }
            let will_recover = !session.gate.is_closed()
                && unexpected
                && was_ready
                && engine::for_tab(&expired.tab_id)
                    .is_some_and(|current| Arc::ptr_eq(&current, &session));
            // Fast in-memory teardown is done; release session.gate before blocking exit I/O.
            drop(permit);
            let _ = tokio::task::spawn_blocking(move || {
                crate::service::tab_lifecycle::append_minted(
                    &journal,
                    &tab,
                    "runtime-exit",
                    crate::session::lifecycle::LifecycleTransition::RuntimeExited { diagnostics },
                );
            })
            .await;
            let owner = svc.clone();
            let ending = expired.clone();
            let detail = format!("runtime process ended: {reason}");
            let _ = tokio::task::spawn_blocking(move || {
                owner
                    .run_watcher
                    .runtime_process_exited(&owner, &ending, detail);
            })
            .await;
            if will_recover && session.context.lock().epoch == epoch {
                // An always-on Tab has one restart policy for every unexpected stop.
                let always_on = svc
                    .mux
                    .read()
                    .get_tab(&expired.tab_id)
                    .is_some_and(super::liveness::always_on);
                let transient = client_failure
                    .filter(engine::recovery::transient)
                    .or_else(|| engine::recovery::transient(&reason).then_some(reason.clone()))
                    .filter(|_| !always_on);
                // A mid-turn loss takes the same-session restart below so the turn gets its continue.
                if let Some(reason) = transient.filter(|_| idle) {
                    session.state.lock().degrade(epoch, &reason);
                    engine::publish(&svc, &expired.tab_id, &session);
                    svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
                    engine::recovery::after_idle_exit(
                        svc.clone(),
                        session.clone(),
                        expired,
                        reason,
                        recovery_cancelled,
                        exit_handling,
                    );
                } else if !crate::crash::shutdown::is_shutting_down()
                    && !crate::multiplexer::state::is_shutdown_failure(&reason.to_string())
                    && !matches!(
                        observed.as_ref().unwrap_or(&reason),
                        RuntimeFailure::SignInRequired
                            | RuntimeFailure::ConversationMissing
                            | RuntimeFailure::SessionLoadRefused(_)
                            | RuntimeFailure::SessionStoreUnavailable { .. }
                            | RuntimeFailure::ModelUnavailable { .. }
                            | RuntimeFailure::Refused(_)
                            | RuntimeFailure::SpawnFailed { .. }
                            | RuntimeFailure::WrittenAwaitingEvidence
                    )
                {
                    svc.recover_interrupted_chatbackend(
                        &expired.tab_id,
                        &expired.binding_nonce,
                        epoch,
                        &reason.to_string(),
                        interrupted,
                    );
                }
            } else if session.context.lock().epoch == epoch {
                if let Some(thread_id) = expired.thread_id.as_deref() {
                    crate::service::tab_chat::chatbackend_history::ChatBackendHistory::release_runtime(
                        &session.provider,
                        thread_id,
                    );
                }
            }
        }
    })
}

fn observed_exit(
    exited: Option<RuntimeFailure>,
    client_failure: Option<RuntimeFailure>,
    stop_requested: bool,
) -> Option<RuntimeFailure> {
    exited.or_else(|| {
        if stop_requested && matches!(client_failure, None | Some(RuntimeFailure::PipeEof)) {
            Some(RuntimeFailure::ProcessExited {
                code: None,
                signal: None,
                stderr: String::new(),
                requested: true,
            })
        } else {
            client_failure
        }
    })
}

fn unexpected_exit(reason: Option<&RuntimeFailure>) -> bool {
    !matches!(
        reason,
        Some(
            RuntimeFailure::Superseded
                | RuntimeFailure::StoppedByPerson
                | RuntimeFailure::ProcessExited {
                    requested: true,
                    ..
                }
        )
    )
}

fn publish_runtime_ended(
    svc: &ServiceContext,
    session: &Session,
    expired: &RuntimeContext,
    epoch: u64,
    reason: &RuntimeFailure,
) {
    let now = chrono::Utc::now();
    let snapshot = session.cache.lock().snapshot();
    let cause = super::abort_provenance::runtime_ended_cause(reason);
    let rows = super::abort_provenance::runtime_ended_rows(
        &snapshot,
        expired.active_turn_id.as_deref(),
        epoch,
        &cause,
        Some(now.to_rfc3339()),
    );
    if rows.is_empty() {
        return;
    }
    *session.abort_note.lock() = Some(cause);
    log::warn!(
        "[agent-runtime] tab={} thread={:?} turn={:?} turn aborted: runtime process ended: {reason}",
        expired.tab_id,
        expired.thread_id,
        expired.active_turn_id
    );
    let at = now.timestamp_millis().max(0) as u64;
    let rows = {
        let mut cache = session.cache.lock();
        rows.into_iter()
            .map(|row| {
                let item = cache.reconcile_live(row, at);
                let cursor = cache.items_cursor_for(&item);
                (item, cursor)
            })
            .collect::<Vec<_>>()
    };
    for (row, cursor) in rows {
        crate::service::tab_chat::structured_sink::emit_cached_runtime_chat_msgs(
            svc.ui.as_ref(),
            &expired.tab_id,
            &[row],
            Some(&cursor),
            expired.thread_id.as_deref(),
            Some(&expired.binding_nonce),
        );
    }
}

const MAX_OUTSTANDING_REQUESTS: usize = 64;

fn outstanding_bound_exceeded(outstanding: usize) -> bool {
    outstanding >= MAX_OUTSTANDING_REQUESTS
}

fn request_error(code: i64) -> RpcFailure {
    RpcFailure {
        code,
        message: "Request not handled by host".into(),
        data: None,
    }
}

fn unmapped_request_error(
    context: &RuntimeContext,
    id: &RpcId,
    events: &[AgentRuntimeEvent],
) -> Option<RpcFailure> {
    let surfaced = events.iter().any(|event| {
        matches!(event,
        AgentRuntimeEvent::Prompt { thread_id, request_id, .. }
        if Some(thread_id) == context.thread_id.as_ref() && request_id == id)
    });
    (!surfaced).then(|| request_error(-32601))
}

async fn reply_unhandled(
    client: &super::rpc::Client,
    id: &RpcId,
    code: i64,
) -> Result<(), RuntimeFailure> {
    log::debug!("[runtime-prompt] request={id:?} code={code} caller=unhandled_request");
    client.reply(id, Err(request_error(code))).await
}

fn unload_retaining_degradation(
    state: &mut super::model::RuntimeState,
    epoch: u64,
    reason: &RuntimeFailure,
) -> bool {
    let retained = matches!(
        state.phase,
        RuntimePhase::Degraded { .. } | RuntimePhase::LoginPending
    )
    .then(|| {
        (
            state.phase.clone(),
            state.failure_code,
            state.store_mismatch.clone(),
            state.restore_state.clone(),
        )
    });
    if !state.unload(epoch, reason) {
        return false;
    }
    if let Some((phase, failure_code, store_mismatch, restore_state)) = retained {
        state.phase = phase;
        state.failure_code = failure_code;
        state.store_mismatch = store_mismatch;
        state.restore_state = restore_state;
    }
    true
}

#[cfg(test)]
#[path = "subscriber/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "subscriber/batch_tests.rs"]
mod batch_tests;

#[cfg(test)]
#[path = "subscriber/recovery_tests.rs"]
mod recovery_tests;

#[cfg(test)]
#[path = "subscriber/fixtures.rs"]
mod fixtures;

#[cfg(test)]
#[path = "subscriber/turn_lifecycle_tests.rs"]
mod turn_lifecycle_tests;

#[cfg(test)]
#[path = "subscriber/background_work_tests.rs"]
mod background_work_tests;

#[cfg(test)]
#[path = "subscriber/capacity_retry_tests.rs"]
mod capacity_retry_tests;

#[cfg(test)]
#[path = "subscriber/parent_push_tests.rs"]
mod parent_push_tests;
