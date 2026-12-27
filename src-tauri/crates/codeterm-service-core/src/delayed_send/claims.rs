use super::*;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) enum ClaimPhase {
    Waiting,
    Gateway,
    RuntimeWaiting,
    RuntimeOwned { send_id: String },
    NativeOwned { delivery_id: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct ClaimProgress {
    pub claim: DelayedClaim,
    pub phase: ClaimPhase,
}

impl DelayedSendQueue {
    pub fn claim_due(&self, now: u64) -> Result<Vec<DelayedMessage>, String> {
        let due = {
            let mut inner = self.inner.lock();
            let mut due = Vec::new();
            for message in &mut inner.messages {
                if !system_entries::is_system_entry_id(&message.id)
                    && message.state == DelayedMessageState::Queued
                    && message.scheduled_at_ms <= now
                {
                    message.state = DelayedMessageState::Sending;
                    message.error = None;
                    due.push(message.clone());
                }
            }
            for message in &due {
                inner
                    .claims
                    .entry(message.id.clone())
                    .or_insert(ClaimProgress {
                        claim: DelayedClaim::for_message(message),
                        phase: ClaimPhase::Waiting,
                    });
            }
            due
        };
        if !due.is_empty() {
            self.persist()?;
        }
        Ok(due)
    }

    pub fn claim_now(&self, id: &str) -> Result<DelayedMessage, String> {
        system_entries::refuse_system_mutation(id)?;
        let claimed = {
            let mut inner = self.inner.lock();
            let message = inner
                .messages
                .iter_mut()
                .find(|message| message.id == id)
                .ok_or("Delayed message not found")?;
            if message.state == DelayedMessageState::Sending {
                return Err("Message is currently sending".into());
            }
            if message.state == DelayedMessageState::Unconfirmed {
                message.id = format!("dmsg-{}", uuid::Uuid::new_v4().simple());
                message.created_at_ms = now_ms();
            }
            message.state = DelayedMessageState::Sending;
            message.error = None;
            let claimed = message.clone();
            inner.claims.insert(
                claimed.id.clone(),
                ClaimProgress {
                    claim: DelayedClaim::for_message(&claimed),
                    phase: ClaimPhase::Waiting,
                },
            );
            claimed
        };
        self.persist()?;
        Ok(claimed)
    }

    pub(super) fn claim_phase(&self, claim: &DelayedClaim) -> Option<ClaimPhase> {
        self.inner
            .lock()
            .claims
            .get(&claim.message_id)
            .filter(|progress| &progress.claim == claim)
            .map(|progress| progress.phase.clone())
    }

    pub(super) fn set_claim_phase(
        &self,
        claim: &DelayedClaim,
        phase: ClaimPhase,
    ) -> Result<Option<String>, String> {
        let owned = {
            let mut inner = self.inner.lock();
            if !inner.messages.iter().any(|message| {
                message.state == DelayedMessageState::Sending
                    && DelayedClaim::for_message(message) == *claim
            }) {
                return Err("Delayed message claim is no longer active".into());
            }
            let prior = inner
                .claims
                .get(&claim.message_id)
                .filter(|progress| &progress.claim == claim);
            if let Some(ClaimProgress {
                phase: ClaimPhase::RuntimeOwned { send_id },
                ..
            }) = prior
            {
                if matches!(&phase, ClaimPhase::RuntimeOwned { send_id: next } if next != send_id) {
                    return Err(
                        "submit_unconfirmed: delayed message already has a runtime owner".into(),
                    );
                }
                Some(send_id.clone())
            } else if let Some(ClaimProgress {
                phase: ClaimPhase::NativeOwned { delivery_id },
                ..
            }) = prior
            {
                if !matches!(&phase, ClaimPhase::NativeOwned { delivery_id: next } if next == delivery_id)
                {
                    return Err(
                        "submit_unconfirmed: delayed message already has a terminal queue owner"
                            .into(),
                    );
                }
                None
            } else {
                inner.claims.insert(
                    claim.message_id.clone(),
                    ClaimProgress {
                        claim: claim.clone(),
                        phase,
                    },
                );
                None
            }
        };
        self.persist()?;
        Ok(owned)
    }

    pub(super) fn release_waiting_claim(&self, claim: &DelayedClaim) -> Result<bool, String> {
        {
            let mut inner = self.inner.lock();
            if !matches!(inner.claims.get(&claim.message_id), Some(progress) if &progress.claim == claim && matches!(progress.phase, ClaimPhase::Waiting | ClaimPhase::RuntimeWaiting))
            {
                return Ok(false);
            }
            let Some(message) = inner.messages.iter_mut().find(|message| {
                message.state == DelayedMessageState::Sending
                    && DelayedClaim::for_message(message) == *claim
            }) else {
                return Ok(false);
            };
            message.state = DelayedMessageState::Queued;
            message.error = None;
            inner.claims.remove(&claim.message_id);
        }
        self.persist()?;
        Ok(true)
    }

    pub(super) fn unconfirm_claim(
        &self,
        claim: &DelayedClaim,
        reason: String,
    ) -> Result<(), String> {
        {
            let mut inner = self.inner.lock();
            let Some(message) = inner.messages.iter_mut().find(|message| {
                message.state == DelayedMessageState::Sending
                    && DelayedClaim::for_message(message) == *claim
            }) else {
                return Ok(());
            };
            message.state = DelayedMessageState::Unconfirmed;
            message.error = Some(reason);
            message.last_tick_unconfirmed = true;
        }
        self.persist()
    }
}

fn observer_claim(
    observer: Option<&crate::service::messenger::DeliveryWriteObserver>,
) -> Option<&DelayedClaim> {
    match observer {
        Some(crate::service::messenger::DeliveryWriteObserver::Delayed { claim }) => Some(claim),
        _ => None,
    }
}

pub(crate) fn runtime_before_wake(
    svc: &crate::service::ServiceContext,
    observer: Option<&crate::service::messenger::DeliveryWriteObserver>,
) -> Result<Option<String>, String> {
    match observer_claim(observer) {
        Some(claim) => svc
            .ext::<DelayedSendQueue>()
            .set_claim_phase(claim, ClaimPhase::RuntimeWaiting),
        None => Ok(None),
    }
}

pub(crate) fn runtime_before_admission(
    svc: &crate::service::ServiceContext,
    observer: Option<&crate::service::messenger::DeliveryWriteObserver>,
) -> Result<(), String> {
    if let Some(claim) = observer_claim(observer) {
        svc.ext::<DelayedSendQueue>()
            .set_claim_phase(claim, ClaimPhase::Gateway)?;
    }
    Ok(())
}

pub(crate) fn runtime_admitted(
    svc: &crate::service::ServiceContext,
    observer: Option<&crate::service::messenger::DeliveryWriteObserver>,
    send_id: &str,
) -> Result<(), String> {
    if let Some(claim) = observer_claim(observer) {
        svc.ext::<DelayedSendQueue>().set_claim_phase(
            claim,
            ClaimPhase::RuntimeOwned {
                send_id: send_id.into(),
            },
        )?;
    }
    Ok(())
}

pub(super) fn recover_runtime_claims(svc: &ServiceState) -> Result<(), String> {
    use crate::service::chat_send_transaction::ChatSendState;
    let queue = svc.ext::<DelayedSendQueue>();
    let recovered: Vec<_> = {
        let mut inner = queue.inner.lock();
        std::mem::take(&mut inner.recovered_owned)
            .into_iter()
            .filter_map(|id| {
                let message = inner
                    .messages
                    .iter()
                    .find(|message| message.id == id)?
                    .clone();
                Some((message, inner.claims.get(&id)?.phase.clone()))
            })
            .collect()
    };
    for (message, phase) in recovered {
        let claim = DelayedClaim::for_message(&message);
        if let ClaimPhase::NativeOwned { delivery_id } = phase {
            use crate::service::pending_delivery_payloads::agent_deliveries::{
                AgentDeliveryReceiptStatus, AgentDeliveryState,
            };
            let store = &svc.pending_delivery_payloads.agent_deliveries;
            let pending = store
                .records(&message.tab_id)
                .ok()
                .and_then(|records| records.into_iter().find(|record| record.id == delivery_id));
            if pending.is_some_and(|record| {
                record.state == AgentDeliveryState::Pending && record.terminal_failure.is_none()
            }) {
                svc.wake_agent_deliveries_on_state_change(&message.tab_id);
            } else {
                let delivered =
                    store
                        .pending_receipts(&message.tab_id)
                        .ok()
                        .is_some_and(|receipts| {
                            receipts.iter().any(|receipt| {
                                receipt.id == delivery_id
                                    && receipt.status == Some(AgentDeliveryReceiptStatus::Delivered)
                            })
                        });
                if delivered {
                    queue.finish_claimed_tick(&claim, now_ms(), None, None)?;
                } else {
                    queue.unconfirm_claim(&claim, "Delivery not confirmed after restart".into())?;
                }
            }
            emit_changed(svc, &message.tab_id);
            continue;
        }
        let ClaimPhase::RuntimeOwned { send_id } = phase else {
            continue;
        };
        let status = svc
            .restore_durable_user_statuses(&message.tab_id)
            .ok()
            .and_then(|_| svc.chat_send_ledger.status(&send_id));
        match status.map(|status| (status.state, status.error)) {
            Some((ChatSendState::Pending, _)) => svc.wake_user_owner(
                &message.tab_id,
                crate::service::parked_user_delivery::UserWake::Readiness,
            ),
            Some((ChatSendState::Sent, _)) => {
                queue.finish_claimed_tick(&claim, now_ms(), None, None)?;
            }
            Some((ChatSendState::Failed, reason)) => {
                queue.finish_claimed_tick(
                    &claim,
                    now_ms(),
                    Some(reason.unwrap_or_else(|| "Runtime refused delivery before write".into())),
                    None,
                )?;
            }
            _ => queue.unconfirm_claim(&claim, "Delivery not confirmed after restart".into())?,
        }
        emit_changed(svc, &message.tab_id);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
