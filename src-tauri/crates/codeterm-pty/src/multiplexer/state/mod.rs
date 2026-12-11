use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use ts_rs::TS;

use serde::Serialize;
use uuid::Uuid;

use super::types::{AgentRole, Tab, TabBacking, TabType, TitleLevel, Workspace};
use codeterm_types::agent::role_kind;
use codeterm_types::team::Team;

mod alias;
mod closed;
mod creation_order;
mod lifecycle;
mod locks;
pub use lifecycle::{LifecyclePatch, ReadSet, LIFECYCLE_CONTEXT_CONFLICT};
pub mod names;
mod reorder;
mod role;
mod snapshot;
mod status_view;
mod tab;
mod tab_runtime;
mod task_keys;
mod unique_titles;
mod wire_snapshot;
mod workspace;

pub use closed::{
    ArchivedTab, ClosedGroup, ClosedHistoryBatch, ClosedStructure, ClosedStructureView,
    ClosedTabView, ClosedTabsStore, ClosedTranscript, ClosedTranscriptReader, GroupKind,
    PreparedWorkspaceClose, StructureState, TabCloseReservation, CLOSED_GROUP_CAP,
    RECENTLY_CLOSED_CAP, RECENTLY_CLOSED_VIEW_LIMIT,
};
pub use locks::{LimitGateChange, MuxLocks};
pub use snapshot::{is_shutdown_failure, SnapshotMergeReport};
pub use status_view::{
    effective_tab_status, resolved_tab_status, snapshot_with_status_until, tab_status_label,
};

#[cfg(test)]
mod tests;

/// Generate a short 8-char hex ID (from UUID v4).
fn short_id() -> String {
    let uuid = Uuid::new_v4();
    let bytes = uuid.as_bytes();
    format!(
        "{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3]
    )
}

/// Lightweight workspace summary for listing.
#[derive(Debug, Clone, Serialize, TS)]
pub struct WorkspaceInfo {
    pub id: String,
    pub name: String,
    pub tab_count: usize,
    pub is_active: bool,
    pub cwd: Option<String>,
    pub cwd_missing: bool,
    pub protected: bool,
    pub tab_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub locked: bool,
    /// Set to true when create_workspace deduped by cwd (no new ws was created).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub existing: Option<bool>,
    /// True when the daemon created this workspace's directory.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub provisioned: bool,
}

/// Central multiplexer state: workspaces, tabs, tabs, and their relationships.
pub struct MultiplexerState {
    workspaces: Vec<Workspace>,
    tabs: HashMap<String, Tab>,
    active_workspace_id: Option<String>,
    focused_tab_id: Option<String>,
    /// Reverse lookup: pty_id -> tab_id for O(1) resolution.
    pty_to_tab: HashMap<String, String>,
    /// Alias registry: human-readable name -> tab_id.
    tab_aliases: HashMap<String, String>,
    /// Team registry: team_id -> Team. Membership itself lives on each tab's
    /// `team_id`; this holds the team's own metadata (name, lifecycle). Persisted
    /// in the session snapshot.
    teams: HashMap<String, Team>,
    team_order: Vec<String>,
    /// Monotonic snapshot generation. Every `snapshot()` stamps a strictly
    /// increasing value so the frontend reducer can ignore a stale snapshot
    /// (older generation) that resolves after a newer one — kills the
    /// spawn-then-blink race where a pre-tab `mux_get_state` clobbers the tab.
    generation: AtomicU64,
    /// Durable history writes are drained after mux commits; snapshots use the store's cached views.
    pub(super) closed_store: ClosedTabsStore,
    defer_closed_history: bool,
    pending_closed_history: Vec<closed::ClosedHistoryWrite>,
    pending_closed_transcripts: Vec<ClosedTranscript>,
    workspace_close_reservations: HashMap<String, String>,
    tab_close_reservations: HashMap<String, (String, String)>,
    /// Entitlement admission source for lock marks; the service swaps it when the plan changes.
    limit_gate: codeterm_entitlements::LimitGate,
}

pub struct TeamCloseTransaction {
    staged: MultiplexerState,
}

impl TeamCloseTransaction {
    pub fn state_mut(&mut self) -> &mut MultiplexerState {
        &mut self.staged
    }

    pub fn commit(self, target: &mut MultiplexerState, closed_roots: &[String]) {
        for tab_id in closed_roots {
            target.record_cascade_close(tab_id);
        }
        target.workspaces = self.staged.workspaces;
        target.tabs = self.staged.tabs;
        target.active_workspace_id = self.staged.active_workspace_id;
        target.focused_tab_id = self.staged.focused_tab_id;
        target.pty_to_tab = self.staged.pty_to_tab;
        target.tab_aliases = self.staged.tab_aliases;
        target.teams = self.staged.teams;
        target.team_order = self.staged.team_order;
        target.generation.store(
            self.staged.generation.load(Ordering::Relaxed),
            Ordering::Relaxed,
        );
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamResolution {
    pub team_id: String,
    pub minted: bool,
}

/// Full state snapshot for frontend hydration.
#[derive(Debug, Clone, TS)]
pub struct MultiplexerSnapshot {
    /// Monotonic generation; the reducer drops any snapshot whose value is
    /// `<=` the one already applied. Serialized first so the publisher can
    /// compare snapshot content without it.
    pub generation: u64,
    pub workspaces: Vec<Workspace>,
    pub tabs: HashMap<String, Tab>,
    #[ts(as = "Option<Vec<Team>>", optional)]
    pub teams: Vec<Team>,
    pub active_workspace_id: Option<String>,
    pub focused_tab_id: Option<String>,
    /// Bounded newest-first view of the closed-tab history (across all
    /// workspaces) for the sidebar. Sourced live from the sqlite store, NOT the
    /// persisted session snapshot — keeps both lean.
    #[ts(as = "Option<Vec<ClosedTabView>>", optional)]
    pub recently_closed: Vec<ClosedTabView>,
    #[ts(as = "Option<Vec<ClosedStructureView>>", optional)]
    pub closed_structures: Vec<ClosedStructureView>,
    /// Aggregate Idle/Working/Waiting/Dead per PTY-backed tab, mirrored from
    /// `TabStatusTracker` so a fresh page load hydrates the same rail color a
    /// live `tab-status-changed` event would have delivered. Only populated by
    /// [`MultiplexerState::snapshot_with_status`] — plain `snapshot()` leaves it
    /// empty since most internal callers don't need it.
    #[ts(
        as = "Option<HashMap<String, codeterm_types::pty::TabStatus>>",
        optional
    )]
    pub tab_statuses: HashMap<String, codeterm_types::pty::TabStatus>,
}

impl MultiplexerState {
    pub fn begin_team_close_transaction(&self) -> TeamCloseTransaction {
        self.begin_team_close_transaction_with_store(ClosedTabsStore::in_memory())
    }

    pub fn begin_team_close_transaction_with_store(
        &self,
        closed_store: ClosedTabsStore,
    ) -> TeamCloseTransaction {
        TeamCloseTransaction {
            staged: Self {
                workspaces: self.workspaces.clone(),
                tabs: self.tabs.clone(),
                active_workspace_id: self.active_workspace_id.clone(),
                focused_tab_id: self.focused_tab_id.clone(),
                pty_to_tab: self.pty_to_tab.clone(),
                tab_aliases: self.tab_aliases.clone(),
                teams: self.teams.clone(),
                team_order: self.team_order.clone(),
                generation: AtomicU64::new(self.generation.load(Ordering::Relaxed)),
                closed_store,
                defer_closed_history: false,
                pending_closed_history: Vec::new(),
                pending_closed_transcripts: Vec::new(),
                workspace_close_reservations: self.workspace_close_reservations.clone(),
                tab_close_reservations: self.tab_close_reservations.clone(),
                limit_gate: self.limit_gate.clone(),
            },
        }
    }

    pub fn commit_team_close(
        &mut self,
        team_id: &str,
        closed_roots: &[String],
    ) -> Result<(), String> {
        let mut transaction = self.begin_team_close_transaction();
        transaction
            .state_mut()
            .remove_team(team_id)
            .ok_or_else(|| format!("Team {team_id} not found"))?;
        for tab_id in closed_roots {
            if transaction.state_mut().get_tab(tab_id).is_some() {
                transaction.state_mut().close_tab_for_team_close(tab_id)?;
            }
        }
        let live_roots: Vec<String> = closed_roots
            .iter()
            .filter(|tab_id| self.get_tab(tab_id).is_some())
            .cloned()
            .collect();
        transaction.commit(self, &live_roots);
        Ok(())
    }
    /// Create an empty state with no workspaces.
    /// Used when General Agent will create its own workspace.
    pub fn empty() -> Self {
        Self {
            workspaces: vec![],
            tabs: HashMap::new(),
            active_workspace_id: None,
            focused_tab_id: None,
            pty_to_tab: HashMap::new(),
            tab_aliases: HashMap::new(),
            teams: HashMap::new(),
            team_order: Vec::new(),
            generation: AtomicU64::new(0),
            closed_store: ClosedTabsStore::in_memory(),
            defer_closed_history: false,
            pending_closed_history: Vec::new(),
            pending_closed_transcripts: Vec::new(),
            workspace_close_reservations: HashMap::new(),
            tab_close_reservations: HashMap::new(),
            limit_gate: codeterm_entitlements::LimitGate::new(
                codeterm_entitlements::compiled_free(),
                codeterm_entitlements::enforcing(),
            ),
        }
    }

    /// Register or replace a team by its id.
    pub fn upsert_team(&mut self, team: Team) {
        if !self.teams.contains_key(&team.id) {
            self.team_order.push(team.id.clone());
        }
        self.teams.insert(team.id.clone(), team);
    }

    /// Look up a team by id.
    pub fn get_team(&self, id: &str) -> Option<&Team> {
        self.teams.get(id)
    }

    /// Where a Team currently lives, derived from its member tabs and preferring
    /// its anchor. `Team.workspace_id` is mint-time provenance, so it never
    /// follows a tab moved to another workspace.
    pub fn team_workspace(&self, team_id: &str) -> Option<String> {
        self.teams.get(team_id)?;
        let mut members: Vec<(bool, &str)> = self
            .tabs
            .values()
            .filter(|tab| tab.team_id.as_deref() == Some(team_id))
            .map(|tab| (!tab.anchors_team(), tab.id.as_str()))
            .collect();
        members.sort_unstable();
        members
            .into_iter()
            .find_map(|(_, tab_id)| self.find_workspace_for_tab(tab_id))
    }

    /// Tab ids currently carrying this team id, sorted for deterministic reads.
    pub fn team_member_tab_ids(&self, team_id: &str) -> Vec<String> {
        let mut members: Vec<String> = self
            .tabs
            .values()
            .filter(|tab| tab.team_id.as_deref() == Some(team_id))
            .map(|tab| tab.id.clone())
            .collect();
        members.sort_unstable();
        members
    }

    /// Remove a team by id, returning it if present.
    pub fn remove_team(&mut self, id: &str) -> Option<Team> {
        let removed = self.teams.remove(id);
        if removed.is_some() {
            self.team_order.retain(|team_id| team_id != id);
        }
        removed
    }

    /// All registered teams in their persistence order.
    pub fn list_teams(&self) -> Vec<Team> {
        self.team_order
            .iter()
            .filter_map(|team_id| self.teams.get(team_id).cloned())
            .collect()
    }

    pub fn rename_team(&mut self, id: &str, name: String) -> Result<Team, String> {
        if let Some(refusal) = self.item_write_lock(codeterm_entitlements::LimitKey::Teams, id) {
            return Err(refusal.to_string());
        }
        let team = self
            .teams
            .get_mut(id)
            .ok_or_else(|| format!("Team {id} not found"))?;
        team.name = Some(name);
        Ok(team.clone())
    }

    pub fn set_team_workspace(&mut self, id: &str, workspace_id: String) -> Result<Team, String> {
        if let Some(refusal) = self.item_write_lock(codeterm_entitlements::LimitKey::Teams, id) {
            return Err(refusal.to_string());
        }
        if !self.workspaces.iter().any(|ws| ws.id == workspace_id) {
            return Err(format!("Destination workspace not found: {workspace_id}"));
        }
        let team = self
            .teams
            .get_mut(id)
            .ok_or_else(|| format!("Team {id} not found"))?;
        team.workspace_id = workspace_id;
        Ok(team.clone())
    }

    pub fn set_team_lifecycle(
        &mut self,
        id: &str,
        lifecycle: codeterm_types::team::TeamLifecycle,
    ) -> Result<Team, String> {
        if let Some(refusal) = self.item_write_lock(codeterm_entitlements::LimitKey::Teams, id) {
            return Err(refusal.to_string());
        }
        let team = self
            .teams
            .get_mut(id)
            .ok_or_else(|| format!("Team {id} not found"))?;
        team.lifecycle = lifecycle;
        Ok(team.clone())
    }

    /// Number of registered teams.
    pub fn team_count(&self) -> usize {
        self.teams.len()
    }

    /// Swap the in-memory closed-history store for a durable file-backed one.
    /// Called once at startup so closed-tab history survives daemon restarts.
    pub fn attach_closed_store(&mut self, store: ClosedTabsStore) {
        self.closed_store = store;
        self.defer_closed_history = true;
    }

    /// Create a new state with a default "Main" workspace and one tab.
    /// Returns (state, initial_tab_id).
    pub fn new() -> (Self, String) {
        let tab_id = short_id();
        let workspace_id = short_id();

        let created_at_ms = creation_order::now_ms();
        let tab = Tab {
            locked: false,
            created_at_ms,
            id: tab_id.clone(),
            sort_order: 0,
            pty_id: None,
            backing: TabBacking::default(),
            tab_type: TabType::Terminal,
            purpose: Default::default(),
            icon: None,
            shell_profile: None,
            utility_created_at: 0,
            utility_command_pending: false,
            close_restore: None,
            shell_command_state: Default::default(),
            pending_delivery: None,
            title: names::generate_tab_name(),
            description: None,
            description_origin: Default::default(),
            cwd: None,
            provisioned_cwd: None,
            url: None,
            agent_type: None,
            agent_type_locked: false,
            agent_session_id: None,
            agent_session_name: None,
            context: None,
            provider_signals: Default::default(),
            fork_source_session_id: None,
            agent_session_model: None,
            agent_session_model_identity: None,
            pending_model_switch_observation: None,
            pending_model_selection: None,
            agent_planned_model: None,
            agent_requested_model: None,

            agent_runtime_state: None,
            agent_runtime_config: None,
            agent_runtime_questions: None,
            structured_runtime_mode: None,
            agent_provider_resolved_model: None,
            model_fallback: None,
            model_identity_mismatch: None,
            reasoning_effort_identity: Default::default(),
            restorable_launch: Default::default(),
            context_epoch_archives: vec![],
            session_binding_nonce: None,
            reported_session_binding_nonce: None,
            prior_session_binding_nonces: Vec::new(),
            shell_integration_nonce: None,
            lifecycle_epoch: None,
            lifecycle_operation_id: None,
            task_binding: None,
            taskless_authorized_gates: Vec::new(),
            taskless_authorized_review_tasks: Vec::new(),
            roleless_tracked: false,
            managed: None,
            role: Some(AgentRole::Manager),
            role_profile: Some(role_kind::builtins::ORCHESTRATOR.to_string()),
            role_label: None,
            team_id: None,
            watcher: None,
            parent_tab_id: None,
            pending_paired_planner_tab_id: None,
            can_spawn: true,
            depth: 1,
            report_target_tab_id: None,
            report_target_mesh_peer: None,
            spawned_by_tab_id: None,
            neighbor_authority: None,
            ownership: None,
            remote_origin_peer_id: None,
            title_level: TitleLevel::Default,
            chat_view: false,
            pending_prompt: None,
            pending_prompt_kind: None,
            pending_prompt_text_entry: false,
            pending_prompt_link: None,
            agent_state: None,
            turn_resume: None,
            auto_approve: false,
            permission_auto_confirm: false,
            permission_auto_confirmations: Vec::new(),
            protected: false,
            connected_services: vec![],
            agent_set_at: None,
            exit_suspected_at: None,
            lost_turn: None,
            agent_booting: false,
            hidden: false,
            audience: Default::default(),
            skip_snapshot: false,
            show_in_tabbar: true,
            worker_id: None,
            frozen: false,
            has_checklist: false,
            focus_requested: false,
            slept_at_ms: None,
            sleep_reason: None,
            last_active_at_ms: None,
            last_opened_at_ms: None,
            restored_from_snapshot: false,
            scrollback_seed_pending: false,
            pending_scrollback_tail: None,
            pending_greeting: None,
            boot_stage: None,
            boot_failure_reason: None,
            provisional_launch: None,
            input_launch_nonce: None,
        };

        let workspace = Workspace {
            locked: false,
            task_keys: Default::default(),
            id: workspace_id.clone(),
            name: "Main".to_string(),
            tabs: vec![tab_id.clone()],
            active_tab_id: Some(tab_id.clone()),
            cwd: None,
            cwd_missing: false,
            provisioned_cwd: None,
            protected: false,
            created_at_ms,
            sort_order: 0,
        };

        let mut tabs = HashMap::new();
        tabs.insert(tab_id.clone(), tab);

        let state = Self {
            workspaces: vec![workspace],
            tabs,
            active_workspace_id: Some(workspace_id),
            focused_tab_id: Some(tab_id.clone()),
            pty_to_tab: HashMap::new(),
            tab_aliases: HashMap::new(),
            teams: HashMap::new(),
            team_order: Vec::new(),
            generation: AtomicU64::new(0),
            closed_store: ClosedTabsStore::in_memory(),
            defer_closed_history: false,
            pending_closed_history: Vec::new(),
            pending_closed_transcripts: Vec::new(),
            workspace_close_reservations: HashMap::new(),
            tab_close_reservations: HashMap::new(),
            limit_gate: codeterm_entitlements::LimitGate::new(
                codeterm_entitlements::compiled_free(),
                codeterm_entitlements::enforcing(),
            ),
        };

        (state, tab_id)
    }
}

#[cfg(test)]
mod background_work_tests;
