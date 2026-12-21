use super::{
    engine::{self, Session},
    model::RuntimeFailure,
    process::Process,
    rpc, subscriber,
};
use crate::service::tab_chat::runtime_stored::bootstrap_origin;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use tokio::sync::watch;

mod cold_start;
mod handoff_wait;
pub(super) mod joined;
pub(super) mod late;
mod own_turns;
mod refusal;
mod task_spawn;
use task_spawn::spawn_turn_task;
#[cfg(test)]
pub(super) use task_spawn::TestTurnTasks;
mod unread;

pub(super) use handoff_wait::await_handoff_evidence;
pub(super) use own_turns::{no_provider_turn, opens_own_turn};

static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

enum ActivityError {
    Deferred,
    Failed(RuntimeFailure),
}

pub(super) struct PendingTurn {
    context: RuntimeContext,
    send_id: String,
    settled: AtomicBool,
    refused: AtomicBool,
    observed: AtomicBool,
    had_predecessor: bool,
    input_only: bool,
    link: joined::Link,
    started_at: u64,
    order: u64,
    activity: tokio::sync::OnceCell<()>,
    written_input: tokio::sync::OnceCell<()>,
    turn: String,
    witness: Arc<rpc::WriteWitness>,
    outcome: watch::Sender<Option<Result<RuntimeResult, RuntimeFailure>>>,
    cancelled: watch::Sender<bool>,
}

pub(super) async fn stream_window(session: &Session, sequences: Vec<u64>) -> RuntimeStreamWindow {
    let context = session.context.lock().clone();
    let pending = session
        .turn_requests
        .lock()
        .values()
        .filter(|request| {
            request.context.epoch == context.epoch
                && request.context.binding_nonce == context.binding_nonce
                && request.context.thread_id == context.thread_id
                && !request.settled.load(Ordering::Acquire)
        })
        .cloned()
        .collect::<Vec<_>>();
    let through = sequences.last().copied().unwrap_or_default();
    for request in &pending {
        if request
            .witness
            .after_sequence()
            .is_some_and(|boundary| through > boundary)
        {
            // A handed-off request needs no receipt: its own echo in this window may be its proof.
            request.witness.wait_departed().await;
        }
    }
    let mut witnesses: Vec<_> = pending
        .iter()
        .map(|request| RuntimeTurnRequestWitness {
            send_id: request.send_id.clone(),
            turn_id: request.turn.clone(),
            after_sequence: request.witness.after_sequence(),
            written: request.witness.written(),
            handed_off: request.witness.handed_off(),
            accepted_after_sequence: request.link.accepted_after(),
        })
        .collect();
    for witness in late::window(session, &context) {
        if !witnesses
            .iter()
            .any(|current| current.send_id == witness.send_id)
        {
            witnesses.push(witness);
        }
    }
    RuntimeStreamWindow {
        frame_sequences: sequences,
        turn_requests: witnesses,
    }
}

pub(super) fn written_pending(session: &Session, context: &RuntimeContext) -> bool {
    session.turn_requests.lock().values().any(|pending| {
        pending.context.epoch == context.epoch
            && pending.context.binding_nonce == context.binding_nonce
            && pending.context.thread_id == context.thread_id
            && !pending.input_only
            && pending.witness.written()
            && !pending.settled.load(Ordering::Acquire)
    })
}

pub(super) fn is_joined_input(session: &Session, send: &str) -> bool {
    session
        .turn_requests
        .lock()
        .get(send)
        .is_some_and(|pending| pending.input_only)
}

pub(super) fn evidence(session: &Session, send: &str, thread: &str, turn: &str) -> bool {
    if let Some(accepted) = late::evidence(session, send, thread, turn) {
        return accepted;
    }
    let pending = session.turn_requests.lock().get(send).cloned();
    let Some(pending) = pending else {
        return true;
    };
    let current = session.context.lock().clone();
    let attributed_turn = pending.turn == turn
        || pending.input_only
            && (current.active_turn_id.as_deref() == Some(turn)
                || session.completions.lock().contains(thread, turn));
    if pending.context.thread_id.as_deref() != Some(thread)
        || !attributed_turn
        || current.epoch != pending.context.epoch
        || current.binding_nonce != pending.context.binding_nonce
        || current.thread_id != pending.context.thread_id
        || pending.settled.load(Ordering::Acquire) && !pending.refused.load(Ordering::Acquire)
        || !pending.witness.written() && !pending.witness.handed_off()
    {
        return false;
    }
    // The reducer saw this request's exact own-session echo: that admits a handed-off prompt.
    pending.witness.own_echo();
    pending.observed.store(true, Ordering::Release);
    if pending.outcome.borrow().is_none() {
        pending
            .outcome
            .send_replace(Some(Ok(RuntimeResult::TurnAccepted {
                thread_id: thread.into(),
                send_id: send.into(),
                turn_id: Some(turn.into()),
            })));
    }
    session.control_changes.send_replace(());
    true
}

pub(super) fn observe_item(
    session: &Session,
    context: &RuntimeContext,
    item: &codeterm_types::agent::chat_types::ChatMsg,
) {
    if !matches!(
        item.kind.as_str(),
        "user" | "assistant" | "thinking" | "tool" | "tool_call" | "tool_result"
    ) {
        return;
    }
    for pending in session.turn_requests.lock().values() {
        if !pending.input_only
            && pending.context.epoch == context.epoch
            && pending.context.binding_nonce == context.binding_nonce
            && pending.context.thread_id == context.thread_id
            && context.active_turn_id.as_deref() == Some(pending.turn.as_str())
        {
            pending.observed.store(true, Ordering::Release);
        }
    }
}

pub(super) fn retire_refused_claims(
    session: &Session,
    expected: &RuntimeContext,
    turn: Option<&str>,
) {
    let expired = session
        .maps
        .lock()
        .settle_refused_claims(expected.epoch, turn);
    if expired.is_empty() {
        return;
    }
    let mut current = session.context.lock();
    if current.epoch == expected.epoch
        && current.binding_nonce == expected.binding_nonce
        && current.thread_id == expected.thread_id
    {
        // Keep late refusal evidence eligible only until the next other turn settles.
        current
            .claimed_sends
            .retain(|claim| !expired.contains(&claim.send_id));
    }
}

pub(super) fn started_at(
    session: &Session,
    context: &RuntimeContext,
    turn: Option<&str>,
) -> Option<u64> {
    session
        .turn_requests
        .lock()
        .values()
        .find(|pending| {
            !pending.input_only
                && pending.context.epoch == context.epoch
                && pending.context.binding_nonce == context.binding_nonce
                && pending.context.thread_id == context.thread_id
                && Some(pending.turn.as_str()) == turn
                && pending.witness.written()
        })
        .map(|pending| pending.started_at)
}

fn host_prompt_timestamp(at: u64) -> Option<String> {
    i64::try_from(at)
        .ok()
        .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_millis)
        .map(|timestamp| timestamp.to_rfc3339())
}

pub(super) async fn publish_written_inputs(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
) -> Result<(), RuntimeFailure> {
    let mut pending = session
        .turn_requests
        .lock()
        .values()
        .filter(|pending| {
            pending.context.epoch == epoch
                && pending.witness.written()
                && !pending.settled.load(Ordering::Acquire)
        })
        .cloned()
        .collect::<Vec<_>>();
    pending.sort_by_key(|pending| pending.order);
    for pending in pending {
        pending
            .written_input
            .get_or_try_init(|| async {
                validate(svc, session, &pending.context)?;
                let thread = pending
                    .context
                    .thread_id
                    .as_deref()
                    .ok_or(RuntimeFailure::Superseded)?;
                let Some(claim) =
                    pending.context.claimed_sends.iter().find(|claim| {
                        claim.send_id == pending.send_id && claim.thread_id == thread
                    })
                else {
                    return Ok(());
                };
                let mut item = session
                    .maps
                    .lock()
                    .routed_input(&pending.send_id, thread)
                    .unwrap_or_else(|| codeterm_types::agent::chat_types::ChatMsg {
                        kind: "user".into(),
                        content: claim.input.text.clone(),
                        ..Default::default()
                    });
                item.id = super::events::RuntimeMaps::written_input_id(thread, &pending.send_id);
                item.attachments =
                    (!claim.input.attachments.is_empty()).then(|| claim.input.attachments.clone());
                if item.timestamp.is_none() {
                    item.timestamp = host_prompt_timestamp(pending.started_at);
                }
                bootstrap_origin::written(
                    &pending.context,
                    &session.provider,
                    &pending.send_id,
                    &claim.input.text,
                    &mut item,
                );
                super::model::omit_user_image_data(&mut item);
                let (item, cursor) = {
                    let mut cache = session.cache.lock();
                    let item = cache.reconcile_live(item, pending.started_at);
                    let cursor = cache.items_cursor_for(&item);
                    (item, cursor)
                };
                super::events::fold(
                    &mut session.maps.lock(),
                    epoch,
                    &super::events::RuntimeEvent::ItemUpdated {
                        thread_id: thread.into(),
                        item: item.clone(),
                    },
                );
                validate(svc, session, &pending.context)?;
                crate::service::tab_chat::structured_sink::emit_chat_msgs(
                    svc.ui.as_ref(),
                    &pending.context.tab_id,
                    &[item],
                    Some(&cursor),
                    Some(thread),
                    Some(&pending.context.binding_nonce),
                );
                super::transcript::archive_tick(session);
                Ok::<(), RuntimeFailure>(())
            })
            .await?;
    }
    Ok(())
}

async fn publish_written_activity(
    svc: &ServiceContext,
    session: &Arc<Session>,
    pending: &PendingTurn,
) -> Result<(), RuntimeFailure> {
    publish_written_inputs(svc, session, pending.context.epoch).await?;
    if pending.input_only {
        return Ok(());
    }
    let result = pending
        .activity
        .get_or_try_init(|| async {
            validate(svc, session, &pending.context).map_err(ActivityError::Failed)?;
            let current = session.context.lock().clone();
            let thread = current
                .thread_id
                .clone()
                .ok_or(ActivityError::Failed(RuntimeFailure::Superseded))?;
            if pending.settled.load(Ordering::Acquire)
                || session.completions.lock().contains(&thread, &pending.turn)
            {
                return Ok(());
            }
            let earlier = session
                .turn_requests
                .lock()
                .values()
                .filter(|other| {
                    other.order < pending.order
                        && other.context.epoch == current.epoch
                        && other.context.binding_nonce == current.binding_nonce
                        && other.context.thread_id == current.thread_id
                        && other.witness.written()
                        && !other.settled.load(Ordering::Acquire)
                })
                .map(|other| other.turn.clone())
                .collect::<Vec<_>>();
            if current
                .active_turn_id
                .as_ref()
                .is_some_and(|turn| turn != &pending.turn)
                || earlier
                    .iter()
                    .any(|turn| !session.completions.lock().contains(&thread, turn))
            {
                return Err(ActivityError::Deferred);
            }
            // A written request awaiting its reply is already an outstanding turn.
            subscriber::publish_events(
                svc,
                session,
                current.epoch,
                vec![AgentRuntimeEvent::TurnState {
                    thread_id: thread,
                    turn_id: Some(pending.turn.clone()),
                    parent_thread_id: None,
                    state: RuntimeTurnState::Working,
                    detail: None,
                    status_line: None,
                    started_at: Some(pending.started_at),
                    completed_at: None,
                }],
                pending.started_at,
            )
            .await
            .map_err(ActivityError::Failed)
        })
        .await;
    match result {
        Err(ActivityError::Failed(reason)) => Err(reason),
        _ => Ok(()),
    }
}

pub(super) async fn run(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: RuntimeContext,
    operation: RuntimeOperation,
    plan: RuntimePlan,
    guard: Option<rpc::PrewriteGuard>,
) -> Result<RuntimeResult, RuntimeFailure> {
    let RuntimeOperation::SubmitTurn { send_id, .. } = &operation else {
        return Err(RuntimeFailure::Superseded);
    };
    let send_id = send_id.clone();
    let RuntimeAction::Request { call } = &plan.action else {
        return Err(RuntimeFailure::Superseded);
    };
    #[cfg(debug_assertions)]
    let method = call.method.clone();
    let turn = call
        .target
        .as_ref()
        .and_then(|target| target.turn_id.clone())
        .ok_or_else(|| {
            RuntimeFailure::PrewriteRefused("Turn-scoped request lacks turn identity".into())
        })?;
    let joins = call_joins_turn(&operation, call);
    let joined_prompt = joins && joined::replies_with_turn(session);
    let input_only = joins && (joined_prompt || completes_with_events(session));
    let pending = Arc::new(PendingTurn {
        context: context.clone(),
        send_id: send_id.clone(),
        settled: AtomicBool::new(false),
        refused: AtomicBool::new(false),
        observed: AtomicBool::new(false),
        had_predecessor: written_pending(session, &context),
        input_only,
        link: joined::Link::new(joined_prompt),
        started_at: now(),
        order: NEXT_REQUEST.fetch_add(1, Ordering::Relaxed),
        activity: tokio::sync::OnceCell::new(),
        written_input: tokio::sync::OnceCell::new(),
        turn,
        witness: Arc::new(rpc::WriteWitness::default()),
        outcome: watch::channel(None).0,
        cancelled: watch::channel(false).0,
    });
    {
        let mut requests = session.turn_requests.lock();
        // Joined prompts leave room for retained late inputs in one witness window.
        let capacity = if joined_prompt { 24 } else { 32 };
        if requests.len() >= capacity || requests.contains_key(&send_id) {
            return Err(RuntimeFailure::PrewriteRefused(
                "Pending turn request capacity exceeded".into(),
            ));
        }
        requests.insert(send_id.clone(), pending.clone());
    }
    let mut outcome = pending.outcome.subscribe();
    let witness = pending.witness.clone();
    let activity = pending.clone();
    let owner = svc.clone();
    let runtime = session.clone();
    let process = process.clone();
    #[cfg(debug_assertions)]
    let dispatched = std::time::Instant::now();
    if joined_prompt {
        let guard = joined::guard(session, &pending, guard);
        let call = call.clone();
        spawn_turn_task(
            svc,
            &context.tab_id,
            joined::drive(owner, runtime, process, pending, call, guard),
        );
    } else {
        let explain = cold_start::explain(
            svc.clone(),
            session.clone(),
            process.clone(),
            pending.clone(),
        );
        spawn_turn_task(svc, &context.tab_id, explain);
        spawn_turn_task(
            svc,
            &context.tab_id,
            drive_turn(owner, runtime, process, pending, operation, plan, guard),
        );
    }
    loop {
        tokio::select! {
            biased;
            written = witness.wait() => {
                written?;
                #[cfg(debug_assertions)]
                {
                    crate::flow_trace::record(
                        &send_id,
                        "send.frame_written",
                        &context.tab_id,
                        &session.provider,
                        &method,
                        None,
                    );
                    log::debug!(
                        "[delivery-stage] tab={} send_id={send_id} stage=frame_written method={method} elapsed_us={}",
                        context.tab_id,
                        dispatched.elapsed().as_micros()
                    );
                }
                let status = if joined_prompt {
                    svc.chat_send_ledger.mark_rpc_awaiting_read(&send_id)
                } else {
                    svc.chat_send_ledger.mark_owned_rpc_written(&send_id)
                };
                if let Some(status) = status {
                    svc.ui.emit("chat-send-status", serde_json::to_value(status).unwrap_or_default());
                    let owner = svc.clone();
                    let runtime = session.clone();
                    spawn_turn_task(svc, &context.tab_id, async move {
                        if let Err(reason) = publish_written_activity(&owner, &runtime, &activity).await {
                            log::debug!("[runtime-send] send_id={} written activity unavailable: {reason}", activity.send_id);
                        }
                    });
                    return Err(RuntimeFailure::WrittenAwaitingEvidence);
                }
                publish_written_activity(svc, session, &activity).await?;
                if let Some(result) = outcome.borrow().clone() { return result; }
                return Err(RuntimeFailure::WrittenAwaitingEvidence);
            },
            changed = outcome.changed() => {
                changed.map_err(|_| RuntimeFailure::PipeEof)?;
                if let Some(result) = outcome.borrow_and_update().clone() { return result; }
            },
        }
    }
}

/// Owns one turn from its request to its settlement, whoever started waiting for it.
async fn drive_turn(
    svc: ServiceContext,
    session: Arc<Session>,
    process: Arc<Process>,
    pending: Arc<PendingTurn>,
    operation: RuntimeOperation,
    plan: RuntimePlan,
    guard: Option<rpc::PrewriteGuard>,
) {
    let result = await_reply(&svc, &session, &process, &pending, &operation, &plan, guard).await;
    let left_open = unread::leaves_turn_open(&pending, &result);
    let await_completion = left_open
        || completes_with_events(&session)
            && (result.is_ok()
                || pending.input_only
                    && (pending.witness.written() || pending.witness.handed_off()));
    if let Err(reason) = &result {
        if !left_open && !*pending.cancelled.borrow() {
            let _ = settle_failure(
                &svc,
                &session,
                &pending,
                reply_failure_detail(reason),
                runtime_failure_metadata(reason),
                super::capacity_retry::turn_reply_failure_message(reason),
            )
            .await;
        }
    }
    if pending.outcome.borrow().is_none() {
        pending.outcome.send_replace(Some(result));
    }
    session.control_changes.send_replace(());
    if await_completion {
        if let Err(reason) = wait_for_completion(&svc, &session, &process, &pending).await {
            let _ = settle_failure(
                &svc,
                &session,
                &pending,
                reply_failure_detail(&reason),
                runtime_failure_metadata(&reason),
                format!("Turn completion stream failed: {reason}"),
            )
            .await;
        } else if left_open {
            unread::settle_send(&svc, &pending).await;
        }
    }
    joined::release(&svc, &session, &pending);
}

async fn await_reply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    pending: &PendingTurn,
    operation: &RuntimeOperation,
    plan: &RuntimePlan,
    guard: Option<rpc::PrewriteGuard>,
) -> Result<RuntimeResult, RuntimeFailure> {
    let RuntimeAction::Request { call } = &plan.action else {
        return Err(RuntimeFailure::Superseded);
    };
    let mut changes = session.control_changes.subscribe();
    let mut ended = process.ended.clone();
    let mut cancelled = pending.cancelled.subscribe();
    let reply = process
        .client
        .request_turn(call, guard, pending.witness.clone());
    tokio::pin!(reply);
    let reply = loop {
        if *cancelled.borrow_and_update() {
            return Err(RuntimeFailure::Refused(
                "Turn completion request cancelled by lifecycle".into(),
            ));
        }
        validate(svc, session, &pending.context)?;
        if pending.input_only && pending.observed.load(Ordering::Acquire) {
            return Ok(RuntimeResult::TurnAccepted {
                thread_id: pending
                    .context
                    .thread_id
                    .clone()
                    .ok_or(RuntimeFailure::Superseded)?,
                send_id: pending.send_id.clone(),
                turn_id: None,
            });
        }
        if pending.input_only
            && (pending.witness.written() || pending.witness.handed_off())
            && pending
                .context
                .thread_id
                .as_deref()
                .is_some_and(|thread| session.completions.lock().contains(thread, &pending.turn))
        {
            return Err(RuntimeFailure::WrittenAwaitingEvidence);
        }
        if pending.witness.written() && pending.activity.get().is_none() {
            publish_written_activity(svc, session, pending).await?;
        }
        tokio::select! {
            biased;
            reply = &mut reply => break reply?,
            _ = changes.changed() => {},
            _ = ended.changed() => {
                if let Some(reason) = ended.borrow().clone() { return Err(reason); }
            },
            _ = cancelled.changed() => return Err(RuntimeFailure::Refused("Turn interrupted after cancel grace".into())),
        }
    };
    pending.witness.wait().await?;
    let (reply, last_prompt) = joined::final_reply(svc, session, pending, reply).await?;
    if completes_with_events(session) && pending.observed.load(Ordering::Acquire) {
        // Exact own-session evidence already accepted this turn; its late reply is a no-op.
        if let Some(Ok(result)) = pending.outcome.borrow().clone() {
            return Ok(result);
        }
    }
    log::debug!(
        "[delivery-stage] tab={} send_id={} stage=provider_reply method={} elapsed_ms={}",
        pending.context.tab_id,
        pending.send_id,
        call.method,
        now().saturating_sub(pending.started_at)
    );
    publish_written_activity(svc, session, pending).await?;
    wait_for_updates(svc, session, process, pending, reply.through).await?;
    validate(svc, session, &pending.context)?;
    if reply.result.as_ref().is_err_and(rpc::unreadable) {
        return Err(unread::failure(session, pending));
    }
    let adapter = session
        .adapter
        .lock()
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    let capability = adapter.agent_runtime().ok_or(RuntimeFailure::Superseded)?;
    let reply = match reply.result {
        Ok(value) => RpcReply::Success { value },
        Err(error) => RpcReply::Error { error },
    };
    let step = tokio::time::timeout(
        RUNTIME_HOOK_DEADLINE,
        adapter.runtime_response(&pending.context, operation, &plan.state, &reply),
    )
    .await
    .map_err(|_| RuntimeFailure::Deadline)?
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?;
    validate_runtime_step(&capability, &pending.context, operation, &reply, &step)
        .map_err(|reason| RuntimeFailure::Refused(reason.to_string()))?;
    if let RuntimeStep::Refused {
        reason,
        before_acceptance,
    } = &step
    {
        if !pending.input_only {
            if refusal::proven_unwritten(
                &capability,
                &reply,
                reason.code,
                *before_acceptance,
                pending.observed.load(Ordering::Acquire),
                pending.outcome.borrow().is_some(),
            ) {
                refusal::fail_unwritten(svc, session, pending, &reason.message).await?;
            } else {
                refusal::apply(svc, session, pending, &reply, reason, *before_acceptance).await?;
            }
        }
        if let Some(blocked) = super::login::classify_prewrite_auth_refusal(
            svc,
            session,
            &reply,
            reason.code,
            *before_acceptance,
            pending.input_only,
            pending.observed.load(Ordering::Acquire),
        ) {
            return Err(blocked);
        }
        return Err(RuntimeFailure::Refused(reason.message.clone()));
    }
    let RuntimeStep::Complete {
        result,
        events,
        notification: None,
    } = step
    else {
        return Err(RuntimeFailure::Refused(
            "Turn completion must finish the original request".into(),
        ));
    };
    let current = session.context.lock().clone();
    let mut events: Vec<_> = events
        .unwrap_or_default()
        .into_iter()
        .filter(|event| super::model::accepts_response_event(&pending.context, &current, event))
        .collect();
    bootstrap_origin::observe(&current, &session.provider, &events).await;
    if let Some(claim) = current.claimed_sends.iter().find(|claim| {
        claim.send_id == pending.send_id
            && Some(&claim.thread_id) == pending.context.thread_id.as_ref()
    }) {
        let mut maps = session.maps.lock();
        for event in &mut events {
            if let AgentRuntimeEvent::ChatItem { thread_id, item } = event {
                if thread_id == &claim.thread_id
                    && item.kind == "user"
                    && !bootstrap_origin::defer_response_projection(
                        &current,
                        &session.provider,
                        &pending.send_id,
                    )
                    && item.content == claim.input.text
                    && item.attachments.as_deref().unwrap_or_default()
                        == claim.input.attachments.as_slice()
                {
                    maps.project_routed_response_item(&pending.send_id, thread_id, item);
                }
            }
        }
    }
    if !completes_with_events(session) && pending.settled.swap(true, Ordering::AcqRel) {
        return Ok(result);
    }
    if let Some(read) = joined::final_prompt_evidence(pending, last_prompt.as_deref(), &events) {
        events.insert(0, read);
    }
    let worked_on = !pending.input_only && joined::ended_normally(pending, &events);
    subscriber::publish_events(svc, session, pending.context.epoch, events, now()).await?;
    if worked_on {
        joined::note_worked_on(svc, session, pending).await;
    }
    Ok(result)
}

async fn wait_for_completion(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Process,
    pending: &PendingTurn,
) -> Result<(), RuntimeFailure> {
    let mut changes = session.control_changes.subscribe();
    let mut ended = process.ended.clone();
    let mut cancelled = pending.cancelled.subscribe();
    loop {
        validate(svc, session, &pending.context)?;
        let finished = if pending.input_only {
            pending.observed.load(Ordering::Acquire)
        } else {
            pending.settled.load(Ordering::Acquire)
                || pending.context.thread_id.as_deref().is_some_and(|thread| {
                    session.completions.lock().contains(thread, &pending.turn)
                })
        };
        if finished {
            pending.settled.store(true, Ordering::Release);
            return Ok(());
        }
        if pending.input_only
            && pending
                .context
                .thread_id
                .as_deref()
                .is_some_and(|thread| session.completions.lock().contains(thread, &pending.turn))
        {
            late::retire(svc, session, pending);
            pending.settled.store(true, Ordering::Release);
            return Ok(());
        }
        if *cancelled.borrow_and_update() {
            return Err(RuntimeFailure::Superseded);
        }
        if let Some(reason) = ended.borrow().clone() {
            return Err(reason);
        }
        tokio::select! {
            _=changes.changed()=>{},
            _=ended.changed()=>{},
            _=cancelled.changed()=>{},
        }
    }
}

async fn wait_for_updates(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Process,
    pending: &PendingTurn,
    through: u64,
) -> Result<(), RuntimeFailure> {
    let mut progress = session.stream_progress.subscribe();
    let mut lifecycle = session.control_changes.subscribe();
    let mut ended = process.ended.clone();
    let mut cancelled = pending.cancelled.subscribe();
    loop {
        validate(svc, session, &pending.context)?;
        if *cancelled.borrow_and_update() {
            return Err(RuntimeFailure::Superseded);
        }
        if *progress.borrow_and_update() >= through {
            return Ok(());
        }
        if let Some(reason) = ended.borrow().clone() {
            return Err(reason);
        }
        tokio::select! {
            _ = progress.changed() => {},
            _ = lifecycle.changed() => {},
            _ = ended.changed() => {},
            _ = cancelled.changed() => {},
        }
    }
}

fn validate(
    svc: &ServiceContext,
    session: &Session,
    expected: &RuntimeContext,
) -> Result<(), RuntimeFailure> {
    engine::validate_binding(svc, session)?;
    let current = session.context.lock();
    if current.epoch != expected.epoch
        || current.binding_nonce != expected.binding_nonce
        || current.thread_id != expected.thread_id
    {
        return Err(RuntimeFailure::Superseded);
    }
    Ok(())
}

fn non_empty_reason(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn runtime_failure_metadata(reason: &RuntimeFailure) -> (&'static str, Option<String>) {
    let blocked = super::capacity_retry::AUTH_AUTHORITY_BLOCKED_STOP_REASON;
    match reason {
        RuntimeFailure::PrewriteRefused(c) if c == blocked => (blocked, None),
        RuntimeFailure::Refused(msg) => ("provider_refused", non_empty_reason(msg)),
        RuntimeFailure::ReplyRefused { status } => (
            "provider_refused",
            Some(format!("HTTP prompt reply ({status})")),
        ),
        RuntimeFailure::ProtocolError { code, message } => (
            "protocol_error",
            non_empty_reason(message).or_else(|| Some(format!("Agent protocol error {code}"))),
        ),
        RuntimeFailure::ProcessExited { .. } => ("process_exited", Some(reason.to_string())),
        RuntimeFailure::PipeEof => ("pipe_eof", Some(reason.to_string())),
        RuntimeFailure::PipeFailure { .. } => ("pipe_failure", Some(reason.to_string())),
        RuntimeFailure::Deadline => ("deadline", Some(reason.to_string())),
        RuntimeFailure::HookFailed(msg) => ("hook_failed", non_empty_reason(msg)),
        RuntimeFailure::SignInRequired => ("authentication_required", Some(reason.to_string())),
        RuntimeFailure::ModelUnavailable { .. } => ("model_unavailable", Some(reason.to_string())),
        _ => ("runtime_error", non_empty_reason(&reason.to_string())),
    }
}

async fn settle_failure(
    svc: &ServiceContext,
    session: &Arc<Session>,
    pending: &PendingTurn,
    detail: RuntimeTurnDetail,
    stop_meta: (&str, Option<String>),
    message: String,
) -> Result<(), RuntimeFailure> {
    if pending.witness.after_sequence().is_none() {
        return Ok(());
    }
    validate(svc, session, &pending.context)?;
    if pending.input_only {
        refusal::explain_uncertain(svc, &pending.send_id, &message).await;
        return Ok(());
    }
    if pending.settled.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    refusal::explain_uncertain(svc, &pending.send_id, &message).await;
    let thread_id = pending
        .context
        .thread_id
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    let turn_id = Some(pending.turn.clone());
    let mut events = Vec::new();
    if pending.witness.written() && !pending.observed.load(Ordering::Acquire) {
        let claim = session
            .context
            .lock()
            .claimed_sends
            .iter()
            .find(|claim| claim.send_id == pending.send_id && claim.thread_id == thread_id)
            .cloned();
        if let Some(claim) = claim {
            let mut item = session
                .maps
                .lock()
                .routed_input(&pending.send_id, &thread_id)
                .unwrap_or_else(|| codeterm_types::agent::chat_types::ChatMsg {
                    kind: "user".into(),
                    content: claim.input.text,
                    attachments: (!claim.input.attachments.is_empty())
                        .then_some(claim.input.attachments),
                    ..Default::default()
                });
            item.id = super::events::RuntimeMaps::written_input_id(&thread_id, &pending.send_id);
            events.push(AgentRuntimeEvent::ChatItem {
                thread_id: thread_id.clone(),
                item,
            });
        }
    }
    let completed_at = now();
    let (stop_category, stop_reason) = stop_meta;
    let mut stop_input = serde_json::Map::new();
    stop_input.insert(
        "stopReason".into(),
        serde_json::Value::String(stop_category.into()),
    );
    if let Some(reason_text) = stop_reason {
        stop_input.insert("reason".into(), serde_json::Value::String(reason_text));
    }
    events.extend([
        AgentRuntimeEvent::ChatItem {
            thread_id: thread_id.clone(),
            item: codeterm_types::agent::chat_types::ChatMsg {
                id: format!("{thread_id}:turn-request-failure:{}", pending.send_id),
                kind: "status".into(),
                tool_flow_id: turn_id.clone(),
                system_subtype: Some("turn_stop_reason".into()),
                tool_input: Some(serde_json::Value::Object(stop_input)),
                timestamp: host_prompt_timestamp(completed_at),
                content: message,
                ..Default::default()
            },
        },
        AgentRuntimeEvent::TurnState {
            thread_id,
            turn_id,
            parent_thread_id: None,
            state: RuntimeTurnState::Idle,
            detail: Some(detail),
            status_line: None,
            started_at: None,
            completed_at: Some(completed_at),
        },
    ]);
    subscriber::publish_events(svc, session, pending.context.epoch, events, completed_at).await
}

pub(super) fn waiting(session: &Session, epoch: u64) -> bool {
    session.turn_requests.lock().values().any(|pending| {
        !pending.input_only
            && pending.context.epoch == epoch
            && !pending.settled.load(Ordering::Acquire)
    })
}

pub(crate) const ACTIVE_TURN_HOLD: &str = "held_active_turn";

/// A declared turn-scoped submit owns its turn until its reply, so another submit while a turn
/// is outstanding would be a concurrent prompt the runtime never declared it accepts.
pub(crate) fn holds_new_submit(session: &Session) -> bool {
    if !submit_owns_turn(session) {
        return false;
    }
    let (active, epoch) = {
        let context = session.context.lock();
        (context.active_turn_id.is_some(), context.epoch)
    };
    active || waiting(session, epoch)
}

/// Input joins a running turn only when this agent declared it. A prompt of ours must own that turn,
/// except for queued input, which the turn's end settles. A command waits like any other submit.
pub(crate) fn joins_running_turn(session: &Session, text: &str) -> bool {
    let declared = session.state.lock().mid_turn_input;
    if text.starts_with('/') || !declared || !submit_owns_turn(session) || joined::stopped(session)
    {
        return false;
    }
    let (active, epoch) = {
        let context = session.context.lock();
        (context.active_turn_id.is_some(), context.epoch)
    };
    let needs_owner = joined::reply_meaning(session) != RuntimeMidTurnReply::Queued;
    active && (!needs_owner || waiting(session, epoch))
}

pub(crate) fn holds_submit(session: &Session, text: &str) -> bool {
    holds_new_submit(session) && !joins_running_turn(session, text)
}

/// This submit was admitted into a running turn: it opens no turn of its own.
pub(super) fn submit_joins_turn(session: &Session, operation: &RuntimeOperation) -> bool {
    matches!(
        operation,
        RuntimeOperation::SubmitTurn {
            active_turn_id: Some(_),
            ..
        }
    ) && session.state.lock().mid_turn_input
}

/// A joined request owns input evidence, never completion of the foreground turn.
pub(super) fn call_joins_turn(operation: &RuntimeOperation, call: &RpcCall) -> bool {
    matches!(
        operation,
        RuntimeOperation::SubmitTurn { active_turn_id: Some(active), .. }
            if call.target.as_ref().and_then(|target| target.turn_id.as_ref()) == Some(active)
    )
}

/// Whether a refusal proves the running turn never got the input. A request that spans
/// its whole turn can still echo the input later, so its refusal proves nothing.
pub(super) fn refusal_is_final(session: &Session, operation: &RuntimeOperation) -> bool {
    submit_joins_turn(session, operation)
        || !submit_owns_turn(session)
            && matches!(
                operation,
                RuntimeOperation::SubmitTurn {
                    active_turn_id: Some(_),
                    ..
                }
            )
}

pub(super) fn submit_owns_turn(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .clone()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| {
            capability
                .turn_scoped_requests
                .iter()
                .any(|kind| kind == "submitTurn")
        })
}

pub(super) fn open_turns(session: &Session, context: &RuntimeContext) -> Vec<String> {
    session
        .turn_requests
        .lock()
        .values()
        .filter(|pending| {
            pending.context.epoch == context.epoch
                && !pending.input_only
                && pending.context.binding_nonce == context.binding_nonce
                && pending.context.thread_id == context.thread_id
                && !pending.settled.load(Ordering::Acquire)
        })
        .map(|pending| pending.turn.clone())
        .collect()
}

pub(super) fn open_turn_sends(session: &Session, context: &RuntimeContext) -> Vec<String> {
    session
        .turn_requests
        .lock()
        .values()
        .filter(|pending| {
            pending.context.epoch == context.epoch
                && !pending.input_only
                && pending.context.binding_nonce == context.binding_nonce
                && pending.context.thread_id == context.thread_id
                && !pending.settled.load(Ordering::Acquire)
        })
        .map(|pending| pending.send_id.clone())
        .collect()
}

pub(super) fn completes_with_events(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .clone()
        .and_then(|adapter| adapter.agent_runtime())
        .and_then(|capability| capability.http_sse)
        .is_some_and(|http| http.completion_events)
}

pub(super) async fn cancel_timed_out(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
) -> Result<bool, RuntimeFailure> {
    let pending = session
        .turn_requests
        .lock()
        .values()
        .filter(|pending| pending.context.epoch == epoch && !pending.input_only)
        .cloned()
        .collect::<Vec<_>>();
    for turn in &pending {
        let cancel_reason =
            "The agent did not confirm cancellation before the cancel grace expired; the turn was interrupted.";
        settle_failure(
            svc,
            session,
            turn,
            RuntimeTurnDetail::Interrupted,
            ("interrupted", Some(cancel_reason.into())),
            cancel_reason.into(),
        )
        .await?;
        turn.cancelled.send_replace(true);
    }
    Ok(!pending.is_empty())
}

/// A runtime that stopped has not failed the turn: restart and recovery own what happens next,
/// so this must not read as a provider failure that ends automatic recovery.
fn reply_failure_detail(reason: &RuntimeFailure) -> RuntimeTurnDetail {
    match reason {
        RuntimeFailure::ProcessExited { .. }
        | RuntimeFailure::PipeEof
        | RuntimeFailure::PipeFailure { .. }
        | RuntimeFailure::SseEventTooLarge { .. }
        | RuntimeFailure::StoppedByPerson
        | RuntimeFailure::Superseded => RuntimeTurnDetail::Interrupted,
        _ => RuntimeTurnDetail::Failed,
    }
}

pub(super) async fn end_for_lifecycle(svc: &ServiceContext, session: &Arc<Session>, reason: &str) {
    let mut pending = session
        .turn_requests
        .lock()
        .values()
        .cloned()
        .collect::<Vec<_>>();
    // Joined input settles for itself before its turn's end could speak for it.
    pending.sort_by_key(|request| !request.input_only);
    for turn in pending {
        let _ = settle_failure(
            svc,
            session,
            &turn,
            RuntimeTurnDetail::Interrupted,
            ("interrupted", non_empty_reason(reason)),
            reason.into(),
        )
        .await;
        turn.cancelled.send_replace(true);
        if turn.outcome.borrow().is_none() {
            turn.outcome
                .send_replace(Some(Err(RuntimeFailure::Refused(reason.into()))));
        }
    }
}

fn now() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

#[cfg(test)]
pub(super) mod tests;
