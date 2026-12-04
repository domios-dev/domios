use crate::service::remote_team::{member_key, row_is_member, RemoteMemberView, RemoteTeamMember};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) fn member_sources(
    mut tabs: Vec<Value>,
    members: &[RemoteTeamMember],
    views: &BTreeMap<String, RemoteMemberView>,
) -> Vec<Value> {
    for member in members {
        let source = tabs
            .iter()
            .position(|tab| tab["id"].as_str() == Some(member.tab_id.as_str()))
            .map(|index| tabs.remove(index));
        if member.finalized {
            continue;
        }
        let mut tab = match source.filter(|row| row_is_member(row, member)) {
            Some(row) => row,
            None => {
                let view = views.get(&member_key(&member.peer_id, &member.tab_id));
                json!({
                    "id": member.tab_id,
                    "title": view.map_or(&member.title, |view| &view.title),
                    "description": view.and_then(|view| view.description.as_deref()),
                    "agent_type": member.provider,
                    "agent_session_id": member.session_id, "backing": {"kind":"pty"}, "pty_id": null,
                    "chat_view": true, "role": "Worker", "role_profile":"worker", "depth":2,
                    "remote_availability":"unavailable", "remote_membership_state":"unobserved_session",
                })
            }
        };
        tab["remote_team_member"] = json!(member);
        tabs.push(tab);
    }
    tabs
}

pub(super) fn apply_member_placement(tab: &mut serde_json::Map<String, Value>) {
    let Some(member) = tab.get("remote_team_member").cloned() else {
        return;
    };
    tab.insert("team_id".into(), member["team_id"].clone());
    tab.insert("workspace_id".into(), member["workspace_id"].clone());
    tab.insert(
        "parent_tab_id".into(),
        member["orchestrator_tab_id"].clone(),
    );
}

#[cfg(test)]
mod tests;
