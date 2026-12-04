//! Unified command dispatch: one `Command` variant per operation, one `dispatch()`
//! entry point. REST, Socket, Tauri IPC, and CLI adapters deserialize into Command
//! and call dispatch — no duplicated glue per transport.

use serde::{Deserialize, Serialize};

/// Abstraction over the app-side context that dispatch commands execute against.
/// Defined group-side; implemented app-side (ServiceContext).
pub trait CommandPort: Send + Sync {
    fn mark_user_activity(&self);
    fn ensure_storage_available(&self) -> Result<(), String> {
        Ok(())
    }
    fn lifecycle_journal(&self) -> crate::session::lifecycle::JournalLoad;
    fn utility_deadline(&self, _tab_id: &str) -> Option<serde_json::Value> {
        None
    }
    fn tab_processes(&self, _tab_id: &str) -> Option<serde_json::Value> {
        None
    }
    fn mux_snapshot(&self) -> crate::multiplexer::state::MultiplexerSnapshot;
    fn surface_tab_status(
        &self,
        _tab: &crate::multiplexer::types::Tab,
    ) -> Option<(&'static str, Option<String>)> {
        None
    }
    /// The status-bearing snapshot, waiting for the state locks no later than
    /// `deadline`. `None` means a writer held them past the deadline.
    fn mux_snapshot_until(
        &self,
        deadline: std::time::Instant,
    ) -> Option<crate::multiplexer::state::MultiplexerSnapshot>;
    fn send_text(&self, tab_id: &str, text: &str) -> Result<(), String>;
    fn read_tab_output(
        &self,
        tab_id: &str,
        offset: Option<usize>,
        max_bytes: Option<usize>,
        strip_ansi: bool,
        full: bool,
    ) -> Result<serde_json::Value, String>;
    fn read_tab_screen(&self, tab_id: &str, formatted: bool) -> Result<serde_json::Value, String>;
    /// Returns warnings the caller must surface (e.g. in-progress work lost).
    fn close_tab_guarded(
        &self,
        caller: Option<&str>,
        tab_id: &str,
        force: bool,
    ) -> Result<Vec<String>, String>;
    fn focus_tab(&self, tab_id: &str) -> Result<(), String>;
    fn rename_tab(&self, tab_id: &str, title: &str) -> Result<(), String>;
    fn set_tab_description(&self, tab_id: &str, desc: &str) -> Result<(), String>;
    fn create_workspace(
        &self,
        name: String,
        cwd: Option<String>,
        activate: bool,
    ) -> Result<crate::multiplexer::state::WorkspaceInfo, String>;
    fn create_provisioned_workspace(
        &self,
        name: String,
        activate: bool,
    ) -> Result<crate::multiplexer::state::WorkspaceInfo, String>;
    fn rename_workspace(&self, ws_id: &str, name: &str) -> Result<(), String>;
    fn set_workspace_cwd(&self, _ws_id: &str, _cwd: &str) -> Result<serde_json::Value, String> {
        Err("Workspace relocation is unavailable".into())
    }
    fn close_workspace_guarded(
        &self,
        caller: Option<&str>,
        ws_id: &str,
        force: bool,
    ) -> Result<(), String>;
    fn list_workspaces(&self) -> Result<Vec<crate::multiplexer::state::WorkspaceInfo>, String>;
    fn list_recently_closed(&self, ws_id: &str) -> Vec<crate::multiplexer::types::ClosedTab>;
    fn reopen_closed_tab(&self, ws_id: &str, index: Option<usize>) -> Result<String, String>;
    fn reopen_closed_group(&self, group_id: &str) -> Result<(String, String), String>;
    fn resize_tab(&self, tab_id: &str, cols: u16, rows: u16) -> Result<(), String>;
    fn kill_tab_pty(&self, tab_id: &str) -> Result<(), String>;
    fn list_agent_providers(&self) -> Vec<serde_json::Value>;
}

/// Unified command enum — every operation CodeTerm supports.
/// Start with 5 operations, migrate the rest incrementally.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum Command {
    ShellProfiles {
        refresh: bool,
    },
    /// Health check / system identify
    Health,

    /// List all tabs with metadata
    TabList,

    /// List compact tab summaries scoped to one workspace or all workspaces.
    TabSummary {
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        caller_tab_id: Option<String>,
        #[serde(default)]
        focused_workspace: bool,
        #[serde(default)]
        agents_only: bool,
    },

    /// Inspect selected tabs with the full tab payload.
    TabInspect {
        tab_ids: Vec<String>,
        #[serde(default)]
        lifecycle: bool,
    },

    /// Send text to a tab's PTY
    SendText {
        tab_id: String,
        text: String,
    },

    /// Get tab output (terminal buffer)
    GetOutput {
        tab_id: String,
        #[serde(default)]
        offset: Option<usize>,
        #[serde(default)]
        max_bytes: Option<usize>,
        #[serde(default)]
        strip_ansi: bool,
        #[serde(default)]
        full: bool,
    },

    /// Get visible tab text (VT100-parsed terminal screen).
    /// When `formatted` is true, the string contains ANSI escape codes
    /// preserving colors, cursor position, and cursor visibility — used
    /// for full state restore on tab remount. Default returns plain text.
    GetText {
        tab_id: String,
        #[serde(default)]
        formatted: bool,
    },

    /// Close a tab and kill its PTY. `caller_tab_id` is the tab making the
    /// request (CODETERM_TAB_ID), used to refuse coordinator self-close.
    /// `force` lets an agent caller close a Worker that holds in-progress work.
    TabClose {
        tab_id: String,
        #[serde(default)]
        caller_tab_id: Option<String>,
        #[serde(default)]
        force: bool,
    },

    /// Ask to show a tab: it is highlighted for the owner; no client moves.
    TabFocus {
        tab_id: String,
    },

    /// Rename a tab's title (pinned until the user clears it).
    TabRename {
        tab_id: String,
        title: String,
    },

    /// Set or clear a tab's short description.
    TabDescribe {
        tab_id: String,
        description: String,
    },

    /// List all registered agent providers as `ProviderDescriptor`s.
    /// First dispatch command for the plugin self-presentation system (Chunk B.3).
    ListAgentProviders,

    /// Create a workspace, optionally with a starting cwd inherited by spawned agents.
    /// `provision` makes the daemon create a fresh directory instead and excludes `cwd`.
    WorkspaceCreate {
        name: String,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        activate: Option<bool>,
        #[serde(default)]
        provision: bool,
    },

    /// Rename an existing workspace.
    WorkspaceSetCwd {
        workspace_id: String,
        cwd: String,
    },
    WorkspaceRename {
        workspace_id: String,
        name: String,
    },

    /// Close a workspace and kill all of its PTYs. `caller_tab_id` refuses a
    /// coordinator closing the workspace it runs in; `force` acknowledges any agent tabs.
    WorkspaceClose {
        workspace_id: String,
        #[serde(default)]
        caller_tab_id: Option<String>,
        #[serde(default)]
        force: bool,
    },

    /// List all workspaces with their metadata.
    WorkspaceList,

    /// List a workspace's recently-closed tabs (newest first).
    WorkspaceRecentlyClosed {
        workspace_id: String,
    },

    /// Reopen a recently-closed tab (browser-style). `index` selects the ring
    /// entry (newest = 0, default).
    WorkspaceReopenClosedTab {
        workspace_id: String,
        #[serde(default)]
        index: Option<usize>,
    },

    /// Reopen a whole closed group (single / cascade subtree / workspace) by id.
    WorkspaceReopenClosedGroup {
        group_id: String,
    },

    /// Resize the PTY backing a tab.
    PtyResize {
        tab_id: String,
        cols: u16,
        rows: u16,
    },

    /// Kill the PTY process for a tab without removing the tab from the mux.
    /// Compare to `TabClose`, which both stops the process and drops the tab.
    PtyKill {
        tab_id: String,
    },
}

/// Unified result type for all commands.
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum CommandResult {
    Json(serde_json::Value),
}

impl CommandResult {
    pub fn into_json(self) -> serde_json::Value {
        match self {
            CommandResult::Json(v) => v,
        }
    }
}

/// Offloads a blocking dispatch call off the async runtime.
pub async fn dispatch_blocking(
    cmd: Command,
    ctx: std::sync::Arc<dyn CommandPort>,
) -> Result<CommandResult, String> {
    tokio::task::spawn_blocking(move || dispatch(&cmd, ctx.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Returned only when a state writer held the snapshot locks past
/// [`TAB_SUMMARY_LOCK_DEADLINE`]; other readers never cause it.
pub const TAB_SUMMARY_BUSY_ERROR: &str =
    "tab summary unavailable while tab state is initializing or changing";

/// Failure deadline for a read-only tab summary waiting on the state locks.
pub const TAB_SUMMARY_LOCK_DEADLINE: std::time::Duration = std::time::Duration::from_secs(5);

pub const WORKSPACE_PROVISION_CWD_CONFLICT: &str =
    "provision creates its own directory and cannot be combined with cwd";

/// Blocking: waits on the state locks, so async callers go through
/// [`dispatch_tab_summary_blocking`].
pub fn dispatch_tab_summary_if_ready(
    cmd: &Command,
    ctx: &dyn CommandPort,
) -> Result<CommandResult, String> {
    let Command::TabSummary {
        workspace_id,
        caller_tab_id,
        focused_workspace,
        agents_only,
    } = cmd
    else {
        return dispatch(cmd, ctx);
    };

    ctx.ensure_storage_available()?;
    let snapshot = ctx
        .mux_snapshot_until(std::time::Instant::now() + TAB_SUMMARY_LOCK_DEADLINE)
        .ok_or_else(|| TAB_SUMMARY_BUSY_ERROR.to_string())?;
    let resolved_workspace = workspace_id
        .as_deref()
        .map(|selector| resolve_workspace_selector(&snapshot, selector))
        .transpose()?;
    Ok(tab_summary_result(
        ctx,
        &snapshot,
        resolved_workspace.as_deref(),
        caller_tab_id.as_deref(),
        *focused_workspace,
        *agents_only,
    ))
}

pub fn resolve_workspace_selector(
    snapshot: &crate::multiplexer::state::MultiplexerSnapshot,
    selector: &str,
) -> Result<String, String> {
    if selector.is_empty() {
        return Err("Workspace id cannot be empty".into());
    }
    if let Some(workspace) = snapshot
        .workspaces
        .iter()
        .find(|workspace| workspace.id == selector)
    {
        return Ok(workspace.id.clone());
    }
    let mut matches = snapshot
        .workspaces
        .iter()
        .filter(|workspace| workspace.id.starts_with(selector));
    let Some(workspace) = matches.next() else {
        return Err(format!("Workspace not found: {selector}"));
    };
    if matches.next().is_some() {
        return Err(format!("Ambiguous workspace id prefix: {selector}"));
    }
    Ok(workspace.id.clone())
}

/// Runs the summary's bounded lock wait off the async runtime.
pub async fn dispatch_tab_summary_blocking(
    cmd: Command,
    ctx: std::sync::Arc<dyn CommandPort>,
) -> Result<CommandResult, String> {
    tokio::task::spawn_blocking(move || dispatch_tab_summary_if_ready(&cmd, ctx.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

pub fn dispatch(cmd: &Command, ctx: &dyn CommandPort) -> Result<CommandResult, String> {
    if matches!(
        cmd,
        Command::TabList
            | Command::TabSummary { .. }
            | Command::TabInspect { .. }
            | Command::WorkspaceList
    ) {
        ctx.ensure_storage_available()?;
    }
    if is_mutating_user_command(cmd) {
        ctx.mark_user_activity();
    }
    match cmd {
        Command::ShellProfiles { refresh } => Ok(CommandResult::Json(
            serde_json::to_value(&*crate::pty::shell_profiles::catalog().load_blocking(*refresh))
                .map_err(|error| error.to_string())?,
        )),
        Command::Health => health_result(),
        Command::TabList => cmd_tab_list(ctx),
        Command::TabSummary {
            workspace_id,
            caller_tab_id,
            focused_workspace,
            agents_only,
        } => cmd_tab_summary(
            ctx,
            workspace_id.as_deref(),
            caller_tab_id.as_deref(),
            *focused_workspace,
            *agents_only,
        ),
        Command::TabInspect { tab_ids, lifecycle } => cmd_tab_inspect(ctx, tab_ids, *lifecycle),
        Command::SendText { tab_id, text } => cmd_send_text(ctx, tab_id, text),
        Command::GetOutput {
            tab_id,
            offset,
            max_bytes,
            strip_ansi,
            full,
        } => cmd_get_output(ctx, tab_id, *offset, *max_bytes, *strip_ansi, *full),
        Command::GetText { tab_id, formatted } => cmd_get_text(ctx, tab_id, *formatted),
        Command::TabClose {
            tab_id,
            caller_tab_id,
            force,
        } => cmd_tab_close(ctx, tab_id, caller_tab_id.as_deref(), *force),
        Command::TabFocus { tab_id } => cmd_tab_focus(ctx, tab_id),
        Command::TabRename { tab_id, title } => cmd_tab_rename(ctx, tab_id, title),
        Command::TabDescribe {
            tab_id,
            description,
        } => cmd_tab_describe(ctx, tab_id, description),
        Command::ListAgentProviders => cmd_list_agent_providers(ctx),
        Command::WorkspaceCreate {
            name,
            cwd,
            activate,
            provision,
        } => cmd_workspace_create(
            ctx,
            name.clone(),
            cwd.clone(),
            activate.unwrap_or(false),
            *provision,
        ),
        Command::WorkspaceSetCwd { workspace_id, cwd } => ctx
            .set_workspace_cwd(workspace_id, cwd)
            .map(CommandResult::Json),
        Command::WorkspaceRename { workspace_id, name } => {
            cmd_workspace_rename(ctx, workspace_id, name)
        }
        Command::WorkspaceClose {
            workspace_id,
            caller_tab_id,
            force,
        } => cmd_workspace_close(ctx, workspace_id, caller_tab_id.as_deref(), *force),
        Command::WorkspaceList => cmd_workspace_list(ctx),
        Command::WorkspaceRecentlyClosed { workspace_id } => {
            cmd_workspace_recently_closed(ctx, workspace_id)
        }
        Command::WorkspaceReopenClosedTab {
            workspace_id,
            index,
        } => cmd_workspace_reopen_closed_tab(ctx, workspace_id, *index),
        Command::WorkspaceReopenClosedGroup { group_id } => {
            cmd_workspace_reopen_closed_group(ctx, group_id)
        }
        Command::PtyResize { tab_id, cols, rows } => cmd_pty_resize(ctx, tab_id, *cols, *rows),
        Command::PtyKill { tab_id } => cmd_pty_kill(ctx, tab_id),
    }
}

// ── Command implementations ─────────────────────────────────────────

fn is_mutating_user_command(cmd: &Command) -> bool {
    matches!(
        cmd,
        Command::SendText { .. }
            | Command::TabClose { .. }
            | Command::TabFocus { .. }
            | Command::TabRename { .. }
            | Command::TabDescribe { .. }
            | Command::WorkspaceCreate { .. }
            | Command::WorkspaceRename { .. }
            | Command::WorkspaceSetCwd { .. }
            | Command::WorkspaceClose { .. }
            | Command::WorkspaceReopenClosedTab { .. }
            | Command::WorkspaceReopenClosedGroup { .. }
            | Command::PtyResize { .. }
            | Command::PtyKill { .. }
    )
}

pub fn health_result() -> Result<CommandResult, String> {
    Ok(CommandResult::Json(serde_json::json!({
        "status": "ok",
        "version": codeterm_build_info::version(),
        "build": codeterm_build_info::hash(),
        "name": codeterm_build_info::PRODUCT_NAME,
        "platform": std::env::consts::OS,
    })))
}

fn cmd_tab_list(ctx: &dyn CommandPort) -> Result<CommandResult, String> {
    let snapshot = ctx.mux_snapshot();
    let tabs = build_tab_list_json(&snapshot);
    Ok(CommandResult::Json(serde_json::json!(tabs)))
}

fn cmd_tab_summary(
    ctx: &dyn CommandPort,
    workspace_id: Option<&str>,
    caller_tab_id: Option<&str>,
    focused_workspace: bool,
    agents_only: bool,
) -> Result<CommandResult, String> {
    let snapshot = ctx.mux_snapshot();
    let resolved_workspace = workspace_id
        .map(|selector| resolve_workspace_selector(&snapshot, selector))
        .transpose()?;
    Ok(tab_summary_result(
        ctx,
        &snapshot,
        resolved_workspace.as_deref(),
        caller_tab_id,
        focused_workspace,
        agents_only,
    ))
}

fn tab_summary_result(
    ctx: &dyn CommandPort,
    snapshot: &crate::multiplexer::state::MultiplexerSnapshot,
    workspace_id: Option<&str>,
    caller_tab_id: Option<&str>,
    focused_workspace: bool,
    agents_only: bool,
) -> CommandResult {
    let mut rows = build_tab_summary_json(
        snapshot,
        workspace_id,
        caller_tab_id,
        focused_workspace,
        agents_only,
    );
    for row in &mut rows {
        let Some(tab) = row["id"].as_str().and_then(|id| snapshot.tabs.get(id)) else {
            continue;
        };
        if tab.surface().is_some() {
            if let Some((status, reason)) = ctx.surface_tab_status(tab) {
                row["status"] = serde_json::json!(status);
                if let Some(reason) = reason {
                    row["failure"] = serde_json::json!({ "reason": reason });
                }
            }
        }
    }
    CommandResult::Json(serde_json::json!(rows))
}

fn cmd_tab_inspect(
    ctx: &dyn CommandPort,
    tab_ids: &[String],
    lifecycle: bool,
) -> Result<CommandResult, String> {
    if tab_ids.is_empty() {
        return Err("tab.inspect requires at least one Tab id".into());
    }
    if lifecycle && tab_ids.len() != 1 {
        return Err("tab.inspect lifecycle history requires exactly one Tab id".into());
    }
    let snapshot = ctx.mux_snapshot();
    let requested: std::collections::HashSet<&str> = tab_ids.iter().map(String::as_str).collect();
    let mut tabs = build_tab_projection_json(&snapshot, true)
        .into_iter()
        .filter(|tab| {
            tab.get("id")
                .and_then(|value| value.as_str())
                .is_some_and(|id| requested.contains(id))
        })
        .collect::<Vec<_>>();
    if tabs.len() != requested.len() {
        return Err("one or more requested Tabs were not found".into());
    }
    for tab in &mut tabs {
        if let Some(id) = tab["id"].as_str().map(str::to_owned) {
            let id = id.as_str();
            if let Some(deadline) = ctx.utility_deadline(id) {
                tab["utility_deadline"] = deadline;
            }
            if let Some(processes) = ctx.tab_processes(id) {
                tab["processes"] = processes;
            }
        }
    }
    if lifecycle {
        let tab = snapshot
            .tabs
            .get(&tab_ids[0])
            .ok_or_else(|| "requested Tab was not found".to_string())?;
        tabs[0]["lifecycle"] =
            crate::session::lifecycle::inspect_tab_lifecycle(tab, &ctx.lifecycle_journal());
    }
    Ok(CommandResult::Json(serde_json::json!(tabs)))
}

/// Enrich tab JSON with tab + workspace identifiers.
pub(crate) fn build_tab_list_json(
    snapshot: &crate::multiplexer::state::MultiplexerSnapshot,
) -> Vec<serde_json::Value> {
    build_tab_projection_json(snapshot, false)
}

/// A lazily restored tab has no terminal until something wakes it; say so and
/// how, rather than leaving its restored launch stage to read as a stuck start.
pub fn asleep_projection(tab: &crate::multiplexer::types::Tab) -> serde_json::Value {
    if !tab.frozen || tab.pty_id.is_some() {
        return serde_json::Value::Null;
    }
    serde_json::json!({
        "reason": "lazy_restore",
        "wake": format!(
            "open the tab, send to it, or run `domios agent restart --tab {}`",
            tab.id
        ),
    })
}

fn build_tab_projection_json(
    snapshot: &crate::multiplexer::state::MultiplexerSnapshot,
    include_hidden: bool,
) -> Vec<serde_json::Value> {
    let mut tab_index: std::collections::HashMap<String, (String, String, String)> =
        std::collections::HashMap::new();
    for ws in &snapshot.workspaces {
        for tab_id in &ws.tabs {
            tab_index.insert(
                tab_id.clone(),
                (tab_id.clone(), ws.id.clone(), ws.name.clone()),
            );
        }
    }
    let focused_id = snapshot.focused_tab_id.as_deref();
    snapshot
        .tabs
        .values()
        .filter(|p| include_hidden || !p.hidden)
        .map(|p| {
            let mut v = serde_json::to_value(p).unwrap_or_default();
            if let Some(obj) = v.as_object_mut() {
                obj.insert(
                    "focused".into(),
                    serde_json::Value::Bool(focused_id == Some(p.id.as_str())),
                );
                if p.frozen {
                    obj.insert("asleep".into(), asleep_projection(p));
                }
                if let Some((tab_id, ws_id, ws_name)) = tab_index.get(&p.id) {
                    obj.insert("tab_id".into(), serde_json::Value::String(tab_id.clone()));
                    obj.insert(
                        "workspace_id".into(),
                        serde_json::Value::String(ws_id.clone()),
                    );
                    obj.insert(
                        "workspace_name".into(),
                        serde_json::Value::String(ws_name.clone()),
                    );
                }
            }
            v
        })
        .collect()
}

/// Build compact tab summaries using the same scope rules as REST and socket callers.
/// The one liveness observation, over the facts a multiplexer snapshot carries.
/// A tab with no PTY, or a PTY the status tracker does not track, has not been
/// observed — that is `Unobserved`, never a guess in either direction.
fn snapshot_agent_liveness(
    tab: &crate::multiplexer::types::Tab,
    tracked: Option<&codeterm_types::pty::TabStatus>,
) -> codeterm_types::pty::AgentLiveness {
    use codeterm_types::pty::{AgentBacking, AgentLiveness, LivenessEvidence, TabStatus};
    let backing = match &tab.backing {
        crate::multiplexer::types::TabBacking::ChatBackend { .. } => AgentBacking::ChatBackend {
            session_open: tab.agent_session_id.is_some(),
        },
        crate::multiplexer::types::TabBacking::Pty => AgentBacking::Pty {
            pty_live: tab
                .pty_id
                .as_ref()
                .and_then(|_| tracked.map(|status| *status != TabStatus::Dead)),
        },
        crate::multiplexer::types::TabBacking::Surface(_) => return AgentLiveness::Absent,
    };
    codeterm_types::pty::classify_agent_liveness(LivenessEvidence {
        declares_agent: tab.agent_type.is_some(),
        backing,
        boot_stage: tab.boot_stage,
        boot_in_flight: tab.agent_booting,
        provider_exit_observed: tab.exit_suspected_at.is_some(),
        pending_prompt: tab.pending_prompt.is_some(),
    })
}

pub fn build_tab_summary_json(
    snapshot: &crate::multiplexer::state::MultiplexerSnapshot,
    workspace_id: Option<&str>,
    caller_tab_id: Option<&str>,
    focused_workspace: bool,
    agents_only: bool,
) -> Vec<serde_json::Value> {
    let mut tab_index: std::collections::HashMap<&str, (&str, &str, &str)> =
        std::collections::HashMap::new();
    for workspace in &snapshot.workspaces {
        for tab_id in &workspace.tabs {
            tab_index.insert(
                tab_id.as_str(),
                (
                    tab_id.as_str(),
                    workspace.id.as_str(),
                    workspace.name.as_str(),
                ),
            );
        }
    }
    let focused_workspace_id = snapshot
        .focused_tab_id
        .as_deref()
        .and_then(|tab_id| tab_index.get(tab_id).map(|(_, id, _)| *id));
    let caller_workspace_id = if focused_workspace {
        caller_tab_id.and_then(|tab_id| tab_index.get(tab_id).map(|(_, id, _)| *id))
    } else {
        None
    };
    let selected_workspace = workspace_id
        .or(caller_workspace_id)
        .or_else(|| focused_workspace.then_some(focused_workspace_id).flatten());
    let scope_workspace_name = selected_workspace.and_then(|selected| {
        snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.id == selected)
            .map(|workspace| workspace.name.as_str())
    });
    let other_workspace_tab_count = if let Some(selected) = selected_workspace {
        snapshot
            .tabs
            .values()
            .filter(|tab| !tab.hidden)
            .filter(|tab| !agents_only || tab.agent_type.is_some())
            .filter(|tab| {
                tab_index
                    .get(tab.id.as_str())
                    .is_some_and(|(_, workspace, _)| *workspace != selected)
            })
            .count()
    } else {
        0
    };
    let scope_kind = if selected_workspace.is_some() {
        "workspace"
    } else {
        "all_workspaces"
    };
    let focused_id = snapshot.focused_tab_id.as_deref();
    snapshot
        .tabs
        .values()
        .filter(|tab| !tab.hidden)
        .filter(|tab| !agents_only || tab.agent_type.is_some())
        .filter(|tab| {
            selected_workspace.is_none_or(|selected| {
                tab_index
                    .get(tab.id.as_str())
                    .is_some_and(|(_, workspace, _)| *workspace == selected)
            })
        })
        .filter_map(|tab| {
            let (tab_id, workspace_id, workspace_name) = tab_index.get(tab.id.as_str())?;
            let backing_kind = tab.backing.kind();
            let liveness = snapshot_agent_liveness(tab, snapshot.tab_statuses.get(tab.id.as_str()));
            Some(serde_json::json!({
                "id": tab.id,
                "tab_id": tab_id,
                "title": tab.title,
                "description": tab.description,
                "purpose": tab.purpose,
                "shell_profile": tab.shell_profile,
                "icon": tab.icon,
                "shell_command_state": tab.shell_command_state,
                "workspace_id": workspace_id,
                "workspace_name": workspace_name,
                "scope": scope_kind,
                "scope_workspace_id": selected_workspace,
                "scope_workspace_name": scope_workspace_name,
                "other_workspace_tab_count": other_workspace_tab_count,
                "team_id": tab.team_id,
                "parent_tab_id": tab.parent_tab_id,
                "spawned_by_tab_id": tab.spawned_by_tab_id,
                "agent_type": tab.agent_type,
                "agent_session_id": tab.agent_session_id,
                "agent_session_model": tab.agent_session_model,
                "reasoning_effort_identity": tab.reasoning_effort_identity,
                "context_epoch": tab.context_epoch_archives.len(),
                "provider_context_session_id": tab.agent_session_id,
                // Chat transcript authority compares all three: a summary that omits
                // the nonce makes every remote projection reject its own transcript.
                "session_binding_nonce": tab.session_binding_nonce,
                "reported_session_binding_nonce": tab.reported_session_binding_nonce,
                "archived_context_epochs": tab.context_epoch_archives,
                "pty_id": tab.pty_id,
                "tab_type": tab.tab_type,
                "cwd": tab.cwd,
                "boot_stage": tab.boot_stage,
                "status": crate::multiplexer::state::tab_status_label(
                    tab,
                    snapshot.tab_statuses.get(tab.id.as_str()).copied(),
                ),
                "task_binding": tab.task_binding,
                "roleless_tracked": tab.roleless_tracked,
                "has_checklist": tab.has_checklist,
                "role": tab.role,
                "role_profile": tab.role_profile,
                "role_label": tab.role_label,
                "ownership": tab.ownership,
                "chat_view": tab.chat_view,
                "backing": tab.backing,
                "backing_kind": backing_kind,
                "pending_delivery": tab.pending_delivery,
                "agent_liveness": liveness,
                "agent_state": tab.agent_state,
                // A session model is observed at runtime and only some providers
                // report one; the requested model is still the tab's identity.
                "agent_label": codeterm_types::pty::agent_bracket_label_named(
                    tab.agent_type.as_deref(),
                    tab.agent_session_model
                        .as_deref()
                        .or(tab.agent_provider_resolved_model.as_deref()),
                    tab.declared_model_name().as_deref(),
                    liveness,
                ),
                "focused": focused_id == Some(tab.id.as_str()),
                "asleep": asleep_projection(tab),
            }))
        })
        .collect()
}

fn cmd_send_text(ctx: &dyn CommandPort, tab_id: &str, text: &str) -> Result<CommandResult, String> {
    ctx.send_text(tab_id, text)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_get_output(
    ctx: &dyn CommandPort,
    tab_id: &str,
    offset: Option<usize>,
    max_bytes: Option<usize>,
    strip_ansi: bool,
    full: bool,
) -> Result<CommandResult, String> {
    let json = ctx.read_tab_output(tab_id, offset, max_bytes, strip_ansi, full)?;
    Ok(CommandResult::Json(json))
}

fn cmd_get_text(
    ctx: &dyn CommandPort,
    tab_id: &str,
    formatted: bool,
) -> Result<CommandResult, String> {
    ctx.read_tab_screen(tab_id, formatted)
        .map(CommandResult::Json)
        .map_err(|error| {
            let asleep = ctx
                .mux_snapshot()
                .tabs
                .get(tab_id)
                .is_some_and(|tab| tab.frozen);
            if asleep {
                TAB_ASLEEP.to_string()
            } else {
                error
            }
        })
}

pub const TAB_ASLEEP: &str = "Tab is asleep: it was lazily restored and has no terminal yet. Open it, send to it, or run `domios agent restart --tab <ID>` to wake it";

fn cmd_tab_close(
    ctx: &dyn CommandPort,
    tab_id: &str,
    caller_tab_id: Option<&str>,
    force: bool,
) -> Result<CommandResult, String> {
    let warnings = ctx.close_tab_guarded(caller_tab_id, tab_id, force)?;
    let mut result = serde_json::json!({"ok": true});
    if !warnings.is_empty() {
        result["warnings"] = serde_json::json!(warnings);
    }
    Ok(CommandResult::Json(result))
}

fn cmd_tab_focus(ctx: &dyn CommandPort, tab_id: &str) -> Result<CommandResult, String> {
    ctx.focus_tab(tab_id)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_tab_rename(
    ctx: &dyn CommandPort,
    tab_id: &str,
    title: &str,
) -> Result<CommandResult, String> {
    ctx.rename_tab(tab_id, title)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_tab_describe(
    ctx: &dyn CommandPort,
    tab_id: &str,
    description: &str,
) -> Result<CommandResult, String> {
    ctx.set_tab_description(tab_id, description)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_workspace_create(
    ctx: &dyn CommandPort,
    name: String,
    cwd: Option<String>,
    activate: bool,
    provision: bool,
) -> Result<CommandResult, String> {
    let ws = if provision {
        if cwd.is_some() {
            return Err(WORKSPACE_PROVISION_CWD_CONFLICT.to_string());
        }
        ctx.create_provisioned_workspace(name, activate)?
    } else {
        ctx.create_workspace(name, cwd, activate)?
    };
    let json = serde_json::to_value(&ws).map_err(|e| format!("serialize WorkspaceInfo: {}", e))?;
    Ok(CommandResult::Json(json))
}

fn cmd_workspace_rename(
    ctx: &dyn CommandPort,
    workspace_id: &str,
    name: &str,
) -> Result<CommandResult, String> {
    ctx.rename_workspace(workspace_id, name)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_workspace_close(
    ctx: &dyn CommandPort,
    workspace_id: &str,
    caller_tab_id: Option<&str>,
    force: bool,
) -> Result<CommandResult, String> {
    ctx.close_workspace_guarded(caller_tab_id, workspace_id, force)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_workspace_list(ctx: &dyn CommandPort) -> Result<CommandResult, String> {
    let workspaces = ctx.list_workspaces()?;
    let json =
        serde_json::to_value(&workspaces).map_err(|e| format!("serialize workspaces: {}", e))?;
    Ok(CommandResult::Json(json))
}

fn cmd_workspace_recently_closed(
    ctx: &dyn CommandPort,
    workspace_id: &str,
) -> Result<CommandResult, String> {
    let closed = ctx.list_recently_closed(workspace_id);
    let json =
        serde_json::to_value(&closed).map_err(|e| format!("serialize recently_closed: {}", e))?;
    Ok(CommandResult::Json(json))
}

fn cmd_workspace_reopen_closed_tab(
    ctx: &dyn CommandPort,
    workspace_id: &str,
    index: Option<usize>,
) -> Result<CommandResult, String> {
    let tab_id = ctx.reopen_closed_tab(workspace_id, index)?;
    Ok(CommandResult::Json(serde_json::json!({
        "tab_id": tab_id,
    })))
}

fn cmd_workspace_reopen_closed_group(
    ctx: &dyn CommandPort,
    group_id: &str,
) -> Result<CommandResult, String> {
    let (workspace_id, tab_id) = ctx.reopen_closed_group(group_id)?;
    Ok(CommandResult::Json(serde_json::json!({
        "workspace_id": workspace_id,
        "tab_id": tab_id,
    })))
}

fn cmd_pty_resize(
    ctx: &dyn CommandPort,
    tab_id: &str,
    cols: u16,
    rows: u16,
) -> Result<CommandResult, String> {
    ctx.resize_tab(tab_id, cols, rows)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_pty_kill(ctx: &dyn CommandPort, tab_id: &str) -> Result<CommandResult, String> {
    ctx.kill_tab_pty(tab_id)?;
    Ok(CommandResult::Json(serde_json::json!({"ok": true})))
}

fn cmd_list_agent_providers(ctx: &dyn CommandPort) -> Result<CommandResult, String> {
    Ok(CommandResult::Json(serde_json::Value::Array(
        ctx.list_agent_providers(),
    )))
}

#[cfg(test)]
mod tests;
