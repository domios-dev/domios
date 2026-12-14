use super::*;

#[test]
fn an_agent_on_a_paired_machine_cannot_hold_back_notifications() {
    use AuthenticatedOrigin::{Agent, Mesh, Owner, Service};
    let peer = |access_level| CallerIdentity::Peer {
        instance_id: "peer".into(),
        access_level,
        relay_protocol_version: 1,
    };
    assert!(is_owner_window(&CallerIdentity::Local, Owner));
    assert!(is_owner_window(&peer(AccessLevel::Full), Owner));
    for origin in [Agent, Mesh, Service] {
        assert!(!is_owner_window(&peer(AccessLevel::Full), origin));
        assert!(!is_owner_window(&CallerIdentity::Local, origin));
    }
    assert!(!is_owner_window(&peer(AccessLevel::ReadOnly), Owner));
    assert!(!is_owner_window(&CallerIdentity::Relayed, Agent));
}
