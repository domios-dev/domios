//! `PluginManifest` — the typed shape of `plugin.json`.
//!
//! Everything a provider plugin needs to declare statically (id,
//! display name, icons, models, spawn semantics, file paths) lives
//! here as plain data. Anything that needs *logic* (parsing PTY
//! output, building shell commands from arbitrary inputs) lives in
//! `plugin.js` and gets called via `PluginVm`.
//!
//! The Rust core never hardcodes provider names — it reads manifests
//! at startup and instantiates one generic `JsProvider` per plugin.

mod agent_runtime;
mod bundled_apps;
mod capabilities;
mod config;
mod graph_nodes;
mod methods;
mod read_root;
mod schedules;
mod signal_hints;
mod specializations;
mod surfaces;
mod tab_menu;
mod view_host_actions;

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub(super) fn export_protocol_contracts(
    config: &ts_rs::Config,
) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    capabilities::DecisionModelManifestCapability::export_all(config)?;
    capabilities::ChatBackendCapability::export_all(config)?;
    capabilities::TitlebarTrayCapability::export_all(config)?;
    graph_nodes::export_protocol_contracts(config)?;
    Ok(())
}

pub use agent_runtime::RuntimeManifestError;
pub use bundled_apps::{
    PluginBundledAppBackendSpec, PluginBundledAppDescriptor, PluginBundledAppManifest,
    MAX_BUNDLED_APPS,
};
pub use capabilities::{
    Capabilities, ChatBackendCap, ChatPreprocessorCap, DecisionModelCap, SecretBackendCap,
    TitlebarTrayCap, TitlebarTrayConfig, WebhookReceiverCap, WebhookReceiverKind,
};
pub use config::{
    resolve_hook_event_roster, substitute_template, unknown_template_placeholder, CommandsConfig,
    CredentialConfig, CwdEncoding, IntegrationConfig, IntegrationKind, NetworkPermission,
    PermissionsConfig, RuleConfig, SerdeBusySubmit, SerdeHookEventBinding, SerdeModelInfo,
    SerdeProviderReadinessStrategy, SerdeReadinessStrategy, SerdeReasoningEffortInfo,
    SerdeSessionIdInjection, SerdeSystemPromptDelivery, SerdeTaskDelivery, SerdeVerifySubmit,
    SessionFileSearchConfig, SessionsConfig, SkillsConfig, SpawnConfig, SubprocessPermission,
    TrustGrantConfig, UsageConfig, LAUNCH_TEMPLATE_PLACEHOLDERS, RESUME_TEMPLATE_PLACEHOLDERS,
};
pub use graph_nodes::{
    EventSourceDecl, GraphNodesCap, NodeProperty, NodePropertySchema, NodeScalarSchema,
    NodeScalarType, NodeSchema, SchemaError,
};
pub use methods::manifest_settings_sections;
pub use read_root::ReadRootEnvironment;
pub use schedules::ScheduleDecl;
pub use signal_hints::SignalHintDecl;
pub use specializations::{
    PluginSpecializationDescriptor, PluginSpecializationManifest, VerifiedPluginVerb,
    MAX_PLUGIN_SPECIALIZATIONS,
};
pub use surfaces::{SurfaceDecl, SurfaceRenderer, SurfaceRestore};
pub use tab_menu::{TabMenuAction, TabMenuItem, MAX_TAB_MENU_ITEMS};
pub use view_host_actions::{ViewHostAction, ViewInputs, MAX_VIEW_INPUT_FILES};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, tag = "format", rename_all = "snake_case")]
pub enum DirectoryTrustRecord {
    TomlFolders { path: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PluginManifest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accounts: Option<crate::provider_account::storage::AccountCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_run_onboarding: Option<crate::provider::FirstRunOnboardingCapability>,
    pub id: String,
    pub version: String,
    pub display_name: String,
    #[serde(default)]
    pub engine: Option<String>,
    /// Minimum CodeTerm version required; gated by the plugin CLI on install/update.
    #[serde(default)]
    pub min_codeterm: Option<String>,
    #[serde(default)]
    pub data_paths: Vec<String>,
    /// Plugin/host contract version this drop-in targets. Third-party plugins
    /// must declare a value this build supports (`host_api::HOST_API_VERSION`)
    /// or they are skipped at load instead of registered against an interface
    /// they don't conform to (#16). First-party bundled plugins are exempt.
    #[serde(default)]
    pub host_api: Option<u32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub host_io_jobs: bool,

    // relative markdown path the snapshot loads into a bounded field.
    #[serde(default)]
    pub description: Option<String>,
    /// One-line outcome shown on chat plugin cards.
    #[serde(default)]
    pub pitch: Option<String>,
    #[serde(default)]
    pub homepage: Option<String>,
    /// SPDX license expression of the plugin bundle.
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub readme: Option<String>,
    /// Bundle-relative markdown guide for agents, appended (bounded) to the
    /// plugin's mem skill item and returned by `domios plugin get`.
    #[serde(default)]
    pub agent_guide: Option<String>,
    /// One line every agent's launch prompt carries; honoured only for core plugins.
    #[serde(default)]
    pub agent_prompt_line: Option<String>,

    /// Relative path to the plugin's host-rendered SVG icon.
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub binary_name: Option<String>,
    #[serde(default)]
    pub cli_binary: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cli_binary_aliases: Vec<String>,
    #[serde(default)]
    pub general_agent_offer_when_absent: bool,
    #[serde(default)]
    pub cli_compatibility: Option<crate::provider_compat::CompatibilityManifest>,
    #[serde(default)]
    pub worker_lane_settings: Vec<crate::provider::WorkerLaneSetting>,

    // (transcriber, secret backend) leave it defaulted.
    #[serde(default)]
    pub spawn: SpawnConfig,

    // Optional features (most providers leave these omitted)
    #[serde(default)]
    pub sessions: Option<SessionsConfig>,
    #[serde(default)]
    pub directory_trust_record: Option<DirectoryTrustRecord>,
    /// Credential files the host reads on the plugin's behalf. Declaring one
    /// also revokes the plugin's own `readFile` access to that exact file.
    #[serde(default)]
    pub credentials: Vec<CredentialConfig>,
    #[serde(default)]
    pub integration: Option<IntegrationConfig>,
    #[serde(default)]
    pub rule: Option<RuleConfig>,
    #[serde(default)]
    pub skills: Option<SkillsConfig>,
    #[serde(default)]
    pub usage: Option<UsageConfig>,

    // Models — plugin.json uses camelCase, ModelInfo (wire format) is snake_case, so we deserialize through a local wrapper.
    #[serde(default)]
    pub models: Vec<SerdeModelInfo>,
    /// Provider-owned model groupings for the picker (`modelGroups`). Each maps
    /// a model-id prefix to the label the picker renders. Empty ⇒ one flat list.
    #[serde(default)]
    pub model_groups: Vec<crate::provider::ModelGroup>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub model_catalogue: crate::provider::ModelCatalogueCapability,

    // Reasoning-effort levels — camelCase in plugin.json, mapped to the
    // snake_case wire `ReasoningEffortInfo` through a local wrapper.
    #[serde(default)]
    pub reasoning_efforts: Vec<SerdeReasoningEffortInfo>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,

    // Per-platform installer (macos/linux/windows)
    #[serde(default)]
    pub installer: std::collections::HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_npm_package: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub cli_install_dirs: std::collections::HashMap<String, Vec<String>>,
    #[serde(default)]
    pub cli_login: Option<crate::provider::CliLoginCapability>,

    // Short note picker surfaces render beside the provider name.
    #[serde(default)]
    pub badge: Option<String>,

    #[serde(default)]
    pub updater: std::collections::HashMap<String, String>,

    #[serde(default)]
    pub commands: CommandsConfig,

    // Plugin capabilities (mostly informational; transport layer enforces permissions where it matters)
    #[serde(default)]
    pub permissions: PermissionsConfig,

    /// Which core capability traits this plugin implements. Absent → treated as
    /// an agent provider (back-compat for every existing bundled plugin, which
    /// predates this field). A plugin that declares any capability gets exactly
    /// the ones it lists.
    #[serde(default = "default_capabilities")]
    pub capabilities: Capabilities,

    /// Path (relative to the plugin dir) to a `SettingField[]` JSON schema that
    /// the Extensions UI renders as the plugin's settings panel, writing values
    /// into `config.plugins.<id>`. Optional.
    #[serde(default)]
    pub settings_schema: Option<String>,

    /// Opt-in agent-facing configuration instructions. When absent, the UI does
    /// not offer AI configuration for this plugin.
    #[serde(default)]
    pub config_help: Option<String>,

    /// Usage shapes of the `onAgentCommand` verbs, e.g. `send <chat-id> <text>`.
    /// Published to agents through mem and `domios capabilities`.
    #[serde(default)]
    pub agent_verbs: Vec<String>,

    /// Recurring agent runs the host keeps alive from plugin settings; needs `permissions.schedules`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub schedules: Vec<ScheduleDecl>,

    /// Tips the host attaches beside work signals, driven by plugin settings; needs `permissions.signal_hints`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub signal_hints: Vec<SignalHintDecl>,

    /// Agent command names whose external operations only read data.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_read_only_verbs: Vec<String>,

    /// Search keywords for the plugin's agent-verb skill item.
    #[serde(default)]
    pub agent_keywords: Vec<String>,

    /// The plugin's capability cannot hot-activate — it needs a CodeTerm reload
    /// to take effect (§1.8). When a plugin declaring this is *installed/enabled
    /// after daemon start*, the watcher marks it `pending_reload` instead of
    /// registering its capability live (which wouldn't work). Full daemon start
    /// activates it normally. Surfaced via `get plugin` / install `--json` and a
    /// "Reload required" banner in the Extensions UI.
    #[serde(default)]
    pub requires_reload: bool,

    // Path of plugin.js relative to the manifest, defaults to "dist/plugin.js".
    #[serde(default = "default_entry")]
    pub entry: String,

    /// Absolute path the manifest was loaded from. Filled by the loader,
    /// not present in JSON.
    #[serde(skip)]
    pub source_path: Option<PathBuf>,

    /// Raw manifest `iconColor`; an invalid value is dropped, never a load failure.
    #[serde(default, rename = "iconColor")]
    pub raw_icon_color: Option<serde_json::Value>,

    /// Sanitized host-owned SVG loaded from `icon` at plugin load time.
    #[serde(skip)]
    pub icon_svg: Option<String>,

    /// Validated `iconColor`: a hex color or a `var(--ct-*)` theme token.
    #[serde(skip)]
    pub icon_color: Option<String>,

    /// First-party Workspace Apps bundled inside the plugin directory.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apps: Vec<PluginBundledAppManifest>,

    /// Filesystem-resolved bundled Workspace App descriptors, populated by `PluginManifest::load`.
    #[serde(skip)]
    pub resolved_apps: Vec<PluginBundledAppDescriptor>,

    /// Read-only harness specializations bundled inside the plugin directory.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub specializations: Vec<PluginSpecializationManifest>,

    /// Filesystem-resolved specialization descriptors, populated by `PluginManifest::load`.
    #[serde(skip)]
    pub resolved_specializations: Vec<PluginSpecializationDescriptor>,
}

impl PluginManifest {
    pub fn cli_binary_candidates<'a>(&'a self, primary: &'a str) -> Vec<&'a str> {
        super::bin_resolve::cli_binary_candidates(primary, &self.cli_binary_aliases)
    }

    pub fn cli_install_dirs(&self, platform: &str) -> Vec<PathBuf> {
        let Some(templates) = self.cli_install_dirs.get(platform) else {
            return Vec::new();
        };
        let home = super::bin_resolve::current_home_dir();
        super::bin_resolve::expand_install_dirs(
            templates,
            &|key| std::env::var_os(key),
            home.as_deref(),
        )
    }
}

fn default_entry() -> String {
    "dist/plugin.js".to_string()
}

/// Manifests without a `capabilities` block are agent providers (every plugin
/// shipped before capabilities existed).
fn default_capabilities() -> Capabilities {
    Capabilities {
        attachments: Default::default(),
        remote_task: None,
        record_sources: Default::default(),
        agent_provider: true,
        subagent_visibility: false,
        reply_relay: false,
        tool_less: false,
        model_provider_config: false,
        context_attach: None,
        secret_backend: SecretBackendCap::default(),
        transcriber: false,
        dictation: false,
        graph_nodes: GraphNodesCap::default(),
        decision_model: Default::default(),
        glance_view: false,
        status_bubble: false,
        titlebar_tray: TitlebarTrayCap::default(),
        view: false,
        media_delivery: None,
        binary_transfer: None,
        agent_runtime: None,
        chat_backend: ChatBackendCap::default(),
        chat_preprocessor: ChatPreprocessorCap::default(),
        webhook_receiver: None,
        local_recording_trigger: None,
        receiver_status_query: None,
        tab_menu: Vec::new(),
        surfaces: Vec::new(),
        view_host_actions: Vec::new(),
        view_inputs: None,
        input_slots: Vec::new(),
        unknown: Default::default(),
    }
}

#[cfg(test)]
mod input_slots_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod titlebar_tray_tests;
