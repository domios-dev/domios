use super::authorize_remote_ownership_release;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::AgentRole;
use codeterm_types::pty::{RemoteOwnership, RemoteOwnershipTeam};

fn ownership_fixture() -> (MultiplexerState, String, String, String, String, String) {
    let (mut mux, orchestrator) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&orchestrator).unwrap();
    mux.set_tab_role_kind(
        &orchestrator,
        AgentRole::Manager,
        Some("orchestrator"),
        None,
    )
    .unwrap();
    let team_id = mux
        .resolve_or_mint_team_for_parent(&orchestrator)
        .unwrap()
        .team_id;
    let target_id = mux.create_tab(&workspace).unwrap();
    let planner = mux.create_tab(&workspace).unwrap();
    mux.set_tab_role_kind(
        &planner,
        AgentRole::Manager,
        Some("planner"),
        Some(&orchestrator),
    )
    .unwrap();
    let unrelated = mux.create_tab(&workspace).unwrap();
    let general_agent = mux.create_tab(&workspace).unwrap();
    {
        let target = mux.get_tab_mut(&target_id).unwrap();
        target.team_id = Some(team_id.clone());
        target.ownership = Some(RemoteOwnership {
            controller_title: "Orchestrator".into(),
            controller_tab_id: None,
            peer_id: "peer-eight".into(),
            peer_name: "eight".into(),
            team: Some(RemoteOwnershipTeam {
                id: team_id,
                title: None,
            }),
        });
        let general = mux.get_tab_mut(&general_agent).unwrap();
        general.role = Some(AgentRole::Manager);
        general.role_profile = Some(crate::service::general_agent::GENERAL_AGENT_KIND.into());
    }
    (
        mux,
        target_id,
        orchestrator,
        planner,
        unrelated,
        general_agent,
    )
}

fn assert_allowed(mux: &MultiplexerState, target_id: &str, caller_tab_id: Option<&str>) {
    let target = mux.get_tab(target_id).unwrap();
    authorize_remote_ownership_release(
        mux,
        target,
        target.ownership.as_ref().unwrap(),
        caller_tab_id,
    )
    .expect("caller is allowed to release remote ownership");
}

fn assert_refused(mux: &MultiplexerState, target_id: &str, caller_tab_id: &str) {
    let target = mux.get_tab(target_id).unwrap();
    assert!(authorize_remote_ownership_release(
        mux,
        target,
        target.ownership.as_ref().unwrap(),
        Some(caller_tab_id),
    )
    .is_err());
}

#[test]
fn local_user_general_agent_target_and_team_orchestrator_can_release() {
    let (mux, target, orchestrator, _, _, general_agent) = ownership_fixture();
    assert_allowed(&mux, &target, None);
    assert_allowed(&mux, &target, Some(&target));
    assert_allowed(&mux, &target, Some(&general_agent));
    assert_allowed(&mux, &target, Some(&orchestrator));
}

#[test]
fn unrelated_tabs_and_team_planners_cannot_release() {
    let (mux, target, _, planner, unrelated, _) = ownership_fixture();
    assert_refused(&mux, &target, &planner);
    assert_refused(&mux, &target, &unrelated);
}

#[test]
fn remote_origin_survives_ownership_release_and_inherits_to_children_and_descendants() {
    use crate::service::spawn::{
        inherit_remote_origin_agent_spawn, inherit_remote_origin_from_callers,
        stamp_launch_authority,
    };
    use crate::service::test_fixture::ServiceFixture;
    use crate::service::SpawnAgentParams;

    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Work".into(), None);
    let root_tab = mux.create_tab(&ws.id).unwrap();
    let child_tab = mux.create_tab(&ws.id).unwrap();
    let grandchild_tab = mux.create_tab(&ws.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    fixture.install_seeded_storage_desk();

    let root_params = SpawnAgentParams {
        ownership: Some(RemoteOwnership {
            controller_title: "Remote".into(),
            controller_tab_id: Some("remote-tab-1".into()),
            peer_id: "peer-isolated".into(),
            peer_name: "isolated".into(),
            team: None,
        }),
        ..Default::default()
    };
    {
        let mut live = fixture.service.mux.write();
        stamp_launch_authority(live.get_tab_mut(&root_tab).unwrap(), &root_params);
        let tab = live.get_tab(&root_tab).unwrap();
        assert_eq!(tab.remote_origin_peer_id.as_deref(), Some("peer-isolated"));
    }

    // Self-release clears live ownership but never clears the immutable remote origin.
    fixture
        .service
        .release_remote_ownership(&root_tab, Some(&root_tab))
        .expect("self-release succeeds");
    {
        let live = fixture.service.mux.read();
        let tab = live.get_tab(&root_tab).unwrap();
        assert!(tab.ownership.is_none());
        assert_eq!(tab.remote_origin_peer_id.as_deref(), Some("peer-isolated"));
    }

    // Child spawned after release inherits remote_origin_peer_id even with ownership == None.
    let mut child_params = SpawnAgentParams {
        spawned_by_tab_id: Some(root_tab.clone()),
        ..Default::default()
    };
    inherit_remote_origin_agent_spawn(&fixture.service, &mut child_params, None);
    assert_eq!(
        child_params.remote_origin_peer_id.as_deref(),
        Some("peer-isolated")
    );
    {
        let mut live = fixture.service.mux.write();
        stamp_launch_authority(live.get_tab_mut(&child_tab).unwrap(), &child_params);
        let child = live.get_tab(&child_tab).unwrap();
        assert!(child.ownership.is_none());
        assert_eq!(
            child.remote_origin_peer_id.as_deref(),
            Some("peer-isolated")
        );

        inherit_remote_origin_from_callers(&mut live, &grandchild_tab, &[Some(child_tab.as_str())]);
        let grandchild = live.get_tab(&grandchild_tab).unwrap();
        assert_eq!(
            grandchild.remote_origin_peer_id.as_deref(),
            Some("peer-isolated")
        );
    }
}
