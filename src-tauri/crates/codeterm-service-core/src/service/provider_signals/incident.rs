use super::ServiceContext;
use crate::notification::dedupe::TabCondition;
use crate::service::message_gateway::{DeliveryClass, MessageBody, MessageOrigin, OutboundMessage};
use crate::service::messenger::MessageEnvelope;
use codeterm_provider_signals::ApiErrorKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum IncidentTransition {
    Enter,
    Recover,
    Unchanged,
}

pub(super) fn incident_transition(was_lost: bool, lost: bool) -> IncidentTransition {
    let result = match (was_lost, lost) {
        (false, true) => IncidentTransition::Enter,
        (true, false) => IncidentTransition::Recover,
        _ => IncidentTransition::Unchanged,
    };
    log::debug!("[provider-access] transition={result:?}");
    result
}

pub(crate) fn parent_target(
    role: bool,
    parent: Option<String>,
    owner: Option<String>,
    tab: &str,
) -> Option<String> {
    // A roleless child still belongs to the tab that spawned it; only role tabs fall back to the plan owner.
    let target = if role { parent.or(owner) } else { parent };
    target.filter(|target| target != tab)
}

pub(crate) fn plan_owner_target(
    svc: &ServiceContext,
    plan_id: Option<&str>,
) -> Result<Option<String>, crate::service::plan::PlanError> {
    let Some(plan_id) = plan_id else {
        return Ok(None);
    };
    match svc.plan_store.plan_identity_projection(plan_id) {
        Ok(plan) => Ok(plan.owner.tab_id),
        Err(crate::service::plan::PlanError::NotFound) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn incident(
    svc: &ServiceContext,
    tab_id: &str,
    session: &str,
    nonce: &str,
    transition: IncidentTransition,
    action_url: Option<&str>,
) {
    let context = {
        let mux = svc.mux.read();
        let Some(tab) = mux.get_tab(tab_id).filter(|tab| {
            tab.agent_session_id.as_deref() == Some(session)
                && tab.session_binding_nonce.as_deref() == Some(nonce)
        }) else {
            log::debug!("[provider-access] incident stale tab={tab_id}");
            return;
        };
        if (transition == IncidentTransition::Enter) != tab.provider_signals.access_lost() {
            log::debug!("[provider-access] superseded transition tab={tab_id}");
            return;
        }
        (
            tab.title.clone(),
            tab.role_profile.clone().unwrap_or_else(|| {
                tab.role
                    .map(|role| role.label().to_string())
                    .unwrap_or_else(|| "plain tab".into())
            }),
            tab.role.is_some(),
            tab.parent_tab_id.clone(),
            tab.task_binding
                .as_ref()
                .and_then(|binding| binding.plan_id.clone()),
            tab.agent_type.clone().unwrap_or_default(),
            super::super::provider_accounts::selected_account(tab).to_string(),
            tab.provider_signals.api_error,
        )
    };
    let (title, role, role_tab, parent, plan, provider, account, reason) = context;
    if transition != IncidentTransition::Enter {
        let resolved = {
            let mut store = svc.notif.lock();
            let mut resolved =
                store.resolve_tab_condition(tab_id, TabCondition::ProviderAccessLost);
            resolved.extend(store.resolve_tab_condition(tab_id, TabCondition::ProviderTurnError));
            resolved
        };
        svc.announce_resolved(&resolved);
        super::billing::resolved(svc, &provider, &account);
        log::debug!("[provider-access] recovered tab={tab_id}");
        return;
    }
    let machine = svc
        .bridge_sender_identity(tab_id)
        .map(|identity| identity.machine)
        .unwrap_or_default();
    let billing = reason == Some(ApiErrorKind::Billing);
    let identity =
        format!("Tab {title} ({tab_id}), role {role}, machine {machine}, provider {provider}");
    let (body, id) = if billing {
        let id = super::billing::announce(svc, tab_id, &provider, &account, action_url);
        (super::billing::parent_body(&identity, tab_id), id)
    } else {
        let body = format!("{identity}: provider access lost. Work is blocked. Run /login in that tab, or use the provider's token setup command (Claude: claude setup-token). The work owner can respawn on another provider.");
        let id = svc.log_system_notice(
            "Provider access lost".into(),
            Some(body.clone()),
            Some("error"),
        );
        (body, Some(id))
    };
    let retained = svc.mux.read().get_tab(tab_id).is_some_and(|tab| {
        tab.agent_session_id.as_deref() == Some(session)
            && tab.session_binding_nonce.as_deref() == Some(nonce)
            && tab.provider_signals.access_lost()
    });
    if !retained {
        log::debug!("[provider-access] recovered during notification tab={tab_id}");
        return;
    }
    let owner = match plan_owner_target(svc, plan.as_deref()) {
        Ok(owner) => owner,
        Err(error) => {
            log::warn!(
                "[provider-access] incident owner routing read failed tab={tab_id}: {error}"
            );
            return;
        }
    };
    let target = parent_target(role_tab, parent, owner, tab_id);
    log::debug!("[provider-access] incident tab={tab_id} target={target:?} level=action_needed");
    svc.events.publish_generic("provider-access-lost", serde_json::json!({"tab_id":tab_id,"provider":provider,"session_id":session,"notification_id":id,"target":target,"reason":reason.map(ApiErrorKind::as_str)}));
    // A parent stopped by the same refusal cannot act on it.
    let target = target.filter(|target| {
        !billing
            || svc.mux.read().get_tab(target).is_none_or(|parent| {
                parent.provider_signals.api_error != Some(ApiErrorKind::Billing)
            })
    });
    if let Some(target) = target {
        let heading = if billing {
            "provider billing refusal"
        } else {
            "provider access lost"
        };
        let key = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let svc = svc.clone();
        std::thread::spawn(move || {
            let result = svc.gateway.submit(
                &svc,
                OutboundMessage {
                    target,
                    body: MessageBody::Text {
                        body: format!("[{heading}] {body}"),
                    },
                    envelope: Some(MessageEnvelope::codeterm_reminder("provider-access-lost")),
                    class: DeliveryClass::SystemNotice,
                    origin: MessageOrigin::System,
                    idempotency_key: Some(format!("provider-access-lost:{key}")),
                },
            );
            log::debug!("[provider-access] parent route result={result:?}");
            if let Err(error) = result {
                log::warn!("[provider-access] parent route failed: {error:?}");
            }
        });
    }
}

pub(super) fn deliver_turn(
    svc: &ServiceContext,
    tab_id: &str,
    session: &str,
    nonce: &str,
    turn: &codeterm_provider_signals::ProviderTurnIncident,
) {
    if turn.automatic_recovery {
        return;
    }
    let context = {
        let mux = svc.mux.read();
        let Some(tab) = mux.get_tab(tab_id).filter(|tab| {
            tab.agent_session_id.as_deref() == Some(session)
                && tab.session_binding_nonce.as_deref() == Some(nonce)
        }) else {
            log::debug!("[provider-access] turn incident stale tab={tab_id}");
            return;
        };
        (
            tab.role.is_some(),
            tab.parent_tab_id.clone(),
            tab.task_binding
                .as_ref()
                .and_then(|binding| binding.plan_id.clone()),
        )
    };
    let (role_tab, parent, plan) = context;
    let task = turn.task.clone().unwrap_or_else(|| "none".into());
    let retry = turn
        .retry_after
        .map(|secs| secs.to_string())
        .unwrap_or_else(|| "none".into());
    let body = format!(
        "worker={} task={task} provider={} class={} retry_after={retry} turn_stopped={}",
        turn.worker,
        turn.provider,
        turn.class.as_str(),
        turn.turn_stopped,
    );
    let id = svc.log_system_notice(
        "Provider turn error".into(),
        Some(body.clone()),
        Some("error"),
    );
    let retained = svc.mux.read().get_tab(tab_id).is_some_and(|tab| {
        tab.agent_session_id.as_deref() == Some(session)
            && tab.session_binding_nonce.as_deref() == Some(nonce)
    });
    if !retained {
        log::debug!("[provider-access] turn incident rebound tab={tab_id}");
        return;
    }
    let owner = match plan_owner_target(svc, plan.as_deref()) {
        Ok(owner) => owner,
        Err(error) => {
            log::warn!(
                "[provider-access] turn incident owner routing read failed tab={tab_id}: {error}"
            );
            return;
        }
    };
    let target = parent_target(role_tab, parent, owner, tab_id);
    svc.events.publish_generic(
        "provider-turn-error",
        serde_json::json!({
            "worker": turn.worker,
            "task": turn.task,
            "provider": turn.provider,
            "class": turn.class.as_str(),
            "retry_after": turn.retry_after,
            "turn_stopped": turn.turn_stopped,
            "notification_id": id,
            "target": target,
        }),
    );
    let Some(target) = target else {
        return;
    };
    let key = turn.idempotency_key.clone();
    let svc = svc.clone();
    std::thread::spawn(move || {
        let result = svc.gateway.submit(
            &svc,
            OutboundMessage {
                target,
                body: MessageBody::Text {
                    body: format!("[provider turn error] {body}"),
                },
                envelope: Some(MessageEnvelope::codeterm_reminder("provider-turn-error")),
                class: DeliveryClass::SystemNotice,
                origin: MessageOrigin::System,
                idempotency_key: Some(key),
            },
        );
        log::debug!("[provider-access] turn incident route result={result:?}");
        if let Err(error) = result {
            log::warn!("[provider-access] turn incident route failed: {error:?}");
        }
    });
}
