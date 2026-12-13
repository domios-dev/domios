use super::{
    engine::{self, Session},
    model::RuntimeFailure,
    process::Process,
};
use crate::{
    multiplexer::types::{
        PendingDeliveryChannel, PendingDeliveryProvenance, PendingDeliveryRecord,
        PendingDeliveryState, Tab,
    },
    service::ServiceContext,
};
use codeterm_plugin::agent_runtime::RuntimeContext;
use std::sync::Arc;

fn claimable(record: &PendingDeliveryRecord) -> bool {
    record.state() == PendingDeliveryState::Pending && record.attempt_provenance().is_none()
}

pub(super) async fn finish_launch(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    exact_resume: bool,
) -> Result<(), RuntimeFailure> {
    if retire_owner_only_general(svc, session).await || exact_resume {
        return Ok(());
    }
    submit(svc, session, process).await
}

async fn retire_owner_only_general(svc: &ServiceContext, session: &Session) -> bool {
    let context = session.context.lock().clone();
    let pending = {
        let mux = svc.mux.read();
        let Some(tab) = mux
            .get_tab(&context.tab_id)
            .filter(|tab| tab.protected && crate::service::general_agent::is_general_agent(tab))
        else {
            return false;
        };
        tab.pending_delivery.clone()
    };
    if !super::login::session_requires_direct_local_owner(svc, session) {
        return false;
    }
    if let Some(record) = pending {
        let owner = svc.clone();
        let provider = session.provider.clone();
        let retired = tokio::task::spawn_blocking(move || {
            retire_general_reminder(&owner, &context, &provider, record)
        })
        .await;
        match retired {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => log::debug!("General startup reminder retirement: {reason}"),
            Err(reason) => log::debug!("General startup reminder retirement task: {reason}"),
        }
    }
    true
}

fn owns_general_binding(tab: &Tab, context: &RuntimeContext, provider: &str) -> bool {
    tab.protected
        && crate::service::general_agent::is_general_agent(tab)
        && tab.agent_type.as_deref() == Some(provider)
        && tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
        && tab.reported_session_binding_nonce == tab.session_binding_nonce
        && context.thread_id.is_some()
        && tab.agent_session_id == context.thread_id
}

fn retire_general_reminder(
    svc: &ServiceContext,
    context: &RuntimeContext,
    provider: &str,
    record: PendingDeliveryRecord,
) -> Result<(), String> {
    let Some(send_id) = record
        .send_id()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok_and(|id| id.get_version_num() == 4))
    else {
        return Ok(());
    };
    if record.channel != PendingDeliveryChannel::InteractiveInput
        || record.provenance != PendingDeliveryProvenance::InteractiveInput
        || !claimable(&record)
    {
        return Ok(());
    }
    let payload = svc
        .pending_delivery_payloads
        .resolve(&record)
        .map_err(|error| error.to_string())?;
    if payload != ServiceContext::general_startup_reminder()
        || svc
            .pending_delivery_payloads
            .user_sends
            .records(&context.tab_id)?
            .iter()
            .any(|send| send.send_id == send_id)
    {
        return Ok(());
    }
    {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(&context.tab_id).filter(|tab| {
            owns_general_binding(tab, context, provider)
                && tab.pending_delivery.as_ref() == Some(&record)
        }) else {
            return Ok(());
        };
        if svc.chat_send_ledger.status(send_id).is_some() {
            return Ok(());
        }
        tab.pending_delivery = None;
    }
    let saved = crate::service::session_persist::write_session_snapshot(svc, &svc.mux).and_then(
        |outcome| match outcome {
            crate::session::store::SaveOutcome::Saved => Ok(()),
            crate::session::store::SaveOutcome::RefusedReduction(_) => {
                Err("General reminder retirement snapshot was refused".into())
            }
        },
    );
    if let Err(reason) = saved {
        if let Some(tab) = svc.mux.write().get_tab_mut(&context.tab_id).filter(|tab| {
            owns_general_binding(tab, context, provider) && tab.pending_delivery.is_none()
        }) {
            tab.pending_delivery = Some(record);
        }
        return Err(reason);
    }
    let snapshot = svc.mux.read().snapshot();
    if snapshot.tabs.values().any(|tab| {
        tab.pending_delivery
            .as_ref()
            .is_some_and(|pending| pending.record_id() == record.record_id())
    }) {
        return Ok(());
    }
    let live_keys = crate::service::pending_delivery_payloads::live_payload_keys(&snapshot);
    svc.pending_delivery_payloads
        .free_terminal_pair(
            &mut Some(record),
            "general_bootstrap_owner_only",
            &live_keys,
        )
        .map_err(|error| error.to_string())
}

pub(super) async fn submit(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
) -> Result<(), RuntimeFailure> {
    let context = session.context.lock().clone();
    let pending = svc
        .mux
        .read()
        .get_tab(&context.tab_id)
        .and_then(|tab| tab.pending_delivery.clone());
    let Some(pending) = pending else {
        return Ok(());
    };
    if !claimable(&pending) {
        return Ok(());
    }
    let send_id = pending
        .send_id()
        .ok_or_else(|| {
            RuntimeFailure::Refused("Initial runtime input has no bound send ID".into())
        })?
        .to_string();
    let owner = svc.clone();
    let tab = context.tab_id.clone();
    let record = pending.clone();
    let id = send_id.clone();
    let payload = tokio::task::spawn_blocking(move || {
        let payload = owner
            .pending_delivery_payloads
            .resolve(&record)
            .map_err(|reason| reason.to_string())?;
        owner
            .chat_send_ledger
            .start_runtime_claim(&tab, &payload, &id)?;
        {
            let mut mux = owner.mux.write();
            let target = mux
                .get_tab_mut(&tab)
                .ok_or("Initial runtime tab unavailable")?;
            if target.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str()) {
                return Err("Initial runtime binding changed".into());
            }
            let pending = target
                .pending_delivery
                .as_mut()
                .filter(|pending| {
                    pending.record_id() == record.record_id()
                        && pending.send_id() == Some(id.as_str())
                        && claimable(pending)
                })
                .ok_or("Initial runtime claim changed")?;
            pending
                .begin_attempt(crate::service::launch_delivery::next_attempt())
                .map_err(|_| "Initial runtime claim already in flight")?;
            pending.mark_unconfirmed();
        }
        let outcome = crate::service::session_persist::write_session_snapshot(&owner, &owner.mux)?;
        if !matches!(outcome, crate::session::store::SaveOutcome::Saved) {
            return Err("Initial runtime claim persistence refused".into());
        }
        Ok::<_, String>(payload)
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?
    .map_err(RuntimeFailure::HookFailed)?;
    engine::validate_binding(svc, session)?;
    let status = svc
        .chat_send_ledger
        .status(&send_id)
        .ok_or(RuntimeFailure::Superseded)?;
    svc.ui.emit(
        "chat-send-status",
        serde_json::to_value(status).unwrap_or_default(),
    );
    let binding = session.context.lock().clone();
    svc.run_watcher
        .arm_runtime(&binding.tab_id, &binding.binding_nonce);
    let result = svc
        .gateway
        .submit_runtime_loaded_turn(
            svc,
            session,
            process,
            &send_id,
            crate::service::messenger::AgentInput::Launch(
                crate::service::messenger::LaunchBootstrap::new(payload),
            ),
        )
        .await;
    if let Some(failure) = super::model_unavailable::take_launch_failure() {
        return Err(failure);
    }
    readiness_after_submit(result)
}

fn readiness_after_submit(
    result: Result<(), crate::service::delivery_error::DeliveryError>,
) -> Result<(), RuntimeFailure> {
    result
        .or_else(|reason| {
            reason.into_surfaced(crate::service::delivery_error::SendOrigin::Programmatic)
        })
        .map_err(|reason| RuntimeFailure::Refused(reason.ledger_message()))
}

#[cfg(test)]
mod tests;
