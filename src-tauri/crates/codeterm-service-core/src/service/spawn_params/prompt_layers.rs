use super::SpawnAgentParams;
use crate::service::orchestrator::{compose_runtime_system_prompt, ChatBackendPromptLayers};

pub(super) fn for_params(params: &SpawnAgentParams) -> ChatBackendPromptLayers {
    if let Some(layers) = &params.chatbackend_prompt_layers {
        return layers.clone();
    }
    let mut host = params.clone();
    host.system_prompt = None;
    ChatBackendPromptLayers {
        host_system_prompt: compose_runtime_system_prompt(&mut host),
        custom_prompt: params.system_prompt.clone(),
    }
}
