use super::super::super::engine::{self, Session};
use super::super::super::events;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::RuntimeContext;
use std::sync::Arc;

/// Input the agent gave back unread: waiting messages from the person run as the next turn
/// (once), waiting envelopes return to a post-stop hold, and the turn-starter stays failed.
pub(super) async fn settle_withdrawn(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    thread_id: &str,
    send_id: &str,
    turn_id: &str,
) {
    use crate::service::pending_delivery_payloads::user_sends::continuity::WithdrawnRequeue;
    let has_live_claim = session
        .context
        .lock()
        .claimed_sends
        .iter()
        .any(|claim| claim.send_id == send_id && claim.thread_id == thread_id);
    if !has_live_claim {
        return;
    }
    let joined_input = super::super::super::turn_requests::is_joined_input(session, send_id);
    if !super::super::super::turn_requests::evidence(session, send_id, thread_id, turn_id) {
        return;
    }
    let stopped_by_person = joined_input
        && session
            .recovery
            .was_stopped_by_person(context.epoch, thread_id, turn_id, send_id);
    let prepared = if stopped_by_person {
        let store = svc.pending_delivery_payloads.user_sends.clone();
        let tab = context.tab_id.clone();
        let send = send_id.to_owned();
        let nonce = context.binding_nonce.clone();
        match tokio::task::spawn_blocking(move || {
            store.prepare_withdrawn_requeue(&tab, &send, &nonce)
        })
        .await
        {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(reason)) => {
                log::warn!(
                    "[runtime-send] tab={} send_id={send_id} prepare requeue after stop failed: {reason}",
                    context.tab_id
                );
                WithdrawnRequeue::NotRequeued
            }
            Err(reason) => {
                log::error!("[runtime-send] prepare requeue task failed: {reason}");
                WithdrawnRequeue::NotRequeued
            }
        }
    } else {
        WithdrawnRequeue::NotRequeued
    };
    let candidate = match prepared {
        WithdrawnRequeue::PersonNextTurn(record) => Some((
            record.authority,
            crate::service::chat_send_transaction::RPC_SENDING_AFTER_STOP,
            "queued for next turn",
        )),
        WithdrawnRequeue::HeldEnvelope(record) => Some((
            record.authority.clone(),
            record.stop_reason(),
            "held after stop",
        )),
        WithdrawnRequeue::NotRequeued => None,
    };
    if let Some((authority, pending_reason, label)) = candidate {
        // Transition the ledger BEFORE exposing Queued on disk so drain can never claim a send
        // whose old rpc_by_id handoff is still registered.
        if let Some((status, rollback)) = svc.chat_send_ledger.requeue_withdrawn_rpc_send(
            &context.tab_id,
            thread_id,
            &context.binding_nonce,
            send_id,
            authority,
            pending_reason,
        ) {
            let binding_still_live = engine::validate_binding(svc, session).is_ok()
                && session.context.lock().binding_nonce == context.binding_nonce;
            let committed = if binding_still_live {
                let store = svc.pending_delivery_payloads.user_sends.clone();
                let tab = context.tab_id.clone();
                let send = send_id.to_owned();
                let nonce = context.binding_nonce.clone();
                match tokio::task::spawn_blocking(move || {
                    store.commit_withdrawn_requeue(&tab, &send, &nonce)
                })
                .await
                {
                    Ok(Ok(WithdrawnRequeue::NotRequeued)) => false,
                    Ok(Ok(_)) => true,
                    Ok(Err(reason)) => {
                        log::warn!(
                            "[runtime-send] tab={} send_id={send_id} commit requeue after stop failed: {reason}",
                            context.tab_id
                        );
                        false
                    }
                    Err(reason) => {
                        log::error!("[runtime-send] commit requeue task failed: {reason}");
                        false
                    }
                }
            } else {
                false
            };
            if committed {
                super::super::super::turn_requests::joined::retire_withdrawn(session, send_id);
                session
                    .context
                    .lock()
                    .claimed_sends
                    .retain(|claim| claim.send_id != send_id);
                session.maps.lock().forget_input_claim(send_id);
                let written_id = events::RuntimeMaps::written_input_id(thread_id, send_id);
                super::super::super::transcript::withdraw(session, &written_id);
                super::super::super::inbound::requeue_withdrawn_digest_members(
                    svc, session, context, thread_id, send_id, turn_id,
                )
                .await;
                svc.chat_send_ledger.wake_requeued_owner(&context.tab_id);
                svc.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(status).unwrap_or_default(),
                );
                log::info!(
                    "[runtime-send] tab={} send_id={send_id} turn={turn_id} withdrawn unread; {label}",
                    context.tab_id
                );
                session.control_changes.send_replace(());
                return;
            }
            svc.chat_send_ledger.rollback_requeued_rpc_send(rollback);
        }
    }
    let Some(status) = svc.chat_send_ledger.withdraw_rpc_send(
        &context.tab_id,
        thread_id,
        &context.binding_nonce,
        send_id,
    ) else {
        return;
    };
    session
        .context
        .lock()
        .claimed_sends
        .retain(|claim| claim.send_id != send_id);
    session.maps.lock().forget_input_claim(send_id);
    svc.ui.emit(
        "chat-send-status",
        serde_json::to_value(status).unwrap_or_default(),
    );
    log::info!(
        "[runtime-send] tab={} send_id={send_id} turn={turn_id} withdrawn unread",
        context.tab_id
    );
    super::super::super::inbound::confirm_digest_members(svc, session, context, send_id).await;
    let (owner, send) = (svc.clone(), send_id.to_owned());
    if let Err(reason) = tokio::task::spawn_blocking(move || {
        let _ = super::super::super::inbound::persist_outcome(&owner, &send);
    })
    .await
    {
        log::error!("[runtime-send] withdrawn outcome task failed: {reason}");
    }
    session.control_changes.send_replace(());
}
