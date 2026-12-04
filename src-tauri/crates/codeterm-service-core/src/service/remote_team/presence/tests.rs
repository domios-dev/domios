use super::*;
use serde_json::json;

fn member() -> RemoteTeamMember {
    RemoteTeamMember {
        peer_id: "peer".into(),
        tab_id: "worker".into(),
        session_id: "session".into(),
        title: "Worker".into(),
        provider: "provider".into(),
        orchestrator_tab_id: "leader".into(),
        team_id: "team".into(),
        workspace_id: "workspace".into(),
        operation_id: "operation".into(),
        finalized: false,
    }
}

fn row(session: &str) -> Value {
    json!({"id":"worker","agent_type":"provider","agent_session_id":session,
        "title":"Twain","description":"Fix the sidebar","status":"working"})
}

#[test]
fn a_listed_member_carries_the_peers_title_description_and_activity() {
    let rows = [row("session")];
    assert_eq!(
        member_presence(&member(), PeerReport::Listed(&rows)),
        MemberPresence::Live(RemoteMemberView {
            title: "Twain".into(),
            description: Some("Fix the sidebar".into()),
            activity: Some("working".into()),
        })
    );
}

#[test]
fn offline_unlisted_and_replaced_members_stay_distinct() {
    assert_eq!(
        member_presence(&member(), PeerReport::Offline),
        MemberPresence::Offline
    );
    assert_eq!(
        member_presence(&member(), PeerReport::Listed(&[])),
        MemberPresence::Unlisted
    );
    let rows = [row("replacement")];
    assert_eq!(
        member_presence(&member(), PeerReport::Listed(&rows)),
        MemberPresence::Unconfirmed
    );
}
