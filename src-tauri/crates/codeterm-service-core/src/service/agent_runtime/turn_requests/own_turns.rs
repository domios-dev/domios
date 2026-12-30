use super::*;

/// A joined request owns input evidence, never completion of the foreground turn.
pub(in crate::service::agent_runtime) fn call_joins_turn(
    operation: &RuntimeOperation,
    call: &RpcCall,
) -> bool {
    matches!(operation, RuntimeOperation::SubmitTurn { active_turn_id: Some(active), .. }
        if call.target.as_ref().and_then(|target| target.turn_id.as_ref()) == Some(active))
}

/// Response-completed providers have no turn to cancel once their request has settled, unless
/// the runtime declared that it starts turns itself and one is running.
pub(in crate::service::agent_runtime) fn no_provider_turn(session: &Session, epoch: u64) -> bool {
    submit_owns_turn(session)
        && !completes_with_events(session)
        && !waiting(session, epoch)
        && !(starts_own_turns(session) && session.context.lock().active_turn_id.is_some())
}

fn starts_own_turns(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .clone()
        .and_then(|adapter| adapter.agent_runtime())
        .and_then(|capability| capability.interrupt)
        .is_some_and(|interrupt| interrupt.agent_started_turns)
}

/// A turn the agent starts after a Stop asks its own questions; the Stop cancelled only earlier ones.
pub(in crate::service::agent_runtime) fn opens_own_turn(
    session: &Session,
    context: &RuntimeContext,
    turn: Option<&str>,
) -> bool {
    turn.is_some()
        && context.active_turn_id.as_deref() != turn
        && starts_own_turns(session)
        && !session
            .turn_requests
            .lock()
            .values()
            .any(|pending| Some(pending.turn.as_str()) == turn)
}
