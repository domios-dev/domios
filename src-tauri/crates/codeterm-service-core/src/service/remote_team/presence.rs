use super::{RemoteMemberView, RemoteTeamMember};
use serde_json::Value;

#[derive(Debug, Clone, Copy)]
pub enum PeerReport<'a> {
    Offline,
    Listed(&'a [Value]),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemberPresence {
    Live(RemoteMemberView),
    Offline,
    /// The tab id is listed under another session or provider, or is still launching.
    Unconfirmed,
    /// Not listed; the peer must confirm before the member is removed.
    Unlisted,
}

pub fn row_is_member(row: &Value, member: &RemoteTeamMember) -> bool {
    row["id"].as_str() == Some(member.tab_id.as_str())
        && row["agent_session_id"].as_str() == Some(member.session_id.as_str())
        && row["agent_type"].as_str() == Some(member.provider.as_str())
}

pub fn member_presence(member: &RemoteTeamMember, report: PeerReport<'_>) -> MemberPresence {
    let PeerReport::Listed(rows) = report else {
        return MemberPresence::Offline;
    };
    let Some(row) = rows
        .iter()
        .find(|row| row["id"].as_str() == Some(member.tab_id.as_str()))
    else {
        return MemberPresence::Unlisted;
    };
    if !row_is_member(row, member) {
        return MemberPresence::Unconfirmed;
    }
    let text = |key: &str| {
        row[key]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    MemberPresence::Live(RemoteMemberView {
        title: text("title").unwrap_or_else(|| member.title.clone()),
        description: text("description"),
        activity: text("status"),
    })
}

#[cfg(test)]
mod tests;
