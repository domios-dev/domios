//! Input that reaches a busy agent without a prompt of its own: inside the host tool results and
//! terminal `domios` output of this tab while a turn runs, or folded into one digest when it ends.
//!
//! Each held send stays write-once. A durable claim takes it off the queue before any writer sees
//! it, nothing replays a claim, and only proof that no writer could have seen it returns it.

use super::{
    engine::{self, Session},
    subscriber, turn_requests, user_delivery,
};
#[cfg(test)]
use crate::service::chat_send_transaction::ChatSendState;
use crate::service::{
    chat_send_transaction::SendLiveBinding,
    messenger::{AgentInput, MessageEnvelope, Messenger},
    pending_delivery_payloads::user_sends::UserSendRecord,
    ServiceContext,
};
use codeterm_plugin::agent_runtime::*;
use codeterm_types::agent::chat_types::ChatMsg;
use parking_lot::Mutex;
#[cfg(debug_assertions)]
use std::time::Instant;

mod digest_sync;
mod owner_digest;
pub(super) use digest_sync::{
    confirm_digest_members, requeue_withdrawn_digest_members, sync_digest_members,
};
pub(crate) use owner_digest::{
    distribute_input_attachments, expand_rows_for_session as expand_owner_digest_rows_for_session,
    extract_single_owner_lookalike_body, record_owner_batch as record_owner_digest_batch,
    record_single_owner as record_single_owner_digest_lookalike,
};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Arc, LazyLock},
};

/// Agents truncate long tool output, and truncation would lose a message counted as delivered.
const TOOL_BUDGET_BYTES: usize = 32 * 1024;
const DIGEST_BUDGET_BYTES: usize = 1024 * 1024;
const RETAINED_SETTLED_CLAIMS: usize = 8;
const DIGEST_CONTEXT: &str = "inbound-digest";

struct ToolClaim {
    id: String,
    nonce: String,
    epoch: u64,
    thread: String,
    turn: String,
    records: Vec<UserSendRecord>,
    settled: bool,
    #[cfg(debug_assertions)]
    claimed_at: Instant,
}

static TOOL_CLAIMS: LazyLock<Mutex<HashMap<String, Vec<ToolClaim>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn is_framed(record: &UserSendRecord) -> bool {
    record
        .client_token
        .as_deref()
        .is_some_and(|token| token.starts_with("runtime-envelope:"))
}

fn foldable(record: &UserSendRecord, text: &str) -> bool {
    !text.starts_with('/')
        && !record.capture_required
        && record.typed_follow_up.is_none()
        && !record
            .client_token
            .as_deref()
            .is_some_and(crate::service::live_transcript::is_transcript_delivery_token)
        && record.input_provenance.is_local()
        && user_delivery::restore_input(record, text)
            .map_err(|reason| reason.to_string())
            .and_then(|input| {
                super::transport::runtime_input(&input).map_err(|reason| reason.to_string())
            })
            .is_ok()
}

fn same_digest_queue(head: &UserSendRecord, next: &UserSendRecord) -> bool {
    next.authority == head.authority
        && next.is_person_message() == head.is_person_message()
        && next.direct_local_owner == head.direct_local_owner
}

fn section(entries: &[(UserSendRecord, String)]) -> String {
    let total = entries.len();
    let mut text = String::from(
        "Domios queued these messages in arrival order. Handle each message in this turn.\n",
    );
    for (index, (record, body)) in entries.iter().enumerate() {
        text.push_str(&format!(
            "\n--- message {}/{total} id={} ---\n",
            index + 1,
            record.send_id
        ));
        if !is_framed(record) {
            text.push_str("From your owner:\n");
        }
        text.push_str(body);
        text.push('\n');
    }
    text
}

fn now() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

fn emit_status(svc: &ServiceContext, status: impl serde::Serialize) {
    svc.ui.emit(
        "chat-send-status",
        serde_json::to_value(status).unwrap_or_default(),
    );
}

pub(in crate::service) fn hand_off(
    svc: &ServiceContext,
    tab: &str,
    record: &UserSendRecord,
    text: &str,
    thread: &str,
    binding: &SendLiveBinding,
) -> bool {
    let store = &svc.pending_delivery_payloads.user_sends;
    if !store.claim(record, Some(thread)).unwrap_or(false) {
        return false;
    }
    if svc
        .chat_send_ledger
        .begin_user_handoff(record, text, svc.chat_send_anchor(tab))
        && svc
            .chat_send_ledger
            .bind_rpc_send(&record.send_id, binding.clone())
    {
        return true;
    }
    // No writer has seen this claim, so it goes back in order.
    svc.chat_send_ledger
        .zero_write_user_handoff(&record.send_id);
    if let Err(reason) = store.finish_handoff(record, true) {
        log::error!(
            "[inbound] tab={tab} send_id={} claim release failed: {reason}",
            record.send_id
        );
    }
    false
}

/// Settles a handed-off send whose writer was reached: it can no longer return to the queue.
pub(in crate::service) fn retire_claim(svc: &ServiceContext, tab: &str, record: &UserSendRecord) {
    let delivered = svc.chat_send_ledger.user_confirmed(&record.send_id);
    retire_claim_with_delivered(svc, tab, record, delivered);
}

/// Settles a handed-off send that is already known to be delivered in a single store write.
pub(in crate::service) fn retire_claim_delivered(
    svc: &ServiceContext,
    tab: &str,
    record: &UserSendRecord,
) {
    retire_claim_with_delivered(svc, tab, record, true);
}

fn retire_claim_with_delivered(
    svc: &ServiceContext,
    tab: &str,
    record: &UserSendRecord,
    delivered: bool,
) {
    let store = &svc.pending_delivery_payloads.user_sends;
    if let Err(reason) = store
        .finish_handoff(record, false)
        .and_then(|()| store.complete_with_delivered(record, delivered).map(|_| ()))
    {
        log::error!(
            "[inbound] tab={tab} send_id={} claim settlement failed: {reason}",
            record.send_id
        );
    }
}

pub(in crate::service) fn persist_outcome(svc: &ServiceContext, send_id: &str) {
    let Some(status) = svc.chat_send_ledger.status(send_id) else {
        return;
    };
    if let Err(reason) = svc
        .pending_delivery_payloads
        .user_sends
        .persist_runtime_status(&status)
        .and_then(|()| super::envelope_delivery::record_write(svc, &status))
    {
        log::error!("[inbound] send_id={send_id} outcome persistence failed: {reason}");
    }
}

fn claimed_row(session: &Session, thread: &str, send_id: &str) -> Option<ChatMsg> {
    let claim = session
        .context
        .lock()
        .claimed_sends
        .iter()
        .find(|claim| claim.send_id == send_id && claim.thread_id == thread)
        .cloned()?;
    let mut item = session
        .maps
        .lock()
        .routed_input(send_id, thread)
        .unwrap_or_else(|| ChatMsg {
            kind: "user".into(),
            ..Default::default()
        });
    item.id = super::events::RuntimeMaps::written_input_id(thread, send_id);
    // The evidence validator sees the claimed input; publication restores the routed body.
    item.content = claim.input.text;
    item.timestamp
        .get_or_insert_with(|| chrono::Utc::now().to_rfc3339());
    item.attachments =
        (!claim.input.attachments.is_empty()).then(|| claim.input.attachments.clone());
    Some(item)
}

/// The input reached the agent inside its running turn: show it there and confirm it, once.
pub(super) async fn publish_delivered(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    thread: &str,
    turn: &str,
    send_id: &str,
) {
    let mut events = Vec::with_capacity(2);
    let item_id = claimed_row(session, thread, send_id).map(|item| {
        let id = item.id.clone();
        events.push(AgentRuntimeEvent::ChatItem {
            thread_id: thread.into(),
            item,
        });
        id
    });
    events.push(AgentRuntimeEvent::SendEvidence {
        thread_id: thread.into(),
        send_id: send_id.into(),
        turn_id: turn.into(),
        item_id,
    });
    if let Err(reason) = subscriber::publish_events(svc, session, epoch, events, now()).await {
        log::warn!("[inbound] send_id={send_id} delivery publication failed: {reason}");
    }
}

impl ServiceContext {
    /// The text the next output of this exact launch's agent should carry, in arrival order.
    /// The caller writes it, then settles `claim_id`; an unsettled claim is never written again.
    pub fn claim_inbound_tool_messages(
        &self,
        tab: &str,
        nonce: &str,
        claim_id: &str,
    ) -> Result<Option<String>, String> {
        let Some(session) = engine::for_tab(tab) else {
            return Ok(None);
        };
        let context = session.context.lock().clone();
        let (Some(thread), Some(turn)) =
            (context.thread_id.clone(), context.active_turn_id.clone())
        else {
            return Ok(None);
        };
        if context.binding_nonce != nonce
            || !turn_requests::holds_new_submit(&session)
            || turn_requests::boundary::accepts_mid_turn_input(&session)
            || session.login.lock().temporary_subscription_scope.is_some()
            || session.prompts_cancelled.load(Ordering::Acquire)
            || session.compaction.lock().held(context.epoch)
            || self.require_managed_delivery_allowed(tab, None).is_err()
            || self.provider_switch_holds_sends(tab)
        {
            return Ok(None);
        }
        let store = &self.pending_delivery_payloads.user_sends;
        let owner = store.tab(tab);
        // A running drain owns the queue; the next tool result looks again.
        let Ok(_drain) = owner.runtime_drain.try_acquire() else {
            return Ok(None);
        };
        if owner.revoked.load(Ordering::Acquire) || owner.failed.load(Ordering::Acquire) {
            return Ok(None);
        }
        #[cfg(debug_assertions)]
        let started = Instant::now();
        let binding = SendLiveBinding {
            session_id: Some(thread.clone()),
            binding_nonce: Some(context.binding_nonce.clone()),
        };
        let room = MAX_RUNTIME_BATCH.saturating_sub(context.claimed_sends.len());
        let mut entries = Vec::new();
        let mut bytes = 0;
        for record in store.queued(tab)?.into_iter().take(room) {
            self.chat_send_ledger.restore_user_record(&record);
            if !user_delivery::is_ready(self, &record.authority)
                || !store.eligible(&record)
                || self
                    .require_admitted_input_allowed(tab, Some(&record.send_id))
                    .is_err()
            {
                break;
            }
            let Ok(text) = store.prepared(&record) else {
                break;
            };
            // Input the agent takes into this turn itself goes that way only.
            if turn_requests::joined::takes_input(&session, &text)
                || !foldable(&record, &text)
                || bytes + text.len() > TOOL_BUDGET_BYTES
                || !hand_off(self, tab, &record, &text, &thread, &binding)
            {
                break;
            }
            bytes += text.len();
            entries.push((record, text));
        }
        if entries.is_empty() {
            return Ok(None);
        }
        {
            let current = session.context.lock();
            session.maps.lock().sync_active_turn(&current);
        }
        for (record, text) in &entries {
            crate::flow_trace::record(
                &record.send_id,
                "send.claimed",
                tab,
                &record.authority.provider_id,
                "tool_result",
                None,
            );
            let Ok(input) = user_delivery::restore_input(record, text) else {
                continue;
            };
            if let AgentInput::Framed(frame) = &input {
                let mut maps = session.maps.lock();
                if let Err(reason) = maps.remember_routed_input(&record.send_id, &thread, frame) {
                    log::warn!(
                        "[inbound] tab={tab} send_id={} row unavailable: {reason}",
                        record.send_id
                    );
                }
            }
            if let Ok(input) = super::transport::runtime_input(&input) {
                session.context.lock().claimed_sends.push(ClaimedSend {
                    send_id: record.send_id.clone(),
                    thread_id: thread.clone(),
                    input,
                });
            }
        }
        let text = format!("## Inbound messages\n\n{}", section(&entries));
        log::info!(
            "[inbound] tab={tab} claim={claim_id} turn={turn} messages={} claimed for a tool result",
            entries.len()
        );
        #[cfg(debug_assertions)]
        log::debug!(
            "[delivery-stage] tab={tab} claim={claim_id} turn={turn} stage=claimed channel=tool_result count={} claim_us={}",
            entries.len(),
            started.elapsed().as_micros()
        );
        TOOL_CLAIMS
            .lock()
            .entry(tab.into())
            .or_default()
            .push(ToolClaim {
                id: claim_id.into(),
                nonce: nonce.into(),
                epoch: context.epoch,
                thread,
                turn,
                records: entries.into_iter().map(|(record, _)| record).collect(),
                settled: false,
                #[cfg(debug_assertions)]
                claimed_at: Instant::now(),
            });
        Ok(Some(text))
    }

    /// `written` means the output holding the claim went to the agent. False means no byte of it
    /// went out, the only case that returns a claim to the queue.
    pub fn settle_inbound_tool_messages(
        &self,
        tab: &str,
        nonce: &str,
        claim_id: &str,
        written: bool,
    ) -> Result<(), String> {
        let claim = {
            let mut claims = TOOL_CLAIMS.lock();
            let Some(list) = claims.get_mut(tab) else {
                return Ok(());
            };
            let Some(index) = list
                .iter()
                .position(|claim| claim.id == claim_id && claim.nonce == nonce)
            else {
                return Ok(());
            };
            list.remove(index)
        };
        if written {
            deliver_tool_claim(self, tab, &claim);
        } else if !claim.settled {
            release_tool_claim(self, tab, &claim);
        }
        Ok(())
    }
}

fn deliver_tool_claim(svc: &ServiceContext, tab: &str, claim: &ToolClaim) {
    #[cfg(debug_assertions)]
    let settle_started = Instant::now();
    for record in &claim.records {
        if !claim.settled {
            retire_claim_delivered(svc, tab, record);
        }
        if let Some(status) = svc.chat_send_ledger.mark_rpc_accepted(&record.send_id) {
            emit_status(svc, status);
        }
    }
    let session = engine::for_tab(tab).filter(|session| {
        let context = session.context.lock();
        context.epoch == claim.epoch && context.binding_nonce == claim.nonce
    });
    for record in &claim.records {
        match &session {
            Some(session) => crate::async_runtime::block_on(publish_delivered(
                svc,
                session,
                claim.epoch,
                &claim.thread,
                &claim.turn,
                &record.send_id,
            )),
            None => {
                if let Some(status) = svc.chat_send_ledger.confirm_rpc_send(
                    tab,
                    &claim.thread,
                    &claim.nonce,
                    &record.send_id,
                    None,
                ) {
                    emit_status(svc, status);
                }
                persist_outcome(svc, &record.send_id);
            }
        }
        log::info!(
            "[inbound] tab={tab} send_id={} delivered in a tool result",
            record.send_id
        );
    }
    #[cfg(debug_assertions)]
    log::debug!(
        "[delivery-stage] tab={tab} claim={} turn={} stage=delivered channel=tool_result count={} live_session={} held_in_claim_us={} settle_us={}",
        claim.id,
        claim.turn,
        claim.records.len(),
        session.is_some(),
        claim.claimed_at.elapsed().as_micros(),
        settle_started.elapsed().as_micros(),
    );
}

fn release_tool_claim(svc: &ServiceContext, tab: &str, claim: &ToolClaim) {
    let store = &svc.pending_delivery_payloads.user_sends;
    let binding = SendLiveBinding {
        session_id: Some(claim.thread.clone()),
        binding_nonce: Some(claim.nonce.clone()),
    };
    for record in &claim.records {
        crate::flow_trace::record(
            &record.send_id,
            "send.released",
            tab,
            &record.authority.provider_id,
            "zero_write_tool_result",
            None,
        );
        release_handoff(svc, tab, store, record, &binding);
    }
    #[cfg(debug_assertions)]
    log::debug!(
        "[delivery-stage] tab={tab} claim={} stage=released channel=tool_result count={} held_in_claim_us={}",
        claim.id,
        claim.records.len(),
        claim.claimed_at.elapsed().as_micros(),
    );
    if let Some(session) = engine::for_tab(tab) {
        session
            .context
            .lock()
            .claimed_sends
            .retain(|claimed| !claim.records.iter().any(|r| r.send_id == claimed.send_id));
    }
    svc.wake_user_owner_on_state_change(tab);
}

pub(in crate::service) fn release_handoff(
    svc: &ServiceContext,
    tab: &str,
    store: &crate::service::pending_delivery_payloads::user_sends::UserSendStore,
    record: &UserSendRecord,
    binding: &SendLiveBinding,
) {
    svc.chat_send_ledger
        .clear_rpc_send_after_definite_refusal(&record.send_id, binding);
    svc.chat_send_ledger
        .zero_write_user_handoff(&record.send_id);
    if let Err(reason) = store.finish_handoff(record, true) {
        log::error!(
            "[inbound] tab={tab} send_id={} claim release failed: {reason}",
            record.send_id
        );
    }
    if let Some(status) = svc
        .chat_send_ledger
        .finish(&record.send_id, Err("held".into()))
    {
        emit_status(svc, status);
    }
}

/// A claim the agent's turn outlived, or a launch ended, has no writer left to confirm it.
/// It may have been written, so it settles as uncertain and is never replayed.
pub(super) fn settle_abandoned_tool_claims(svc: &ServiceContext, tab: &str) {
    let running = engine::for_tab(tab)
        .filter(|session| turn_requests::holds_new_submit(session))
        .map(|session| {
            let context = session.context.lock();
            (
                context.epoch,
                context.binding_nonce.clone(),
                context.thread_id.clone(),
                context.active_turn_id.clone(),
            )
        });
    let mut abandoned = Vec::new();
    {
        let mut claims = TOOL_CLAIMS.lock();
        let Some(list) = claims.get_mut(tab) else {
            return;
        };
        for claim in list.iter_mut().filter(|claim| {
            !claim.settled
                && !running
                    .as_ref()
                    .is_some_and(|(epoch, nonce, thread, turn)| {
                        *epoch == claim.epoch
                            && nonce == &claim.nonce
                            && thread.as_deref() == Some(claim.thread.as_str())
                            && turn.as_deref() == Some(claim.turn.as_str())
                    })
        }) {
            claim.settled = true;
            abandoned.extend(claim.records.iter().cloned());
        }
        while list.iter().filter(|claim| claim.settled).count() > RETAINED_SETTLED_CLAIMS {
            let Some(oldest) = list.iter().position(|claim| claim.settled) else {
                break;
            };
            list.remove(oldest);
        }
    }
    for record in abandoned {
        crate::flow_trace::record(
            &record.send_id,
            "send.uncertain",
            tab,
            &record.authority.provider_id,
            "abandoned_tool_claim",
            None,
        );
        log::warn!(
            "[inbound] tab={tab} send_id={} tool claim unconfirmed; not replayed",
            record.send_id
        );
        log::debug!(
            "[delivery-stage] tab={tab} send_id={} stage=uncertain channel=tool_result reason=abandoned_tool_claim",
            record.send_id
        );
        retire_claim(svc, tab, &record);
        if let Some(status) = svc.chat_send_ledger.mark_rpc_uncertain(&record.send_id) {
            emit_status(svc, status);
        }
        persist_outcome(svc, &record.send_id);
    }
}

pub(super) struct Digest {
    pub(super) input: AgentInput,
    head: String,
    thread: String,
    nonce: String,
    epoch: u64,
    members: Vec<(UserSendRecord, String)>,
    #[cfg(debug_assertions)]
    started: Instant,
}

impl Digest {
    pub(super) fn max_acceptance_sequence(&self, head_sequence: u64) -> u64 {
        self.members
            .iter()
            .map(|(record, _)| record.acceptance_sequence)
            .fold(head_sequence, u64::max)
    }

    pub(super) fn keep_sends_separate(&self, session: &Session) {
        let sends = std::iter::once(self.head.clone()).chain(
            self.members
                .iter()
                .map(|(record, _)| record.send_id.clone()),
        );
        session
            .maps
            .lock()
            .keep_digest_sends_separate(self.epoch, sends);
    }
}

fn own_row(record: &UserSendRecord, text: &str) -> Option<ChatMsg> {
    let input = user_delivery::restore_input(record, text).ok()?;
    let mut item = match input {
        AgentInput::Framed(frame) => frame.chat_message(record.send_id.clone()),
        _ => Some(ChatMsg {
            id: record.send_id.clone(),
            kind: "user".into(),
            content: text.into(),
            segments: Some(codeterm_wire::envelope::parse_envelope_without_frames(text)),
            segments_version: Some(codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION),
            ..Default::default()
        }),
    }?;
    item.timestamp
        .get_or_insert_with(|| chrono::Utc::now().to_rfc3339());
    Some(item)
}

fn digest_budget_bytes(limit: Option<usize>) -> usize {
    limit.map_or(DIGEST_BUDGET_BYTES, |limit| DIGEST_BUDGET_BYTES.min(limit))
}

fn digest_frame(entries: &[(UserSendRecord, String)]) -> crate::service::messenger::FramedDelivery {
    Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(&section(entries))
}

/// Folds the sends queued behind an already claimed head into one prompt, so a finished turn costs
/// one more turn however many messages it held. `None` when the head travels alone.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn begin_digest(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    head: &UserSendRecord,
    head_text: &str,
    context: &RuntimeContext,
) -> Option<Digest> {
    begin_digest_for_mode(svc, tab, session, head, head_text, context, false, None)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn begin_digest_for_mode(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    head: &UserSendRecord,
    head_text: &str,
    context: &RuntimeContext,
    joining_turn: bool,
    max_acceptance_sequence: Option<u64>,
) -> Option<Digest> {
    let thread = context.thread_id.clone()?;
    let store = &svc.pending_delivery_payloads.user_sends;
    let resume_agent = !joining_turn
        && head.released_agent_stop()
        && !store.queued(tab).ok()?.iter().any(|r| r.held_after_stop);
    let resume_held = !joining_turn
        && head.is_person_message()
        && store.has_held_after_stop(tab)
        && !user_delivery::is_continuation_candidate(svc, tab, session, context, head).ok()?;
    let stop_admissions = {
        let maps = session.maps.lock();
        if maps.needs_individual_delivery(&head.send_id) {
            return None;
        }
        maps.stop_batch_admissions(context).cloned()
    };
    let stopped_head = stop_admissions
        .as_ref()
        .is_some_and(|admissions| admissions.includes(head));
    if joining_turn && !turn_requests::boundary::has_tool_boundary(session) {
        return None;
    }
    let active_mismatch = if joining_turn {
        session.context.lock().active_turn_id.is_none()
    } else {
        session.context.lock().active_turn_id.is_some()
            || turn_requests::waiting(session, context.epoch)
    };
    if active_mismatch
        || session.compaction.lock().busy(context.epoch)
        || (!turn_requests::holds_busy_submits(session)
            && !turn_requests::boundary::has_async_compaction(session)
            && !resume_held
            && !resume_agent
            && !(head.is_person_message() && stopped_head))
        || !foldable(head, head_text)
    {
        return None;
    }
    let provider_limit = svc.tab_max_message_bytes(tab);
    let max_digest_bytes = digest_budget_bytes(provider_limit);
    let mut bytes = head_text.len();
    let mut candidates = Vec::new();
    let mut trial = vec![(head.clone(), head_text.to_owned())];
    for mut next in store.queued(tab).ok()?.into_iter().filter(|next| {
        if resume_held {
            next.held_after_stop && !next.is_person_message()
        } else {
            next.acceptance_sequence > head.acceptance_sequence
                && max_acceptance_sequence.is_none_or(|max| next.acceptance_sequence <= max)
                && !next.held_after_stop
        }
    }) {
        // Ordinary batches keep owner text separate from agent envelopes.
        if !resume_held && !resume_agent && next.is_person_message() != head.is_person_message() {
            continue;
        }
        if joining_turn && next.requeued_after_stop {
            break;
        }
        svc.chat_send_ledger.restore_user_record(&next);
        if next.authority != head.authority {
            match store.carry_held_send(&next, head.authority.clone()) {
                Ok(Some(carried)) => {
                    if !svc.chat_send_ledger.rebind_queued_user_authority(
                        &next.send_id,
                        &next.authority,
                        &carried.authority,
                    ) {
                        if resume_held {
                            return None;
                        }
                        break;
                    }
                    next = carried;
                }
                _ if resume_held => return None,
                _ => break,
            }
        }
        if (!resume_held
            && !resume_agent
            && !joining_turn
            && stop_admissions
                .as_ref()
                .is_some_and(|admissions| admissions.includes(&next) != stopped_head))
            || session.maps.lock().needs_individual_delivery(&next.send_id)
            || if resume_held {
                next.authority != head.authority
            } else {
                !(same_digest_queue(head, &next)
                    || resume_agent && next.authority == head.authority)
            }
            || !store.eligible(&next)
            || svc
                .require_admitted_input_allowed(tab, Some(&next.send_id))
                .is_err()
        {
            if resume_held {
                return None;
            }
            break;
        }
        let Ok(text) = store.prepared(&next) else {
            if resume_held {
                return None;
            }
            break;
        };
        if !foldable(&next, &text) {
            if resume_held {
                return None;
            }
            break;
        }
        if bytes + text.len() > max_digest_bytes {
            break;
        }
        trial.push((next.clone(), text.clone()));
        let frame = digest_frame(&trial);
        if frame.to_message().len() > max_digest_bytes
            || (resume_held || resume_agent)
                && !super::transport::runtime_input(&AgentInput::Framed(frame))
                    .is_ok_and(|input| super::transport::serialized_input_fits(svc, &input))
        {
            break;
        }
        bytes += text.len();
        candidates.push((next, text));
    }
    if candidates.is_empty() {
        return None;
    }
    let row = own_row(head, head_text)?;
    // Owner input ends an automatic retry, whichever transport it travels in.
    if (!is_framed(head) || candidates.iter().any(|(next, _)| !is_framed(next)))
        && super::capacity_retry::cancel(svc, tab).is_err()
    {
        return None;
    }
    let binding = SendLiveBinding {
        session_id: Some(thread.clone()),
        binding_nonce: Some(context.binding_nonce.clone()),
    };
    let mut members = Vec::with_capacity(candidates.len());
    for (next, text) in candidates {
        if !hand_off(svc, tab, &next, &text, &thread, &binding) {
            if resume_held {
                for (member, _) in &members {
                    release_handoff(svc, tab, store, member, &binding);
                }
                return None;
            }
            break;
        }
        members.push((next, text));
    }
    if members.is_empty() {
        return None;
    }
    let mut entries = Vec::with_capacity(members.len() + 1);
    if !resume_held {
        entries.push((head.clone(), head_text.to_owned()));
    }
    entries.extend(members.iter().cloned());
    if resume_held {
        entries.push((head.clone(), head_text.to_owned()));
    }
    let body = section(&entries);
    let framed = Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(&body)
        .with_direct_local_owner(
            head.direct_local_owner && store.is_current_epoch(head)
                || resume_agent
                    && entries.iter().any(|(record, _)| {
                        record.direct_local_owner && store.is_current_epoch(record)
                    }),
        );
    let wire = framed.to_message();
    let row_result = {
        let current = session.context.lock();
        if current.epoch == context.epoch
            && current.binding_nonce == context.binding_nonce
            && current.thread_id == context.thread_id
        {
            if is_framed(head) {
                session
                    .maps
                    .lock()
                    .stage_digest_head(&current, &head.send_id, &thread, row)
            } else {
                session.maps.lock().stage_owner_digest_head(
                    &current,
                    &head.send_id,
                    &thread,
                    row,
                    &wire,
                    &body,
                )
            }
        } else {
            Err("runtime binding changed before staging the digest head".into())
        }
    };
    if let Err(reason) = row_result {
        log::warn!("[inbound] tab={tab} digest head row unavailable: {reason}");
        for (record, _) in &members {
            release_handoff(svc, tab, store, record, &binding);
        }
        return None;
    }
    #[cfg(debug_assertions)]
    let started = Instant::now();
    for (record, _) in &members {
        crate::flow_trace::record(
            &record.send_id,
            "send.claimed",
            tab,
            &record.authority.provider_id,
            "digest_member",
            None,
        );
    }
    if !is_framed(head) {
        let recorded = entries
            .iter()
            .map(|(record, text)| (record.send_id.clone(), text.clone()))
            .collect();
        record_owner_digest_batch(&session.provider, &thread, &body, recorded);
    }
    log::info!(
        "[inbound] tab={tab} head={} members={} folded into one digest",
        head.send_id,
        members.len()
    );
    #[cfg(debug_assertions)]
    log::debug!(
        "[delivery-stage] tab={tab} head={} stage=claimed channel=digest members={} bytes={bytes}",
        head.send_id,
        members.len()
    );
    Some(Digest {
        input: AgentInput::Framed(framed),
        head: head.send_id.clone(),
        thread,
        nonce: context.binding_nonce.clone(),
        epoch: context.epoch,
        members,
        #[cfg(debug_assertions)]
        started,
    })
}

/// Members share the head's write: all return to the queue, or all are settled with its outcome.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn finish_digest(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    digest: Digest,
    zero_write: bool,
    outcome: Result<(), String>,
) {
    finish_digest_with_wait(
        svc, tab, session, digest, zero_write, outcome, false, false, false,
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finish_digest_with_wait(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    digest: Digest,
    zero_write: bool,
    outcome: Result<(), String>,
    open_mid_turn_wait: bool,
    proves_withdrawal: bool,
    keep_for_stop: bool,
) {
    let store = &svc.pending_delivery_payloads.user_sends;
    if zero_write {
        session.maps.lock().forget_input_claim(&digest.head);
        let binding = SendLiveBinding {
            session_id: Some(digest.thread.clone()),
            binding_nonce: Some(digest.nonce.clone()),
        };
        for (record, _) in &digest.members {
            crate::flow_trace::record(
                &record.send_id,
                "send.released",
                tab,
                &record.authority.provider_id,
                "zero_write_digest",
                None,
            );
            release_handoff(svc, tab, store, record, &binding);
        }
        #[cfg(debug_assertions)]
        log::debug!(
            "[delivery-stage] tab={tab} head={} stage=released channel=digest members={} digest_us={}",
            digest.head,
            digest.members.len(),
            digest.started.elapsed().as_micros()
        );
        return;
    }
    let mut rows = Vec::with_capacity(digest.members.len());
    for (record, text) in &digest.members {
        if !keep_for_stop {
            retire_claim(svc, tab, record);
        } else {
            if let Err(reason) = store.finish_handoff(record, false) {
                log::error!(
                    "[inbound] tab={tab} send_id={} claim handoff completion failed: {reason}",
                    record.send_id
                );
            }
            super::capture::retire(&record.send_id);
        }
        let status = match &outcome {
            Ok(()) if open_mid_turn_wait && proves_withdrawal => svc
                .chat_send_ledger
                .mark_rpc_queued_by_agent(&record.send_id),
            Ok(()) if open_mid_turn_wait => {
                svc.chat_send_ledger.mark_rpc_awaiting_read(&record.send_id)
            }
            Ok(()) => svc.chat_send_ledger.mark_rpc_accepted(&record.send_id),
            Err(_) => {
                crate::flow_trace::record(
                    &record.send_id,
                    "send.uncertain",
                    tab,
                    &record.authority.provider_id,
                    "postwrite_digest",
                    None,
                );
                svc.chat_send_ledger.mark_rpc_uncertain(&record.send_id)
            }
        };
        if let Some(status) = status {
            emit_status(svc, status);
        }
        if let Some(status) = svc
            .chat_send_ledger
            .finish(&record.send_id, outcome.clone())
        {
            emit_status(svc, status);
        }
        persist_outcome(svc, &record.send_id);
        if let Some(item) = own_row(record, text) {
            rows.push(item);
        }
    }
    #[cfg(debug_assertions)]
    log::debug!(
        "[delivery-stage] tab={tab} head={} stage=settled channel=digest members={} ok={} digest_us={}",
        digest.head,
        digest.members.len(),
        outcome.is_ok(),
        digest.started.elapsed().as_micros()
    );
    let head_missing = session.cache.lock().get(&digest.head).is_none();
    let head_row = head_missing
        .then(|| {
            session
                .maps
                .lock()
                .owner_digest_row(&digest.head, &digest.thread)
        })
        .flatten();
    if let Some(head_row) = head_row {
        rows.insert(0, head_row);
    }
    crate::async_runtime::block_on(async {
        if let Err(reason) =
            subscriber::publish_host_rows(svc, session, digest.epoch, &digest.thread, rows, now())
                .await
        {
            log::warn!(
                "[inbound] tab={tab} head={} member rows unavailable: {reason}",
                digest.head
            );
        }
        let context = {
            let context = session.context.lock();
            if context.epoch != digest.epoch
                || context.binding_nonce != digest.nonce
                || context.thread_id.as_ref() != Some(&digest.thread)
            {
                return;
            }
            session.maps.lock().remember_digest(
                &digest.head,
                digest
                    .members
                    .into_iter()
                    .map(|(member, _)| member.send_id)
                    .collect(),
            );
            context.clone()
        };
        // The head may have been confirmed or settled while its member rows were still being published.
        sync_digest_members(svc, session, &context, &digest.head).await;
    });
}

#[cfg(test)]
mod tests;
