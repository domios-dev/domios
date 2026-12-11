use super::*;
use serde_json::json;

#[test]
fn team_show_keeps_the_team_object_and_includes_durable_remote_members() {
    let (mut mux, orchestrator) =
        codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let team = mux
        .resolve_or_mint_team_for_parent(&orchestrator)
        .unwrap()
        .team_id;
    let workspace = mux.find_workspace_for_tab(&orchestrator).unwrap();
    let fixture = codeterm_neighbors_service::test_support::fixture(mux);
    let member = codeterm_service_core::service::remote_team::RemoteTeamMember {
        peer_id: "peer".into(),
        tab_id: "worker".into(),
        session_id: "session".into(),
        title: "Worker".into(),
        provider: "provider".into(),
        orchestrator_tab_id: orchestrator,
        team_id: team.clone(),
        workspace_id: workspace,
        operation_id: "operation".into(),
        finalized: false,
    };
    fixture
        .service
        .remote_teams
        .update(|data| {
            data.members.insert("peer/worker".into(), member);
            Ok(())
        })
        .unwrap();
    let service = std::sync::Arc::new(fixture.service.clone());
    let result = dispatch(
        "team.show",
        &Some(json!({"team_id":team})),
        &service.mux,
        &service,
    )
    .unwrap();
    assert_eq!(result["team"]["id"], team);
    let rows = result["members"].as_array().unwrap();
    assert!(rows
        .iter()
        .any(|row| row["tab_id"] == "mesh:peer/worker" && row["session_id"] == "session"));
    assert!(result["managed_by"].is_null());
    assert_eq!(result["specializations"], json!([]));
}

#[test]
fn team_show_and_specialization_verbs_surface_management_binding_and_revisions() {
    let (mut mux, orchestrator) =
        codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let team = mux
        .resolve_or_mint_team_for_parent(&orchestrator)
        .unwrap()
        .team_id;
    let workspace = mux.find_workspace_for_tab(&orchestrator).unwrap();
    let worker = mux.create_tab(&workspace).unwrap();
    mux.set_tab_role(
        &worker,
        codeterm_types::agent::roles::AgentRole::Worker,
        Some(&orchestrator),
    )
    .unwrap();
    let fixture = codeterm_neighbors_service::test_support::fixture(mux);
    let service = std::sync::Arc::new(fixture.service.clone());

    let revised = dispatch(
        "team.specialization.revise",
        &Some(json!({
            "team_id": team,
            "role": "orchestrator",
            "caller_tab_id": orchestrator,
            "session_binding_nonce": "nonce-session-1",
            "caller_binding_nonce": "nonce-caller-1",
            "harness": "rotterdom",
            "profile_id": "audio-producer",
            "source": "team",
            "summary": "Manages audio stems and mastering.",
            "reason": "Initial team specialization"
        })),
        &service.mux,
        &service,
    )
    .expect("orchestrator can revise specialization");
    assert_eq!(revised["specialization"]["revision"], 1);

    let refused = dispatch(
        "team.specialization.revise",
        &Some(json!({
            "team_id": team,
            "role": "orchestrator",
            "caller_tab_id": worker,
            "harness": "rotterdom",
            "profile_id": "audio-producer",
            "source": "team",
            "summary": "Unauthorized edit"
        })),
        &service.mux,
        &service,
    )
    .expect_err("worker cannot revise team specialization");
    assert!(
        refused.message.contains("not authorized"),
        "{}",
        refused.message
    );

    let shown = dispatch(
        "team.show",
        &Some(json!({ "team_id": team })),
        &service.mux,
        &service,
    )
    .unwrap();
    assert_eq!(shown["managed_by"]["source"], "team");
    assert_eq!(shown["managed_by"]["profile"], "audio-producer");
    assert_eq!(shown["managed_by"]["revision"], 1);
    assert_eq!(
        shown["managed_by"]["summary"],
        "Manages audio stems and mastering."
    );
    assert_eq!(shown["specializations"].as_array().unwrap().len(), 1);

    let inspected = dispatch(
        "team.specialization.show",
        &Some(json!({ "team_id": team, "role": "orchestrator" })),
        &service.mux,
        &service,
    )
    .unwrap();
    assert_eq!(inspected["specialization"]["profile_id"], "audio-producer");
    assert_eq!(inspected["specialization"]["revision"], 1);

    let _ = codeterm_service_core::service::team_roles::TeamRoleStore::global().forget(&team);
}

#[test]
fn team_lifecycle_advances_after_plan_approval_and_retains_closing() {
    let mut team = codeterm_types::team::Team::new("ws", 1);
    let plan = codeterm_service_core::service::plan::TeamExecutionRead {
        id: "plan".into(),
        team_id: team.id.clone(),
        mode: codeterm_service_core::plan::PlanMode::Approved,
        has_running_tasks: false,
    };
    assert_eq!(
        lifecycle_for_team(&team, &[plan.clone()]),
        codeterm_types::team::TeamLifecycle::Active
    );
    team.lifecycle = codeterm_types::team::TeamLifecycle::Closing;
    assert_eq!(
        lifecycle_for_team(&team, &[plan]),
        codeterm_types::team::TeamLifecycle::Closing
    );
}

#[test]
fn team_members_reports_cartographer_as_a_manager_kind() {
    let (mut mux, orchestrator) =
        codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let team_id = mux
        .resolve_or_mint_team_for_parent(&orchestrator)
        .unwrap()
        .team_id;
    let workspace_id = mux.find_workspace_for_tab(&orchestrator).unwrap();
    let cartographer = mux.create_tab(&workspace_id).unwrap();
    mux.set_tab_role_kind(
        &cartographer,
        codeterm_types::agent::roles::AgentRole::Manager,
        Some(codeterm_types::agent::role_kind::builtins::CARTOGRAPHER),
        Some(&orchestrator),
    )
    .unwrap();

    let members = team_members(&mux, &team_id);
    let member = members
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["tab_id"] == cartographer)
        .expect("cartographer is a Team member");
    assert_eq!(member["role"], "cartographer");
    assert_eq!(member["role_type"], "Manager");
    assert_eq!(member["role_profile"], "cartographer");
}

#[test]
fn required_caller_tab_names_the_refused_action() {
    let error = required_caller_tab(&Some(json!({})), "Team agent adoption").unwrap_err();
    assert_eq!(error.code, -32602);
    assert!(
        error.message.contains("Team agent adoption"),
        "{}",
        error.message
    );
}

#[test]
fn adopt_plan_caller_requires_nonempty_tab_id() {
    assert_eq!(
        adopt_plan_caller(&Some(json!({ "caller_tab_id": "manager" }))).unwrap(),
        "manager"
    );
    for params in [
        None,
        Some(json!({})),
        Some(json!({ "caller_tab_id": null })),
        Some(json!({ "caller_tab_id": "  " })),
    ] {
        let error = adopt_plan_caller(&params).unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("caller_tab_id is required"));
    }
}

#[test]
fn close_inventory_failure_has_rpc_data_and_a_readable_message() {
    let error = close_team_rpc_error(
        json!({
            "type": "close_inventory_timeout",
            "message": "capture deadline"
        })
        .to_string(),
    );
    assert_eq!(error.code, -32000);
    assert_eq!(error.message, "capture deadline");
    assert_eq!(error.data.unwrap()["type"], "close_inventory_timeout");
    let ordinary = close_team_rpc_error("permission refused".into());
    assert_eq!(ordinary.code, -32602);
    assert_eq!(ordinary.message, "permission refused");
    assert!(ordinary.data.is_none());
}

#[test]
fn active_team_plans_never_loads_unmatched_plans() {
    use codeterm_service_core::service::plan::load_audit::{
        assert_never_loaded, execution_plan, seed, start,
    };
    let (mux, _) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_neighbors_service::test_support::fixture(mux);
    let service = std::sync::Arc::new(fixture.service.clone());
    let store = &service.plan_store;
    let mut listed = execution_plan(fixture.temp.path(), "listed", "owner", vec![]);
    listed.team_id = Some("team-listed".into());
    let listed = seed(store, listed);
    let mut other = execution_plan(fixture.temp.path(), "other", "owner", vec![]);
    other.team_id = Some("team-other".into());
    let other = seed(store, other);
    start(store);

    let plans = active_team_plans(&service, vec!["team-listed".into()]).unwrap();
    assert_eq!(
        plans.into_iter().map(|plan| plan.id).collect::<Vec<_>>(),
        vec![listed]
    );
    assert_never_loaded(store, &[&other]);
    assert!(store.plan_loads_for_test().is_empty());
}

#[test]
fn team_move_socket_dispatch_moves_team_and_members_by_workspace_name() {
    let (mut mux, orchestrator) =
        codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let from_ws = mux.find_workspace_for_tab(&orchestrator).unwrap();
    mux.set_orchestrator_role(&orchestrator).unwrap();
    let team_id = mux
        .resolve_or_mint_team_for_parent(&orchestrator)
        .unwrap()
        .team_id;
    let to_ws = mux.create_workspace("Rekap".into(), None).id;
    let fixture = codeterm_neighbors_service::test_support::fixture(mux);
    let service = std::sync::Arc::new(fixture.service.clone());

    let result = dispatch(
        "team.move",
        &Some(json!({
            "team_id": team_id,
            "workspace_id": "Rekap",
        })),
        &service.mux,
        &service,
    )
    .unwrap();

    assert_eq!(result["team"]["workspace_id"], to_ws);
    assert_eq!(result["from_workspace_id"], from_ws);
    assert_eq!(result["to_workspace_id"], to_ws);
    assert_eq!(result["moved_tabs"], json!([orchestrator]));
}

#[test]
fn leaf_pair_refusal_maps_to_structured_refused_rpc_error() {
    let error = crate::server::team_template_start::template_result_error(
        "Manager and Worker Tabs need an explicit declaration: pass --acknowledge-leaf.".into(),
    );
    assert_eq!(error.code, -32000);
    let data = error.data.expect("structured refusal data");
    assert_eq!(data["code"], "refused");
    assert_eq!(data["reason"], "leaf_acknowledgement_required");
    assert!(data["hint"]
        .as_str()
        .unwrap_or("")
        .contains("--acknowledge-leaf"));
}
