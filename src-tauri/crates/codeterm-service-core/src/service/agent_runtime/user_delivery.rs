mod limited_peer;
mod queue_order;
mod stop_continuation;
mod temp_auth_hold;
pub(crate) use queue_order::TURN_RESUME_TOKEN;
use queue_order::{next_queued, resumes_interrupted_turn, update_envelope_priority};
pub(in crate::service::agent_runtime) use stop_continuation::{
    bind_turn_from_evidence, is_continuation_candidate, on_turn_ended,
    reconcile_idle_after_restart, record_stop_policy,
};

use super::{engine, model::RuntimePhase, transport};
use crate::service::{
    parked_user_delivery::UserDrain,
    pending_delivery_payloads::user_sends::{
        UserSendAuthority, UserSendRecord, UserTab, MAX_UNSETTLED,
    },
    ServiceContext,
};
use std::sync::{atomic::Ordering, Arc};
#[cfg(debug_assertions)]
use std::time::Instant;

const RECOVERY_HOLD: &str = "runtime_recovery_in_progress";

fn trace_stage(send_id: &str, stage: &str, tab: &str, provider: &str, outcome: &str) {
    crate::flow_trace::record(send_id, stage, tab, provider, outcome, None);
}

fn hold_for_recovery(svc: &ServiceContext, tab: &str) -> Result<(), String> {
    for record in svc.pending_delivery_payloads.user_sends.queued(tab)? {
        trace_stage(
            &record.send_id,
            "send.held",
            tab,
            &record.authority.provider_id,
            "recovery",
        );
        log::debug!(
            "[delivery-stage] tab={tab} send_id={} stage=held reason={RECOVERY_HOLD}",
            record.send_id
        );
        if let Some(status) = svc
            .chat_send_ledger
            .set_user_pending_reason(&record.send_id, Some(RECOVERY_HOLD))
        {
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
    }
    Ok(())
}

pub(in crate::service) fn restore_input(
    record: &crate::service::pending_delivery_payloads::user_sends::UserSendRecord,
    text: &str,
) -> Result<crate::service::messenger::AgentInput, String> {
    restore_input_with_epoch(record, text, false)
}

fn restore_input_with_epoch(
    record: &crate::service::pending_delivery_payloads::user_sends::UserSendRecord,
    text: &str,
    current_epoch: bool,
) -> Result<crate::service::messenger::AgentInput, String> {
    use crate::service::messenger::{AgentInput, HumanInput, Messenger};
    if record
        .client_token
        .as_deref()
        .is_some_and(|token| token.starts_with("runtime-envelope:"))
    {
        Ok(AgentInput::Framed(
            Messenger::restore_framed_delivery(text)?.with_provenance(record.input_provenance),
        ))
    } else if !record.input_provenance.is_local() {
        let origin = record.input_provenance.work_origin();
        Ok(AgentInput::Human(HumanInput::with_origin(text, origin)))
    } else if record.direct_local_owner && current_epoch {
        Ok(AgentInput::Human(HumanInput::local_owner_composer(text)))
    } else {
        Ok(AgentInput::Human(HumanInput::composer(text)))
    }
}

pub(crate) fn readiness_blocker(
    svc: &ServiceContext,
    authority: &UserSendAuthority,
) -> Option<&'static str> {
    let owner = svc
        .pending_delivery_payloads
        .user_sends
        .tab(&authority.tab_id);
    if owner.revoked.load(Ordering::Acquire) {
        return Some("owner_revoked");
    }
    if owner.failed.load(Ordering::Acquire) {
        return Some("owner_failed");
    }
    let Some(session) = engine::for_tab(&authority.tab_id) else {
        return Some("session_absent");
    };
    let context = session.context.lock().clone();
    let process = session.process.lock().clone();
    if authority.provider_id != session.provider {
        return Some("provider_mismatch");
    }
    if authority.binding_nonce != context.binding_nonce {
        return Some("nonce_mismatch");
    }
    if !authority
        .observed_session_id
        .as_deref()
        .is_none_or(|thread| context.thread_id.as_deref() == Some(thread))
    {
        return Some("thread_mismatch");
    }
    if context.thread_id.is_none() {
        return Some("thread_absent");
    }
    // Ready lands right after resume; history backfill continues behind it and never gates a send.
    if !matches!(session.state.lock().phase, RuntimePhase::Ready) {
        return Some("phase_not_ready");
    }
    if !process.is_some_and(|process| {
        process.ended.borrow().is_none() && process.client.ended().borrow().is_none()
    }) {
        return Some("process_ended");
    }
    if engine::validate_binding(svc, &session).is_err() {
        return Some("binding_invalid");
    }
    None
}

pub(crate) fn is_ready(svc: &ServiceContext, authority: &UserSendAuthority) -> bool {
    readiness_blocker(svc, authority).is_none()
}

/// True when a newly admitted send will wait behind a running turn before the agent can read it,
/// either held on the host (`holds_submit`) or queued inside the runtime until drained
/// (`RuntimeMidTurnReply::Queued`).
pub(crate) fn waits_behind_active_turn_on_admission(
    svc: &ServiceContext,
    record: &UserSendRecord,
    text: &str,
) -> bool {
    if record.held_before_readiness
        || record.held_after_stop
        || record.requeued_after_stop
        || limited_peer::waits(record)
        || svc.runtime_recovery_owns_sends(&record.authority.tab_id)
    {
        return false;
    }
    let Some(session) = ready_session(svc, &record.authority.tab_id) else {
        return false;
    };
    if !is_ready(svc, &record.authority) {
        return false;
    }
    if super::turn_requests::holds_submit(&session, text) {
        return true;
    }
    super::turn_requests::joins_running_turn(&session, text)
        && super::turn_requests::joined::reply_meaning(&session)
            == codeterm_plugin::agent_runtime::RuntimeMidTurnReply::Queued
        && (super::turn_requests::boundary::proves_withdrawal(&session)
            || !super::turn_requests::boundary::has_tool_boundary(&session))
}

fn mark_active_turn_hold(
    svc: &ServiceContext,
    tab: &str,
    session: &engine::Session,
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
    head: &UserSendRecord,
    recovering: bool,
    limited_peers_wait: bool,
    person_only: bool,
    _ensure_diag: Option<(&str, u128)>,
) -> Result<(), String> {
    let store = &svc.pending_delivery_payloads.user_sends;
    let mark_one = |record: &UserSendRecord, is_head: bool| {
        if record.requeued_after_stop {
            return;
        }
        svc.chat_send_ledger.restore_user_record(record);
        let updated = svc.chat_send_ledger.set_user_pending_reason(
            &record.send_id,
            Some(super::turn_requests::ACTIVE_TURN_HOLD),
        );
        if is_head || updated.is_some() {
            trace_stage(
                &record.send_id,
                "send.held",
                tab,
                &record.authority.provider_id,
                "active_turn",
            );
            #[cfg(debug_assertions)]
            if let Some((ensure_mode, ensure_us)) = _ensure_diag {
                log::debug!(
                    "[delivery-stage] tab={tab} send_id={} stage=held reason={} ensure_mode={ensure_mode} ensure_us={ensure_us}",
                    record.send_id,
                    super::turn_requests::ACTIVE_TURN_HOLD
                );
            }
        }
        if let Some(status) = updated {
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
    };
    mark_one(head, true);
    for other in store.queued(tab)? {
        if other.send_id == head.send_id
            || other.held_after_stop
            || other.requeued_after_stop
            || (person_only && !other.is_person_message())
            || (limited_peers_wait && limited_peer::waits(&other))
            || (recovering && !resumes_interrupted_turn(&other))
            || other.authority.provider_id != session.provider
            || other
                .authority
                .observed_session_id
                .as_deref()
                .is_some_and(|thread| context.thread_id.as_deref() != Some(thread))
        {
            continue;
        }
        mark_one(&other, false);
    }
    Ok(())
}

pub(super) fn ready_session(svc: &ServiceContext, tab: &str) -> Option<Arc<engine::Session>> {
    if crate::service::messenger::switch_handoff::launch_authority(svc, tab).is_some() {
        return None;
    }
    let session = engine::for_tab(tab)?;
    let live_tab = svc
        .mux
        .read()
        .get_tab(tab)
        .is_some_and(|target| !target.frozen && !target.restored_from_snapshot);
    if !live_tab {
        return None;
    }
    let context = session.context.lock().clone();
    let process = session.process.lock().clone();
    let ready = context.thread_id.is_some()
        && !session.gate.is_closed()
        && session.thread_loaded.load(Ordering::Acquire)
        && matches!(session.state.lock().phase, RuntimePhase::Ready)
        && !session.compaction.lock().held(context.epoch)
        && process.is_some_and(|process| {
            process.ended.borrow().is_none() && process.client.ended().borrow().is_none()
        })
        && super::authority::verifies(svc, tab, &session.provider, &context.binding_nonce)
        && engine::validate_binding(svc, &session).is_ok();
    ready.then_some(session)
}

pub(crate) fn is_current_session(
    svc: &ServiceContext,
    authority: &UserSendAuthority,
    thread: &str,
    nonce: &str,
) -> bool {
    if authority.binding_nonce != nonce || !is_ready(svc, authority) {
        return false;
    }
    let Some(session) = engine::for_tab(&authority.tab_id) else {
        return false;
    };
    let context = session.context.lock().clone();
    let current_epoch = session.state.lock().epoch;
    context.thread_id.as_deref() == Some(thread)
        && context.binding_nonce == nonce
        && current_epoch == context.epoch
        && svc.mux.read().get_tab(&authority.tab_id).is_some_and(|tab| {
            matches!(&tab.backing, crate::multiplexer::types::TabBacking::ChatBackend { plugin_id, session_id }
                if plugin_id == &authority.provider_id && session_id == thread)
                && tab.launch_session_authenticated()
                && tab.reported_session_binding_nonce.as_deref() == Some(nonce)
        })
}

/// A recovery attempt failed on a degraded runtime, and nothing will retry it for these sends.
/// Sign-in and a replaced launch each have an owner that wakes the queue again.
fn degrade_ends_held_sends(
    failure: &super::model::RuntimeFailure,
    published_state: Option<&str>,
) -> bool {
    use super::model::RuntimeFailure;
    published_state == Some("degraded")
        && !matches!(
            failure,
            RuntimeFailure::SignInRequired
                | RuntimeFailure::Superseded
                | RuntimeFailure::StoppedByPerson
        )
}

/// A sleeping tab refuses the attempt without trying, so it says nothing about the runtime.
fn published_state(svc: &ServiceContext, tab: &str) -> Option<String> {
    let mux = svc.mux.read();
    let target = mux.get_tab(tab).filter(|target| !target.frozen)?;
    target.agent_runtime_state.as_ref()?["state"]
        .as_str()
        .map(str::to_owned)
}

fn settle_held_sends(svc: &ServiceContext, tab: &str) -> Result<(), String> {
    settle_held_sends_filtered(svc, tab, false)
}

fn settle_held_sends_filtered(
    svc: &ServiceContext,
    tab: &str,
    held_after_stop_only: bool,
) -> Result<(), String> {
    let _ = svc.restore_durable_user_statuses(tab);
    let store = &svc.pending_delivery_payloads.user_sends;
    for record in store.queued(tab)? {
        if held_after_stop_only && !record.held_after_stop {
            continue;
        }
        svc.chat_send_ledger.restore_user_record(&record);
        if svc
            .chat_send_ledger
            .user_payload_may_have_been_written(&record.send_id)
            || !store.discard_queued_for_degraded_launch(&record)?
        {
            continue;
        }
        if let Some(status) = svc
            .chat_send_ledger
            .expire_owned_before_write(&record.send_id, "launch_degraded_before_write")
        {
            let _ = super::envelope_delivery::record_write(svc, &status);
            trace_stage(
                &record.send_id,
                "send.failed",
                tab,
                &record.authority.provider_id,
                "launch_degraded_before_write",
            );
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
        super::capture::retire(&record.send_id);
    }
    Ok(())
}

pub(crate) fn release_held_after_stop(svc: &ServiceContext, tab: &str) {
    let store = &svc.pending_delivery_payloads.user_sends;
    let released = match store.release_held_after_stop(tab) {
        Ok(ids) => ids,
        Err(error) => {
            log::warn!("[chat-send] release held envelopes failed tab={tab}: {error}");
            return;
        }
    };
    if released.is_empty() {
        return;
    }
    for released_id in &released {
        if let Some(status) = svc
            .chat_send_ledger
            .set_user_pending_reason(released_id, None)
        {
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
    }
    svc.wake_user_owner_on_state_change(tab);
}

pub(super) fn withdraw_held_after_stop_for_clear(svc: &ServiceContext, tab: &str) {
    let _ = svc.restore_durable_user_statuses(tab);
    let store = &svc.pending_delivery_payloads.user_sends;
    let withdrawn = match store.withdraw_held_after_stop(tab) {
        Ok(records) => records,
        Err(error) => {
            log::warn!("[agent-runtime] clear held envelopes failed tab={tab}: {error}");
            return;
        }
    };
    for record in withdrawn {
        svc.chat_send_ledger.restore_user_record(&record);
        drop(svc.chat_send_ledger.take_user_submit_claim(&record.send_id));
        if let Some(status) = svc.chat_send_ledger.expire_owned_before_write(
            &record.send_id,
            crate::service::chat_send_transaction::RPC_WITHDRAWN_UNREAD,
        ) {
            let _ = super::envelope_delivery::record_write(svc, &status);
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
        super::capture::retire(&record.send_id);
    }
}

fn reconcile_held_after_stop(
    svc: &ServiceContext,
    tab: &str,
    queued: &[UserSendRecord],
) -> Result<(), String> {
    if !svc.runtime_recovery_owns_sends(tab)
        && published_state(svc, tab).as_deref() == Some("degraded")
    {
        return settle_held_sends_filtered(svc, tab, true);
    }
    let current = if let Some(session) = ready_session(svc, tab) {
        Some((
            session.provider.clone(),
            session.context.lock().thread_id.clone(),
        ))
    } else {
        svc.mux.read().get_tab(tab).map(|target| {
            (
                target.agent_type.clone().unwrap_or_default(),
                target.agent_session_id.clone(),
            )
        })
    };
    let stale: Vec<&UserSendRecord> = queued
        .iter()
        .filter(|record| match &current {
            None => true,
            Some((provider, thread)) => {
                (!provider.is_empty() && provider != &record.authority.provider_id)
                    || crate::service::pending_delivery_payloads::user_sends::continuity::known_session_changed(
                        record.authority.observed_session_id.as_deref(),
                        thread.as_deref(),
                    )
            }
        })
        .collect();
    if stale.is_empty() {
        return Ok(());
    }
    let _ = svc.restore_durable_user_statuses(tab);
    let store = &svc.pending_delivery_payloads.user_sends;
    for record in stale {
        svc.chat_send_ledger.restore_user_record(record);
        if svc
            .chat_send_ledger
            .user_payload_may_have_been_written(&record.send_id)
            || !store.discard_queued_from_ended_launch(record)?
        {
            continue;
        }
        if let Some(status) = svc
            .chat_send_ledger
            .expire_owned_before_write(&record.send_id, "launch_ended_before_write")
        {
            let _ = super::envelope_delivery::record_write(svc, &status);
            trace_stage(
                &record.send_id,
                "send.failed",
                tab,
                &record.authority.provider_id,
                "launch_ended_before_write",
            );
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
        super::capture::retire(&record.send_id);
    }
    Ok(())
}

fn wake_on_permit(
    svc: &ServiceContext,
    tab: &str,
    owner: &Arc<UserTab>,
    session: Option<&Arc<engine::Session>>,
) {
    let waiting = if session.is_some() {
        &owner.waiting_for_runtime_gate
    } else {
        &owner.waiting_for_runtime_drain
    };
    if waiting.swap(true, Ordering::AcqRel) {
        return;
    }
    let (owner, svc, tab, session) = (owner.clone(), svc.clone(), tab.to_owned(), session.cloned());
    crate::async_runtime::spawn(async move {
        let (gate, waiting) = match &session {
            Some(session) => (&session.gate, &owner.waiting_for_runtime_gate),
            None => (&owner.runtime_drain, &owner.waiting_for_runtime_drain),
        };
        drop(gate.acquire().await);
        waiting.store(false, Ordering::Release);
        svc.wake_user_owner_on_state_change(&tab);
    });
}

pub(crate) fn drain(svc: &ServiceContext, tab: &str) -> Result<UserDrain, String> {
    let store = &svc.pending_delivery_payloads.user_sends;
    let owner = store.tab(tab);
    let _drain = match owner.runtime_drain.try_acquire() {
        Ok(permit) => permit,
        Err(tokio::sync::TryAcquireError::NoPermits) if ready_session(svc, tab).is_some() => {
            super::blocking::deadline(
                std::time::Duration::from_secs(30),
                owner.runtime_drain.acquire(),
            )
            .map_err(|_| "submit_unconfirmed: runtime drain outcome pending; replay refused")?
            .map_err(|_| "submit_unconfirmed: runtime drain closed; replay refused")?
        }
        Err(tokio::sync::TryAcquireError::NoPermits) => {
            wake_on_permit(svc, tab, &owner, None);
            return Ok(UserDrain::Idle);
        }
        Err(tokio::sync::TryAcquireError::Closed) => return Ok(UserDrain::Idle),
    };
    if owner.revoked.load(Ordering::Acquire) || owner.failed.load(Ordering::Acquire) {
        return Ok(UserDrain::Idle);
    }
    super::inbound::settle_abandoned_tool_claims(svc, tab);
    let mut queued = store.queued(tab)?;
    if queued.is_empty() {
        return Ok(UserDrain::Idle);
    }
    if svc.hold_queued_for_switch(tab)? {
        return Ok(UserDrain::Idle);
    }
    if queued.iter().all(|record| record.held_after_stop) {
        let released = ready_session(svc, tab).is_some_and(|session| {
            stop_continuation::reconcile_idle_after_restart(svc, tab, &session)
        });
        if released {
            queued = store.queued(tab)?;
        } else {
            reconcile_held_after_stop(svc, tab, &queued)?;
            return Ok(UserDrain::Idle);
        }
    }
    if next_queued(
        queued,
        svc.runtime_recovery_owns_sends(tab),
        false,
        None,
        false,
        None,
    )
    .is_none()
    {
        hold_for_recovery(svc, tab)?;
        return Ok(UserDrain::Idle);
    }
    #[cfg(debug_assertions)]
    let ensure_started = Instant::now();
    // Only launch or restore enters provisioning. A warm submit uses the retained session.
    let (session, _ensure_mode) = match ready_session(svc, tab) {
        Some(session) => (session, "fast_ready"),
        None if engine::person_stopped(tab) => {
            for record in store.queued(tab)? {
                if let Some(status) = svc
                    .chat_send_ledger
                    .set_user_pending_reason(&record.send_id, Some("stopped_by_person"))
                {
                    svc.ui.emit(
                        "chat-send-status",
                        serde_json::to_value(status).unwrap_or_default(),
                    );
                }
            }
            return Ok(UserDrain::Idle);
        }
        None => match crate::async_runtime::block_on(engine::ensure_if_not_stopped(svc, tab)) {
            Ok(session) => (session, "ensured"),
            Err(reason) => {
                #[cfg(debug_assertions)]
                let ensure_us = ensure_started.elapsed().as_micros();
                if svc.hold_queued_for_switch(tab)? {
                    return Ok(UserDrain::Idle);
                }
                // Recovery may have claimed the runtime while this attempt ran; its completion wakes the owner.
                if svc.runtime_recovery_owns_sends(tab) {
                    hold_for_recovery(svc, tab)?;
                    return Ok(UserDrain::Idle);
                }
                if degrade_ends_held_sends(&reason, published_state(svc, tab).as_deref()) {
                    settle_held_sends(svc, tab)?;
                    return Ok(UserDrain::Idle);
                }
                let pending_reason = if engine::is_person_stop(&reason) {
                    "stopped_by_person".to_owned()
                } else {
                    reason.to_string()
                };
                for record in store.queued(tab)? {
                    trace_stage(
                        &record.send_id,
                        "send.held",
                        tab,
                        &record.authority.provider_id,
                        "initial_readiness",
                    );
                    #[cfg(debug_assertions)]
                    log::debug!(
                        "[delivery-stage] tab={tab} send_id={} stage=held reason=initial_readiness ensure_us={ensure_us} detail={reason}",
                        record.send_id
                    );
                    if let Some(status) = svc
                        .chat_send_ledger
                        .set_user_pending_reason(&record.send_id, Some(&pending_reason))
                    {
                        svc.ui.emit(
                            "chat-send-status",
                            serde_json::to_value(status).unwrap_or_default(),
                        );
                    }
                }
                return Ok(UserDrain::Idle);
            }
        },
    };
    #[cfg(debug_assertions)]
    let ensure_us = ensure_started.elapsed().as_micros();
    let mut skip_owners_this_drain = false;
    for _ in 0..MAX_UNSETTLED * 2 {
        let recovering = svc.runtime_recovery_owns_sends(tab);
        if skip_owners_this_drain && session.context.lock().active_turn_id.is_none() {
            skip_owners_this_drain = false;
        }
        let queued = store.queued(tab)?;
        session.maps.lock().prune_digest_fallback(&queued);
        let peer_hold = limited_peer::hold(svc, tab, &session);
        if let Some(reason) = peer_hold {
            limited_peer::mark(svc, tab, &session, &queued, reason);
        }
        let completion_snapshot = if !recovering
            && super::turn_requests::boundary::has_tool_boundary(&session)
            && !super::turn_requests::boundary::proves_withdrawal(&session)
        {
            let max_seq = queued
                .iter()
                .filter(|record| {
                    !record.held_after_stop
                        && (!peer_hold.is_some() || !limited_peer::waits(record))
                })
                .map(|record| record.acceptance_sequence)
                .max();
            max_seq.and_then(|max_seq| {
                let (epoch, active_turn) = {
                    let ctx = session.context.lock();
                    (ctx.epoch, ctx.active_turn_id.clone())
                };
                session
                    .state
                    .lock()
                    .tool_boundary
                    .begin_completion_snapshot(epoch, active_turn.as_deref(), max_seq)
            })
        } else {
            None
        };
        let envelope_priority_through = {
            let epoch = session.context.lock().epoch;
            session
                .state
                .lock()
                .tool_boundary
                .envelope_priority_through(epoch)
        };
        let Some(mut record) = next_queued(
            queued,
            recovering,
            peer_hold.is_some(),
            completion_snapshot,
            skip_owners_this_drain,
            envelope_priority_through,
        ) else {
            session
                .state
                .lock()
                .tool_boundary
                .consume_completion_flush();
            break;
        };
        svc.chat_send_ledger.restore_user_record(&record);
        // Checked after the read: a send made during a switch is never seen without its hold.
        if svc.hold_queued_for_switch(tab)? {
            return Ok(UserDrain::Idle);
        }
        if let Some(carried) = svc.carry_switched_user_send(&record)? {
            record = carried;
        }
        let authority = svc.user_send_authority(tab)?;
        if let Some(carried) = store.carry_held_send(&record, authority)? {
            if !svc.chat_send_ledger.rebind_queued_user_authority(
                &record.send_id,
                &record.authority,
                &carried.authority,
            ) {
                return Err("Runtime queued authority has no joined ledger admission".into());
            }
            record = carried;
        }
        let context = session.context.lock().clone();
        if record.authority.provider_id != session.provider
            || record
                .authority
                .observed_session_id
                .as_deref()
                .is_some_and(|thread| context.thread_id.as_deref() != Some(thread))
        {
            if store.discard_queued_from_ended_launch(&record)? {
                if let Some(status) = svc
                    .chat_send_ledger
                    .expire_owned_before_write(&record.send_id, "launch_ended_before_write")
                {
                    trace_stage(
                        &record.send_id,
                        "send.failed",
                        tab,
                        &record.authority.provider_id,
                        "launch_ended_before_write",
                    );
                    svc.ui.emit(
                        "chat-send-status",
                        serde_json::to_value(status).unwrap_or_default(),
                    );
                }
                continue;
            }
            return Ok(UserDrain::Idle);
        }
        if let Some(_blocker) = readiness_blocker(svc, &record.authority) {
            trace_stage(
                &record.send_id,
                "send.held",
                tab,
                &record.authority.provider_id,
                "initial_readiness",
            );
            #[cfg(debug_assertions)]
            log::debug!(
                "[delivery-stage] tab={tab} send_id={} stage=held reason=initial_readiness blocker={_blocker} ensure_mode={_ensure_mode} ensure_us={ensure_us}",
                record.send_id
            );
            return Ok(UserDrain::Idle);
        }
        if !store.eligible(&record) {
            trace_stage(
                &record.send_id,
                "send.held",
                tab,
                &record.authority.provider_id,
                "admission_preparing",
            );
            #[cfg(debug_assertions)]
            log::debug!(
                "[delivery-stage] tab={tab} send_id={} stage=held reason=admission_preparing ensure_mode={_ensure_mode} ensure_us={ensure_us}",
                record.send_id
            );
            return Ok(UserDrain::Idle);
        }
        let text = store.prepared(&record)?;
        if temp_auth_hold::hold_while_turn_active(svc, tab, &session, &context, &record)? {
            return Ok(UserDrain::Idle);
        }
        if super::turn_requests::holds_submit(&session, &text) {
            #[cfg(debug_assertions)]
            let ensure_diag = Some((_ensure_mode, ensure_us));
            #[cfg(not(debug_assertions))]
            let ensure_diag: Option<(&str, u128)> = None;
            let envelope_can_join =
                record.is_person_message() && !super::turn_requests::holds_submit(&session, "");
            if envelope_can_join {
                // An owner barrier (e.g. slash command) cannot join mid-turn; keep owner sends held
                // and let eligible agent envelopes flush at this open boundary.
                skip_owners_this_drain = true;
                if completion_snapshot.is_some() {
                    session
                        .state
                        .lock()
                        .tool_boundary
                        .mark_completion_owner_done();
                }
                let has_eligible_envelopes = store.queued(tab)?.into_iter().any(|item| {
                    !item.held_after_stop
                        && !item.is_person_message()
                        && completion_snapshot.is_none_or(|(through, _, envelopes_done)| {
                            !envelopes_done && item.acceptance_sequence <= through
                        })
                        && (!peer_hold.is_some() || !limited_peer::waits(&item))
                });
                mark_active_turn_hold(
                    svc,
                    tab,
                    &session,
                    &context,
                    &record,
                    recovering,
                    peer_hold.is_some(),
                    true,
                    ensure_diag,
                )?;
                if has_eligible_envelopes {
                    continue;
                }
            }
            session
                .state
                .lock()
                .tool_boundary
                .consume_completion_flush();
            mark_active_turn_hold(
                svc,
                tab,
                &session,
                &context,
                &record,
                recovering,
                peer_hold.is_some(),
                false,
                ensure_diag,
            )?;
            return Ok(UserDrain::Idle);
        }
        if record.capture_required && !super::capture::valid(svc, tab, &record.send_id) {
            if store.discard_queued_from_ended_launch(&record)? {
                if let Some(status) = svc.chat_send_ledger.expire_owned_before_write(
                    &record.send_id,
                    "recording_recipient_changed_before_write",
                ) {
                    trace_stage(
                        &record.send_id,
                        "send.failed",
                        tab,
                        &record.authority.provider_id,
                        "recording_recipient_changed",
                    );
                    svc.ui.emit(
                        "chat-send-status",
                        serde_json::to_value(status).unwrap_or_default(),
                    );
                }
                super::capture::retire(&record.send_id);
                continue;
            }
            return Ok(UserDrain::Idle);
        }
        let thread = context
            .thread_id
            .as_deref()
            .ok_or("Runtime thread unavailable")?;
        let gate = match session.gate.try_acquire() {
            Ok(permit) => permit,
            Err(tokio::sync::TryAcquireError::NoPermits) => {
                wake_on_permit(svc, tab, &owner, Some(&session));
                return Ok(UserDrain::Idle);
            }
            Err(tokio::sync::TryAcquireError::Closed) => return Ok(UserDrain::Idle),
        };
        #[cfg(debug_assertions)]
        let claim_started = Instant::now();
        if !store.claim(&record, Some(thread))? {
            return Ok(UserDrain::Idle);
        }
        if !svc
            .chat_send_ledger
            .begin_user_handoff(&record, &text, svc.chat_send_anchor(tab))
        {
            return Err(
                "Durable runtime claim has no joined ledger admission; held uncertainty".into(),
            );
        }
        let dispatch_generation = owner.dispatch_generation.load(Ordering::Acquire);
        let joining_turn = super::turn_requests::joins_running_turn(&session, &text);
        let is_stop_continuation =
            is_continuation_candidate(svc, tab, &session, &context, &record)?;
        let resume_held = !joining_turn
            && context.active_turn_id.is_none()
            && record.is_person_message()
            && !is_stop_continuation
            && store.has_held_after_stop(tab);
        let mut digest = if recovering {
            None
        } else {
            super::inbound::begin_digest_for_mode(
                svc,
                tab,
                &session,
                &record,
                &text,
                &context,
                joining_turn,
                completion_snapshot.map(|(through, _, _)| through),
            )
        };
        let digest_used = digest.is_some();
        if resume_held && !digest_used {
            store.finish_handoff(&record, true)?;
            stop_continuation::mark_resume_digest_held(svc, &record);
            return Ok(UserDrain::Idle);
        }
        trace_stage(
            &record.send_id,
            "send.claimed",
            tab,
            &record.authority.provider_id,
            if digest_used { "digest_head" } else { "direct" },
        );
        #[cfg(debug_assertions)]
        let claim_us = claim_started.elapsed().as_micros();
        let input = match &digest {
            Some(digest) => digest.input.clone(),
            None => {
                let current_epoch = store.is_current_epoch(&record);
                #[cfg(debug_assertions)]
                log::debug!(
                    "[sub-origin] stage=user_delivery_restore record_direct_local_owner={} current_epoch={current_epoch}",
                    record.direct_local_owner
                );
                restore_input_with_epoch(&record, &text, current_epoch)?
            }
        };
        let open_mid_turn_wait =
            joining_turn && !super::turn_requests::joined::reply_meaning(&session).is_delivered();
        let proves_withdrawal = super::turn_requests::boundary::proves_withdrawal(&session)
            || !super::turn_requests::boundary::has_tool_boundary(&session);
        let batch_max_seq = digest
            .as_ref()
            .map_or(record.acceptance_sequence, |digest| {
                digest.max_acceptance_sequence(record.acceptance_sequence)
            });
        #[cfg(debug_assertions)]
        let submit_started = Instant::now();
        let result =
            transport::send_selected(svc, tab, &input, &record.send_id, &session, &context, &gate);
        if joining_turn && !super::turn_requests::boundary::proves_withdrawal(&session) {
            let mut boundary = session.state.lock();
            if let Some((through, owners_done, envelopes_done)) = completion_snapshot {
                let (next_owners_done, next_envelopes_done) = if record.is_person_message() {
                    boundary.tool_boundary.mark_completion_owner_done();
                    (true, envelopes_done)
                } else {
                    boundary.tool_boundary.mark_completion_envelope_done();
                    (owners_done, true)
                };
                drop(boundary);
                let more_in_snapshot = store.queued(tab)?.into_iter().any(|item| {
                    !item.held_after_stop
                        && item.acceptance_sequence <= through
                        && (!peer_hold.is_some() || !limited_peer::waits(&item))
                        && ((item.is_person_message() && !next_owners_done)
                            || (!item.is_person_message() && !next_envelopes_done))
                });
                if !more_in_snapshot {
                    session
                        .state
                        .lock()
                        .tool_boundary
                        .consume_completion_flush();
                }
            } else {
                boundary.tool_boundary.consume_completion_flush();
            }
        }
        #[cfg(debug_assertions)]
        let submit_us = submit_started.elapsed().as_micros();
        let submit_ok = result.is_ok();
        let zero_write = result
            .as_ref()
            .err()
            .is_some_and(|error| !error.bytes_written())
            && !svc
                .chat_send_ledger
                .user_payload_may_have_been_written(&record.send_id);
        let active_turn_for_hold =
            context.active_turn_id.is_some() || session.context.lock().active_turn_id.is_some();
        let hold_temporary_auth = result.as_ref().err().is_some_and(|error| {
            temp_auth_hold::should_hold(zero_write, active_turn_for_hold, error)
        });
        let rejection = result
            .as_ref()
            .err()
            .filter(|error| {
                zero_write && !hold_temporary_auth && transport::rejected_before_write(error)
            })
            .map(|error| error.ledger_message());
        store.finish_handoff(&record, zero_write)?;
        let outcome = result
            .as_ref()
            .map(|_| ())
            .map_err(|reason| reason.ledger_message());
        if zero_write {
            svc.chat_send_ledger
                .zero_write_user_handoff(&record.send_id);
            if hold_temporary_auth {
                temp_auth_hold::mark_queued_held(svc, tab, &session, &context, &record)?;
            }
            if let Some(digest) = digest.take() {
                if rejection.is_some() {
                    digest.keep_sends_separate(&session);
                }
                super::inbound::finish_digest(svc, tab, &session, digest, true, outcome.clone());
            }
        }
        drop(gate);
        let keep_digest_for_stop = submit_ok
            && open_mid_turn_wait
            && proves_withdrawal
            && (!record.requeued_after_stop || !record.is_person_message());
        if let Some(digest) = digest {
            super::inbound::finish_digest_with_wait(
                svc,
                tab,
                &session,
                digest,
                false,
                outcome,
                open_mid_turn_wait,
                proves_withdrawal,
                keep_digest_for_stop,
            );
        }
        if let Some(status) = svc.chat_send_ledger.finish(
            &record.send_id,
            result.map_err(|reason| reason.ledger_message()),
        ) {
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
        #[cfg(debug_assertions)]
        log::debug!(
            "[delivery-stage] tab={tab} send_id={} stage=transport_return ensure_mode={_ensure_mode} ensure_us={ensure_us} claim_us={claim_us} submit_us={submit_us} ok={submit_ok} zero_write={zero_write} digest={digest_used}",
            record.send_id
        );
        if let Some(reason) = rejection {
            if digest_used {
                if resume_held {
                    stop_continuation::mark_resume_digest_held(svc, &record);
                    return Ok(UserDrain::Idle);
                }
                continue;
            }
            let was_temp_auth_held = temp_auth_hold::is_held(svc, &record.send_id);
            if !store.discard_queued_from_ended_launch(&record)? {
                trace_stage(
                    &record.send_id,
                    "send.released",
                    tab,
                    &record.authority.provider_id,
                    "zero_write_direct",
                );
                return Ok(UserDrain::ZeroWriteRefusal {
                    dispatch_generation,
                });
            }
            if let Some(status) = svc
                .chat_send_ledger
                .expire_owned_before_write(&record.send_id, &reason)
            {
                let _ = store.persist_runtime_status(&status);
                let _ = super::envelope_delivery::record_write(svc, &status);
                trace_stage(
                    &record.send_id,
                    "send.failed",
                    tab,
                    &record.authority.provider_id,
                    "rejected_before_write",
                );
                svc.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(status).unwrap_or_default(),
                );
            }
            temp_auth_hold::notify_sender_if_failed_after_hold(
                svc,
                tab,
                &record,
                &text,
                was_temp_auth_held,
                &reason,
            );
            super::capture::retire(&record.send_id);
            continue;
        }
        if zero_write && !hold_temporary_auth && record.capture_required {
            if store.discard_queued_from_ended_launch(&record)? {
                if let Some(status) = svc.chat_send_ledger.expire_owned_before_write(
                    &record.send_id,
                    "recording_recipient_changed_before_write",
                ) {
                    trace_stage(
                        &record.send_id,
                        "send.failed",
                        tab,
                        &record.authority.provider_id,
                        "recording_recipient_changed",
                    );
                    svc.ui.emit(
                        "chat-send-status",
                        serde_json::to_value(status).unwrap_or_default(),
                    );
                }
            }
            super::capture::retire(&record.send_id);
            continue;
        }
        if zero_write {
            trace_stage(
                &record.send_id,
                "send.released",
                tab,
                &record.authority.provider_id,
                "zero_write_direct",
            );
            return Ok(UserDrain::ZeroWriteRefusal {
                dispatch_generation,
            });
        }
        if !submit_ok {
            trace_stage(
                &record.send_id,
                "send.uncertain",
                tab,
                &record.authority.provider_id,
                "postwrite_direct",
            );
        }
        let current_status = svc.chat_send_ledger.status(&record.send_id);
        let already_settled = current_status.as_ref().is_some_and(|status| {
            use crate::service::chat_send_transaction::ChatSendState;
            matches!(
                status.state,
                ChatSendState::Sent | ChatSendState::Failed | ChatSendState::Unknown
            )
        });
        let keep_for_stop = submit_ok
            && open_mid_turn_wait
            && proves_withdrawal
            && !already_settled
            && (!record.requeued_after_stop || !record.is_person_message());
        if !keep_for_stop {
            store.complete(&record)?;
        }
        super::capture::retire(&record.send_id);
        if let Some(status) = current_status {
            store.persist_runtime_status(&status)?;
            super::envelope_delivery::record_write(svc, &status)?;
        }
        if submit_ok {
            let remaining = store.queued(tab)?;
            update_envelope_priority(
                &session,
                context.epoch,
                record.is_person_message(),
                batch_max_seq,
                envelope_priority_through,
                peer_hold.is_some(),
                &remaining,
            );
            stop_continuation::on_submit_succeeded(
                svc,
                tab,
                &session,
                &context,
                &record,
                joining_turn,
                is_stop_continuation,
            )?;
        }
    }
    Ok(UserDrain::Idle)
}

#[cfg(test)]
mod tests;
