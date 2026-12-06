use crate::agent::provider::{ProviderDescriptor, ProviderTransport};
use crate::service::spawn_params::launch_profile::validate_registry_launch_profile;

fn has_managed_lifecycle(provider: &ProviderDescriptor) -> bool {
    provider.transport == ProviderTransport::Pty || provider.agent_runtime.is_some()
}

#[cfg(test)]
fn validate_descriptor(
    provider: &ProviderDescriptor,
    launch_profile: Option<&str>,
    installed: impl FnOnce(&str, &codeterm_plugin::agent_runtime::RuntimeLaunchProfile) -> bool,
) -> Result<(), String> {
    if !has_managed_lifecycle(provider) {
        return Err(format!(
            "general_agent_provider_ineligible: provider {} lacks a managed agent lifecycle",
            provider.id
        ));
    }
    crate::service::spawn_params::launch_profile::validate(
        &provider.id,
        provider.agent_runtime.as_ref(),
        launch_profile,
        installed,
    )
    .map_err(|error| error.to_string())
}

pub fn validate_general_agent_provider(
    registry: &crate::agent::registry::AgentRegistry,
    provider_id: &str,
    launch_profile: Option<&str>,
) -> Result<(), String> {
    match registry.with_provider(provider_id, |provider| {
        has_managed_lifecycle(&provider.describe())
    }) {
        Some(true) => validate_registry_launch_profile(registry, provider_id, launch_profile)
            .map_err(|error| error.to_string()),
        Some(false) => Err(format!(
            "general_agent_provider_ineligible: provider {provider_id} lacks a managed agent lifecycle"
        )),
        None => Err(format!("Unknown provider: {provider_id}")),
    }
}

#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
#[cfg(test)]
mod tests;
