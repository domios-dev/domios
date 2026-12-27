use super::{short_id, MultiplexerState, PreparedWorkspaceClose, WorkspaceInfo};
use crate::multiplexer::types::Workspace;
use codeterm_entitlements::LimitKey;

impl MultiplexerState {
    /// Teams whose persisted workspace provenance matches one workspace.
    /// Returns borrowed rows so scoped readers do not clone the global Team list.
    pub fn teams_for_workspace<'a>(
        &'a self,
        workspace_id: &'a str,
    ) -> impl Iterator<Item = &'a codeterm_types::team::Team> + 'a {
        self.team_order
            .iter()
            .filter_map(|team_id| self.teams.get(team_id))
            .filter(move |team| team.workspace_id == workspace_id)
    }

    pub fn create_workspace(&mut self, name: String, cwd: Option<String>) -> WorkspaceInfo {
        let cwd = cwd.map(|path| codeterm_paths::strip_verbatim_prefix(&path));
        let workspace_id = short_id();

        let workspace = Workspace {
            locked: false,
            task_keys: Default::default(),
            id: workspace_id.clone(),
            name: name.clone(),
            tabs: vec![],
            active_tab_id: None,
            cwd: cwd.clone(),
            cwd_missing: false,
            provisioned_cwd: None,
            protected: false,
            created_at_ms: self.next_created_at_ms(),
            sort_order: self.next_workspace_sort_order(),
        };

        self.workspaces.push(workspace);

        WorkspaceInfo {
            locked: false,
            id: workspace_id.clone(),
            name,
            tab_count: 0,
            is_active: false,
            cwd,
            cwd_missing: false,
            protected: false,
            tab_ids: vec![],
            existing: None,
            provisioned: false,
        }
    }

    /// `dir` must be a directory the caller just created; the workspace records it as provenance.
    pub fn create_provisioned_workspace(&mut self, name: String, dir: String) -> WorkspaceInfo {
        let info = self.create_workspace(name, Some(dir.clone()));
        if let Some(workspace) = self.workspaces.iter_mut().find(|w| w.id == info.id) {
            workspace.provisioned_cwd = Some(dir);
        }
        WorkspaceInfo {
            provisioned: true,
            ..info
        }
    }

    pub fn get_workspace_mut(&mut self, id: &str) -> Option<&mut Workspace> {
        self.workspaces.iter_mut().find(|w| w.id == id)
    }

    pub fn get_workspace(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.iter().find(|w| w.id == id)
    }

    /// Live tab count for a single workspace (one tab per tab). Scoped to the
    /// given workspace only — other workspaces never contribute — so the tab
    /// budget can't couple unrelated workspaces. Unknown id → 0.
    pub fn tab_count_in_workspace(&self, id: &str) -> usize {
        self.get_workspace(id).map(|w| w.tabs.len()).unwrap_or(0)
    }

    /// Find a workspace whose `cwd` refers to the same folder as `query`.
    /// Uses `paths::normalize_cwd` on both sides so trailing slashes, case
    /// differences on Windows, and symlink variants all collapse to a match.
    pub fn find_workspace_by_cwd(&self, query: &str) -> Option<&Workspace> {
        let normalized = codeterm_paths::normalize_cwd(query);
        self.workspaces.iter().find(|w| {
            w.cwd
                .as_deref()
                .map(codeterm_paths::normalize_cwd)
                .map(|stored| stored == normalized)
                .unwrap_or(false)
        })
    }

    /// Same as `find_workspace_by_cwd` but returns an owned `WorkspaceInfo`
    /// so callers can drop the mux lock before acting on the result.
    pub fn find_workspace_info_by_cwd(&self, query: &str) -> Option<WorkspaceInfo> {
        let ws = self.find_workspace_by_cwd(query)?;
        let tab_ids = ws.tabs.clone();
        Some(WorkspaceInfo {
            locked: false,
            id: ws.id.clone(),
            name: ws.name.clone(),
            tab_count: ws.tabs.len(),
            is_active: self.active_workspace_id.as_deref() == Some(&ws.id),
            cwd: ws.cwd.clone(),
            cwd_missing: ws.cwd_missing,
            protected: ws.protected,
            tab_ids,
            existing: None,
            provisioned: ws.provisioned_cwd.is_some(),
        })
    }

    pub fn get_active_workspace(&self) -> Option<&Workspace> {
        self.active_workspace_id
            .as_ref()
            .and_then(|id| self.get_workspace(id))
    }

    pub fn set_active_workspace(&mut self, id: &str) -> Result<(), String> {
        if !self.workspaces.iter().any(|w| w.id == id) {
            return Err(format!("Workspace not found: {}", id));
        }
        self.active_workspace_id = Some(id.to_string());
        Ok(())
    }

    /// Close a workspace and return PTY IDs that need to be killed.
    pub fn close_workspace(&mut self, id: &str) -> Result<Vec<String>, String> {
        let prepared = self.reserve_workspace_close(id)?;
        self.close_prepared_workspace(prepared)
    }

    /// Persist a prepared restore group and remove its unchanged workspace.
    pub fn close_prepared_workspace(
        &mut self,
        prepared: PreparedWorkspaceClose,
    ) -> Result<Vec<String>, String> {
        let id = prepared.workspace_id();
        if !self.workspace_close_is_reserved_by(&prepared) {
            return Err(format!("Workspace close reservation lost: {id}"));
        }
        let idx = self.workspaces.iter().position(|w| w.id == id);
        let Some(idx) = idx else {
            self.release_workspace_close_reservation(&prepared);
            return Err(format!("Workspace not found: {id}"));
        };

        if self.workspaces[idx].protected {
            self.release_workspace_close_reservation(&prepared);
            return Err("Cannot close protected workspace".to_string());
        }
        if self.workspaces[idx].tabs.as_slice() != prepared.tab_ids() {
            self.release_workspace_close_reservation(&prepared);
            return Err(format!("Workspace changed while closing: {id}"));
        }
        self.record_prepared_workspace_close(&prepared);

        let workspace = self.workspaces.remove(idx);

        let tab_ids = workspace.tabs;

        let mut pty_ids: Vec<String> = tab_ids
            .iter()
            .filter_map(|pid| self.tabs.get(pid))
            .filter_map(|tab| tab.pty_id.clone())
            .collect();

        for pid in &tab_ids {
            self.record_closed_transcript(pid);
            if let Some(tab) = self.tabs.remove(pid) {
                if let Some(pty_id) = &tab.pty_id {
                    self.pty_to_tab.remove(pty_id);
                }
            }
        }
        for pid in &tab_ids {
            pty_ids.extend(self.force_remove_owned_surfaces(pid));
        }

        if self.active_workspace_id.as_deref() == Some(id) {
            self.active_workspace_id = self.workspaces.first().map(|w| w.id.clone());
        }

        if let Some(ref focused) = self.focused_tab_id {
            if tab_ids.contains(focused) {
                self.focused_tab_id = None;
                self.fallback_focus_to_general();
            }
        }

        self.release_workspace_close_reservation(&prepared);

        Ok(pty_ids)
    }

    pub fn rename_workspace(&mut self, id: &str, name: &str) -> Result<(), String> {
        if let Some(refusal) = self.item_write_lock(LimitKey::Workspaces, id) {
            return Err(refusal.to_string());
        }
        let ws = self
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| format!("Workspace not found: {}", id))?;
        ws.name = name.to_string();
        Ok(())
    }

    pub fn set_workspace_protected(&mut self, id: &str, protected: bool) {
        if self.ensure_workspace_membership_mutable(id).is_err() {
            return;
        }
        if let Some(ws) = self.workspaces.iter_mut().find(|w| w.id == id) {
            ws.protected = protected;
        }
    }

    /// Move a workspace to the front and pin it to the lowest `sort_order` (0),
    /// renumbering the rest by their existing order. Used for the General
    /// (protected) workspace so it stays at the top of the sidebar.
    pub fn move_workspace_to_front(&mut self, id: &str) {
        if let Some(idx) = self.workspaces.iter().position(|w| w.id == id) {
            if idx > 0 {
                let ws = self.workspaces.remove(idx);
                self.workspaces.insert(0, ws);
            }
        }
        let mut rest: Vec<&mut Workspace> =
            self.workspaces.iter_mut().filter(|w| w.id != id).collect();
        rest.sort_by_key(|w| w.sort_order);
        for (i, w) in rest.into_iter().enumerate() {
            w.sort_order = (i + 1) as i32;
        }
        if let Some(ws) = self.workspaces.iter_mut().find(|w| w.id == id) {
            ws.sort_order = 0;
        }
    }

    /// Move a tab from one workspace to another. Returns error if not found.
    pub fn move_tab(
        &mut self,
        tab_id: &str,
        from_workspace_id: &str,
        to_workspace_id: &str,
    ) -> Result<(), String> {
        self.move_tab_inner(tab_id, from_workspace_id, to_workspace_id, false)
    }

    pub fn move_tab_allowing_empty_source(
        &mut self,
        tab_id: &str,
        from_workspace_id: &str,
        to_workspace_id: &str,
    ) -> Result<(), String> {
        self.move_tab_inner(tab_id, from_workspace_id, to_workspace_id, true)
    }

    pub fn workspace_guest_home(&self, workspace_id: &str, tab_id: &str) -> Option<&str> {
        let tab = self.get_tab(tab_id)?;
        if tab.ownership.is_some() || tab.remote_origin_peer_id.is_some() {
            return None;
        }
        let team = self.get_team(tab.team_id.as_deref()?)?;
        (team.workspace_id != workspace_id).then_some(team.workspace_id.as_str())
    }

    pub fn workspace_close_tab_ids(&self, workspace_id: &str) -> Vec<String> {
        let mut ids = self
            .get_workspace(workspace_id)
            .map_or_else(Vec::new, |workspace| {
                workspace
                    .tabs
                    .iter()
                    .filter(|id| self.workspace_guest_home(workspace_id, id).is_none())
                    .cloned()
                    .collect::<Vec<_>>()
            });
        for team in self.teams_for_workspace(workspace_id) {
            ids.extend(self.team_member_tab_ids(&team.id));
        }
        ids.sort();
        ids.dedup();
        ids
    }

    fn move_tab_inner(
        &mut self,
        tab_id: &str,
        from_workspace_id: &str,
        to_workspace_id: &str,
        allow_empty_source: bool,
    ) -> Result<(), String> {
        if from_workspace_id == to_workspace_id {
            return Ok(());
        }

        self.ensure_workspace_membership_mutable(from_workspace_id)?;
        self.ensure_workspace_membership_mutable(to_workspace_id)?;
        self.ensure_tab_membership_mutable(tab_id)?;

        let from_idx = self
            .workspaces
            .iter()
            .position(|w| w.id == from_workspace_id)
            .ok_or_else(|| format!("Source workspace not found: {}", from_workspace_id))?;
        let tab_idx = self.workspaces[from_idx]
            .tabs
            .iter()
            .position(|candidate| candidate == tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;

        if !allow_empty_source && self.workspaces[from_idx].tabs.len() <= 1 {
            return Err("Cannot move the last tab from a workspace".to_string());
        }

        let to_idx = self
            .workspaces
            .iter()
            .position(|w| w.id == to_workspace_id)
            .ok_or_else(|| format!("Destination workspace not found: {}", to_workspace_id))?;

        let next_sort_order = self.workspaces[to_idx]
            .tabs
            .iter()
            .filter_map(|candidate| self.tabs.get(candidate).map(|tab| tab.sort_order))
            .max()
            .unwrap_or(-1)
            + 1;
        let focusable = self
            .tabs
            .get(tab_id)
            .is_some_and(|tab| !tab.is_transcript_router());
        let moved_tab_id = {
            let from_ws = &mut self.workspaces[from_idx];
            let moved_tab_id = from_ws.tabs.remove(tab_idx);
            if from_ws.active_tab_id.as_deref() == Some(tab_id) {
                from_ws.active_tab_id = from_ws.tabs.last().cloned();
            }
            moved_tab_id
        };
        if let Some(tab) = self.tabs.get_mut(&moved_tab_id) {
            tab.sort_order = next_sort_order;
        }
        let to_ws = &mut self.workspaces[to_idx];
        to_ws.tabs.push(moved_tab_id);
        if focusable {
            to_ws.active_tab_id = Some(tab_id.to_string());
        }

        Ok(())
    }

    pub fn workspace_count(&self) -> usize {
        self.workspaces.len()
    }

    /// Workspaces that count toward the free limit; the protected General workspace is exempt.
    pub fn limited_workspace_count(&self) -> usize {
        self.workspaces.iter().filter(|w| !w.protected).count()
    }

    pub fn list_workspaces(&self) -> Vec<WorkspaceInfo> {
        let locks = self.locks();
        self.workspaces
            .iter()
            .map(|w| {
                let tab_ids = w.tabs.clone();
                WorkspaceInfo {
                    id: w.id.clone(),
                    name: w.name.clone(),
                    tab_count: w.tabs.len(),
                    is_active: self.active_workspace_id.as_deref() == Some(&w.id),
                    cwd: w.cwd.clone(),
                    cwd_missing: w.cwd_missing,
                    protected: w.protected,
                    tab_ids,
                    locked: locks.workspaces.contains(&w.id),
                    existing: None,
                    provisioned: w.provisioned_cwd.is_some(),
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tab_count_tests {
    use super::*;

    #[test]
    fn tab_count_is_scoped_to_one_workspace() {
        let (mut state, _root) = MultiplexerState::new();
        state.set_limit_gate(codeterm_entitlements::LimitGate::dormant());
        let small = state.create_workspace("small".into(), None).id;
        let crowded = state.create_workspace("crowded".into(), None).id;

        state.create_tab(&small).unwrap();
        for _ in 0..25 {
            state.create_tab(&crowded).unwrap();
        }

        // The crowded workspace's 25 tabs must never leak into the small one.
        assert_eq!(state.tab_count_in_workspace(&small), 1);
        assert_eq!(state.tab_count_in_workspace(&crowded), 25);
    }

    #[test]
    fn tab_count_unknown_workspace_is_zero() {
        let (state, _root) = MultiplexerState::new();
        assert_eq!(state.tab_count_in_workspace("does-not-exist"), 0);
    }
}

#[cfg(test)]
mod move_tab_transaction_tests {
    use super::*;

    #[test]
    fn unknown_destination_leaves_source_and_tab_unchanged() {
        let (mut state, root) = MultiplexerState::new();
        let source_id = state.find_workspace_for_tab(&root).unwrap();
        let moved = state.create_tab(&source_id).unwrap();
        state.set_active_tab(&source_id, &moved).unwrap();
        state.get_tab_mut(&moved).unwrap().sort_order = 41;

        let before_tabs = state.get_workspace(&source_id).unwrap().tabs.clone();
        let before_active = state
            .get_workspace(&source_id)
            .unwrap()
            .active_tab_id
            .clone();
        let before_sort_order = state.get_tab(&moved).unwrap().sort_order;

        let error = state
            .move_tab(&moved, &source_id, "missing-destination")
            .unwrap_err();

        assert!(error.contains("Destination workspace not found"));
        assert_eq!(state.get_workspace(&source_id).unwrap().tabs, before_tabs);
        assert_eq!(
            state.get_workspace(&source_id).unwrap().active_tab_id,
            before_active
        );
        assert_eq!(state.get_tab(&moved).unwrap().sort_order, before_sort_order);
        assert_eq!(
            state.find_workspace_for_tab(&moved).as_deref(),
            Some(source_id.as_str())
        );
    }

    #[test]
    fn last_tab_guard_precedes_destination_validation() {
        let (mut state, only_tab) = MultiplexerState::new();
        let source_id = state.find_workspace_for_tab(&only_tab).unwrap();

        let error = state
            .move_tab(&only_tab, &source_id, "missing-destination")
            .unwrap_err();

        assert_eq!(error, "Cannot move the last tab from a workspace");
        assert_eq!(
            state.find_workspace_for_tab(&only_tab).as_deref(),
            Some(source_id.as_str())
        );
    }

    #[test]
    fn changed_workspace_rejects_prepared_close_without_recording_restore_group() {
        let (mut state, first_tab) = MultiplexerState::new();
        let workspace_id = state.find_workspace_for_tab(&first_tab).unwrap();
        let prepared = state.reserve_workspace_close(&workspace_id).unwrap();
        let synthetic_tab = "concurrent-internal-mutation".to_string();
        state
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.id == workspace_id)
            .unwrap()
            .tabs
            .push(synthetic_tab.clone());

        let error = state.close_prepared_workspace(prepared).unwrap_err();

        assert!(error.contains("Workspace changed while closing"));
        assert!(state.get_workspace(&workspace_id).is_some());
        assert!(state.get_tab(&first_tab).is_some());
        assert!(state
            .get_workspace(&workspace_id)
            .unwrap()
            .tabs
            .contains(&synthetic_tab));
        assert!(state.recent_closed_view().is_empty());
    }

    #[test]
    fn closing_workspace_removes_owned_surfaces_even_in_another_workspace() {
        use crate::multiplexer::types::{SurfaceBacking, TabBacking};

        let (mut state, survivor) = MultiplexerState::new();
        let ws_a = state.find_workspace_for_tab(&survivor).unwrap();
        let ws_b = state.create_workspace("Second".into(), None).id;
        let owner = state.create_tab(&ws_b).unwrap();

        let owned_surface = state.create_tab(&ws_a).unwrap();
        {
            let tab = state.get_tab_mut(&owned_surface).unwrap();
            tab.parent_tab_id = Some(owner.clone());
            tab.backing = TabBacking::Surface(SurfaceBacking {
                plugin_id: "browser".into(),
                surface_id: "browser".into(),
                instance_id: "cross-ws".into(),
                owner_label: true,
                resume_url: None,
                resume_profile: None,
            });
        }
        let standalone_surface = state.create_tab(&ws_a).unwrap();
        state.get_tab_mut(&standalone_surface).unwrap().backing =
            TabBacking::Surface(SurfaceBacking {
                plugin_id: "browser".into(),
                surface_id: "browser".into(),
                instance_id: "standalone".into(),
                owner_label: false,
                resume_url: None,
                resume_profile: None,
            });

        state.close_workspace(&ws_b).unwrap();

        assert!(state.get_tab(&owner).is_none());
        assert!(state.get_tab(&owned_surface).is_none());
        assert!(!state
            .get_workspace(&ws_a)
            .unwrap()
            .tabs
            .contains(&owned_surface));
        assert!(state.get_tab(&standalone_surface).is_some());
    }
}
