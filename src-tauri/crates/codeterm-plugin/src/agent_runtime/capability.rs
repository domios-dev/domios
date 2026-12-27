use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "kebab-case")]
pub enum AgentRuntimeProtocol {
    StdioJsonrpc,
    #[serde(rename = "http-sse")]
    HttpSse,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum AgentRuntimeEnvelope {
    Jsonrpc2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct AgentRuntimeCommand {
    pub binary: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeLaunchProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    #[serde(skip_deserializing, default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_svg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub registry_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_url: Option<String>,
    pub binary: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub store_environment: Vec<RuntimeStoreEnvironmentEntry>,
    /// The agent process starts in a host-owned directory under the profile's data;
    /// its sessions still open in the tab's working directory.
    #[serde(default, skip_serializing_if = "is_false")]
    pub host_working_directory: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub install: Option<RuntimeProfileInstall>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub secret_env: BTreeMap<String, String>,
    /// Optional credentials: each variable is injected only when its secret is stored,
    /// and the listed declared sign-in methods accept an API key into that secret.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub auth_env: BTreeMap<String, RuntimeProfileAuthEnv>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub owner_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detection: Option<RuntimeProfileDetection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client_capabilities: Option<RuntimeProfileClientCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limits_source: Option<super::RuntimeProfileLimitsSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit_message: Option<RuntimeLimitMessage>,
    /// Agent versions that read a prompt sent during a turn inside that turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mid_turn_prompt: Option<RuntimeMidTurnPrompt>,
    /// The agent's own session mode that approves every action, applied to full-access launches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub full_access_mode: Option<String>,
    /// How far the agent's own permission questions reach; absent makes no claim about them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ask_scope: Option<RuntimeAskScope>,
    /// Maximum UTF-8 byte length accepted in a single prompt message; absent means undeclared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_message_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeLimitMessage {
    pub prefix: String,
    pub suffix: String,
    pub reset: RuntimeLimitReset,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional)]
    pub alternate_prefixes: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present_reset_prefix"
    )]
    #[ts(optional)]
    pub reset_prefix: Option<String>,
}

fn present_reset_prefix<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeLimitReset {
    Duration,
    Time,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeMidTurnPrompt {
    /// The first release, as the agent reports itself at initialize, that behaves this way.
    pub min_version: String,
    /// Dotted `_meta` path whose presence on a usage update marks the end of one model reply.
    pub reply_boundary: String,
}

impl RuntimeMidTurnPrompt {
    pub fn valid(&self) -> bool {
        let version = self.min_version.split('.').collect::<Vec<_>>();
        let path = self.reply_boundary.split('.').collect::<Vec<_>>();
        version.len() == 3
            && version.iter().all(|part| {
                (1..=6).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
            })
            && (1..=4).contains(&path.len())
            && path.iter().all(|part| {
                (1..=64).contains(&part.len())
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            })
    }
}

impl RuntimeLimitMessage {
    pub fn valid(&self) -> bool {
        let valid_prefix = |prefix: &str| {
            !prefix.is_empty()
                && prefix.chars().count() <= 512
                && !prefix.chars().any(char::is_control)
        };
        !self.prefix.is_empty()
            && self.prefix.chars().count() <= 512
            && self.suffix.chars().count() <= 512
            && !self
                .prefix
                .chars()
                .chain(self.suffix.chars())
                .any(char::is_control)
            && self.alternate_prefixes.len() <= 4
            && self
                .alternate_prefixes
                .iter()
                .all(|prefix| valid_prefix(prefix))
            && self.reset_prefix.as_deref().is_none_or(valid_prefix)
            && (self.alternate_prefixes.is_empty() || self.reset_prefix.is_some())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeAskScope {
    /// The agent confines its own work to the workspace and asks only to go beyond it.
    OutsideWorkspace,
}

impl RuntimeLaunchProfile {
    pub fn valid_session_mode(mode: &str) -> bool {
        (1..=128).contains(&mode.chars().count()) && !mode.chars().any(char::is_control)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeProfileClientCapabilities {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fs: Option<RuntimeProfileFileCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeProfileFileCapabilities {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub read_text_file: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub write_text_file: Option<bool>,
}

impl RuntimeProfileClientCapabilities {
    pub fn restrict(&self, bridges: &mut RuntimeClientBridges) {
        if let Some(fs) = &self.fs {
            bridges.fs_read &= fs.read_text_file.unwrap_or(true);
            bridges.fs_write &= fs.write_text_file.unwrap_or(true);
        }
        bridges.terminal &= self.terminal.unwrap_or(true);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeProfileAuthEnv {
    pub secret: String,
    pub methods: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeProfileInstall {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub distribution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub executable: Option<String>,
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub registry: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeProfileDetection {
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeInfrastructureProcess {
    pub executable: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args_prefix: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeSdkHost {
    pub bundle_script: String,
    pub sdk_package: String,
    pub sdk_version: String,
    pub min_host_runtime_version: String,
    pub executable_env: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub required_cli_binary: Option<String>,
    /// Native local owner turns in any tab may run via the installed CLI's own
    /// existing subscription sign-in without a separate distribution approval.
    #[serde(default, skip_serializing_if = "is_false")]
    pub native_local_owner_subscription: bool,
    /// SDK runtime emits native per-turn prompt suggestions when explicitly opted in.
    #[serde(default, skip_serializing_if = "is_false")]
    pub native_prompt_suggestions: bool,
    /// SDK runtime reports the prompt cache lifetime of every request, so an idle chat can be
    /// compacted before that cache expires.
    #[serde(default, skip_serializing_if = "is_false")]
    pub prompt_cache_lifetime: bool,
    /// SDK runtime exposes live session-scoped MCP server status, reconnect and toggle controls.
    #[serde(default, skip_serializing_if = "is_false")]
    pub live_mcp_controls: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRuntimeCapability {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sdk_runtime: Option<RuntimeSdkHost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub http_sse: Option<super::RuntimeHttpSse>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_image_paths: bool,
    /// The plugin's `mcpConfig` export reads and edits the harness's own MCP server settings.
    #[serde(default, skip_serializing_if = "is_false")]
    pub mcp_config: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub host_mcp: Option<super::RuntimeHostMcpDeclaration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub envelope: Option<AgentRuntimeEnvelope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub interrupt: Option<RuntimeInterruptCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client_bridges: Option<RuntimeClientBridges>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub launch_profiles: Option<BTreeMap<String, RuntimeLaunchProfile>>,
    /// Declarations a profile installed from this registry id inherits unless it declares its own.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub registry_defaults: BTreeMap<String, super::RuntimeRegistryDefaults>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub restricted_cli: Option<RestrictedCliCapability>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runtime_modes: Vec<RuntimeModeDescriptor>,
    /// Agent permission requests carry declared option kinds, so the host answers them from the
    /// launch policy and a full-access launch needs no command-line flag.
    #[serde(default, skip_serializing_if = "is_false")]
    pub host_approvals: bool,
    #[serde(default)]
    pub service_tiers: Vec<super::RuntimeServiceTier>,
    #[serde(default)]
    pub background_processes: bool,
    /// Late-start helper daemons spawned directly by the runtime itself (for example a PTY
    /// service daemon). Matching direct runtime descendants are treated as transparent
    /// infrastructure: excluded from user background work and protected from Stop while
    /// preserving their own real user command descendants.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub infrastructure_processes: Vec<RuntimeInfrastructureProcess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub goals: Option<RuntimeGoalCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thread_history: Option<RuntimeThreadHistoryCapability>,
    #[serde(default)]
    pub stored_history: bool,
    #[serde(default)]
    pub usage: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reset_credits_min_version: Option<String>,
    pub runtime: AgentRuntimeProtocol,
    pub command: AgentRuntimeCommand,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inherited_environment_exclusions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub store_environment: Vec<RuntimeStoreEnvironmentEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub login: Option<RuntimeLoginCapability>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub turn_scoped_requests: Vec<String>,
    /// While a turn or compaction is running, the host holds submits in its durable queue
    /// rather than writing them immediately. Implied when `turn_scoped_requests` includes `"submitTurn"`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub holds_busy_sends: bool,
    /// The runtime emits normalized foreground `tool_call` running/terminal boundary updates.
    #[serde(default, skip_serializing_if = "is_false")]
    pub tool_boundary: bool,
    /// Static declaration that this runtime accepts input into a running turn.
    #[serde(default, skip_serializing_if = "is_false")]
    pub mid_turn_input: bool,
    /// Static reply semantics for mid-turn input when `mid_turn_input` is declared statically.
    #[serde(
        default,
        skip_serializing_if = "super::RuntimeMidTurnReply::is_delivered"
    )]
    pub mid_turn_reply: super::RuntimeMidTurnReply,
    /// The runtime proves unread mid-turn input was cancelled on Stop via `SendWithdrawn`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub proves_withdrawal: bool,
    /// Native `compact` control acknowledges before compaction finishes; subsequent events report completion.
    #[serde(default, skip_serializing_if = "is_false")]
    pub async_compaction: bool,
    /// Error codes a turn-scoped submit returns only before its prompt reaches the agent.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(type = "Array<number>")]
    pub unwritten_refusal_codes: Vec<i64>,
    /// Maximum UTF-8 byte length accepted in a single prompt message; overridden by a launch profile's own limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_message_bytes: Option<usize>,
    pub request_methods: BTreeMap<String, Vec<String>>,
    pub notification_methods: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum RestrictedCliCapability {
    ExecpolicyServiceOperations {
        #[serde(
            rename = "metadataDirectory",
            deserialize_with = "deserialize_metadata_directory"
        )]
        metadata_directory: String,
    },
}

impl RestrictedCliCapability {
    pub fn metadata_directory(&self) -> &str {
        match self {
            Self::ExecpolicyServiceOperations { metadata_directory } => metadata_directory,
        }
    }

    pub fn valid_metadata_directory(value: &str) -> bool {
        (2..=64).contains(&value.len())
            && value.starts_with('.')
            && !value.eq_ignore_ascii_case(".git")
            && value[1..]
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    }
}

fn deserialize_metadata_directory<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if RestrictedCliCapability::valid_metadata_directory(&value) {
        Ok(value)
    } else {
        Err(serde::de::Error::custom(
            "restricted CLI metadata must be a direct protected directory component",
        ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeLoginCapability {
    pub methods: Vec<RuntimeLoginMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal_command: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeLoginMethod {
    Browser,
    Device,
    ApiKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeGoalCapability {
    pub actions: Vec<RuntimeGoalAction>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeGoalAction {
    Read,
    Cancel,
    Pause,
    Resume,
    Complete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeThreadHistoryCapability {
    pub actions: Vec<RuntimeThreadHistoryAction>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeThreadHistoryAction {
    Fork,
    Revert,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeModeDescriptor {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeClientBridges {
    pub fs_read: bool,
    pub fs_write: bool,
    pub terminal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeInterruptCapability {
    pub before_first_turn: bool,
    /// The runtime starts turns no host request owns, and reports the end of each one.
    #[serde(default)]
    pub agent_started_turns: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeStoreRootRole {
    #[default]
    Data,
    Config,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeStorePathKind {
    Directory,
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeStoreEnvironmentEntry {
    pub variable: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub role: Option<RuntimeStoreRootRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub instance_subdir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub subdir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<RuntimeStorePathKind>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub required: bool,
}

impl AgentRuntimeCapability {
    pub fn effective_store_environment(
        &self,
        profile: Option<&str>,
    ) -> Vec<RuntimeStoreEnvironmentEntry> {
        let mut entries = self.store_environment.clone();
        if let Some(profile_entries) = profile
            .and_then(|name| self.launch_profiles.as_ref()?.get(name))
            .map(|entry| &entry.store_environment)
        {
            for item in profile_entries {
                if let Some(existing) = entries
                    .iter_mut()
                    .find(|existing| existing.variable.eq_ignore_ascii_case(&item.variable))
                {
                    *existing = item.clone();
                } else {
                    entries.push(item.clone());
                }
            }
        }
        entries
    }

    pub fn effective_max_message_bytes(&self, profile: Option<&str>) -> Option<usize> {
        profile
            .and_then(|name| self.launch_profiles.as_ref()?.get(name))
            .and_then(|entry| entry.max_message_bytes)
            .or(self.max_message_bytes)
            .filter(|&limit| limit > 0)
    }

    pub fn holds_busy_submits(&self) -> bool {
        self.holds_busy_sends
            || self
                .turn_scoped_requests
                .iter()
                .any(|kind| kind == "submitTurn")
    }
}

fn is_false(value: &bool) -> bool {
    !value
}
