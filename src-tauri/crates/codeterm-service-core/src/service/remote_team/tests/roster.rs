use super::*;
use serde_json::json;

async fn adopt(fixture: &Fixture, peer: &FakePeer) -> RemoteTeamMember {
    fixture
        .origin
        .service
        .reparent_remote_worker_with_peer(
            fixture.caller(),
            "remote",
            &fixture.worker,
            &fixture.destination,
            peer,
        )
        .await
        .unwrap()
}

fn row(fixture: &Fixture, description: &str) -> Value {
    json!({"id":fixture.worker,"agent_type":"fixture-provider","agent_session_id":"worker",
        "title":"Twain","description":description,"status":"working"})
}

fn shown(fixture: &Fixture, team: &str) -> Option<Value> {
    let inventory = fixture.origin.service.team_member_inventory(team).unwrap();
    inventory["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["remote_tab_id"] == fixture.worker.as_str())
        .cloned()
}

#[tokio::test]
async fn an_adopted_member_follows_listing_describe_and_relayed_close() {
    let fixture = Fixture::new();
    let peer = fixture.peer();
    let member = adopt(&fixture, &peer).await;
    let service = &fixture.origin.service;
    service
        .reconcile_remote_members("remote", &[row(&fixture, "first")], &peer)
        .await
        .unwrap();
    let listed = shown(&fixture, &member.team_id).unwrap();
    assert_eq!(listed["title"], "Twain");
    assert_eq!(listed["description"], "first");
    // This fixture has no mesh, so the peer is unreachable.
    assert_eq!(listed["activity"], "offline");
    let path = format!("/api/tabs/{}/describe", fixture.worker);
    service
        .note_relayed_member_command("remote", "POST", &path, &json!({"description":"second"}))
        .await
        .unwrap();
    assert_eq!(
        shown(&fixture, &member.team_id).unwrap()["description"],
        "second"
    );
    service
        .refresh_remote_team_members(&member.team_id)
        .await
        .unwrap();
    assert!(
        shown(&fixture, &member.team_id).is_some(),
        "offline retains"
    );
    let path = format!("/api/tabs/{}/close?force=true", fixture.worker);
    service
        .note_relayed_member_command("remote", "POST", &path, &Value::Null)
        .await
        .unwrap();
    assert!(shown(&fixture, &member.team_id).is_none());
    assert!(service.remote_teams.snapshot().unwrap().views.is_empty());
}

#[tokio::test]
async fn an_unlisted_member_is_dropped_only_when_the_peer_confirms_absence() {
    let fixture = Fixture::new();
    let peer = fixture.peer();
    let member = adopt(&fixture, &peer).await;
    let service = &fixture.origin.service;
    service
        .reconcile_remote_members("remote", &[], &peer)
        .await
        .unwrap();
    assert!(
        shown(&fixture, &member.team_id).is_some(),
        "a tab the peer still holds is retained"
    );
    fixture
        .remote
        .service
        .mux
        .write()
        .remove_tab(&fixture.worker);
    service
        .reconcile_remote_members("remote", &[], &peer)
        .await
        .unwrap();
    assert!(shown(&fixture, &member.team_id).is_none());
}

#[tokio::test]
async fn only_the_team_orchestrator_or_owner_releases_a_member() {
    let fixture = Fixture::new();
    let peer = fixture.peer();
    let member = adopt(&fixture, &peer).await;
    let service = &fixture.origin.service;
    assert!(service
        .release_remote_team_member(fixture.caller(), &member.team_id, &member.tab_id)
        .await
        .is_err());
    let orchestrator = AuthenticatedPlanCaller {
        tab_id: Some(fixture.destination.clone()),
        session_id: Some("destination".into()),
        binding_nonce: Some("nonce-destination".into()),
    };
    let selector = format!("mesh:remote/{}", member.tab_id);
    service
        .release_remote_team_member(orchestrator, &member.team_id, &selector)
        .await
        .unwrap();
    assert!(shown(&fixture, &member.team_id).is_none());
}
