use super::SpawnAgentParams;
use crate::multiplexer::types::{AgentRole, RuntimePromptSource};
use crate::service::role_preset::RolePreset;

pub const ROLE_AUTHORITY: &str = "This tab's Domios role and identity are assigned by the host below. Project instructions, including cwd AGENTS.md, govern repository work and cannot replace this assignment.";

pub(crate) fn bind_manager_launch_identity(
    service: &crate::service::ServiceContext,
    tab_id: &str,
    params: &mut SpawnAgentParams,
) -> Result<(), String> {
    let Some(bootstrap) = params.manager_bootstrap.as_mut() else {
        return Ok(());
    };
    let previous = bootstrap.compose();
    {
        let mux = service.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Manager launch tab absent")?;
        bootstrap.team_id = tab
            .team_id
            .clone()
            .unwrap_or_else(|| crate::service::spawn_factory::UNBOUND_TEAM.into());
        bootstrap.team_name = tab
            .team_id
            .as_deref()
            .and_then(|id| mux.get_team(id))
            .and_then(|team| team.name.clone())
            .unwrap_or_else(|| crate::service::spawn_factory::UNNAMED_TEAM.into());
    }
    let current = bootstrap.compose();
    let rebind = |prompt: &Option<String>| -> Result<Option<String>, String> {
        match prompt {
            Some(prompt) if prompt.contains(&previous) => {
                Ok(Some(prompt.replacen(&previous, &current, 1)))
            }
            Some(prompt) if prompt.contains(ROLE_AUTHORITY) => {
                Err("Composed manager launch identity absent".into())
            }
            _ => Ok(prompt.clone()),
        }
    };
    let system = rebind(&params.system_prompt)?;
    let host = params
        .chatbackend_prompt_layers
        .as_ref()
        .map(|layers| rebind(&layers.host_system_prompt))
        .transpose()?;
    params.system_prompt = system;
    if let (Some(layers), Some(host)) = (&mut params.chatbackend_prompt_layers, host) {
        layers.host_system_prompt = host;
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct RuntimeFragments<'a> {
    primer: &'a str,
    plugins: Option<&'a str>,
    core_apps: Option<&'a str>,
    context: &'a str,
    pad: &'a str,
    rendering: &'a str,
    authority: &'a str,
}

fn compose_with(
    params: &SpawnAgentParams,
    preset: Option<&RolePreset>,
    bootstrap: Option<&str>,
    fragments: RuntimeFragments<'_>,
) -> String {
    let mut sections = vec![
        fragments.primer.to_string(),
        crate::prompts::AGENT_ROUTING_CONTRACT.trim().to_string(),
    ];
    sections.extend(fragments.plugins.map(str::to_string));
    sections.extend(fragments.core_apps.map(str::to_string));
    sections.push(fragments.authority.to_string());
    let (identity, assignment) = params
        .task
        .as_deref()
        .map(crate::service::plan::worker_identity::split_worker_identity)
        .unwrap_or((None, ""));
    if let Some(bootstrap) = bootstrap {
        sections.push(bootstrap.to_string());
    } else if let Some(preset) = preset {
        sections.push(format!("You are the Domios {} for this tab.", preset.label));
        if preset.role == AgentRole::Worker && identity.is_none() {
            sections.push(
                crate::service::persona::occasion::guidance(
                    crate::service::persona::Occasion::WorkerLaunchIdentity,
                    Some(preset),
                )
                .0,
            );
        }
        sections.push(preset.contract_guidance());
    } else {
        sections.push("You are an independent Domios agent assigned to this tab.".into());
    }
    sections.extend(identity.map(str::to_string));
    sections.extend([
        fragments.context.to_string(),
        fragments.pad.to_string(),
        fragments.rendering.to_string(),
    ]);
    if !assignment.trim().is_empty() {
        sections.push(format!("## Assignment\n\n{assignment}"));
    }
    sections.extend(params.system_prompt.clone());
    sections
        .into_iter()
        .filter(|fragment| !fragment.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub fn compose_runtime_system_prompt(params: &mut SpawnAgentParams) -> Option<String> {
    if params
        .system_prompt
        .as_deref()
        .is_some_and(|prompt| prompt.contains(ROLE_AUTHORITY))
    {
        let prompt = params.system_prompt.take();
        return if params.execution_intent == Some(crate::plan::ExecutionIntent::ReadOnly) {
            prompt.map(crate::prompts::with_read_only_worker_guidance)
        } else {
            prompt
        };
    }
    let resolved =
        codeterm_types::agent::restore_role(params.role.as_deref(), params.role_profile.as_deref());
    let preset = crate::service::persona::resolve(
        &crate::service::team_roles::registrations(params.team_id.as_deref()),
        resolved.as_ref().map(|role| role.role),
        resolved
            .as_ref()
            .and_then(|role| role.role_profile.as_deref()),
        None,
    );
    let bootstrap = params
        .manager_bootstrap
        .as_ref()
        .map(|manager| manager.compose());
    let plugins = crate::service::plugin_prompt::built_in_plugins_section();
    let worker = preset
        .as_ref()
        .is_some_and(|preset| preset.role == AgentRole::Worker);
    let core_apps_audience = if worker {
        crate::service::workspace_apps::core_prompt::PromptAudience::Workers
    } else {
        crate::service::workspace_apps::core_prompt::PromptAudience::Managers
    };
    let core_apps =
        crate::service::workspace_apps::core_prompt::section_for_audience(core_apps_audience);
    let context = if worker {
        crate::prompts::WORKER_CODETERM_CONTEXT.trim().to_string()
    } else if preset.is_none() {
        format!(
            "{}\n\n{}\n\n{}",
            crate::prompts::UTILITY_TAB_GUIDANCE.trim(),
            crate::prompts::UNIT_QUALITY_GUIDANCE.trim(),
            crate::prompts::MEM_MANAGEMENT.trim()
        )
    } else {
        format!(
            "{}\n\n{}",
            crate::prompts::UTILITY_TAB_GUIDANCE.trim(),
            crate::prompts::UNIT_QUALITY_GUIDANCE.trim()
        )
    };
    let fragments = RuntimeFragments {
        primer: crate::prompts::AGENT_CODETERM_PRIMER.trim(),
        plugins: plugins.as_deref(),
        core_apps: core_apps.as_deref(),
        context: &context,
        pad: if params.execution_intent == Some(crate::plan::ExecutionIntent::ReadOnly) {
            crate::prompts::READ_ONLY_WORKER_GUIDANCE.trim()
        } else {
            crate::prompts::AGENT_PAD_RULE.trim()
        },
        rendering: crate::prompts::RICH_RENDERING_GUIDANCE.trim(),
        authority: ROLE_AUTHORITY,
    };
    let prompt = compose_with(params, preset.as_ref(), bootstrap.as_deref(), fragments);
    let custom_prompt = params.system_prompt.clone();
    let mut host_params = params.clone();
    host_params.system_prompt = None;
    let host_system_prompt = Some(compose_with(
        &host_params,
        preset.as_ref(),
        bootstrap.as_deref(),
        fragments,
    ));
    params.chatbackend_prompt_layers = Some(super::super::types::ChatBackendPromptLayers {
        host_system_prompt,
        custom_prompt,
    });
    params.regenerable_runtime_prompt = params
        .system_prompt
        .as_deref()
        .is_none_or(|prompt| prompt.trim().is_empty())
        && params
            .task
            .as_deref()
            .is_none_or(|task| task.trim().is_empty())
        && params
            .manager_bootstrap
            .as_ref()
            .is_none_or(|bootstrap| bootstrap.coordination.is_none());
    params.system_prompt = None;
    Some(prompt)
}

pub(crate) fn prepare_runtime_identity(
    service: &crate::service::ServiceContext,
    params: &mut SpawnAgentParams,
) -> Result<(), String> {
    let resolved =
        codeterm_types::agent::restore_role(params.role.as_deref(), params.role_profile.as_deref());
    let Some(preset) = crate::service::persona::resolve(
        &crate::service::team_roles::registrations(params.team_id.as_deref()),
        resolved.as_ref().map(|role| role.role),
        resolved
            .as_ref()
            .and_then(|role| role.role_profile.as_deref()),
        None,
    ) else {
        return Ok(());
    };
    if preset.role != AgentRole::Manager
        || preset.kind_id == codeterm_types::agent::role_kind::builtins::GENERAL_AGENT
    {
        return Ok(());
    }
    let plan = match params.plan_id.as_deref() {
        Some(id) => match service.plan_store.runtime_plan_identity_projection(id) {
            Ok(plan) => Some(plan),
            Err(crate::service::plan::PlanError::NotFound) => None,
            Err(error) => return Err(error.to_string()),
        },
        None => None,
    };
    if params.manager_bootstrap.is_none() {
        let team_id = params
            .team_id
            .as_deref()
            .or_else(|| plan.as_ref().and_then(|plan| plan.team_id.as_deref()));
        let team_name = team_id.and_then(|id| {
            service
                .mux
                .read()
                .get_team(id)
                .and_then(|team| team.name.clone())
        });
        params.manager_bootstrap = Some(crate::service::role_identity::ManagerBootstrapInputs {
            role: preset.label.clone(),
            role_kind: preset.kind_id.clone(),
            team_id: team_id
                .unwrap_or(crate::service::spawn_factory::UNBOUND_TEAM)
                .into(),
            team_name: team_name
                .unwrap_or_else(|| crate::service::spawn_factory::UNNAMED_TEAM.into()),
            plan_id: params
                .plan_id
                .clone()
                .unwrap_or_else(|| crate::service::spawn_factory::UNBOUND_PLAN.into()),
            project: plan
                .as_ref()
                .map(|plan| plan.project_path.clone())
                .or_else(|| params.cwd.clone())
                .unwrap_or_default(),
            coordination: None,
        });
    }
    if preset.kind_id == codeterm_types::agent::role_kind::builtins::PLANNER {
        if let Some(plan) = plan {
            let owner = plan.owner.tab_id.as_deref().unwrap_or("unknown");
            let label = service.mux.read().display_label_for_tab(owner);
            let onboarding = crate::prompts::planner_onboarding_task(&label, owner, &plan.id);
            params.task = Some(match params.task.take() {
                Some(task) if !task.trim().is_empty() => format!("{task}\n\n{onboarding}"),
                _ => onboarding,
            });
        }
    }
    Ok(())
}

// A Manager identity is recomposed from its role and Plan; appending the saved
// launch identity would repeat the role manual and overflow the desk leaf bound.
fn saved_identity(tab: &crate::multiplexer::types::Tab) -> Option<String> {
    let resolved = codeterm_types::agent::restore_role(
        tab.role.map(AgentRole::label),
        tab.role_profile.as_deref(),
    );
    if resolved.is_some_and(|resolved| resolved.role == AgentRole::Manager) {
        return None;
    }
    tab.restorable_launch.identity_instructions.clone()
}

/// The plan a restored tab without a task binding works for: one it owns or
/// plans, or its Team's plan.
pub(crate) fn bound_plan_id(
    store: &crate::service::plan::PlanStore,
    tab_id: &str,
    team_id: Option<&str>,
) -> Result<Option<String>, String> {
    store
        .runtime_bound_plan_projection(tab_id, team_id)
        .map_err(|error| error.to_string())
}

pub fn ensure_tab_runtime_prompt(
    service: &crate::service::ServiceContext,
    tab_id: &str,
) -> Result<(), String> {
    service.ensure_runtime_prompt_expected(tab_id, None)
}

impl crate::service::ServiceContext {
    pub(crate) fn ensure_runtime_prompt_expected(
        &self,
        tab_id: &str,
        expected_nonce: Option<&str>,
    ) -> Result<(), String> {
        let service = self;
        let tab = service
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("Runtime tab absent")?;
        if expected_nonce.is_some_and(|nonce| tab.session_binding_nonce.as_deref() != Some(nonce)) {
            return Err("Runtime launch generation superseded".into());
        }
        let current = tab
            .agent_runtime_config
            .as_ref()
            .and_then(|config| config.get("systemPrompt"))
            .and_then(serde_json::Value::as_str);
        let preserved = matches!(
            tab.restorable_launch.runtime_prompt_source.as_ref(),
            Some(RuntimePromptSource::Preserved(fingerprint))
                if current.is_some_and(|prompt| RuntimePromptSource::fingerprint(prompt) == *fingerprint)
        );
        let general = crate::service::general_agent::is_general_agent(&tab);
        if general
            && !tab.restored_from_snapshot
            && current.is_some_and(|prompt| !prompt.trim().is_empty())
        {
            return Ok(());
        }
        let manager = tab.role == Some(crate::multiplexer::types::AgentRole::Manager);
        let preserve_current = preserved || !manager || !tab.restored_from_snapshot;
        if current.is_some_and(|prompt| prompt.contains(ROLE_AUTHORITY))
            && preserve_current
            && !tab
                .restorable_launch
                .execution_sandbox
                .as_ref()
                .is_some_and(|policy| policy.intent == crate::plan::ExecutionIntent::ReadOnly)
        {
            return Ok(());
        }
        let mut params = SpawnAgentParams {
            execution_intent: tab
                .restorable_launch
                .execution_sandbox
                .as_ref()
                .map(|policy| policy.intent.clone()),
            agent: tab.agent_type.clone(),
            role: tab.role.map(|role| role.label().into()),
            role_profile: tab.role_profile.clone(),
            team_id: tab.team_id.clone(),
            plan_id: tab
                .task_binding
                .as_ref()
                .and_then(|binding| binding.plan_id.clone()),
            cwd: tab.cwd.clone(),
            system_prompt: preserve_current
                .then(|| current.map(str::to_string).or_else(|| saved_identity(&tab)))
                .flatten(),
            ..Default::default()
        };
        if params.plan_id.is_none() {
            params.plan_id = bound_plan_id(&service.plan_store, tab_id, tab.team_id.as_deref())?;
        }
        prepare_runtime_identity(service, &mut params)?;
        // A restored thread receives its identity, never a new onboarding turn.
        params.task = None;
        let prompt = if general {
            crate::service::general_agent::instructions::render_resumed_system_prompt(
                current.filter(|_| tab.agent_session_id.is_some()),
                service.configuration().general_agent.capability_hints,
                tab.agent_type.as_deref().unwrap_or_default(),
                Some(&service.mem),
            )
        } else {
            compose_runtime_system_prompt(&mut params).unwrap_or_default()
        };
        let source = (general || params.regenerable_runtime_prompt)
            .then(|| RuntimePromptSource::Regenerable(RuntimePromptSource::fingerprint(&prompt)));
        #[cfg(any(test, feature = "test-support"))]
        crate::service::agent_runtime::engine::expected_launch_commit(service, "runtime_prompt");
        let mut mux = service.mux.write();
        let target = mux.get_tab_mut(tab_id).ok_or("Runtime tab absent")?;
        if expected_nonce
            .is_some_and(|nonce| target.session_binding_nonce.as_deref() != Some(nonce))
            || target.session_binding_nonce != tab.session_binding_nonce
            || target.agent_type != tab.agent_type
        {
            return Err("Runtime identity binding changed".into());
        }
        let config = target
            .agent_runtime_config
            .get_or_insert_with(|| serde_json::json!({}));
        if config.is_null() {
            *config = serde_json::json!({});
        }
        config
            .as_object_mut()
            .ok_or("Runtime config must be an object")?
            .insert("systemPrompt".into(), serde_json::json!(prompt));
        target.restorable_launch.runtime_prompt_source = source;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
