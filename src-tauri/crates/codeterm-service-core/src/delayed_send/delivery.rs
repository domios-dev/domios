use super::{ClaimPhase, DelayedClaim, DelayedMessage, DelayedSendQueue};
use crate::multiplexer::types::{Tab, TabBacking};
use crate::service::messenger::Delivery;
use crate::service::ServiceState;
use codeterm_types::pty::BootStage;
use std::time::Duration;

fn recipient_ready(tab: &Tab, live_pty: Option<&str>) -> bool {
    if matches!(&tab.backing, TabBacking::ChatBackend { .. }) {
        // The gateway starts lazy chat runtimes; waiting here would prevent that start.
        true
    } else if tab.agent_type.is_some() {
        tab.boot_stage == Some(BootStage::AgentReady)
    } else {
        tab.pty_id
            .as_deref()
            .is_some_and(|pty| live_pty == Some(pty))
    }
}

pub(super) enum DeliveryAttempt {
    Submitted(Delivery),
    Skipped,
    Deferred,
}

pub(super) async fn deliver(
    svc: &ServiceState,
    msg: &DelayedMessage,
) -> Result<DeliveryAttempt, String> {
    let ready = {
        let service = svc.clone();
        let tab_id = msg.tab_id.clone();
        match tokio::task::spawn_blocking(move || {
            if crate::crash::is_shutting_down() {
                return Ok(false);
            }
            service.ensure_tab_pty_for_send(&tab_id)?;
            let deadline = std::time::Instant::now() + Duration::from_secs(120);
            let ready = crate::service::boot_wait::wait_until(deadline, || {
                if crate::crash::is_shutting_down() {
                    return true;
                }
                let live_pty = service.resolve_pty_id(&tab_id).ok();
                service
                    .mux
                    .read()
                    .get_tab(&tab_id)
                    .is_some_and(|tab| recipient_ready(tab, live_pty.as_deref()))
            });
            if ready {
                Ok(!crate::crash::is_shutting_down())
            } else {
                Err(
                    "recipient did not reach its ready stage before the delivery deadline"
                        .to_string(),
                )
            }
        })
        .await
        {
            Ok(result) => result,
            Err(error) => Err(format!("delayed readiness task failed: {error}")),
        }
    };
    if !ready? {
        return Ok(DeliveryAttempt::Deferred);
    }

    let claim = DelayedClaim::for_message(msg);
    let tracked = svc.ext::<DelayedSendQueue>().claim_phase(&claim).is_some();
    let mut envelope = super::reminder_envelope(msg);
    if tracked {
        envelope.delivery_observer =
            Some(crate::service::messenger::DeliveryWriteObserver::Delayed {
                claim: claim.clone(),
            });
    }
    let svc_for_deliver = svc.clone();
    let tab_id = msg.tab_id.clone();
    let body = svc
        .plan_store
        .prepend_heartbeat_for_orchestrator_tab(&tab_id, &msg.text)
        .map_err(|error| error.to_string())?;
    let body = svc
        .plan_store
        .prepend_worker_charter_for_tab(&tab_id, &body)
        .map_err(|error| error.to_string())?;
    let deliver_tab_id = tab_id.clone();
    let message_id = msg.id.clone();
    tokio::task::spawn_blocking(move || {
        if crate::service::agent_runtime::capacity_retry::skip_retry(
            &svc_for_deliver,
            &deliver_tab_id,
            &message_id,
        ) {
            return Ok(DeliveryAttempt::Skipped);
        }
        if crate::crash::is_shutting_down() {
            return Ok(DeliveryAttempt::Deferred);
        }
        if tracked {
            svc_for_deliver
                .ext::<DelayedSendQueue>()
                .set_claim_phase(&claim, ClaimPhase::Admitting)?;
        }
        // A turn starting after this check may harmlessly receive an extra continue like user input.
        svc_for_deliver
            .gateway_deliver(
                &deliver_tab_id,
                envelope,
                &body,
                crate::service::message_gateway::DeliveryClass::AgentTraffic,
            )
            .map(DeliveryAttempt::Submitted)
    })
    .await
    .map_err(|e| format!("delayed delivery task failed: {e}"))
    .and_then(|res| res)
}

#[cfg(test)]
mod tests;
