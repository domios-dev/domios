//! One owner notice for a billing refusal, however many tabs it stops.

use crate::notification::dedupe::{ConditionTransition, TabCondition, MACHINE_SCOPE};
use crate::service::ServiceContext;
use codeterm_notification_core::contract::NotificationAction;

fn condition(provider: &str, account: &str) -> String {
    format!("provider-billing:{provider}:{account}")
}

pub(super) fn parent_body(identity: &str, tab_id: &str) -> String {
    format!("{identity}: the provider refused the turn because of a billing problem, not a sign-in problem. Work is blocked until the owner resolves it; nothing is resent automatically. Afterwards continue the tab with domios send --tab {tab_id} \"continue\", or respawn the work on another provider.")
}

/// Announces the refusal once per provider account. `None` when it is already announced.
pub(super) fn announce(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &str,
    account: &str,
    action_url: Option<&str>,
) -> Option<String> {
    let transition = svc
        .notif
        .lock()
        .observe_condition_present(MACHINE_SCOPE, &condition(provider, account));
    if transition == ConditionTransition::AlreadyAnnounced {
        return None;
    }
    let name = svc
        .agent_registry
        .with_provider(provider, |provider| provider.display_name().to_string())
        .unwrap_or_else(|| provider.to_string());
    let link = action_url.filter(|url| url.starts_with("https://") && url.len() <= 2048);
    let step = match link {
        Some(url) => format!("Check the payment at {url}"),
        None => "Check the payment with the provider".into(),
    };
    let mut actions = Vec::new();
    if let Some(url) = link {
        actions.push(NotificationAction::Url {
            label: "Open billing".into(),
            value: url.into(),
        });
    }
    actions.push(NotificationAction::Answer {
        label: "Try again".into(),
    });
    let (id, _) = svc.create_notification_actions_reported(
        format!("{name} stopped: billing problem"),
        Some(format!("{name} refused to work because of a billing problem. {step}, then try again here or press Retry in any other stopped chat.")),
        Some("error"),
        crate::notification::store::Ask::about(TabCondition::ProviderAccessLost, Some(actions)),
        Some(true),
        crate::service::notification::NotificationOrigin::local_tab(tab_id.to_string()),
        crate::service::notification::PushIntent {
            level: Some(crate::notification::push::NotifyLevel::ActionNeeded),
            event_key: Some(uuid::Uuid::new_v4().to_string()),
        },
        None,
    );
    Some(id)
}

/// One tab of the account works again: the cause is gone for all of them.
pub(super) fn resolved(svc: &ServiceContext, provider: &str, account: &str) {
    let condition = condition(provider, account);
    if !svc
        .notif
        .lock()
        .observe_condition_absent(MACHINE_SCOPE, &condition)
    {
        return;
    }
    let tabs: Vec<String> = svc
        .mux
        .read()
        .tabs
        .values()
        .filter(|tab| {
            tab.agent_type.as_deref() == Some(provider)
                && crate::service::provider_accounts::selected_account(tab) == account
        })
        .map(|tab| tab.id.clone())
        .collect();
    let resolved: Vec<String> = {
        let mut store = svc.notif.lock();
        tabs.iter()
            .flat_map(|tab| store.resolve_tab_condition(tab, TabCondition::ProviderAccessLost))
            .collect()
    };
    svc.announce_resolved(&resolved);
}
