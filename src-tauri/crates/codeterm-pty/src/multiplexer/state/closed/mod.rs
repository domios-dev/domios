//! Browser-style "recently closed" history + reopen, backed by sqlite. Reopen
//! re-materializes tabs with the same backing, marking each
//! `restored_from_snapshot` so the existing restore machinery takes over.

mod summary;
pub use summary::ClosedTabSummary;
mod restore_plan;
mod store;
mod structure;
mod structure_mux;
#[cfg(test)]
mod structure_tests;
pub use structure::{ArchivedTab, ClosedStructure, ClosedStructureView, StructureState};

#[cfg(test)]
mod restore_roundtrip_tests;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};

use codeterm_types::live_transcript::ClosedTranscriptOwner;
use serde::Serialize;

use super::MultiplexerState;
use crate::multiplexer::types::{ClosedTab, TabBacking, TabCloseReason, TitleLevel};
use restore_plan::GroupRestorePlan;

pub use store::{
    ClosedGroup, ClosedRow, ClosedTabsStore, ClosedTranscript, ClosedTranscriptReader, GroupKind,
    CLOSED_GROUP_CAP, RECENTLY_CLOSED_CAP,
};

/// Cap on newest closed tabs carried in the hot snapshot; sqlite keeps far more.
pub const RECENTLY_CLOSED_VIEW_LIMIT: usize = 100;

#[derive(Debug)]
pub struct ReopenedTranscriptOwner {
    pub closed: ClosedTranscriptOwner,
    pub live_tab_id: String,
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn new_group_id() -> String {
    ulid::Ulid::new().to_string()
}

/// A closed tab enriched for the sidebar: per-workspace reopen `index`, `orphaned` flag, and owning group.
#[derive(Debug, Clone, Serialize, ts_rs::TS)]
pub struct ClosedTabView {
    #[serde(flatten)]
    pub tab: ClosedTabSummary,
    pub index: usize,
    pub orphaned: bool,
    pub group_id: String,
    pub group_kind: String,
}

/// In-memory restore payload captured before lifecycle teardown mutates live tabs.
pub struct PreparedWorkspaceClose {
    workspace_id: String,
    reservation_id: String,
    tab_ids: Vec<String>,
    group: Option<ClosedGroup>,
    records: Vec<ClosedTab>,
}

/// Exclusive tab-membership lease held across external teardown.
pub struct TabCloseReservation {
    pub(super) tab_id: String,
    workspace_id: String,
    reservation_id: String,
}

#[derive(Debug)]
pub(super) struct ClosedHistoryWrite {
    sequence: u64,
    group: ClosedGroup,
    tabs: Vec<ClosedTab>,
    failure_context: String,
}

pub struct ClosedHistoryBatch {
    store: ClosedTabsStore,
    writes: Vec<ClosedHistoryWrite>,
    transcripts: Vec<ClosedTranscript>,
}

fn persist_transcripts(store: &ClosedTabsStore, transcripts: &[ClosedTranscript]) {
    if let Err(error) = store.insert_transcripts(transcripts) {
        log::error!("[closed-history] closed transcript index not recorded: {error}");
    }
}

impl ClosedHistoryBatch {
    pub fn persist(self) {
        self.persist_with(|store, write| store.insert_group(&write.group, &write.tabs));
    }

    pub fn persist_on_blocking_thread(self) {
        self.persist_on_blocking_thread_with(|store, write| {
            store.insert_group(&write.group, &write.tabs)
        });
    }

    /// Persist close history and return tabs made permanently unavailable by retention caps.
    pub fn persist_on_blocking_thread_collect_evicted(self) -> Vec<String> {
        std::thread::spawn(move || {
            let mut evicted = Vec::new();
            for write in self.writes {
                let _permit = self.store.wait_for_write(write.sequence);
                match self
                    .store
                    .insert_group_collect_evicted(&write.group, &write.tabs)
                {
                    Ok(ids) => evicted.extend(ids),
                    Err(error) => {
                        log::error!("[closed-history] {}: {error}", write.failure_context)
                    }
                }
            }
            persist_transcripts(&self.store, &self.transcripts);
            evicted
        })
        .join()
        .unwrap_or_else(|_| {
            log::error!("[closed-history] persistence worker panicked");
            Vec::new()
        })
    }

    fn persist_on_blocking_thread_with(
        self,
        write_group: impl FnMut(&ClosedTabsStore, &ClosedHistoryWrite) -> Result<(), String>
            + Send
            + 'static,
    ) {
        if std::thread::spawn(move || self.persist_with(write_group))
            .join()
            .is_err()
        {
            log::error!("[closed-history] persistence worker panicked");
        }
    }

    fn persist_with(
        self,
        mut write_group: impl FnMut(&ClosedTabsStore, &ClosedHistoryWrite) -> Result<(), String>,
    ) {
        for write in self.writes {
            let _permit = self.store.wait_for_write(write.sequence);
            if let Err(error) = write_group(&self.store, &write) {
                log::error!("[closed-history] {}: {error}", write.failure_context);
            }
        }
        persist_transcripts(&self.store, &self.transcripts);
    }
}

impl PreparedWorkspaceClose {
    /// Workspace whose exact tab set this payload covers.
    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }

    /// Tab membership captured with the restore payload.
    pub fn tab_ids(&self) -> &[String] {
        &self.tab_ids
    }
}

impl MultiplexerState {
    /// Build a closed-tab record from a live tab, overlaying tab/workspace
    /// context. `None` for hidden/protected tabs — not user-closeable tabs —
    /// EXCEPT a policy-driven close of a task-owning worker (a hidden worker
    /// with a `worker_id`), which must stay restorable.
    fn build_closed_tab(&self, tab_id: &str, reason: TabCloseReason) -> Option<ClosedTab> {
        let tab = self.tabs.get(tab_id)?;
        // General setup validates concierge access; ordinary reopen cannot restore that authority.
        if tab.neighbor_authority.is_some() || tab.is_transcript_router() {
            return None;
        }
        let policy_worker = reason == TabCloseReason::PolicyWorker && tab.worker_id.is_some();
        if tab.protected {
            return None;
        }
        if tab.hidden && !policy_worker {
            return None;
        }
        if reason == TabCloseReason::AgentRunEnded && tab.closes_with_owner() {
            return None;
        }
        // One conversion, so a new Tab field can't silently desync the close path.
        let mut record = ClosedTab::from(tab);
        if let Some(ws) = self
            .find_workspace_for_tab(tab_id)
            .and_then(|id| self.workspaces.iter().find(|w| w.id == id))
        {
            record.workspace_id = ws.id.clone();
            record.workspace_name = ws.name.clone();
        }
        Some(record)
    }

    /// Record a single tab/tab close as a `Single` group.
    pub(super) fn record_single_close(&mut self, tab_id: &str, reason: TabCloseReason) {
        let Some(record) = self.build_closed_tab(tab_id, reason) else {
            return;
        };
        let group = ClosedGroup {
            group_id: new_group_id(),
            kind: GroupKind::Single,
            label: record.title.clone(),
            workspace_id: record.workspace_id.clone(),
            workspace_name: record.workspace_name.clone(),
            workspace_cwd: None,
            closed_at: now_millis(),
        };
        self.queue_closed_history(
            group,
            vec![record],
            format!("single close for Tab {tab_id} not recorded"),
        );
    }

    /// Record an orchestrator + its subtree as one group (parent links preserved).
    /// Falls back to `Single` with no children. Built before the tabs are removed.
    pub(super) fn record_cascade_close(&mut self, root_tab_id: &str) {
        let team_id = self
            .tabs
            .get(root_tab_id)
            .and_then(|tab| tab.team_id.clone());
        let subtree = self.collect_subtree(root_tab_id);
        let records: Vec<ClosedTab> = subtree
            .iter()
            .filter(|pid| {
                self.tabs
                    .get(*pid)
                    .is_some_and(|tab| tab.team_id == team_id)
            })
            .filter_map(|pid| self.build_closed_tab(pid, TabCloseReason::User))
            .collect();
        if records.is_empty() {
            return;
        }
        let count = records.len();
        let kind = if count > 1 {
            GroupKind::Cascade
        } else {
            GroupKind::Single
        };
        let root = &records[0];
        let group = ClosedGroup {
            group_id: new_group_id(),
            kind,
            label: root.title.clone(),
            workspace_id: root.workspace_id.clone(),
            workspace_name: root.workspace_name.clone(),
            workspace_cwd: None,
            closed_at: now_millis(),
        };
        self.queue_closed_history(
            group,
            records,
            format!(
                "cascade close rooted at Tab {root_tab_id} ({} tab(s)) not recorded",
                count
            ),
        );
    }

    /// Capture one restore group and reserve its membership until close or abort.
    pub fn reserve_workspace_close(
        &mut self,
        workspace_id: &str,
    ) -> Result<PreparedWorkspaceClose, String> {
        self.ensure_workspace_membership_mutable(workspace_id)?;
        if self
            .tab_close_reservations
            .values()
            .any(|(workspace, _)| workspace == workspace_id)
        {
            return Err(format!("Workspace has a tab closing: {workspace_id}"));
        }
        let ws = self
            .workspaces
            .iter()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?;
        if ws.protected {
            return Err("Cannot close protected workspace".to_string());
        }
        let ws_name = ws.name.clone();
        let ws_cwd = ws.cwd.clone();
        let tab_ids = ws.tabs.clone();
        let records: Vec<ClosedTab> = tab_ids
            .iter()
            .filter_map(|pid| self.build_closed_tab(pid, TabCloseReason::User))
            .collect();
        let group = (!records.is_empty()).then(|| ClosedGroup {
            group_id: new_group_id(),
            kind: GroupKind::Workspace,
            label: ws_name.clone(),
            workspace_id: workspace_id.to_string(),
            workspace_name: ws_name,
            workspace_cwd: ws_cwd,
            closed_at: now_millis(),
        });
        let reservation_id = new_group_id();
        self.workspace_close_reservations
            .insert(workspace_id.to_string(), reservation_id.clone());
        Ok(PreparedWorkspaceClose {
            workspace_id: workspace_id.to_string(),
            reservation_id,
            tab_ids,
            group,
            records,
        })
    }

    /// Release a reservation when pre-close teardown cannot complete.
    pub fn abort_workspace_close(&mut self, prepared: &PreparedWorkspaceClose) {
        self.release_workspace_close_reservation(prepared);
    }

    /// Reserve one tab before external teardown begins.
    pub fn reserve_tab_close(&mut self, tab_id: &str) -> Result<TabCloseReservation, String> {
        let workspace_id = self
            .find_workspace_for_tab(tab_id)
            .ok_or_else(|| format!("Tab not found in any workspace: {tab_id}"))?;
        self.ensure_tab_membership_mutable(tab_id)?;
        // Teardown runs after the reservation, so a refusal any later would already have stopped it.
        if self.get_tab(tab_id).is_some_and(|tab| tab.protected) {
            return Err("Cannot close protected Tab".to_string());
        }
        let reservation_id = new_group_id();
        self.tab_close_reservations.insert(
            tab_id.to_string(),
            (workspace_id.clone(), reservation_id.clone()),
        );
        Ok(TabCloseReservation {
            tab_id: tab_id.to_string(),
            workspace_id,
            reservation_id,
        })
    }

    /// Release a tab-close reservation after pre-close failure.
    pub fn abort_tab_close(&mut self, reservation: &TabCloseReservation) {
        self.release_tab_close_reservation(reservation);
    }

    /// Refuse a workspace mutation while its close reservation is held.
    pub fn ensure_workspace_membership_mutable(&self, workspace_id: &str) -> Result<(), String> {
        if self.workspace_close_reservations.contains_key(workspace_id) {
            return Err(format!("Workspace is closing: {workspace_id}"));
        }
        Ok(())
    }

    /// Refuse a tab mutation while its owning workspace is closing.
    pub fn ensure_tab_membership_mutable(&self, tab_id: &str) -> Result<(), String> {
        let workspace_id = self
            .find_workspace_for_tab(tab_id)
            .ok_or_else(|| format!("Tab not found in any workspace: {tab_id}"))?;
        if self.tab_close_reservations.contains_key(tab_id) {
            return Err(format!("Tab is closing: {tab_id}"));
        }
        self.ensure_workspace_membership_mutable(&workspace_id)
    }

    pub(super) fn workspace_close_is_reserved_by(&self, prepared: &PreparedWorkspaceClose) -> bool {
        self.workspace_close_reservations
            .get(&prepared.workspace_id)
            == Some(&prepared.reservation_id)
    }

    pub(super) fn release_workspace_close_reservation(
        &mut self,
        prepared: &PreparedWorkspaceClose,
    ) {
        if self.workspace_close_is_reserved_by(prepared) {
            self.workspace_close_reservations
                .remove(&prepared.workspace_id);
        }
    }

    pub(super) fn tab_close_is_reserved_by(&self, reservation: &TabCloseReservation) -> bool {
        self.tab_close_reservations.get(&reservation.tab_id)
            == Some(&(
                reservation.workspace_id.clone(),
                reservation.reservation_id.clone(),
            ))
    }

    pub(super) fn release_tab_close_reservation(&mut self, reservation: &TabCloseReservation) {
        if self.tab_close_is_reserved_by(reservation) {
            self.tab_close_reservations.remove(&reservation.tab_id);
        }
    }

    pub(super) fn record_prepared_workspace_close(&mut self, prepared: &PreparedWorkspaceClose) {
        let Some(group) = prepared.group.as_ref() else {
            return;
        };
        self.queue_closed_history(
            group.clone(),
            prepared.records.clone(),
            format!(
                "workspace close {} ({} tab(s)) not recorded",
                prepared.workspace_id,
                prepared.records.len()
            ),
        );
    }

    fn queue_closed_history(
        &mut self,
        group: ClosedGroup,
        tabs: Vec<ClosedTab>,
        failure_context: String,
    ) {
        if !self.defer_closed_history {
            if let Err(error) = self.closed_store.insert_group(&group, &tabs) {
                log::error!("[closed-history] {failure_context}: {error}");
            }
            return;
        }
        let sequence = self.closed_store.reserve_write_sequence();
        self.pending_closed_history.push(ClosedHistoryWrite {
            sequence,
            group,
            tabs,
            failure_context,
        });
    }

    pub fn take_closed_history_batch(&mut self) -> Option<ClosedHistoryBatch> {
        let writes = std::mem::take(&mut self.pending_closed_history);
        let transcripts = std::mem::take(&mut self.pending_closed_transcripts);
        (!writes.is_empty() || !transcripts.is_empty()).then(|| ClosedHistoryBatch {
            store: self.closed_store.clone(),
            writes,
            transcripts,
        })
    }

    /// Note which session holds this agent tab's transcript, just before the tab
    /// goes. The write joins the deferred batch, never running under the mux lock.
    pub(super) fn record_closed_transcript(&mut self, tab_id: &str) {
        let Some(record) = self
            .tabs
            .get(tab_id)
            .filter(|tab| !tab.is_transcript_router())
            .and_then(|tab| ClosedTranscript::from_tab(tab, now_millis()))
        else {
            return;
        };
        if self.defer_closed_history {
            self.pending_closed_transcripts.push(record);
        } else {
            persist_transcripts(&self.closed_store, std::slice::from_ref(&record));
        }
    }

    /// A reader to use after dropping the mux lock, so sqlite never runs under it.
    pub fn closed_transcripts(&self) -> ClosedTranscriptReader {
        ClosedTranscriptReader {
            store: self.closed_store.clone(),
            pending: self.pending_closed_transcripts.clone(),
        }
    }

    pub fn take_evicted_closed_transcripts(&self) -> Vec<ClosedTranscript> {
        self.closed_store.take_evicted_transcripts()
    }

    /// Pre-order list of a tab id and its descendants; a `visited` set guards against a corrupted parent/child cycle.
    fn collect_subtree(&self, root: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut visited = HashSet::new();
        self.collect_subtree_into(root, &mut out, &mut visited);
        out
    }

    fn collect_subtree_into(
        &self,
        node: &str,
        out: &mut Vec<String>,
        visited: &mut HashSet<String>,
    ) {
        if !visited.insert(node.to_string()) {
            return;
        }
        out.push(node.to_string());
        for child in self.get_children_ids(node) {
            self.collect_subtree_into(&child, out, visited);
        }
    }

    /// A workspace's recently-closed tabs (newest first).
    pub fn list_recently_closed(&self, workspace_id: &str) -> Vec<ClosedTab> {
        self.closed_store.list_for_workspace(workspace_id)
    }

    /// Bounded newest-first view across all workspaces for the sidebar snapshot.
    pub(super) fn recent_closed_view(&self) -> Vec<ClosedTabView> {
        let rows = self
            .closed_store
            .snapshot_recent(RECENTLY_CLOSED_VIEW_LIMIT);
        let live: HashSet<&str> = self.workspaces.iter().map(|w| w.id.as_str()).collect();
        let mut per_ws: HashMap<String, usize> = HashMap::new();
        rows.into_iter()
            .map(
                |ClosedRow {
                     group_id,
                     group_kind,
                     tab,
                 }| {
                    let ws = tab.workspace_id.clone();
                    let index = {
                        let counter = per_ws.entry(ws.clone()).or_insert(0);
                        let i = *counter;
                        *counter += 1;
                        i
                    };
                    let orphaned = ws.is_empty() || !live.contains(ws.as_str());
                    ClosedTabView {
                        index,
                        orphaned,
                        group_id,
                        group_kind: group_kind.as_str().to_string(),
                        tab: tab.into(),
                    }
                },
            )
            .collect()
    }

    /// Apply a closed record onto a fresh tab's tab, driving the restore path.
    fn materialize_closed_tab(
        &mut self,
        workspace_id: &str,
        record: &ClosedTab,
    ) -> Result<String, String> {
        if let Some(refusal) =
            self.item_write_lock(codeterm_entitlements::LimitKey::Workspaces, workspace_id)
        {
            return Err(refusal.to_string());
        }
        self.limit_gate
            .admit(codeterm_entitlements::LimitKey::AgentTabs, self.tabs.len())
            .map_err(|error| error.to_string())?;
        let live_surface_owner =
            restore_plan::restored_parent_tab_id(record, None, &[], &self.tabs);
        let tab_id = self.create_tab(workspace_id)?;
        let title = self.claim_unique_title(&tab_id, &record.title, TitleLevel::User);
        if let Some(tab) = self.tabs.get_mut(&tab_id) {
            tab.backing = record.backing.clone();
            tab.parent_tab_id = live_surface_owner;
            tab.cwd = record.cwd.clone();
            tab.title = title;
            tab.title_level = TitleLevel::User;
            tab.description = record.description.clone();
            tab.agent_type = record.agent_type.clone();
            // Re-lock identity so output-based re-detection can't flip the provider before resume kicks in.
            tab.agent_type_locked = record.agent_type.is_some();
            tab.agent_session_id = record.agent_session_id.clone();
            tab.role_profile = record.role_profile.clone();
            tab.worker_id = record.worker_id.clone();
            tab.agent_session_model = record.model.clone();
            tab.agent_runtime_config = record.agent_runtime_config.clone();
            tab.restorable_launch = record.restorable_launch.clone();
            tab.structured_runtime_mode = record.restorable_launch.structured_runtime_mode.clone();
            tab.reasoning_effort_identity = record
                .restorable_launch
                .restored_reasoning_effort_identity(Default::default());
            tab.close_restore = Some(crate::multiplexer::types::CloseRestoreTabState {
                exact_session: record.agent_type.is_some(),
                session_cwd: record.cwd.clone(),
                ..Default::default()
            });
            tab.restored_from_snapshot = true;
            tab.chat_view =
                matches!(record.backing, TabBacking::ChatBackend { .. }) || record.chat_view;
        }
        Ok(tab_id)
    }

    /// Reopen a recently-closed tab in `workspace_id`. `index` selects the
    /// entry (newest = 0, default). Returns `(tab_id, new_tab_id)`.
    pub fn reopen_closed_tab(
        &mut self,
        workspace_id: &str,
        index: Option<usize>,
    ) -> Result<String, String> {
        self.reopen_closed_tab_with_lineage(workspace_id, index)
            .map(|lineage| lineage.live_tab_id)
    }

    pub fn committed_transcript_owner(
        &self,
        tab_id: &str,
    ) -> Result<Option<ClosedTranscriptOwner>, String> {
        self.closed_store.committed_transcript_owner(tab_id)
    }

    pub fn reopened_transcript_owner(
        &self,
        live_tab_id: &str,
    ) -> Result<Option<ClosedTranscriptOwner>, String> {
        self.closed_store.reopened_transcript_owner(live_tab_id)
    }

    pub fn forget_reopened_transcript_owner(&self, live_tab_id: &str) -> Result<(), String> {
        self.closed_store
            .forget_reopened_transcript_owner(live_tab_id)
    }

    pub fn has_transcript_reopen(&self, closed: &ClosedTranscriptOwner) -> Result<bool, String> {
        self.closed_store.has_transcript_reopen(closed)
    }

    pub fn reopen_closed_tab_with_lineage(
        &mut self,
        workspace_id: &str,
        index: Option<usize>,
    ) -> Result<ReopenedTranscriptOwner, String> {
        if !self.workspaces.iter().any(|w| w.id == workspace_id) {
            return Err(format!("Workspace not found: {}", workspace_id));
        }
        let count = self.closed_store.count_for_workspace(workspace_id);
        if count == 0 {
            return Err("No recently closed Tabs".to_string());
        }
        let idx = index.unwrap_or(0);
        if idx >= count {
            return Err(format!(
                "No recently closed Tab at index {} (ring has {})",
                idx, count
            ));
        }
        let (row_id, record) = self
            .closed_store
            .peek_in_workspace(workspace_id, idx)
            .ok_or("No recently closed Tab")?;
        restore_plan::check_reopenable_surface(&record, &self.tabs)?;
        let closed = self.closed_store.transcript_owner_at_row(row_id)?;
        let mut transaction = self.begin_team_close_transaction();
        let res = transaction
            .state_mut()
            .materialize_closed_tab(workspace_id, &record)?;
        self.admit_restored_items(transaction.state_mut())?;
        let lineage = ReopenedTranscriptOwner {
            closed,
            live_tab_id: res,
        };
        self.closed_store
            .delete_tab_row_with_lineage(row_id, std::slice::from_ref(&lineage))?;
        transaction.commit(self, &[]);
        Ok(lineage)
    }

    /// Resolve the workspace a restore lands in: reuse a live workspace at the same
    /// cwd rather than spawning a duplicate, else create one from the stored name + cwd.
    fn restore_target_workspace(
        &mut self,
        name: String,
        cwd: Option<String>,
    ) -> Result<String, String> {
        if let Some(path) = cwd.as_deref() {
            if let Some(ws) = self.find_workspace_by_cwd(path) {
                return Ok(ws.id.clone());
            }
        }
        self.limit_gate
            .admit(
                codeterm_entitlements::LimitKey::Workspaces,
                self.workspaces.iter().filter(|w| !w.protected).count(),
            )
            .map_err(|error| error.to_string())?;
        Ok(self.create_workspace(name, cwd).id)
    }

    /// Reopen a tab whose original workspace was deleted, into a live or recreated
    /// workspace at the same path.
    pub fn reopen_orphaned_tab(&mut self, tab_id: &str) -> Result<(String, String), String> {
        self.reopen_orphaned_tab_with_lineage(tab_id)
            .map(|(workspace, lineage)| (workspace, lineage.live_tab_id))
    }

    pub fn reopen_orphaned_tab_with_lineage(
        &mut self,
        tab_id: &str,
    ) -> Result<(String, ReopenedTranscriptOwner), String> {
        let (row_id, record) = self
            .closed_store
            .peek_by_tab_id(tab_id)
            .ok_or_else(|| format!("No orphaned entry for tab_id: {}", tab_id))?;
        restore_plan::check_reopenable_surface(&record, &self.tabs)?;
        let closed = self.closed_store.transcript_owner_at_row(row_id)?;
        let mut transaction = self.begin_team_close_transaction();
        let staged = transaction.state_mut();
        let workspace_id =
            staged.restore_target_workspace(record.workspace_name.clone(), record.cwd.clone())?;
        let new_tab_id = staged.materialize_closed_tab(&workspace_id, &record)?;
        self.admit_restored_items(staged)?;
        let lineage = ReopenedTranscriptOwner {
            closed,
            live_tab_id: new_tab_id,
        };
        self.closed_store
            .delete_tab_row_with_lineage(row_id, std::slice::from_ref(&lineage))?;
        transaction.commit(self, &[]);
        Ok((workspace_id, lineage))
    }

    /// Reopen a whole closed group, recreating its workspace if gone and relinking
    /// `parent_tab_id` across the new ids.
    pub fn reopen_closed_group(&mut self, group_id: &str) -> Result<(String, String), String> {
        self.reopen_closed_group_with_lineage(group_id)
            .map(|(placement, _)| placement)
    }

    pub fn reopen_closed_group_with_lineage(
        &mut self,
        group_id: &str,
    ) -> Result<((String, String), Vec<ReopenedTranscriptOwner>), String> {
        self.reopen_closed_group_using(group_id, Self::materialize_closed_tab)
    }

    fn reopen_closed_group_using(
        &mut self,
        group_id: &str,
        mut materialize: impl FnMut(&mut Self, &str, &ClosedTab) -> Result<String, String>,
    ) -> Result<((String, String), Vec<ReopenedTranscriptOwner>), String> {
        let (group, tabs) = self
            .closed_store
            .peek_group(group_id)
            .ok_or_else(|| format!("No closed group: {}", group_id))?;
        let reopenable = restore_plan::filter_reopenable_group_tabs(&tabs, &self.tabs);
        let plan = GroupRestorePlan::new(&reopenable)?;
        let mut transaction = self.begin_team_close_transaction();
        let staged = transaction.state_mut();

        let workspace_id = match group.kind {
            GroupKind::Workspace => staged.restore_target_workspace(
                group.workspace_name.clone(),
                group.workspace_cwd.clone(),
            )?,
            _ => {
                if staged.workspaces.iter().any(|w| w.id == group.workspace_id) {
                    group.workspace_id.clone()
                } else {
                    // Origin workspace gone: match by path, falling back to the lead tab's cwd.
                    let cwd = group
                        .workspace_cwd
                        .clone()
                        .or_else(|| tabs.iter().find_map(|p| p.cwd.clone()));
                    staged.restore_target_workspace(group.workspace_name.clone(), cwd)?
                }
            }
        };

        let restored_ids: Vec<_> = plan
            .tabs
            .iter()
            .map(|record| materialize(staged, &workspace_id, record))
            .collect::<Result<_, _>>()?;
        restore_plan::apply_restored_parents(&plan, &restored_ids, &mut staged.tabs);
        let tab_id = restored_ids[plan.active_index].clone();
        let lineage: Vec<_> = plan
            .tabs
            .iter()
            .zip(restored_ids)
            .map(|(record, live_tab_id)| ReopenedTranscriptOwner {
                closed: ClosedTranscriptOwner {
                    tab_id: record.tab_id.clone(),
                    group_id: group_id.into(),
                    closed_at_ms: record.closed_at,
                },
                live_tab_id,
            })
            .collect();
        self.admit_restored_items(staged)?;
        self.closed_store
            .delete_group_with_lineage(group_id, &lineage)?;
        transaction.commit(self, &[]);
        Ok(((workspace_id, tab_id), lineage))
    }
}
