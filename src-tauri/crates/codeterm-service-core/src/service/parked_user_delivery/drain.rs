use super::liveness::{UserClearingEvent, UserHeadLaunch};
use super::*;
use crate::service::agent_pad::DeferredImagePrep;
use crate::service::pending_delivery_payloads::user_sends::{
    DeferredPrepCommit, UserSendEligibility, UserSendStore,
};

impl super::super::ServiceContext {
    pub(crate) fn dispatch_ready_user_send(&self, record: &UserSendRecord) {
        self.wake_user_owner(&record.authority.tab_id, UserWake::Admission);
    }

    pub fn drain_user_owner(&self, tab_id: &str) -> Result<UserDrain, String> {
        if crate::crash::is_shutting_down() {
            return Ok(UserDrain::Idle);
        }
        if super::super::agent_runtime::requested_for_tab(self, tab_id) {
            if let Some(until) = self.project_provider_limit(tab_id)? {
                return Ok(UserDrain::LimitHold(until));
            }
            return super::super::agent_runtime::user_delivery::drain(self, tab_id);
        }
        if self.tab_chat_backing(tab_id).is_some() {
            if let Some(until) = self.project_provider_limit(tab_id)? {
                return Ok(UserDrain::LimitHold(until));
            }
            if self.hold_queued_for_switch(tab_id)? {
                return Ok(UserDrain::Idle);
            }
            return self.drain_chatbackend_inbound(tab_id);
        }
        let owner = self.pending_delivery_payloads.user_sends.tab(tab_id);
        let _drain = owner.pty_drain.lock();
        if self
            .pending_delivery_payloads
            .user_sends
            .tab(tab_id)
            .revoked
            .load(Ordering::Acquire)
        {
            if self
                .pending_delivery_payloads
                .user_sends
                .head(tab_id)?
                .is_some()
            {
                return Err("user send owner is revoked".into());
            }
            return Ok(UserDrain::Idle);
        }
        if let Err(outcome) = self.deliver_parked_bootstrap_record(tab_id) {
            return Ok(outcome);
        }
        if let Some(until) = self.project_provider_limit(tab_id)? {
            return Ok(UserDrain::LimitHold(until));
        }
        self.drain_user_owner_with(tab_id, |record, text, readiness, capture_send| {
            self.submit_owned_user(record, text, readiness, capture_send)
        })
    }

    pub(super) fn drain_user_owner_with(
        &self,
        tab_id: &str,
        mut submit: impl FnMut(
            &UserSendRecord,
            &str,
            Option<&UserReadiness>,
            bool,
        ) -> Result<UserWrite, DeliveryError>,
    ) -> Result<UserDrain, String> {
        self.bind_user_send_owner();
        let store = &self.pending_delivery_payloads.user_sends;
        macro_rules! hold {
            ($head:expr, $reason:expr, $event:ident) => {
                if self.hold_live_user_head($head, $reason, UserClearingEvent::$event)? {
                    return Ok(UserDrain::Idle);
                } else {
                    continue;
                }
            };
        }
        for _ in 0..crate::service::pending_delivery_payloads::user_sends::MAX_UNSETTLED * 3 {
            if store.tab(tab_id).revoked.load(Ordering::Acquire) {
                return Ok(UserDrain::Idle);
            }
            let Some(mut head) = store.head(tab_id)? else {
                return Ok(UserDrain::Idle);
            };
            if store.claim_is_active(&head) {
                return Ok(UserDrain::Idle);
            }
            self.chat_send_ledger.restore_user_record(&head);
            // Checked after the read: a send made during a switch is never seen without its hold.
            if self.hold_queued_for_switch(tab_id)? {
                return Ok(UserDrain::Idle);
            }
            if let Some(carried) = self.carry_switched_user_send(&head)? {
                head = carried;
            }
            match self.user_head_launch(&head) {
                UserHeadLaunch::Wait(reason) => {
                    self.pending_user_send(&head, reason);
                    return Ok(UserDrain::Idle);
                }
                UserHeadLaunch::RecoveryEnded => {
                    self.settle_ended_user_head(&head)?;
                    continue;
                }
                _ => {}
            }
            if let Some(carried) = self.carry_held_user_send(&head)? {
                head = carried;
            }
            #[cfg(test)]
            test_support::run_after_user_carry(self, &head);
            if self.settle_degraded_user_send(&head)? {
                continue;
            }
            match self.user_head_launch(&head) {
                UserHeadLaunch::Wait(reason) => {
                    self.pending_user_send(&head, reason);
                    return Ok(UserDrain::Idle);
                }
                UserHeadLaunch::Carry => continue,
                UserHeadLaunch::Ended | UserHeadLaunch::RecoveryEnded => {
                    self.settle_ended_user_head(&head)?;
                    continue;
                }
                UserHeadLaunch::Current => {}
            }
            if head.state != UserSendState::Queued {
                self.settle_ended_user_head(&head)?;
                continue;
            }
            if !self.user_authority_is_ready(&head.authority)
                && self.held_user_identity_is_unresolved(&head)
            {
                hold!(&head, "held_launch_identity_pending", Identity);
            }
            if let Some(rebound) = self.advance_prelaunch_user_authority(&head)? {
                head = rebound;
            }
            let same_launch = self
                .mux
                .read()
                .get_tab(tab_id)
                .is_some_and(|tab| self.user_authority_matches_launch(tab, &head.authority));
            if !same_launch {
                if self.local_recordings.has_write_ticket(&head.send_id)
                    && store.discard_queued_from_ended_launch(&head)?
                {
                    if let Some(status) = self.chat_send_ledger.expire_owned_before_write(
                        &head.send_id,
                        "recording_recipient_changed_before_write",
                    ) {
                        self.ui.emit(
                            "chat-send-status",
                            serde_json::to_value(&status).unwrap_or_default(),
                        );
                    }
                    self.local_recordings.retire_write_ticket(&head.send_id);
                    continue;
                }
                hold!(&head, "user_launch_identity_unavailable", Identity);
            }
            if head.authority.pty_session_generation.is_none()
                && head.state == UserSendState::Queued
            {
                let Some(pty_id) = head.authority.pty_id.as_deref() else {
                    hold!(&head, "pty_authority_pending", Identity);
                };
                let generation = self
                    .pty
                    .lock()
                    .get_session(pty_id)
                    .map(|session| session.generation);
                let Some(generation) = generation else {
                    hold!(&head, "pty_session_generation_unavailable", Identity);
                };
                let Some(bound) = store.bind_pty_session_generation(&head, generation)? else {
                    continue;
                };
                if !self
                    .chat_send_ledger
                    .bind_user_pty_session_generation(&head.send_id, &bound.authority)
                {
                    self.settle_ended_user_head(&bound)?;
                    continue;
                }
                head = bound;
            }
            match store.eligibility(&head) {
                UserSendEligibility::Eligible => {}
                UserSendEligibility::OwnerUnavailable => {
                    self.pending_user_send(&head, "user_owner_revoked_before_claim");
                    return Ok(UserDrain::Idle);
                }
                UserSendEligibility::Preparing => {
                    hold!(&head, "owner_preparation_pending", Settlement);
                }
                UserSendEligibility::Ineligible => {
                    self.settle_ended_user_head(&head)?;
                    continue;
                }
            }
            let ready = self.user_authority_is_ready(&head.authority);
            if head.deferred_image_prep {
                if !ready && !self.can_claim_lazy_first_turn_user_send(&head) {
                    if let Err(reason) = self.user_readiness_fallback(&head.authority) {
                        hold!(&head, reason, Readiness);
                    }
                }
                let base_text = store.base_prepared(&head)?;
                let mut cleanup_guard = None;
                let commit =
                    match self.prepare_deferred_pty_image_send(tab_id, base_text, &head.send_id) {
                        DeferredImagePrep::AuthorityChanged => continue,
                        DeferredImagePrep::Rejected(error) => DeferredPrepCommit::Rejected(error),
                        DeferredImagePrep::Ready {
                            prepared,
                            pad_file: returned,
                            cleanup,
                        } => {
                            cleanup_guard = Some(cleanup);
                            let body = match returned
                                .as_ref()
                                .map(|path| self.capture_prepared_user_body(tab_id, path))
                                .transpose()
                            {
                                Ok(body) => body,
                                Err(error) => {
                                    self.settle_rejected_deferred_user_send(store, &head, &error)?;
                                    continue;
                                }
                            };
                            match store.final_deferred_transport(&head, &prepared, body.as_ref()) {
                                Ok(final_transport) => {
                                    let follow_up = self.user_send_follow_up(
                                        &head.authority.provider_id,
                                        &final_transport,
                                    );
                                    store.complete_deferred_image_prep(
                                        &head, &prepared, body, follow_up,
                                    )?
                                }
                                Err(error) => DeferredPrepCommit::Rejected(error),
                            }
                        }
                    };
                match commit {
                    DeferredPrepCommit::Committed => {
                        if let Some(cleanup) = cleanup_guard.as_mut() {
                            cleanup.disarm();
                        }
                        continue;
                    }
                    DeferredPrepCommit::Stale => {
                        drop(self.chat_send_ledger.take_user_submit_claim(&head.send_id));
                        continue;
                    }
                    DeferredPrepCommit::Rejected(error) => {
                        self.settle_rejected_deferred_user_send(store, &head, &error)?;
                        continue;
                    }
                }
            }
            let first_turn_claimed = !ready && self.claim_lazy_first_turn_user_send(&head);
            let readiness = if ready || first_turn_claimed {
                None
            } else {
                match self.user_readiness_fallback(&head.authority) {
                    Ok(readiness) => Some(readiness),
                    Err(reason) => hold!(&head, reason, Readiness),
                }
            };
            let text = store.prepared(&head)?;
            let separator_before = self
                .chat_send_ledger
                .has_unsettled_user_send_before(&head.authority, head.ledger_sequence)
                || (head.held_before_readiness
                    && self
                        .chat_send_ledger
                        .has_held_user_send_before(&head.authority, head.ledger_sequence));
            let text = if separator_before {
                format!("\n\n{text}")
            } else {
                text
            };
            let evidence = self.chat_send_anchor(tab_id);
            if evidence
                .anchor
                .as_ref()
                .is_some_and(|anchor| anchor.provider_id != head.authority.provider_id)
                || evidence
                    .live_binding
                    .as_ref()
                    .and_then(|binding| binding.binding_nonce.as_deref())
                    .is_some_and(|nonce| nonce != head.authority.binding_nonce)
                || !self.user_send_readiness_is_current(&head, readiness.as_ref())
            {
                hold!(&head, "launch_binding_changed_before_claim", Identity);
            }
            let turn_text = format!(
                "{text}{}",
                head.typed_follow_up.as_deref().unwrap_or_default()
            );
            let session = evidence
                .live_binding
                .as_ref()
                .and_then(|binding| binding.session_id.as_deref());
            let submit_claim = if let Some(pty_id) = head.authority.pty_id.as_deref() {
                let claim = self
                    .chat_send_ledger
                    .take_user_submit_claim(&head.send_id)
                    .unwrap_or_else(|| {
                        crate::service::pty_io::submit_transaction::claim_submit_cycle(pty_id)
                    });
                if let Some(wait) = claim.command_wait() {
                    let dispatch_generation = store
                        .tab(tab_id)
                        .dispatch_generation
                        .load(Ordering::Acquire);
                    self.hold_user_send_for_model_command(tab_id, &head.send_id, wait);
                    return Ok(UserDrain::ZeroWriteRefusal {
                        dispatch_generation,
                    });
                }
                Some(claim)
            } else {
                None
            };
            if !store.claim(&head, session)? {
                continue;
            }
            if !self
                .chat_send_ledger
                .begin_user_handoff(&head, &turn_text, evidence)
            {
                return Err(
                    "persisted handoff has no joined ledger admission; held uncertainty".into(),
                );
            }
            self.clear_user_pending_reason(&head);
            let claimed = store
                .records(tab_id)?
                .into_iter()
                .find(|record| record.send_id == head.send_id)
                .ok_or("durable user claim disappeared")?;
            let dispatch_generation = store
                .tab(tab_id)
                .dispatch_generation
                .load(Ordering::Acquire);
            let capture_send = self.local_recordings.has_write_ticket(&head.send_id);
            let outcome = if self.user_send_readiness_is_current(&claimed, readiness.as_ref()) {
                if let Some(claim) = submit_claim {
                    self.chat_send_ledger
                        .store_user_submit_claim(&head.send_id, claim);
                }
                submit(&claimed, &text, readiness.as_ref(), capture_send)
            } else {
                self.pending_user_send(&claimed, "readiness_changed_before_payload_write");
                Err(DeliveryError::TabBusyRefused {
                    tab: tab_id.to_string(),
                    detail: "user owner authority revoked before handoff".into(),
                })
            };
            self.chat_send_ledger.take_user_submit_claim(&head.send_id);
            let zero_write = outcome
                .as_ref()
                .err()
                .is_some_and(|error| !error.bytes_written())
                && !self
                    .chat_send_ledger
                    .user_payload_may_have_been_written(&head.send_id);
            store.finish_handoff(&head, zero_write)?;
            if zero_write {
                self.chat_send_ledger.zero_write_user_handoff(&head.send_id);
            }
            if !matches!(outcome, Ok(UserWrite::Enqueued)) {
                self.finish_user_write(&head.send_id, outcome.map(|_| ()));
            }
            if zero_write {
                let reason = self
                    .chat_send_ledger
                    .status(&head.send_id)
                    .and_then(|status| status.pending_reason)
                    .unwrap_or_else(|| "payload_not_written".into());
                if capture_send {
                    store.discard_queued_from_ended_launch(&head)?;
                    self.local_recordings.retire_write_ticket(&head.send_id);
                    continue;
                }
                self.pending_user_send(&head, &reason);
                return Ok(UserDrain::ZeroWriteRefusal {
                    dispatch_generation,
                });
            }
            if capture_send {
                self.local_recordings.retire_write_ticket(&head.send_id);
            }
            let delivered = self.chat_send_ledger.user_confirmed(&head.send_id);
            if !store.complete_with_delivered(&head, delivered)? {
                log::warn!(
                    "[chat-send] written user send {} payload remains retained as uncertain",
                    head.send_id
                );
            }
        }
        Ok(UserDrain::Idle)
    }

    fn settle_rejected_deferred_user_send(
        &self,
        store: &UserSendStore,
        head: &UserSendRecord,
        error: &str,
    ) -> Result<(), String> {
        self.chat_send_ledger.take_user_submit_claim(&head.send_id);
        if store.discard_queued_from_ended_launch(head)? {
            if let Some(status) = self
                .chat_send_ledger
                .expire_owned_before_write(&head.send_id, error)
            {
                self.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(&status).unwrap_or_default(),
                );
            }
        }
        if self.local_recordings.has_write_ticket(&head.send_id) {
            self.local_recordings.retire_write_ticket(&head.send_id);
        }
        Ok(())
    }
}
