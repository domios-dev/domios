use super::*;

pub(super) async fn ends_turn(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Process,
    pending: &PendingTurn,
    operation: &RuntimeOperation,
    plan: &RuntimePlan,
    reply: &rpc::TurnReply,
) -> Result<bool, RuntimeFailure> {
    if pending.input_only || !joined::replies_with_turn(session) {
        return Ok(false);
    }
    wait_for_updates(svc, session, process, pending, reply.through).await?;
    let adapter = session
        .adapter
        .lock()
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    let own_reply = match &reply.result {
        Ok(value) => RpcReply::Success {
            value: value.clone(),
        },
        Err(error) => RpcReply::Error {
            error: error.clone(),
        },
    };
    tokio::time::timeout(
        RUNTIME_HOOK_DEADLINE,
        adapter.runtime_reply_ends_turn(
            &pending.context,
            operation,
            &plan.state,
            &own_reply,
            reply.through,
        ),
    )
    .await
    .map_err(|_| RuntimeFailure::Deadline)?
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))
}

pub(super) fn retire(
    svc: &ServiceContext,
    session: &Session,
    process: &Process,
    pending: &PendingTurn,
) {
    session.thread_loaded.store(false, Ordering::Release);
    session.state.lock().unload(
        pending.context.epoch,
        &RuntimeFailure::ProcessExited {
            code: None,
            signal: None,
            stderr: String::new(),
            requested: true,
        },
    );
    process.stop();
    process.client.close(RuntimeFailure::Superseded);
    engine::publish(svc, &pending.context.tab_id, session);
}

pub(super) async fn guard<'a>(
    session: &'a Session,
    pending: &PendingTurn,
    terminal: bool,
) -> Result<Option<tokio::sync::SemaphorePermit<'a>>, RuntimeFailure> {
    if !terminal {
        return Ok(None);
    }
    joined::close(pending);
    session
        .gate
        .acquire()
        .await
        .map(Some)
        .map_err(|_| RuntimeFailure::Superseded)
}
