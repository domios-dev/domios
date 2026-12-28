use super::*;

impl DelayedSendQueue {
    pub fn finish_tick(
        &self,
        id: &str,
        now_ms: u64,
        error: Option<String>,
        skipped: bool,
    ) -> Result<Option<DelayedMessage>, String> {
        self.finish_tick_at_sequence(id, now_ms, error, skipped, None)
    }

    pub fn finish_tick_at_sequence(
        &self,
        id: &str,
        now_ms: u64,
        error: Option<String>,
        skipped: bool,
        last_tick_send_sequence: Option<u64>,
    ) -> Result<Option<DelayedMessage>, String> {
        self.finish_owned_tick(id, now_ms, error, skipped, last_tick_send_sequence, None)
    }

    pub(crate) fn finish_claimed_tick(
        &self,
        claim: &DelayedClaim,
        now_ms: u64,
        error: Option<String>,
        sequence: Option<u64>,
    ) -> Result<Option<DelayedMessage>, String> {
        self.finish_owned_tick(
            &claim.message_id,
            now_ms,
            error,
            false,
            sequence,
            Some(claim),
        )
    }

    fn finish_owned_tick(
        &self,
        id: &str,
        now_ms: u64,
        error: Option<String>,
        skipped: bool,
        last_tick_send_sequence: Option<u64>,
        expected: Option<&DelayedClaim>,
    ) -> Result<Option<DelayedMessage>, String> {
        let updated = {
            let mut inner = self.inner.lock();
            let Some(index) = inner.messages.iter().position(|msg| msg.id == id) else {
                return Ok(None);
            };
            if expected.is_some_and(|claim| {
                !matches!(
                    inner.messages[index].state,
                    DelayedMessageState::Sending | DelayedMessageState::Unconfirmed
                ) || DelayedClaim::for_message(&inner.messages[index]) != *claim
            }) {
                return Ok(None);
            }
            inner.claims.remove(id);
            if inner.messages[index]
                .recurrence
                .as_ref()
                .is_some_and(|rule| {
                    recurrence::validate(
                        rule,
                        inner.messages[index]
                            .series_start_at_ms
                            .unwrap_or(inner.messages[index].scheduled_at_ms),
                    )
                    .is_err()
                })
            {
                inner.messages[index].recurrence = None;
            }
            if inner.messages[index].recurrence.is_none() {
                if error.is_none() {
                    inner.messages.remove(index);
                    None
                } else {
                    let msg = &mut inner.messages[index];
                    msg.state = DelayedMessageState::Failed;
                    msg.error = error;
                    Some(msg.clone())
                }
            } else {
                let rule = inner.messages[index]
                    .recurrence
                    .clone()
                    .ok_or_else(|| "Recurring message lost its recurrence rule".to_string())?;
                let msg = &mut inner.messages[index];
                let start = msg.series_start_at_ms.unwrap_or(msg.scheduled_at_ms);
                let next = recurrence::after_tick(
                    start,
                    &rule,
                    msg.tick_index,
                    now_ms,
                    skipped || error.is_some(),
                );
                if let Some(next_at) = next.scheduled_at_ms {
                    msg.scheduled_at_ms = next_at;
                    msg.tick_index = next.tick_index;
                    msg.skipped_ticks = msg.skipped_ticks.saturating_add(next.skipped_ticks);
                    if let Some(sequence) = last_tick_send_sequence {
                        msg.last_tick_send_sequence = sequence;
                    }
                    msg.state = DelayedMessageState::Queued;
                    msg.error = error.clone();
                    if let Some(error) = error.as_deref() {
                        msg.last_tick_unconfirmed = error.contains("submit_unconfirmed");
                    } else {
                        msg.last_tick_unconfirmed = false;
                    }
                    Some(msg.clone())
                } else {
                    inner.messages.remove(index);
                    None
                }
            }
        };
        self.persist()?;
        Ok(updated)
    }
}

pub(crate) fn complete_claim_written(
    svc: &crate::service::ServiceContext,
    tab_id: &str,
    claim: &DelayedClaim,
) {
    match svc.ext::<DelayedSendQueue>().finish_claimed_tick(
        claim,
        now_ms(),
        None,
        Some(latest_ledger_sequence(svc, tab_id)),
    ) {
        Ok(_) => emit_changed(svc, tab_id),
        Err(error) => log::warn!(
            "[delayed_send] written claim settlement retained {}: {error}",
            claim.message_id
        ),
    }
}

pub(crate) fn complete_claim_outcome(
    svc: &crate::service::ServiceContext,
    tab_id: &str,
    claim: &DelayedClaim,
    uncertain: bool,
    error: Option<String>,
) -> Result<(), String> {
    let queue = svc.ext::<DelayedSendQueue>();
    if uncertain {
        queue.unconfirm_claim(
            claim,
            error.unwrap_or_else(|| "Delivery not confirmed".into()),
        )?;
    } else {
        queue.finish_claimed_tick(
            claim,
            now_ms(),
            Some(error.unwrap_or_else(|| "Delivery refused before write".into())),
            None,
        )?;
    }
    emit_changed(svc, tab_id);
    Ok(())
}
