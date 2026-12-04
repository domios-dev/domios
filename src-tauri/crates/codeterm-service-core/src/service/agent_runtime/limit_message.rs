use codeterm_plugin::agent_runtime::{AgentRuntimeCapability, RuntimeContext};
use serde_json::Value;

pub fn attach(context: &mut RuntimeContext, capability: &AgentRuntimeCapability) {
    let profile = context
        .provider_settings
        .get("launchProfile")
        .and_then(Value::as_str);
    let contract = profile
        .and_then(|id| capability.launch_profiles.as_ref()?.get(id))
        .and_then(|profile| profile.limit_message.as_ref())
        .and_then(|contract| serde_json::to_value(contract).ok());
    if let Some(settings) = context.provider_settings.as_object_mut() {
        settings.remove("limitMessage");
        if let Some(contract) = contract {
            settings.insert("limitMessage".into(), contract);
        }
    }
}
