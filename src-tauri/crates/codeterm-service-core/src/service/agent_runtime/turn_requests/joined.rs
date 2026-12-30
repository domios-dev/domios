//! Input that joined a running turn and whose own reply does not prove it was read.
//!
//! The request that opened the turn stays its only owner. A joined prompt may replace it at the
//! agent, which then answers the older prompt early; the owner takes over the newer prompt's reply,
//! so nothing outside this module ever sees that early answer as the end of a turn.

use super::*;
use crate::service::chat_send_transaction::ChatSendState;

type PromptReply = Result<rpc::TurnReply, RuntimeFailure>;

pub(super) fn close(owner: &PendingTurn) {
    owner.link.closing.store(true, Ordering::Release);
}

/// How one request takes part in a turn it shares with others.
pub(super) struct Link {
    pub(super) prompt: bool,
    closing: AtomicBool,
    accepted: AtomicU64,
    reply: watch::Sender<Option<PromptReply>>,
}

impl Default for Link {
    fn default() -> Self {
        Self::new(false)
    }
}

impl Link {
    pub(super) fn new(prompt: bool) -> Self {
        Self {
            prompt,
            closing: AtomicBool::new(false),
            accepted: AtomicU64::new(0),
            reply: watch::channel(None).0,
        }
    }

    pub(super) fn accepted_after(&self) -> Option<u64> {
        self.accepted.load(Ordering::Acquire).checked_sub(1)
    }
}

pub(in crate::service::agent_runtime) fn reply_meaning(session: &Session) -> RuntimeMidTurnReply {
    super::boundary::effective_mid_turn_reply(session)
}

pub(in crate::service::agent_runtime) fn replies_with_turn(session: &Session) -> bool {
    reply_meaning(session) == RuntimeMidTurnReply::Turn
}

/// This send would join the running turn and stay open until its own evidence.
pub(in crate::service::agent_runtime) fn takes_input(session: &Session, text: &str) -> bool {
    !reply_meaning(session).is_delivered() && joins_running_turn(session, text)
}

/// A stopped turn takes no more input: what was not written yet waits for the next turn.
pub(super) fn stopped(session: &Session) -> bool {
    session.prompts_cancelled.load(Ordering::Acquire)
}

fn shares_turn(left: &PendingTurn, right: &PendingTurn) -> bool {
    left.turn == right.turn
        && left.context.epoch == right.context.epoch
        && left.context.binding_nonce == right.context.binding_nonce
        && left.context.thread_id == right.context.thread_id
}

fn turn_completed(session: &Session, pending: &PendingTurn) -> bool {
    pending
        .context
        .thread_id
        .as_deref()
        .is_some_and(|thread| session.completions.lock().contains(thread, &pending.turn))
}

/// Refuses the write once the owner has taken the turn's last reply, so input can never open an
/// unowned turn. The owner decides that under the same lock.
pub(super) fn guard(
    session: &Arc<Session>,
    pending: &Arc<PendingTurn>,
    inner: Option<rpc::PrewriteGuard>,
) -> rpc::PrewriteGuard {
    let (session, pending) = (session.clone(), pending.clone());
    Arc::new(move || {
        let open = session.turn_requests.lock().values().any(|owner| {
            !owner.input_only
                && shares_turn(owner, &pending)
                && !owner.settled.load(Ordering::Acquire)
                && !owner.link.closing.load(Ordering::Acquire)
        });
        if !open || stopped(&session) {
            return Err(RuntimeFailure::PrewriteRefused(
                "The running turn ended before this input joined it".into(),
            ));
        }
        inner.as_ref().map_or(Ok(()), |guard| guard())
    })
}

/// An explicit error reply from the agent itself (never a host-synthesized unreadable reply).
fn explicit_error(reply: &rpc::TurnReply) -> bool {
    matches!(&reply.result, Err(error) if !rpc::unreadable(error))
}

/// A joined prompt whose explicit error arrived before the running prompt's reply never replaced
/// that running prompt.
fn refused_before(joined: &rpc::TurnReply, running: &rpc::TurnReply) -> bool {
    explicit_error(joined) && joined.received < running.received
}

/// True when an earlier non-refused prompt in the same turn was still unanswered at `received`,
/// proving this error arrived while that prompt still owned the turn.
fn has_earlier_unanswered(session: &Session, pending: &PendingTurn, received: u64) -> bool {
    session.turn_requests.lock().values().any(|other| {
        other.order < pending.order
            && shares_turn(other, pending)
            && !other.refused.load(Ordering::Acquire)
            && (!other.input_only || other.witness.written() || other.witness.handed_off())
            && other
                .witness
                .reply_order()
                .is_none_or(|order| received < order)
    })
}

/// Follows the prompts that replaced this turn's own, and returns the reply that ends the turn
/// with the prompt it answers.
pub(super) async fn final_reply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    owner: &PendingTurn,
    mut reply: rpc::TurnReply,
) -> Result<(rpc::TurnReply, Option<Arc<PendingTurn>>), RuntimeFailure> {
    let mut last = None;
    if owner.input_only || !replies_with_turn(session) {
        return Ok((reply, last));
    }
    let mut after = owner.order;
    loop {
        let next = {
            let requests = session.turn_requests.lock();
            let next = requests
                .values()
                .filter(|next| next.link.prompt && next.order > after && shares_turn(next, owner))
                .min_by_key(|next| next.order)
                .cloned();
            if next.is_none() {
                owner.link.closing.store(true, Ordering::Release);
            }
            next
        };
        let Some(next) = next else {
            return Ok((reply, last));
        };
        after = next.order;
        next.witness.wait_departed().await;
        if !next.witness.written() && !next.witness.handed_off() {
            continue;
        }
        let already_earlier = next.refused.load(Ordering::Acquire)
            || next
                .witness
                .reply_order()
                .is_some_and(|order| order < reply.received);
        if !already_earlier {
            next.link
                .accepted
                .store(reply.through + 1, Ordering::Release);
            session.control_changes.send_replace(());
            log::debug!(
                "[delivery-stage] tab={} send_id={} stage=joined_prompt_accepted turn={}",
                owner.context.tab_id,
                next.send_id,
                owner.turn
            );
        }
        let answered = next_reply(owner, &next).await?;
        if refused_before(&answered, &reply) {
            next.link.accepted.store(0, Ordering::Release);
            continue;
        }
        if let Some(error) = reply
            .result
            .as_ref()
            .err()
            .filter(|error| !rpc::unreadable(error))
        {
            log::warn!(
                "[agent-runtime] tab={} turn={} an earlier message failed before a newer one: {}",
                owner.context.tab_id,
                owner.turn,
                error.message
            );
            // The turn goes on under the newer prompt, so this error is shown, not settled.
            subscriber::tell_in_turn(
                svc,
                session,
                "An error stopped the agent on an earlier message, and it went on with the newer one. Send the earlier message again if it was not answered.",
            );
        }
        reply = answered;
        last = Some(next);
    }
}

async fn next_reply(owner: &PendingTurn, next: &PendingTurn) -> PromptReply {
    let mut answers = next.link.reply.subscribe();
    let mut cancelled = owner.cancelled.subscribe();
    loop {
        if let Some(reply) = answers.borrow_and_update().clone() {
            return reply;
        }
        if *cancelled.borrow_and_update() {
            return Err(RuntimeFailure::Superseded);
        }
        tokio::select! {
            changed = answers.changed() => changed.map_err(|_| RuntimeFailure::PipeEof)?,
            changed = cancelled.changed() => changed.map_err(|_| RuntimeFailure::PipeEof)?,
        }
    }
}

pub(super) fn ended_normally(pending: &PendingTurn, events: &[AgentRuntimeEvent]) -> bool {
    let normal = events.iter().any(|event| {
        matches!(
            event,
            AgentRuntimeEvent::TurnState {
                turn_id: Some(turn),
                state: RuntimeTurnState::Idle,
                detail: None,
                ..
            } if *turn == pending.turn
        )
    });
    let stopped_short = events.iter().any(|event| {
        matches!(event, AgentRuntimeEvent::ChatItem { item, .. }
            if item.system_subtype.as_deref() == Some("turn_stop_reason"))
    });
    normal && !stopped_short
}

/// The turn ended normally on this prompt's own reply, which is the proof that it was read.
pub(super) fn final_prompt_evidence(
    pending: &PendingTurn,
    last: Option<&PendingTurn>,
    events: &[AgentRuntimeEvent],
) -> Option<AgentRuntimeEvent> {
    let last = last.filter(|last| !last.observed.load(Ordering::Acquire))?;
    ended_normally(pending, events).then(|| AgentRuntimeEvent::SendEvidence {
        thread_id: last.context.thread_id.clone().unwrap_or_default(),
        send_id: last.send_id.clone(),
        turn_id: last.turn.clone(),
        item_id: None,
    })
}

/// A whole later turn passed without proof: "not read yet" would no longer be true.
pub(super) async fn note_worked_on(
    svc: &ServiceContext,
    session: &Arc<Session>,
    turn: &PendingTurn,
) {
    for send in late::unproven_before(session, turn) {
        if let Some(status) = svc.chat_send_ledger.release_rpc_kept(
            &send,
            "The agent has worked on since; it may have read this",
        ) {
            emit(svc, Some(status));
            persist(svc, &send).await;
            super::super::inbound::sync_digest_members(svc, session, &turn.context, &send).await;
        }
    }
    session.control_changes.send_replace(());
}

/// Owns one joined prompt from its write to its proof or the end of the turn.
pub(super) async fn drive(
    svc: ServiceContext,
    session: Arc<Session>,
    process: Arc<Process>,
    pending: Arc<PendingTurn>,
    call: RpcCall,
    guard: rpc::PrewriteGuard,
) {
    let reply = await_prompt_reply(&svc, &session, &process, &pending, &call, guard).await;
    let departed = pending.witness.written() || pending.witness.handed_off();
    if let Err(reason) = &reply {
        if !departed {
            pending.outcome.send_replace(Some(Err(reason.clone())));
        }
    }
    let refused = if departed
        && !pending.observed.load(Ordering::Acquire)
        && !*pending.cancelled.borrow()
        && !turn_completed(&session, &pending)
    {
        match &reply {
            Ok(answered)
                if explicit_error(answered)
                    && has_earlier_unanswered(&session, &pending, answered.received) =>
            {
                let reason = match &answered.result {
                    Err(error) if !error.message.trim().is_empty() => error.message.as_str(),
                    _ => "The agent refused this message while busy",
                };
                refuse_joined(&svc, &session, &process, &pending, answered.through, reason).await
            }
            _ => false,
        }
    } else {
        false
    };
    let disconnected = matches!(
        &reply,
        Err(RuntimeFailure::PipeEof
            | RuntimeFailure::PipeFailure { .. }
            | RuntimeFailure::ProcessExited { .. })
    );
    pending.link.reply.send_replace(Some(reply));
    if departed && !refused {
        settle_at_turn_end(&svc, &session, &process, &pending, disconnected).await;
    }
    release(&svc, &session, &pending);
}

/// Waits until stream events through `through` are applied, rechecks own-session evidence, and
/// settles a refused joined prompt (and any folded digest members) as honestly not delivered
/// without ending or failing the running turn and without resending.
async fn refuse_joined(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Process,
    pending: &PendingTurn,
    through: u64,
    reason: &str,
) -> bool {
    if wait_for_updates(svc, session, process, pending, through)
        .await
        .is_err()
    {
        return false;
    }
    let delivered = |svc: &ServiceContext, pending: &PendingTurn| {
        pending.observed.load(Ordering::Acquire)
            || svc
                .chat_send_ledger
                .status(&pending.send_id)
                .is_some_and(|status| status.state == ChatSendState::Sent)
    };
    if delivered(svc, pending) || validate(svc, session, &pending.context).is_err() {
        return false;
    }
    let Some(thread) = pending.context.thread_id.as_deref() else {
        return false;
    };
    let Some(status) = svc
        .chat_send_ledger
        .fail_rpc_unwritten(&pending.send_id, reason)
    else {
        if delivered(svc, pending) {
            return false;
        }
        pending.refused.store(true, Ordering::Release);
        pending.settled.store(true, Ordering::Release);
        return true;
    };
    pending.refused.store(true, Ordering::Release);
    pending.settled.store(true, Ordering::Release);
    session
        .context
        .lock()
        .claimed_sends
        .retain(|claim| claim.send_id != pending.send_id);
    session.maps.lock().forget_input_claim(&pending.send_id);
    let written_id = super::super::events::RuntimeMaps::written_input_id(thread, &pending.send_id);
    super::super::transcript::withdraw(session, &written_id);
    emit(svc, Some(status));
    persist(svc, &pending.send_id).await;
    super::super::inbound::confirm_digest_members(svc, session, &pending.context, &pending.send_id)
        .await;
    log::warn!(
        "[runtime-send] tab={} send_id={} turn={} joined prompt refused before replacing running turn; marked not delivered",
        pending.context.tab_id,
        pending.send_id,
        pending.turn
    );
    true
}

async fn await_prompt_reply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Process,
    pending: &PendingTurn,
    call: &RpcCall,
    guard: rpc::PrewriteGuard,
) -> PromptReply {
    let mut changes = session.control_changes.subscribe();
    let mut ended = process.ended.clone();
    let mut cancelled = pending.cancelled.subscribe();
    let reply = process
        .client
        .request_turn(call, Some(guard), pending.witness.clone());
    tokio::pin!(reply);
    loop {
        // Polled first: the request is always queued, so its witness always leaves the pending state.
        tokio::select! {
            biased;
            reply = &mut reply => return reply,
            _ = changes.changed() => {},
            _ = ended.changed() => {
                if let Some(reason) = ended.borrow().clone() { return Err(reason); }
            },
            _ = cancelled.changed() => {},
        }
        validate(svc, session, &pending.context)?;
        if *cancelled.borrow_and_update() || turn_completed(session, pending) {
            return Err(RuntimeFailure::Superseded);
        }
    }
}

/// Registers input the agent already acknowledged as queued; its send stays open until proven.
pub(in crate::service::agent_runtime) fn await_evidence(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    send_id: &str,
    turn: String,
) {
    let witness = Arc::new(rpc::WriteWitness::default());
    witness.prove_written();
    let pending = Arc::new(PendingTurn {
        context: context.clone(),
        send_id: send_id.into(),
        settled: AtomicBool::new(false),
        refused: AtomicBool::new(false),
        observed: AtomicBool::new(false),
        had_predecessor: true,
        input_only: true,
        joined: true,
        link: Link::default(),
        started_at: now(),
        order: NEXT_REQUEST.fetch_add(1, Ordering::Relaxed),
        activity: tokio::sync::OnceCell::new(),
        // Already filled: the agent's own echo publishes this row where the model read it.
        written_input: tokio::sync::OnceCell::new_with(Some(())),
        turn,
        witness,
        outcome: watch::channel(None).0,
        cancelled: watch::channel(false).0,
    });
    session
        .turn_requests
        .lock()
        .insert(send_id.into(), pending.clone());
    // The evidence may have been applied before this request was registered.
    if svc
        .chat_send_ledger
        .status(send_id)
        .is_some_and(|status| status.state == ChatSendState::Sent)
    {
        pending.observed.store(true, Ordering::Release);
    }
    let (owner, runtime, process) = (svc.clone(), session.clone(), process.clone());
    spawn_turn_task(svc, &context.tab_id, async move {
        settle_at_turn_end(&owner, &runtime, &process, &pending, false).await;
        release(&owner, &runtime, &pending);
    });
}

async fn settle_at_turn_end(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Process,
    pending: &PendingTurn,
    disconnected: bool,
) {
    let result = wait_for_completion(svc, session, process, pending).await;
    // A lost connection fails the turn, which completes it before the process reports its exit.
    let gone = disconnected
        || process.ended.borrow().is_some()
        || process.client.ended().borrow().is_some();
    if pending.observed.load(Ordering::Acquire) {
        log::debug!(
            "[runtime-send] send_id={} joined input confirmed",
            pending.send_id
        );
    } else if pending.link.prompt && gone {
        emit(
            svc,
            svc.chat_send_ledger.note_rpc_unproven(&pending.send_id),
        );
    } else if let Err(reason) = result {
        log::debug!(
            "[runtime-send] send_id={} joined input never confirmed: {reason}",
            pending.send_id
        );
        refusal::explain_uncertain(svc, &pending.send_id, &reason.to_string()).await;
    } else if session.prompts_cancelled.load(Ordering::Acquire) {
        emit(
            svc,
            svc.chat_send_ledger
                .note_rpc_turn_ended_unproven(&pending.send_id, true),
        );
    } else if pending.link.accepted_after().is_some() && !*pending.cancelled.borrow() {
        // A live agent keeps the prompt it took in and may read it in its next turn.
        emit(
            svc,
            svc.chat_send_ledger
                .note_rpc_kept_by_agent(&pending.send_id),
        );
    } else {
        emit(
            svc,
            svc.chat_send_ledger.mark_rpc_uncertain(&pending.send_id),
        );
    }
    if !(*pending.cancelled.borrow() && pending.observed.load(Ordering::Acquire)) {
        persist(svc, &pending.send_id).await;
        super::super::inbound::sync_digest_members(
            svc,
            session,
            &pending.context,
            &pending.send_id,
        )
        .await;
    }
}

async fn persist(svc: &ServiceContext, send_id: &str) {
    let (owner, send) = (svc.clone(), send_id.to_owned());
    if let Err(reason) = tokio::task::spawn_blocking(move || {
        super::super::inbound::persist_outcome(&owner, &send);
    })
    .await
    {
        log::error!("[runtime-send] joined outcome task failed: {reason}");
    }
}

pub(super) fn release(svc: &ServiceContext, session: &Arc<Session>, pending: &PendingTurn) {
    let mut requests = session.turn_requests.lock();
    if requests
        .get(&pending.send_id)
        .is_some_and(|current| current.order == pending.order)
    {
        requests.remove(&pending.send_id);
    }
    drop(requests);
    session.control_changes.send_replace(());
    super::super::capacity_retry::resume_after_owner_idle(svc, &pending.context.tab_id);
    crate::service::provider_accounts::runtime_boundary(svc, session);
    svc.wake_user_owner_on_state_change(&pending.context.tab_id);
}

/// Drops a joined input's wait entry before its send_id is re-submitted as a new turn.
pub(in crate::service::agent_runtime) fn retire_withdrawn(session: &Session, send: &str) {
    let mut requests = session.turn_requests.lock();
    if requests.get(send).is_some_and(|pending| pending.input_only) {
        if let Some(pending) = requests.remove(send) {
            pending.observed.store(true, Ordering::Release);
            pending.settled.store(true, Ordering::Release);
            pending.cancelled.send_replace(true);
        }
    }
}

/// The row this host showed for a joined prompt when it was written; the agent echoes none.
pub(in crate::service::agent_runtime) fn written_row(
    session: &Session,
    thread: &str,
    send_id: &str,
) -> Option<String> {
    if !replies_with_turn(session) {
        return None;
    }
    let id = super::super::events::RuntimeMaps::written_input_id(thread, send_id);
    session
        .cache
        .lock()
        .get(&id)
        .is_some_and(|item| item.kind == "user")
        .then_some(id)
}

pub(super) fn emit(svc: &ServiceContext, status: Option<impl serde::Serialize>) {
    if let Some(status) = status {
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
    }
}

#[cfg(test)]
mod tests;
