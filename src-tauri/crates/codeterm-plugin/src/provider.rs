pub mod cli_login;
pub use cli_login::{CliLoginCapability, CliLoginMethod};
mod model_switch_transcript;
pub enum LaunchSpecParams<'a> {
    Fresh(&'a AgentLaunchParams),
    Resume(&'a AgentResumeParams),
}
pub mod reply_relay;
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS,
)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextAttach {
    #[serde(default)]
    pub editable: bool,
    #[serde(default)]
    pub read_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachmentCapabilities {
    pub file_paths: bool,
    pub inline_text: bool,
    pub image_paths: bool,
}

impl Default for AttachmentCapabilities {
    fn default() -> Self {
        Self {
            file_paths: false,
            inline_text: true,
            image_paths: false,
        }
    }
}

pub use reply_relay::{
    ReplyRelayEndedTurn, ReplyRelayEvidence, ReplyRelayOutcome, ReplyRelayTurn,
    ReplyRelayUnavailable,
};
pub(crate) mod update_prompt;
pub use codeterm_provider_signals::{AuthStatus, SessionObservations};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatusProbe {
    pub args: Vec<String>,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityProbe {
    StreamJsonInitialize,
}

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct IntegrationInstallOptions {
    pub consent: bool,
    #[serde(default)]
    pub repair: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntegrationKind {
    ClaudeSettingsJson,
    ProviderManaged,
    PluginFile,
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
pub struct PermissionHookCapability {
    pub protocol: String,
    pub options: Vec<codeterm_types::pty::PromptOption>,
}

pub use crate::directory_trust::DirectoryTrustPromptResponse;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "status", content = "reason", rename_all = "snake_case")]
pub enum PreTrustOutcome {
    AlreadyTrusted,
    Granted,
    Skipped(String),
    Failed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DirectoryTrustState {
    Trusted,
    Untrusted,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClassifiedPromptOptionRole {
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPromptKeyStep {
    pub frame_key: String,
    pub step: Vec<u8>,
}

/// A live provider screen that accepts one typed answer, such as a sign-in code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptTextEntry {
    pub link: Option<String>,
}

/// Bind address for a provider's structured-prompt server (opencode SSE bus).
#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct StructuredPromptServer {
    pub hostname: String,
    pub port: u16,
}

/// Whether a provider lets us choose the session id ahead of launch.
/// Drives whether CodeTerm pre-generates and tracks a UUID before spawning.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionIdInjection {
    /// Provider generates its own id; CodeTerm detects it after launch.
    None,
    /// Provider takes a CLI flag for fresh sessions (e.g. claude --session-id).
    Fresh,
    /// Plus accepts explicit id when forking from --resume.
    FreshAndFork,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionMetadata {
    pub session_id: String,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub file_path: String,
    /// Hook-reported transcript path (provider-owned evidence, see
    /// `crate::session_evidence`); absent ⇒ readers reconstruct from the id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ts: Option<i64>,
}

pub fn fs_time_to_unix(t: Option<std::time::SystemTime>) -> Option<i64> {
    t.and_then(|st| st.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionMessage {
    pub role: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    #[serde(default)]
    pub is_meta: bool,
}

// `ProviderDescriptor` is every plugin's describe() wire payload used by the
// frontend for Settings, Sidebar, and command-palette rows.

/// Severity flavor for `SettingField::Info` notes.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum NoteLevel {
    Info,
    Warn,
    Error,
}

/// Visual style for status badges.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum BadgeStyle {
    Green,
    Orange,
    Red,
    Gray,
}

/// Single state in a polled status badge.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct BadgeVariant {
    /// Value returned by the query command (e.g. "installed", "missing", "update").
    pub id: String,
    pub label: String,
    pub style: BadgeStyle,
}

/// Visual style for action buttons.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum ActionStyle {
    Primary,
    Secondary,
    Danger,
}

/// What to do when the user clicks a `PathLink`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum PathOpenKind {
    OpenFolder,
    OpenFile,
    RevealInExplorer,
}

mod agent_provider;
mod availability;
mod capabilities;
pub(crate) mod descriptor;
mod execution_sandbox;
mod launch_permissions;
mod launch_session;
mod model_group;
mod model_identity;
mod model_info;
mod neighbor_concierge;
mod session_content;
mod settings;
mod spawn_strategy;
mod usage_snapshot;
mod worker_lane_setting;
pub use agent_provider::*;
pub use availability::*;
pub use capabilities::*;
pub use execution_sandbox::*;
pub use launch_permissions::*;
pub use launch_session::*;
pub use model_group::*;
pub use model_identity::{unavailable_model_reason, ModelIdentityFamily, ModelRequestResolution};
pub use model_info::*;
pub use neighbor_concierge::NeighborConciergeCapability;
pub use session_content::*;
pub use settings::*;
pub use spawn_strategy::*;
pub use usage_snapshot::*;
pub use worker_lane_setting::*;

/// Provider-declared first-run onboarding requirements. Core checks this
/// capability rather than branching on provider IDs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FirstRunOnboardingCapability {
    #[serde(default)]
    pub theme: bool,
    #[serde(default)]
    pub security_acknowledgement: bool,
    #[serde(default)]
    pub directory_trust: bool,
    #[serde(default)]
    pub environment_setup: bool,
    #[serde(default)]
    pub bypass_warning: bool,
}

/// Wire format describing one agent provider to the frontend.
/// Built from the trait via `AgentProvider::describe()`.
///
/// `schema_version` lets us evolve the wire format without silently
/// breaking external consumers. Bump it when fields are added/removed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct ProviderDescriptor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub accounts: Option<crate::provider_account::storage::AccountCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub first_run_onboarding: Option<FirstRunOnboardingCapability>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub general_agent_offer_when_absent: bool,
    #[serde(default)]
    pub attachments: AttachmentCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub remote_task: Option<crate::remote_tasks::RemoteTaskCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent_runtime: Option<crate::agent_runtime::AgentRuntimeCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cli_login: Option<CliLoginCapability>,
    #[serde(default)]
    pub supports_session_fork: bool,
    #[serde(default)]
    pub supports_initial_prompt_update_on_resume: bool,
    #[serde(default)]
    pub neighbor_concierge: NeighborConciergeCapability,
    pub schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cli_status: Option<crate::provider_cli::ProviderCliStatus>,
    pub id: String,
    #[serde(default)]
    pub catalogue_version: u64,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_svg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_color: Option<String>,
    pub available_models: Vec<ModelInfo>,
    #[serde(default)]
    pub model_catalogue: ModelCatalogueCapability,
    /// Provider-owned groupings of `available_models` (for example the upstream
    /// company a routed model belongs to). Empty ⇒ one flat list. Core never
    /// maps a vendor id to a label; the provider declares both.
    #[serde(default)]
    pub model_groups: Vec<ModelGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_model: Option<String>,
    /// Reasoning-effort levels this provider supports at launch. Empty ⇒ the
    /// provider exposes no effort selector and callers must not offer one.
    #[serde(default)]
    pub reasoning_efforts: Vec<ReasoningEffortInfo>,
    /// Default effort id (must match one of `reasoning_efforts` when non-None).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_reasoning_effort: Option<String>,
    pub settings_schema: Vec<SettingField>,
    /// Schema rendered into the global Settings → Notifications tab,
    /// next to (not inside) the per-provider settings tab. Lets a
    /// provider plug into the notifications surface without having
    /// the Notifications tab know about specific providers.
    /// Default empty — providers without notification integration
    /// (e.g. Codex today) simply contribute nothing.
    #[serde(default)]
    pub notifications_schema: Vec<SettingField>,
    pub supports_lazy_skills: bool,
    pub has_hooks: bool,
    /// Provider writes custom model endpoints into its own config (`model_provider_config`).
    #[serde(default)]
    pub supports_model_endpoints: bool,
    /// Provider supplies its own explicit permission/sandbox bypass flags.
    #[serde(default)]
    pub supports_permission_bypass: bool,
    /// Optional CLI installation metadata used by install surfaces. PTY launch
    /// availability is observed from `AgentProvider::binary_name()` instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cli_binary: Option<String>,
    /// Shell command for installing the CLI on the current platform. Frontend
    /// pipes it into a fresh terminal tab when the user clicks Install.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub install_command: Option<String>,
    /// Short provider-declared note picker surfaces render beside the name,
    /// e.g. a free-tier offer. Keeps the claim with the provider that owns it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub badge: Option<String>,
    /// Shell command for updating the CLI on the current platform.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub update_command: Option<String>,
    /// How a live tab of this provider switches model; `unsupported` means the
    /// model is chosen only at spawn.
    #[serde(default)]
    pub model_switch: ModelSwitchMode,
    /// Provider-declared command that starts a fresh context in the same tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fresh_context_command: Option<String>,
    /// Provider-declared in-agent command that compacts (summarizes) context.
    /// Consumed capability-keyed by the orchestrator refresh cycle — never a
    /// provider-id literal. Absent means no compact capability (mode-B fallback).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub compact_command: Option<String>,
    /// Optional `integration.trust_grant` capability. Absent ⇒ integration
    /// install needs no provider-owned trust grant step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub integration_trust_grant: Option<IntegrationTrustGrantCapability>,
    /// `true` when this provider declares a stop sequence — UI shows
    /// a Stop button on the tab that POSTs to `/api/tabs/:id/stop`.
    #[serde(default)]
    pub supports_stop: bool,
    #[serde(default)]
    pub supports_subagent_visibility: bool,
    /// `true` when the provider can render a tab as chat — either it
    /// stores sessions as tailable JSONL or serves structured chat from
    /// its own store. The UI gates the chat/terminal toggle on this
    /// instead of a hardcoded provider list.
    #[serde(default)]
    pub supports_chat_ui: bool,
    /// `true` when the provider exposes a structured prompt source in its
    /// current interactive run mode (claude AskUserQuestion in the JSONL
    /// transcript, opencode SSE bus). Core builds `pending_prompt` from the
    /// structured handle first and only falls back to PTY scraping otherwise.
    #[serde(default)]
    pub supports_structured_prompts: bool,
    #[serde(default)]
    pub supports_prompt_answers: bool,
    /// `true` when the provider can recognize its own permission prompts.
    #[serde(default)]
    pub supports_permission_auto_confirm: bool,
    /// `true` when a chatBackend plugin implements watcher mode (manifest
    /// `chatBackend: { watcher: true }`). Always `false` for PTY transports.
    #[serde(default)]
    pub supports_watcher: bool,
    /// Maximum text body size accepted as an inline paste, when declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paste_limit_bytes: Option<usize>,
    /// Maximum UTF-8 byte length accepted in a single prompt message, when declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_message_bytes: Option<usize>,
    /// Trust status of the bundle backing this provider. `system` =
    /// shipped by CodeTerm, hash matched the build-time table, or was
    /// installed from the official codeterm-core system channel.
    /// `unverified` = same id as a system plugin but the bundle on
    /// disk has a different hash (user-modified or tampered).
    /// `third_party` = plugin id not in the system table.
    /// `unknown` = native (Rust-side) provider, no hash to check.
    #[serde(default)]
    pub trust: ProviderTrust,
    /// Runtime backing this provider — the spawn discriminant (was the `kind` string).
    pub transport: ProviderTransport,
    /// Behavior surface the provider exposes for configuration.
    #[serde(default)]
    pub behavior_config: BehaviorConfig,
    /// Named presets the provider offers (chat backends); agents default empty.
    #[serde(default)]
    pub presets: Vec<crate::chatbackend_provider::PresetInfo>,
    /// How a system prompt reaches the provider.
    pub system_prompt_delivery: SystemPromptDelivery,
    /// Who composes this provider's conversational context. Skipped on the wire
    /// while `Plugin`, so a provider that never declares it serializes exactly
    /// as it did before the field existed.
    #[serde(default, skip_serializing_if = "ContextOwner::is_plugin")]
    pub context_owner: ContextOwner,
    /// What enumeration observed about `binary_name()` on this machine.
    /// Defaults to `unknown` so a descriptor nobody probed cannot claim more
    /// than it knows; enumeration overwrites it with the real observation.
    #[serde(default)]
    pub availability: ProviderAvailability,
}

impl ProviderDescriptor {
    pub fn effective_max_message_bytes(&self, launch_profile: Option<&str>) -> Option<usize> {
        self.agent_runtime
            .as_ref()
            .and_then(|runtime| runtime.effective_max_message_bytes(launch_profile))
            .or(self.max_message_bytes)
            .filter(|&limit| limit > 0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProviderUpdateAvailability {
    pub current_version: String,
    pub latest_version: String,
}

/// Current `ProviderDescriptor` schema version. Bump on breaking change.
pub const PROVIDER_DESCRIPTOR_SCHEMA_VERSION: u32 = 28;

/// One provider-owned usage log to ingest for a session. `session_id` scopes a
/// log shared by many sessions (e.g. one sqlite database); a per-session file
/// leaves it `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageSourceSpec {
    pub path: PathBuf,
    pub session_id: Option<String>,
}

impl UsageSourceSpec {
    pub fn file(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            session_id: None,
        }
    }
}

/// The default usage-source set: the session file plus the provider's own extra
/// logs beside it. Shared by the trait default and the JS bridge so a plugin that
/// exports nothing keeps the native answer.
pub fn usage_sources_from_session_file<P: AgentProvider + ?Sized>(
    provider: &P,
    cwd: &str,
    session_id: &str,
) -> Vec<UsageSourceSpec> {
    // The cwd-derived path is a guess: a session started elsewhere (e.g. a temp dir) lives
    // under another project, which the provider's own exact-id lookup finds.
    let Some(main) = provider
        .session_file_path(cwd, session_id)
        .filter(|path| path.is_file())
        .or_else(|| {
            provider
                .find_session(session_id)
                .filter(|session| session.session_id == session_id)
                .map(|session| PathBuf::from(session.file_path))
                .filter(|path| path.is_file())
        })
    else {
        return Vec::new();
    };
    std::iter::once(UsageSourceSpec::file(main.clone()))
        .chain(
            provider
                .additional_usage_sources(&main, session_id)
                .into_iter()
                .map(UsageSourceSpec::file),
        )
        .collect()
}
