use super::*;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) enum ClaimPhase {
    Waiting,
    Admitting,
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
            if matches!(
                message.state,
                DelayedMessageState::Unconfirmed | DelayedMessageState::Failed
            ) {
                message.id = format!("dmsg-{}", uuid::Uuid::new_v4().simple());
                message.admission_incarnation = Some(uuid::Uuid::new_v4().to_string());
                message.created_at_ms = now_ms();
            }
            message.state = DelayedMessageState::Sending;
            message.error = None;
            let claimed = message.clone();
            inner.claims.remove(id);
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
    ) -> Result<(), String> {
        {
            let mut inner = self.inner.lock();
            if !inner.messages.iter().any(|message| {
                message.state == DelayedMessageState::Sending
                    && DelayedClaim::for_message(message) == *claim
            }) {
                return Err("Delayed message claim is no longer active".into());
            }
            inner.claims.insert(
                claim.message_id.clone(),
                ClaimProgress {
                    claim: claim.clone(),
                    phase,
                },
            );
        }
        self.persist()
    }

    pub(super) fn adopt_pending(&self, claim: &DelayedClaim) {
        {
            let mut inner = self.inner.lock();
            let Some(message) = inner
                .messages
                .iter_mut()
                .find(|message| DelayedClaim::for_message(message) == *claim)
            else {
                return;
            };
            message.state = DelayedMessageState::Sending;
            message.error = None;
        }
    }

    pub(super) fn release_waiting_claim(&self, claim: &DelayedClaim) -> Result<bool, String> {
        {
            let mut inner = self.inner.lock();
            if !matches!(inner.claims.get(&claim.message_id), Some(progress) if &progress.claim == claim && matches!(progress.phase, ClaimPhase::Waiting))
            {
                return Ok(false);
            }
            let Some(message) = inner.messages.iter_mut().find(|message| {
                matches!(
                    message.state,
                    DelayedMessageState::Sending
                        | DelayedMessageState::Unconfirmed
                        | DelayedMessageState::Queued
                ) && DelayedClaim::for_message(message) == *claim
            }) else {
                return Ok(false);
            };
            message.error = message.recurrence.as_ref().and_then(|rule| {
                recurrence::validate(
                    rule,
                    message
                        .series_start_at_ms
                        .unwrap_or(message.scheduled_at_ms),
                )
                .err()
            });
            message.state = if message.error.is_some() {
                DelayedMessageState::Failed
            } else {
                DelayedMessageState::Queued
            };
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
                matches!(
                    message.state,
                    DelayedMessageState::Sending
                        | DelayedMessageState::Unconfirmed
                        | DelayedMessageState::Queued
                ) && DelayedClaim::for_message(message) == *claim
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

pub(crate) fn mark_runtime_claim(
    svc: &crate::service::ServiceContext,
    observer: Option<&crate::service::messenger::DeliveryWriteObserver>,
    phase: ClaimPhase,
) -> Result<(), String> {
    if let Some(claim) = observer_claim(observer) {
        svc.ext::<DelayedSendQueue>()
            .set_claim_phase(claim, phase)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
