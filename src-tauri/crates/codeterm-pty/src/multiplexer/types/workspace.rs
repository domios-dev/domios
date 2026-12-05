use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A workspace contains multiple tabs and tracks which tab is active.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub tabs: Vec<String>,
    pub active_tab_id: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub cwd_missing: bool,
    /// Directory the daemon created for this workspace; host provenance, never wire input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provisioned_cwd: Option<String>,
    /// Protected workspaces cannot be closed via API or UI.
    #[serde(default)]
    pub protected: bool,
    /// Creation order for plan-limit locks; 0 until restore backfills a legacy item.
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(
        default,
        skip_deserializing,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub locked: bool,
    /// Sibling ordinal among workspaces. Only relative order within the group
    /// matters; the frontend sorts by it. Legacy snapshots default to 0.
    #[serde(default)]
    pub sort_order: i32,
    #[serde(
        default,
        skip_serializing_if = "codeterm_types::plan::task_key::WorkspaceTaskKeys::is_unissued"
    )]
    pub task_keys: codeterm_types::plan::task_key::WorkspaceTaskKeys,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, TS)]
#[serde(rename_all = "snake_case")]
pub enum ContextEpochTransport {
    #[default]
    AgentProvider,
    ChatBackend,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, TS)]
#[serde(rename_all = "snake_case")]
pub enum ContextEpochBoundary {
    #[default]
    ContextReset,
    ProviderHandoff,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ContextEpochArchive {
    pub provider: String,
    pub cwd: String,
    pub session_id: String,
    #[serde(default)]
    pub transport: ContextEpochTransport,
    #[serde(default)]
    pub boundary: ContextEpochBoundary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub visit: Option<ProviderSessionVisit>,
}

/// Host-recorded authority and native message bounds for one provider visit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProviderSessionVisit {
    pub id: String,
    pub tab_id: String,
    pub account_id: Option<String>,
    pub account_namespace: Option<String>,
    pub launch_profile: Option<String>,
    pub model: Option<String>,
    pub session_name: Option<String>,
    pub last_used_ms: u64,
    pub start_after: Option<codeterm_types::agent::delivery::SourceRecord>,
    pub end_at: Option<codeterm_types::agent::delivery::SourceRecord>,
    pub end_offset: Option<u64>,
    pub start_digest: Option<String>,
    pub end_digest: Option<String>,
    pub source_identity: Option<String>,
}

impl super::Tab {
    pub fn archive_provider_visit(
        &mut self,
        provider: &str,
        cwd: &str,
        session_id: &str,
        transport: ContextEpochTransport,
        visit: ProviderSessionVisit,
    ) {
        if session_id.is_empty() {
            return;
        }
        self.context_epoch_archives.push(ContextEpochArchive {
            provider: provider.to_owned(),
            cwd: cwd.to_owned(),
            session_id: session_id.to_owned(),
            transport,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: Some(visit),
        });
    }
}
