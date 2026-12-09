pub use codeterm_types::workspace_app::{
    AppCliSpec, AppEmbedHeightSpec, AppEmbedSpec, CoreAppAudience,
};

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const WORKSPACE_APP_PROTOCOL_VERSION: u32 = 1;
pub const DEFAULT_OPEN_LINK_HANDLE: &str = "open";
pub const DEFAULT_BACKEND_MOUNT: &str = "/api";
pub const DEFAULT_BACKEND_STARTUP_TIMEOUT_MS: u64 = 10_000;
pub const MAX_BACKEND_STARTUP_TIMEOUT_MS: u64 = 30_000;
fn default_entry() -> String {
    "index.html".to_string()
}

fn default_backend_mount() -> String {
    DEFAULT_BACKEND_MOUNT.to_string()
}

fn default_legacy_scope() -> AppScope {
    AppScope::General
}

fn default_legacy_icon() -> String {
    "box".to_string()
}

fn default_legacy_description() -> String {
    "Workspace app".to_string()
}

fn deserialize_legacy_icon<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    Ok(value
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(default_legacy_icon))
}

fn deserialize_legacy_description<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    Ok(value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(default_legacy_description))
}

fn deserialize_optional_slug<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

fn default_manifest_revision() -> u64 {
    1
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppForkProvenance {
    pub slug: String,
    pub revision: u64,
    /// Content identity of the bundled upstream when forked: the core bundle hash or the plugin version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Derived on every catalog read, never trusted from disk.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub upstream_updated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppImportProvenance {
    pub file_hash: String,
    pub exported_by: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilityAppEntry {
    pub slug: String,
    pub title: String,
    pub description: String,
    #[serde(default = "default_true")]
    pub installed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub core: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<CoreAppAudience>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_backend: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sensitive_permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opens: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub embeds: Vec<String>,
    pub installed_scopes: Vec<String>,
    pub running: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    pub editable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<AppForkProvenance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<String>,
    pub launch: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppChannelCatalogState {
    Ready,
    Stale,
    Offline,
    Missing,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppChannelCatalogStatus {
    pub channel: String,
    pub state: AppChannelCatalogState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AvailableChannelApp {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub icon: String,
    pub channel: String,
    pub plugin_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opens: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<CoreAppAudience>,
    #[serde(default)]
    pub has_backend: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend_command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sensitive_permissions: Vec<String>,
    #[serde(default = "default_true")]
    pub compatible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    pub install: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AppScope {
    Tab { tab_id: String },
    Team { team_id: String },
    General,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkspaceAppSource {
    Dir {
        path: String,
        #[serde(default = "default_entry")]
        entry: String,
    },
    Url {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        watch_path: Option<String>,
    },
    Backend,
    Builtin {
        id: String,
    },
    Core {
        slug: String,
        #[serde(default = "default_entry")]
        entry: String,
    },
    Surface {
        plugin_id: String,
        surface_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppBackendSpec {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default = "default_backend_mount")]
    pub mount: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppBackendStatus {
    Starting,
    Running,
    Exited,
    Failed,
    NeedsRuntime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppBackendRuntimeInfo {
    pub status: AppBackendStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requirement: Option<super::node_runtime::NodeRuntimeRequirement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SavedWorkspaceApp {
    pub id: String,
    pub slug: String,
    #[serde(default)]
    pub workspace_id: String,
    #[serde(default = "default_legacy_scope")]
    pub scope: AppScope,
    #[serde(default)]
    pub installed_scopes: Vec<AppScope>,
    #[serde(default)]
    pub bundled_by_team: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_by_plugin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_by_plugin_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_version: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub core: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<CoreAppAudience>,
    pub title: String,
    #[serde(
        default = "default_legacy_description",
        deserialize_with = "deserialize_legacy_description"
    )]
    pub description: String,
    #[serde(
        default = "default_legacy_icon",
        deserialize_with = "deserialize_legacy_icon"
    )]
    pub icon: String,
    #[serde(default)]
    pub open_handles: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opens: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub embeds: Vec<AppEmbedSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<AppForkProvenance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_from: Option<AppImportProvenance>,
    #[serde(default = "default_manifest_revision")]
    pub revision: u64,
    pub source: WorkspaceAppSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<AppBackendSpec>,
    pub protocol_version: u32,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ActiveAppInstance {
    pub app_id: String,
    pub slug: Option<String>,
    #[serde(default)]
    pub workspace_id: String,
    pub scope: AppScope,
    #[serde(default)]
    pub bundled_by_team: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_by_plugin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_by_plugin_name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub core: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<CoreAppAudience>,
    pub title: String,
    #[serde(
        default = "default_legacy_description",
        deserialize_with = "deserialize_legacy_description"
    )]
    pub description: String,
    #[serde(
        default = "default_legacy_icon",
        deserialize_with = "deserialize_legacy_icon"
    )]
    pub icon: String,
    #[serde(default)]
    pub open_handles: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opens: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub embeds: Vec<AppEmbedSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<AppForkProvenance>,
    pub saved: bool,
    pub source: WorkspaceAppSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<AppBackendSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend_runtime: Option<AppBackendRuntimeInfo>,
    /// App URL for processes (app CLIs, agents, curl): always reachable through the OS resolver.
    pub serve_url: String,
    /// The same content on the app's own browser site; only the webview frames it.
    #[serde(default)]
    pub frame_url: String,
    pub controller_tab_id: Option<String>,
    pub controller_tab_title: Option<String>,
    pub revision: u64,
    pub state: Option<Value>,
    pub created_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceAppsSnapshot {
    pub active: Vec<ActiveAppInstance>,
    pub saved: Vec<SavedWorkspaceApp>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub available: Vec<AvailableChannelApp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_status: Option<AppChannelCatalogStatus>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ListAppsFilter {
    pub workspace_id: Option<String>,
    pub scope: Option<String>,
    pub team_id: Option<String>,
    pub tab_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct OpenWorkspaceAppRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub scope: Option<AppScope>,
    #[serde(default)]
    pub bundled_by_team: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub open_handles: Option<Vec<String>>,
    #[serde(default)]
    pub opens: Option<Vec<String>>,
    #[serde(default)]
    pub embeds: Option<Vec<AppEmbedSpec>>,
    #[serde(default)]
    pub when: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    #[serde(default)]
    pub source: Option<WorkspaceAppSource>,
    #[serde(default)]
    pub dir: Option<String>,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub watch_path: Option<String>,
    #[serde(default)]
    pub html: Option<String>,
    #[serde(default)]
    pub save: bool,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<AppBackendSpec>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct LaunchWorkspaceAppRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub scope: Option<AppScope>,
    pub slug: String,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct OpenAppLinkRequest {
    pub slug: String,
    pub object: String,
    #[serde(default)]
    pub handle: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
    #[serde(default)]
    pub caller_app_id: Option<String>,
    #[serde(default)]
    pub scope: Option<AppScope>,
    #[serde(default)]
    pub workspace_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OpenAppLinkResponse {
    pub instance: ActiveAppInstance,
    pub app_id: String,
    pub slug: String,
    pub reused: bool,
    pub handle: String,
    pub object: String,
    pub delivery_id: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct ForkWorkspaceAppRequest {
    pub slug: String,
    #[serde(default)]
    pub launch: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct UnforkWorkspaceAppRequest {
    pub slug: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ForkWorkspaceAppResponse {
    pub saved_app: SavedWorkspaceApp,
    pub dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<ActiveAppInstance>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct SaveWorkspaceAppRequest {
    #[serde(default, deserialize_with = "deserialize_optional_slug")]
    pub slug: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub open_handles: Option<Vec<String>>,
    #[serde(default)]
    pub opens: Option<Vec<String>>,
    #[serde(default)]
    pub embeds: Option<Vec<AppEmbedSpec>>,
    #[serde(default)]
    pub when: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    #[serde(default)]
    pub bundled_by_team: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<AppBackendSpec>,
    #[serde(default)]
    pub watch_path: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct InstallWorkspaceAppRequest {
    pub slug: String,
    #[serde(default)]
    pub scope: Option<AppScope>,
    #[serde(default)]
    pub accept_consent: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct UninstallWorkspaceAppRequest {
    pub slug: String,
    pub scope: AppScope,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SetWorkspaceAppOpenHandlesRequest {
    pub open_handles: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SaveWorkspaceAppResponse {
    #[serde(flatten)]
    pub instance: ActiveAppInstance,
    pub saved_app: SavedWorkspaceApp,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct BindWorkspaceAppRequest {
    #[serde(default)]
    pub controller_tab_id: Option<String>,
    #[serde(default)]
    pub scope: Option<AppScope>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum PostWorkspaceAppBody {
    Wrapped(WrappedPayload),
    Raw(Value),
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WrappedPayload {
    pub payload: Value,
    #[serde(default)]
    pub handle: Option<String>,
}

impl PostWorkspaceAppBody {
    pub fn into_parts(self) -> (Option<String>, Value) {
        match self {
            Self::Wrapped(wrapped) => (wrapped.handle, wrapped.payload),
            Self::Raw(raw) => (None, raw),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum UpdateWorkspaceAppStateBody {
    Wrapped(WrappedState),
    Raw(Value),
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WrappedState {
    pub state: Option<Value>,
}

impl UpdateWorkspaceAppStateBody {
    pub fn into_state(self) -> Option<Value> {
        match self {
            Self::Wrapped(wrapped) => wrapped.state,
            Self::Raw(Value::Null) => None,
            Self::Raw(raw) => Some(raw),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceAppStateResponse {
    pub app_id: String,
    pub revision: u64,
    pub state: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceAppBackendLogsResponse {
    pub app_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<AppBackendRuntimeInfo>,
    pub lines: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AppDockZone {
    Top,
    #[default]
    Right,
    Bottom,
    #[serde(alias = "corner")]
    BottomRight,
}

impl AppDockZone {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Top => "top",
            Self::Right => "right",
            Self::Bottom => "bottom",
            Self::BottomRight => "bottom-right",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AppUndockTarget {
    #[default]
    Tab,
    Floating,
}

impl AppUndockTarget {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tab => "tab",
            Self::Floating => "floating",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DockWorkspaceAppRequest {
    #[serde(default)]
    pub zone: AppDockZone,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UndockWorkspaceAppRequest {
    #[serde(default)]
    pub target: AppUndockTarget,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolveAppCliRequest {
    pub slug: String,
    #[serde(default)]
    pub instance: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AmbiguousInstanceCandidate {
    pub app_id: String,
    pub scope: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedAppCliPlan {
    pub app_id: String,
    pub slug: String,
    pub scope: AppScope,
    pub program: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prefix_args: Vec<String>,
    pub entry_path: String,
    pub payload_dir: String,
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unset_env: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceAppPlacementResponse {
    pub ok: bool,
    #[serde(default = "default_true")]
    pub applied: bool,
    pub action: String,
    pub app_id: String,
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<AppDockZone>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<AppUndockTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub actor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_tab_id: Option<String>,
    pub reopen_collapsed: bool,
    pub ts: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkspaceAppError {
    AppAlreadyRunning {
        app_id: String,
        controller_tab_id: Option<String>,
        controller_tab_title: Option<String>,
    },
    ControlledByAnotherTab {
        controller_tab_id: Option<String>,
        controller_tab_title: Option<String>,
    },
    AppBundledWithTeam {
        bundled_by_team: String,
        message: String,
    },
    AppBundledWithPlugin {
        bundled_by_plugin: String,
        message: String,
    },
    AppIsCore {
        slug: String,
        message: String,
    },
    AppNotAvailable {
        slug: String,
        install_hint: String,
        message: String,
    },
    ConsentRequired {
        reasons: Vec<String>,
        message: String,
    },
    AppNotRunning {
        slug: String,
        message: String,
    },
    AmbiguousInstance {
        slug: String,
        candidates: Vec<AmbiguousInstanceCandidate>,
        message: String,
    },
    CliEntryMissing {
        slug: String,
        message: String,
    },
    PlacementFailed {
        code: String,
        app_id: String,
        action: String,
        message: String,
    },
    PlacementTimeout {
        app_id: String,
        action: String,
        message: String,
    },
    InvalidPackage(String),
    PayloadTooLarge(String),
    OwnerOnly(String),
    Forbidden(String),
    NotFound(String),
    BadRequest(String),
    BackendStartFailed(String),
    Internal(String),
}

impl fmt::Display for WorkspaceAppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AppAlreadyRunning { app_id, .. } => {
                write!(f, "workspace app is already running ({app_id})")
            }
            Self::ControlledByAnotherTab { .. } => {
                write!(f, "workspace app is controlled by another tab or the owner")
            }
            Self::AppBundledWithTeam { message, .. }
            | Self::AppBundledWithPlugin { message, .. }
            | Self::AppIsCore { message, .. }
            | Self::AppNotAvailable { message, .. }
            | Self::ConsentRequired { message, .. }
            | Self::AppNotRunning { message, .. }
            | Self::AmbiguousInstance { message, .. }
            | Self::CliEntryMissing { message, .. }
            | Self::PlacementFailed { message, .. }
            | Self::PlacementTimeout { message, .. } => f.write_str(message),
            Self::InvalidPackage(msg)
            | Self::PayloadTooLarge(msg)
            | Self::OwnerOnly(msg)
            | Self::Forbidden(msg)
            | Self::NotFound(msg)
            | Self::BadRequest(msg)
            | Self::BackendStartFailed(msg)
            | Self::Internal(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for WorkspaceAppError {}
