use codeterm_service_core::{mesh::types::Permission, service::tab_credentials::TabCaller};

use super::*;
use AuthenticatedOrigin::{Agent, Mesh, Owner, Service};

const LIVE: TabFacts = TabFacts {
    live_launch: true,
    neighbor: false,
    restricted_controller: false,
};

fn tab() -> CallerIdentity {
    CallerIdentity::Tab(TabCaller {
        tab_id: "tab".into(),
        binding_nonce: "nonce".into(),
    })
}

fn peer(access_level: AccessLevel) -> CallerIdentity {
    CallerIdentity::Peer {
        instance_id: "peer".into(),
        access_level,
        relay_protocol_version: 0,
    }
}

fn remote(instance: &str) -> AuthenticatedAgent {
    AuthenticatedAgent {
        instance_id: instance.into(),
        tab_id: "remote-tab".into(),
        can_spawn: false,
    }
}

fn agent(machine: &str, tab: &str) -> Option<AppearanceActor> {
    Some(AppearanceActor::Agent {
        machine: machine.into(),
        tab: tab.into(),
    })
}

#[test]
fn owner_local_agents_and_full_peers_are_allowed_and_named() {
    assert_eq!(
        decide("here", &CallerIdentity::Local, Owner, None, None),
        Some(AppearanceActor::Owner)
    );
    assert_eq!(
        decide("here", &tab(), Agent, Some(LIVE), None),
        agent("here", "tab")
    );
    let full = peer(AccessLevel::Full);
    assert_eq!(
        decide("here", &full, Owner, None, None),
        Some(AppearanceActor::Owner)
    );
    assert_eq!(
        decide("here", &full, Agent, None, Some(&remote("peer"))),
        agent("peer", "remote-tab")
    );
}

#[test]
fn neighbor_stale_and_restricted_tabs_are_refused() {
    for facts in [
        None,
        Some(TabFacts {
            neighbor: true,
            ..LIVE
        }),
        Some(TabFacts {
            live_launch: false,
            ..LIVE
        }),
        Some(TabFacts {
            restricted_controller: true,
            ..LIVE
        }),
    ] {
        assert_eq!(decide("here", &tab(), Agent, facts, None), None);
    }
}

#[test]
fn restricted_peers_and_non_delegated_credentials_are_refused() {
    let claim = remote("peer");
    for access in [
        AccessLevel::ReadOnly,
        AccessLevel::AgentIsolated,
        AccessLevel::Custom(vec![Permission::WriteTabs]),
    ] {
        for origin in [Owner, Agent] {
            assert_eq!(
                decide("here", &peer(access.clone()), origin, None, Some(&claim)),
                None
            );
        }
    }
    let full = peer(AccessLevel::Full);
    assert_eq!(decide("here", &full, Agent, None, None), None);
    assert_eq!(
        decide("here", &full, Agent, None, Some(&remote("other"))),
        None
    );
    assert_eq!(decide("here", &full, Mesh, None, None), None);
    assert_eq!(
        decide("here", &CallerIdentity::Local, Mesh, None, None),
        None
    );
    assert_eq!(
        decide("here", &CallerIdentity::Relayed, Agent, None, Some(&claim)),
        None
    );
    let service = CallerIdentity::ServicePush {
        service_id: "service".into(),
    };
    assert_eq!(decide("here", &service, Service, None, None), None);
}
