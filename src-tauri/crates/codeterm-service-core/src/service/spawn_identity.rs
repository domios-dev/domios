use codeterm_lanes::spawn_identity::first_live_tab_id;

use super::{AgentSpawnSpec, SpawnTabSpec};
use crate::multiplexer::types::TaskBinding;

fn non_empty_peer(peer: Option<&str>) -> Option<String> {
    peer.map(str::trim)
        .filter(|peer| !peer.is_empty())
        .map(str::to_string)
}

pub(crate) fn remote_origin_peer_of(tab: &crate::multiplexer::types::Tab) -> Option<String> {
    non_empty_peer(tab.remote_origin_peer_id.as_deref())
        .or_else(|| non_empty_peer(tab.ownership.as_ref().map(|owner| owner.peer_id.as_str())))
        .or_else(|| non_empty_peer(tab.report_target_mesh_peer.as_deref()))
}

fn remote_origin_from_params(params: &crate::service::SpawnAgentParams) -> Option<String> {
    non_empty_peer(params.remote_origin_peer_id.as_deref())
        .or_else(|| {
            non_empty_peer(
                params
                    .ownership
                    .as_ref()
                    .map(|owner| owner.peer_id.as_str()),
            )
        })
        .or_else(|| {
            non_empty_peer(
                params
                    .remote_task_binding
                    .as_ref()
                    .map(|binding| binding.origin_peer_id.as_str()),
            )
        })
        .or_else(|| non_empty_peer(params.report_target_mesh_peer.as_deref()))
}

pub fn inherit_remote_origin_agent_spawn(
    svc: &crate::service::ServiceContext,
    params: &mut crate::service::SpawnAgentParams,
    header_caller: Option<&str>,
) {
    let inherited = {
        let mux = svc.mux.read();
        [
            header_caller,
            params.spawned_by_tab_id.as_deref(),
            params.creator_tab_id.as_deref(),
            params.parent_tab_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        .find_map(|tab_id| mux.get_tab(tab_id).and_then(remote_origin_peer_of))
    };
    if let Some(origin) = inherited.or_else(|| remote_origin_from_params(params)) {
        if non_empty_peer(params.remote_origin_peer_id.as_deref()).is_none() {
            params.remote_origin_peer_id = Some(origin);
        }
    }
}

pub(crate) fn inherit_remote_origin_from_callers(
    mux: &mut crate::multiplexer::state::MultiplexerState,
    tab_id: &str,
    callers: &[Option<&str>],
) {
    let inherited = callers
        .iter()
        .flatten()
        .find_map(|caller_id| mux.get_tab(caller_id).and_then(remote_origin_peer_of));
    if let Some(origin) = inherited {
        if let Some(tab) = mux.get_tab_mut(tab_id) {
            if tab.remote_origin_peer_id.is_none() {
                tab.remote_origin_peer_id = Some(origin);
            }
        }
    }
}

pub(crate) fn stamp_launch_authority(
    tab: &mut crate::multiplexer::types::Tab,
    params: &crate::service::SpawnAgentParams,
) {
    if tab.neighbor_authority.is_none() {
        tab.neighbor_authority = params.neighbor_authority.clone();
    }
    if let Some(ownership) = &params.ownership {
        tab.ownership = Some(ownership.clone());
    }
    if let Some(peer) = params
        .report_target_mesh_peer
        .as_ref()
        .filter(|peer| !peer.is_empty())
    {
        tab.report_target_mesh_peer = Some(peer.clone());
    }
    // Stamp remote attempt binding before any background launch thread can check startup supervision.
    if let Some(binding) = &params.remote_task_binding {
        tab.task_binding = Some(TaskBinding {
            plan_id: Some(binding.plan_id.clone()),
            task_id: Some(binding.task_id.clone()),
            attempt_id: Some(binding.attempt_id.clone()),
            spawn_handle: None,
            bound_at: now_unix_ms(),
        });
        if !binding.origin_peer_id.is_empty() {
            tab.report_target_mesh_peer = Some(binding.origin_peer_id.clone());
        }
    }
    if tab.remote_origin_peer_id.is_none() {
        tab.remote_origin_peer_id = remote_origin_from_params(params);
    }
}

pub(crate) fn now_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The tab id to attribute a roleless spawn to: the CLI caller if known, else
/// an explicit parent. This is the pane that will own the audit relationship.
pub(crate) fn roleless_spawner(agent: &AgentSpawnSpec, spec: &SpawnTabSpec) -> Option<String> {
    agent
        .spawned_by_tab_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .or_else(|| spec.parent_tab_id.clone())
        .or_else(|| spec.creator_tab_id.clone())
}

/// The tab that issued the spawn, for workspace inheritance: the CLI caller if
/// known, else the Team creator. `parent_tab_id` is resolved separately and wins.
pub(crate) fn spawn_caller_tab_id<'a>(
    agent: &'a AgentSpawnSpec,
    spec: &'a SpawnTabSpec,
) -> Option<&'a str> {
    first_live_tab_id(
        agent.spawned_by_tab_id.as_deref(),
        spec.creator_tab_id.as_deref(),
    )
}

/// Same caller-tab resolution for any `SpawnTabSpec`, covering both PTY
/// `Agent` specs and `ChatBackend` specs created from `SpawnAgentParams`.
pub(crate) fn spec_caller_tab_id(spec: &SpawnTabSpec) -> Option<&str> {
    let spawner = match &spec.command {
        super::TabCommand::Agent(agent) => agent.spawned_by_tab_id.as_deref(),
        super::TabCommand::ChatBackend { .. } => spec
            .chatbackend_launch
            .as_deref()
            .and_then(|launch| launch.agent.spawned_by_tab_id.as_deref()),
        super::TabCommand::Shell => None,
    };
    first_live_tab_id(spawner, spec.creator_tab_id.as_deref())
}

/// Same lineage as `spawn_caller_tab_id`, for the orchestrator-side spawn params.
/// Both shapes must agree or the workspace picked for the lane, the persona
/// reservation, and the tab itself would drift apart.
pub(crate) fn params_caller_tab_id(params: &crate::service::SpawnAgentParams) -> Option<&str> {
    first_live_tab_id(
        params.spawned_by_tab_id.as_deref(),
        params.creator_tab_id.as_deref(),
    )
}

/// A stable, one-line digest of the `--task` handle for ad-hoc lanes.
pub(crate) fn task_spawn_handle(task: Option<&str>) -> Option<String> {
    let raw = task?.lines().find(|l| !l.trim().is_empty())?.trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.chars().take(120).collect())
}

/// Build the rename-proof identity from the plan/task env and `--task` handle.
/// `None` when a spawn carries no assignment at all (e.g. a bare shell agent).
pub(crate) fn task_binding_from_spawn(agent: &AgentSpawnSpec) -> Option<TaskBinding> {
    let plan_id = agent
        .extra_env
        .get("CODETERM_PLAN_ID")
        .filter(|s| !s.trim().is_empty())
        .cloned();
    let task_id = agent
        .extra_env
        .get("CODETERM_TASK_ID")
        .filter(|s| !s.trim().is_empty())
        .cloned();
    if let Some(identity) =
        crate::service::worker_ack::startup_task_identity_from_env(&agent.extra_env)
    {
        return Some(TaskBinding {
            plan_id: Some(identity.plan_id),
            task_id: Some(identity.task_id),
            attempt_id: Some(identity.attempt_id),
            spawn_handle: None,
            bound_at: now_unix_ms(),
        });
    }
    let spawn_handle = task_spawn_handle(agent.task.as_deref());
    if plan_id.is_none() && task_id.is_none() && spawn_handle.is_none() {
        return None;
    }
    Some(TaskBinding {
        plan_id,
        task_id,
        attempt_id: None,
        spawn_handle,
        bound_at: now_unix_secs(),
    })
}
