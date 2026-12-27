use super::orchestrator::SpawnAgentParams;
use super::spawn::{AgentSpawnSpec, SpawnTabSpec, TabCommand, TabVisibility};
use super::ServiceContext;
use crate::multiplexer::types::{WatcherPolicy, WatcherSpec};

pub(crate) mod launch_profile;
mod prompt_layers;
pub use launch_profile::{LaunchProfileRefusal, SpawnTargetRefusal};

pub fn starter_prompt_for_role(role: Option<&str>) -> crate::agent::provider::StarterPrompt {
    if role.is_none() {
        crate::agent::provider::StarterPrompt::NoStarter
    } else {
        crate::agent::provider::StarterPrompt::AssignedTask
    }
}

pub fn starter_prompt_for_creation(
    role: Option<&str>,
    task: Option<&str>,
) -> crate::agent::provider::StarterPrompt {
    if role.is_some() && task.is_some_and(|task| !task.trim().is_empty()) {
        crate::agent::provider::StarterPrompt::AssignedTask
    } else {
        crate::agent::provider::StarterPrompt::NoStarter
    }
}

/// `--team` attaches a ROLELESS agent. A role- or plan-task-bound spawn already
/// derives its Team from that binding, so accepting both would leave two
/// sources of truth for one tab's Team.
pub(crate) fn reject_team_with_binding(params: &SpawnAgentParams) -> Result<(), String> {
    if params.team_id.is_none() {
        return Ok(());
    }
    if params.role.is_some() || params.plan_task.is_some() {
        return Err(
            "--team attaches a roleless agent; a role- or plan-task-bound spawn takes its Team from that binding"
                .into(),
        );
    }
    Ok(())
}

impl SpawnTabSpec {
    pub fn from_agent_params(params: SpawnAgentParams) -> Self {
        Self::from_agent_params_command(params, None)
    }

    pub fn from_agent_params_with_chatbackends(
        chatbackends: &crate::chatbackend::ChatBackendRegistry,
        mut params: SpawnAgentParams,
    ) -> Self {
        let provider = params.agent.clone().unwrap_or_default();
        // Route to the ChatBackend tab path only for a USER-SPAWNABLE shell.
        let spawnable = !provider.is_empty()
            && chatbackends
                .get(&provider)
                .map(|b| b.spawnable())
                .unwrap_or(false);
        let remote = chatbackends
            .descriptor(&provider)
            .and_then(|d| d.remote_task);
        let selected_remote = params
            .execution_mode
            .as_deref()
            .is_some_and(|mode| remote.as_ref().is_some_and(|cap| cap.mode == mode));
        if spawnable && (remote.is_none() || selected_remote) {
            let watcher = watcher_spec_from_params(&params);
            let role = params.role.clone();
            let role_profile = params.role_profile.clone();
            let can_spawn = params.can_spawn;
            let layers = if chatbackends
                .get(&provider)
                .is_some_and(|backend| backend.supports_session_config())
            {
                prompt_layers::for_params(&params)
            } else {
                params.chatbackend_prompt_layers.clone().unwrap_or(
                    super::orchestrator::ChatBackendPromptLayers {
                        host_system_prompt: None,
                        custom_prompt: params.system_prompt.clone(),
                    },
                )
            };
            params.chatbackend_prompt_layers = Some(layers.clone());
            let mut config = chatbackend_spawn_config(
                if selected_remote {
                    params.task.as_deref()
                } else {
                    layers.custom_prompt.as_deref()
                },
                params.preset.as_deref(),
                params.model.as_deref(),
                params.role_profile.as_deref(),
                params.charter.as_deref(),
                params.tick_interval_secs,
            );
            if !selected_remote {
                if let Some(host) = layers.host_system_prompt {
                    config["hostSystemPrompt"] = serde_json::json!(host);
                }
            }
            if let Some(profile) = &params.launch_profile {
                config["launchProfile"] = serde_json::json!(profile);
            }
            if let Some(mode) = &params.execution_mode {
                config["executionMode"] = serde_json::json!(mode);
            }
            if let Some(effort) = params.reasoning_effort.as_deref() {
                config["effort"] = serde_json::json!(effort);
            }
            return Self::from_agent_params_command(
                params,
                Some(TabCommand::ChatBackend {
                    plugin_id: provider,
                    config,
                    role,
                    role_profile,
                    can_spawn,
                    watcher,
                }),
            );
        }
        Self::from_agent_params_command(params, None)
    }

    fn from_agent_params_command(params: SpawnAgentParams, command: Option<TabCommand>) -> Self {
        let task_launch_env = params.task_launch_env();
        let agent = AgentSpawnSpec {
            provider: params.agent.clone().unwrap_or_default(),
            account_id: params.account_id.clone(),
            account_namespace: params.account_namespace.clone(),
            remote_task_bound: crate::service::orchestrator::remote_task_binding_matches_authority(
                params.remote_task_binding.as_ref(),
                params.task_launch_authority.as_ref(),
            ),
            planned_model: params.planned_model.clone(),
            model: params.model.clone(),
            planned_reasoning_effort: params.planned_reasoning_effort.clone(),
            reasoning_effort: params.reasoning_effort.clone(),
            task: params.task.clone(),
            agent_name: params.agent_name.clone(),
            extra_args: params.args.clone().unwrap_or_default(),
            provisioned_cwd: params.provisioned_cwd.clone(),
            existing_tab_id: params.existing_tab_id.clone(),
            role: params.role.clone(),
            role_profile: params.role_profile.clone(),
            can_spawn: params.can_spawn,
            report_target_tab_id: params.report_target_tab_id.clone(),
            explicit_report_target: params.explicit_report_target.clone(),
            worker_id: None,
            extra_env: task_launch_env,
            task_preamble: None,
            spawned_by: None,
            spawned_by_tab_id: params.spawned_by_tab_id.clone(),
            resume_session_id: params.resume_session_id.clone(),
            fork_session: params.fork_session,
            activate: params.activate,
            launch_purpose: Default::default(),
        };
        let chatbackend_launch = Some({
            Box::new(super::spawn::ChatBackendLaunchMetadata {
                agent: agent.clone(),
                params: params.clone(),
                owner_linkage: None,
                runtime_fork: None,
            })
        });
        let agent_command = command.unwrap_or(TabCommand::Agent(agent));
        Self {
            shell: None,
            workspace_id: params.workspace_id.clone(),
            parent_tab_id: params.parent_tab_id.clone(),
            team_id: params.team_id.clone(),
            creator_tab_id: params.creator_tab_id.clone(),
            detach_from_team: params.detach_from_team,
            cwd: params.cwd.clone(),
            title: params.title.clone(),
            description: params.description.clone(),
            task_description_managed: params.task_description_managed,
            purpose: Default::default(),
            icon: None,
            cmd: None,
            resume_lost_command: false,
            visibility: TabVisibility::Visible,
            audience: params.audience,
            timeout: None,
            eager: false,
            command: agent_command,
            chatbackend_launch,
        }
    }

    pub(crate) fn route_agent_to_chatbackend(&mut self) -> Result<(), String> {
        let runtime_fork = self
            .chatbackend_launch
            .as_ref()
            .and_then(|metadata| metadata.runtime_fork.clone());
        let mut params = self
            .chatbackend_launch
            .as_ref()
            .ok_or("Runtime routing requires original spawn parameters")?
            .params
            .clone();
        let owner_linkage = self
            .chatbackend_launch
            .as_ref()
            .and_then(|metadata| metadata.owner_linkage.clone());
        let TabCommand::Agent(agent) = &self.command else {
            return Err("Runtime routing requires agent launch metadata".into());
        };
        super::spawn_capability::validate_runtime_launch_arguments(
            &agent.provider,
            &agent.extra_args,
        )?;
        let mut agent = agent.clone();
        params.task = agent
            .task
            .as_ref()
            .map(|task| match agent.task_preamble.as_deref() {
                Some(preamble) => format!("{preamble}{task}"),
                None => task.clone(),
            });
        params.system_prompt = super::orchestrator::compose_runtime_system_prompt(&mut params);
        agent.task = params.task.clone();
        agent.task_preamble = None;
        let layers = prompt_layers::for_params(&params);
        let mut config = chatbackend_spawn_config(
            layers.custom_prompt.as_deref(),
            params.preset.as_deref(),
            agent.model.as_deref(),
            agent.role_profile.as_deref(),
            None,
            None,
        );
        if let Some(host) = layers.host_system_prompt {
            config["hostSystemPrompt"] = serde_json::json!(host);
        }
        if let Some(profile) = &params.launch_profile {
            config["launchProfile"] = serde_json::json!(profile);
        }
        if let Some(effort) = agent.reasoning_effort.as_deref() {
            config["effort"] = serde_json::json!(effort);
        }
        self.command = TabCommand::ChatBackend {
            plugin_id: agent.provider.clone(),
            config,
            role: agent.role.clone(),
            role_profile: agent.role_profile.clone(),
            can_spawn: agent.can_spawn,
            watcher: None,
        };
        self.chatbackend_launch = Some(Box::new(super::spawn::ChatBackendLaunchMetadata {
            agent,
            params,
            owner_linkage,
            runtime_fork,
        }));
        Ok(())
    }

    pub(crate) fn to_agent_launch_params(
        &self,
        resolved_cwd: Option<String>,
    ) -> Result<SpawnAgentParams, String> {
        let mut params = self.to_agent_params()?;
        params.cwd = resolved_cwd;
        Ok(params)
    }

    pub fn to_agent_params(&self) -> Result<SpawnAgentParams, String> {
        let agent = match &self.command {
            TabCommand::Agent(a) => a,
            TabCommand::Shell => {
                return Err("to_agent_params called on Shell spec".into());
            }
            TabCommand::ChatBackend { .. } => {
                return Err("to_agent_params called on ChatBackend spec".into());
            }
        };
        let args = agent.extra_args.clone();
        let starter_prompt =
            starter_prompt_for_creation(agent.role.as_deref(), agent.task.as_deref());
        Ok(SpawnAgentParams {
            launch_profile: self
                .chatbackend_launch
                .as_ref()
                .and_then(|launch| launch.params.launch_profile.clone()),
            execution_mode: None,
            context_files: None,
            neighbor_authority: self
                .chatbackend_launch
                .as_ref()
                .and_then(|metadata| metadata.params.neighbor_authority.clone()),
            neighbor_machine_access: self
                .chatbackend_launch
                .as_ref()
                .and_then(|metadata| metadata.params.neighbor_machine_access.clone()),
            context_skills: None,
            agent: Some(agent.provider.clone()),
            account_id: agent.account_id.clone(),
            account_namespace: agent.account_namespace.clone(),
            agent_name: agent.agent_name.clone(),
            args: if args.is_empty() { None } else { Some(args) },
            cwd: self.cwd.clone(),
            provisioned_cwd: agent.provisioned_cwd.clone(),
            title: self.title.clone(),
            title_provenance: None,
            description: self.description.clone(),
            task_description_managed: self.task_description_managed,
            role: agent.role.clone(),
            role_profile: agent.role_profile.clone(),
            parent_tab_id: self.parent_tab_id.clone(),
            plan_id: None,
            can_spawn: agent.can_spawn,
            task: agent.task.clone(),
            starter_prompt,
            task_id: None,
            task_launch_authority: None,
            plan_skill_manifest: None,
            plan_task: None,
            authorized_gates: Vec::new(),
            execution_intent: None,
            sandbox: self
                .chatbackend_launch
                .as_ref()
                .and_then(|metadata| metadata.params.sandbox.clone()),
            provider_reserve_pct: None,
            workspace_id: self.workspace_id.clone(),
            force_tab: None,
            existing_tab_id: None,
            skip_orchestrator_onboarding: None,
            report_target_tab_id: agent.report_target_tab_id.clone(),
            explicit_report_target: agent.explicit_report_target.clone(),
            // AgentSpawnSpec (sync/local spawn path) carries no remote target;
            // mesh workers spawn via the async HTTP path which sets it directly.
            report_target_mesh_peer: None,
            skip_permissions: None,
            permission_bypass_authorization: None,
            spawned_by_tab_id: agent.spawned_by_tab_id.clone(),
            user_created: self
                .chatbackend_launch
                .as_ref()
                .is_some_and(|metadata| metadata.params.user_created),
            team_id: self.team_id.clone(),
            creator_tab_id: self.creator_tab_id.clone(),
            detach_from_team: self.detach_from_team,
            ownership: None,
            remote_origin_peer_id: self
                .chatbackend_launch
                .as_ref()
                .and_then(|metadata| metadata.params.remote_origin_peer_id.clone()),
            model: agent.model.clone(),
            speed: self
                .chatbackend_launch
                .as_ref()
                .and_then(|metadata| metadata.params.speed.clone()),
            planned_model: agent.planned_model.clone(),
            planned_reasoning_effort: agent.planned_reasoning_effort.clone(),
            reasoning_effort: agent.reasoning_effort.clone(),
            system_prompt: None,
            regenerable_runtime_prompt: false,
            chatbackend_prompt_layers: None,
            chatbackend_moved_task: false,
            manager_bootstrap: None,
            preset: None,
            resume_session_id: agent.resume_session_id.clone(),
            fork_session: agent.fork_session,
            charter: None,
            tick_interval_secs: None,
            nudge_cooldown_secs: None,
            max_actions_per_tick: None,
            activate: agent.activate,
            audience: self.audience,
            structured_prompt_server: None,
            remote_task_binding: None,
        })
    }
}

pub fn chatbackend_spawn_config(
    custom_prompt: Option<&str>,
    preset: Option<&str>,
    model: Option<&str>,
    role_profile: Option<&str>,
    charter: Option<&str>,
    tick_interval_secs: Option<u64>,
) -> serde_json::Value {
    let mut config = serde_json::Map::new();
    if let Some(value) = custom_prompt.filter(|v| !v.trim().is_empty()) {
        config.insert("customPrompt".into(), serde_json::json!(value));
    }
    if let Some(value) = preset.filter(|v| !v.trim().is_empty()) {
        config.insert("preset".into(), serde_json::json!(value));
    }
    if let Some(value) = model.filter(|v| !v.trim().is_empty()) {
        config.insert("model".into(), serde_json::json!(value));
    }
    if role_profile == Some("watcher") {
        let charter = charter.unwrap_or_default().trim();
        config.insert("mode".into(), serde_json::json!("watcher"));
        if !charter.is_empty() {
            let engine = codeterm_wire::plugin_host::CoreMachineEngine::Machine {
                charter: charter.into(),
                tick_interval_secs,
            };
            config.insert("engine".into(), serde_json::json!(engine));
        }
    }
    serde_json::Value::Object(config)
}

pub fn reject_direct_watcher_chatbackend_config(config: &serde_json::Value) -> Result<(), String> {
    if config.get("mode").and_then(|v| v.as_str()) == Some("watcher") {
        Err("watcher Tabs spawn via domios agent spawn --role watcher".into())
    } else {
        Ok(())
    }
}

fn watcher_spec_from_params(params: &SpawnAgentParams) -> Option<WatcherSpec> {
    (params.role_profile.as_deref() == Some("watcher")).then(|| WatcherSpec {
        charter: params
            .charter
            .clone()
            .unwrap_or_default()
            .trim()
            .to_string(),
        policy: WatcherPolicy::clamped(
            params.tick_interval_secs,
            params.nudge_cooldown_secs,
            params.max_actions_per_tick,
        ),
        ..Default::default()
    })
}

impl ServiceContext {
    pub fn require_agent_provider_ready(&self, provider_id: &str) -> Result<(), String> {
        match self.agent_registry.wait_for_provider_startup(provider_id) {
            crate::agent::registry::ProviderStartupStatus::Ready => {
                super::spawn_cli::provider_launch_preflight(
                    &self.agent_registry,
                    provider_id,
                    false,
                )
                .map_err(|error| error.to_string())?;
                let command = self.agent_registry.with_provider(provider_id, |provider| {
                    provider
                        .build_launch_command(&crate::agent::provider::AgentLaunchParams::default())
                });
                match command {
                    Some(command) if !command.trim().is_empty() => Ok(()),
                    Some(_) => Err(format!(
                        "Agent provider '{}' did not resolve a launch command",
                        provider_id
                    )),
                    None => Err(format!(
                        "Agent provider '{}' is no longer registered",
                        provider_id
                    )),
                }
            }
            crate::agent::registry::ProviderStartupStatus::LoadingTimedOut => Err(format!(
                "Agent provider '{}' is still loading; retry shortly",
                provider_id
            )),
            crate::agent::registry::ProviderStartupStatus::Unknown => Err(
                super::spawn_capability::classify_unavailable_agent_provider(
                    provider_id,
                    self.available_agent_or_shell_ids(),
                )
                .into(),
            ),
        }
    }

    pub(crate) fn available_agent_or_shell_ids(&self) -> Vec<String> {
        self.provider_registry.spawnable_ids()
    }

    /// Validate a user-requested spawn target so the sync (socket-RPC) and async
    /// (HTTP) spawn entry points agree. Returns `Ok(true)` when the id routes to
    /// the ChatBackend tab path (a spawnable shell), `Ok(false)` for an ordinary
    /// agent provider, and a clean `Err` for a registered-but-not-spawnable
    /// chatBackend (e.g. the NPC backend) or an unknown id.
    pub fn classify_spawn_target_for_params(
        &self,
        agent_cmd: &str,
        params: &SpawnAgentParams,
    ) -> Result<bool, SpawnTargetRefusal> {
        if params.cwd.is_some()
            || params.workspace_id.is_some()
            || params.parent_tab_id.is_some()
            || params.spawned_by_tab_id.is_some()
        {
            self.validate_request_cwd(
                params.workspace_id.as_deref(),
                params
                    .parent_tab_id
                    .as_deref()
                    .or(params.spawned_by_tab_id.as_deref()),
                params.cwd.as_deref(),
            )?;
        }
        validate_watcher_spawn_target(
            &self.provider_registry,
            &self.chatbackend_registry,
            agent_cmd,
            params,
        )?;
        self.validate_spawn_options(agent_cmd, params)?;
        if params.launch_profile.is_some()
            && params
                .execution_mode
                .as_deref()
                .is_some_and(|mode| mode != "local")
        {
            return Err("Launch profiles require local execution".into());
        }
        if self.validate_remote_spawn(params)? {
            return Ok(true);
        }
        if super::agent_runtime::engine::requested(self, agent_cmd) {
            super::spawn_capability::validate_runtime_launch_arguments(
                agent_cmd,
                params.args.as_deref().unwrap_or_default(),
            )?;
        }
        let watcher = params.role_profile.as_deref() == Some("watcher");
        match self.provider_registry.transport_of(agent_cmd) {
            Some(crate::agent::provider::ProviderTransport::ChatBackend) => {
                if !self.provider_registry.is_spawnable_chat_backend(agent_cmd) {
                    return Err(format!(
                        "'{}' is a chat backend that is not user-spawnable",
                        agent_cmd
                    )
                    .into());
                }
                if params.args.as_ref().is_some_and(|args| !args.is_empty()) {
                    return Err(format!(
                        "--args applies only to PTY agents; '{agent_cmd}' is a chatBackend shell, so remove it"
                    ).into());
                }
                if watcher
                    && !self
                        .chatbackend_registry
                        .get(agent_cmd)
                        .map(|b| b.watcher_capable())
                        .unwrap_or(false)
                {
                    return Err(format!(
                        "watcher spawn requires a watcher-capable chatBackend provider; '{}' is not watcher-capable",
                        agent_cmd
                    ).into());
                }
                if super::agent_runtime::engine::requested(self, agent_cmd)
                    && self
                        .agent_registry
                        .with_provider(agent_cmd, |provider| {
                            provider
                                .agent_runtime()
                                .is_some_and(|runtime| runtime.launch_profiles.is_none())
                        })
                        .unwrap_or(false)
                {
                    super::spawn_cli::provider_launch_preflight(
                        &self.agent_registry,
                        agent_cmd,
                        false,
                    )
                    .map_err(|error| error.to_string())?;
                }
                Ok(true)
            }
            Some(crate::agent::provider::ProviderTransport::Pty) => {
                if watcher {
                    return Err(format!(
                        "watcher spawn requires a watcher-capable chatBackend provider; '{}' is a PTY provider",
                        agent_cmd
                    ).into());
                }
                reject_chat_backend_only_fields(agent_cmd, params)?;
                self.require_agent_provider_ready(agent_cmd)?;
                Ok(false)
            }
            None => {
                if watcher {
                    return Err(format!(
                        "watcher spawn requires a watcher-capable chatBackend provider; '{}' is not a chatBackend provider",
                        agent_cmd
                    ).into());
                }
                reject_chat_backend_only_fields(agent_cmd, params)?;
                self.require_agent_provider_ready(agent_cmd)?;
                Ok(false)
            }
        }
    }
}

/// Flags only a chatBackend shell consumes; a PTY launch would drop them silently.
pub(crate) fn chat_backend_only_fields(params: &SpawnAgentParams) -> Vec<&'static str> {
    [
        ("--system", params.system_prompt.is_some()),
        ("--preset", params.preset.is_some()),
        ("--charter", params.charter.is_some()),
        ("--interval", params.tick_interval_secs.is_some()),
        ("--nudge-cooldown", params.nudge_cooldown_secs.is_some()),
        ("--max-actions", params.max_actions_per_tick.is_some()),
    ]
    .into_iter()
    .filter_map(|(flag, set)| set.then_some(flag))
    .collect()
}

fn reject_chat_backend_only_fields(
    agent_cmd: &str,
    params: &SpawnAgentParams,
) -> Result<(), String> {
    let fields = chat_backend_only_fields(params);
    if fields.is_empty() {
        return Ok(());
    }
    Err(format!(
        "{} apply only to chatBackend providers; '{agent_cmd}' launches a PTY agent, so remove them",
        fields.join(", ")
    ))
}

pub(crate) fn validate_watcher_spawn_target(
    providers: &crate::provider::ProviderRegistry,
    chatbackends: &crate::chatbackend::ChatBackendRegistry,
    agent_cmd: &str,
    params: &SpawnAgentParams,
) -> Result<(), String> {
    if params.role_profile.as_deref() != Some("watcher") {
        return Ok(());
    }
    // No charter is fine: watcher-capable plugins fall back to their shipped
    // default charter (the out-of-the-box orchestration health watcher).
    match providers.transport_of(agent_cmd) {
        Some(crate::agent::provider::ProviderTransport::ChatBackend) => {
            if chatbackends
                .get(agent_cmd)
                .map(|b| b.watcher_capable())
                .unwrap_or(false)
            {
                Ok(())
            } else {
                Err(format!(
                    "watcher spawn requires a watcher-capable chatBackend provider; '{}' is not watcher-capable",
                    agent_cmd
                ))
            }
        }
        Some(crate::agent::provider::ProviderTransport::Pty) => Err(format!(
            "watcher spawn requires a watcher-capable chatBackend provider; '{}' is a PTY provider",
            agent_cmd
        )),
        None => Err(format!(
            "watcher spawn requires a watcher-capable chatBackend provider; '{}' is not a chatBackend provider",
            agent_cmd
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_launch_has_no_manager_bootstrap() {
        let spec = SpawnTabSpec::from_agent_params(SpawnAgentParams {
            execution_mode: None,
            launch_profile: None,
            context_files: None,
            context_skills: None,
            agent: Some("worker-provider".into()),
            role: Some("Worker".into()),
            task: Some("worker task fixture".into()),
            ..Default::default()
        });
        let params = spec.to_agent_params().unwrap();
        assert_eq!(params.role.as_deref(), Some("Worker"));
        assert!(params.manager_bootstrap.is_none());
        assert!(params.system_prompt.is_none());
        assert_eq!(
            crate::service::launch_delivery::fallback_delivery_spec(
                params
                    .manager_bootstrap
                    .as_ref()
                    .map(|value| value.compose())
                    .as_deref(),
                params.task.as_deref(),
                None,
            )
            .unwrap()
            .channel,
            crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput
        );
    }

    #[test]
    fn tab_name_contract_spawn_name_paths_keep_name_and_description_separate() {
        let spec = SpawnTabSpec::from_agent_params(SpawnAgentParams {
            execution_mode: None,
            launch_profile: None,
            context_files: None,
            context_skills: None,
            agent: Some("codex".into()),
            title: Some("Ada".into()),
            description: Some("Worker · rust-backend-dev · pending".into()),
            role: Some("Worker".into()),
            ..Default::default()
        });

        assert_eq!(spec.title.as_deref(), Some("Ada"));
        assert_eq!(
            spec.description.as_deref(),
            Some("Worker · rust-backend-dev · pending")
        );
        let params = spec.to_agent_params().unwrap();
        assert_eq!(params.title.as_deref(), Some("Ada"));
        assert_eq!(
            params.description.as_deref(),
            Some("Worker · rust-backend-dev · pending")
        );
    }

    #[test]
    fn assigned_worker_task_authority_reaches_pty_spec() {
        let mut params = SpawnAgentParams {
            execution_mode: None,
            launch_profile: None,
            context_files: None,
            context_skills: None,
            agent: Some("worker-provider".into()),
            role: Some("Worker".into()),
            plan_id: Some("assigned-plan".into()),
            task_id: Some("assigned-task".into()),
            plan_task: Some("assigned-task".into()),
            execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
            provider_reserve_pct: None,
            ..Default::default()
        };
        params.task_launch_authority = Some(crate::service::TaskLaunchAuthority {
            plan_id: "assigned-plan".into(),
            task_id: "assigned-task".into(),
            attempt_id: "attempt-assigned".into(),
            lane_base: Some("assigned-base".into()),
        });
        let spec = SpawnTabSpec::from_agent_params(params);
        let TabCommand::Agent(agent) = spec.command else {
            panic!("worker must use the PTY agent path");
        };

        assert_eq!(
            agent.extra_env.get("CODETERM_PLAN_ID").map(String::as_str),
            Some("assigned-plan")
        );
        assert_eq!(
            agent.extra_env.get("CODETERM_TASK_ID").map(String::as_str),
            Some("assigned-task")
        );
        assert_eq!(
            agent
                .extra_env
                .get("CODETERM_ATTEMPT_ID")
                .map(String::as_str),
            Some("attempt-assigned")
        );
        assert_eq!(
            agent
                .extra_env
                .get("CODETERM_LANE_BASE")
                .map(String::as_str),
            Some("assigned-base")
        );
    }

    #[test]
    fn roleless_spawn_does_not_promote_inherited_task_defaults() {
        let spec = SpawnTabSpec::from_agent_params(SpawnAgentParams {
            plan_id: Some("inherited-plan".into()),
            task_id: Some("inherited-task".into()),
            ..Default::default()
        });
        let TabCommand::Agent(agent) = spec.command else {
            panic!("probe must use the PTY agent path");
        };

        assert!(agent.extra_env.is_empty());
    }

    #[test]
    fn standalone_new_session_remains_no_starter() {
        let roleless = SpawnTabSpec::from_agent_params(SpawnAgentParams::default())
            .to_agent_params()
            .unwrap();
        assert_eq!(
            roleless.starter_prompt,
            crate::agent::provider::StarterPrompt::NoStarter
        );

        let rest = SpawnAgentParams::from_json(&serde_json::json!({"agent": "codex"})).unwrap();
        assert!(rest.role.is_none());
        assert!(rest.task.is_none());
        assert_eq!(
            rest.starter_prompt,
            crate::agent::provider::StarterPrompt::NoStarter
        );
    }

    #[test]
    fn bootstrap_user_creation_origin_survives_spawn_spec_roundtrip() {
        for user_created in [false, true] {
            let params = SpawnAgentParams {
                role: Some("Manager".into()),
                role_profile: Some("planner".into()),
                parent_tab_id: Some("orchestrator".into()),
                user_created,
                ..Default::default()
            };
            let spec = SpawnTabSpec::from_agent_params(params);
            let restored = spec.to_agent_launch_params(None).unwrap();
            assert_eq!(restored.user_created, user_created);
            assert_eq!(restored.parent_tab_id.as_deref(), Some("orchestrator"));
        }
    }

    #[test]
    fn fresh_team_creation_cardinality_survives_spawn_spec_roundtrip() {
        for (task, expected) in [
            (None, crate::agent::provider::StarterPrompt::NoStarter),
            (
                Some("assigned brief".to_string()),
                crate::agent::provider::StarterPrompt::AssignedTask,
            ),
        ] {
            let spec = SpawnTabSpec::from_agent_params(SpawnAgentParams {
                role: Some("Worker".into()),
                task: task.clone(),
                ..Default::default()
            });
            let json = serde_json::to_string(&spec).unwrap();
            let restored: SpawnTabSpec = serde_json::from_str(&json).unwrap();
            let params = restored.to_agent_params().unwrap();

            assert_eq!(params.role.as_deref(), Some("Worker"));
            assert_eq!(params.task, task);
            assert_eq!(params.starter_prompt, expected);
        }
    }

    #[test]
    fn host_provenance_survives_in_process_spec_roundtrip_but_never_the_wire() {
        let mut params = SpawnAgentParams {
            cwd: Some("/srv/lanes/a".into()),
            ..Default::default()
        };
        params.provisioned_cwd = Some("/srv/lanes/a".into());
        let spec = SpawnTabSpec::from_agent_params(params);

        let in_process = spec.to_agent_params().unwrap();
        assert_eq!(in_process.provisioned_cwd.as_deref(), Some("/srv/lanes/a"));

        let json = serde_json::to_string(&spec).unwrap();
        let restored: SpawnTabSpec = serde_json::from_str(&json).unwrap();
        let wire = restored.to_agent_params().unwrap();
        assert_eq!(wire.cwd.as_deref(), Some("/srv/lanes/a"));
        assert!(wire.provisioned_cwd.is_none());
    }

    #[test]
    fn worker_without_task_does_not_inherit_assigned_starter() {
        let worker = SpawnTabSpec::from_agent_params(SpawnAgentParams {
            role: Some("Worker".into()),
            ..Default::default()
        })
        .to_agent_params()
        .unwrap();

        assert_eq!(
            worker.starter_prompt,
            crate::agent::provider::StarterPrompt::NoStarter
        );
    }

    #[test]
    fn blank_task_never_becomes_assigned_starter() {
        assert_eq!(
            starter_prompt_for_creation(Some("Worker"), Some("   ")),
            crate::agent::provider::StarterPrompt::NoStarter
        );
    }

    #[test]
    fn team_attach_is_rejected_alongside_a_role_or_plan_task_binding() {
        let attach = |role: Option<&str>, plan_task: Option<&str>| SpawnAgentParams {
            account_namespace: None,
            account_id: Some("account-selected".into()),
            team_id: Some("team_alpha".into()),
            creator_tab_id: Some("tab_manager".into()),
            role: role.map(str::to_string),
            plan_task: plan_task.map(str::to_string),
            ..Default::default()
        };
        assert!(reject_team_with_binding(&attach(None, None)).is_ok());
        assert!(reject_team_with_binding(&attach(Some("Worker"), None)).is_err());
        assert!(reject_team_with_binding(&attach(None, Some("task_one"))).is_err());
    }

    #[test]
    fn a_spawn_without_a_team_never_trips_the_binding_guard() {
        assert!(reject_team_with_binding(&SpawnAgentParams {
            role: Some("Worker".into()),
            plan_task: Some("task_one".into()),
            ..Default::default()
        })
        .is_ok());
    }

    #[test]
    fn team_attach_fields_round_trip_through_the_tab_spec() {
        let spec = SpawnTabSpec::from_agent_params(SpawnAgentParams {
            account_id: Some("account-selected".into()),
            execution_mode: None,
            launch_profile: None,
            context_files: None,
            context_skills: None,
            agent: Some("claude".into()),
            team_id: Some("team_alpha".into()),
            creator_tab_id: Some("tab_manager".into()),
            detach_from_team: true,
            ..Default::default()
        });
        assert_eq!(spec.team_id.as_deref(), Some("team_alpha"));
        assert_eq!(spec.creator_tab_id.as_deref(), Some("tab_manager"));
        assert!(spec.detach_from_team);
        let params = spec.to_agent_params().unwrap();
        assert_eq!(params.account_id.as_deref(), Some("account-selected"));
        assert_eq!(params.team_id.as_deref(), Some("team_alpha"));
        assert_eq!(params.creator_tab_id.as_deref(), Some("tab_manager"));
        assert!(params.detach_from_team);
    }
}

#[cfg(test)]
#[path = "spawn_params/transport_tests.rs"]
mod transport_tests;
