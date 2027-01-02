use super::*;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) enum StopHold {
    Person,
    Agent { released: bool },
}

pub(super) const MAX_RECEIPTS: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum ReceiptState {
    Failed,
    Cancelled,
    Degraded,
    // A refusal of a written prompt never proved non-delivery; such receipts restore as uncertain.
    #[serde(alias = "RpcRefused")]
    Uncertain,
    Delivered,
    /// Written, then given back by the agent with proof that the model never read it.
    Withdrawn,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct UserSendReceipt {
    pub(crate) send_id: String,
    pub(crate) tab_id: String,
    pub(crate) client_token: Option<String>,
    pub(crate) ledger_sequence: u64,
    pub(crate) state: ReceiptState,
    /// Why a written send failed or stayed unconfirmed, so a restart still says it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) queue_edit: Option<queue::QueuedSendEdit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) session_id: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) enum WithdrawnRequeue {
    /// Person's waiting message: re-queued for immediate next-turn delivery (once).
    PersonNextTurn(UserSendRecord),
    /// Non-person envelope (agent/report/cron/peer): held until the person's next message.
    HeldEnvelope(UserSendRecord),
    /// Not eligible to re-queue (turn-starter, already re-queued once, dismissed, or missing payload).
    NotRequeued,
}

pub(crate) enum IdleStopQueue {
    Preserve,
    Withdrawn(String),
}

impl UserSendRecord {
    pub(crate) fn stop_reason(&self) -> &'static str {
        match self.stop_hold {
            Some(StopHold::Agent { .. }) => "stopped_by_agent",
            _ => "stopped_by_person",
        }
    }

    pub(crate) fn released_agent_stop(&self) -> bool {
        self.stop_hold == Some(StopHold::Agent { released: true })
    }

    pub(crate) fn is_person_message(&self) -> bool {
        if !self.input_provenance.is_local() {
            return false;
        }
        match self.client_token.as_deref() {
            Some(token) if token.starts_with("runtime-envelope:") => {
                token.starts_with("runtime-envelope:bridge:")
                    || token.starts_with("runtime-envelope:bridge-")
            }
            _ => true,
        }
    }
}

pub(crate) fn can_carry_held_send(record: &UserSendRecord, current: &UserSendAuthority) -> bool {
    record.state == UserSendState::Queued
        && record.handoff_session.is_none()
        && record.authority.tab_id == current.tab_id
        && record.authority.provider_id == current.provider_id
        && (record.authority.pty_session_generation.is_none()
            || current.pty_session_generation.is_some()
            || current.prelaunch)
        && record
            .authority
            .observed_session_id
            .as_ref()
            .is_some_and(|session| current.observed_session_id.as_ref() == Some(session))
}

pub(crate) fn known_session_changed(previous: Option<&str>, current: Option<&str>) -> bool {
    matches!((previous, current), (Some(previous), Some(current)) if previous != current)
}

pub(super) fn retain_receipt(index: &mut UserIndex, record: &UserSendRecord, state: ReceiptState) {
    if index.receipts.iter().any(|receipt| {
        receipt.send_id == record.send_id && receipt.state == ReceiptState::Delivered
    }) {
        return;
    }
    index
        .receipts
        .retain(|receipt| receipt.send_id != record.send_id);
    index.receipts.push(UserSendReceipt {
        send_id: record.send_id.clone(),
        tab_id: record.authority.tab_id.clone(),
        client_token: record.client_token.clone(),
        ledger_sequence: record.ledger_sequence,
        state,
        reason: None,
        queue_edit: record.edit.as_ref().map(|edit| edit.view.clone()),
        provider_id: Some(record.authority.provider_id.clone()),
        session_id: record
            .handoff_session
            .clone()
            .or_else(|| record.authority.observed_session_id.clone()),
    });
    if index.receipts.len() > MAX_RECEIPTS {
        index.receipts.drain(..index.receipts.len() - MAX_RECEIPTS);
    }
}

/// Carries a settled send's reason into its receipt. Delivery never passes through here.
pub(super) fn explain_receipt(
    index: &mut UserIndex,
    status: &crate::service::chat_send_transaction::ChatSendStatus,
) -> bool {
    use crate::service::chat_send_transaction::ChatSendState;
    let state = match status.state {
        ChatSendState::Failed => ReceiptState::Failed,
        ChatSendState::Unknown => ReceiptState::Uncertain,
        _ => return false,
    };
    let Some(reason) = &status.error else {
        return false;
    };
    let Some(receipt) = index.receipts.iter_mut().find(|receipt| {
        receipt.send_id == status.send_id && receipt.state == ReceiptState::Uncertain
    }) else {
        return false;
    };
    if receipt.state == state && receipt.reason.as_ref() == Some(reason) {
        return false;
    }
    receipt.state = state;
    receipt.reason = Some(reason.clone());
    true
}

pub(super) fn validate_receipts(index: &UserIndex, tab_id: &str) -> Result<(), String> {
    let mut ids = HashSet::new();
    if index.receipts.len() > MAX_RECEIPTS
        || index.receipts.iter().any(|receipt| {
            receipt.tab_id != tab_id
                || uuid::Uuid::parse_str(&receipt.send_id).is_err()
                || !ids.insert(&receipt.send_id)
        })
    {
        return Err("user settlement receipt identity is invalid".into());
    }
    Ok(())
}

fn settle_fresh_launch(
    index: &mut UserIndex,
    possibly_written: &[String],
    before: Option<u64>,
) -> Vec<UserSendRecord> {
    let ended = index
        .records
        .iter()
        .filter(|record| {
            record.state == UserSendState::Queued
                && record.handoff_session.is_none()
                && !possibly_written.contains(&record.send_id)
                && before.is_none_or(|sequence| record.ledger_sequence < sequence)
        })
        .cloned()
        .collect::<Vec<_>>();
    for record in &ended {
        index.records.retain(|item| item.send_id != record.send_id);
        retain_receipt(index, record, ReceiptState::Failed);
    }
    ended
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct StopContinuation {
    pub(crate) thread_id: Option<String>,
    pub(crate) turn_id: Option<String>,
    pub(crate) send_id: Option<String>,
    pub(crate) submitted: bool,
}

impl UserSendStore {
    pub(crate) fn discard_queued_from_ended_launch(
        &self,
        record: &UserSendRecord,
    ) -> Result<bool, String> {
        self.discard_queued(record, ReceiptState::Failed)
    }

    pub(crate) fn discard_queued_for_degraded_launch(
        &self,
        record: &UserSendRecord,
    ) -> Result<bool, String> {
        self.discard_queued(record, ReceiptState::Degraded)
    }

    pub(crate) fn head_queued_or_claimed_id(&self, tab_id: &str) -> Option<String> {
        if !self.has_unsettled(tab_id) {
            return None;
        }
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let Ok(loaded) = self.load(&tab, &mut data) else {
            return None;
        };
        loaded
            .index
            .records
            .iter()
            .find(|record| {
                record.state == UserSendState::Claimed
                    || (record.state == UserSendState::Queued
                        && record.handoff_session.is_none()
                        && !record.held_after_stop)
            })
            .map(|record| record.send_id.clone())
    }

    pub(crate) fn stop_idle_queue(
        &self,
        tab_id: &str,
        allowed: &HashSet<String>,
        admitted_at_press: impl Fn(&UserSendRecord) -> bool,
    ) -> Result<Option<IdleStopQueue>, String> {
        if allowed.is_empty() || !self.has_unsettled(tab_id) {
            return Ok(None);
        }
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let mut pending = loaded.index.records.iter().filter(|record| {
            record.state == UserSendState::Claimed
                || (record.state == UserSendState::Queued
                    && record.handoff_session.is_none()
                    && !record.held_after_stop)
        });
        let Some(record) = pending
            .next()
            .filter(|record| {
                record.state == UserSendState::Queued
                    && record.handoff_session.is_none()
                    && !record.queue_claimed
                    && !record.held_after_stop
                    && allowed.contains(&record.send_id)
            })
            .cloned()
        else {
            return Ok(None);
        };
        if record.is_person_message()
            && (record.requeued_after_stop
                || pending.next().is_some_and(|next| {
                    next.state == UserSendState::Queued
                        && !next.queue_claimed
                        && next.is_person_message()
                        && next.authority == record.authority
                        && admitted_at_press(next)
                }))
        {
            return Ok(Some(IdleStopQueue::Preserve));
        }
        let mut next = loaded.index.clone();
        next.records.retain(|item| item.send_id != record.send_id);
        retain_receipt(&mut next, &record, ReceiptState::Withdrawn);
        validate_index(&next, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        tab.unsettled
            .store(unsettled_count(&loaded.index), Ordering::Release);
        drop(data);
        self.cleanup_dismissed_payload(&record);
        self.emit_queue_change(tab_id);
        Ok(Some(IdleStopQueue::Withdrawn(record.send_id)))
    }

    fn eligible_withdrawn_requeue(
        &self,
        tab: &UserTab,
        index: &UserIndex,
        send_id: &str,
        expected_nonce: &str,
    ) -> WithdrawnRequeue {
        let Some(record) = index
            .records
            .iter()
            .find(|item| item.send_id == send_id && item.state == UserSendState::Uncertain)
            .cloned()
        else {
            return WithdrawnRequeue::NotRequeued;
        };
        if record.owner_epoch != self.epoch || record.authority.binding_nonce != expected_nonce {
            return WithdrawnRequeue::NotRequeued;
        }
        if index.dismissals.iter().any(|item| {
            item.send_id == record.send_id
                || record.client_token.as_deref() == Some(item.send.correlation_id.as_str())
        }) {
            return WithdrawnRequeue::NotRequeued;
        }
        if index
            .receipts
            .iter()
            .any(|receipt| receipt.send_id == send_id && receipt.state == ReceiptState::Delivered)
        {
            return WithdrawnRequeue::NotRequeued;
        }
        let person = record.is_person_message();
        if person && record.requeued_after_stop {
            return WithdrawnRequeue::NotRequeued;
        }
        let payload_suffix = if record.prepared_finalized {
            "prepared_final"
        } else {
            "prepared"
        };
        if !tab
            .payload_path(&record.send_id, payload_suffix)
            .is_ok_and(|path| path.is_file())
        {
            return WithdrawnRequeue::NotRequeued;
        }
        if person {
            WithdrawnRequeue::PersonNextTurn(record)
        } else {
            WithdrawnRequeue::HeldEnvelope(record)
        }
    }

    /// Read-only eligibility check: leaves the record `Uncertain` (invisible to drain) until the
    /// ledger transition succeeds.
    pub(crate) fn prepare_withdrawn_requeue(
        &self,
        tab_id: &str,
        send_id: &str,
        expected_nonce: &str,
    ) -> Result<WithdrawnRequeue, String> {
        if !self.has_unsettled(tab_id) {
            return Ok(WithdrawnRequeue::NotRequeued);
        }
        let tab = self.tab(tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(WithdrawnRequeue::NotRequeued);
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        Ok(self.eligible_withdrawn_requeue(&tab, &loaded.index, send_id, expected_nonce))
    }

    /// Commits a previously prepared withdrawn requeue to `Queued` on disk after the ledger has
    /// already transitioned. Re-checks dismissal, nonce, delivery receipt, and payload presence.
    pub(crate) fn commit_withdrawn_requeue(
        &self,
        tab_id: &str,
        send_id: &str,
        expected_nonce: &str,
    ) -> Result<WithdrawnRequeue, String> {
        if !self.has_unsettled(tab_id) {
            return Ok(WithdrawnRequeue::NotRequeued);
        }
        let tab = self.tab(tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(WithdrawnRequeue::NotRequeued);
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let eligibility =
            self.eligible_withdrawn_requeue(&tab, &loaded.index, send_id, expected_nonce);
        let person = match eligibility {
            WithdrawnRequeue::PersonNextTurn(_) => true,
            WithdrawnRequeue::HeldEnvelope(_) => false,
            WithdrawnRequeue::NotRequeued => return Ok(WithdrawnRequeue::NotRequeued),
        };
        let mut next = loaded.index.clone();
        let current = next
            .records
            .iter_mut()
            .find(|item| item.send_id == send_id)
            .ok_or("user record disappeared during requeue")?;
        current.state = UserSendState::Queued;
        current.handoff_session = None;
        current.queue_claimed = false;
        if person {
            current.requeued_after_stop = true;
            current.held_after_stop = false;
        } else {
            current.held_after_stop = !current.released_agent_stop();
        }
        let updated = current.clone();
        next.receipts.retain(|receipt| receipt.send_id != send_id);
        validate_index(&next, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        tab.unsettled
            .store(unsettled_count(&loaded.index), Ordering::Release);
        drop(data);
        self.emit_queue_change(tab_id);
        Ok(if person {
            WithdrawnRequeue::PersonNextTurn(updated)
        } else {
            WithdrawnRequeue::HeldEnvelope(updated)
        })
    }

    pub(crate) fn withdraw_held_after_stop(
        &self,
        tab_id: &str,
    ) -> Result<Vec<UserSendRecord>, String> {
        if !self.has_unsettled(tab_id) {
            return Ok(Vec::new());
        }
        let tab = self.tab(tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(Vec::new());
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let withdrawn = loaded
            .index
            .records
            .iter()
            .filter(|record| {
                record.state == UserSendState::Queued
                    && record.handoff_session.is_none()
                    && !record.queue_claimed
                    && record.held_after_stop
            })
            .cloned()
            .collect::<Vec<_>>();
        if withdrawn.is_empty() {
            return Ok(Vec::new());
        }
        let mut next = loaded.index.clone();
        for record in &withdrawn {
            next.records.retain(|item| item.send_id != record.send_id);
            retain_receipt(&mut next, record, ReceiptState::Withdrawn);
        }
        validate_index(&next, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        tab.unsettled
            .store(unsettled_count(&loaded.index), Ordering::Release);
        drop(data);
        for record in &withdrawn {
            self.cleanup_dismissed_payload(record);
        }
        self.emit_queue_change(tab_id);
        Ok(withdrawn)
    }

    pub(crate) fn record_stop_origin(
        &self,
        tab_id: &str,
        origin: crate::service::stop_execution::StopOrigin,
    ) -> Result<(), String> {
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let mut next = loaded.index.clone();
        for record in &mut next.records {
            if record.state != UserSendState::BodyLease {
                if origin == crate::service::stop_execution::StopOrigin::Person {
                    record.stop_hold = Some(StopHold::Person);
                } else if !record.held_after_stop && record.stop_hold != Some(StopHold::Person) {
                    record.stop_hold = Some(StopHold::Agent { released: false });
                }
            }
        }
        self.persist(&tab, &next)?;
        loaded.index = next;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn hold_queued_envelopes_on_stop(
        &self,
        tab_id: &str,
    ) -> Result<Vec<String>, String> {
        self.hold_queued_envelopes_on_stop_from(
            tab_id,
            crate::service::stop_execution::StopOrigin::Person,
        )
    }

    pub(crate) fn hold_queued_envelopes_on_stop_from(
        &self,
        tab_id: &str,
        origin: crate::service::stop_execution::StopOrigin,
    ) -> Result<Vec<String>, String> {
        if !self.has_unsettled(tab_id) {
            return Ok(Vec::new());
        }
        let tab = self.tab(tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(Vec::new());
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let mut next = loaded.index.clone();
        let mut held = Vec::new();
        for record in &mut next.records {
            if record.state == UserSendState::Queued
                && record.handoff_session.is_none()
                && !record.held_after_stop
                && (origin == crate::service::stop_execution::StopOrigin::Person
                    || record.stop_hold.is_some() && !record.released_agent_stop())
                && !record.is_person_message()
            {
                record.held_after_stop = true;
                held.push(record.send_id.clone());
            }
        }
        if held.is_empty() {
            return Ok(Vec::new());
        }
        validate_index(&next, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        drop(data);
        self.emit_queue_change(tab_id);
        Ok(held)
    }

    pub(crate) fn has_held_after_stop(&self, tab_id: &str) -> bool {
        self.queued(tab_id)
            .map(|records| records.iter().any(|record| record.held_after_stop))
            .unwrap_or(false)
    }

    pub(crate) fn stop_continuation(
        &self,
        tab_id: &str,
    ) -> Result<Option<StopContinuation>, String> {
        let tab = self.tab(tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        Ok(loaded.index.stop_continuation.clone())
    }

    pub(crate) fn notify_ready_stop_continuation(&self, tab_id: &str) {
        let Some(tab) = self.tabs.lock().get(tab_id).cloned() else {
            return;
        };
        // A queue read has loaded its continuation before checking readiness.
        // An unopened queue needs no event: its first read observes Ready directly.
        let has_continuation = tab
            .data
            .lock()
            .as_ref()
            .is_some_and(|loaded| loaded.index.stop_continuation.is_some());
        if has_continuation {
            self.emit_queue_change(tab_id);
        }
    }

    pub(crate) fn set_stop_continuation(
        &self,
        tab_id: &str,
        continuation: Option<StopContinuation>,
    ) -> Result<(), String> {
        let tab = self.tab(tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        if loaded.index.stop_continuation == continuation {
            return Ok(());
        }
        let mut next = loaded.index.clone();
        next.stop_continuation = continuation;
        validate_index(&next, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        drop(data);
        self.emit_queue_change(tab_id);
        Ok(())
    }

    pub(crate) fn release_held_after_stop(&self, tab_id: &str) -> Result<Vec<String>, String> {
        let tab = self.tab(tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(Vec::new());
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let mut next = loaded.index.clone();
        let mut released = Vec::new();
        for record in &mut next.records {
            if record.state == UserSendState::Queued && record.held_after_stop {
                record.held_after_stop = false;
                record.stop_hold = None;
                released.push(record.send_id.clone());
            }
        }
        let cleared_continuation = next.stop_continuation.take().is_some();
        if released.is_empty() && !cleared_continuation {
            return Ok(Vec::new());
        }
        validate_index(&next, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        drop(data);
        if !released.is_empty() {
            self.emit_queue_change(tab_id);
        }
        Ok(released)
    }

    fn discard_queued(
        &self,
        record: &UserSendRecord,
        receipt: ReceiptState,
    ) -> Result<bool, String> {
        let tab = self.tab(&record.authority.tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(false);
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        let Some(current) = loaded
            .index
            .records
            .iter()
            .find(|item| item.send_id == record.send_id)
        else {
            return Ok(false);
        };
        if current.authority != record.authority
            || current.state != UserSendState::Queued
            || current.handoff_session.is_some()
            || current.owner_epoch != record.owner_epoch
        {
            return Ok(false);
        }
        let mut next = loaded.index.clone();
        next.records.retain(|item| item.send_id != record.send_id);
        retain_receipt(&mut next, record, receipt);
        self.persist(&tab, &next)?;
        loaded.index = next;
        tab.unsettled
            .store(unsettled_count(&loaded.index), Ordering::Release);
        let cleanup = (|| {
            for suffix in ["original", "prepared", "prepared_final", "body"] {
                let path = tab.payload_path(&record.send_id, suffix)?;
                match fs::remove_file(path) {
                    Ok(()) => (),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                    Err(error) => return Err(io_error(error)),
                }
            }
            sync_directory(&tab.dir)
        })();
        if let Err(error) = cleanup {
            log::warn!(
                "[chat-send] expired user send {} payload cleanup failed: {error}",
                record.send_id
            );
        }
        Ok(true)
    }

    pub(crate) fn end_held_for_fresh_restart(
        &self,
        tab_id: &str,
        binding_nonce: Option<String>,
        possibly_written: &[String],
    ) -> Result<Vec<UserSendRecord>, String> {
        self.end_held(tab_id, possibly_written, None, |tab| {
            *tab.ended_launch_nonce.lock() = binding_nonce;
        })
    }

    pub(crate) fn end_held_before(
        &self,
        tab_id: &str,
        sequence: u64,
        possibly_written: &[String],
    ) -> Result<Vec<UserSendRecord>, String> {
        self.end_held(tab_id, possibly_written, Some(sequence), |_| ())
    }

    fn end_held(
        &self,
        tab_id: &str,
        possibly_written: &[String],
        before: Option<u64>,
        fence: impl FnOnce(&UserTab),
    ) -> Result<Vec<UserSendRecord>, String> {
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let mut next = loaded.index.clone();
        let ended = settle_fresh_launch(&mut next, possibly_written, before);
        self.persist(&tab, &next)?;
        loaded.index = next;
        fence(&tab);
        tab.unsettled
            .store(unsettled_count(&loaded.index), Ordering::Release);
        drop(data);
        for record in &ended {
            for suffix in ["original", "prepared", "prepared_final", "body"] {
                let path = tab.payload_path(&record.send_id, suffix)?;
                if let Err(error) = fs::remove_file(path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        log::warn!("[chat-send] fresh restart payload cleanup failed: {error}");
                    }
                }
            }
        }
        if let Err(error) = sync_directory(&tab.dir) {
            log::warn!("[chat-send] fresh restart payload cleanup sync failed: {error}");
        }
        Ok(ended)
    }

    pub(crate) fn carry_held_send(
        &self,
        record: &UserSendRecord,
        authority: UserSendAuthority,
    ) -> Result<Option<UserSendRecord>, String> {
        if !can_carry_held_send(record, &authority) {
            return Ok(None);
        }
        let tab = self.tab(&authority.tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        let mut next = loaded.index.clone();
        let Some(current) = next
            .records
            .iter_mut()
            .find(|item| item.send_id == record.send_id)
        else {
            return Ok(None);
        };
        if current.authority != record.authority
            || current.owner_epoch != record.owner_epoch
            || !can_carry_held_send(current, &authority)
        {
            return Ok(None);
        }
        if current.owner_epoch == self.epoch && current.authority == authority {
            return Ok(Some(current.clone()));
        }
        if current.owner_epoch != self.epoch {
            current.reservation = 0;
            current.direct_local_owner = false;
        }
        current.owner_epoch = self.epoch.clone();
        current.authority = authority;
        current.held_before_readiness = true;
        let carried = current.clone();
        self.persist(&tab, &next)?;
        loaded.index = next;
        Ok(Some(carried))
    }

    /// Text prepared for the source's input is prepared again when the target reads a terminal.
    pub(crate) fn carry_switched_send(
        &self,
        record: &UserSendRecord,
        authority: UserSendAuthority,
        typed_follow_up: Option<String>,
        pty_target: bool,
    ) -> Result<Option<UserSendRecord>, String> {
        let tab = self.tab(&authority.tab_id);
        if tab.revoked.load(Ordering::Acquire) || tab.failed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        let mut next = loaded.index.clone();
        let Some(current) = next
            .records
            .iter_mut()
            .find(|item| item.send_id == record.send_id)
        else {
            return Ok(None);
        };
        if current.state != UserSendState::Queued
            || current.handoff_session.is_some()
            || current.authority != record.authority
            || current.owner_epoch != self.epoch
            || current.queue_version() != record.queue_version()
        {
            return Ok(None);
        }
        let prepare_again = pty_target && current.body_digest.is_none() && current.edit.is_none();
        current.authority = authority;
        current.held_before_readiness = true;
        current.deferred_image_prep = prepare_again;
        current.typed_follow_up = typed_follow_up.filter(|_| !prepare_again);
        let carried = current.clone();
        validate_index(&next, &carried.authority.tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        Ok(Some(carried))
    }

    pub(crate) fn receipts(&self, tab_id: &str) -> Result<Vec<UserSendReceipt>, String> {
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        Ok(self.load(&tab, &mut data)?.index.receipts.clone())
    }

    pub fn complete(&self, record: &UserSendRecord) -> Result<bool, String> {
        self.complete_with_delivered(record, false)
    }

    /// Retires an uncertain handoff in one disk write, recording `Delivered` directly when live
    /// evidence already confirmed the send before completion.
    pub(crate) fn complete_with_delivered(
        &self,
        record: &UserSendRecord,
        delivered: bool,
    ) -> Result<bool, String> {
        let tab = self.tab(&record.authority.tab_id);
        if tab.revoked.load(Ordering::Acquire)
            || tab.failed.load(Ordering::Acquire)
            || record.owner_epoch != self.epoch
        {
            return Ok(false);
        }
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        let Some(current) = loaded
            .index
            .records
            .iter()
            .find(|item| item.send_id == record.send_id)
        else {
            return Ok(false);
        };
        if current.authority != record.authority || current.state != UserSendState::Uncertain {
            return Ok(false);
        }
        let mut next = loaded.index.clone();
        let receipt_state = if delivered {
            ReceiptState::Delivered
        } else {
            ReceiptState::Uncertain
        };
        retain_receipt(&mut next, record, receipt_state);
        if record.body_digest.is_some() {
            let leases = next
                .records
                .iter()
                .filter(|item| item.state == UserSendState::BodyLease)
                .count();
            if leases >= MAX_BODY_LEASES {
                return Err("prepared body lease capacity reached".into());
            }
            next.records
                .iter_mut()
                .find(|item| item.send_id == record.send_id)
                .ok_or("user send disappeared")?
                .state = UserSendState::BodyLease;
        } else {
            next.records.retain(|head| head.send_id != record.send_id);
        }
        self.persist(&tab, &next)?;
        loaded.index = next;
        tab.unsettled
            .store(unsettled_count(&loaded.index), Ordering::Release);
        if record.body_digest.is_none() {
            let cleanup = (|| {
                for suffix in ["original", record.prepared_suffix()] {
                    fs::remove_file(tab.payload_path(&record.send_id, suffix)?)
                        .map_err(io_error)?;
                }
                let alternate = if record.prepared_finalized {
                    "prepared"
                } else {
                    "prepared_final"
                };
                if let Err(error) = fs::remove_file(tab.payload_path(&record.send_id, alternate)?) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        return Err(io_error(error));
                    }
                }
                sync_directory(&tab.dir)
            })();
            if let Err(error) = cleanup {
                return Err(tab.fail_storage(error));
            }
        }
        Ok(true)
    }

    pub(crate) fn record_delivered(&self, tab_id: &str, send_ids: &[String]) -> Result<(), String> {
        if send_ids.is_empty() {
            return Ok(());
        }
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        if !loaded
            .index
            .receipts
            .iter()
            .any(|receipt| receipt.state == ReceiptState::Uncertain && send_ids.contains(&receipt.send_id))
        {
            return Ok(());
        }
        let mut next = loaded.index.clone();
        for receipt in &mut next.receipts {
            if receipt.state == ReceiptState::Uncertain && send_ids.contains(&receipt.send_id) {
                receipt.state = ReceiptState::Delivered;
                receipt.reason = None;
            }
        }
        self.persist(&tab, &next)?;
        loaded.index = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
