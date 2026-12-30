//! Declared provider capability classes. These are the discriminants core
//! branches on — never a provider id — so a drop-in plugin reaches the same
//! code paths a native provider does.

use serde::{Deserialize, Serialize};

const MAX_TYPED_FOLLOW_UP_CHARS: usize = 160;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PasteCapability {
    #[serde(default = "default_bracketed_paste_support")]
    pub supports_bracketed_paste: bool,
    #[serde(default)]
    pub multiline: Option<MultilinePasteStrategy>,
    #[serde(default)]
    pub untrusted_above_lines: usize,
    #[serde(default)]
    pub typed_follow_up: String,
    #[serde(default)]
    pub paste_marker_when: PasteMarkerWhen,
    #[serde(default)]
    pub marks_routed_messages: bool,
}

/// Events proving the provider's own input loop owns its PTY. A TUI that binds
/// its session before mounting input turns earlier keystrokes into draft text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum InputAttachSignal {
    #[default]
    None,
    BracketedPaste,
    /// Also waits for this launch's own session-start hook, before which the
    /// provider shows pasted text but ignores Enter.
    SessionStartAndBracketedPaste,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PasteMarkerWhen {
    #[default]
    Always,
    Multiline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MultilinePasteStrategy {
    TaggedBlock,
}

fn default_bracketed_paste_support() -> bool {
    true
}

impl PasteCapability {
    pub fn is_valid_typed_follow_up(follow_up: &str) -> bool {
        !follow_up.trim().is_empty()
            && follow_up.chars().count() <= MAX_TYPED_FOLLOW_UP_CHARS
            && !follow_up.chars().any(|character| {
                (character.is_control() && character != '\n')
                    || matches!(character, '\u{2028}' | '\u{2029}')
            })
    }

    pub fn marker_applies_to(&self, text: &str) -> bool {
        match self.paste_marker_when {
            PasteMarkerWhen::Always => true,
            PasteMarkerWhen::Multiline => text.contains('\n'),
        }
    }

    pub fn typed_follow_up_for(&self, text: &str) -> Option<&str> {
        let follow_up = self.typed_follow_up.as_str();
        (text.lines().count() > self.untrusted_above_lines
            && self.marker_applies_to(text)
            && Self::is_valid_typed_follow_up(follow_up))
        .then_some(follow_up)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct SandboxedLinuxLaunchCapability {
    pub network_access_args: Vec<String>,
    pub network_access_config_path: String,
    pub network_access_setting: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ModelCatalogueAuthority {
    FreeForm,
    Authoritative,
}

impl Default for ModelCatalogueAuthority {
    fn default() -> Self {
        Self::FreeForm
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ConfigEnvironmentLookup {
    Inherited(Option<std::ffi::OsString>),
    AccountScoped {
        selected: Option<Option<std::ffi::OsString>>,
        inherited: Option<std::ffi::OsString>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelCatalogueConfigFileEnvironment {
    pub variable: String,
    #[serde(default)]
    pub subdir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_file: Option<String>,
}

impl ModelCatalogueConfigFileEnvironment {
    fn read_root(&self) -> crate::js_runtime::manifest::ReadRootEnvironment {
        crate::js_runtime::manifest::ReadRootEnvironment {
            variable: self.variable.clone(),
            subdir: self.subdir.clone(),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        self.read_root().validate()?;
        if let Some(fallback) = &self.fallback_file {
            if fallback.trim().is_empty() || fallback.contains('\0') {
                return Err("model catalogue fallbackFile must be a non-empty path".into());
            }
        }
        Ok(())
    }

    fn resolve_with(
        &self,
        lookup: ConfigEnvironmentLookup,
        expand_home: impl Fn(&str) -> Option<std::path::PathBuf>,
    ) -> Option<std::path::PathBuf> {
        self.validate().ok()?;
        let root = self.read_root();
        match lookup {
            ConfigEnvironmentLookup::Inherited(value) => root
                .resolve(value)
                .or_else(|| self.fallback_file.as_deref().and_then(expand_home)),
            ConfigEnvironmentLookup::AccountScoped {
                selected,
                inherited,
            } => {
                if self.fallback_file.is_some() {
                    selected.and_then(|value| root.resolve(value))
                } else {
                    root.resolve(selected.unwrap_or(inherited))
                }
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, ts_rs::TS)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelCatalogueCapability {
    pub authority: ModelCatalogueAuthority,
    pub live_discovery_required: bool,
    /// With no model chosen, a session starts without one, so the person's own
    /// CLI default applies instead of the declared default model.
    pub harness_default: bool,
    /// Config files whose change voids a cached model snapshot (e.g. the
    /// provider's own model registry). Fingerprint-only, never a sandboxed read.
    pub config_files: Vec<String>,
    pub config_file_environments: Vec<ModelCatalogueConfigFileEnvironment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub identity_families: Option<Vec<super::ModelIdentityFamily>>,
}

impl ModelCatalogueCapability {
    pub const fn authoritative() -> Self {
        Self {
            authority: ModelCatalogueAuthority::Authoritative,
            live_discovery_required: false,
            harness_default: false,
            config_files: Vec::new(),
            config_file_environments: Vec::new(),
            identity_families: None,
        }
    }

    pub const fn authoritative_live() -> Self {
        Self {
            authority: ModelCatalogueAuthority::Authoritative,
            live_discovery_required: true,
            harness_default: false,
            config_files: Vec::new(),
            config_file_environments: Vec::new(),
            identity_families: None,
        }
    }

    /// Cache-fingerprint inputs: credential files first, then the declared
    /// config paths. Fingerprint-only - never feeds declared_files/denied_reads.
    pub fn fingerprint_files(
        &self,
        credential_files: Vec<std::path::PathBuf>,
    ) -> Vec<std::path::PathBuf> {
        self.fingerprint_files_resolved(
            credential_files,
            |variable| {
                let value = crate::provider_account::environment(variable);
                if crate::provider_account::current().is_some() {
                    if crate::provider_account::environment_is_selected(variable) {
                        ConfigEnvironmentLookup::AccountScoped {
                            selected: Some(value),
                            inherited: None,
                        }
                    } else {
                        ConfigEnvironmentLookup::AccountScoped {
                            selected: None,
                            inherited: value,
                        }
                    }
                } else {
                    ConfigEnvironmentLookup::Inherited(value)
                }
            },
            crate::js_runtime::PluginManifest::expand_home,
            || std::env::current_dir().ok(),
        )
    }

    pub fn fingerprint_files_with(
        &self,
        credential_files: Vec<std::path::PathBuf>,
        environment: impl Fn(&str) -> Option<std::ffi::OsString>,
        expand_home: impl Fn(&str) -> Option<std::path::PathBuf>,
        current_dir: impl Fn() -> Option<std::path::PathBuf>,
    ) -> Vec<std::path::PathBuf> {
        self.fingerprint_files_resolved(
            credential_files,
            |variable| ConfigEnvironmentLookup::Inherited(environment(variable)),
            expand_home,
            current_dir,
        )
    }

    fn fingerprint_files_resolved(
        &self,
        credential_files: Vec<std::path::PathBuf>,
        lookup_environment: impl Fn(&str) -> ConfigEnvironmentLookup,
        expand_home: impl Fn(&str) -> Option<std::path::PathBuf>,
        current_dir: impl Fn() -> Option<std::path::PathBuf>,
    ) -> Vec<std::path::PathBuf> {
        let mut files = credential_files;
        files.extend(
            self.config_files
                .iter()
                .filter_map(|path| expand_home(path)),
        );
        files.extend(self.config_file_environments.iter().filter_map(|source| {
            source.resolve_with(lookup_environment(&source.variable), &expand_home)
        }));
        files = files
            .into_iter()
            .filter_map(|path| {
                if path.is_absolute() {
                    Some(path)
                } else {
                    current_dir().map(|cwd| cwd.join(path))
                }
            })
            .collect();
        let mut seen = std::collections::HashSet::new();
        files.retain(|path| seen.insert(path.clone()));
        files
    }
}

#[cfg(test)]
mod tests;

/// How a running agent tab changes its model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ModelSwitchMode {
    Live,
    LiveCommand,
    NextTurn,
    RestartResume,
    #[default]
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSwitchCommands {
    #[serde(default)]
    pub during_turn: bool,
    pub model: ModelSwitchCommand,
    pub effort: Option<ModelSwitchCommand>,
    #[serde(default)]
    pub confirmation_source: ModelSwitchConfirmationSource,
    #[serde(default)]
    pub transcript: ModelSwitchTranscript,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_completion: Option<ModelSwitchTurnCompletion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_input_regex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSwitchTurnCompletion {
    pub source: ModelSwitchCompletionSource,
    pub event_pointer: String,
    pub event_value: String,
    pub session_pointer: String,
    pub start_event_value: String,
    pub turn_pointer: String,
    pub active_turn_pointer: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSwitchCompletionSource {
    SessionJsonl,
    SessionFile,
}

impl ModelSwitchTurnCompletion {
    pub fn record_path(
        &self,
        provider: &dyn super::AgentProvider,
        cwd: &str,
        session: &str,
    ) -> Option<std::path::PathBuf> {
        match self.source {
            ModelSwitchCompletionSource::SessionJsonl => provider.session_jsonl_path(cwd, session),
            ModelSwitchCompletionSource::SessionFile => provider.session_file_path(cwd, session),
        }
    }
}

/// Session-file turn boundary for consumers that must not follow model-switch execution.
/// Present only when `turnCompletion.source` is `session_file`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionFileTurnBoundary {
    pub event_pointer: String,
    pub event_value: String,
    pub session_pointer: String,
}

impl SessionFileTurnBoundary {
    pub fn from_commands(commands: &ModelSwitchCommands) -> Option<Self> {
        let completion = commands.turn_completion.as_ref()?;
        if completion.source != ModelSwitchCompletionSource::SessionFile {
            return None;
        }
        if completion.event_pointer.is_empty()
            || completion.event_value.is_empty()
            || completion.session_pointer.is_empty()
        {
            return None;
        }
        Some(Self {
            event_pointer: completion.event_pointer.clone(),
            event_value: completion.event_value.clone(),
            session_pointer: completion.session_pointer.clone(),
        })
    }

    /// A newly appended session-file slice contains this session's turn completion.
    pub fn matches_append(&self, session_id: &str, bytes: &[u8]) -> bool {
        bytes.split(|byte| *byte == b'\n').any(|line| {
            let Ok(record) = serde_json::from_slice::<serde_json::Value>(line) else {
                return false;
            };
            record
                .pointer(&self.event_pointer)
                .and_then(serde_json::Value::as_str)
                == Some(self.event_value.as_str())
                && record
                    .pointer(&self.session_pointer)
                    .and_then(serde_json::Value::as_str)
                    == Some(session_id)
        })
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModelSwitchConfirmationSource {
    #[default]
    Transcript,
    SessionIdentity,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSwitchTranscript {
    pub record_type: String,
    pub content_path: Vec<String>,
    pub prefix: String,
    pub suffix: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignored_content_regexes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_record_sources: Vec<ModelSwitchTranscriptRecordSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSwitchTranscriptRecordSource {
    pub record_type: String,
    pub content_path: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum SwitchConfirmationPromptKind {
    SwitchConfirmation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSwitchCommand {
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation_prompt_kind: Option<SwitchConfirmationPromptKind>,
    #[serde(default)]
    pub confirmation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<ModelSwitchPrompt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picker: Option<ModelSwitchPicker>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSwitchPicker {
    pub screen_regex: String,
    pub selected_regex: String,
    pub target_regex: String,
    pub position: ModelSwitchPickerPosition,
    pub previous_key: String,
    pub next_key: String,
    pub response_key: String,
    pub cancel_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSwitchPickerPosition {
    Number,
    Column,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSwitchPrompt {
    pub screen_regex: String,
    pub response_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cancel_keys: Vec<String>,
}

/// Which runtime drives a provider's tab: a PTY process or a JS chatBackend.
/// Replaces the old injected `kind` string and is the spawn discriminant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ProviderTransport {
    Pty,
    ChatBackend,
}

/// What behavior surface a provider exposes for configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, ts_rs::TS)]
#[serde(tag = "model", rename_all = "snake_case")]
pub enum BehaviorConfig {
    #[default]
    None,
    OwnPromptSet,
    PresetsAndSystemPrompt,
    Graph,
}

/// How a system prompt reaches the provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum SystemPromptDelivery {
    CliFlag(String),
    SessionConfig,
    External,
}

/// Who composes the conversational context a backend sends: the provider itself
/// (native, today's behaviour everywhere) or the host, which hands over a turn
/// it composed and recorded.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ContextOwner {
    #[default]
    Plugin,
    Host,
}

impl ContextOwner {
    /// Resolve a declared value against the closed set. `None` ⇒ the caller
    /// fails the parse; an unknown string must never resolve to `Plugin`.
    pub fn parse(name: &str) -> Option<Self> {
        serde_json::from_value(serde_json::Value::String(name.to_string())).ok()
    }

    pub fn is_plugin(&self) -> bool {
        matches!(self, Self::Plugin)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ProviderTrust {
    System,
    Unverified,
    ThirdParty,
    #[default]
    Unknown,
}

/// Structured rejection when a requested reasoning effort is not supported by a
/// provider. Carries the exact supported set so callers surface an honest error
/// instead of silently downgrading. Serializable for API/CLI/report payloads.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub struct ReasoningEffortRejection {
    pub provider: String,
    pub requested: String,
    pub supported: Vec<String>,
}

impl std::fmt::Display for ReasoningEffortRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.supported.is_empty() {
            write!(
                f,
                "provider '{}' does not support reasoning-effort selection (requested '{}')",
                self.provider, self.requested
            )
        } else {
            write!(
                f,
                "provider '{}' does not support reasoning effort '{}'; supported: {}",
                self.provider,
                self.requested,
                self.supported.join(", ")
            )
        }
    }
}

impl std::error::Error for ReasoningEffortRejection {}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ProviderAllowanceCapability {
    pub default_reserve_pct: f32,
    pub telemetry_max_age_ms: u64,
}

/// Core hook-ingestion endpoints a declared hook event may target. Closed
/// set: a roster naming any other route fails registration at install.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookIngestionRoute {
    Permission,
    Stop,
    SessionStart,
    /// A provider reporting its own live turn state. Separate from `Stop`,
    /// which is a turn-completion notification with side effects.
    SessionState,
}

impl HookIngestionRoute {
    /// Resolve a declared route name against the closed set.
    pub fn parse(name: &str) -> Option<Self> {
        serde_json::from_value(serde_json::Value::String(name.to_string())).ok()
    }
}

/// The structured live-state verdict a `session_state` event commits to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderStateVerdict {
    Working,
    Waiting,
    Idle,
}

impl ProviderStateVerdict {
    /// Resolve a declared verdict name against the closed set.
    pub fn parse(name: &str) -> Option<Self> {
        serde_json::from_value(serde_json::Value::String(name.to_string())).ok()
    }
}

/// One declared hook event: the provider-side event name and the core
/// ingestion route its POSTs land on. `verdict` is meaningful only on the
/// `session_state` route, where it names the state the event commits to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "snake_case")]
pub struct HookEventBinding {
    pub event: String,
    pub route: HookIngestionRoute,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<ProviderStateVerdict>,
}

/// The verdict a declared roster commits an incoming event to. An undeclared
/// event, an event off the `session_state` route, or one declared without a
/// verdict all yield `None` — nothing changes.
pub fn declared_state_verdict(
    roster: &[HookEventBinding],
    event: &str,
) -> Option<ProviderStateVerdict> {
    let event = event.trim();
    roster
        .iter()
        .find(|binding| binding.event == event)
        .filter(|binding| binding.route == HookIngestionRoute::SessionState)
        .and_then(|binding| binding.verdict)
}

/// The minimal roster every hooked provider posts today: SessionStart is the
/// session-binding event a hook install carries even when nothing else is wired.
pub fn session_start_hook_roster() -> Vec<HookEventBinding> {
    vec![HookEventBinding {
        event: "SessionStart".into(),
        route: HookIngestionRoute::SessionStart,
        verdict: None,
    }]
}

/// Optional `integration.trust_grant` capability: after integration install,
/// core invokes the provider-owned grant exactly once with these managed hook
/// key(s). The provider's own CLI is the only trust-hash authority.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct IntegrationTrustGrantCapability {
    pub managed_keys: Vec<String>,
}

/// Core's install seam: install, then invoke a declared trust grant exactly
/// once with the declared managed key(s). `Ok(None)` ⇒ no capability declared.
pub fn install_integration_with_trust_grant(
    provider: &dyn super::AgentProvider,
    api_port: u16,
    options: &super::IntegrationInstallOptions,
) -> Result<Option<serde_json::Value>, String> {
    provider.install_integration(api_port, options)?;
    let Some(capability) = provider.integration_trust_grant_capability() else {
        return Ok(None);
    };
    let outcome = provider.grant_integration_trust(&capability.managed_keys);
    if outcome.get("granted").and_then(serde_json::Value::as_bool) != Some(true) {
        let reason = outcome
            .get("reason")
            .and_then(serde_json::Value::as_str)
            .filter(|reason| !reason.trim().is_empty())
            .unwrap_or("provider did not confirm hook trust");
        return Err(format!("provider integration trust grant failed: {reason}"));
    }
    Ok(Some(outcome))
}

/// Marker prefix on a provider error meaning the plugin was denied a sandbox
/// capability during the call — it is confined and missing something it needs,
/// which is a different fact from "the upstream source failed". Callers match
/// on this constant, never on the sentence after it.
pub const CAPABILITY_DENIED_ERROR: &str = "capability_denied:";

/// Re-attribute a plugin call's failure when the sandbox denied a capability
/// while it ran. A confined provider that quietly returns nothing is the
/// failure mode that leaves a usage gauge frozen with nothing to explain it;
/// this is what gives that state a name the host can carry to the user.
pub fn attribute_capability_denial(
    outcome: Result<String, String>,
    denials_before: u64,
    denials_after: u64,
) -> Result<String, String> {
    match outcome {
        Ok(raw) => Ok(raw),
        Err(detail) if denials_after > denials_before => {
            Err(format!("{CAPABILITY_DENIED_ERROR} {detail}"))
        }
        Err(detail) => Err(detail),
    }
}

/// Whether a provider error carries the capability-denied marker.
pub fn is_capability_denied(error: &str) -> bool {
    error.starts_with(CAPABILITY_DENIED_ERROR)
}

#[cfg(test)]
mod capability_denial_tests {
    use super::*;

    #[test]
    fn a_failure_with_a_fresh_denial_is_reported_as_lost_capability() {
        let out = attribute_capability_denial(Err("fetchUsage returned null".into()), 3, 4);
        let err = out.expect_err("still a failure");
        assert!(
            is_capability_denied(&err),
            "a confined plugin's dead call must name itself: {err}"
        );
    }

    #[test]
    fn a_failure_without_a_denial_keeps_its_own_cause() {
        let out = attribute_capability_denial(Err("request timed out".into()), 3, 3);
        let err = out.expect_err("still a failure");
        assert!(
            !is_capability_denied(&err),
            "an upstream failure must not be blamed on confinement: {err}"
        );
    }

    #[test]
    fn a_success_is_never_rewritten_even_if_something_else_was_denied() {
        let out = attribute_capability_denial(Ok("weekly 7%".into()), 0, 9);
        assert_eq!(out.unwrap(), "weekly 7%");
    }
}
