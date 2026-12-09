use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::service::team_core::{
    is_remote_team, remote_team_origin, TeamMutationCaller,
};

pub(crate) fn reject_remote_team_mutation(
    mux: &MultiplexerState,
    team_id: &str,
) -> Result<(), String> {
    if !is_remote_team(mux, team_id) {
        return Ok(());
    }
    match remote_team_origin(mux, team_id) {
        Some(peer) => Err(format!(
            "Team {team_id} is anchored on peer {peer}; it is read-only on this machine. \
Safe recovery: run the mutation on {peer}."
        )),
        None => Ok(()),
    }
}

pub(crate) fn authorize_team_rename(
    mux: &MultiplexerState,
    team_id: &str,
    caller: &TeamMutationCaller,
) -> Result<(), String> {
    if mux.get_team(team_id).is_none() {
        return Err(format!("Team {team_id} not found"));
    }
    reject_remote_team_mutation(mux, team_id)?;
    if matches!(caller, TeamMutationCaller::AuthenticatedMeshPeer(_)) {
        return Ok(());
    }
    authorize_team_manager(mux, team_id, caller)
}

fn authorized_manager_hint(mux: &MultiplexerState, team_id: &str) -> String {
    let mut managers: Vec<String> = mux
        .team_member_tab_ids(team_id)
        .into_iter()
        .filter_map(|tab_id| {
            let tab = mux.get_tab(&tab_id)?;
            if !tab.has_team_authority() {
                return None;
            }
            let title = tab.title.trim();
            if title.is_empty() {
                Some(format!("Tab {tab_id}"))
            } else {
                Some(format!("{title} (Tab {tab_id})"))
            }
        })
        .collect();
    managers.sort();
    if managers.is_empty() {
        String::new()
    } else {
        format!(
            ". Authorized Team manager(s) who can run this: {}",
            managers.join(", ")
        )
    }
}

pub(crate) fn authorize_team_manager(
    mux: &MultiplexerState,
    team_id: &str,
    caller: &TeamMutationCaller,
) -> Result<(), String> {
    if mux.get_team(team_id).is_none() {
        return Err(format!("Team {team_id} not found"));
    }
    reject_remote_team_mutation(mux, team_id)?;
    if matches!(caller, TeamMutationCaller::Unattributed) {
        return Err(format!(
            "Unattributed caller is not authorized to manage Team {team_id}"
        ));
    }
    if matches!(caller, TeamMutationCaller::AuthenticatedMeshPeer(_)) {
        return Err(format!(
            "Authenticated mesh peer is not authorized to manage Team {team_id}"
        ));
    }
    let Some(caller_tab_id) = caller.tab_id() else {
        return Ok(());
    };
    let caller_tab = mux
        .get_tab(caller_tab_id)
        .ok_or_else(|| format!("Caller tab {caller_tab_id} not found"))?;
    if caller_tab.team_id.as_deref() != Some(team_id) {
        let hint = authorized_manager_hint(mux, team_id);
        return Err(format!(
            "Caller tab {caller_tab_id} is not a member of Team {team_id}{hint}"
        ));
    }
    if !caller_tab.has_team_authority() {
        let hint = authorized_manager_hint(mux, team_id);
        return Err(format!(
            "Caller tab {caller_tab_id} is not authorized to manage Team {team_id}{hint}"
        ));
    }
    Ok(())
}

pub(crate) fn authorize_team_close(
    mux: &MultiplexerState,
    team_id: &str,
    caller: &TeamMutationCaller,
    member_tab_ids: &[String],
) -> Result<(), String> {
    if mux.get_team(team_id).is_none() {
        return Err(format!("Team {team_id} not found"));
    }
    reject_remote_team_mutation(mux, team_id).map_err(|error| {
        format!(
            "{}: {error}",
            codeterm_service_core::service::TEAM_CLOSE_REFUSAL_PREFIX
        )
    })?;
    match caller {
        TeamMutationCaller::Unattributed => {
            return Err(format!(
                "{}: Unattributed caller cannot close Team {team_id}; explicit human confirmation is required",
                codeterm_service_core::service::TEAM_CLOSE_REFUSAL_PREFIX
            ));
        }
        TeamMutationCaller::AuthenticatedMeshPeer(_) => return Ok(()),
        TeamMutationCaller::AgentTab(_)
        | TeamMutationCaller::Human
        | TeamMutationCaller::HumanConfirmedHeaderless => {}
    }
    if member_tab_ids.is_empty() {
        return Ok(());
    }
    authorize_team_manager(mux, team_id, caller).map_err(|error| {
        format!(
            "{}: {error}",
            codeterm_service_core::service::TEAM_CLOSE_REFUSAL_PREFIX
        )
    })
}

pub(crate) fn authorize_team_mutation(
    mux: &MultiplexerState,
    team_id: &str,
    caller: &TeamMutationCaller,
) -> Result<(), String> {
    authorize_team_manager(mux, team_id, caller)
}
