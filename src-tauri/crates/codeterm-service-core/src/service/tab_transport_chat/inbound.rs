//! The durable user owner hands input to a persisted own result or a fresh idle run.
use super::{liveness::BoundSession, ServiceContext};
use crate::service::agent_runtime::inbound as claims;
use crate::service::chat_send_transaction::SendLiveBinding;
use crate::service::parked_user_delivery::UserDrain;
use crate::service::pending_delivery_payloads::user_sends::UserSendRecord;
use codeterm_plugin::chatbackend_provider::inbound::{
    ConsumeInboundBoundary, InboundBoundaryClaim, InboundBoundaryIdentity, InboundBoundaryKind,
    InboundBoundaryReceipt, InboundBoundaryState, MAX_INBOUND_BYTES, MAX_INBOUND_CLAIMS,
    MAX_INBOUND_ID_BYTES,
};
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::sync::{atomic::Ordering, Arc};

mod authority;
pub(super) mod settlement;

const RETAINED_BOUNDARIES: usize = 8;

fn attachments_supported(
    segments: &[codeterm_wire::envelope::MessageSegment],
    capabilities: codeterm_plugin::provider::AttachmentCapabilities,
) -> bool {
    use codeterm_wire::envelope::MessageSegment;
    segments.iter().all(|segment| match segment {
        MessageSegment::Attachment { kind, path, .. } if kind != "folder" && !path.is_empty() => {
            if kind == "image" {
                capabilities.image_paths || capabilities.file_paths
            } else {
                capabilities.file_paths
            }
        }
        MessageSegment::Frame { segments, .. } => attachments_supported(segments, capabilities),
        _ => true,
    })
}

fn inbound_input_supported(
    input: &crate::service::messenger::AgentInput,
    capabilities: codeterm_plugin::provider::AttachmentCapabilities,
) -> bool {
    use crate::service::messenger::{AgentInput, InputProvenance};
    let text = input.text();
    if text.is_empty() || text.len() > MAX_INBOUND_BYTES {
        return false;
    }
    match input {
        AgentInput::Shell(_) => return false,
        AgentInput::Launch(_) => return true,
        AgentInput::Framed(frame) if frame.provenance() == InputProvenance::Neighbor => {
            return true;
        }
        _ => {}
    }
    let segments = codeterm_wire::envelope::parse_envelope(text.as_ref());
    attachments_supported(&segments, capabilities)
}

pub(super) struct PendingBoundary {
    identity: InboundBoundaryIdentity,
    records: Vec<UserSendRecord>,
    retired: bool,
}

#[derive(Default)]
struct BoundaryState {
    observed: Option<InboundBoundaryIdentity>,
    completed: VecDeque<InboundBoundaryIdentity>,
    uncertain: VecDeque<PendingBoundary>,
    calls: VecDeque<String>,
    results: VecDeque<(String, String)>,
    cursor: Option<String>,
    done: Option<bool>,
    polled: bool,
}

#[derive(Default)]
pub(super) struct InboundControl {
    state: Mutex<BoundaryState>,
}

fn binding(bound: &BoundSession, session: &str) -> SendLiveBinding {
    SendLiveBinding {
        session_id: Some(session.into()),
        binding_nonce: Some(bound.binding_nonce.clone()),
    }
}

fn matches_boundary(
    identity: &InboundBoundaryIdentity,
    bound: &BoundSession,
    session: &str,
) -> bool {
    identity.valid()
        && identity.session_id == session
        && identity.binding_nonce == bound.binding_nonce
}

fn position(identity: &InboundBoundaryIdentity) -> (u64, u32, u8) {
    (
        identity.run,
        identity.round,
        match identity.kind {
            InboundBoundaryKind::Idle => 0,
            InboundBoundaryKind::DomiosResult => 1,
        },
    )
}

fn already_claimed(bound: &BoundSession, identity: &InboundBoundaryIdentity) -> bool {
    let state = bound.inbound.state.lock();
    state.observed.as_ref().is_some_and(|latest| {
        position(identity) < position(latest)
            || position(identity) == position(latest) && identity != latest
    }) || state.completed.contains(identity)
        || state
            .uncertain
            .iter()
            .any(|pending| pending.identity == *identity)
}

fn completed(bound: &BoundSession, identity: InboundBoundaryIdentity) {
    let mut state = bound.inbound.state.lock();
    if !state.completed.contains(&identity) {
        state.completed.push_back(identity);
    }
    while state.completed.len() > RETAINED_BOUNDARIES {
        state.completed.pop_front();
    }
}

fn record_evidence(bound: &BoundSession, delta: &crate::agent::chat_types::StructuredChat) -> bool {
    let mut state = bound.inbound.state.lock();
    let changed = !state.polled
        || state.done != delta.done
        || !delta.messages.is_empty() && state.cursor != delta.cursor;
    state.polled = true;
    state.cursor = delta.cursor.clone();
    state.done = delta.done;
    for row in &delta.messages {
        let Some(call) = row
            .tool_id
            .as_ref()
            .filter(|id| !id.is_empty() && id.len() <= MAX_INBOUND_ID_BYTES)
        else {
            continue;
        };
        if row.kind == "tool_call" && !state.calls.contains(call) {
            state.calls.push_back(call.clone());
        }
        if row.kind == "tool_result"
            && row.tool_interrupted != Some(true)
            && !row.id.is_empty()
            && row.id.len() <= MAX_INBOUND_ID_BYTES
            && !state.results.iter().any(|(_, id)| id == &row.id)
        {
            state.results.push_back((call.clone(), row.id.clone()));
        }
    }
    while state.calls.len() > 128 {
        state.calls.pop_front();
    }
    while state.results.len() > 128 {
        state.results.pop_front();
    }
    changed
}

fn witnessed(bound: &BoundSession, identity: &InboundBoundaryIdentity) -> bool {
    if identity.kind == InboundBoundaryKind::Idle {
        return true;
    }
    let (Some(call), Some(result)) = (&identity.call_id, &identity.result_id) else {
        return false;
    };
    let state = bound.inbound.state.lock();
    state.calls.contains(call)
        && state
            .results
            .iter()
            .any(|(own_call, own_result)| own_call == call && own_result == result)
}

impl ServiceContext {
    pub(crate) fn require_chatbackend_inbound_input(
        &self,
        tab: &str,
        input: &crate::service::messenger::AgentInput,
        unsupported: bool,
    ) -> Result<(), String> {
        self.require_closed_chat_input_ready(tab)?;
        let Some((_, _, bound)) = authority::bound_for_tab(self, tab) else {
            return Ok(());
        };
        if unsupported || !inbound_input_supported(input, bound.provider.attachment_capabilities())
        {
            return Err("chat_backend_inbound_plain_text_required_before_admission".into());
        }
        Ok(())
    }

    pub(super) fn observe_chatbackend_inbound(
        &self,
        plugin: &str,
        session: &str,
        bound: &BoundSession,
        delta: &crate::agent::chat_types::StructuredChat,
    ) -> bool {
        if !bound.provider.supports_inbound_boundary()
            || !authority::current(self, plugin, session, bound)
        {
            return false;
        }
        let changed = record_evidence(bound, delta);
        if changed {
            settlement::reconcile(self, plugin, session, bound);
        }
        let boundary = match bound.provider.inbound_boundary(session) {
            Ok(Some(boundary)) => boundary,
            Ok(None) => return false,
            Err(_) => {
                log::debug!(
                    "[inbound] tab={} metadata unavailable; original turn remains active",
                    bound.tab_id
                );
                return false;
            }
        };
        let identity = boundary.identity;
        if !matches_boundary(&identity, bound, session)
            || !witnessed(bound, &identity)
            || already_claimed(bound, &identity)
        {
            return false;
        }
        let native = identity.kind == InboundBoundaryKind::DomiosResult;
        let changed = {
            let mut state = bound.inbound.state.lock();
            let changed = state.observed.as_ref() != Some(&identity);
            state.observed = Some(identity);
            changed
        };
        native && changed
            || self
                .pending_delivery_payloads
                .user_sends
                .has_unsettled(&bound.tab_id)
    }

    pub(crate) fn drain_chatbackend_inbound(&self, tab: &str) -> Result<UserDrain, String> {
        self.bind_user_send_owner();
        let store = &self.pending_delivery_payloads.user_sends;
        let owner = store.tab(tab);
        let _drain = owner.pty_drain.lock();
        let Some((plugin, session, bound)) = authority::bound_for_tab(self, tab) else {
            settlement::expire_queued(
                self,
                tab,
                None,
                "chat_backend_recipient_changed_before_write",
            )?;
            return Ok(UserDrain::Idle);
        };
        if !authority::current(self, &plugin, &session, &bound) {
            settlement::expire_queued(
                self,
                tab,
                Some(&bound.binding_nonce),
                "chat_backend_recipient_changed_before_write",
            )?;
            return Ok(UserDrain::Idle);
        }
        for record in store.queued(tab)? {
            if !self.chatbackend_inbound_authority_is_current(&record.authority) {
                settlement::expire_record(
                    self,
                    &record,
                    "chat_backend_recipient_changed_before_write",
                )?;
            }
        }
        let boundary = match bound.provider.inbound_boundary(&session) {
            Ok(boundary) => boundary,
            Err(_) => {
                settlement::expire_queued(
                    self,
                    tab,
                    Some(&bound.binding_nonce),
                    "chat_backend_boundary_unavailable_before_write",
                )?;
                return Err("chat backend input boundary unavailable before write".into());
            }
        };
        let Some(boundary) = boundary else {
            for record in store.queued(tab)? {
                self.chat_send_ledger.restore_user_record(&record);
                if let Some(status) = self.chat_send_ledger.set_user_pending_reason(
                    &record.send_id,
                    Some("awaiting_supported_tool_boundary_or_idle"),
                ) {
                    settlement::emit(self, status);
                }
            }
            return Ok(UserDrain::Idle);
        };
        if !matches_boundary(&boundary.identity, &bound, &session) {
            settlement::expire_queued(
                self,
                tab,
                Some(&bound.binding_nonce),
                "chat_backend_boundary_invalid_before_write",
            )?;
            return Err("chat backend returned a foreign or invalid input boundary".into());
        }
        if !witnessed(&bound, &boundary.identity) || already_claimed(&bound, &boundary.identity) {
            return Ok(UserDrain::Idle);
        }
        bound.inbound.state.lock().observed = Some(boundary.identity.clone());
        let mut records = Vec::new();
        let mut inputs = Vec::new();
        let mut bytes = 0;
        let attachment_caps = bound.provider.attachment_capabilities();
        for record in store.queued(tab)?.into_iter().take(MAX_INBOUND_CLAIMS) {
            self.chat_send_ledger.restore_user_record(&record);
            if !self.chatbackend_inbound_authority_is_current(&record.authority) {
                if store.discard_queued_from_ended_launch(&record)? {
                    if let Some(status) = self.chat_send_ledger.expire_owned_before_write(
                        &record.send_id,
                        "chat_backend_recipient_changed_before_write",
                    ) {
                        settlement::emit(self, status);
                    }
                }
                continue;
            }
            if !store.eligible(&record)
                || self
                    .require_admitted_input_allowed(tab, Some(&record.send_id))
                    .is_err()
            {
                break;
            }
            let text = store.prepared(&record)?;
            let input =
                crate::service::agent_runtime::user_delivery::restore_input(&record, &text)?;
            if !inbound_input_supported(&input, attachment_caps)
                || record.capture_required
                || record.typed_follow_up.is_some()
                || store.body_path(&record)?.is_some()
            {
                return Err(
                    "chat backend retained an unsupported input admitted outside its text contract"
                        .into(),
                );
            }
            if bytes + text.len() > MAX_INBOUND_BYTES {
                break;
            }
            if !authority::current(self, &plugin, &session, &bound)
                || !claims::hand_off(
                    self,
                    tab,
                    &record,
                    &text,
                    &session,
                    &binding(&bound, &session),
                )
            {
                break;
            }
            bytes += text.len();
            inputs.push(InboundBoundaryClaim {
                send_id: record.send_id.clone(),
                text,
                attachments: Vec::new(),
            });
            records.push(record);
        }
        if records.is_empty() && boundary.identity.kind == InboundBoundaryKind::Idle {
            return Ok(UserDrain::Idle);
        }
        let mut pending = PendingBoundary {
            identity: boundary.identity,
            records,
            retired: false,
        };
        if !authority::current(self, &plugin, &session, &bound) {
            settlement::release(self, &bound, &session, &pending);
            return Ok(UserDrain::Idle);
        }
        let dispatch_generation = owner.dispatch_generation.load(Ordering::Acquire);
        let request = ConsumeInboundBoundary::new(&pending.identity, inputs);
        let reply = bound.provider.consume_inbound_boundary(&session, request);
        let receipt = reply
            .ok()
            .filter(|receipt| settlement::terminal(receipt, &pending))
            .or_else(|| {
                log::debug!("[inbound] tab={tab} consume receipt unconfirmed; reading exact boundary status");
                bound
                    .provider
                    .inbound_boundary_status(&session, &pending.identity.boundary_id)
                    .ok()
                    .filter(|receipt| settlement::terminal(receipt, &pending))
            });
        match receipt.as_ref().map(|receipt| &receipt.state) {
            Some(InboundBoundaryState::Consumed) if !pending.records.is_empty() => {
                settlement::deliver(self, &bound, &session, &pending);
                completed(&bound, pending.identity);
            }
            Some(InboundBoundaryState::Released) if pending.records.is_empty() => {
                completed(&bound, pending.identity);
            }
            Some(InboundBoundaryState::RefusedBeforeAcceptance) => {
                settlement::release(self, &bound, &session, &pending);
                completed(&bound, pending.identity);
                return Ok(UserDrain::ZeroWriteRefusal {
                    dispatch_generation,
                });
            }
            _ => {
                settlement::uncertain(self, &pending);
                pending.retired = true;
                let mut state = bound.inbound.state.lock();
                state.uncertain.push_back(pending);
                while state.uncertain.len() > RETAINED_BOUNDARIES {
                    state.uncertain.pop_front();
                }
            }
        }
        Ok(UserDrain::Idle)
    }
}

#[cfg(test)]
mod tests;
