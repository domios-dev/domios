use super::{short_id, MultiplexerState, TabCloseReservation};
use crate::multiplexer::types::{
    PendingDeliveryRecord, Tab, TabBacking, TabCloseReason, TabType, TitleLevel,
};

impl MultiplexerState {
    /// Create a new terminal tab and register it. Returns the tab ID.
    pub fn create_tab_record(&mut self) -> String {
        self.create_tab_record_with_pending_delivery(None)
    }

    pub fn create_tab_record_with_pending_delivery(
        &mut self,
        pending_delivery: Option<PendingDeliveryRecord>,
    ) -> String {
        let tab_id = short_id();
        let created_at_ms = self.next_created_at_ms();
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
            utility_created_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_micros() as u64,
            utility_command_pending: false,
            close_restore: None,
            shell_command_state: Default::default(),
            pending_delivery,
            title: "Terminal".to_string(),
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
            role: None,
            role_profile: None,
            role_label: None,
            team_id: None,
            watcher: None,
            parent_tab_id: None,
            pending_paired_planner_tab_id: None,
            can_spawn: false,
            depth: 0,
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
        self.tabs.insert(tab_id.clone(), tab);
        tab_id
    }

    pub fn get_tab(&self, id: &str) -> Option<&Tab> {
        self.tabs.get(id)
    }

    pub fn all_tabs(&self) -> impl Iterator<Item = &Tab> {
        self.tabs.values()
    }

    /// `(tab_id, pty_id)` for every tab currently backed by a PTY. Cheap
    /// id-only clone for the multiplexed web output stream's per-tick sweep —
    /// avoids the heavy full `snapshot()` on the hot path.
    pub fn pty_backed_tabs(&self) -> Vec<(String, String)> {
        self.tabs
            .values()
            .filter_map(|p| p.pty_id.clone().map(|pty| (p.id.clone(), pty)))
            .collect()
    }

    /// Collect agent_session_ids from all tabs except the given one.
    pub fn other_session_ids(&self, exclude_tab_id: &str) -> Vec<String> {
        self.tabs
            .values()
            .filter(|p| p.id != exclude_tab_id)
            .filter_map(|p| p.agent_session_id.clone())
            .collect()
    }

    /// Tab IDs currently holding the given agent session id (typically 0 or 1).
    pub fn tab_ids_with_session(&self, session_id: &str) -> Vec<String> {
        self.tabs
            .values()
            .filter(|p| p.agent_session_id.as_deref() == Some(session_id))
            .map(|p| p.id.clone())
            .collect()
    }

    pub fn get_tab_mut(&mut self, id: &str) -> Option<&mut Tab> {
        self.tabs.get_mut(id)
    }

    pub fn remove_tab(&mut self, id: &str) -> Option<Tab> {
        self.tabs.remove(id)
    }

    pub fn require_focusable_tab(&self, id: &str) -> Result<(), String> {
        let tab = self
            .tabs
            .get(id)
            .ok_or_else(|| format!("Tab not found: {id}"))?;
        if tab.is_transcript_router() {
            return Err("Attached transcript routers cannot be focused".into());
        }
        Ok(())
    }

    pub fn set_focused_tab(&mut self, id: &str) -> Result<(), String> {
        self.require_focusable_tab(id)?;
        self.focused_tab_id = Some(id.to_string());
        Ok(())
    }

    pub fn get_focused_tab_id(&self) -> Option<&str> {
        self.focused_tab_id.as_deref()
    }

    /// Resolve the General orchestrator tab (alias `"general"`, registered by
    /// `service::general_agent::workspace::ensure_general_workspace`) and set
    /// focus to it. Returns the new focused tab id, or `None` if the alias is
    /// not registered (in which case focus is left untouched — preferable to
    /// silently nulling, which is what surfaced the original "deselect to
    /// nothing" UX bug). Callers in service-layer close paths should compare
    /// pre/post focus and emit `tab-focused` if it actually changed.
    pub fn fallback_focus_to_general(&mut self) -> Option<String> {
        // the state layer; if the alias name ever changes, update both.
        let target = self.resolve_tab_id("general")?;
        self.set_focused_tab(&target).ok()?;
        Some(target)
    }

    /// Rename a tab at User level (highest priority).
    pub fn rename_tab(&mut self, tab_id: &str, title: &str) -> Result<(), String> {
        self.rename_tab_at_level(tab_id, title, TitleLevel::User)
    }

    /// Rename a tab at a specific priority level.
    /// Lower levels cannot overwrite higher ones.
    pub fn rename_tab_at_level(
        &mut self,
        tab_id: &str,
        title: &str,
        level: TitleLevel,
    ) -> Result<(), String> {
        self.refuse_locked_tab(tab_id)?;
        let current = self
            .tabs
            .get(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?
            .title_level;
        if level < current {
            return Ok(());
        }
        let title = self.claim_unique_title(tab_id, title, level);
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        tab.title = title;
        tab.title_level = level;
        Ok(())
    }

    /// Stamp the rename-proof assignment identity. First write wins: an existing
    /// binding is never overwritten, so a pane cannot mutate its own identity the
    /// way it can its title. Returns whether the binding was applied.
    pub fn set_task_binding_once(
        &mut self,
        tab_id: &str,
        binding: crate::multiplexer::types::TaskBinding,
    ) -> Result<bool, String> {
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        if tab.task_binding.is_some() {
            return Ok(false);
        }
        tab.task_binding = Some(binding);
        Ok(true)
    }

    /// Mark a roleless-spawned agent pane as linked into the hierarchy (parent +
    /// audit recorded). Idempotent.
    pub fn mark_roleless_tracked(&mut self, tab_id: &str) -> Result<(), String> {
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        tab.roleless_tracked = true;
        Ok(())
    }

    /// Returns whether the flag changed; an unknown tab changes nothing.
    pub fn set_tab_has_checklist(&mut self, tab_id: &str, present: bool) -> bool {
        match self.tabs.get_mut(tab_id) {
            Some(tab) if tab.has_checklist != present => {
                tab.has_checklist = present;
                true
            }
            _ => false,
        }
    }

    /// Returns whether the highlight changed; an unknown tab changes nothing.
    pub fn set_tab_focus_requested(&mut self, tab_id: &str, requested: bool) -> bool {
        if self.require_focusable_tab(tab_id).is_err() {
            return false;
        }
        match self.tabs.get_mut(tab_id) {
            Some(tab) if tab.focus_requested != requested => {
                tab.focus_requested = requested;
                true
            }
            _ => false,
        }
    }

    pub fn set_tab_description(
        &mut self,
        tab_id: &str,
        description: Option<String>,
    ) -> Result<(), String> {
        self.refuse_locked_tab(tab_id)?;
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        tab.description = description;
        tab.description_origin = super::super::types::TabDescriptionOrigin::User;
        Ok(())
    }

    pub fn set_task_tab_description(
        &mut self,
        tab_id: &str,
        description: Option<String>,
    ) -> Result<(), String> {
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        tab.description = description;
        tab.description_origin = super::super::types::TabDescriptionOrigin::Task;
        Ok(())
    }

    pub fn update_task_tab_description(
        &mut self,
        tab_id: &str,
        description: Option<String>,
    ) -> Result<bool, String> {
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        if tab.description_origin != super::super::types::TabDescriptionOrigin::Task {
            return Ok(false);
        }
        tab.description = description;
        Ok(true)
    }

    pub fn assign_task_tab_description(
        &mut self,
        tab_id: &str,
        description: Option<String>,
    ) -> Result<bool, String> {
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        if tab.description_origin == super::super::types::TabDescriptionOrigin::User
            || (tab.description_origin == super::super::types::TabDescriptionOrigin::Default
                && tab.description.is_some())
        {
            return Ok(false);
        }
        tab.description = description;
        tab.description_origin = super::super::types::TabDescriptionOrigin::Task;
        Ok(true)
    }

    // Precedence: explicit (`User`, or legacy `Default` with text) > task-derived (`Task`) > provider `SessionTitle` (`Session`).
    pub fn set_session_tab_description(
        &mut self,
        tab_id: &str,
        description: String,
    ) -> Result<bool, String> {
        self.refuse_locked_tab(tab_id)?;
        let tab = self
            .tabs
            .get_mut(tab_id)
            .ok_or_else(|| format!("Tab not found: {}", tab_id))?;
        let blocked = matches!(
            tab.description_origin,
            super::super::types::TabDescriptionOrigin::User
                | super::super::types::TabDescriptionOrigin::Task
        ) || (tab.description_origin
            == super::super::types::TabDescriptionOrigin::Default
            && tab.description.is_some());
        if blocked || tab.description.as_deref() == Some(description.as_str()) {
            return Ok(false);
        }
        tab.description = Some(description);
        tab.description_origin = super::super::types::TabDescriptionOrigin::Session;
        Ok(true)
    }

    /// Find an agent tab whose CWD starts with `project_root`. Used by the
    /// runaway-sweeper to nudge the owning lane tab.
    pub fn find_agent_tab_for_project(&self, project_root: &str) -> Option<String> {
        self.tabs
            .values()
            .find(|p| {
                p.agent_type.is_some()
                    && p.cwd
                        .as_deref()
                        .map(|cwd| cwd.starts_with(project_root))
                        .unwrap_or(false)
            })
            .map(|p| p.id.clone())
    }

    /// Find which workspace contains a given tab.
    pub fn find_workspace_for_tab(&self, tab_id: &str) -> Option<String> {
        for ws in &self.workspaces {
            if ws.tabs.iter().any(|candidate| candidate == tab_id) {
                return Some(ws.id.clone());
            }
        }
        None
    }

    /// Resolve a workspace membership to its authoritative tab id.
    pub fn find_tab_for_tab(&self, tab_id: &str) -> Option<String> {
        self.find_workspace_for_tab(tab_id)
            .map(|_| tab_id.to_string())
    }

    /// Sidebar label for a tab — tab.title, falling back to short id.
    pub fn display_label_for_tab(&self, tab_id: &str) -> String {
        let resolved = self
            .resolve_tab_id(tab_id)
            .unwrap_or_else(|| tab_id.to_string());
        let tab_title = self
            .get_tab(&resolved)
            .map(|p| p.title.clone())
            .unwrap_or_default();
        if !tab_title.trim().is_empty() {
            tab_title
        } else {
            resolved.chars().take(8).collect()
        }
    }

    /// Close exactly one tab and return the PTY which should be killed.
    ///
    /// Hierarchy edges express coordination, not ownership: a child keeps
    /// running when its parent closes. Direct children are detached before the
    /// parent is removed, preserving their role and Team membership.
    pub fn close_tab(&mut self, tab_id: &str) -> Result<Vec<String>, String> {
        self.close_tab_with_reason(tab_id, TabCloseReason::User)
    }

    /// Close one tab, tagging why. A `PolicyWorker` close of a task-owning
    /// hidden worker still records a restorable recently-closed entry.
    pub fn close_tab_with_reason(
        &mut self,
        tab_id: &str,
        reason: TabCloseReason,
    ) -> Result<Vec<String>, String> {
        self.ensure_tab_membership_mutable(tab_id)?;
        let utility_shells = self.owned_utility_shells(tab_id);
        self.record_single_close(tab_id, reason);
        let mut pty_ids = Vec::new();
        for shell_id in utility_shells {
            self.record_single_close(&shell_id, reason);
            pty_ids.extend(self.close_tab_inner(&shell_id)?);
        }
        pty_ids.extend(self.close_tab_inner(tab_id)?);
        Ok(pty_ids)
    }

    /// Commit a tab close while holding its workspace membership reservation.
    pub fn close_reserved_tab_with_reason(
        &mut self,
        reservation: TabCloseReservation,
        reason: TabCloseReason,
    ) -> Result<Vec<String>, String> {
        if !self.tab_close_is_reserved_by(&reservation) {
            return Err("Tab close reservation lost".to_string());
        }
        let tab_id = reservation.tab_id.clone();
        self.release_tab_close_reservation(&reservation);
        self.close_tab_with_reason(&tab_id, reason)
    }

    /// Close a hierarchy subtree for the explicit Close Team action only.
    /// Ordinary tab close must use `close_tab`.
    pub fn close_tab_for_team_close(&mut self, tab_id: &str) -> Result<Vec<String>, String> {
        self.record_cascade_close(tab_id);
        self.close_tab_cascade_inner(tab_id)
    }

    fn close_tab_inner(&mut self, tab_id: &str) -> Result<Vec<String>, String> {
        if let Some(tab) = self.tabs.get(tab_id) {
            if tab.protected {
                return Err("Cannot close protected Tab".to_string());
            }
        }

        let mut pty_ids = Vec::new();

        if let Some(pty_id) = self.tabs.get(tab_id).and_then(|p| p.pty_id.clone()) {
            self.pty_to_tab.remove(&pty_id);
            pty_ids.push(pty_id);
        }

        let workspace_id = self.find_workspace_for_tab(tab_id);
        self.remove_tab_from_tree(tab_id)?;
        self.record_closed_transcript(tab_id);

        let (owned_surfaces, children): (Vec<String>, Vec<String>) = self
            .get_children_ids(tab_id)
            .into_iter()
            .partition(|child_id| self.tabs.get(child_id).is_some_and(Tab::closes_with_owner));
        for child_id in children {
            if let Some(child) = self.tabs.get_mut(&child_id) {
                child.parent_tab_id = None;
                child.depth = 0;
                if child.report_target_tab_id.as_deref() == Some(tab_id) {
                    child.report_target_tab_id = None;
                }
            }
        }
        self.tabs.remove(tab_id);

        if self.focused_tab_id.as_deref() == Some(tab_id) {
            self.focused_tab_id = workspace_id
                .as_deref()
                .and_then(|workspace_id| self.get_workspace(workspace_id))
                .and_then(|workspace| workspace.active_tab_id.as_deref())
                .filter(|active_tab_id| self.require_focusable_tab(active_tab_id).is_ok())
                .map(str::to_string);
            if self.focused_tab_id.is_none() {
                self.fallback_focus_to_general();
            }
        }

        for surface_id in owned_surfaces {
            if self.tabs.contains_key(&surface_id) {
                pty_ids.extend(self.force_remove_surface_tab(&surface_id));
                pty_ids.extend(self.force_remove_owned_surfaces(&surface_id));
            }
        }

        Ok(pty_ids)
    }

    /// Force-remove a surface tab that can no longer outlive its owner, ignoring
    /// protection or workspace close reservations so no orphan surface survives.
    pub(super) fn force_remove_surface_tab(&mut self, surface_id: &str) -> Vec<String> {
        let mut pty_ids = Vec::new();
        if let Some(pty_id) = self.tabs.get(surface_id).and_then(|p| p.pty_id.clone()) {
            self.pty_to_tab.remove(&pty_id);
            pty_ids.push(pty_id);
        }
        let workspace_id = self.detach_tab_from_workspaces(surface_id);
        self.record_closed_transcript(surface_id);
        for child_id in self.get_children_ids(surface_id) {
            if let Some(child) = self.tabs.get_mut(&child_id) {
                if !child.closes_with_owner() {
                    child.parent_tab_id = None;
                    child.depth = 0;
                    if child.report_target_tab_id.as_deref() == Some(surface_id) {
                        child.report_target_tab_id = None;
                    }
                }
            }
        }
        self.tabs.remove(surface_id);
        if self.focused_tab_id.as_deref() == Some(surface_id) {
            self.focused_tab_id = workspace_id
                .as_deref()
                .and_then(|workspace_id| self.get_workspace(workspace_id))
                .and_then(|workspace| workspace.active_tab_id.as_deref())
                .filter(|active_tab_id| self.require_focusable_tab(active_tab_id).is_ok())
                .map(str::to_string);
            if self.focused_tab_id.is_none() {
                self.fallback_focus_to_general();
            }
        }
        pty_ids
    }

    pub(super) fn force_remove_owned_surfaces(&mut self, owner_id: &str) -> Vec<String> {
        let mut pty_ids = Vec::new();
        let mut pending = vec![owner_id.to_string()];
        let mut visited = std::collections::HashSet::new();
        while let Some(current_owner) = pending.pop() {
            if !visited.insert(current_owner.clone()) {
                continue;
            }
            let owned: Vec<String> = self
                .tabs
                .values()
                .filter(|tab| {
                    tab.parent_tab_id.as_deref() == Some(current_owner.as_str())
                        && tab.closes_with_owner()
                })
                .map(|tab| tab.id.clone())
                .collect();
            for surface_id in owned {
                pty_ids.extend(self.force_remove_surface_tab(&surface_id));
                pending.push(surface_id);
            }
        }
        pty_ids
    }

    /// Remove every owner-bound surface whose owner tab no longer exists.
    /// Standalone surfaces (`parent_tab_id == None`) and surfaces with live owners stay intact.
    pub fn prune_orphaned_surfaces(&mut self) -> Vec<(String, String)> {
        let mut pruned = Vec::new();
        loop {
            let mut batch: Vec<(String, String)> = self
                .tabs
                .values()
                .filter_map(|tab| {
                    if !tab.closes_with_owner() {
                        return None;
                    }
                    let owner = tab.parent_tab_id.as_deref()?;
                    (owner == tab.id.as_str() || !self.tabs.contains_key(owner))
                        .then(|| (tab.id.clone(), owner.to_string()))
                })
                .collect();
            if batch.is_empty() {
                break;
            }
            batch.sort_unstable();
            for (surface_id, owner_id) in batch {
                if self.tabs.contains_key(&surface_id) {
                    let _ = self.force_remove_surface_tab(&surface_id);
                    pruned.push((surface_id, owner_id));
                }
            }
        }
        pruned
    }

    fn detach_tab_from_workspaces(&mut self, tab_id: &str) -> Option<String> {
        let mut detached_ws = None;
        for ws in &mut self.workspaces {
            while let Some(idx) = ws.tabs.iter().position(|candidate| candidate == tab_id) {
                detached_ws = Some(ws.id.clone());
                let closed_tab_id = ws.tabs.remove(idx);
                if ws.active_tab_id.as_deref() == Some(closed_tab_id.as_str()) {
                    let owner = self.tabs.get(&closed_tab_id).and_then(|tab| {
                        tab.surface()?;
                        let owner = tab.parent_tab_id.as_ref()?;
                        ws.tabs.contains(owner).then_some(owner)
                    });
                    ws.active_tab_id = owner
                        .iter()
                        .copied()
                        .chain(ws.tabs[idx..].iter())
                        .chain(ws.tabs[..idx].iter().rev())
                        .find(|id| {
                            self.tabs.get(*id).is_some_and(|tab| {
                                tab.surface().is_none()
                                    && !tab.is_transcript_router()
                                    && !tab.hidden
                                    && tab.show_in_tabbar
                            })
                        })
                        .cloned();
                }
            }
        }
        detached_ws
    }

    fn close_tab_cascade_inner(&mut self, tab_id: &str) -> Result<Vec<String>, String> {
        let team_id = self.tabs.get(tab_id).and_then(|tab| tab.team_id.clone());
        let child_ids: Vec<_> = self
            .get_children_ids(tab_id)
            .into_iter()
            .filter(|id| self.tabs.get(id).is_some_and(|tab| tab.team_id == team_id))
            .collect();
        let mut pty_ids = self.close_tab_inner(tab_id)?;
        for child_id in child_ids {
            if self.tabs.contains_key(&child_id) {
                pty_ids.extend(self.close_tab_cascade_inner(&child_id)?);
            }
        }
        Ok(pty_ids)
    }

    pub fn owned_utility_shells(&self, owner_tab_id: &str) -> Vec<String> {
        let owner_team_id = self
            .tabs
            .get(owner_tab_id)
            .and_then(|owner| owner.team_id.as_deref());
        self.get_children_ids(owner_tab_id)
            .into_iter()
            .filter(|child_id| {
                self.tabs.get(child_id).is_some_and(|child| {
                    child.is_remote_team_utility_of(owner_tab_id)
                        || (owner_team_id.is_some()
                            && child.is_utility_shell()
                            && child.team_id.as_deref() == owner_team_id
                            && child.spawned_by_tab_id.as_deref() == Some(owner_tab_id))
                })
            })
            .collect()
    }

    /// Remove the tab that owns a given tab. Single-tab-per-tab makes this
    /// a direct delete with no tree walking.
    fn remove_tab_from_tree(&mut self, tab_id: &str) -> Result<(), String> {
        for ws in &mut self.workspaces {
            if let Some(idx) = ws.tabs.iter().position(|candidate| candidate == tab_id) {
                if self.workspace_close_reservations.contains_key(&ws.id) {
                    return Err(format!("Workspace is closing: {}", ws.id));
                }
                let closed_tab_id = ws.tabs[idx].clone();
                ws.tabs.remove(idx);
                if ws.active_tab_id.as_deref() == Some(&closed_tab_id) {
                    let owner = self.tabs.get(&closed_tab_id).and_then(|tab| {
                        tab.surface()?;
                        let owner = tab.parent_tab_id.as_ref()?;
                        ws.tabs.contains(owner).then_some(owner)
                    });
                    ws.active_tab_id = owner
                        .iter()
                        .copied()
                        .chain(ws.tabs[idx..].iter())
                        .chain(ws.tabs[..idx].iter().rev())
                        .find(|id| {
                            self.tabs.get(*id).is_some_and(|tab| {
                                tab.surface().is_none()
                                    && !tab.is_transcript_router()
                                    && !tab.hidden
                                    && tab.show_in_tabbar
                            })
                        })
                        .cloned();
                }
                return Ok(());
            }
        }
        Err(format!("Tab {} not found in any tab", tab_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multiplexer::types::{PendingDeliveryChannel, PendingDeliveryRecord};

    #[test]
    fn fresh_spawn_attaches_record_only_when_pending() {
        let mut state = MultiplexerState::empty();
        let pending =
            PendingDeliveryRecord::new("digest".into(), PendingDeliveryChannel::InteractiveInput);
        let with_pending = state.create_tab_record_with_pending_delivery(Some(pending.clone()));
        let without_pending = state.create_tab_record_with_pending_delivery(None);

        assert_eq!(
            state.get_tab(&with_pending).unwrap().pending_delivery,
            Some(pending)
        );
        assert_eq!(
            state.get_tab(&without_pending).unwrap().pending_delivery,
            None
        );
    }

    #[test]
    fn closing_owner_removes_protected_owned_surface_and_rollback_removes_owned_surface() {
        use crate::multiplexer::types::{SurfaceBacking, TabBacking};

        let make_surface = |id: &str| {
            TabBacking::Surface(SurfaceBacking {
                plugin_id: "browser".into(),
                surface_id: "browser".into(),
                instance_id: id.into(),
                owner_label: true,
                resume_url: None,
                resume_profile: None,
            })
        };

        let (mut state, root) = MultiplexerState::new();
        let ws_id = state.find_workspace_for_tab(&root).unwrap();
        let owner = state.create_tab(&ws_id).unwrap();
        let protected_surface = state.create_tab(&ws_id).unwrap();
        {
            let tab = state.get_tab_mut(&protected_surface).unwrap();
            tab.backing = make_surface("prot");
            tab.parent_tab_id = Some(owner.clone());
            tab.protected = true;
        }
        state.close_tab(&owner).unwrap();
        assert!(state.get_tab(&owner).is_none());
        assert!(state.get_tab(&protected_surface).is_none());

        let rollback_owner = state.create_tab(&ws_id).unwrap();
        let rollback_surface = state.create_tab(&ws_id).unwrap();
        {
            let tab = state.get_tab_mut(&rollback_surface).unwrap();
            tab.backing = make_surface("rb");
            tab.parent_tab_id = Some(rollback_owner.clone());
        }
        state.rollback_spawn_tab(&ws_id, &rollback_owner);
        assert!(state.get_tab(&rollback_owner).is_none());
        assert!(state.get_tab(&rollback_surface).is_none());
    }
}

#[cfg(test)]
mod display_label_tests {
    use super::*;

    #[test]
    fn display_label_uses_canonical_tab_title() {
        let (mut state, tab_id) = MultiplexerState::new();
        let tab_id = state.find_tab_for_tab(&tab_id).unwrap();
        state.rename_tab(&tab_id, "Fibonacci").unwrap();
        assert_eq!(state.display_label_for_tab(&tab_id), "Fibonacci");
    }

    #[test]
    fn display_label_respects_user_pin_over_agent_title() {
        let (mut state, tab_id) = MultiplexerState::new();
        state.rename_tab(&tab_id, "Euler").unwrap();
        state
            .rename_tab_at_level(&tab_id, "claude", TitleLevel::Agent)
            .unwrap();
        assert_eq!(state.display_label_for_tab(&tab_id), "Euler");
    }

    #[test]
    fn auto_generated_tab_name_is_canonical() {
        let (mut state, _root) = MultiplexerState::new();
        let ws_id = state.workspaces.first().map(|w| w.id.clone()).unwrap();
        let tab_id = state.create_tab(&ws_id).unwrap();
        let generated = state.get_tab(&tab_id).unwrap().title.clone();
        assert_ne!(generated, "claude");
        assert_eq!(state.display_label_for_tab(&tab_id), generated);
    }

    /// Reproduces the web/CLI agent-spawn title decision: `create_tab` picks a
    /// friendly name, then the spawn path decides whether to override it via
    /// `creation_title_override`. A no-title, no-agent-name spawn (the "+ New
    /// session" case that regressed to showing "cursor"/"codex") must keep the
    /// generated name — never the raw provider id.
    #[test]
    fn agent_spawn_with_no_explicit_title_keeps_generated_name() {
        let (mut state, _root) = MultiplexerState::new();
        let ws_id = state.workspaces.first().map(|w| w.id.clone()).unwrap();
        let tab_id = state.create_tab(&ws_id).unwrap();
        let generated = state.get_tab(&tab_id).unwrap().title.clone();

        let provider_id = "cursor";
        let override_decision =
            crate::multiplexer::spawn_title::creation_title_override(None, None);
        assert!(
            override_decision.is_none(),
            "no title/agent_name supplied: spawn must not compute a fallback title"
        );
        if let Some((title, level)) = override_decision {
            state.rename_tab_at_level(&tab_id, &title, level).unwrap();
        }

        let final_title = state.get_tab(&tab_id).unwrap().title.clone();
        assert_eq!(
            final_title, generated,
            "no-title agent spawn must keep the create_tab-generated name"
        );
        assert_ne!(
            final_title, provider_id,
            "the raw provider id must never become the Tab title"
        );
    }

    #[test]
    fn task_binding_survives_self_rename() {
        use crate::multiplexer::types::TaskBinding;
        let (mut state, tab_id) = MultiplexerState::new();
        let tab_id = state.find_tab_for_tab(&tab_id).unwrap();
        let binding = TaskBinding {
            plan_id: Some("pl_1".into()),
            task_id: Some("task_9".into()),
            attempt_id: None,
            spawn_handle: Some("M3 IV-gate".into()),
            bound_at: 100,
        };
        assert!(state
            .set_task_binding_once(&tab_id, binding.clone())
            .unwrap());
        // The pane renames itself repeatedly as its understanding evolves.
        state.rename_tab(&tab_id, "Holdings").unwrap();
        state
            .rename_tab_at_level(&tab_id, "Update", TitleLevel::Agent)
            .unwrap();
        let tab = state.get_tab(&tab_id).unwrap();
        assert_eq!(tab.title, "Holdings");
        assert_eq!(
            tab.task_binding.as_ref(),
            Some(&binding),
            "identity binding must stay stable across self-renames"
        );
    }

    #[test]
    fn task_binding_is_write_once_immutable() {
        use crate::multiplexer::types::TaskBinding;
        let (mut state, tab_id) = MultiplexerState::new();
        let tab_id = state.find_tab_for_tab(&tab_id).unwrap();
        let first = TaskBinding {
            task_id: Some("task_1".into()),
            attempt_id: None,
            bound_at: 1,
            ..Default::default()
        };
        let second = TaskBinding {
            task_id: Some("task_hijack".into()),
            attempt_id: None,
            bound_at: 2,
            ..Default::default()
        };
        assert!(state.set_task_binding_once(&tab_id, first.clone()).unwrap());
        assert!(
            !state.set_task_binding_once(&tab_id, second).unwrap(),
            "a second binding write must be refused"
        );
        assert_eq!(state.get_tab(&tab_id).unwrap().task_binding, Some(first));
    }

    #[test]
    fn mark_roleless_tracked_sets_flag() {
        let (mut state, tab_id) = MultiplexerState::new();
        let tab_id = state.find_tab_for_tab(&tab_id).unwrap();
        assert!(!state.get_tab(&tab_id).unwrap().roleless_tracked);
        state.mark_roleless_tracked(&tab_id).unwrap();
        assert!(state.get_tab(&tab_id).unwrap().roleless_tracked);
    }

    #[test]
    fn agent_spawn_with_agent_name_overrides_generated_name_at_user_level() {
        let (mut state, _root) = MultiplexerState::new();
        let ws_id = state.workspaces.first().map(|w| w.id.clone()).unwrap();
        let tab_id = state.create_tab(&ws_id).unwrap();

        let (title, level) =
            crate::multiplexer::spawn_title::creation_title_override(None, Some("Watson")).unwrap();
        state.rename_tab_at_level(&tab_id, &title, level).unwrap();

        let tab = state.get_tab(&tab_id).unwrap();
        assert_eq!(tab.title, "Watson");
        assert_eq!(tab.title_level, TitleLevel::User);
    }

    #[test]
    fn display_label_falls_back_to_short_id_when_everything_empty() {
        let (mut state, tab_id) = MultiplexerState::new();
        state.rename_tab(&tab_id, "").unwrap();
        let label = state.display_label_for_tab(&tab_id);
        assert!(
            !label.is_empty(),
            "display label must never be empty (got {:?})",
            label
        );
    }
}
