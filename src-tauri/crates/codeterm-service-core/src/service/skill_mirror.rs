pub use codeterm_prompts::skill_mirror::*;

/// Mirror owned skills into the shared `~/.agents/skills` root plus every
/// registered provider's declared `skill_mirror_dir()`.
pub fn mirror_skills_for_registry(registry: &crate::agent::registry::AgentRegistry) {
    let dirs = registry
        .all_provider_arcs()
        .into_iter()
        .filter_map(|provider| provider.skill_mirror_dir());
    codeterm_prompts::skill_mirror::mirror_skills_to_providers(dirs);
}
