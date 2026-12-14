use super::StopCause;
use crate::notification::dedupe::TabCondition;
use crate::notification::store::Ask;
use crate::service::message_gateway::{DeliveryClass, MessageBody, MessageOrigin, OutboundMessage};
use crate::service::messenger::MessageEnvelope;
use crate::service::ServiceContext;
use codeterm_notification_core::contract::NotificationAction;
use codeterm_provider_signals::ApiErrorKind;
use codeterm_types::agent::AgentRole;

pub(super) fn stopped(svc: &ServiceContext, tab_id: &str, nonce: &str, cause: StopCause) {
    let title = svc.mux.read().get_tab(tab_id).map(|tab| tab.title.clone());
    let reason = cause.reason();
    publish(
        svc,
        tab_id,
        nonce,
        &format!("The agent stopped: {reason}."),
        "automatic-recovery-stopped",
        &format!("{} stopped", title.unwrap_or_else(|| "Agent".into())),
        Some(format!("domios send --tab {tab_id} \"continue\"")),
        Some(Personal {
            body: format!("The agent stopped: {reason}. {}", cause.next_step()),
            ask: Ask::about(
                TabCondition::ProviderTurnError,
                Some(vec![NotificationAction::Answer {
                    label: "Retry".into(),
                }]),
            ),
        }),
    );
}

/// The tab finished a turn: its stop notice is over, also when it was announced before a restart.
pub(super) fn settled(svc: &ServiceContext, tab_id: &str) {
    let resolved = {
        let mut store = svc.notif.lock();
        // Resolving writes the store, so an ordinary turn end only reads it.
        if !store.list(false).iter().any(|notice| {
            !notice.resolved
                && notice.condition == Some(TabCondition::ProviderTurnError)
                && notice.tab_id.as_deref() == Some(tab_id)
        }) {
            return;
        }
        store.resolve_tab_condition(tab_id, TabCondition::ProviderTurnError)
    };
    svc.announce_resolved(&resolved);
}

/// The notice for the person who owns the tab; agents get the identified event instead.
struct Personal {
    body: String,
    ask: Ask,
}

pub(in crate::service::agent_runtime) fn model_unavailable(
    svc: &ServiceContext,
    tab_id: &str,
    nonce: &str,
    reason: &str,
) {
    publish(
        svc,
        tab_id,
        nonce,
        reason,
        "model_unavailable",
        "Agent model unavailable",
        None,
        Some(Personal {
            body: reason.into(),
            ask: Ask::default(),
        }),
    );
}

pub(in crate::service::agent_runtime) fn authority_blocked(
    svc: &ServiceContext,
    tab_id: &str,
    nonce: &str,
) {
    publish(
        svc,
        tab_id,
        nonce,
        "Account access is currently blocked pending verified billing or entitlement authority",
        "auth-authority-blocked",
        "Account access blocked",
        None,
        None,
    );
}

#[allow(clippy::too_many_arguments)]
fn publish(
    svc: &ServiceContext,
    tab_id: &str,
    nonce: &str,
    reason: &str,
    event: &'static str,
    title: &str,
    recovery: Option<String>,
    personal: Option<Personal>,
) {
    let context = {
        let mux = svc.mux.read();
        let Some(tab) = mux
            .get_tab(tab_id)
            .filter(|tab| tab.session_binding_nonce.as_deref() == Some(nonce))
        else {
            return;
        };
        (
            tab.role,
            tab.parent_tab_id.clone(),
            tab.task_binding.clone(),
            tab.provider_signals.api_error == Some(ApiErrorKind::Billing),
        )
    };
    let (role, parent, binding, billing) = context;
    let task = binding
        .as_ref()
        .and_then(|binding| binding.task_id.as_deref())
        .unwrap_or("none");
    let attempt = binding
        .as_ref()
        .and_then(|binding| binding.attempt_id.as_deref())
        .unwrap_or("none");
    let body = format!("Tab {tab_id}, task {task}, attempt {attempt}: {reason}");
    svc.events.publish_generic(
        event,
        serde_json::json!({
            "tab_id":tab_id,"task_id":task,"attempt_id":attempt,"reason":reason,
            "parent_tab_id":parent,"recovery":recovery
        }),
    );
    // The billing notice already covers this stop for every tab of the account.
    if billing {
        return;
    }
    if let Some(parent) = parent
        .clone()
        .filter(|parent| role == Some(AgentRole::Worker) && parent != tab_id)
    {
        let svc = svc.clone();
        std::thread::spawn(move || {
            let result = svc.gateway.submit(
                &svc,
                OutboundMessage {
                    target: parent,
                    body: MessageBody::Text { body },
                    envelope: Some(MessageEnvelope::codeterm_reminder(event)),
                    class: DeliveryClass::SystemNotice,
                    origin: MessageOrigin::System,
                    idempotency_key: Some(format!("{event}:{}", uuid::Uuid::new_v4())),
                },
            );
            if let Err(error) = result {
                log::warn!("[capacity-retry] parent notice failed: {error:?}");
            }
        });
    } else if let Some(personal) = personal.filter(|_| parent.is_none()) {
        svc.create_notification_actions_reported(
            title.into(),
            Some(personal.body),
            Some("error"),
            personal.ask,
            None,
            crate::service::notification::NotificationOrigin::local_tab(tab_id.to_string()),
            crate::service::notification::PushIntent {
                level: Some(crate::notification::push::NotifyLevel::Failure),
                event_key: Some(uuid::Uuid::new_v4().to_string()),
            },
            None,
        );
    }
}
