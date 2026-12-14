use super::*;

pub(super) async fn apply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    pending: &PendingTurn,
    reply: &RpcReply,
    reason: &codeterm_plugin::agent_runtime::RuntimeFailure,
    before_acceptance: bool,
) -> Result<(), RuntimeFailure> {
    // A busy agent may still record the written prompt, so the refusal settles it as uncertain with
    // a visible reason: no Retry, and late own-session evidence still delivers it.
    if !eligible(
        reply,
        reason.code,
        before_acceptance,
        pending.had_predecessor,
        pending.observed.load(Ordering::Acquire),
        pending.outcome.borrow().is_some(),
    ) {
        return Ok(());
    }
    validate(svc, session, &pending.context)?;
    let thread = pending
        .context
        .thread_id
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    let Some(status) = svc
        .chat_send_ledger
        .mark_rpc_uncertain(&pending.send_id)
        .or_else(|| svc.chat_send_ledger.status(&pending.send_id))
        .filter(|status| {
            status.tab_id == pending.context.tab_id
                && status.state == crate::service::chat_send_transaction::ChatSendState::Unknown
        })
    else {
        return Ok(());
    };
    session.maps.lock().remember_refused_claim(
        pending.context.epoch,
        &pending.send_id,
        &pending.turn,
    );
    pending.refused.store(true, Ordering::Release);
    pending.settled.store(true, Ordering::Release);
    let status = svc
        .chat_send_ledger
        .note_rpc_refused_while_busy(&pending.send_id)
        .unwrap_or(status);
    svc.ui.emit(
        "chat-send-status",
        serde_json::to_value(status).unwrap_or_default(),
    );
    persist(svc, &pending.send_id).await;
    subscriber::publish_events(
        svc,
        session,
        pending.context.epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: thread,
            turn_id: Some(pending.turn.clone()),
            parent_thread_id: None,
            state: RuntimeTurnState::Idle,
            detail: Some(RuntimeTurnDetail::Failed),
            status_line: None,
            started_at: None,
            completed_at: Some(now()),
        }],
        now(),
    )
    .await
}

/// The plugin vouches for this exact code: its host raises it only before handing over the prompt.
pub(super) fn proven_unwritten(
    capability: &codeterm_plugin::agent_runtime::AgentRuntimeCapability,
    reply: &RpcReply,
    code: RuntimeFailureCode,
    before_acceptance: bool,
    observed: bool,
    has_outcome: bool,
) -> bool {
    before_acceptance
        && code == RuntimeFailureCode::ProviderRefused
        && matches!(reply, RpcReply::Error { error }
            if capability.unwritten_refusal_codes.contains(&error.code))
        && !observed
        && !has_outcome
}

/// The agent never got this prompt, so the send fails with its reason and the owner may retry it.
/// Nothing resends it.
pub(super) async fn fail_unwritten(
    svc: &ServiceContext,
    session: &Arc<Session>,
    pending: &PendingTurn,
    reason: &str,
) -> Result<(), RuntimeFailure> {
    validate(svc, session, &pending.context)?;
    let thread = pending
        .context
        .thread_id
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    let Some(status) = svc
        .chat_send_ledger
        .fail_rpc_unwritten(&pending.send_id, reason)
    else {
        return Ok(());
    };
    pending.settled.store(true, Ordering::Release);
    session
        .context
        .lock()
        .claimed_sends
        .retain(|claim| claim.send_id != pending.send_id);
    session.maps.lock().forget_input_claim(&pending.send_id);
    // The row shown at the write would otherwise stay as a message the agent never received.
    session
        .cache
        .lock()
        .withdraw(&super::super::events::RuntimeMaps::written_input_id(
            &thread,
            &pending.send_id,
        ));
    session
        .capacity_retry
        .lock()
        .settled_without_agent(&pending.turn);
    svc.ui.emit(
        "chat-send-status",
        serde_json::to_value(status).unwrap_or_default(),
    );
    persist(svc, &pending.send_id).await;
    super::super::inbound::confirm_digest_members(svc, session, &pending.context, &pending.send_id)
        .await;
    subscriber::publish_events(
        svc,
        session,
        pending.context.epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: thread,
            turn_id: Some(pending.turn.clone()),
            parent_thread_id: None,
            state: RuntimeTurnState::Idle,
            detail: Some(RuntimeTurnDetail::Failed),
            status_line: None,
            started_at: None,
            completed_at: Some(now()),
        }],
        now(),
    )
    .await
}

/// An unconfirmed send always says why, at once and after a restart.
pub(super) async fn explain_uncertain(svc: &ServiceContext, send_id: &str, reason: &str) {
    if let Some(status) = svc.chat_send_ledger.explain_rpc_uncertain(send_id, reason) {
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
        persist(svc, send_id).await;
    }
}

async fn persist(svc: &ServiceContext, send_id: &str) {
    let Some(status) = svc.chat_send_ledger.status(send_id) else {
        return;
    };
    let owner = svc.clone();
    let saved = tokio::task::spawn_blocking(move || {
        owner
            .pending_delivery_payloads
            .user_sends
            .persist_runtime_status(&status)
    })
    .await
    .map_err(|reason| reason.to_string())
    .and_then(|result| result);
    if let Err(reason) = saved {
        log::error!("[runtime-send] send_id={send_id} reason was not saved: {reason}");
    }
}

fn eligible(
    reply: &RpcReply,
    code: RuntimeFailureCode,
    before_acceptance: bool,
    overlapping: bool,
    observed: bool,
    has_outcome: bool,
) -> bool {
    before_acceptance
        && code == RuntimeFailureCode::ProviderRefused
        && matches!(reply, RpcReply::Error { error } if error.code == -32602)
        && overlapping
        && !observed
        && !has_outcome
}

#[cfg(test)]
mod tests;
