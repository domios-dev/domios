//! Enforces the protected General workspace singleton invariant at the daemon
//! agent-spawn boundary.
//!
//! Only the singleton Main tab and explicitly host-authorized General occupants
//! (root Neighbors concierges, scheduled/triggered Cron runs, Settings AI
//! helpers, hidden host automation, plus non-agent utility shells and surfaces)
//! may live inside a protected General workspace. Ordinary, roleless,
//! Orchestrator, Planner, Worker, Watcher, fork, and chat-backend agent spawns
//! must target a project workspace instead.

use crate::multiplexer::state::MultiplexerState;
use crate::service::spawn::{
    params_caller_tab_id, resolve_spawn_workspace_id, spec_caller_tab_id, RuntimeOwnerLinkage,
    SpawnTabSpec, TabCommand, TabVisibility,
};
use crate::service::unattended_launch::LaunchPurpose;
use crate::service::{ServiceContext, SpawnAgentParams};

/// Typed refusal code returned when an agent spawn targets the protected
/// General workspace (by inheritance, fallback, or explicit `--workspace`).
pub const GENERAL_WORKSPACE_AGENT_REFUSED: &str = "general_workspace_agent_refused";

/// Host-proven reason an agent tab may occupy the protected General workspace.
/// External wire payloads cannot set any admitted variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeneralWorkspaceAgentAdmission {
    Forbidden,
    NeighborConcierge,
    CronRun,
    AiHelper,
    HiddenAutomation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedAgentWorkspace {
    pub(crate) id: String,
    pub(crate) cwd: Option<String>,
    pub(crate) provisioned_cwd: Option<String>,
}

fn is_root_neighbor_concierge(params: &SpawnAgentParams) -> bool {
    params
        .neighbor_authority
        .as_ref()
        .is_some_and(|authority| authority.root_tab_id.is_none())
}

pub fn general_workspace_admission_for_params(
    params: &SpawnAgentParams,
    ai_helper: bool,
) -> GeneralWorkspaceAgentAdmission {
    if ai_helper {
        return GeneralWorkspaceAgentAdmission::AiHelper;
    }
    if is_root_neighbor_concierge(params) {
        return GeneralWorkspaceAgentAdmission::NeighborConcierge;
    }
    GeneralWorkspaceAgentAdmission::Forbidden
}

pub fn general_workspace_admission_for_spec(spec: &SpawnTabSpec) -> GeneralWorkspaceAgentAdmission {
    if spec.visibility == TabVisibility::Hidden {
        return GeneralWorkspaceAgentAdmission::HiddenAutomation;
    }
    let launch = spec.chatbackend_launch.as_deref();
    if launch.is_some_and(|launch| {
        matches!(
            launch.owner_linkage,
            Some(RuntimeOwnerLinkage::CronRun { .. })
        )
    }) {
        return GeneralWorkspaceAgentAdmission::CronRun;
    }
    let purpose = match &spec.command {
        TabCommand::Agent(agent) => Some(agent.launch_purpose),
        TabCommand::ChatBackend { .. } => launch.map(|launch| launch.agent.launch_purpose),
        TabCommand::Shell => None,
    };
    match purpose {
        Some(LaunchPurpose::CronRun) => return GeneralWorkspaceAgentAdmission::CronRun,
        Some(LaunchPurpose::AiHelper) => return GeneralWorkspaceAgentAdmission::AiHelper,
        Some(LaunchPurpose::TranscriptRouter) => {
            return GeneralWorkspaceAgentAdmission::HiddenAutomation;
        }
        Some(LaunchPurpose::Agent) | None => {}
    }
    if launch.is_some_and(|launch| is_root_neighbor_concierge(&launch.params)) {
        return GeneralWorkspaceAgentAdmission::NeighborConcierge;
    }
    GeneralWorkspaceAgentAdmission::Forbidden
}

pub fn refuse_agent_spawn_in_protected_general_workspace(
    mux: &MultiplexerState,
    workspace_id: &str,
    admission: GeneralWorkspaceAgentAdmission,
    explicit_workspace: bool,
) -> Result<(), String> {
    if admission != GeneralWorkspaceAgentAdmission::Forbidden {
        return Ok(());
    }
    let Some(workspace) = mux.get_workspace(workspace_id) else {
        return Ok(());
    };
    if !workspace.protected {
        return Ok(());
    }
    let reason = if explicit_workspace {
        format!(
            "workspace '{}' ({workspace_id}) is the protected General workspace",
            workspace.name
        )
    } else {
        format!(
            "resolved target workspace '{}' ({workspace_id}) is the protected General workspace \
             (agents spawned from General do not inherit General's workspace)",
            workspace.name
        )
    };
    Err(format!(
        "{GENERAL_WORKSPACE_AGENT_REFUSED}: cannot spawn an agent into the protected General \
         workspace ({reason}). The protected General workspace hosts only the singleton General \
         agent. Pass a project `--workspace <id>` (list with `domios workspace list` or create \
         one with `domios workspace create <name> --cwd <dir>`)."
    ))
}

fn defers_workspace_to_planner_plan(params: &SpawnAgentParams) -> bool {
    let is_planner = params.role_profile.as_deref()
        == Some(codeterm_types::agent::role_kind::builtins::PLANNER)
        || params.role.as_deref().is_some_and(|role| {
            role.trim()
                .eq_ignore_ascii_case(codeterm_types::agent::role_kind::builtins::PLANNER)
        });
    is_planner
        && params.workspace_id.is_none()
        && params.parent_tab_id.is_none()
        && params
            .plan_id
            .as_deref()
            .is_some_and(|plan_id| !plan_id.trim().is_empty())
}

impl ServiceContext {
    /// Early check for REST/RPC/service callers before preflight or account reservation.
    /// Defers missing-workspace errors and plan-resolved Planner spawns to post-resolution checks.
    pub fn validate_agent_spawn_workspace(&self, params: &SpawnAgentParams) -> Result<(), String> {
        self.validate_agent_spawn_workspace_with_admission(
            params,
            general_workspace_admission_for_params(params, false),
        )
    }

    pub(crate) fn validate_agent_spawn_workspace_with_admission(
        &self,
        params: &SpawnAgentParams,
        admission: GeneralWorkspaceAgentAdmission,
    ) -> Result<(), String> {
        if defers_workspace_to_planner_plan(params) {
            return Ok(());
        }
        let mux = self.mux.read();
        let Ok(ws_id) = resolve_spawn_workspace_id(
            params.workspace_id.clone(),
            params.parent_tab_id.as_deref(),
            params_caller_tab_id(params),
            |pid| mux.find_workspace_for_tab(pid),
            mux.get_active_workspace().map(|w| w.id.clone()),
            mux.list_workspaces().first().map(|w| w.id.clone()),
        ) else {
            return Ok(());
        };
        refuse_agent_spawn_in_protected_general_workspace(
            &mux,
            &ws_id,
            admission,
            params.workspace_id.is_some(),
        )
    }

    pub(crate) fn validate_spawn_tab_workspace(&self, spec: &SpawnTabSpec) -> Result<(), String> {
        if matches!(&spec.command, TabCommand::Shell) {
            return Ok(());
        }
        let mux = self.mux.read();
        let Ok(ws_id) = resolve_spawn_workspace_id(
            spec.workspace_id.clone(),
            spec.parent_tab_id.as_deref(),
            spec_caller_tab_id(spec),
            |pid| mux.find_workspace_for_tab(pid),
            mux.get_active_workspace().map(|w| w.id.clone()),
            mux.list_workspaces().first().map(|w| w.id.clone()),
        ) else {
            return Ok(());
        };
        refuse_agent_spawn_in_protected_general_workspace(
            &mux,
            &ws_id,
            general_workspace_admission_for_spec(spec),
            spec.workspace_id.is_some(),
        )
    }

    pub(crate) fn resolve_guarded_agent_workspace_for_params(
        &self,
        params: &SpawnAgentParams,
        admission: GeneralWorkspaceAgentAdmission,
    ) -> Result<ResolvedAgentWorkspace, String> {
        let mux = self.mux.read();
        let id = resolve_spawn_workspace_id(
            params.workspace_id.clone(),
            params.parent_tab_id.as_deref(),
            params_caller_tab_id(params),
            |pid| mux.find_workspace_for_tab(pid),
            mux.get_active_workspace().map(|w| w.id.clone()),
            mux.list_workspaces().first().map(|w| w.id.clone()),
        )?;
        refuse_agent_spawn_in_protected_general_workspace(
            &mux,
            &id,
            admission,
            params.workspace_id.is_some(),
        )?;
        let workspace = mux.get_workspace(&id);
        Ok(ResolvedAgentWorkspace {
            cwd: workspace.and_then(|ws| ws.cwd.clone()),
            provisioned_cwd: workspace.and_then(|ws| ws.provisioned_cwd.clone()),
            id,
        })
    }

    pub(crate) fn resolve_guarded_agent_workspace_for_spec(
        &self,
        spec: &SpawnTabSpec,
    ) -> Result<ResolvedAgentWorkspace, String> {
        let mux = self.mux.read();
        let id = resolve_spawn_workspace_id(
            spec.workspace_id.clone(),
            spec.parent_tab_id.as_deref(),
            spec_caller_tab_id(spec),
            |pid| mux.find_workspace_for_tab(pid),
            mux.get_active_workspace().map(|w| w.id.clone()),
            mux.list_workspaces().first().map(|w| w.id.clone()),
        )?;
        refuse_agent_spawn_in_protected_general_workspace(
            &mux,
            &id,
            general_workspace_admission_for_spec(spec),
            spec.workspace_id.is_some(),
        )?;
        let workspace = mux.get_workspace(&id);
        Ok(ResolvedAgentWorkspace {
            cwd: workspace.and_then(|ws| ws.cwd.clone()),
            provisioned_cwd: workspace.and_then(|ws| ws.provisioned_cwd.clone()),
            id,
        })
    }
}

#[cfg(test)]
mod tests;
