use std::collections::{HashMap, HashSet};

mod runtime_state;
mod shutdown_failure;
pub use shutdown_failure::is_shutdown_failure;

use super::{MultiplexerSnapshot, MultiplexerState};
use crate::multiplexer::types::{Tab, TabAudience, TabBacking, TabType, TitleLevel, Workspace};

fn normalized_snapshot_cwd(cwd: Option<&str>) -> Option<String> {
    cwd.map(codeterm_paths::strip_verbatim_prefix)
}

fn derive_agent_type_from_title(title: Option<&str>) -> Option<String> {
    let t = title?.to_ascii_lowercase();
    for id in ["claude", "codex", "opencode", "cursor"] {
        if t.contains(id) {
            return Some(id.to_string());
        }
    }
    None
}

fn should_seed_from_legacy_tab_title(
    tab_title: &str,
    legacy_tab_title: &str,
    has_agent_type: bool,
) -> bool {
    if legacy_tab_title.is_empty() {
        return false;
    }
    let tab_title = tab_title.trim();
    tab_title.is_empty()
        || tab_title == "Terminal"
        || (has_agent_type && derive_agent_type_from_title(Some(tab_title)).is_some())
}

impl MultiplexerState {
    fn live_workspace_tabs(&self) -> Vec<Workspace> {
        let mut claimed_tab_ids = HashSet::new();

        self.workspaces
            .iter()
            .map(|workspace| {
                let tabs: Vec<String> = workspace
                    .tabs
                    .iter()
                    .filter(|tab_id| {
                        self.tabs.contains_key(*tab_id) && claimed_tab_ids.insert((*tab_id).clone())
                    })
                    .cloned()
                    .collect();
                let active_tab_id = workspace
                    .active_tab_id
                    .as_ref()
                    .filter(|active| tabs.iter().any(|tab_id| tab_id == *active))
                    .cloned()
                    .or_else(|| tabs.first().cloned());
                Workspace {
                    tabs,
                    active_tab_id,
                    ..workspace.clone()
                }
            })
            .collect()
    }

    /// Return all data for frontend hydration. Each call stamps a strictly
    /// increasing `generation`; the stamp happens while the caller holds the
    /// (read) lock, so it is serialized against writers and a snapshot with
    /// newer content always carries a higher generation than an older one.
    pub fn snapshot(&self) -> MultiplexerSnapshot {
        let generation = self
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            .wrapping_add(1);
        let locks = self.locks();
        let mut tabs = self.tabs.clone();
        for tab in tabs.values_mut() {
            tab.locked = locks.agent_tabs.contains(&tab.id);
            if let Some(managed) = &mut tab.managed {
                if !self.tabs.contains_key(&managed.manager_tab_id) {
                    managed.manager_closed = true;
                }
            }
        }
        let mut workspaces = self.live_workspace_tabs();
        for workspace in &mut workspaces {
            workspace.locked = locks.workspaces.contains(&workspace.id);
        }
        let mut teams = self.list_teams();
        for team in &mut teams {
            team.locked = locks.teams.contains(&team.id);
        }
        MultiplexerSnapshot {
            workspaces,
            tabs,
            teams,
            active_workspace_id: self.active_workspace_id.clone(),
            focused_tab_id: self.focused_tab_id.clone(),
            generation,
            recently_closed: self.recent_closed_view(),
            closed_structures: self.closed_structure_views(),
            tab_statuses: HashMap::new(),
        }
    }

    /// Same as `snapshot()`, plus each tab's live aggregate status — the
    /// snapshot path frontend hydration (`mux_get_state` / `mux_state`) needs
    /// so status survives a page reload instead of staying blank until the
    /// next `tab-status-changed` event.
    ///
    /// A tab with an active `pending_prompt` hydrates as `Waiting` even
    /// though the PTY-output tracker (which only ever sees Working/Idle from
    /// screen-hash churn) never observed it: the live `prompt-state-changed`
    /// path sets `pending_prompt` directly on the tab and never touches
    /// `TabStatusTracker`, so without this override a reload would blank the
    /// attention rail back to whatever the raw output tracker last saw. Takes
    /// priority over everything except a PTY the tracker confirmed `Dead` —
    /// a dead tab can't meaningfully be "waiting".
    pub fn snapshot_with_status(
        &self,
        agent_tracker: &codeterm_types::pty::TabStatusTracker,
    ) -> MultiplexerSnapshot {
        self.snapshot_with_status_resolver(agent_tracker, |_, status| status)
    }

    pub fn snapshot_with_status_resolver(
        &self,
        agent_tracker: &codeterm_types::pty::TabStatusTracker,
        resolve: impl Fn(&Tab, codeterm_types::pty::TabStatus) -> codeterm_types::pty::TabStatus,
    ) -> MultiplexerSnapshot {
        let mut snap = self.snapshot();
        snap.tab_statuses = self
            .tabs
            .iter()
            .filter_map(|(tab_id, tab)| {
                super::resolved_tab_status(tab, agent_tracker, &resolve)
                    .map(|status| (tab_id.clone(), status))
            })
            .collect();
        for (tab_id, status) in &snap.tab_statuses {
            let Some(tab) = snap.tabs.get_mut(tab_id) else {
                continue;
            };
            if tab.is_utility_shell()
                && *status == codeterm_types::pty::TabStatus::Idle
                && tab.shell_command_state.activity
                    == crate::multiplexer::types::ShellActivity::Running
            {
                tab.shell_command_state.activity = crate::multiplexer::types::ShellActivity::Idle;
            }
            if matches!(tab.backing, TabBacking::ChatBackend { .. }) {
                tab.agent_state =
                    Some(tab.provider_signals.access_state().unwrap_or_else(|| {
                        super::status_view::chat_backend_agent_state(tab, *status)
                    }));
            } else if tab.agent_type.is_some() {
                tab.agent_state = tab.provider_signals.access_state().or_else(|| {
                    Some(super::status_view::agent_state_for_status(
                        tab.agent_state.as_ref(),
                        *status,
                    ))
                });
            }
        }
        snap
    }

    /// Create a session snapshot for persistence.
    pub fn to_session_snapshot(&self) -> crate::session::store::SessionSnapshot {
        use crate::session::store::*;
        use std::time::{SystemTime, UNIX_EPOCH};

        fn tab_to_leaf_snapshot(tab_id: &str, tabs: &HashMap<String, Tab>) -> SplitNodeSnapshot {
            let tab = tabs.get(tab_id);
            let (chatbackend_plugin_id, chatbackend_session_id) = match tab.map(|p| &p.backing) {
                Some(TabBacking::ChatBackend {
                    plugin_id,
                    session_id,
                }) => (Some(plugin_id.clone()), Some(session_id.clone())),
                _ => (None, None),
            };
            SplitNodeSnapshot::Leaf {
                purpose: tab.map(|p| p.purpose).unwrap_or_default(),
                icon: tab.and_then(|p| p.icon.clone()),
                shell_profile: tab.and_then(|p| p.shell_profile.clone()),
                utility_created_at: tab.map(|p| p.utility_created_at).unwrap_or_default(),
                created_at_ms: tab.map(|p| p.created_at_ms).unwrap_or_default(),
                close_restore: tab.and_then(|p| {
                    p.close_restore.clone().map(|mut state| {
                        state.paired_planner_tab_id = p.pending_paired_planner_tab_id.clone();
                        state
                    })
                }),
                tab_id: tab_id.to_string(),
                cwd: tab.and_then(|p| normalized_snapshot_cwd(p.cwd.as_deref())),
                title: tab.map(|p| p.title.clone()),
                description: tab.and_then(|p| p.description.clone()),
                title_level: tab.map(|p| format!("{:?}", p.title_level)),
                agent_type: tab.and_then(|p| p.agent_type.clone()),
                agent_type_locked: tab.map(|p| p.agent_type_locked).unwrap_or(false),
                agent_session_id: tab.and_then(|p| p.agent_session_id.clone()),
                agent_identity: tab.map(|p| AgentIdentitySnapshot {
                    context_reading: p.saved_context_reading(),
                    description_origin: p.description_origin,
                    agent_runtime_state: p.agent_runtime_state.clone().map(|mut state| {
                        if let Some(fields) = state.as_object_mut() {
                            fields.remove("backgroundProcesses");
                            fields.remove("compaction");
                        }
                        state
                    }),
                    agent_runtime_config: p.agent_runtime_config.clone(),
                    agent_runtime_questions: p.agent_runtime_questions.clone(),
                    provisioned_cwd: normalized_snapshot_cwd(p.provisioned_cwd.as_deref()),
                    session_binding_nonce: p.session_binding_nonce.clone(),
                    reported_session_binding_nonce: p.reported_session_binding_nonce.clone(),
                    agent_state: p.agent_state.as_ref().map(|state| state.durable()),
                    turn_resume: p.turn_resume.clone(),
                    boot_stage: p.boot_stage,
                    boot_failure_reason: p
                        .boot_stage
                        .filter(|stage| stage.carries_reason())
                        .and_then(|_| p.boot_failure_reason.clone()),
                    reasoning_effort: p.reasoning_effort_identity.clone(),
                    restorable_launch: p.restorable_launch.clone(),
                    context_epochs: p.context_epoch_archives.clone(),
                    prior_session_bindings: p.prior_session_binding_nonces.clone(),
                    task_binding: p.task_binding.clone(),
                    roleless_tracked: p.roleless_tracked,
                    managed: p.managed.clone(),
                    role_label: p.role_label.clone(),
                    lifecycle_epoch: p.lifecycle_epoch,
                    lifecycle_operation_id: p.lifecycle_operation_id.clone(),
                }),
                role: tab.and_then(|p| p.role.map(|r| format!("{:?}", r))),
                role_profile: tab.and_then(|p| p.role_profile.clone()),
                team_id: tab.and_then(|p| p.team_id.clone()),
                parent_tab_id: tab.and_then(|p| p.parent_tab_id.clone()),
                spawned_by_tab_id: tab.and_then(|p| p.spawned_by_tab_id.clone()),
                neighbor_authority: tab.and_then(|p| p.neighbor_authority.clone()),
                report_target_tab_id: tab.and_then(|p| p.report_target_tab_id.clone()),
                report_target_mesh_peer: tab.and_then(|p| p.report_target_mesh_peer.clone()),
                ownership: tab.and_then(|p| p.ownership.clone()),
                remote_origin_peer_id: tab.and_then(|p| p.remote_origin_peer_id.clone()),
                can_spawn: tab.map(|p| p.can_spawn).unwrap_or(false),
                depth: tab.map(|p| p.depth).unwrap_or(0),
                chat_view: tab.map(|p| p.chat_view),
                auto_approve: tab.map(|p| p.auto_approve).unwrap_or(false),
                permission_auto_confirm: tab.is_some_and(|p| p.permission_auto_confirm),
                audience: tab.map(|p| p.audience).unwrap_or(TabAudience::Automation),
                agent_session_model: tab.and_then(|p| p.agent_session_model.clone()),
                agent_planned_model: tab.and_then(|p| p.agent_planned_model.clone()),
                agent_requested_model: tab.and_then(|p| p.agent_requested_model.clone()),
                agent_provider_resolved_model: tab
                    .and_then(|p| p.agent_provider_resolved_model.clone()),
                model_fallback: tab.and_then(|p| p.model_fallback.clone()),
                model_identity_mismatch: tab.and_then(|p| p.model_identity_mismatch.clone()),
                chatbackend_plugin_id,
                chatbackend_session_id,
                surface: tab.and_then(|p| p.surface().cloned()),
                watcher: tab.and_then(|p| p.watcher.clone()),
                pending_delivery: tab.and_then(|p| p.pending_delivery.clone()),
            }
        }

        let live_workspaces = self.live_workspace_tabs();
        let mut included_ids: HashSet<String> = live_workspaces
            .iter()
            .flat_map(|ws| ws.tabs.iter())
            .filter(|tab_id| {
                !self
                    .tabs
                    .get(*tab_id)
                    .map(|tab| tab.hidden || tab.skip_snapshot)
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        loop {
            let current = included_ids.clone();
            included_ids.retain(|tab_id| {
                let Some(tab) = self.tabs.get(tab_id) else {
                    return true;
                };
                if !tab.closes_with_owner() {
                    return true;
                }
                tab.parent_tab_id
                    .as_deref()
                    .is_none_or(|owner| owner != tab_id.as_str() && current.contains(owner))
            });
            if included_ids.len() == current.len() {
                break;
            }
        }

        let workspaces = live_workspaces
            .iter()
            .map(|ws| {
                let tabs: Vec<TabSnapshot> = ws
                    .tabs
                    .iter()
                    .filter(|tab_id| included_ids.contains(*tab_id))
                    .map(|tab_id| TabSnapshot {
                        last_opened_at_ms: self
                            .tabs
                            .get(tab_id)
                            .and_then(|tab| tab.last_opened_at_ms),
                        last_active_at_ms: self
                            .tabs
                            .get(tab_id)
                            .and_then(|tab| tab.last_active_at_ms),
                        id: tab_id.clone(),
                        title: self.display_label_for_tab(tab_id),
                        description: self
                            .tabs
                            .get(tab_id)
                            .and_then(|tab| tab.description.clone()),
                        split_tree: tab_to_leaf_snapshot(tab_id, &self.tabs),
                        sort_order: self.tabs.get(tab_id).map(|tab| tab.sort_order).unwrap_or(0),
                    })
                    .collect();
                let active_tab_id = ws
                    .active_tab_id
                    .as_ref()
                    .filter(|active| tabs.iter().any(|tab| &tab.id == *active))
                    .cloned()
                    .or_else(|| tabs.first().map(|tab| tab.id.clone()));
                WorkspaceSnapshot {
                    task_keys: ws.task_keys.clone(),
                    id: ws.id.clone(),
                    name: ws.name.clone(),
                    active_tab_id,
                    cwd: normalized_snapshot_cwd(ws.cwd.as_deref()),
                    provisioned_cwd: normalized_snapshot_cwd(ws.provisioned_cwd.as_deref()),
                    protected: ws.protected,
                    created_at_ms: ws.created_at_ms,
                    sort_order: ws.sort_order,
                    tabs,
                }
            })
            .collect();

        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        SessionSnapshot {
            version: codeterm_build_info::version().to_string(),
            timestamp,
            workspaces,
            active_workspace_id: self.active_workspace_id.clone(),
            teams: self.list_teams(),
        }
    }

    /// Restore state from a session snapshot. Creates workspaces/tabs/tabs
    /// without PTYs — frontend will spawn PTYs when tabs become visible.
    /// Old snapshots that recorded a multi-tab split tree collapse to the
    /// first leaf; the rest is dropped with a log line since split layouts
    /// are no longer supported.
    pub fn from_session_snapshot(snapshot: &crate::session::store::SessionSnapshot) -> Self {
        use crate::session::store::*;

        let teams: HashMap<String, codeterm_types::team::Team> = snapshot
            .teams
            .iter()
            .map(|t| (t.id.clone(), t.clone()))
            .collect();

        let mut tabs = HashMap::new();
        let workspaces: Vec<Workspace> = snapshot.workspaces.iter().map(|ws| {
            Workspace {
                locked: false,
                task_keys: ws.task_keys.clone(),
                id: ws.id.clone(),
                name: ws.name.clone(),
                active_tab_id: ws.active_tab_id.clone(),
                tabs: ws.tabs.iter().filter_map(|tab| {
                    let leaf = first_leaf(&tab.split_tree)?;
                    let tab_id = install_leaf(leaf, &tab.title, &mut tabs)?;
                    tabs.get_mut(&tab_id)?.last_active_at_ms = tab.last_active_at_ms;
                    tabs.get_mut(&tab_id)?.last_opened_at_ms = tab.last_opened_at_ms;
                    if matches!(&tab.split_tree, SplitNodeSnapshot::Split { .. }) {
                        log::warn!(
                            "[restore] tab {} had a multi-tab split — kept the first leaf, dropped the rest",
                            tab.id,
                        );
                    }
                    if let Some(restored_tab) = tabs.get_mut(&tab_id) {
                        restored_tab.sort_order = tab.sort_order;
                        if restored_tab.description.is_none() {
                            restored_tab.description = tab.description.clone();
                        }
                    }
                    Some(tab_id)
                }).collect(),
                cwd: normalized_snapshot_cwd(ws.cwd.as_deref()),
                cwd_missing: false,
                provisioned_cwd: normalized_snapshot_cwd(ws.provisioned_cwd.as_deref()),
                protected: ws.protected,
                created_at_ms: ws.created_at_ms,
                sort_order: ws.sort_order,
            }
        }).collect();

        let mut state = MultiplexerState {
            workspaces,
            tabs,
            active_workspace_id: snapshot.active_workspace_id.clone(),
            focused_tab_id: None,
            pty_to_tab: HashMap::new(),
            tab_aliases: HashMap::new(),
            teams,
            team_order: snapshot.teams.iter().map(|team| team.id.clone()).collect(),
            generation: std::sync::atomic::AtomicU64::new(0),
            // startup), not the session snapshot.
            closed_store: super::ClosedTabsStore::in_memory(),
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
        let _ = state.prune_orphaned_surfaces();
        state.backfill_creation_order();
        state
    }

    /// Additive desk recovery from a saved snapshot: recreate workspaces/tabs
    /// missing from the live state, never mutating or removing what exists.
    /// Original ids are kept so parent links, task bindings, and pads reattach.
    pub fn merge_session_snapshot(
        &mut self,
        snapshot: &crate::session::store::SessionSnapshot,
    ) -> SnapshotMergeReport {
        use crate::session::store::SplitNodeSnapshot;

        let mut report = SnapshotMergeReport::default();
        let mut merged_tab_ids: Vec<String> = Vec::new();
        for ws_snap in &snapshot.workspaces {
            let workspace_cwd = normalized_snapshot_cwd(ws_snap.cwd.as_deref());
            let mut added_tab_ids: Vec<String> = Vec::new();
            for tab_snap in &ws_snap.tabs {
                let Some(leaf) = first_leaf(&tab_snap.split_tree) else {
                    continue;
                };
                let SplitNodeSnapshot::Leaf { tab_id, .. } = leaf else {
                    continue;
                };
                if self.tabs.contains_key(tab_id) {
                    report.tabs_already_present += 1;
                    continue;
                }
                let Some(new_id) = install_leaf(leaf, &tab_snap.title, &mut self.tabs) else {
                    continue;
                };
                if let Some(tab) = self.tabs.get_mut(&new_id) {
                    tab.last_active_at_ms = tab_snap.last_active_at_ms;
                    tab.last_opened_at_ms = tab_snap.last_opened_at_ms;
                }
                if let Some(tab) = self.tabs.get_mut(&new_id) {
                    tab.sort_order = tab_snap.sort_order;
                    if tab.description.is_none() {
                        tab.description = tab_snap.description.clone();
                    }
                }
                added_tab_ids.push(new_id);
                report.tabs_added += 1;
            }
            merged_tab_ids.extend(added_tab_ids.iter().cloned());

            // Land in the original workspace when it survived; else match by
            // path (like closed-group reopen) before recreating it.
            let target = self
                .workspaces
                .iter()
                .position(|ws| ws.id == ws_snap.id)
                .or_else(|| {
                    workspace_cwd.as_deref().and_then(|cwd| {
                        self.workspaces.iter().position(|ws| {
                            ws.cwd
                                .as_deref()
                                .is_some_and(|existing| codeterm_paths::paths_equal(existing, cwd))
                        })
                    })
                });
            match target {
                Some(index) => {
                    let ws = &mut self.workspaces[index];
                    for id in added_tab_ids {
                        if !ws.tabs.contains(&id) {
                            ws.tabs.push(id);
                        }
                    }
                }
                None => {
                    let active_tab_id = ws_snap
                        .active_tab_id
                        .clone()
                        .filter(|active| added_tab_ids.contains(active))
                        .or_else(|| added_tab_ids.first().cloned());
                    self.workspaces.push(Workspace {
                        locked: false,
                        task_keys: ws_snap.task_keys.clone(),
                        id: ws_snap.id.clone(),
                        name: ws_snap.name.clone(),
                        tabs: added_tab_ids,
                        active_tab_id,
                        cwd: workspace_cwd,
                        cwd_missing: false,
                        provisioned_cwd: normalized_snapshot_cwd(
                            ws_snap.provisioned_cwd.as_deref(),
                        ),
                        // Restored authority is never inferred from a file.
                        protected: false,
                        created_at_ms: ws_snap.created_at_ms,
                        sort_order: ws_snap.sort_order,
                    });
                    report.workspaces_added += 1;
                }
            }
        }

        // Drop merged owner-bound surfaces whose owner neither survived nor restored;
        // non-surface tabs only drop the dangling hierarchy edge.
        loop {
            let orphaned_surfaces: Vec<String> = merged_tab_ids
                .iter()
                .filter(|tab_id| {
                    self.tabs.get(*tab_id).is_some_and(|tab| {
                        tab.closes_with_owner()
                            && tab.parent_tab_id.as_deref().is_some_and(|owner| {
                                owner == tab_id.as_str() || !self.tabs.contains_key(owner)
                            })
                    })
                })
                .cloned()
                .collect();
            if orphaned_surfaces.is_empty() {
                break;
            }
            for surface_id in orphaned_surfaces {
                let _ = self.force_remove_surface_tab(&surface_id);
                report.tabs_added = report.tabs_added.saturating_sub(1);
            }
        }
        for tab_id in &merged_tab_ids {
            let parent_alive = self
                .tabs
                .get(tab_id)
                .and_then(|tab| tab.parent_tab_id.clone())
                .map(|parent| self.tabs.contains_key(&parent));
            if parent_alive == Some(false) {
                if let Some(tab) = self.tabs.get_mut(tab_id) {
                    tab.parent_tab_id = None;
                }
            }
        }
        self.backfill_creation_order();
        report
    }
}

/// What `merge_session_snapshot` changed; nothing is ever removed.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct SnapshotMergeReport {
    pub workspaces_added: usize,
    pub tabs_added: usize,
    pub tabs_already_present: usize,
}

/// Every surface restore policy re-renders the view today, so the backing restores as persisted.
fn restored_leaf_backing(
    chatbackend_plugin_id: Option<&str>,
    chatbackend_session_id: Option<&str>,
    surface: Option<&crate::multiplexer::types::SurfaceBacking>,
) -> TabBacking {
    if let Some(surface) = surface {
        return TabBacking::Surface(surface.clone());
    }
    match (chatbackend_plugin_id, chatbackend_session_id) {
        (Some(plugin_id), Some(session_id)) => TabBacking::ChatBackend {
            plugin_id: plugin_id.to_string(),
            session_id: session_id.to_string(),
        },
        _ => TabBacking::default(),
    }
}

/// Walk an old SplitNodeSnapshot looking for the first Leaf. Anything
/// past the first leaf in a Split branch is discarded — those tabs
/// will come back as a single-tab after restore.
fn first_leaf(
    node: &crate::session::store::SplitNodeSnapshot,
) -> Option<&crate::session::store::SplitNodeSnapshot> {
    use crate::session::store::SplitNodeSnapshot;
    match node {
        SplitNodeSnapshot::Leaf { .. } => Some(node),
        SplitNodeSnapshot::Split { children, .. } => children.iter().find_map(first_leaf),
    }
}

fn install_leaf(
    leaf: &crate::session::store::SplitNodeSnapshot,
    legacy_tab_title: &str,
    tabs: &mut HashMap<String, Tab>,
) -> Option<String> {
    use crate::session::store::*;
    let SplitNodeSnapshot::Leaf {
        purpose,
        icon,
        utility_created_at,
        created_at_ms,
        close_restore,
        shell_profile,
        tab_id,
        cwd,
        title,
        description,
        title_level,
        agent_type,
        agent_type_locked,
        agent_session_id,
        agent_identity,
        role,
        role_profile,
        team_id,
        parent_tab_id,
        spawned_by_tab_id,
        neighbor_authority,
        report_target_tab_id,
        report_target_mesh_peer,
        ownership,
        remote_origin_peer_id,
        can_spawn,
        depth,
        chat_view,
        auto_approve: _,
        permission_auto_confirm,
        audience,
        agent_session_model,
        agent_planned_model,
        agent_requested_model,
        agent_provider_resolved_model,
        model_fallback,
        model_identity_mismatch,
        chatbackend_plugin_id,
        chatbackend_session_id,
        surface,
        watcher,
        pending_delivery,
    } = leaf
    else {
        return None;
    };
    let healed = agent_identity.as_ref().map(shutdown_failure::heal);
    let agent_identity = &healed;

    let restored_backing = restored_leaf_backing(
        chatbackend_plugin_id.as_deref(),
        chatbackend_session_id.as_deref(),
        surface.as_ref(),
    );

    // Literal legacy migration: `Orchestrator`/`Conductor` rows carried
    // no profile, so their anchoring kind is re-materialized here.
    let restored_role =
        codeterm_types::agent::restore_role(role.as_deref(), role_profile.as_deref());
    let parsed_role = restored_role.as_ref().map(|restored| restored.role);
    let restored_role_profile = restored_role
        .as_ref()
        .and_then(|restored| restored.role_profile.clone());
    let raw_title = title.as_deref().unwrap_or("Terminal");
    let legacy_title = legacy_tab_title.trim();
    let has_agent_type =
        agent_type.is_some() || derive_agent_type_from_title(Some(raw_title)).is_some();
    let restored_title =
        if should_seed_from_legacy_tab_title(raw_title, legacy_title, has_agent_type) {
            legacy_title.to_string()
        } else {
            raw_title.to_string()
        };
    let restored_level = match title_level.as_deref() {
        Some("User") => TitleLevel::User,
        Some("Agent") => TitleLevel::Agent,
        Some("Auto") => TitleLevel::Auto,
        Some("Default") => TitleLevel::Default,
        _ => {
            if role.is_some() {
                TitleLevel::User
            } else {
                TitleLevel::Default
            }
        }
    };
    let restored_session_id = agent_session_id.as_ref().and_then(|sid| {
        if tabs
            .values()
            .any(|p| p.agent_session_id.as_deref() == Some(sid.as_str()))
        {
            None
        } else {
            Some(sid.clone())
        }
    });
    let failed_launch = agent_identity.as_ref().is_some_and(|identity| {
        identity.boot_stage == Some(codeterm_types::pty::BootStage::SpawnFailed)
    });
    let restored_identity = if failed_launch {
        agent_identity.as_ref()
    } else {
        restored_session_id.as_ref().and(agent_identity.as_ref())
    };
    let restorable_launch = agent_identity
        .as_ref()
        .map(|identity| identity.restorable_launch.clone())
        .unwrap_or_default();
    let reasoning_effort_identity = restorable_launch.restored_reasoning_effort_identity(
        restored_identity
            .map(|identity| identity.reasoning_effort.clone())
            .unwrap_or_default(),
    );
    // Provider identity is committed state, never read off a title.
    let restored_agent_type = agent_type.clone();
    let scrollback_seed_pending = restored_agent_type.is_none()
        && !failed_launch
        && matches!(&restored_backing, TabBacking::Pty)
        && ownership.is_none();
    let restored_boot_stage = if failed_launch {
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    } else {
        restored_agent_type
            .as_ref()
            .map(|_| match &restored_backing {
                TabBacking::ChatBackend { .. } => codeterm_types::pty::BootStage::AgentLaunching,
                _ => codeterm_types::pty::BootStage::PtyStarting,
            })
    };
    let restored_locked = *agent_type_locked || restored_agent_type.is_some();
    tabs.insert(
        tab_id.clone(),
        Tab {
            locked: false,
            id: tab_id.clone(),
            sort_order: 0,
            pty_id: None,
            backing: restored_backing,
            tab_type: TabType::Terminal,
            purpose: *purpose,
            icon: icon.clone(),
            shell_profile: shell_profile.clone(),
            utility_created_at: *utility_created_at,
            created_at_ms: *created_at_ms,
            close_restore: close_restore.clone(),
            utility_command_pending: false,
            shell_command_state: Default::default(),
            pending_delivery: pending_delivery.clone(),
            title: restored_title,
            description: description.clone(),
            description_origin: agent_identity
                .as_ref()
                .map(|identity| identity.description_origin)
                .unwrap_or_default(),
            cwd: normalized_snapshot_cwd(cwd.as_deref()),
            provisioned_cwd: agent_identity
                .as_ref()
                .and_then(|identity| normalized_snapshot_cwd(identity.provisioned_cwd.as_deref())),
            url: None,
            agent_type: restored_agent_type,
            agent_type_locked: restored_locked,
            agent_session_id: restored_session_id,
            agent_session_name: None,
            context: None,
            provider_signals: Default::default(),
            fork_source_session_id: None,
            agent_session_model: agent_session_model.clone(),
            agent_session_model_identity: None,
            pending_model_switch_observation: None,
            pending_model_selection: None,
            agent_planned_model: agent_planned_model.clone(),
            agent_requested_model: agent_requested_model.clone(),

            agent_runtime_state: agent_identity.as_ref().and_then(|identity| {
                runtime_state::restored_runtime_state(identity, agent_type.as_deref())
            }),
            agent_runtime_config: agent_identity
                .as_ref()
                .and_then(|identity| identity.agent_runtime_config.clone()),
            agent_runtime_questions: agent_identity
                .as_ref()
                .and_then(|identity| identity.agent_runtime_questions.clone()),
            structured_runtime_mode: restorable_launch.structured_runtime_mode.clone(),
            agent_provider_resolved_model: agent_provider_resolved_model.clone(),
            model_fallback: model_fallback.clone(),
            model_identity_mismatch: model_identity_mismatch.clone(),
            reasoning_effort_identity,
            restorable_launch,
            context_epoch_archives: restored_identity
                .map(|identity| identity.context_epochs.clone())
                .unwrap_or_default(),
            session_binding_nonce: restored_identity
                .and_then(|identity| identity.session_binding_nonce.clone()),
            reported_session_binding_nonce: restored_identity
                .and_then(|identity| identity.reported_session_binding_nonce.clone()),
            // Lineage is recovery evidence, not a session claim, so an unclaimed restore keeps it.
            prior_session_binding_nonces: agent_identity
                .as_ref()
                .map(|identity| identity.prior_session_bindings.clone())
                .unwrap_or_default(),
            shell_integration_nonce: None,
            lifecycle_epoch: restored_identity.and_then(|identity| identity.lifecycle_epoch),
            lifecycle_operation_id: restored_identity
                .and_then(|identity| identity.lifecycle_operation_id.clone()),
            task_binding: restored_identity.and_then(|identity| identity.task_binding.clone()),
            taskless_authorized_gates: Vec::new(),
            taskless_authorized_review_tasks: Vec::new(),
            managed: agent_identity
                .as_ref()
                .and_then(|identity| identity.managed.clone()),
            roleless_tracked: restored_identity
                .map(|identity| identity.roleless_tracked)
                .unwrap_or(false),
            role: parsed_role,
            role_profile: restored_role_profile,
            role_label: agent_identity
                .as_ref()
                .and_then(|identity| identity.role_label.clone()),
            team_id: team_id.clone(),
            watcher: watcher.clone(),
            parent_tab_id: parent_tab_id.clone(),
            pending_paired_planner_tab_id: close_restore
                .as_ref()
                .and_then(|state| state.paired_planner_tab_id.clone()),
            can_spawn: if codeterm_types::agent::is_legacy_cartographer_worker_binding(
                role.as_deref(),
                role_profile.as_deref(),
            ) {
                false
            } else {
                *can_spawn
            },
            depth: *depth,
            // spawner / report target instead of hardcoding None.
            report_target_tab_id: report_target_tab_id.clone(),
            report_target_mesh_peer: report_target_mesh_peer.clone(),
            spawned_by_tab_id: spawned_by_tab_id.clone(),
            neighbor_authority: neighbor_authority.clone(),
            ownership: ownership.clone(),
            remote_origin_peer_id: remote_origin_peer_id
                .clone()
                .or_else(|| ownership.as_ref().map(|owner| owner.peer_id.clone())),
            title_level: restored_level,
            chat_view: chat_view.unwrap_or(false),
            pending_prompt: None,
            pending_prompt_kind: None,
            pending_prompt_text_entry: false,
            pending_prompt_link: None,
            agent_state: None,
            turn_resume: agent_identity
                .as_ref()
                .and_then(|identity| identity.turn_resume.clone()),
            auto_approve: false,
            permission_auto_confirm: *permission_auto_confirm,
            permission_auto_confirmations: Vec::new(),
            protected: false,
            connected_services: vec![],
            agent_set_at: None,
            exit_suspected_at: None,
            lost_turn: None,
            agent_booting: false,
            hidden: false,
            audience: *audience,
            skip_snapshot: false,
            show_in_tabbar: true,
            worker_id: None,
            frozen: failed_launch,
            has_checklist: false,
            focus_requested: false,
            slept_at_ms: None,
            sleep_reason: None,
            last_active_at_ms: None,
            last_opened_at_ms: None,
            restored_from_snapshot: true,
            scrollback_seed_pending,
            pending_scrollback_tail: None,
            pending_greeting: None,
            boot_stage: restored_boot_stage,
            boot_failure_reason: agent_identity
                .as_ref()
                .filter(|_| failed_launch)
                .and_then(|identity| identity.boot_failure_reason.clone()),
            provisional_launch: None,
            input_launch_nonce: None,
        },
    );
    if let Some(tab) = tabs.get_mut(tab_id) {
        tab.restore_context_reading(
            agent_identity
                .as_ref()
                .and_then(|identity| identity.context_reading.clone()),
        );
    }
    if failed_launch {
        if let Some(tab) = tabs
            .get_mut(tab_id)
            .filter(|tab| tab.reported_session_binding_nonce.is_some())
        {
            tab.remember_superseded_binding_nonce();
            tab.session_binding_nonce = None;
        }
    }
    Some(tab_id.clone())
}

#[cfg(test)]
mod tests;
