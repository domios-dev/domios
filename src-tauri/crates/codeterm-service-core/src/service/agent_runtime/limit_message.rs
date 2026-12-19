use codeterm_plugin::agent_runtime::{AgentRuntimeCapability, RuntimeContext};
use serde_json::Value;

/// Hands a launch profile's declared agent behaviour to its plugin hooks.
pub fn attach(context: &mut RuntimeContext, capability: &AgentRuntimeCapability) {
    let profile = context
        .provider_settings
        .get("launchProfile")
        .and_then(Value::as_str)
        .and_then(|id| capability.launch_profiles.as_ref()?.get(id));
    let declared = [
        (
            "limitMessage",
            profile
                .and_then(|profile| profile.limit_message.as_ref())
                .and_then(|contract| serde_json::to_value(contract).ok()),
        ),
        (
            "midTurnPrompt",
            profile
                .and_then(|profile| profile.mid_turn_prompt.as_ref())
                .and_then(|contract| serde_json::to_value(contract).ok()),
        ),
    ];
    if let Some(settings) = context.provider_settings.as_object_mut() {
        for (key, contract) in declared {
            settings.remove(key);
            if let Some(contract) = contract {
                settings.insert(key.into(), contract);
            }
        }
    }
}
