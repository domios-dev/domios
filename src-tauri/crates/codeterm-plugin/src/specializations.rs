//! Read-only harness specializations contributed by installed plugins.

use std::sync::Arc;

use crate::capability::CapabilityRegistry;

pub use crate::js_runtime::manifest::{
    PluginSpecializationDescriptor, PluginSpecializationManifest, VerifiedPluginVerb,
    MAX_PLUGIN_SPECIALIZATIONS,
};

pub const SPECIALIZATIONS_CONTRIBUTION_KIND: &str = "specializations";

pub type SpecializationRegistry = CapabilityRegistry<Vec<PluginSpecializationDescriptor>>;
pub type SpecializationRegistryHandle = Arc<SpecializationRegistry>;

pub fn register_plugin_specializations(
    registry: &SpecializationRegistry,
    plugin_id: &str,
    descriptors: &[PluginSpecializationDescriptor],
    agent_commands_granted: bool,
) {
    if descriptors.is_empty() {
        return;
    }
    let stamped: Vec<_> = descriptors
        .iter()
        .cloned()
        .map(|mut descriptor| {
            descriptor.agent_commands_granted = agent_commands_granted;
            descriptor
        })
        .collect();
    registry.register(plugin_id.to_string(), Arc::new(stamped));
}

pub fn resolve_plugin_specialization(
    registry: &SpecializationRegistry,
    plugin_id: &str,
    harness: &str,
    profile_id: &str,
) -> Option<PluginSpecializationDescriptor> {
    let entries = registry.get(plugin_id)?;
    entries
        .iter()
        .find(|descriptor| {
            descriptor.plugin_id == plugin_id
                && descriptor.profile.harness == harness
                && descriptor.profile.id == profile_id
        })
        .cloned()
}

pub fn list_plugin_specializations(
    registry: &SpecializationRegistry,
) -> Vec<PluginSpecializationDescriptor> {
    let mut out = Vec::new();
    for entries in registry.active() {
        out.extend(entries.iter().cloned());
    }
    out.sort_by(|left, right| {
        left.plugin_id
            .cmp(&right.plugin_id)
            .then(left.profile.harness.cmp(&right.profile.harness))
            .then(left.profile.id.cmp(&right.profile.id))
    });
    out
}
