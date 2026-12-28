use super::{
    rpc_refusal_note, ChatSendLedger, ChatSendState, ChatSendStatus, SendLiveBinding,
    REJECTED_BEFORE_WRITE, RPC_AWAITS_READ, RPC_KEPT_BY_AGENT, RPC_MAY_HAVE_READ,
    RPC_PROCESS_ENDED, RPC_QUEUED_IN_TURN, RPC_REFUSED_WHILE_BUSY, RPC_TURN_UNANSWERED,
    RPC_WITHDRAWN_UNREAD,
};
use crate::service::pending_delivery_payloads::user_sends::UserSendAuthority;

pub(crate) struct RequeuedRpcRollback {
    send_id: String,
    previous_status: ChatSendStatus,
    rpc_binding: SendLiveBinding,
    live_binding: Option<SendLiveBinding>,
    previous_owned: Option<(UserSendAuthority, bool)>,
    had_process_ended: bool,
}

impl ChatSendLedger {
    pub(crate) fn trace_rpc_turn(
        &self,
        tab: &str,
        thread: &str,
        nonce: &str,
        client_id: &str,
        turn: &str,
        provider: &str,
    ) {
        if !crate::flow_trace::enabled() {
            return;
        }
        let state = self.state.lock();
        if state
            .by_id
            .get(client_id)
            .is_some_and(|status| status.tab_id == tab)
            && state.rpc_by_id.get(client_id).is_some_and(|binding| {
                binding.session_id.as_deref() == Some(thread)
                    && binding.binding_nonce.as_deref() == Some(nonce)
            })
        {
            crate::flow_trace::link_rpc(client_id, tab, provider, thread, nonce, turn);
        }
    }

    pub(crate) fn has_rpc_handoff(&self, send_id: &str) -> bool {
        self.state.lock().rpc_by_id.contains_key(send_id)
    }

    pub(crate) fn bind_rpc_send(&self, send_id: &str, binding: SendLiveBinding) -> bool {
        let mut state = self.state.lock();
        if !state
            .by_id
            .get(send_id)
            .is_some_and(|status| status.state == ChatSendState::Pending)
            || state.rpc_by_id.contains_key(send_id)
        {
            return false;
        }
        state.payload_by_id.remove(send_id);
        state.anchor_by_id.remove(send_id);
        state.absence_witness_by_id.remove(send_id);
        state.deferred_first_turn_by_id.remove(send_id);
        state.sessionless_first_turn_by_id.remove(send_id);
        state
            .live_binding_by_id
            .insert(send_id.into(), binding.clone());
        state.rpc_by_id.insert(send_id.into(), binding.clone());
        true
    }

    pub(crate) fn clear_rpc_send_after_definite_refusal(
        &self,
        send_id: &str,
        expected: &SendLiveBinding,
    ) -> bool {
        let mut state = self.state.lock();
        if !state
            .by_id
            .get(send_id)
            .is_some_and(|status| status.state == ChatSendState::Pending)
            || state.rpc_by_id.get(send_id) != Some(expected)
        {
            return false;
        }
        state.rpc_by_id.remove(send_id);
        state.live_binding_by_id.remove(send_id);
        true
    }

    pub(crate) fn mark_rpc_accepted(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.mark_rpc_written(send_id, false)
    }

    /// Input written into a running turn: the turn's end settles it, not a deadline, because one
    /// long tool call may pass before the agent reads it.
    pub(crate) fn mark_rpc_queued_by_agent(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.mark_rpc_written(send_id, false)?;
        let mut state = self.state.lock();
        state.written_deadlines.remove(send_id);
        let status = state.by_id.get_mut(send_id)?;
        if status.state == ChatSendState::Written {
            status.pending_reason = Some(RPC_QUEUED_IN_TURN.into());
        }
        let status = status.clone();
        Some(Self::with_retention_window(&state, status))
    }

    /// The same for a prompt whose row the host draws at the write, so the window must not take
    /// that row for delivery while this reason stands.
    pub(crate) fn mark_rpc_awaiting_read(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.mark_rpc_queued_by_agent(send_id)?;
        let mut state = self.state.lock();
        let status = state.by_id.get_mut(send_id)?;
        if status.state == ChatSendState::Written {
            status.pending_reason = Some(RPC_AWAITS_READ.into());
        }
        let status = status.clone();
        Some(Self::with_retention_window(&state, status))
    }

    pub(crate) fn mark_owned_rpc_written(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.mark_rpc_written(send_id, true)
    }

    fn mark_rpc_written(&self, send_id: &str, owned_only: bool) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        if !state.rpc_by_id.contains_key(send_id)
            || owned_only && !state.owned.contains_key(send_id)
        {
            return None;
        }
        let status = state.by_id.get_mut(send_id)?;
        if status.state != ChatSendState::Pending {
            return None;
        }
        status.state = ChatSendState::Written;
        crate::flow_trace::record(send_id, "send.written", &status.tab_id, "", "rpc", None);
        status.error = None;
        status.pending_reason = None;
        let status = status.clone();
        self.arm_written_deadline(&mut state, send_id);
        Some(Self::with_retention_window(&state, status))
    }

    pub(crate) fn confirm_rpc_send(
        &self,
        tab: &str,
        thread: &str,
        nonce: &str,
        client_id: &str,
        item_id: Option<&str>,
    ) -> Option<ChatSendStatus> {
        {
            let state = self.state.lock();
            let status = state.by_id.get(client_id)?;
            let binding = state.rpc_by_id.get(client_id)?;
            if status.tab_id != tab
                || binding.session_id.as_deref() != Some(thread)
                || binding.binding_nonce.as_deref() != Some(nonce)
            {
                return None;
            }
        }
        let source = match item_id {
            Some(id) => Some(super::structured_source_row(thread, id)?),
            None => None,
        };
        self.confirm_send_with_row(client_id, source.as_ref())
    }

    /// Returns a proven-unread mid-turn send to held/queued with the same send identity BEFORE the
    /// durable store exposes it as `Queued` to drain. Returns a rollback token in case the store
    /// commit refuses (e.g. concurrent dismissal or nonce rotation).
    pub(crate) fn requeue_withdrawn_rpc_send(
        &self,
        tab: &str,
        thread: &str,
        nonce: &str,
        send_id: &str,
        authority: UserSendAuthority,
        pending_reason: &str,
    ) -> Option<(ChatSendStatus, RequeuedRpcRollback)> {
        let mut state = self.state.lock();
        let binding = state.rpc_by_id.get(send_id)?.clone();
        if binding.session_id.as_deref() != Some(thread)
            || binding.binding_nonce.as_deref() != Some(nonce)
        {
            return None;
        }
        let previous_status = state.by_id.get(send_id)?.clone();
        if previous_status.tab_id != tab
            || matches!(
                previous_status.state,
                ChatSendState::Sent | ChatSendState::Failed
            )
        {
            return None;
        }
        let status = state.by_id.get_mut(send_id)?;
        status.state = ChatSendState::Pending;
        status.error = None;
        status.pending_reason = Some(pending_reason.to_owned());
        let status = status.clone();
        state.rpc_by_id.remove(send_id);
        let live_binding = state.live_binding_by_id.remove(send_id);
        state.written_deadlines.remove(send_id);
        let had_process_ended = state.process_ended_by_id.remove(send_id);
        let previous_owned = state.owned.insert(send_id.into(), (authority, false));
        let status = Self::with_retention_window(&state, status);
        let rollback = RequeuedRpcRollback {
            send_id: send_id.into(),
            previous_status,
            rpc_binding: binding,
            live_binding,
            previous_owned,
            had_process_ended,
        };
        drop(state);
        Some((status, rollback))
    }

    /// Reverts `requeue_withdrawn_rpc_send` if the durable store refused to commit `Queued`
    /// (for example due to a concurrent dismissal or binding rotation).
    pub(crate) fn rollback_requeued_rpc_send(&self, rollback: RequeuedRpcRollback) {
        let mut state = self.state.lock();
        if let Some(current) = state.by_id.get_mut(&rollback.send_id) {
            if current.state == ChatSendState::Pending {
                *current = rollback.previous_status;
                state
                    .rpc_by_id
                    .insert(rollback.send_id.clone(), rollback.rpc_binding);
                if let Some(live) = rollback.live_binding {
                    state
                        .live_binding_by_id
                        .insert(rollback.send_id.clone(), live);
                }
                if rollback.had_process_ended {
                    state.process_ended_by_id.insert(rollback.send_id.clone());
                }
                match rollback.previous_owned {
                    Some(owned) => {
                        state.owned.insert(rollback.send_id, owned);
                    }
                    None => {
                        state.owned.remove(&rollback.send_id);
                    }
                }
            }
        }
    }

    /// Notifies the tab's user-send owner once a re-queued send is committed to durable storage.
    pub(crate) fn wake_requeued_owner(&self, tab: &str) {
        self.wake_owner(tab);
    }

    /// Settles a send the agent proved unread. It may still be pending here: the proof can be
    /// applied before the reply that accounts for its write.
    pub(crate) fn withdraw_rpc_send(
        &self,
        tab: &str,
        thread: &str,
        nonce: &str,
        send_id: &str,
    ) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        let binding = state.rpc_by_id.get(send_id)?;
        if binding.session_id.as_deref() != Some(thread)
            || binding.binding_nonce.as_deref() != Some(nonce)
        {
            return None;
        }
        let status = state.by_id.get_mut(send_id)?;
        if status.tab_id != tab
            || matches!(status.state, ChatSendState::Sent | ChatSendState::Failed)
        {
            return None;
        }
        status.state = ChatSendState::Failed;
        status.error = Some(RPC_WITHDRAWN_UNREAD.into());
        status.pending_reason = None;
        let status = status.clone();
        state.written_deadlines.remove(send_id);
        state.terminal_failures.insert(send_id.into());
        state
            .latest_failure_by_tab
            .insert(status.tab_id.clone(), send_id.into());
        let status = Self::with_retention_window(&state, status);
        drop(state);
        self.wake_owner(&status.tab_id);
        Some(status)
    }

    pub fn mark_rpc_uncertain(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.mark_rpc_uncertain_with_note(send_id, None)
    }

    fn mark_rpc_uncertain_with_note(
        &self,
        send_id: &str,
        note: Option<String>,
    ) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        if !state.rpc_by_id.contains_key(send_id) {
            return None;
        }
        let status = state.by_id.get_mut(send_id)?;
        if matches!(status.state, ChatSendState::Sent | ChatSendState::Failed)
            || status.state == ChatSendState::Unknown
                && (note.is_none() || rpc_refusal_note(status.error.clone()).is_some())
        {
            return None;
        }
        status.state = ChatSendState::Unknown;
        status.error = note;
        status.pending_reason = None;
        let status = status.clone();
        state.written_deadlines.remove(send_id);
        let status = Self::with_retention_window(&state, status);
        drop(state);
        self.wake_owner(&status.tab_id);
        Some(status)
    }

    /// The agent refused an already written prompt while busy: it stays unconfirmed, without
    /// Retry, and says so; exact late evidence can still deliver it.
    pub(crate) fn note_rpc_refused_while_busy(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.note_rpc_uncertain(send_id, format!(
            "{RPC_REFUSED_WHILE_BUSY}: The agent refused this message while it was busy and has not recorded it. It was not resent; send it again if it is still needed."
        ))
    }

    /// The turn ended before the agent showed it had read this message, which its session still
    /// holds: it stays unconfirmed, without Retry, because a resend may arrive twice.
    pub(crate) fn note_rpc_kept_by_agent(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.mark_rpc_uncertain_with_note(send_id, Some(format!(
            "{RPC_KEPT_BY_AGENT}: The turn ended before the agent showed it had read this message. The message stays in the agent's session and may still be read in its next turn. It was not resent; if you send it again, it may arrive twice."
        )))
    }

    /// Replaces "not read yet" once it stopped being true; any other reason stands.
    pub(crate) fn release_rpc_kept(&self, send_id: &str, reason: &str) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        let status = state.by_id.get_mut(send_id)?;
        if status.state != ChatSendState::Unknown
            || !status
                .error
                .as_ref()
                .is_some_and(|error| error.starts_with(RPC_KEPT_BY_AGENT))
        {
            return None;
        }
        status.error = Some(format!("{RPC_MAY_HAVE_READ}: {reason}"));
        let status = status.clone();
        Some(Self::with_retention_window(&state, status))
    }

    /// The agent ended with this prompt unproven: it holds nothing any more.
    pub(crate) fn note_rpc_unproven(&self, send_id: &str) -> Option<ChatSendStatus> {
        let marked = self.mark_rpc_uncertain(send_id);
        {
            let mut state = self.state.lock();
            if state.rpc_by_id.contains_key(send_id) {
                state.process_ended_by_id.insert(send_id.to_owned());
            }
        }
        self.note_rpc_uncertain(send_id, format!("{RPC_MAY_HAVE_READ}: {RPC_PROCESS_ENDED}"))
            .or(marked)
    }

    /// A turn stopped or ended without confirming this written message; never resend automatically.
    pub(crate) fn note_rpc_turn_ended_unproven(
        &self,
        send_id: &str,
        interrupted: bool,
    ) -> Option<ChatSendStatus> {
        let marked = self.mark_rpc_uncertain(send_id);
        let detail = if interrupted {
            "The agent stopped before it showed it had read this message. Send it again if it is still needed."
        } else {
            "The turn ended before the agent showed it had read this message. Send it again if it is still needed."
        };
        self.note_rpc_uncertain(send_id, format!("{RPC_MAY_HAVE_READ}: {detail}"))
            .or(marked)
    }

    fn note_rpc_uncertain(&self, send_id: &str, note: String) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        if !state.rpc_by_id.contains_key(send_id) {
            return None;
        }
        let status = state.by_id.get_mut(send_id)?;
        if status.state != ChatSendState::Unknown
            || rpc_refusal_note(status.error.clone()).is_some()
        {
            return None;
        }
        status.error = Some(note);
        let status = status.clone();
        Some(Self::with_retention_window(&state, status))
    }

    /// The turn ended without an answer to this written prompt: it stays unconfirmed and says why.
    pub(crate) fn explain_rpc_uncertain(
        &self,
        send_id: &str,
        reason: &str,
    ) -> Option<ChatSendStatus> {
        let marked = self.mark_rpc_uncertain(send_id);
        let mut state = self.state.lock();
        if !state.rpc_by_id.contains_key(send_id) {
            return marked;
        }
        let status = state.by_id.get_mut(send_id)?;
        if status.state != ChatSendState::Unknown
            || rpc_refusal_note(status.error.clone()).is_some()
        {
            return marked;
        }
        status.error = Some(format!("{RPC_TURN_UNANSWERED}: {}", reason.trim()));
        let status = status.clone();
        Some(Self::with_retention_window(&state, status))
    }

    /// The runtime proved it refused this prompt before the agent saw it. The send ends failed, its
    /// claim stays spent so nothing here writes it again, and only the owner may retry it.
    pub(crate) fn fail_rpc_unwritten(&self, send_id: &str, reason: &str) -> Option<ChatSendStatus> {
        let status = {
            let mut state = self.state.lock();
            if !state.rpc_by_id.contains_key(send_id) {
                return None;
            }
            let status = state.by_id.get_mut(send_id)?;
            if matches!(status.state, ChatSendState::Sent | ChatSendState::Failed) {
                return None;
            }
            let reason = reason
                .strip_prefix(REJECTED_BEFORE_WRITE)
                .map_or(reason, |rest| rest.trim_start_matches(':'))
                .trim();
            status.state = ChatSendState::Failed;
            status.error = Some(format!("{REJECTED_BEFORE_WRITE}: {reason}"));
            status.pending_reason = None;
            let status = status.clone();
            state.written_deadlines.remove(send_id);
            state.owned.remove(send_id);
            state.held_before_readiness_by_id.remove(send_id);
            state.terminal_failures.insert(send_id.to_string());
            state
                .latest_failure_by_tab
                .insert(status.tab_id.clone(), send_id.to_string());
            Self::with_retention_window(&state, status)
        };
        // Drop any pre-claimed submit reservation outside the submit_claims lock.
        drop(self.take_user_submit_claim(send_id));
        self.wake_owner(&status.tab_id);
        Some(status)
    }

    pub(crate) fn mark_rpc_launch_ended(&self, tab: &str, nonce: Option<&str>) {
        let mut state = self.state.lock();
        let ids: Vec<String> = state
            .rpc_by_id
            .iter()
            .filter(|(id, binding)| {
                binding.binding_nonce.as_deref() == nonce
                    && state
                        .by_id
                        .get(*id)
                        .is_some_and(|status| status.tab_id == tab)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            state.process_ended_by_id.insert(id);
        }
    }

    pub(crate) fn rpc_uncertain_for_launch(
        &self,
        tab: &str,
        nonce: Option<&str>,
    ) -> Vec<ChatSendStatus> {
        let ids = {
            let mut state = self.state.lock();
            let ids = state
                .rpc_by_id
                .iter()
                .filter(|(id, binding)| {
                    binding.binding_nonce.as_deref() == nonce
                        && state
                            .by_id
                            .get(*id)
                            .is_some_and(|status| status.tab_id == tab)
                })
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            for id in &ids {
                state.process_ended_by_id.insert(id.clone());
            }
            ids
        };
        ids.iter()
            .filter_map(|id| {
                self.mark_rpc_uncertain(id)
                    .or_else(|| self.release_rpc_kept(id, RPC_PROCESS_ENDED))
            })
            .collect()
    }

    pub(crate) fn runtime_write_unsettled(&self, tab: &str, thread: Option<&str>) -> bool {
        let live_submit_claims = self.live_submit_claim_ids();
        let state = self.state.lock();
        state.by_id.values().any(|status| {
            status.tab_id == tab
                && match status.state {
                    ChatSendState::Written => true,
                    ChatSendState::Pending => state.rpc_by_id.contains_key(&status.send_id),
                    ChatSendState::Unknown => {
                        Self::unknown_may_still_act(&state, &status.send_id, &live_submit_claims)
                    }
                    ChatSendState::Sent | ChatSendState::Failed => false,
                }
                && state
                    .live_binding_by_id
                    .get(&status.send_id)
                    .and_then(|binding| binding.session_id.as_deref())
                    .or_else(|| {
                        state
                            .anchor_by_id
                            .get(&status.send_id)
                            .map(|a| a.session_id.as_str())
                    })
                    .is_none_or(|bound| Some(bound) == thread)
        })
    }
}

#[cfg(test)]
mod tests;
