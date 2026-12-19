//! A minimal `AgentProvider` for tests, now that the native codex/opencode
//! providers are gone (everything-as-plugins). Lets registry/dispatch tests
//! register several distinct providers without a real plugin VM.
#![cfg(any(test, feature = "test-support"))]

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;

use super::provider::{
    usage_sources_from_session_file, AgentLaunchParams, AgentProvider, AgentResumeParams,
    LaunchArtifactSweepReport, LaunchArtifactSweepRequest, ModelInfo, ProviderReadinessStrategy,
    ReadinessStrategy, ReasoningEffortInfo, SystemPromptDelivery, TaskDelivery, UsageSourceSpec,
};

pub fn test_shell_binary() -> &'static str {
    if cfg!(windows) {
        "cmd.exe"
    } else {
        "sh"
    }
}

pub struct MockProvider {
    runtime: Option<codeterm_plugin::agent_runtime::AgentRuntimeCapability>,
    id: String,
    auto_approve_flags: Vec<String>,
    launch_binary: Option<String>,
    supports_chat_ui: bool,
    tool_less: bool,
    reasoning_efforts: Vec<ReasoningEffortInfo>,
    models: Vec<ModelInfo>,
    model_catalogue: codeterm_plugin::provider::ModelCatalogueCapability,
    system_prompt_delivery: SystemPromptDelivery,
    status_bar_rows: u16,
    update_command: Option<String>,
    directory_trust_response: Option<codeterm_plugin::provider::DirectoryTrustPromptResponse>,
    directory_trust_frame_marker: Option<(
        String,
        codeterm_plugin::provider::DirectoryTrustPromptResponse,
    )>,
    directory_trusted_path: Option<String>,
    directory_trust_state: Option<codeterm_plugin::provider::DirectoryTrustState>,
    trusted_directory: Option<String>,
    classified_prompt_auto_response: Option<codeterm_plugin::provider::ClassifiedPromptOptionRole>,
    tab_state_classification: Option<codeterm_plugin::tab_state::TabStateClassification>,
    parsed_prompt: Option<codeterm_types::pty::PendingPrompt>,
    parsed_directory_trust_prompt: Option<codeterm_types::pty::PendingPrompt>,
    live_prompt_responses: std::collections::HashMap<usize, Vec<Vec<u8>>>,
    sessions: std::collections::HashSet<String>,
    session_file: Option<PathBuf>,
    session_models: std::collections::HashMap<String, String>,
    session_model_boundary_available: bool,
    session_reasoning_efforts: std::collections::HashMap<String, String>,
    usage_source: Option<UsageSourceSpec>,
    empty_launch_command: bool,
    empty_launch_command_when_task_present: bool,
    task_delivery: TaskDelivery,
    starter_prompt_text: Option<String>,
    has_hooks: bool,
    agent_state_status_reconciliation: bool,
    session_starts_on_first_user_turn: bool,
    provider_readiness_strategy: ProviderReadinessStrategy,
    input_attach_signal: super::provider::InputAttachSignal,
    integration_status: Option<serde_json::Value>,
    launch_artifact_sweep_log: Option<Arc<Mutex<Vec<LaunchArtifactSweepRequest>>>>,
    launch_artifact_release_log: Option<Arc<Mutex<Vec<(String, String)>>>>,
    pre_trust_log: Option<Arc<Mutex<Vec<(String, Option<String>)>>>>,
    resume_context_log: Option<Arc<Mutex<Vec<AgentResumeParams>>>>,
    initial_prompt_resume: bool,
    structured_prompt_launch_log: Option<Arc<Mutex<Vec<AgentLaunchParams>>>>,
    paste_limit_bytes: Option<usize>,
    max_message_bytes: Option<usize>,
    additional_writable_dir_flag: Option<String>,
    sandboxed_linux_launch: Option<codeterm_plugin::provider::SandboxedLinuxLaunchCapability>,
    launch_permissions: Option<codeterm_plugin::provider::LaunchPermissionCapability>,
    execution_sandbox: Option<codeterm_plugin::provider::ExecutionSandboxCapability>,
    model_switch: codeterm_plugin::provider::ModelSwitchMode,
    session_file_turn_boundary: Option<codeterm_plugin::provider::SessionFileTurnBoundary>,
}

impl MockProvider {
    pub fn with_agent_runtime(
        mut self,
        runtime: codeterm_plugin::agent_runtime::AgentRuntimeCapability,
    ) -> Self {
        self.runtime = Some(runtime);
        self
    }

    pub fn with_auto_approve_flags(mut self, flags: Vec<String>) -> Self {
        self.auto_approve_flags = flags;
        self
    }

    pub fn with_execution_sandbox(
        mut self,
        capability: codeterm_plugin::provider::ExecutionSandboxCapability,
    ) -> Self {
        self.execution_sandbox = Some(capability);
        self
    }
    pub fn with_tool_less(mut self, tool_less: bool) -> Self {
        self.tool_less = tool_less;
        self
    }

    pub fn new(id: &str) -> Self {
        Self {
            runtime: None,
            execution_sandbox: None,
            id: id.to_string(),
            auto_approve_flags: Vec::new(),
            launch_binary: None,
            supports_chat_ui: false,
            tool_less: false,
            reasoning_efforts: Vec::new(),
            models: Vec::new(),
            model_catalogue: codeterm_plugin::provider::ModelCatalogueCapability::default(),
            system_prompt_delivery: SystemPromptDelivery::External,
            status_bar_rows: 0,
            update_command: None,
            directory_trust_response: None,
            directory_trust_frame_marker: None,
            directory_trusted_path: None,
            directory_trust_state: None,
            trusted_directory: None,
            classified_prompt_auto_response: None,
            tab_state_classification: None,
            parsed_prompt: None,
            parsed_directory_trust_prompt: None,
            live_prompt_responses: Default::default(),
            sessions: Default::default(),
            session_file: None,
            session_models: Default::default(),
            session_model_boundary_available: true,
            session_reasoning_efforts: Default::default(),
            usage_source: None,
            empty_launch_command: false,
            empty_launch_command_when_task_present: false,
            task_delivery: TaskDelivery::PtyInput,
            starter_prompt_text: None,
            has_hooks: false,
            agent_state_status_reconciliation: false,
            session_starts_on_first_user_turn: false,
            provider_readiness_strategy: ProviderReadinessStrategy::default(),
            input_attach_signal: super::provider::InputAttachSignal::None,
            integration_status: None,
            launch_artifact_sweep_log: None,
            launch_artifact_release_log: None,
            pre_trust_log: None,
            resume_context_log: None,
            initial_prompt_resume: false,
            structured_prompt_launch_log: None,
            paste_limit_bytes: None,
            max_message_bytes: None,
            additional_writable_dir_flag: None,
            sandboxed_linux_launch: None,
            launch_permissions: None,
            model_switch: codeterm_plugin::provider::ModelSwitchMode::Unsupported,
            session_file_turn_boundary: None,
        }
    }

    pub fn with_session_file_turn_boundary(
        mut self,
        boundary: codeterm_plugin::provider::SessionFileTurnBoundary,
    ) -> Self {
        self.session_file_turn_boundary = Some(boundary);
        self
    }

    pub fn with_model_switch(mut self, mode: codeterm_plugin::provider::ModelSwitchMode) -> Self {
        self.model_switch = mode;
        self
    }

    pub fn with_structured_prompt_launch_log(
        mut self,
        log: Arc<Mutex<Vec<AgentLaunchParams>>>,
    ) -> Self {
        self.structured_prompt_launch_log = Some(log);
        self
    }

    pub fn with_missing_session_model_boundary(mut self) -> Self {
        self.session_model_boundary_available = false;
        self
    }

    pub fn with_launch_artifact_logs(
        mut self,
        sweep_log: Arc<Mutex<Vec<LaunchArtifactSweepRequest>>>,
        release_log: Arc<Mutex<Vec<(String, String)>>>,
    ) -> Self {
        self.launch_artifact_sweep_log = Some(sweep_log);
        self.launch_artifact_release_log = Some(release_log);
        self
    }

    pub fn with_pre_trust_log(mut self, log: Arc<Mutex<Vec<(String, Option<String>)>>>) -> Self {
        self.pre_trust_log = Some(log);
        self
    }

    pub fn with_initial_prompt_resume(mut self) -> Self {
        self.initial_prompt_resume = true;
        self
    }

    pub fn with_resume_context_log(mut self, log: Arc<Mutex<Vec<AgentResumeParams>>>) -> Self {
        self.resume_context_log = Some(log);
        self
    }

    pub fn with_paste_limit_bytes(mut self, limit: usize) -> Self {
        self.paste_limit_bytes = Some(limit);
        self
    }

    pub fn with_max_message_bytes(mut self, limit: usize) -> Self {
        self.max_message_bytes = Some(limit);
        self
    }

    pub fn with_additional_writable_dir_flag(mut self, flag: &str) -> Self {
        self.additional_writable_dir_flag = Some(flag.to_string());
        self
    }

    /// Trusted for exactly this plain path, untrusted for every other spelling.
    pub fn with_trusted_directory(mut self, path: &str) -> Self {
        self.trusted_directory = Some(path.to_string());
        self
    }

    pub fn with_directory_trust_state(
        mut self,
        state: codeterm_plugin::provider::DirectoryTrustState,
    ) -> Self {
        self.directory_trust_state = Some(state);
        self
    }

    pub fn with_sandboxed_linux_launch(
        mut self,
        capability: codeterm_plugin::provider::SandboxedLinuxLaunchCapability,
    ) -> Self {
        self.sandboxed_linux_launch = Some(capability);
        self
    }

    pub fn with_launch_permissions(
        mut self,
        capability: codeterm_plugin::provider::LaunchPermissionCapability,
    ) -> Self {
        self.launch_permissions = Some(capability);
        self
    }

    /// Declares a usage log the provider owns for one session, so a test can drive
    /// the KPI ingest path through the capability instead of a hardcoded layout.
    pub fn with_usage_source(mut self, path: PathBuf, session_id: &str) -> Self {
        self.usage_source = Some(UsageSourceSpec {
            path,
            session_id: Some(session_id.to_string()),
        });
        self
    }

    /// Declares what the provider's own record says this exact session is running,
    /// so a test can prove a host path reads a session-scoped model instead of a
    /// provider-wide or launch-time guess.
    pub fn with_session_model(mut self, session_id: &str, model: &str) -> Self {
        self.session_models
            .insert(session_id.to_string(), model.to_string());
        self
    }

    pub fn with_session_reasoning_effort(mut self, session_id: &str, effort: &str) -> Self {
        self.session_reasoning_efforts
            .insert(session_id.to_string(), effort.to_string());
        self
    }

    /// Declares the provider's own session log, so a test can drive the host paths
    /// that read one through the capability instead of a hardcoded layout.
    pub fn with_session_file(id: &str, path: PathBuf) -> Self {
        Self {
            session_file: Some(path),
            ..Self::new(id)
        }
    }

    /// Declares a chrome band, so a test can round-trip it through the registry
    /// instead of comparing against a baked number.
    pub fn with_status_bar_rows(id: &str, rows: u16) -> Self {
        Self {
            status_bar_rows: rows,
            ..Self::new(id)
        }
    }

    pub fn with_chat_ui(id: &str) -> Self {
        Self {
            supports_chat_ui: true,
            ..Self::new(id)
        }
    }

    /// Declares a system-prompt flag but no resume re-application — the
    /// retain class, where the host has content to hand over and must not.
    pub fn with_system_prompt_flag(id: &str, flag: &str) -> Self {
        Self {
            system_prompt_delivery: SystemPromptDelivery::CliFlag(flag.to_string()),
            ..Self::new(id)
        }
    }

    pub fn with_session_config_delivery(mut self) -> Self {
        self.system_prompt_delivery = SystemPromptDelivery::SessionConfig;
        self
    }

    pub fn with_task_delivery(mut self, task_delivery: TaskDelivery) -> Self {
        self.task_delivery = task_delivery;
        self
    }

    pub fn with_starter_prompt_text(mut self, text: &str) -> Self {
        self.starter_prompt_text = Some(text.to_string());
        self
    }

    pub fn with_hooks(mut self) -> Self {
        self.has_hooks = true;
        self
    }

    /// Hook-owned turn state overrides raw screen status, as `reconcile_status` applies it.
    pub fn with_agent_state_status_reconciliation(mut self) -> Self {
        self.agent_state_status_reconciliation = true;
        self
    }

    /// Fixture with declared reasoning-effort levels and a scriptable launch flag.
    pub fn with_reasoning_efforts(id: &str, levels: &[&str]) -> Self {
        Self {
            reasoning_efforts: levels
                .iter()
                .map(|l| ReasoningEffortInfo {
                    id: (*l).to_string(),
                    display_name: (*l).to_string(),
                    description: None,
                })
                .collect(),
            ..Self::new(id)
        }
    }

    pub fn with_model_reasoning_efforts(id: &str, model: &str, levels: &[&str]) -> Self {
        let mut provider = Self::with_reasoning_efforts(id, &["low", "medium", "high", "xhigh"]);
        provider.models = vec![ModelInfo {
            default_reasoning_effort: None,
            id: model.to_string(),
            display_name: model.to_string(),
            reasoning_efforts: Some(
                levels
                    .iter()
                    .map(|level| ReasoningEffortInfo {
                        id: (*level).to_string(),
                        display_name: (*level).to_string(),
                        description: None,
                    })
                    .collect(),
            ),
            ..ModelInfo::default()
        }];
        provider
    }

    pub fn with_models(mut self, models: Vec<ModelInfo>) -> Self {
        self.models.extend(models);
        self
    }

    pub fn with_authoritative_model_catalogue(mut self) -> Self {
        self.model_catalogue = codeterm_plugin::provider::ModelCatalogueCapability::authoritative();
        self
    }

    pub fn with_update_command(id: &str, command: &str) -> Self {
        Self {
            update_command: Some(command.to_string()),
            ..Self::new(id)
        }
    }

    pub fn with_directory_trust_response(
        id: &str,
        response: codeterm_plugin::provider::DirectoryTrustPromptResponse,
    ) -> Self {
        Self {
            directory_trust_response: Some(response),
            ..Self::new(id)
        }
    }

    pub fn with_directory_trust_frame_marker(
        mut self,
        marker: &str,
        response: codeterm_plugin::provider::DirectoryTrustPromptResponse,
    ) -> Self {
        self.directory_trust_frame_marker = Some((marker.to_string(), response));
        self
    }

    pub fn with_directory_trusted_path(mut self, path: &str) -> Self {
        self.directory_trusted_path = Some(path.to_string());
        self
    }

    pub fn with_tab_state(
        mut self,
        classification: codeterm_plugin::tab_state::TabStateClassification,
    ) -> Self {
        self.tab_state_classification = Some(classification);
        self
    }

    pub fn with_parsed_prompt(mut self, prompt: codeterm_types::pty::PendingPrompt) -> Self {
        self.parsed_prompt = Some(prompt);
        self
    }

    pub fn with_live_prompt_response(mut self, option_index: usize, steps: Vec<Vec<u8>>) -> Self {
        self.live_prompt_responses.insert(option_index, steps);
        self
    }

    pub fn with_classified_prompt_auto_response(
        mut self,
        role: codeterm_plugin::provider::ClassifiedPromptOptionRole,
    ) -> Self {
        self.classified_prompt_auto_response = Some(role);
        self
    }

    pub fn with_directory_trust_prompt(
        mut self,
        prompt: codeterm_types::pty::PendingPrompt,
    ) -> Self {
        self.parsed_directory_trust_prompt = Some(prompt);
        self
    }

    pub fn with_empty_launch_command(id: &str) -> Self {
        Self {
            empty_launch_command: true,
            launch_binary: Some(test_shell_binary().into()),
            ..Self::new(id)
        }
    }

    pub fn with_empty_launch_command_when_task_present(id: &str) -> Self {
        Self {
            empty_launch_command_when_task_present: true,
            launch_binary: Some(test_shell_binary().into()),
            system_prompt_delivery: SystemPromptDelivery::SessionConfig,
            task_delivery: TaskDelivery::InlineFlag,
            ..Self::new(id)
        }
    }

    pub fn with_launch_binary(mut self, binary: &str) -> Self {
        self.launch_binary = Some(binary.to_string());
        self
    }

    pub fn with_session(id: &str, session_id: &str) -> Self {
        Self {
            sessions: [session_id.to_string()].into_iter().collect(),
            ..Self::new(id)
        }
    }

    pub fn with_session_starts_on_first_user_turn(mut self) -> Self {
        self.session_starts_on_first_user_turn = true;
        self
    }

    pub fn with_provider_readiness_strategy(mut self, strategy: ProviderReadinessStrategy) -> Self {
        self.provider_readiness_strategy = strategy;
        self
    }

    pub fn with_input_attach_signal(mut self, signal: super::provider::InputAttachSignal) -> Self {
        self.input_attach_signal = signal;
        self
    }

    /// The provider's own opaque install report, as `check_integration` returns it.
    pub fn with_integration_status(mut self, status: serde_json::Value) -> Self {
        self.integration_status = Some(status);
        self
    }
}

impl AgentProvider for MockProvider {
    fn usage_sql_query(&self, scoped: bool) -> Option<String> {
        Some(format!("SELECT rowid, id, data FROM message WHERE rowid > ?1 AND rowid <= ?2 {}ORDER BY rowid ASC", if scoped { "AND session_id = ?3 " } else { "" }))
    }

    fn usage_accounting(&self) -> codeterm_plugin::token_usage::UsageAccounting {
        codeterm_plugin::token_usage::UsageAccounting::Transcript
    }

    fn parse_usage_record(
        &self,
        record: &serde_json::Value,
        now: u64,
    ) -> Result<Option<codeterm_plugin::token_usage::ParsedUsage>, String> {
        use codeterm_plugin::token_usage::{cumulative, grouped, nested};
        Ok(nested::parse_record(record, now)
            .or_else(|| cumulative::parse_record(record, now))
            .or_else(|| grouped::parse_record(record, now)))
    }

    fn agent_runtime(&self) -> Option<codeterm_plugin::agent_runtime::AgentRuntimeCapability> {
        self.runtime.clone()
    }

    fn auto_approve_flags(&self) -> Vec<String> {
        self.auto_approve_flags.clone()
    }

    fn execution_sandbox_capability(
        &self,
    ) -> Option<codeterm_plugin::provider::ExecutionSandboxCapability> {
        self.execution_sandbox.clone()
    }
    fn is_tool_less(&self) -> bool {
        self.tool_less
    }

    fn model_switch(&self) -> codeterm_plugin::provider::ModelSwitchMode {
        self.model_switch
    }

    fn session_file_turn_boundary(
        &self,
    ) -> Option<codeterm_plugin::provider::SessionFileTurnBoundary> {
        self.session_file_turn_boundary.clone()
    }

    fn sandboxed_linux_launch_capability(
        &self,
    ) -> Option<codeterm_plugin::provider::SandboxedLinuxLaunchCapability> {
        self.sandboxed_linux_launch.clone()
    }

    fn launch_permission_capability(
        &self,
    ) -> Option<codeterm_plugin::provider::LaunchPermissionCapability> {
        self.launch_permissions.clone()
    }

    fn additional_writable_dir_flag(&self) -> Option<String> {
        self.additional_writable_dir_flag.clone()
    }

    fn paste_limit_bytes(&self) -> Option<usize> {
        self.paste_limit_bytes
    }

    fn max_message_bytes(&self) -> Option<usize> {
        self.max_message_bytes
    }

    fn id(&self) -> &str {
        &self.id
    }
    fn display_name(&self) -> &str {
        &self.id
    }
    fn binary_name(&self) -> &str {
        self.launch_binary.as_deref().unwrap_or(&self.id)
    }
    fn build_launch_command(&self, params: &AgentLaunchParams) -> String {
        if let Some(log) = &self.structured_prompt_launch_log {
            log.lock().push(params.clone());
        }
        if self.empty_launch_command
            || (self.empty_launch_command_when_task_present && params.task.is_some())
        {
            return String::new();
        }
        let mut cmd = format!("{}-cli", self.id);
        if params.skip_permissions {
            for flag in &self.auto_approve_flags {
                cmd.push(' ');
                cmd.push_str(flag);
            }
        }
        if let Some(args) = &params.args {
            for a in args {
                cmd.push(' ');
                cmd.push_str(a);
            }
        }
        if let Some(marker) = &params.launch_marker {
            cmd.push_str(" --launch-marker ");
            cmd.push_str(marker);
        }
        cmd
    }
    fn needs_structured_prompt_server(&self) -> bool {
        self.structured_prompt_launch_log.is_some()
    }
    fn release_tab_launch_artifacts(
        &self,
        tab_id: &str,
        instance_id: &str,
    ) -> Result<bool, String> {
        if let Some(log) = &self.launch_artifact_release_log {
            log.lock()
                .push((tab_id.to_string(), instance_id.to_string()));
            return Ok(true);
        }
        Ok(false)
    }
    fn sweep_launch_artifacts(
        &self,
        request: &LaunchArtifactSweepRequest,
    ) -> Result<Option<LaunchArtifactSweepReport>, String> {
        let Some(log) = &self.launch_artifact_sweep_log else {
            return Ok(None);
        };
        log.lock().push(request.clone());
        Ok(Some(LaunchArtifactSweepReport::default()))
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        ReadinessStrategy::FixedDelay {
            duration: Duration::from_millis(0),
        }
    }
    fn supports_chat_ui(&self) -> bool {
        self.supports_chat_ui
    }
    fn status_bar_rows(&self) -> u16 {
        self.status_bar_rows
    }
    fn reasoning_efforts(&self) -> Vec<ReasoningEffortInfo> {
        self.reasoning_efforts.clone()
    }
    fn available_models(&self) -> Vec<ModelInfo> {
        self.models.clone()
    }
    fn model_catalogue_capability(&self) -> codeterm_plugin::provider::ModelCatalogueCapability {
        self.model_catalogue.clone()
    }
    fn reasoning_effort_launch_args(&self, effort: &str) -> Vec<String> {
        if effort.is_empty() {
            return Vec::new();
        }
        vec!["--effort".into(), effort.into()]
    }
    fn task_delivery(&self) -> TaskDelivery {
        self.task_delivery.clone()
    }
    fn starter_prompt_text(
        &self,
        _prompt: crate::agent::provider::StarterPrompt,
    ) -> Option<String> {
        self.starter_prompt_text.clone()
    }
    fn has_hooks(&self) -> bool {
        self.has_hooks
    }
    fn supports_agent_state_status_reconciliation(&self) -> bool {
        self.agent_state_status_reconciliation
    }
    fn session_starts_on_first_user_turn(&self) -> bool {
        self.session_starts_on_first_user_turn
    }
    fn provider_readiness_strategy(&self) -> ProviderReadinessStrategy {
        self.provider_readiness_strategy.clone()
    }
    fn input_attach_signal(&self) -> super::provider::InputAttachSignal {
        self.input_attach_signal
    }
    fn check_integration(&self) -> serde_json::Value {
        self.integration_status
            .clone()
            .unwrap_or_else(|| serde_json::json!({ "status": "ok" }))
    }
    fn system_prompt_delivery(&self) -> SystemPromptDelivery {
        self.system_prompt_delivery.clone()
    }
    fn update_command(&self, _platform: &str) -> Option<String> {
        self.update_command.clone()
    }
    fn detect_from_title(&self, title: &str) -> bool {
        title.to_lowercase().contains(&self.id)
    }
    fn detect_from_output(&self, text: &str) -> bool {
        text.to_lowercase().contains(&self.id)
    }
    fn session_file_path(&self, _cwd: &str, _session_id: &str) -> Option<PathBuf> {
        self.session_file.clone()
    }
    fn usage_sources(&self, cwd: &str, session_id: &str) -> Vec<UsageSourceSpec> {
        if let Some(source) = &self.usage_source {
            return vec![source.clone()];
        }
        usage_sources_from_session_file(self, cwd, session_id)
    }
    fn detect_session_model(&self, _cwd: &str, session_id: &str) -> Option<String> {
        self.session_models.get(session_id).cloned()
    }

    fn session_model_transcript_boundary(
        &self,
        _cwd: &str,
        _session_id: &str,
    ) -> Option<codeterm_types::agent::SessionModelTranscriptBoundary> {
        self.session_model_boundary_available.then_some(
            codeterm_types::agent::SessionModelTranscriptBoundary {
                last_entry_uuid: None,
                last_entry_timestamp: None,
                last_entry_type: None,
                boundary_found: true,
            },
        )
    }

    fn detect_session_model_after_boundary(
        &self,
        cwd: &str,
        session_id: &str,
        boundary: &codeterm_types::agent::SessionModelTranscriptBoundary,
    ) -> Option<String> {
        boundary
            .boundary_found
            .then(|| self.detect_session_model(cwd, session_id))
            .flatten()
    }

    fn detect_session_reasoning_effort(&self, _cwd: &str, session_id: &str) -> Option<String> {
        self.session_reasoning_efforts.get(session_id).cloned()
    }
    fn session_exists(&self, _cwd: &str, session_id: &str) -> Option<bool> {
        Some(self.sessions.contains(session_id))
    }
    fn build_resume_command(&self, session_id: &str, _skip_permissions: bool) -> Option<String> {
        Some(format!("{}-cli --resume {session_id}", self.id))
    }
    fn supports_initial_prompt_update_on_resume(&self) -> bool {
        self.initial_prompt_resume
    }

    fn build_resume_command_with_context(&self, params: &AgentResumeParams) -> Option<String> {
        if let Some(log) = &self.resume_context_log {
            log.lock().push(params.clone());
        }
        let base = self.build_resume_command(&params.session_id, params.skip_permissions)?;
        Some(codeterm_plugin::provider::append_launch_args(
            base,
            &params.args,
        ))
    }
    fn detect_session_id(
        &self,
        _cwd: &str,
        _exclude: &[String],
        _max_age: Option<Duration>,
    ) -> Option<String> {
        None
    }
    fn directory_trust_prompt_response(
        &self,
        screen: &str,
    ) -> Option<codeterm_plugin::provider::DirectoryTrustPromptResponse> {
        self.directory_trust_response.clone().or_else(|| {
            self.directory_trust_frame_marker
                .as_ref()
                .filter(|(marker, _)| screen.contains(marker))
                .map(|(_, response)| response.clone())
        })
    }
    fn is_directory_trusted(&self, path: &str) -> Result<bool, String> {
        Ok(self.directory_trusted_path.as_deref() == Some(path))
    }

    fn pre_trust_directory(
        &self,
        path: &str,
    ) -> Result<codeterm_plugin::provider::PreTrustOutcome, String> {
        if let Some(log) = &self.pre_trust_log {
            let account = codeterm_plugin::provider_account::current()
                .map(|context| context.account().to_owned());
            log.lock().push((path.to_string(), account));
            return Ok(codeterm_plugin::provider::PreTrustOutcome::Granted);
        }
        Ok(codeterm_plugin::provider::PreTrustOutcome::Skipped(
            "not supported".into(),
        ))
    }

    fn directory_trust_state(
        &self,
        path: &str,
        _skip_permissions: bool,
    ) -> Option<codeterm_plugin::provider::DirectoryTrustState> {
        if let Some(trusted) = &self.trusted_directory {
            return Some(if path == trusted {
                codeterm_plugin::provider::DirectoryTrustState::Trusted
            } else {
                codeterm_plugin::provider::DirectoryTrustState::Untrusted
            });
        }
        self.directory_trust_state
    }
    fn classify_tab_state(
        &self,
        _snapshot: &codeterm_plugin::tab_state::TabStateSnapshot,
    ) -> Option<codeterm_plugin::tab_state::TabStateClassification> {
        self.tab_state_classification.clone()
    }
    fn update_prompt_safe_choice(
        &self,
        prompt: &codeterm_types::pty::PendingPrompt,
    ) -> Option<String> {
        (self.classified_prompt_auto_response
            == Some(codeterm_plugin::provider::ClassifiedPromptOptionRole::Skip))
        .then(|| codeterm_plugin::update_prompt::safe_choice(prompt))
        .flatten()
    }
    fn supports_classified_prompt_auto_response(&self) -> bool {
        self.classified_prompt_auto_response.is_some()
    }
    fn classified_prompt_auto_response(
        &self,
        state: codeterm_plugin::tab_state::TabState,
        _screen: &str,
    ) -> Option<codeterm_plugin::provider::ClassifiedPromptOptionRole> {
        (state == codeterm_plugin::tab_state::TabState::UpdatePrompt)
            .then_some(self.classified_prompt_auto_response)
            .flatten()
    }
    fn parse_prompt(&self, _screen: &str) -> Option<codeterm_types::pty::PendingPrompt> {
        self.parsed_prompt.clone()
    }
    fn live_prompt_response(&self, option_index: usize, _screen: &str) -> Option<Vec<Vec<u8>>> {
        self.live_prompt_responses.get(&option_index).cloned()
    }
    fn parse_directory_trust_prompt(
        &self,
        _screen: &str,
    ) -> Option<codeterm_types::pty::PendingPrompt> {
        self.parsed_directory_trust_prompt.clone().or_else(|| {
            self.directory_trust_response
                .as_ref()
                .and_then(|_| self.parsed_prompt.clone())
        })
    }
    fn supports_directory_trust_prompt_parsing(&self) -> bool {
        self.parsed_directory_trust_prompt.is_some()
            || (self.directory_trust_response.is_some() && self.parsed_prompt.is_some())
    }
}
