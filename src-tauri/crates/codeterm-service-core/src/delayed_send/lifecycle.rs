use super::*;

pub(crate) async fn deliver_claimed(svc: &ServiceState, msg: DelayedMessage) -> Result<(), String> {
    let service = svc.clone();
    let preparing = msg.clone();
    if !tokio::task::spawn_blocking(move || prepare(&service, &preparing))
        .await
        .map_err(|error| error.to_string())??
    {
        return Ok(());
    }
    let last_tick_send_sequence = latest_ledger_sequence(svc, &msg.tab_id);
    let result = delivery::deliver(svc, &msg).await;
    let service = svc.clone();
    tokio::task::spawn_blocking(move || settle(&service, msg, last_tick_send_sequence, result))
        .await
        .map_err(|error| error.to_string())?
}

fn prepare(svc: &ServiceState, msg: &DelayedMessage) -> Result<bool, String> {
    let queue = svc.ext::<DelayedSendQueue>();
    let claim = DelayedClaim::for_message(&msg);
    if crate::crash::is_shutting_down() && queue.release_waiting_claim(&claim)? {
        return Ok(false);
    }
    if !target_tab_exists(svc, &msg.tab_id) {
        let error = format!("recipient tab {} no longer exists", msg.tab_id);
        if msg.recurrence.is_some() {
            svc.ext::<crate::delayed_send::DelayedSendQueue>()
                .stop_recurring_for_missing_target(&msg.id)?;
        } else {
            svc.ext::<crate::delayed_send::DelayedSendQueue>()
                .mark_failed(&msg.id, error.clone())?;
        }
        return Err(error);
    }
    Ok(true)
}

fn settle(
    svc: &ServiceState,
    msg: DelayedMessage,
    last_tick_send_sequence: u64,
    result: Result<delivery::DeliveryAttempt, String>,
) -> Result<(), String> {
    let queue = svc.ext::<DelayedSendQueue>();
    let claim = DelayedClaim::for_message(&msg);
    let tab_id = msg.tab_id.clone();
    match result {
        Ok(delivery::DeliveryAttempt::Deferred) => {
            queue.release_waiting_claim(&claim)?;
            Ok(())
        }
        Ok(delivery::DeliveryAttempt::Submitted(
            crate::service::messenger::Delivery::Unconfirmed { .. },
        )) => {
            queue.unconfirm_claim(&claim, "Delivery not confirmed".into())?;
            Ok(())
        }
        Ok(delivery::DeliveryAttempt::Submitted(
            crate::service::messenger::Delivery::Pending { .. },
        )) => Ok(()),
        Ok(_) => {
            queue.finish_claimed_tick(&claim, now_ms(), None, Some(last_tick_send_sequence))?;
            Ok(())
        }
        Err(e) => {
            if crate::crash::is_shutting_down() && queue.release_waiting_claim(&claim)? {
                return Ok(());
            }
            if !matches!(queue.claim_phase(&claim), Some(ClaimPhase::Waiting)) {
                queue.unconfirm_claim(&claim, format!("Delivery not confirmed: {e}"))?;
                return Err(e);
            }
            if msg.recurrence.is_some() && !target_tab_exists(svc, &tab_id) {
                svc.ext::<crate::delayed_send::DelayedSendQueue>()
                    .stop_recurring_for_missing_target(&msg.id)?;
                log::warn!(
                    "[delayed_send] stopped recurring series id={} tab={}: target tab no longer exists",
                    msg.id,
                    tab_id
                );
            } else {
                svc.ext::<crate::delayed_send::DelayedSendQueue>()
                    .finish_tick_at_sequence(
                        &msg.id,
                        now_ms(),
                        Some(e.clone()),
                        false,
                        Some(last_tick_send_sequence),
                    )?;
            }
            Err(e)
        }
    }
}
