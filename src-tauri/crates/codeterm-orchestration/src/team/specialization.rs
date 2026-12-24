use codeterm_service_core::plugin::agent_commands::AgentCommandRegistryHandle;
use codeterm_service_core::plugin::specializations::{
    resolve_plugin_specialization, SpecializationRegistryHandle,
};
use codeterm_service_core::service::team_core::{now_ms, TeamMutationCaller};
use codeterm_service_core::service::team_roles::{
    SpecializationRevisionRequest, SpecializationRevisionResult, TeamRoleSpecializationDetail,
    TeamRoleStore, TeamSpecializationsProjection,
};
use codeterm_service_core::service::{MuxEmitCause, ServiceContext};
use codeterm_team_package::specialization::{parse_specialization_source, SpecializationSource};

use super::authorize_team_manager;

pub fn inspect_team_specializations(
    svc: &ServiceContext,
    team_id: &str,
) -> Result<TeamSpecializationsProjection, String> {
    inspect_team_specializations_with(svc, TeamRoleStore::global(), team_id)
}

pub fn inspect_team_specializations_with(
    svc: &ServiceContext,
    store: &TeamRoleStore,
    team_id: &str,
) -> Result<TeamSpecializationsProjection, String> {
    if svc.mux.read().get_team(team_id).is_none() {
        return Err(format!("Team {team_id} not found"));
    }
    Ok(store.specialization_projection(team_id))
}

pub fn inspect_team_role_specialization(
    svc: &ServiceContext,
    team_id: &str,
    role: &str,
) -> Result<Option<TeamRoleSpecializationDetail>, String> {
    inspect_team_role_specialization_with(svc, TeamRoleStore::global(), team_id, role)
}

pub fn inspect_team_role_specialization_with(
    svc: &ServiceContext,
    store: &TeamRoleStore,
    team_id: &str,
    role: &str,
) -> Result<Option<TeamRoleSpecializationDetail>, String> {
    if svc.mux.read().get_team(team_id).is_none() {
        return Err(format!("Team {team_id} not found"));
    }
    let specialization = store.role_specialization(team_id, role)?;
    Ok(
        specialization.map(|specialization| TeamRoleSpecializationDetail {
            team_id: team_id.to_string(),
            role: role.to_string(),
            specialization,
        }),
    )
}

fn verify_referenced_plugins(
    svc: &ServiceContext,
    request: &SpecializationRevisionRequest,
) -> Result<(), String> {
    let source = parse_specialization_source(&request.source).ok_or_else(|| {
        format!(
            "`{}` must be `bundled`, `team`, or `plugin:<plugin-id>`",
            request.source
        )
    })?;
    if let SpecializationSource::Plugin(plugin_id) = source {
        let Some(registry) = svc.try_ext::<SpecializationRegistryHandle>() else {
            return Err(format!(
                "Plugin specialization registry is unavailable; cannot bind `{}`",
                request.source
            ));
        };
        let descriptor = resolve_plugin_specialization(
            registry,
            plugin_id,
            &request.harness,
            &request.profile_id,
        )
        .ok_or_else(|| {
            format!(
                "Plugin `{plugin_id}` does not contribute specialization `{}:{}`",
                request.harness, request.profile_id
            )
        })?;
        let granted = descriptor.agent_commands_granted
            && svc
                .try_ext::<AgentCommandRegistryHandle>()
                .is_some_and(|cmds| cmds.get(plugin_id).is_some_and(|handler| handler.granted()));
        if !granted {
            return Err(format!(
                "Plugin `{plugin_id}` is not granted `agent_commands` and cannot provide specialization `{}`",
                request.profile_id
            ));
        }
    }
    if let Some(profile) = &request.profile_data {
        let referenced = profile.referenced_plugin_verbs();
        if !referenced.is_empty() {
            let Some(cmds) = svc.try_ext::<AgentCommandRegistryHandle>() else {
                return Err(
                    "Plugin agent-command registry is unavailable; cannot validate plugin tool references"
                        .into(),
                );
            };
            for (plugin_id, verb) in referenced {
                let handler = cmds.get(plugin_id).ok_or_else(|| {
                    format!(
                        "Referenced plugin `{plugin_id}` is not installed or not granted `agent_commands`"
                    )
                })?;
                if !handler.granted() {
                    return Err(format!(
                        "Referenced plugin `{plugin_id}` is not granted `agent_commands`"
                    ));
                }
                let catalog = handler.catalog().ok_or_else(|| {
                    format!(
                        "specialization_tool_undeclared: referenced plugin `{plugin_id}` exposes no agentVerb catalog to verify `{verb}`"
                    )
                })?;
                let declared = catalog
                    .verbs
                    .iter()
                    .filter_map(|usage| usage.split_whitespace().next())
                    .any(|name| name == verb);
                if !declared {
                    return Err(format!(
                        "specialization_tool_undeclared: referenced plugin `{plugin_id}` does not declare agentVerb `{verb}`"
                    ));
                }
            }
        }
    }
    Ok(())
}

fn caller_label(caller: &TeamMutationCaller) -> String {
    match caller {
        TeamMutationCaller::AgentTab(tab_id) => format!("tab:{tab_id}"),
        TeamMutationCaller::Human | TeamMutationCaller::HumanConfirmedHeaderless => "owner".into(),
        TeamMutationCaller::AuthenticatedMeshPeer(peer_id) => format!("peer:{peer_id}"),
        TeamMutationCaller::Unattributed => "unattributed".into(),
    }
}

pub fn revise_team_role_specialization(
    svc: &ServiceContext,
    team_id: &str,
    role: &str,
    request: SpecializationRevisionRequest,
    caller: &TeamMutationCaller,
) -> Result<SpecializationRevisionResult, String> {
    revise_team_role_specialization_with(
        svc,
        TeamRoleStore::global(),
        team_id,
        role,
        request,
        caller,
        now_ms(),
    )
}

pub fn revise_team_role_specialization_with(
    svc: &ServiceContext,
    store: &TeamRoleStore,
    team_id: &str,
    role: &str,
    request: SpecializationRevisionRequest,
    caller: &TeamMutationCaller,
    updated_at: u64,
) -> Result<SpecializationRevisionResult, String> {
    {
        let mux = svc.mux.read();
        authorize_team_manager(&mux, team_id, caller)?;
    }
    verify_referenced_plugins(svc, &request)?;
    let actor = caller_label(caller);
    let result = store.revise_specialization(team_id, role, request, &actor, updated_at)?;
    svc.emit_state_changed(MuxEmitCause::Team);
    svc.request_curator_reconcile_for_team(team_id);
    Ok(result)
}
