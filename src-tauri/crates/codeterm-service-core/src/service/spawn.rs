use crate::service::MuxEmitCause;

use serde::{Deserialize, Serialize};

use super::orchestrator::launch_agent_in_background_with_cron;
use super::ServiceContext;
use crate::agent::registry::AgentRegistry;

#[cfg(test)]
pub(crate) use crate::service::startup_turn::visible_spawn_starter_prompt;
pub(crate) mod cron_launch;
#[path = "spawn_warnings.rs"]
mod spawn_warnings;
pub use spawn_warnings::merge as merge_spawn_warnings;

pub use super::spawn_cli::{create_cleared_agent_tab, provider_launch_preflight};
pub use super::spawn_params::chatbackend_spawn_config;
pub use super::spawn_params::reject_direct_watcher_chatbackend_config;
#[cfg(test)]
pub(crate) use super::spawn_params::validate_watcher_spawn_target;

#[path = "spawn_model.rs"]
mod spawn_model;
#[path = "spawn_model_catalogue.rs"]
pub(crate) mod spawn_model_catalogue;
pub use spawn_model::attach_planned_model;
pub use spawn_model::normalize_session_model;
pub use spawn_model::persist_model_launch_identity;
pub use spawn_model::resolve_fresh_agent_model;
pub use spawn_model::resolve_fresh_agent_model_with_notice;
pub use spawn_model::resolve_launch_model_with_notice;
pub use spawn_model::resolve_personal_chat_model_with_notice;
pub use spawn_model::CatalogBackgroundModelPort;
pub use spawn_model::ModelFallbackNotice;
pub use spawn_model_catalogue::{
    catalogue_lookup_model, catalogue_models_match, model_catalogue_capability,
    resolve_agent_model_selection, resolve_agent_model_selection_with_default,
    validate_agent_model, InvalidModelError,
};

#[path = "spawn_hidden_delivery.rs"]
mod spawn_hidden_delivery;
use crate::multiplexer::types::TabCloseReason;
pub(in crate::service) use spawn_hidden_delivery::deliver_hidden_pty_task;
use spawn_hidden_delivery::hidden_launch_args;

#[path = "spawn_identity.rs"]
mod spawn_identity;
#[path = "spawn_reasoning_effort.rs"]
mod spawn_reasoning_effort;
pub use spawn_identity::inherit_remote_origin_agent_spawn;
#[cfg(test)]
pub(crate) use spawn_identity::task_spawn_handle;
pub(crate) use spawn_identity::{
    inherit_remote_origin_from_callers, now_unix_secs, params_caller_tab_id, roleless_spawner,
    spawn_caller_tab_id, spec_caller_tab_id, stamp_launch_authority, task_binding_from_spawn,
};
pub use spawn_reasoning_effort::validate_agent_reasoning_effort;

#[path = "spawn_tab_identity.rs"]
mod spawn_tab_identity;

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct SpawnTabSpec {
    #[serde(default)]
    pub timeout: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub parent_tab_id: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub creator_tab_id: Option<String>,
    #[serde(default)]
    pub detach_from_team: bool,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default, skip)]
    pub task_description_managed: bool,
    #[serde(default)]
    pub purpose: crate::multiplexer::types::ShellPurpose,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub cmd: Option<String>,
    #[serde(default)]
    pub resume_lost_command: bool,
    #[serde(default)]
    pub visibility: TabVisibility,
    /// Audience axis for input-request notifications; declared here, never
    /// inferred from provider id, title, or prompt text.
    #[serde(default)]
    pub audience: crate::multiplexer::types::TabAudience,
    #[serde(default)]
    pub eager: bool,
    pub command: TabCommand,
    #[serde(skip)]
    pub chatbackend_launch: Option<Box<ChatBackendLaunchMetadata>>,
}

#[derive(Debug, Clone)]
pub struct ChatBackendLaunchMetadata {
    pub(crate) agent: AgentSpawnSpec,
    pub params: super::SpawnAgentParams,
    pub(crate) owner_linkage: Option<RuntimeOwnerLinkage>,
    pub(crate) runtime_fork: Option<RuntimeForkLaunch>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RuntimeForkLaunch {
    pub(crate) source_thread_id: String,
    pub(crate) turn_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RuntimeOwnerLinkage {
    CronRun {
        job_id: String,
        run_id: String,
    },
    StepRun {
        run_id: String,
        timeout_seconds: u64,
    },
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TabVisibility {
    #[default]
    Visible,
    Hidden,
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TabCommand {
    #[default]
    Shell,
    Agent(AgentSpawnSpec),
    /// A tab driven by a plugin's `chatBackend` capability — no PTY, no shell.
    ChatBackend {
        plugin_id: String,
        #[serde(default)]
        config: serde_json::Value,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        role_profile: Option<String>,
        #[serde(default)]
        can_spawn: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        watcher: Option<crate::multiplexer::types::WatcherSpec>,
    },
}

mod accounts;
mod agent_spec;
pub use agent_spec::AgentSpawnSpec;

pub(crate) fn should_default_agent_tab_to_chat(
    visibility: TabVisibility,
    provider_supports_chat_ui: bool,
) -> bool {
    visibility == TabVisibility::Visible && provider_supports_chat_ui
}

#[derive(Debug, Clone, Serialize)]
pub struct TabHandle {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_submission: Option<super::ShellCommandSubmission>,
    pub tab_id: String,
    pub pty_id: Option<String>,
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_fallback: Option<ModelFallbackNotice>,
    /// Advisory workspace tab-budget nudge (task_4d649dfd). Set once the
    /// post-create workspace tab count crosses the soft budget. Never blocks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget_notice: Option<super::tab_budget::TabBudgetNotice>,
}

impl ServiceContext {
    pub fn spawn_tab(&self, spec: SpawnTabSpec) -> Result<TabHandle, String> {
        self.spawn_tab_with_ready(spec, None)
    }

    pub fn spawn_tab_with_ready(
        &self,
        spec: SpawnTabSpec,
        ready_tx: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
    ) -> Result<TabHandle, String> {
        self.spawn_tab_with_ready_and_state_change(spec, ready_tx, true)
    }

    pub(crate) fn spawn_tab_with_ready_and_state_change(
        &self,
        mut spec: SpawnTabSpec,
        ready_tx: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
        emit_state_change: bool,
    ) -> Result<TabHandle, String> {
        let _neighbor_launch = self.neighbor_tab_launch_guard(&spec)?;
        self.neighbors().prepare_neighbor_tab_spawn(&mut spec)?;
        let (context, _account_reservation) = accounts::prepare(self, &mut spec)?;
        codeterm_plugin::provider_account::with_context(context, || {
            self.spawn_tab_prepared(spec, ready_tx, emit_state_change)
        })
    }

    fn spawn_tab_prepared(
        &self,
        mut spec: SpawnTabSpec,
        ready_tx: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
        emit_state_change: bool,
    ) -> Result<TabHandle, String> {
        if !matches!(&spec.command, TabCommand::Shell) {
            self.validate_spawn_tab_workspace(&spec)?;
            self.validate_request_cwd(
                spec.workspace_id.as_deref(),
                spec.parent_tab_id
                    .as_deref()
                    .or(spec.creator_tab_id.as_deref()),
                spec.cwd.as_deref(),
            )?;
        }
        if let TabCommand::Agent(agent) = &spec.command {
            if super::agent_runtime::engine::requested(self, &agent.provider) {
                spec.route_agent_to_chatbackend()?;
            }
        }
        spawn_tab_identity::prepare_tab_identity(&mut spec)?;
        match (&spec.visibility, &spec.command) {
            (TabVisibility::Visible, TabCommand::Agent(_)) => {
                self.spawn_visible_agent_impl(spec, ready_tx)
            }
            (TabVisibility::Hidden, TabCommand::Agent(_)) => self.spawn_hidden_agent_impl(spec),
            (TabVisibility::Visible, TabCommand::Shell) => self.spawn_visible_shell_impl(spec),
            (TabVisibility::Hidden, TabCommand::Shell) => self.spawn_hidden_shell_impl(spec),
            (_, TabCommand::ChatBackend { .. }) => {
                self.spawn_chatbackend_with_ready(spec, emit_state_change, ready_tx)
            }
        }
    }
}

impl ServiceContext {
    pub(crate) fn spawn_visible_agent_impl(
        &self,
        spec: SpawnTabSpec,
        ready_tx: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
    ) -> Result<TabHandle, String> {
        let taskless_authorized_gates = spec
            .chatbackend_launch
            .as_ref()
            .map(|launch| launch.params.authorized_gates.clone())
            .unwrap_or_default();
        let agent = match &spec.command {
            TabCommand::Agent(a) => a.clone(),
            _ => return Err("spawn_visible_agent_impl called without Agent command".into()),
        };
        if let Some(ref role_str) = agent.role {
            ServiceContext::parse_role(role_str)?;
        }

        let default_provider = self.configuration().general_agent.agent_provider;
        let model_selection = resolve_agent_model_selection(
            &self.agent_registry,
            (!agent.provider.trim().is_empty()).then_some(agent.provider.as_str()),
            agent.model.as_deref(),
            &default_provider,
        )
        .map_err(|error| error.to_string())?;
        let agent_cmd = model_selection.provider_id;
        let requested_model = model_selection.model;
        let permission_bypass_authorization =
            super::permission_policy::spawn_permission_bypass_for_launch(
                self,
                &agent_cmd,
                agent.role.as_deref() == Some("Worker"),
                spec.chatbackend_launch
                    .as_ref()
                    .is_some_and(|metadata| metadata.params.sandbox.is_some()),
                spec.chatbackend_launch
                    .as_ref()
                    .map(|launch| &launch.params),
            )?;
        let permission_bypass = permission_bypass_authorization.is_some();

        self.require_agent_provider_ready(&agent_cmd)?;
        let clearance =
            provider_launch_preflight(&self.agent_registry, &agent_cmd, permission_bypass)
                .map_err(|e| e.to_string())?;
        let cli_warning = clearance.warning.clone();
        if let Some(ref warning) = cli_warning {
            log::warn!("[spawn] {}", warning);
        }
        let mut model_resolution = resolve_launch_model_with_notice(
            super::provider_accounts::attendance::spec_opens_personal_chat(self, &spec),
            &self.configuration(),
            &self.agent_registry,
            &agent_cmd,
            requested_model,
            agent.resume_session_id.as_deref(),
        );
        attach_planned_model(&mut model_resolution, agent.planned_model.as_deref());
        let launch_model = model_resolution.model.clone();
        validate_agent_model(&self.agent_registry, &agent_cmd, launch_model.as_deref())
            .map_err(|error| error.to_string())?;
        validate_agent_reasoning_effort(
            &self.agent_registry,
            &agent_cmd,
            launch_model.as_deref(),
            agent.reasoning_effort.as_deref(),
        )?;
        super::unattended_launch::preflight(
            &self.agent_registry,
            &agent.unattended_launch(&agent_cmd, launch_model.as_deref(), permission_bypass),
        )?;
        if let Some(ref notice) = model_resolution.fallback_notice {
            self.notify_model_fallback(notice);
        }

        let resolved_ws = self.resolve_guarded_agent_workspace_for_spec(&spec)?;
        let (ws_id, ws_cwd, ws_provisioned_cwd) =
            (resolved_ws.id, resolved_ws.cwd, resolved_ws.provisioned_cwd);

        // Authorized before the tab exists: a non-member caller must never leave
        // an orphan agent behind.
        let team_resolution = super::team_membership::resolve_agent_team_attachment(
            &self.mux.read(),
            spec.team_id.as_deref(),
            spec.creator_tab_id.as_deref(),
            &ws_id,
            spec.detach_from_team,
            agent.role.is_some(),
        )?;
        let team_attachment = team_resolution.attachment;

        let (resolved_cwd, cwd_warning) = Self::resolve_agent_cwd(&spec.cwd, &ws_cwd);
        let warning = merge_spawn_warnings(
            merge_spawn_warnings(
                merge_spawn_warnings(cwd_warning, cli_warning),
                model_resolution.warning.clone(),
            ),
            team_resolution.warning,
        );

        let default_chat_view = should_default_agent_tab_to_chat(
            spec.visibility,
            self.agent_registry
                .with_provider(&agent_cmd, |p| p.supports_chat_ui())
                .unwrap_or(false),
        );
        let tab_created_by_spawn = agent.existing_tab_id.is_none();

        let cron_launch = self.claim_cron_allocation_from_spec(&spec)?;
        let gate = self.limit_gate();
        let tab_id = {
            let mut mux = self.mux.write();
            let result = match agent.existing_tab_id.as_deref() {
                Some(existing) => mux.claim_existing_tab(&ws_id, existing)?,
                None => create_cleared_agent_tab(&mut mux, &ws_id, &clearance, &gate)?,
            };
            if let Some(ref dir) = resolved_cwd {
                if let Some(tab) = mux.get_tab_mut(&result) {
                    tab.cwd = Some(dir.clone());
                }
            }
            let provisioned_cwd = agent.provisioned_cwd.clone().or_else(|| {
                super::directory_trust::inherited_workspace_provenance(
                    resolved_cwd.as_deref(),
                    ws_provisioned_cwd.as_deref(),
                )
            });
            if let Some(provisioned_cwd) = provisioned_cwd {
                if let Some(tab) = mux.get_tab_mut(&result) {
                    tab.provisioned_cwd = Some(provisioned_cwd);
                }
            }
            if let Some(tab) = mux.get_tab_mut(&result) {
                tab.restorable_launch.account_id = agent.account_id.clone();
                tab.restorable_launch.account_namespace = agent.account_namespace.clone();
                tab.role_profile = agent.role_profile.clone();
                if let Some(metadata) = &spec.chatbackend_launch {
                    stamp_launch_authority(tab, &metadata.params);
                }
                tab.taskless_authorized_gates = taskless_authorized_gates.clone();
                tab.audience = spec.audience;
            }
            spec.apply_pty_agent_identity(&mut mux, &result, agent.agent_name.as_deref());
            inherit_remote_origin_from_callers(
                &mut mux,
                &result,
                &[
                    agent.spawned_by_tab_id.as_deref(),
                    spec.creator_tab_id.as_deref(),
                    spec.parent_tab_id.as_deref(),
                ],
            );
            if let Some(tab) = mux.get_tab_mut(&result) {
                agent.apply_report_target(tab);
            }
            if let Some(ref sb) = agent.spawned_by_tab_id {
                if !sb.is_empty() {
                    if let Some(tab) = mux.get_tab_mut(&result) {
                        tab.spawned_by_tab_id = Some(sb.clone());
                    }
                }
            }
            if let Some(ref wid) = agent.worker_id {
                if let Some(tab) = mux.get_tab_mut(&result) {
                    tab.worker_id = Some(wid.clone());
                }
            }
            if let Some(tab) = mux.get_tab_mut(&result) {
                tab.auto_approve = permission_bypass;
            }
            if default_chat_view {
                if let Some(tab) = mux.get_tab_mut(&result) {
                    tab.chat_view = true;
                }
            }
            if agent.activate.unwrap_or(false) {
                mux.set_tab_focus_requested(&result, true);
            }
            result
        };

        // Identity before authority: a role without a launchable provider
        // restores as a role-bearing shell.
        self.set_and_lock_tab_agent_type_from(
            &tab_id,
            agent_cmd.clone(),
            crate::session::lifecycle::AgentTypeWriteOrigin::Spawn,
            agent.spawned_by_tab_id.as_deref(),
        );
        let task_identity = super::worker_ack::startup_task_identity_from_env(&agent.extra_env);
        let user_created = spec
            .chatbackend_launch
            .as_ref()
            .is_some_and(|metadata| metadata.params.user_created);
        let startup_supervised = !user_created
            && !agent.remote_task_bound
            && self.prepare_agent_startup_supervision(
                &tab_id,
                spec.parent_tab_id
                    .as_deref()
                    .or(agent.spawned_by_tab_id.as_deref())
                    .or(spec.creator_tab_id.as_deref()),
                task_identity.clone(),
            );
        if task_identity.is_some() && !startup_supervised && !agent.remote_task_bound {
            if tab_created_by_spawn {
                self.rollback_provisional_tab_via_close(&tab_id);
            }
            self.emit_state_changed(MuxEmitCause::TabLifecycle);
            return Err(format!(
                "task-bound dispatch for Tab {tab_id} could not register a startup supervisor"
            ));
        }
        // `can_spawn` is only forced when the caller explicitly passed
        // --can-spawn (Some), preserving the kind's default.
        if let Some(ref role_str) = agent.role {
            if let Err(e) = self.set_tab_role_with_profile(
                &tab_id,
                role_str,
                agent.role_profile.as_deref(),
                spec.parent_tab_id.as_deref(),
                agent.can_spawn,
            ) {
                if tab_created_by_spawn {
                    self.rollback_provisional_tab_via_close(&tab_id);
                }
                self.emit_state_changed(MuxEmitCause::TabLifecycle);
                return Err(e);
            }
            if role_str == "Worker" || role_str == "Manager" {
                if let Some(ref parent) = spec.parent_tab_id {
                    if let Err(e) = self
                        .orchestration()
                        .expect_spawn_parent_link(&tab_id, parent)
                    {
                        if tab_created_by_spawn {
                            self.rollback_provisional_tab_via_close(&tab_id);
                        }
                        self.emit_state_changed(MuxEmitCause::TabLifecycle);
                        return Err(e);
                    }
                }
            }
        } else {
            // Roleless spawn: bind the spawner as parent and audit it, so the
            // pane is never untracked and unattributable.
            let spawner = roleless_spawner(&agent, &spec);
            if let Some(ref parent) = spawner {
                let mut mux = self.mux.write();
                if let Some(tab) = mux.get_tab_mut(&tab_id) {
                    if tab.parent_tab_id.is_none() && tab.report_target_tab_id.is_none() {
                        tab.parent_tab_id = Some(parent.clone());
                    }
                }
                let _ = mux.mark_roleless_tracked(&tab_id);
            } else {
                let _ = self.mux.write().mark_roleless_tracked(&tab_id);
            }
            if let Some(parent) = spawner {
                let title = self
                    .mux
                    .read()
                    .get_tab(&tab_id)
                    .map(|t| t.title.clone())
                    .unwrap_or_default();
                self.report_store.lock().record_spawn_audit(
                    &parent,
                    &tab_id,
                    &title,
                    now_unix_secs(),
                );
            }
        }
        // After role placement, which owns parent/team for a roled tab, and
        // before launch so the PTY inherits CODETERM_TEAM_ID.
        if let Some(attachment) = &team_attachment {
            let applied = {
                let mut mux = self.mux.write();
                super::team_membership::apply_agent_team_attachment(
                    &mut mux,
                    attachment,
                    &tab_id,
                    spec.parent_tab_id.as_deref(),
                )
            };
            if let Err(error) = applied {
                if tab_created_by_spawn {
                    let _ = self
                        .mux
                        .write()
                        .close_tab_with_reason(&tab_id, TabCloseReason::SpawnRollback);
                }
                self.emit_state_changed(MuxEmitCause::TabLifecycle);
                return Err(error);
            }
        }
        if let Some(binding) = task_binding_from_spawn(&agent) {
            let mut mux = self.mux.write();
            if binding.attempt_id.is_none() {
                let _ = mux.set_task_binding_once(&tab_id, binding);
            } else if let Some(tab) = mux.get_tab_mut(&tab_id) {
                // The launch compares this binding, so an attempt is written before it starts.
                tab.task_binding = Some(binding);
            }
        }
        if cron_launch.is_none() {
            if let Err(error) = self.ensure_agent_pad(&tab_id) {
                if tab_created_by_spawn {
                    self.rollback_provisional_tab(&ws_id, &tab_id);
                }
                return Err(error);
            }
        }
        if let Some(tab) = self.mux.write().get_tab_mut(&tab_id) {
            persist_model_launch_identity(tab, agent.planned_model.as_deref(), &model_resolution);
            super::reasoning_effort::persist_launch_identity(
                tab,
                agent.planned_reasoning_effort.as_deref(),
                agent.reasoning_effort.as_deref(),
            );
        }
        let launch_session_id = if agent.resume_session_id.is_none() {
            self.agent_registry
                .with_provider(&agent_cmd, |p| p.session_id_injection())
                .filter(|mode| !matches!(mode, crate::agent::provider::SessionIdInjection::None))
                .map(|_| uuid::Uuid::new_v4().to_string())
        } else {
            None
        };
        if agent.fork_session {
            if let Some(tab) = self.mux.write().get_tab_mut(&tab_id) {
                tab.fork_source_session_id = agent.resume_session_id.clone();
            }
        } else if let Some(ref sid) = agent.resume_session_id {
            self.set_agent_session_id(&tab_id, Some(sid.clone()));
        } else if let Some(ref sid) = launch_session_id {
            self.set_agent_session_id(&tab_id, Some(sid.clone()));
        }
        self.emit_state_changed(MuxEmitCause::TabLifecycle);

        let preamble_wrapped_task = agent.task.as_ref().map(|t| {
            if let Some(ref preamble) = agent.task_preamble {
                format!("{}{}", preamble, t)
            } else {
                t.clone()
            }
        });
        let startup_handshake = crate::service::launch_delivery::startup_starter_prompt_for_class(
            startup_supervised,
            task_identity.is_some(),
            self.agent_registry
                .with_provider(&agent_cmd, |provider| provider.is_tool_less())
                .unwrap_or(false),
            true,
        );
        let mut legacy_params = spec.to_agent_launch_params(resolved_cwd.clone())?;
        let input_provider = self.agent_registry.provider_arc(&agent_cmd);
        let spawn_input = crate::service::launch_delivery::prepare_spawn_input(
            input_provider.as_deref(),
            agent.role.as_deref(),
            preamble_wrapped_task.as_deref(),
            legacy_params.starter_prompt,
            startup_handshake,
            |task| {
                self.spawn_task_message(&tab_id, task)
                    .unwrap_or_else(|| task.to_string())
            },
        );
        legacy_params.starter_prompt = spawn_input.starter_prompt;
        let role_suffixed_task = super::orchestrator::provider_launch_task(
            &self.agent_registry,
            &agent_cmd,
            spawn_input.provider_task,
            agent.role.as_deref(),
            agent.role_profile.as_deref(),
            self.mux
                .read()
                .get_tab(&tab_id)
                .and_then(|tab| tab.team_id.clone())
                .as_deref(),
        );
        let role_suffixed_task =
            role_suffixed_task.map(|task| self.spawn_task_message(&tab_id, &task).unwrap_or(task));
        super::restored_launch::capture_tab_launch_parameters(
            &self.mux,
            &tab_id,
            &self.agent_registry,
            super::restored_launch::RestorableLaunchCapture {
                provider_id: &agent_cmd,
                requested_model: model_resolution.requested_model.clone(),
                model: launch_model.clone(),
                reasoning_effort: agent.reasoning_effort.clone(),
                args: (!agent.extra_args.is_empty()).then(|| agent.extra_args.clone()),
                agent_name: agent.agent_name.clone(),
                task: agent.task.as_deref(),
                role: agent.role.as_deref(),
                role_profile: agent.role_profile.as_deref(),
                permission_bypass_requested: permission_bypass,
            },
        );
        legacy_params.skip_permissions = Some(permission_bypass);
        legacy_params.permission_bypass_authorization = permission_bypass_authorization;
        legacy_params.model = launch_model;
        legacy_params.structured_prompt_server =
            crate::service::structured_prompt::ensure_for_spawn(
                self,
                &agent_cmd,
                &tab_id,
                &resolved_cwd.clone().unwrap_or_default(),
            );
        let fallback_spec = spawn_input.fallback_spec(
            None,
            role_suffixed_task.as_deref(),
            self.agent_registry
                .with_provider(&agent_cmd, |provider| {
                    provider.starter_prompt_text(legacy_params.starter_prompt)
                })
                .flatten()
                .as_deref(),
        );
        if let Some(spec) = fallback_spec.as_ref() {
            if let Err(error) =
                self.create_pending_delivery(&tab_id, spec.channel.clone(), &spec.payload)
            {
                if tab_created_by_spawn {
                    let _ = self.close_tab_with_reason(&tab_id, TabCloseReason::SpawnRollback);
                }
                return Err(error.to_string());
            }
        }
        let launch_cmd = visible_agent_launch_command_for_service(
            self,
            &tab_id,
            &agent_cmd,
            &legacy_params,
            role_suffixed_task.as_deref(),
            launch_session_id.as_deref(),
            &self.agent_registry,
        );
        if launch_cmd.trim().is_empty() {
            return Err(self.rollback_empty_agent_launch_if_created(
                &tab_id,
                &agent_cmd,
                tab_created_by_spawn,
            ));
        }
        let startup_turn = crate::service::startup_turn::resolve(
            &self.agent_registry,
            &agent_cmd,
            legacy_params.starter_prompt,
            fallback_spec.as_ref(),
            role_suffixed_task.as_deref(),
            false,
            spawn_input.confirmed_first_turn.as_deref(),
        );
        launch_agent_in_background_with_cron(
            self.clone(),
            tab_id.clone(),
            launch_cmd,
            agent_cmd.clone(),
            crate::service::launch_diagnostics::AgentLaunchOrigin::VisibleSpawn,
            startup_turn.first_turn_will_be_delivered,
            startup_turn.expected_turn,
            role_suffixed_task,
            fallback_spec,
            agent.extra_env.clone(),
            task_identity,
            ready_tx,
            cron_launch,
        )?;

        self.record_kpi_tab_created(&tab_id, crate::agent::kpi_ledger::TabCreatedKind::Agent);
        let budget_notice = self.workspace_tab_budget_notice(&ws_id);
        Ok(TabHandle {
            command_submission: None,
            tab_id,
            pty_id: None,
            workspace_id: ws_id,
            description: spec.description,
            worker_id: agent.worker_id.clone(),
            warning,
            model_fallback: model_resolution.fallback_notice,
            budget_notice,
        })
    }

    pub(crate) fn spawn_hidden_agent_impl(&self, spec: SpawnTabSpec) -> Result<TabHandle, String> {
        let taskless_authorized_gates = spec
            .chatbackend_launch
            .as_ref()
            .map(|launch| launch.params.authorized_gates.clone())
            .unwrap_or_default();
        let agent = match &spec.command {
            TabCommand::Agent(a) => a.clone(),
            _ => return Err("spawn_hidden_agent_impl called without Agent command".into()),
        };

        if agent.provider.is_empty() {
            return Err("AgentSpawnSpec.provider is required for hidden spawns".into());
        }
        let model_selection = resolve_agent_model_selection(
            &self.agent_registry,
            Some(&agent.provider),
            agent.model.as_deref(),
            &agent.provider,
        )
        .map_err(|error| error.to_string())?;
        self.require_agent_provider_ready(&agent.provider)?;
        let permission_bypass_authorization =
            super::permission_policy::spawn_permission_bypass_for_launch(
                self,
                &agent.provider,
                agent.role.as_deref() == Some("Worker"),
                spec.chatbackend_launch
                    .as_ref()
                    .is_some_and(|metadata| metadata.params.sandbox.is_some()),
                spec.chatbackend_launch
                    .as_ref()
                    .map(|launch| &launch.params),
            )?;
        let permission_bypass = permission_bypass_authorization.is_some();
        let clearance =
            provider_launch_preflight(&self.agent_registry, &agent.provider, permission_bypass)
                .map_err(|e| e.to_string())?;
        let cli_warning = clearance.warning.clone();
        if let Some(ref warning) = cli_warning {
            log::warn!("[spawn.hidden] {}", warning);
        }
        let mut model_resolution = resolve_fresh_agent_model_with_notice(
            &self.configuration(),
            &self.agent_registry,
            &agent.provider,
            model_selection.model,
            agent.resume_session_id.as_deref(),
        );
        attach_planned_model(&mut model_resolution, agent.planned_model.as_deref());
        let launch_model = model_resolution.model.clone();
        validate_agent_model(
            &self.agent_registry,
            &agent.provider,
            launch_model.as_deref(),
        )
        .map_err(|error| error.to_string())?;
        let provider_key_env = self
            .model_provider_launch_env_for_model(&agent.provider, launch_model.as_deref())
            .map_err(|e| e.to_string())?;
        validate_agent_reasoning_effort(
            &self.agent_registry,
            &agent.provider,
            launch_model.as_deref(),
            agent.reasoning_effort.as_deref(),
        )?;
        super::unattended_launch::preflight(
            &self.agent_registry,
            &agent.unattended_launch(&agent.provider, launch_model.as_deref(), permission_bypass),
        )?;
        if let Some(ref notice) = model_resolution.fallback_notice {
            self.notify_model_fallback(notice);
        }

        let ws_id = {
            let mux = self.mux.read();
            spec.workspace_id
                .clone()
                .or_else(|| mux.snapshot().active_workspace_id.clone())
                .or_else(|| mux.list_workspaces().first().map(|w| w.id.clone()))
                .ok_or("No workspace for hidden spawn")?
        };
        let (ws_cwd, ws_provisioned_cwd) = {
            let mux = self.mux.read();
            let workspace = mux.get_workspace(&ws_id);
            (
                workspace.and_then(|ws| ws.cwd.clone()),
                workspace.and_then(|ws| ws.provisioned_cwd.clone()),
            )
        };
        let resolved_cwd = spec
            .cwd
            .clone()
            .or(ws_cwd)
            .map(|cwd| ServiceContext::normalize_resolved_agent_cwd(&cwd));

        let allocation = if let Some(RuntimeOwnerLinkage::CronRun { job_id, run_id }) = spec
            .chatbackend_launch
            .as_ref()
            .and_then(|launch| launch.owner_linkage.as_ref())
        {
            let cron = self
                .try_ext::<crate::CronState>()
                .ok_or("Cron state unavailable before hidden provisional allocation")?;
            self.run_watcher
                .reserve_cron_slot(self, cron, job_id, run_id)?;
            Some(cron_launch::CronAllocation::claim(self, job_id, run_id)?)
        } else {
            None
        };
        let gate = self.limit_gate();
        let (tab_id, original) = {
            let mut mux = self.mux.write();
            let result = create_cleared_agent_tab(&mut mux, &ws_id, &clearance, &gate)?;
            spec.apply_pty_agent_identity(&mut mux, &result, agent.agent_name.as_deref());
            inherit_remote_origin_from_callers(
                &mut mux,
                &result,
                &[
                    agent.spawned_by_tab_id.as_deref(),
                    spec.creator_tab_id.as_deref(),
                    spec.parent_tab_id.as_deref(),
                ],
            );
            if let Some(tab) = mux.get_tab_mut(&result) {
                tab.restorable_launch.account_id = agent.account_id.clone();
                tab.restorable_launch.account_namespace = agent.account_namespace.clone();
                tab.hidden = true;
                tab.show_in_tabbar = false;
                tab.audience = spec.audience;
                tab.role_profile = agent.role_profile.clone();
                if let Some(metadata) = &spec.chatbackend_launch {
                    stamp_launch_authority(tab, &metadata.params);
                }
                tab.taskless_authorized_gates = taskless_authorized_gates.clone();
                if let Some(ref wid) = agent.worker_id {
                    tab.worker_id = Some(wid.clone());
                }
                tab.auto_approve = permission_bypass;
                if let Some(ref dir) = resolved_cwd {
                    tab.cwd = Some(dir.clone());
                }
                tab.provisioned_cwd = agent.provisioned_cwd.clone().or_else(|| {
                    super::directory_trust::inherited_workspace_provenance(
                        resolved_cwd.as_deref(),
                        ws_provisioned_cwd.as_deref(),
                    )
                });
                persist_model_launch_identity(
                    tab,
                    agent.planned_model.as_deref(),
                    &model_resolution,
                );
                super::reasoning_effort::persist_launch_identity(
                    tab,
                    agent.planned_reasoning_effort.as_deref(),
                    agent.reasoning_effort.as_deref(),
                );
                agent.apply_report_target(tab);
                if let Some(ref sb) = agent.spawned_by_tab_id {
                    if !sb.is_empty() {
                        tab.spawned_by_tab_id = Some(sb.clone());
                    }
                }
            }
            let original = spec
                .chatbackend_launch
                .as_ref()
                .and_then(|launch| launch.owner_linkage.as_ref())
                .and_then(|linkage| {
                    if !matches!(
                        linkage,
                        crate::service::spawn::RuntimeOwnerLinkage::CronRun { .. }
                    ) {
                        return None;
                    }
                    Some((mux.get_tab(&result)?.clone(), linkage.clone()))
                });
            (result, original)
        };
        let provisional = allocation
            .zip(original)
            .map(|(allocation, (expected, linkage))| {
                self.capture_allocated_cron_generation(&expected, &linkage)
                    .map(|owner| allocation.captured(owner))
            })
            .transpose()?;
        if let Some(provisional) = &provisional {
            provisional.prepare()?;
        }

        self.set_and_lock_tab_agent_type_from(
            &tab_id,
            agent.provider.clone(),
            crate::session::lifecycle::AgentTypeWriteOrigin::Spawn,
            agent.spawned_by_tab_id.as_deref(),
        );
        let launch_session_id = if agent.resume_session_id.is_none() {
            self.agent_registry
                .with_provider(&agent.provider, |p| p.session_id_injection())
                .filter(|mode| !matches!(mode, crate::agent::provider::SessionIdInjection::None))
                .map(|_| uuid::Uuid::new_v4().to_string())
        } else {
            None
        };
        if agent.fork_session {
            if let Some(tab) = self.mux.write().get_tab_mut(&tab_id) {
                tab.fork_source_session_id = agent.resume_session_id.clone();
            }
        } else if let Some(ref sid) = agent.resume_session_id {
            self.set_agent_session_id(&tab_id, Some(sid.clone()));
        } else if let Some(ref sid) = launch_session_id {
            self.set_agent_session_id(&tab_id, Some(sid.clone()));
        }

        let mut env_vars = self.tab_env(&tab_id)?;
        env_vars.insert("CODETERM_TAB_ID".into(), tab_id.clone());
        if let Some(provisional) = &provisional {
            provisional.pad()?;
        }
        let agent_pad = self.ensure_agent_pad(&tab_id).inspect_err(|_| {
            if provisional.is_none() {
                self.rollback_provisional_tab(&ws_id, &tab_id);
            }
        })?;
        env_vars.insert("CODETERM_PAD_DIR".into(), agent_pad.env_value());
        let binding_nonce = self.ensure_session_binding_nonce(&tab_id);
        env_vars.insert(
            "CODETERM_SESSION_BINDING_NONCE".into(),
            binding_nonce.clone(),
        );
        if let Some(ref wid) = agent.worker_id {
            env_vars.insert("CODETERM_WORKER_ID".into(), wid.clone());
        }
        env_vars.insert(
            "CODETERM_SOCKET_PATH".into(),
            crate::paths::socket_display_path(),
        );
        let api_cfg = self.configuration().api;
        let (api_url, api_port) = crate::config::api_callback_url(&api_cfg);
        env_vars.insert("CODETERM_API_URL".into(), api_url);
        env_vars.insert("CODETERM_API_PORT".into(), api_port);
        for (k, v) in &agent.extra_env {
            env_vars.insert(k.clone(), v.clone());
        }
        env_vars.extend(provider_key_env);
        env_vars.extend(self.tab_env(&tab_id)?);
        crate::service::launch_diagnostics::log_launch_environment(
            "provider_spawn",
            &tab_id,
            &env_vars,
        );

        let original_cron = provisional.as_ref().map(|owner| owner.owner().clone());
        let pty_id = match self.link_hidden_agent_cron_pty(
            &tab_id,
            resolved_cwd,
            env_vars,
            original_cron.as_ref(),
        ) {
            Ok(pty_id) => pty_id,
            Err(error) => {
                if provisional.is_none() {
                    let _ = self.revoke_agent_pad(&tab_id);
                    self.rollback_provisional_tab(&ws_id, &tab_id);
                }
                return Err(error);
            }
        };
        let assignment = agent.task.as_ref().map(|task| {
            if let Some(ref preamble) = agent.task_preamble {
                format!("{preamble}{task}")
            } else {
                task.clone()
            }
        });
        let wrapped_task = crate::service::orchestrator::provider_launch_task(
            &self.agent_registry,
            &agent.provider,
            assignment.as_deref(),
            agent.role.as_deref(),
            agent.role_profile.as_deref(),
            self.mux
                .read()
                .get_tab(&tab_id)
                .and_then(|tab| tab.team_id.clone())
                .as_deref(),
        );
        let wrapped_task = if self
            .agent_registry
            .with_provider(&agent.provider, |provider| provider.is_tool_less())
            .unwrap_or(false)
        {
            wrapped_task.map(|task| self.spawn_task_message(&tab_id, &task).unwrap_or(task))
        } else {
            wrapped_task
        };
        let relay_nonce = {
            self.mux
                .read()
                .get_tab(&tab_id)
                .and_then(|tab| tab.session_binding_nonce.clone())
        };
        if let Some(nonce) = relay_nonce {
            self.arm_spawn_reply_relay(&tab_id, &nonce);
        }
        // later (after the cron registry links tab→run).
        if let Some(ref worker_id) = agent.worker_id {
            let mem_cfg = self.configuration().memory;
            let intent = self
                .workers
                .get(worker_id)
                .map(|w| w.intent.clone())
                .unwrap_or_default();
            let timeout = crate::mem::worker_deadline::worker_deadline_secs(&intent, &mem_cfg);
            log::info!(
                "[run-watcher] register worker={} intent='{}' timeout={}s",
                worker_id,
                intent,
                timeout
            );
            self.run_watcher.register(
                self.clone(),
                pty_id.clone(),
                tab_id.clone(),
                crate::agent::run_watcher::AgentRunKind::MemWorker {
                    worker_id: worker_id.clone(),
                },
                timeout,
                wrapped_task.clone(),
            );
        }
        self.emit_state_changed(MuxEmitCause::TabLifecycle);

        let model_args =
            hidden_launch_args(self, &tab_id, &agent, &launch_model, permission_bypass);

        let svc_outer = std::sync::Arc::new(self.clone());
        let tab_id_outer = tab_id.clone();
        let pty_id_outer = pty_id.clone();
        let provider = agent.provider.clone();
        let launch_session_id = launch_session_id.clone();
        let task_for_thread = wrapped_task.clone();
        let role_for_thread = agent.role.clone();
        let role_profile_for_thread = agent.role_profile.clone();
        let cron_run = agent.launch_purpose == super::unattended_launch::LaunchPurpose::CronRun;
        let pty_input_task = self
            .agent_registry
            .with_provider(&provider, |p| {
                super::spawn_hidden_launch::first_turn(
                    matches!(
                        super::launch_delivery::mode_for_descriptor(&p.system_prompt_delivery()),
                        super::launch_delivery::LaunchDeliveryMode::SystemPrompt
                    ),
                    matches!(
                        p.task_delivery(),
                        crate::agent::provider::TaskDelivery::InlineFlag
                    ),
                    wrapped_task.as_deref(),
                    p.starter_prompt_text(crate::agent::provider::StarterPrompt::AssignedTask)
                        .as_deref(),
                )
            })
            .flatten();
        if let Some(provisional) = provisional {
            provisional.transfer();
        }
        super::spawn_hidden_launch::start(
            svc_outer,
            super::spawn_hidden_launch::HiddenLaunch {
                tab_id: tab_id_outer,
                pty_id: pty_id_outer,
                provider,
                launch_session_id,
                task: task_for_thread,
                model_args,
                role: role_for_thread,
                role_profile: role_profile_for_thread,
                pty_input_task,
                permission_bypass,
                cron_run,
            },
        );

        self.record_kpi_tab_created(&tab_id, crate::agent::kpi_ledger::TabCreatedKind::Agent);
        let budget_notice = self.workspace_tab_budget_notice(&ws_id);
        Ok(TabHandle {
            command_submission: None,
            tab_id,
            pty_id: Some(pty_id),
            workspace_id: ws_id,
            description: spec.description,
            worker_id: agent.worker_id.clone(),
            warning: merge_spawn_warnings(cli_warning, model_resolution.warning.clone()),
            model_fallback: model_resolution.fallback_notice,
            budget_notice,
        })
    }
}

/// A visible launch carries a minted marker so a hook-less provider still binds
/// its own session.
#[cfg(test)]
fn visible_agent_launch_command(
    tab_id: &str,
    agent_cmd: &str,
    params: &super::SpawnAgentParams,
    task: Option<&str>,
    injected_session_id: Option<&str>,
    registry: &AgentRegistry,
) -> String {
    super::launch_session_detection::marked_agent_command(
        tab_id,
        agent_cmd,
        params,
        task,
        injected_session_id,
        registry,
    )
}

fn visible_agent_launch_command_for_service(
    service: &ServiceContext,
    tab_id: &str,
    agent_cmd: &str,
    params: &super::SpawnAgentParams,
    task: Option<&str>,
    injected_session_id: Option<&str>,
    registry: &AgentRegistry,
) -> super::orchestrator::PreparedAgentCommand {
    super::launch_session_detection::marked_prepared_agent_command_for_service(
        service,
        tab_id,
        agent_cmd,
        params,
        task,
        injected_session_id,
        registry,
    )
}

#[cfg(test)]
#[path = "spawn_tests.rs"]
pub mod tests;

#[cfg(test)]
#[path = "spawn_tests_chatbackend.rs"]
mod tests_chatbackend;

#[cfg(test)]
#[path = "spawn_launch_marker_tests.rs"]
mod launch_marker_tests;

#[cfg(any(test, feature = "test-support"))]
pub use spawn_tab_identity::prepare_tab_identity as prepare_tab_identity_for_test;

pub use codeterm_lanes::spawn_identity::resolve_spawn_workspace_id;
