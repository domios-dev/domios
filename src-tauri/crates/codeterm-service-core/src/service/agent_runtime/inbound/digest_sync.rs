use super::{emit_status, persist_outcome};
use crate::service::{
    agent_runtime::{
        engine::{self, Session},
        events,
    },
    chat_send_transaction::{
        ChatSendState, RPC_KEPT_BY_AGENT, RPC_MAY_HAVE_READ, RPC_PROCESS_ENDED,
        RPC_TURN_UNANSWERED, RPC_WITHDRAWN_UNREAD,
    },
    pending_delivery_payloads::user_sends::continuity::WithdrawnRequeue,
    ServiceContext,
};
use codeterm_plugin::agent_runtime::RuntimeContext;
use std::sync::Arc;

pub(in crate::service::agent_runtime) fn retire_kept_record(
    svc: &ServiceContext,
    tab: &str,
    send_id: &str,
) {
    let store = &svc.pending_delivery_payloads.user_sends;
    if let Ok(records) = store.records(tab) {
        if let Some(record) = records.into_iter().find(|r| r.send_id == send_id) {
            let _ = store.complete(&record);
        }
    }
    super::super::capture::retire(send_id);
}

pub(in crate::service::agent_runtime) async fn confirm_digest_members(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    head: &str,
) {
    sync_digest_members(svc, session, context, head).await;
}

/// Propagates the digest head's terminal or kept-unread outcome to every member that travelled in it.
pub(in crate::service::agent_runtime) async fn sync_digest_members(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    head: &str,
) {
    let Some(head_status) = svc.chat_send_ledger.status(head) else {
        return;
    };
    match head_status.state {
        ChatSendState::Failed => {
            let Some(reason) = head_status.error else {
                return;
            };
            let members = session.maps.lock().take_digest(head);
            for member in members {
                let status = if reason == RPC_WITHDRAWN_UNREAD {
                    context.thread_id.as_deref().and_then(|thread| {
                        svc.chat_send_ledger.withdraw_rpc_send(
                            &context.tab_id,
                            thread,
                            &context.binding_nonce,
                            &member,
                        )
                    })
                } else {
                    svc.chat_send_ledger.fail_rpc_unwritten(&member, &reason)
                };
                if let Some(status) = status {
                    super::super::transcript::withdraw(session, &member);
                    emit_status(svc, status);
                    let owner = svc.clone();
                    let tab = context.tab_id.clone();
                    let send = member.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        retire_kept_record(&owner, &tab, &send);
                        persist_outcome(&owner, &send);
                    })
                    .await;
                }
            }
        }
        ChatSendState::Sent => {
            let Some(thread) = context.thread_id.as_deref() else {
                return;
            };
            let active_turn = session.context.lock().active_turn_id.clone();
            let members = session.maps.lock().digest_members(head);
            let mut confirmed = Vec::with_capacity(members.len());
            for member in &members {
                if let Some(turn) = active_turn.as_deref() {
                    svc.chat_send_ledger.trace_rpc_turn(
                        &context.tab_id,
                        thread,
                        &context.binding_nonce,
                        member,
                        turn,
                        &session.provider,
                    );
                }
                let written_id = events::RuntimeMaps::written_input_id(thread, member);
                let has_row = session
                    .cache
                    .lock()
                    .get(&written_id)
                    .is_some_and(|item| item.kind == "user");
                if let Some(status) = svc.chat_send_ledger.confirm_rpc_send(
                    &context.tab_id,
                    thread,
                    &context.binding_nonce,
                    member,
                    has_row.then_some(written_id.as_str()),
                ) {
                    emit_status(svc, status);
                    log::debug!(
                        "[delivery-stage] tab={} head={head} send_id={member} stage=delivered channel=digest",
                        context.tab_id
                    );
                    confirmed.push(member.clone());
                }
            }
            if !members.is_empty() {
                session.maps.lock().take_digest(head);
            }
            for member in confirmed {
                let owner = svc.clone();
                let tab = context.tab_id.clone();
                if let Err(reason) = tokio::task::spawn_blocking(move || {
                    retire_kept_record(&owner, &tab, &member);
                    persist_outcome(&owner, &member);
                })
                .await
                {
                    log::error!("[inbound] digest member outcome task failed: {reason}");
                }
            }
        }
        ChatSendState::Unknown => {
            let error = head_status.error.unwrap_or_default();
            if error.starts_with(RPC_KEPT_BY_AGENT) {
                // Keep digest mapping intact: a later turn on this process can still confirm all members.
                let members = session.maps.lock().digest_members(head);
                for member in members {
                    let marked = svc.chat_send_ledger.mark_rpc_uncertain(&member);
                    let status = svc
                        .chat_send_ledger
                        .note_rpc_kept_by_agent(&member)
                        .or(marked);
                    if let Some(status) = status {
                        emit_status(svc, status);
                        let owner = svc.clone();
                        let send = member.clone();
                        let _ = tokio::task::spawn_blocking(move || persist_outcome(&owner, &send))
                            .await;
                    }
                }
                return;
            }
            let members = session.maps.lock().take_digest(head);
            for member in members {
                let status = if let Some(rest) = error.strip_prefix(RPC_MAY_HAVE_READ) {
                    let detail = rest.trim_start_matches(':').trim();
                    if let Some(released) = svc.chat_send_ledger.release_rpc_kept(&member, detail) {
                        Some(released)
                    } else if detail == RPC_PROCESS_ENDED {
                        svc.chat_send_ledger.note_rpc_unproven(&member)
                    } else {
                        let interrupted =
                            detail.contains("stopped") || detail.contains("interrupted");
                        svc.chat_send_ledger
                            .note_rpc_turn_ended_unproven(&member, interrupted)
                    }
                } else if let Some(rest) = error.strip_prefix(RPC_TURN_UNANSWERED) {
                    let detail = rest.trim_start_matches(':').trim();
                    svc.chat_send_ledger.explain_rpc_uncertain(&member, detail)
                } else {
                    svc.chat_send_ledger.mark_rpc_uncertain(&member)
                };
                if let Some(status) = status {
                    emit_status(svc, status);
                }
                let owner = svc.clone();
                let tab = context.tab_id.clone();
                let send = member.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    retire_kept_record(&owner, &tab, &send);
                    persist_outcome(&owner, &send);
                })
                .await;
            }
        }
        ChatSendState::Pending
            if matches!(
                head_status.pending_reason.as_deref(),
                Some(
                    crate::service::chat_send_transaction::RPC_SENDING_AFTER_STOP
                        | "stopped_by_person"
                )
            ) =>
        {
            if let Some(thread) = context.thread_id.as_deref() {
                requeue_withdrawn_digest_members(svc, session, context, thread, head, "").await;
            }
        }
        ChatSendState::Pending | ChatSendState::Written => {}
    }
}

/// When Stop proves a mid-turn digest head unread and requeues it, requeue every folded member too.
pub(in crate::service::agent_runtime) async fn requeue_withdrawn_digest_members(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    thread_id: &str,
    head: &str,
    turn_id: &str,
) {
    let members = session.maps.lock().take_digest(head);
    if members.is_empty() {
        return;
    }
    let mut any_requeued = false;
    for member in members {
        let store = svc.pending_delivery_payloads.user_sends.clone();
        let tab = context.tab_id.clone();
        let send = member.clone();
        let nonce = context.binding_nonce.clone();
        let prepared = match tokio::task::spawn_blocking(move || {
            store.prepare_withdrawn_requeue(&tab, &send, &nonce)
        })
        .await
        {
            Ok(Ok(outcome)) => outcome,
            _ => WithdrawnRequeue::NotRequeued,
        };
        let candidate = match prepared {
            WithdrawnRequeue::PersonNextTurn(record) => Some((
                record.authority,
                crate::service::chat_send_transaction::RPC_SENDING_AFTER_STOP,
                "queued for next turn",
            )),
            WithdrawnRequeue::HeldEnvelope(record) => {
                Some((record.authority, "stopped_by_person", "held after stop"))
            }
            WithdrawnRequeue::NotRequeued => None,
        };
        let mut requeued = false;
        if let Some((authority, pending_reason, label)) = candidate {
            if let Some((status, rollback)) = svc.chat_send_ledger.requeue_withdrawn_rpc_send(
                &context.tab_id,
                thread_id,
                &context.binding_nonce,
                &member,
                authority,
                pending_reason,
            ) {
                let binding_still_live = engine::validate_binding(svc, session).is_ok()
                    && session.context.lock().binding_nonce == context.binding_nonce;
                let committed = if binding_still_live {
                    let store = svc.pending_delivery_payloads.user_sends.clone();
                    let tab = context.tab_id.clone();
                    let send = member.clone();
                    let nonce = context.binding_nonce.clone();
                    matches!(
                        tokio::task::spawn_blocking(move || {
                            store.commit_withdrawn_requeue(&tab, &send, &nonce)
                        })
                        .await,
                        Ok(Ok(
                            WithdrawnRequeue::PersonNextTurn(_) | WithdrawnRequeue::HeldEnvelope(_)
                        ))
                    )
                } else {
                    false
                };
                if committed {
                    let written_id = events::RuntimeMaps::written_input_id(thread_id, &member);
                    super::super::transcript::withdraw(session, &written_id);
                    emit_status(svc, status);
                    log::info!(
                        "[runtime-send] tab={} head={head} send_id={member} turn={turn_id} digest member withdrawn unread; {label}",
                        context.tab_id
                    );
                    requeued = true;
                    any_requeued = true;
                } else {
                    svc.chat_send_ledger.rollback_requeued_rpc_send(rollback);
                }
            }
        }
        if !requeued {
            if let Some(status) = svc.chat_send_ledger.withdraw_rpc_send(
                &context.tab_id,
                thread_id,
                &context.binding_nonce,
                &member,
            ) {
                super::super::transcript::withdraw(session, &member);
                emit_status(svc, status);
                let owner = svc.clone();
                let tab = context.tab_id.clone();
                let send = member.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    retire_kept_record(&owner, &tab, &send);
                    persist_outcome(&owner, &send);
                })
                .await;
            }
        }
    }
    if any_requeued {
        svc.chat_send_ledger.wake_requeued_owner(&context.tab_id);
    }
}

/// When a joined digest prompt is proven refused before replacing the running turn, returns every
/// folded member to the queue alongside the head, or fails any unreclaimable member honestly.
#[allow(clippy::too_many_arguments)]
pub(in crate::service::agent_runtime) async fn requeue_declined_digest_members(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    thread_id: &str,
    head: &str,
    turn_id: &str,
    stopped_by_person: bool,
    reason: &str,
) {
    if stopped_by_person {
        requeue_withdrawn_digest_members(svc, session, context, thread_id, head, turn_id).await;
        return;
    }
    let members = session.maps.lock().take_digest(head);
    if members.is_empty() {
        return;
    }
    for member in members {
        let store = svc.pending_delivery_payloads.user_sends.clone();
        let tab = context.tab_id.clone();
        let send = member.clone();
        let nonce = context.binding_nonce.clone();
        let prepared = match tokio::task::spawn_blocking(move || {
            store.prepare_declined_requeue(&tab, &send, &nonce)
        })
        .await
        {
            Ok(Ok(record)) => record,
            _ => None,
        };
        let mut requeued = false;
        if let Some(record) = prepared {
            if let Some((status, rollback)) = svc.chat_send_ledger.requeue_withdrawn_rpc_send(
                &context.tab_id,
                thread_id,
                &context.binding_nonce,
                &member,
                record.authority,
                super::super::turn_requests::ACTIVE_TURN_HOLD,
            ) {
                let binding_still_live = engine::validate_binding(svc, session).is_ok()
                    && session.context.lock().binding_nonce == context.binding_nonce;
                let committed = if binding_still_live {
                    let store = svc.pending_delivery_payloads.user_sends.clone();
                    let tab = context.tab_id.clone();
                    let send = member.clone();
                    let nonce = context.binding_nonce.clone();
                    matches!(
                        tokio::task::spawn_blocking(move || {
                            store.commit_declined_requeue(&tab, &send, &nonce)
                        })
                        .await,
                        Ok(Ok(Some(_)))
                    )
                } else {
                    false
                };
                if committed {
                    session
                        .maps
                        .lock()
                        .remember_declined_in_turn(context.epoch, turn_id, &member);
                    let written_id = events::RuntimeMaps::written_input_id(thread_id, &member);
                    super::super::transcript::withdraw(session, &written_id);
                    emit_status(svc, status);
                    log::info!(
                        "[runtime-send] tab={} head={head} send_id={member} turn={turn_id} digest member refused before replacing turn; held for next turn",
                        context.tab_id
                    );
                    requeued = true;
                } else {
                    svc.chat_send_ledger.rollback_requeued_rpc_send(rollback);
                }
            }
        }
        if !requeued {
            let written_id = events::RuntimeMaps::written_input_id(thread_id, &member);
            super::super::transcript::withdraw(session, &written_id);
            if let Some(status) = svc.chat_send_ledger.fail_rpc_unwritten(&member, reason) {
                emit_status(svc, status);
            }
            let owner = svc.clone();
            let tab = context.tab_id.clone();
            let send = member.clone();
            let _ = tokio::task::spawn_blocking(move || {
                retire_kept_record(&owner, &tab, &send);
                persist_outcome(&owner, &send);
            })
            .await;
        }
    }
}
