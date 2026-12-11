use codeterm_types::team::general_agent_membership::MembershipAttempt;
use codeterm_types::team::Team;

use crate::multiplexer::state::MultiplexerState;
use crate::service::general_agent::{refuse_general_agent_team_membership, shape_for_tab};

/// Placement one Team attachment resolves to: the Team, the member tab that
/// asked for it, and the Team's live anchor the attached tab hangs under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TeamAttachment {
    pub team_id: String,
    pub caller_tab_id: String,
    pub manager_tab_id: String,
    pub inherited: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentTeamAttachmentResolution {
    pub attachment: Option<TeamAttachment>,
    pub warning: Option<String>,
}

/// Membership authorization shared by every "attach a tab to a Team" verb —
/// `tab new --team`, `agent spawn --team`, and `team adopt-agent`. The caller
/// must already be a member; nothing here reads a provider id.
pub(crate) fn authorize_team_attachment(
    mux: &MultiplexerState,
    team_id: &str,
    caller_tab_id: &str,
    workspace_id: &str,
) -> Result<TeamAttachment, String> {
    if let Some(refusal) = mux.item_write_lock(codeterm_entitlements::LimitKey::Teams, team_id) {
        return Err(refusal.to_string());
    }
    // Attaching spends the caller's own membership, so a General Agent caller
    // is refused here rather than reported as "not a member of Team ...".
    let shape = shape_for_tab(mux, caller_tab_id);
    refuse_general_agent_team_membership(
        mux,
        caller_tab_id,
        MembershipAttempt::ExerciseMembership,
        &shape,
    )?;
    let caller = mux
        .get_tab(caller_tab_id)
        .ok_or_else(|| format!("Creator Tab {caller_tab_id} not found"))?;
    if caller.team_id.as_deref() != Some(team_id) {
        return Err(format!(
            "Creator Tab {caller_tab_id} does not belong to Team {team_id}"
        ));
    }
    let team_workspace = mux
        .team_workspace(team_id)
        .ok_or_else(|| format!("Team {team_id} not found"))?;
    if team_workspace != workspace_id {
        return Err(format!(
            "Team {team_id} belongs to workspace {team_workspace}, not {workspace_id}"
        ));
    }
    let manager_tab_id = mux
        .snapshot()
        .tabs
        .values()
        .find(|tab| tab.team_id.as_deref() == Some(team_id) && tab.anchors_team())
        .map(|tab| tab.id.clone())
        .ok_or_else(|| format!("Team {team_id} has no live Orchestrator"))?;
    Ok(TeamAttachment {
        team_id: team_id.to_string(),
        caller_tab_id: caller_tab_id.to_string(),
        manager_tab_id,
        inherited: false,
    })
}

/// Where an attached tab hangs in the Team tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AttachmentParent<'a> {
    /// Under the Team's live anchor: shells, spawned agents, adopted agents.
    TeamAnchor,
    /// Nested under a Team member that owns the tab, such as a plugin surface.
    Owner(&'a str),
}

pub(crate) fn utility_shell_parent(caller_tab_id: Option<&str>) -> AttachmentParent<'_> {
    caller_tab_id
        .map(str::trim)
        .filter(|tab_id| !tab_id.is_empty())
        .map(AttachmentParent::Owner)
        .unwrap_or(AttachmentParent::TeamAnchor)
}

pub(crate) fn apply_agent_team_attachment(
    mux: &mut MultiplexerState,
    attachment: &TeamAttachment,
    tab_id: &str,
    explicit_parent_tab_id: Option<&str>,
) -> Result<(), String> {
    if !attachment.inherited {
        return apply_team_attachment(mux, attachment, tab_id);
    }
    let shape = shape_for_tab(mux, tab_id);
    refuse_general_agent_team_membership(mux, tab_id, MembershipAttempt::Join, &shape)?;
    let owner = mux
        .get_tab(&attachment.caller_tab_id)
        .ok_or_else(|| format!("Owner Tab {} not found", attachment.caller_tab_id))?;
    if owner.team_id.as_deref() != Some(attachment.team_id.as_str()) {
        return Err(format!(
            "Owner Tab {} does not belong to Team {}",
            attachment.caller_tab_id, attachment.team_id
        ));
    }
    let owner_depth = owner.depth;
    let explicit_parent = explicit_parent_tab_id
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let has_report_target = mux
        .get_tab(tab_id)
        .and_then(|tab| tab.report_target_tab_id.as_deref())
        .is_some_and(|id| !id.trim().is_empty());
    let (parent_tab_id, depth) = if let Some(parent_id) = explicit_parent {
        let depth = mux
            .get_tab(parent_id)
            .map(|tab| tab.depth.saturating_add(1))
            .unwrap_or_else(|| owner_depth.saturating_add(1));
        (Some(parent_id.to_string()), depth)
    } else if has_report_target {
        (None, owner_depth.saturating_add(1))
    } else {
        (
            Some(attachment.caller_tab_id.clone()),
            owner_depth.saturating_add(1),
        )
    };
    let tab = mux
        .get_tab_mut(tab_id)
        .ok_or_else(|| format!("Tab {tab_id} not found"))?;
    tab.team_id = Some(attachment.team_id.clone());
    tab.parent_tab_id = parent_tab_id;
    tab.depth = depth;
    if tab.spawned_by_tab_id.is_none() {
        tab.spawned_by_tab_id = Some(attachment.caller_tab_id.clone());
    }
    Ok(())
}

/// Write the resolved placement onto an already-created tab.
pub(crate) fn apply_team_attachment(
    mux: &mut MultiplexerState,
    attachment: &TeamAttachment,
    tab_id: &str,
) -> Result<(), String> {
    apply_team_attachment_under(mux, attachment, tab_id, AttachmentParent::TeamAnchor)
}

pub(crate) fn apply_team_attachment_under(
    mux: &mut MultiplexerState,
    attachment: &TeamAttachment,
    tab_id: &str,
    parent: AttachmentParent<'_>,
) -> Result<(), String> {
    apply_team_placement_under(mux, attachment, tab_id, parent)?;
    mux.get_tab_mut(tab_id)
        .ok_or_else(|| format!("Tab {tab_id} not found"))?
        .spawned_by_tab_id = Some(attachment.caller_tab_id.clone());
    Ok(())
}

fn apply_team_placement_under(
    mux: &mut MultiplexerState,
    attachment: &TeamAttachment,
    tab_id: &str,
    parent: AttachmentParent<'_>,
) -> Result<(), String> {
    // Membership door 3: the one write every attach verb shares — `tab new
    // --team`, `agent spawn --team`, `team adopt-agent`, and `surface open`.
    let shape = shape_for_tab(mux, tab_id);
    refuse_general_agent_team_membership(mux, tab_id, MembershipAttempt::Join, &shape)?;
    let (parent_tab_id, depth) = match parent {
        AttachmentParent::TeamAnchor => (attachment.manager_tab_id.clone(), 2),
        AttachmentParent::Owner(owner_id) => {
            let owner = mux
                .get_tab(owner_id)
                .ok_or_else(|| format!("Owner Tab {owner_id} not found"))?;
            if owner.team_id.as_deref() != Some(attachment.team_id.as_str()) {
                return Err(format!(
                    "Owner Tab {owner_id} does not belong to Team {}",
                    attachment.team_id
                ));
            }
            (owner_id.to_string(), owner.depth.saturating_add(1))
        }
    };
    let tab = mux
        .get_tab_mut(tab_id)
        .ok_or_else(|| format!("Tab {tab_id} not found"))?;
    tab.team_id = Some(attachment.team_id.clone());
    tab.parent_tab_id = Some(parent_tab_id);
    tab.depth = depth;
    Ok(())
}

/// Resolve the spawn-time `--team` pair. Both halves travel together: a Team
/// without its calling member would be an unauthorized attach.
pub(crate) fn resolve_spawn_attachment(
    mux: &MultiplexerState,
    team_id: Option<&str>,
    creator_tab_id: Option<&str>,
    workspace_id: &str,
) -> Result<Option<TeamAttachment>, String> {
    match (team_id, creator_tab_id) {
        (None, _) => Ok(None),
        (Some(team_id), Some(creator_tab_id)) => {
            authorize_team_attachment(mux, team_id, creator_tab_id, workspace_id).map(Some)
        }
        (Some(_), None) => {
            Err("team_id and creator_tab_id are required together for a Team attach".into())
        }
    }
}

pub(crate) fn resolve_inherited_team_attachment(
    mux: &MultiplexerState,
    team_id: Option<&str>,
    creator_tab_id: Option<&str>,
    workspace_id: &str,
    detach_from_team: bool,
) -> Result<Option<TeamAttachment>, String> {
    if detach_from_team {
        return if team_id.is_some() {
            Err("team_id cannot be combined with detach_from_team".into())
        } else {
            Ok(None)
        };
    }
    if team_id.is_some() {
        return resolve_spawn_attachment(mux, team_id, creator_tab_id, workspace_id);
    }
    let Some(creator_tab_id) = creator_tab_id else {
        return Ok(None);
    };
    let creator = mux
        .get_tab(creator_tab_id)
        .ok_or_else(|| format!("Creator Tab {creator_tab_id} not found"))?;
    let Some(team_id) = creator.team_id.as_deref() else {
        return Ok(None);
    };
    authorize_team_attachment(mux, team_id, creator_tab_id, workspace_id).map(|mut attachment| {
        attachment.inherited = true;
        Some(attachment)
    })
}

pub(crate) fn resolve_agent_team_attachment(
    mux: &MultiplexerState,
    team_id: Option<&str>,
    creator_tab_id: Option<&str>,
    workspace_id: &str,
    detach_from_team: bool,
    has_role: bool,
) -> Result<AgentTeamAttachmentResolution, String> {
    if detach_from_team {
        return if team_id.is_some() {
            Err("team_id cannot be combined with detach_from_team".into())
        } else {
            Ok(AgentTeamAttachmentResolution {
                attachment: None,
                warning: None,
            })
        };
    }
    if has_role || team_id.is_some() {
        return resolve_spawn_attachment(mux, team_id, creator_tab_id, workspace_id).map(
            |attachment| AgentTeamAttachmentResolution {
                attachment,
                warning: None,
            },
        );
    }
    match resolve_inherited_team_attachment(mux, None, creator_tab_id, workspace_id, false) {
        Ok(attachment) => Ok(AgentTeamAttachmentResolution {
            attachment,
            warning: None,
        }),
        Err(reason) => Ok(AgentTeamAttachmentResolution {
            attachment: None,
            warning: Some(format!("Spawned agent outside caller's Team: {reason}")),
        }),
    }
}

/// Attach an already-running roleless agent tab to a Team. A role-bearing tab
/// already draws its Team from its own hierarchy binding, so it is refused
/// rather than silently re-parented.
pub fn adopt_agent_into_team(
    mux: &mut MultiplexerState,
    team_id: &str,
    tab_id: &str,
    caller_tab_id: &str,
) -> Result<Team, String> {
    let shape = shape_for_tab(mux, tab_id);
    refuse_general_agent_team_membership(mux, tab_id, MembershipAttempt::Join, &shape)?;
    let tab = mux
        .get_tab(tab_id)
        .ok_or_else(|| format!("Tab {tab_id} not found"))?;
    if let Some(existing) = tab.team_id.as_deref() {
        return Err(format!(
            "Tab {tab_id} already belongs to Team {existing}; a tab joins exactly one Team"
        ));
    }
    if let Some(role) = tab.role {
        return Err(format!(
            "Tab {tab_id} holds role {}; only a roleless agent tab can be adopted into a Team",
            role.label()
        ));
    }
    let workspace_id = mux
        .find_workspace_for_tab(tab_id)
        .ok_or_else(|| format!("Tab {tab_id} has no workspace"))?;
    let attachment = authorize_team_attachment(mux, team_id, caller_tab_id, &workspace_id)?;
    if attachment.manager_tab_id == tab_id {
        return Err(format!("Tab {tab_id} anchors Team {team_id} already"));
    }
    apply_team_placement_under(mux, &attachment, tab_id, AttachmentParent::TeamAnchor)?;
    mux.get_team(team_id)
        .cloned()
        .ok_or_else(|| format!("Team {team_id} not found"))
}

#[cfg(test)]
mod tests;
