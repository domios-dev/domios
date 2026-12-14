//! A new person's chat starts with the access mode of their own agent settings.
//!
//! Such a chat is opened without a mode. The first mode the agent reports becomes the chat's own
//! and is sent from then on, so settings changed later cannot widen a chat that already runs.

use crate::multiplexer::types::{AgentAccess, RestorableLaunchParameters, Tab};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeSettings, OWN_SETTINGS_MODE};

const FULL_ACCESS: &str = "full-access";
const ASKS: &str = "approval-required";

/// Whether a fresh chat with this agent leaves the mode to the person's own settings.
pub(crate) fn offered(svc: &ServiceContext, provider: &str) -> bool {
    crate::config::access_origin::from_agent_settings(&svc.agent_pad_data_dir)
        && svc
            .agent_registry
            .with_provider(provider, |provider| {
                provider.agent_runtime().is_some_and(|runtime| {
                    runtime
                        .runtime_modes
                        .iter()
                        .any(|mode| mode.id == OWN_SETTINGS_MODE)
                })
            })
            .unwrap_or(false)
}

/// Marks a chat that was just opened. One that already has a mode keeps it.
pub(crate) fn begin(tab: &mut Tab, provider: &str) {
    let launch = &mut tab.restorable_launch;
    let marked = launch
        .agent_access
        .as_ref()
        .is_some_and(|access| access.provider_id == provider);
    if marked || launch.structured_runtime_mode.is_some() || tab.neighbor_authority.is_some() {
        return;
    }
    launch.agent_access = Some(AgentAccess {
        provider_id: provider.to_owned(),
        mode: None,
        additional_directories: Vec::new(),
        network_access: None,
    });
    launch.permission_bypass_requested = false;
    tab.auto_approve = false;
}

/// A used chat that gets a fresh conversation is no new first start: without a known mode it asks.
pub(super) fn end_first_start(tab: &mut Tab) {
    if tab.agent_session_id.as_deref().is_none_or(str::is_empty) {
        return;
    }
    let launch = &mut tab.restorable_launch;
    let Some(access) = launch
        .agent_access
        .as_mut()
        .filter(|access| access.mode.is_none())
    else {
        return;
    };
    access.mode = Some(ASKS.to_owned());
    if let Some(options) = launch.runtime_launch_options.as_mut() {
        options.mode = ASKS.to_owned();
    }
    tab.agent_runtime_config
        .get_or_insert_with(|| serde_json::json!({}))["mode"] = ASKS.into();
}

pub(crate) fn applies(tab: &Tab, provider: &str) -> bool {
    access_of(&tab.restorable_launch, provider).is_some()
}

/// The mode this launch sends, and whether that is Full access; `None` for every other chat.
pub(super) fn launch_mode(
    launch: &RestorableLaunchParameters,
    provider: &str,
) -> Option<(String, bool)> {
    let access = access_of(launch, provider)?;
    let mode = access.mode.as_deref().unwrap_or(OWN_SETTINGS_MODE);
    Some((mode.to_owned(), mode == FULL_ACCESS))
}

/// The sandbox details the person's settings gave this chat, once the agent has reported them.
pub(super) fn reported<'a>(
    launch: &'a RestorableLaunchParameters,
    provider: &str,
) -> Option<&'a AgentAccess> {
    access_of(launch, provider).filter(|access| access.mode.is_some())
}

fn access_of<'a>(
    launch: &'a RestorableLaunchParameters,
    provider: &str,
) -> Option<&'a AgentAccess> {
    launch
        .agent_access
        .as_ref()
        .filter(|access| access.provider_id == provider)
}

/// Keeps the first mode the agent reports as the chat's own.
pub(super) fn settle(
    svc: &ServiceContext,
    provider: &str,
    context: &RuntimeContext,
    settings: &RuntimeSettings,
) {
    let settled = svc
        .mux
        .write()
        .get_tab_mut(&context.tab_id)
        .filter(|tab| tab.session_binding_nonce.as_deref() == Some(&context.binding_nonce))
        .is_some_and(|tab| settle_tab(tab, provider, settings));
    if !settled {
        return;
    }
    if let Err(error) = crate::service::session_persist::persist_session_after_mutation(
        svc,
        crate::service::session_persist::SessionPersistUrgency::Prompt,
    ) {
        log::warn!(
            "[own-access] tab={} mode not saved yet: {error}",
            context.tab_id
        );
    }
}

fn settle_tab(tab: &mut Tab, provider: &str, settings: &RuntimeSettings) -> bool {
    let Some(mode) = settings
        .mode
        .as_deref()
        .filter(|mode| *mode != OWN_SETTINGS_MODE)
    else {
        return false;
    };
    let launch = &mut tab.restorable_launch;
    let Some(access) = launch
        .agent_access
        .as_mut()
        .filter(|access| access.provider_id == provider && access.mode.is_none())
    else {
        return false;
    };
    access.mode = Some(mode.to_owned());
    access
        .additional_directories
        .clone_from(&settings.additional_directories);
    access.network_access = settings.network_access;
    launch.permission_bypass_requested = mode == FULL_ACCESS;
    if let Some(options) = launch.runtime_launch_options.as_mut() {
        options.mode = mode.to_owned();
    }
    tab.auto_approve = mode == FULL_ACCESS;
    tab.agent_runtime_config
        .get_or_insert_with(|| serde_json::json!({}))["mode"] = mode.into();
    true
}

#[cfg(test)]
mod tests;
