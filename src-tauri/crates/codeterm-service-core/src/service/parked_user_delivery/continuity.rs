use super::*;
use crate::service::chat_send_transaction::{
    status_from_durable_receipt, status_from_source_claim, ChatSendState, ChatSendStatus,
    SendRowClaim,
};
use std::collections::{HashMap, HashSet};

pub(super) enum HeldSendEnd {
    /// Every held send ends, and so does one still being admitted under this launch nonce.
    Launch(Option<String>),
    /// Only sends accepted before this ledger sequence end.
    QueuedBefore(u64),
}

impl super::super::ServiceContext {
    pub fn end_held_user_sends_for_fresh_restart(&self, tab_id: &str) -> Result<(), String> {
        let binding_nonce = self.mux.read().get_tab(tab_id).and_then(|tab| {
            tab.session_binding_nonce.clone().or_else(|| {
                tab.prior_session_binding_nonces
                    .last()
                    .map(|prior| prior.nonce.clone())
            })
        });
        self.end_held_user_sends(tab_id, HeldSendEnd::Launch(binding_nonce))
    }

    pub(super) fn end_held_user_sends(&self, tab_id: &str, end: HeldSendEnd) -> Result<(), String> {
        let store = &self.pending_delivery_payloads.user_sends;
        let possibly_written = store
            .records(tab_id)?
            .into_iter()
            .filter(|record| {
                self.chat_send_ledger
                    .user_payload_may_have_been_written(&record.send_id)
            })
            .map(|record| record.send_id)
            .collect::<Vec<_>>();
        let ended = match end {
            HeldSendEnd::Launch(nonce) => {
                store.end_held_for_fresh_restart(tab_id, nonce, &possibly_written)?
            }
            HeldSendEnd::QueuedBefore(sequence) => {
                store.end_held_before(tab_id, sequence, &possibly_written)?
            }
        };
        for record in ended {
            log::debug!(
                "[chat-send] ended launch settled held send tab={tab_id} send_id={}",
                record.send_id
            );
            self.chat_send_ledger.restore_user_record(&record);
            if let Some(status) = self
                .chat_send_ledger
                .expire_owned_before_write(&record.send_id, "launch_ended_before_write")
            {
                self.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(&status).unwrap_or_default(),
                );
            }
        }
        Ok(())
    }

    pub(crate) fn restore_durable_user_statuses(&self, tab_id: &str) -> Result<(), String> {
        self.bind_user_send_owner();
        let store = &self.pending_delivery_payloads.user_sends;
        for receipt in store.receipts(tab_id)? {
            self.chat_send_ledger.restore_user_receipt(&receipt);
        }
        for claim in store.source_claims(tab_id)? {
            self.chat_send_ledger.restore_source_claim(&claim);
        }
        for record in store.records(tab_id)? {
            self.chat_send_ledger.restore_user_record(&record);
            if record.state == UserSendState::Queued
                && !record.is_person_message()
                && self
                    .chat_send_ledger
                    .status(&record.send_id)
                    .is_some_and(|status| status.system_send.is_none())
            {
                if let Ok(content) = store.prepared(&record) {
                    let bounded = truncate_utf8_bytes(&content, 64 * 1024);
                    let sent_at_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                    self.chat_send_ledger
                        .attach_system_send(&record.send_id, bounded, sent_at_ms);
                }
            }
        }
        self.project_provider_limit(tab_id)?;
        Ok(())
    }

    pub fn public_delivery_receipt(
        &self,
        tab_id: &str,
        delivery: crate::service::messenger::Delivery,
    ) -> crate::service::messenger::Delivery {
        use crate::service::messenger::Delivery;
        match delivery {
            Delivery::Pending { delivery_id } if self.chat_send_ledger.status(&delivery_id).is_none() => Delivery::Pending {
                delivery_id: crate::service::pending_delivery_payloads::agent_deliveries::agent_delivery_send_id(tab_id, &delivery_id),
            },
            other => other,
        }
    }

    pub fn inspect_retained_send(&self, send_id: &str) -> Result<Option<ChatSendStatus>, String> {
        if crate::service::cloud_machines::CloudWakeQueue::is_cloud_wake_send_id(send_id) {
            return Ok(self.cloud_machines().inspect_held_send(send_id));
        }
        let Some(retained) = self.chat_send_ledger.status(send_id) else {
            return self
                .pending_delivery_payloads
                .agent_deliveries
                .inspect(send_id);
        };
        let statuses = self.reconcile_user_send_statuses(&retained.tab_id)?;
        Ok(Some(
            statuses
                .into_iter()
                .find(|status| status.send_id == send_id)
                .unwrap_or(retained),
        ))
    }

    pub fn reconcile_user_send_statuses(
        &self,
        tab_id: &str,
    ) -> Result<Vec<ChatSendStatus>, String> {
        self.restore_durable_user_statuses(tab_id)?;
        self.reconcile_chat_send_evidence(tab_id);
        let mut statuses = self.chat_send_ledger.reconcile(tab_id);
        let claims = statuses
            .iter()
            .filter_map(SendRowClaim::from_status)
            .collect::<Vec<_>>();
        let store = &self.pending_delivery_payloads.user_sends;
        store.record_source_claims(tab_id, &claims)?;
        let delivered = statuses
            .iter()
            .filter(|status| status.state == ChatSendState::Sent)
            .map(|status| status.send_id.clone())
            .collect::<Vec<_>>();
        store.record_delivered(tab_id, &delivered)?;
        // Global ledger pruning (256 sends across all tabs) can evict this tab's settled sends
        // even while per-tab durable receipts and source claims still prove their outcome.
        let present: HashSet<String> = statuses
            .iter()
            .map(|status| status.send_id.clone())
            .collect();
        let (ledger_id, retained_from) = self.chat_send_ledger.retention_window();
        let mut claims_by_send: HashMap<String, SendRowClaim> = store
            .source_claims(tab_id)?
            .into_iter()
            .filter(|claim| !present.contains(&claim.send_id))
            .map(|claim| (claim.send_id.clone(), claim))
            .collect();
        let mut added = false;
        for receipt in store.receipts(tab_id)? {
            if present.contains(&receipt.send_id) {
                continue;
            }
            let matched_row = claims_by_send
                .remove(&receipt.send_id)
                .map(|claim| claim.matched_row);
            statuses.push(status_from_durable_receipt(
                &receipt,
                matched_row,
                &ledger_id,
                retained_from,
            ));
            added = true;
        }
        for claim in claims_by_send.into_values() {
            statuses.push(status_from_source_claim(&claim, &ledger_id, retained_from));
            added = true;
        }
        if added {
            statuses.sort_by_key(|status| status.sequence);
        }
        self.wake_parked_user_send(tab_id);
        Ok(statuses)
    }

    pub(super) fn held_user_identity_is_unresolved(&self, record: &UserSendRecord) -> bool {
        record.authority.observed_session_id.is_some()
            && self
                .mux
                .read()
                .get_tab(&record.authority.tab_id)
                .is_some_and(|tab| {
                    tab.agent_type.is_none()
                        || (tab.agent_type.as_deref()
                            == Some(record.authority.provider_id.as_str())
                            && tab.agent_session_id.is_none())
                })
    }

    pub(super) fn carry_held_user_send(
        &self,
        record: &UserSendRecord,
    ) -> Result<Option<UserSendRecord>, String> {
        if self
            .chat_send_ledger
            .user_payload_may_have_been_written(&record.send_id)
        {
            return Ok(None);
        }
        let Ok(authority) = self.user_send_authority(&record.authority.tab_id) else {
            return Ok(None);
        };
        let carried = self
            .pending_delivery_payloads
            .user_sends
            .carry_held_send(record, authority)?;
        if let Some(carried) = &carried {
            if carried.authority == record.authority
                && carried.owner_epoch == record.owner_epoch
                && carried.held_before_readiness == record.held_before_readiness
            {
                return Ok(Some(carried.clone()));
            }
            if carried.authority != record.authority {
                self.chat_send_ledger
                    .take_user_submit_claim(&record.send_id);
            }
            if !self.chat_send_ledger.rebind_queued_user_authority(
                &record.send_id,
                &record.authority,
                &carried.authority,
            ) {
                return Err("carried user authority has no matching held ledger admission".into());
            }
            log::debug!(
                "[chat-send] carried held send tab={} send_id={} pty={:?}",
                carried.authority.tab_id,
                carried.send_id,
                carried.authority.pty_id
            );
        }
        Ok(carried)
    }
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}
