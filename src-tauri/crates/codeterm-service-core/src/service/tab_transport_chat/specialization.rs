use codeterm_plugin::agent_commands::AgentCommandRegistry;
use codeterm_plugin::specializations::{
    list_plugin_specializations, resolve_plugin_specialization, PluginSpecializationDescriptor,
    SpecializationRegistry, VerifiedPluginVerb,
};
use codeterm_team_package::specialization::{
    is_specialization_id, parse_specialization_source, SpecializationContextConfig,
    SpecializationPromptMode, SpecializationSource, SpecializationToolsConfig,
};
use codeterm_types::team::role_registration::RoleSpecializationBinding;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::service::team_roles::TeamRoleStore;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIdentity {
    pub tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSpecialization {
    pub id: String,
    pub harness: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_mode: Option<SpecializationPromptMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<SpecializationContextConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<SpecializationToolsConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugin_verbs: Vec<VerifiedPluginVerb>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RequestedSpecialization {
    profile: String,
    #[serde(default)]
    source: Option<String>,
}

fn structured_error(code: &'static str, message: impl Into<String>) -> String {
    json!({
        "code": code,
        "delivery": "blocked",
        "transport": "chat_backend",
        "message": message.into(),
    })
    .to_string()
}

fn parse_explicit_plugin_preset(preset: &str) -> Option<(&str, &str)> {
    let rest = preset.strip_prefix("plugin:")?;
    let (plugin_id, profile_id) = rest.split_once(':')?;
    if plugin_id.is_empty() || profile_id.is_empty() {
        return None;
    }
    Some((plugin_id, profile_id))
}

fn verify_plugin_descriptor(
    descriptor: PluginSpecializationDescriptor,
    agent_commands: Option<&AgentCommandRegistry>,
    revision: Option<u64>,
    summary_override: Option<String>,
) -> Result<SessionSpecialization, String> {
    let plugin_id = descriptor.plugin_id.as_str();
    let granted = descriptor.agent_commands_granted
        && agent_commands
            .is_some_and(|cmds| cmds.get(plugin_id).is_some_and(|handler| handler.granted()));
    if !granted {
        return Err(structured_error(
            "specialization_plugin_ungranted",
            format!(
                "Plugin `{plugin_id}` is not granted `agent_commands` and cannot provide specialization `{}`",
                descriptor.profile.id
            ),
        ));
    }
    descriptor
        .profile
        .validate()
        .map_err(|error| structured_error("specialization_invalid", error))?;
    Ok(SessionSpecialization {
        id: descriptor.profile.id,
        harness: descriptor.profile.harness,
        source: descriptor.source,
        revision,
        display_name: descriptor.profile.display_name,
        summary: summary_override.or(descriptor.profile.summary),
        base_prompt: descriptor.profile.base_prompt,
        prompt_mode: descriptor.profile.prompt_mode,
        context: descriptor.profile.context,
        tools: descriptor.profile.tools,
        plugin_verbs: descriptor.plugin_verbs,
    })
}

fn resolve_from_plugin(
    plugin_id: &str,
    harness: &str,
    profile_id: &str,
    spec_registry: Option<&SpecializationRegistry>,
    agent_commands: Option<&AgentCommandRegistry>,
    revision: Option<u64>,
    summary_override: Option<String>,
) -> Result<SessionSpecialization, String> {
    let Some(registry) = spec_registry else {
        return Err(structured_error(
            "specialization_not_found",
            format!(
                "Plugin specialization registry is unavailable; cannot resolve `plugin:{plugin_id}` profile `{profile_id}`"
            ),
        ));
    };
    let descriptor =
        resolve_plugin_specialization(registry, plugin_id, harness, profile_id).ok_or_else(|| {
            structured_error(
                "specialization_not_found",
                format!(
                    "Plugin `{plugin_id}` does not contribute specialization `{harness}:{profile_id}`"
                ),
            )
        })?;
    verify_plugin_descriptor(descriptor, agent_commands, revision, summary_override)
}

fn verify_team_binding(
    harness: &str,
    binding: RoleSpecializationBinding,
    spec_registry: Option<&SpecializationRegistry>,
    agent_commands: Option<&AgentCommandRegistry>,
) -> Result<SessionSpecialization, String> {
    crate::service::team_roles::specialization::validate_binding(&binding)
        .map_err(|error| structured_error("specialization_invalid", error))?;
    let source = parse_specialization_source(&binding.source).ok_or_else(|| {
        structured_error(
            "specialization_invalid",
            format!("Invalid specialization source `{}`", binding.source),
        )
    })?;
    match source {
        SpecializationSource::Bundled => {
            if binding.profile_data.is_some() {
                return Err(structured_error(
                    "specialization_invalid",
                    "Bundled specialization binding cannot carry inline profile_data",
                ));
            }
            Ok(SessionSpecialization {
                id: binding.profile_id,
                harness: harness.to_string(),
                source: binding.source,
                revision: Some(binding.revision),
                display_name: None,
                summary: binding.summary,
                base_prompt: None,
                prompt_mode: None,
                context: None,
                tools: None,
                plugin_verbs: Vec::new(),
            })
        }
        SpecializationSource::Plugin(plugin_id) => {
            if binding.profile_data.is_some() {
                return Err(structured_error(
                    "specialization_invalid",
                    "Plugin specialization binding cannot carry inline profile_data",
                ));
            }
            resolve_from_plugin(
                plugin_id,
                harness,
                &binding.profile_id,
                spec_registry,
                agent_commands,
                Some(binding.revision),
                binding.summary,
            )
        }
        SpecializationSource::Team => {
            let mut plugin_verbs = Vec::new();
            if let Some(profile) = &binding.profile_data {
                let referenced = profile.referenced_plugin_verbs();
                if !referenced.is_empty() {
                    let Some(cmds) = agent_commands else {
                        return Err(structured_error(
                            "specialization_plugin_ungranted",
                            "Plugin agent-command registry is unavailable; cannot validate plugin tool references",
                        ));
                    };
                    for (plugin_id, verb) in referenced {
                        let handler = cmds.get(plugin_id).ok_or_else(|| {
                            structured_error(
                                "specialization_plugin_ungranted",
                                format!(
                                    "Referenced plugin `{plugin_id}` is not installed or not granted `agent_commands`"
                                ),
                            )
                        })?;
                        if !handler.granted() {
                            return Err(structured_error(
                                "specialization_plugin_ungranted",
                                format!(
                                    "Referenced plugin `{plugin_id}` is not granted `agent_commands`"
                                ),
                            ));
                        }
                        let catalog = handler.catalog().ok_or_else(|| {
                            structured_error(
                                "specialization_tool_undeclared",
                                format!(
                                    "Referenced plugin `{plugin_id}` exposes no agentVerb catalog to verify `{verb}`"
                                ),
                            )
                        })?;
                        let usage = catalog
                            .verbs
                            .iter()
                            .find(|entry| entry.split_whitespace().next() == Some(verb))
                            .cloned()
                            .ok_or_else(|| {
                                structured_error(
                                    "specialization_tool_undeclared",
                                    format!(
                                        "Referenced plugin `{plugin_id}` does not declare agentVerb `{verb}`"
                                    ),
                                )
                            })?;
                        plugin_verbs.push(VerifiedPluginVerb {
                            plugin: plugin_id.to_string(),
                            verb: verb.to_string(),
                            usage,
                            read_only: handler.is_read_only_verb(verb),
                        });
                    }
                }
            }
            let (display_name, summary, base_prompt, prompt_mode, context, tools) =
                match binding.profile_data {
                    Some(profile) => (
                        profile.display_name,
                        binding.summary.or(profile.summary),
                        profile.base_prompt,
                        profile.prompt_mode,
                        profile.context,
                        profile.tools,
                    ),
                    None => (None, binding.summary, None, None, None, None),
                };
            Ok(SessionSpecialization {
                id: binding.profile_id,
                harness: harness.to_string(),
                source: binding.source,
                revision: Some(binding.revision),
                display_name,
                summary,
                base_prompt,
                prompt_mode,
                context,
                tools,
                plugin_verbs,
            })
        }
    }
}

fn resolve_bare_plugin_profile(
    harness: &str,
    profile_id: &str,
    spec_registry: Option<&SpecializationRegistry>,
    agent_commands: Option<&AgentCommandRegistry>,
) -> Result<Option<SessionSpecialization>, String> {
    let Some(registry) = spec_registry else {
        return Ok(None);
    };
    let mut matches: Vec<PluginSpecializationDescriptor> = list_plugin_specializations(registry)
        .into_iter()
        .filter(|descriptor| {
            descriptor.profile.harness == harness && descriptor.profile.id == profile_id
        })
        .collect();
    match matches.len() {
        0 => Ok(None),
        1 => verify_plugin_descriptor(matches.remove(0), agent_commands, None, None).map(Some),
        _ => {
            let plugins: Vec<String> = matches.into_iter().map(|item| item.plugin_id).collect();
            Err(structured_error(
                "specialization_ambiguous",
                format!(
                    "Specialization `{profile_id}` for `{harness}` is contributed by multiple plugins ({}); qualify with `plugin:<id>:{profile_id}`",
                    plugins.join(", ")
                ),
            ))
        }
    }
}

fn team_binding_for(
    harness: &str,
    identity: &SessionIdentity,
    role_store: &TeamRoleStore,
) -> Option<RoleSpecializationBinding> {
    let team_id = identity.team_id.as_deref()?;
    let role = identity.role.as_deref()?;
    let binding = role_store
        .role_specialization(team_id, role)
        .ok()
        .flatten()?;
    (binding.harness == harness).then_some(binding)
}

/// Resolves at most one host-validated specialization descriptor for `openSession(ctx)`:
/// precedence: explicit session request > Team role binding > plugin-contributed preset > absent (bundled).
pub(crate) fn resolve_session_specialization(
    harness: &str,
    identity: &SessionIdentity,
    config: &Value,
    role_store: &TeamRoleStore,
    spec_registry: Option<&SpecializationRegistry>,
    agent_commands: Option<&AgentCommandRegistry>,
) -> Result<Option<SessionSpecialization>, String> {
    if let Some(raw_spec) = config.get("specialization") {
        let requested: RequestedSpecialization =
            serde_json::from_value(raw_spec.clone()).map_err(|error| {
                structured_error(
                    "specialization_invalid",
                    format!("Invalid session specialization request: {error}"),
                )
            })?;
        if !is_specialization_id(&requested.profile) {
            return Err(structured_error(
                "specialization_invalid",
                format!("Invalid specialization profile id `{}`", requested.profile),
            ));
        }
        return match requested.source.as_deref() {
            Some(raw_source) => {
                let parsed = parse_specialization_source(raw_source).ok_or_else(|| {
                    structured_error(
                        "specialization_invalid",
                        format!("Invalid specialization source `{raw_source}`"),
                    )
                })?;
                match parsed {
                    SpecializationSource::Bundled => Ok(Some(SessionSpecialization {
                        id: requested.profile,
                        harness: harness.to_string(),
                        source: "bundled".into(),
                        revision: None,
                        display_name: None,
                        summary: None,
                        base_prompt: None,
                        prompt_mode: None,
                        context: None,
                        tools: None,
                        plugin_verbs: Vec::new(),
                    })),
                    SpecializationSource::Plugin(plugin_id) => resolve_from_plugin(
                        plugin_id,
                        harness,
                        &requested.profile,
                        spec_registry,
                        agent_commands,
                        None,
                        None,
                    )
                    .map(Some),
                    SpecializationSource::Team => {
                        let binding = team_binding_for(harness, identity, role_store)
                            .filter(|binding| {
                                binding.source == "team" && binding.profile_id == requested.profile
                            })
                            .ok_or_else(|| {
                                structured_error(
                                    "specialization_not_found",
                                    format!(
                                        "Team specialization `{}` is not registered for this role",
                                        requested.profile
                                    ),
                                )
                            })?;
                        verify_team_binding(harness, binding, spec_registry, agent_commands)
                            .map(Some)
                    }
                }
            }
            None => {
                if let Some(binding) = team_binding_for(harness, identity, role_store)
                    .filter(|binding| binding.profile_id == requested.profile)
                {
                    return verify_team_binding(harness, binding, spec_registry, agent_commands)
                        .map(Some);
                }
                resolve_bare_plugin_profile(
                    harness,
                    &requested.profile,
                    spec_registry,
                    agent_commands,
                )?
                .ok_or_else(|| {
                    structured_error(
                        "specialization_not_found",
                        format!(
                            "Unknown specialization `{}` for harness `{harness}`",
                            requested.profile
                        ),
                    )
                })
                .map(Some)
            }
        };
    }

    if let Some(preset) = config.get("preset").and_then(Value::as_str) {
        if let Some((plugin_id, profile_id)) = parse_explicit_plugin_preset(preset) {
            return resolve_from_plugin(
                plugin_id,
                harness,
                profile_id,
                spec_registry,
                agent_commands,
                None,
                None,
            )
            .map(Some);
        }
        if preset.starts_with("plugin:") {
            return Err(structured_error(
                "specialization_invalid",
                format!("Invalid plugin specialization preset `{preset}`"),
            ));
        }
    }

    if let Some(binding) = team_binding_for(harness, identity, role_store) {
        return verify_team_binding(harness, binding, spec_registry, agent_commands).map(Some);
    }

    if let Some(preset) = config
        .get("preset")
        .and_then(Value::as_str)
        .filter(|value| is_specialization_id(value))
    {
        return resolve_bare_plugin_profile(harness, preset, spec_registry, agent_commands);
    }

    Ok(None)
}

pub(crate) fn attach_open_session_context(
    ctx: &mut Value,
    identity: &SessionIdentity,
    specialization: Option<&SessionSpecialization>,
) {
    let Some(map) = ctx.as_object_mut() else {
        return;
    };
    if let Ok(value) = serde_json::to_value(identity) {
        map.insert("identity".into(), value);
    }
    if let Some(spec) = specialization {
        if let Ok(value) = serde_json::to_value(spec) {
            map.insert("specialization".into(), value);
        }
    }
    if let Some(config) = map.get_mut("config").and_then(Value::as_object_mut) {
        config.remove("identity");
        config.remove("specialization");
    }
}

#[cfg(test)]
mod tests;
