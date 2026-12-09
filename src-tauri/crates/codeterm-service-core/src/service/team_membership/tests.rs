use super::*;

/// Orchestrator-anchored Team plus its workspace, mirroring the live shape a
/// `team pair` leaves behind.
fn anchored_team() -> (MultiplexerState, String, String, String) {
    let (mut mux, orchestrator) = MultiplexerState::new();
    mux.set_orchestrator_role(&orchestrator).unwrap();
    let team_id = mux
        .resolve_or_mint_team_for_parent(&orchestrator)
        .unwrap()
        .team_id;
    let workspace_id = mux.find_workspace_for_tab(&orchestrator).unwrap();
    (mux, team_id, orchestrator, workspace_id)
}

#[test]
fn a_member_caller_resolves_the_team_anchor() {
    let (mux, team_id, orchestrator, workspace_id) = anchored_team();
    let attachment =
        authorize_team_attachment(&mux, &team_id, &orchestrator, &workspace_id).unwrap();
    assert_eq!(
        attachment,
        TeamAttachment {
            team_id: team_id.clone(),
            caller_tab_id: orchestrator.clone(),
            manager_tab_id: orchestrator,
            inherited: false,
        }
    );
}

#[test]
fn a_non_member_caller_is_refused_before_any_attach() {
    let (mut mux, team_id, _orchestrator, workspace_id) = anchored_team();
    let outsider = mux.create_tab(&workspace_id).unwrap();
    let error = authorize_team_attachment(&mux, &team_id, &outsider, &workspace_id).unwrap_err();
    assert!(error.contains("does not belong to Team"), "{error}");

    let missing =
        authorize_team_attachment(&mux, &team_id, "tab_ghost", &workspace_id).unwrap_err();
    assert!(missing.contains("not found"), "{missing}");
}

#[test]
fn an_unknown_team_is_refused_even_for_a_live_caller() {
    let (mux, _team_id, orchestrator, workspace_id) = anchored_team();
    let error =
        authorize_team_attachment(&mux, "team_missing", &orchestrator, &workspace_id).unwrap_err();
    assert!(error.contains("team_missing"), "{error}");
}

#[test]
fn spawn_attachment_requires_both_halves_and_stays_absent_without_a_team() {
    let (mux, team_id, orchestrator, workspace_id) = anchored_team();
    assert!(
        resolve_spawn_attachment(&mux, None, Some(&orchestrator), &workspace_id)
            .unwrap()
            .is_none()
    );
    let error = resolve_spawn_attachment(&mux, Some(&team_id), None, &workspace_id).unwrap_err();
    assert!(error.contains("required together"), "{error}");
    let attachment =
        resolve_spawn_attachment(&mux, Some(&team_id), Some(&orchestrator), &workspace_id)
            .unwrap()
            .expect("member caller attaches");
    assert_eq!(attachment.team_id, team_id);
}

#[test]
fn ordinary_shell_attachment_inherits_the_live_creator_team() {
    let (mux, team_id, orchestrator, workspace_id) = anchored_team();
    let attachment =
        resolve_inherited_team_attachment(&mux, None, Some(&orchestrator), &workspace_id, false)
            .unwrap()
            .expect("Team member shell inherits its Team");
    assert_eq!(attachment.team_id, team_id);
}

#[test]
fn explicit_detach_is_required_to_leave_the_creator_team() {
    let (mux, team_id, orchestrator, workspace_id) = anchored_team();
    assert!(resolve_inherited_team_attachment(
        &mux,
        None,
        Some(&orchestrator),
        &workspace_id,
        true,
    )
    .unwrap()
    .is_none());
    let error = resolve_inherited_team_attachment(
        &mux,
        Some(&team_id),
        Some(&orchestrator),
        &workspace_id,
        true,
    )
    .unwrap_err();
    assert!(error.contains("cannot be combined"), "{error}");
}

#[test]
fn a_teamless_creator_keeps_an_ordinary_shell_teamless() {
    let (mut mux, _team_id, _orchestrator, workspace_id) = anchored_team();
    let outsider = mux.create_tab(&workspace_id).unwrap();
    assert!(
        resolve_inherited_team_attachment(&mux, None, Some(&outsider), &workspace_id, false,)
            .unwrap()
            .is_none()
    );
}

#[test]
fn role_bearing_agent_spawn_does_not_inherit_creator_team() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let other_ws = mux.create_workspace("Other".into(), None).id;
    let same_ws =
        resolve_agent_team_attachment(&mux, None, Some(&orchestrator), &workspace_id, false, true)
            .unwrap();
    assert!(same_ws.attachment.is_none());
    assert!(same_ws.warning.is_none());
    let cross_ws =
        resolve_agent_team_attachment(&mux, None, Some(&orchestrator), &other_ws, false, true)
            .unwrap();
    assert!(cross_ws.attachment.is_none());
    assert!(cross_ws.warning.is_none());
    let conflict = resolve_agent_team_attachment(
        &mux,
        Some(&team_id),
        Some(&orchestrator),
        &workspace_id,
        true,
        true,
    )
    .unwrap_err();
    assert!(conflict.contains("cannot be combined"), "{conflict}");
}

#[test]
fn inherited_helper_keeps_non_anchor_spawner_and_report_to_target() {
    use crate::service::report_target::{resolve_report_target, ReportTarget};

    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let worker = mux.create_tab(&workspace_id).unwrap();
    mux.set_tab_role_kind(
        &worker,
        crate::multiplexer::types::AgentRole::Worker,
        None,
        Some(&orchestrator),
    )
    .unwrap();
    assert_eq!(mux.get_tab(&worker).unwrap().depth, 2);

    let inherited =
        resolve_agent_team_attachment(&mux, None, Some(&worker), &workspace_id, false, false)
            .unwrap()
            .attachment
            .expect("worker inherits Team");
    assert!(inherited.inherited);

    let helper = mux.create_tab(&workspace_id).unwrap();
    apply_agent_team_attachment(&mut mux, &inherited, &helper, None).unwrap();
    let tab = mux.get_tab(&helper).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id.as_deref(), Some(worker.as_str()));
    assert_eq!(tab.spawned_by_tab_id.as_deref(), Some(worker.as_str()));
    assert_eq!(tab.depth, 3);
    assert_eq!(
        resolve_report_target(&mux, &helper).unwrap().1,
        Some(ReportTarget::Local(worker.clone()))
    );

    let custom_target = mux.create_tab(&workspace_id).unwrap();
    let report_to_helper = mux.create_tab(&workspace_id).unwrap();
    mux.get_tab_mut(&report_to_helper)
        .unwrap()
        .report_target_tab_id = Some(custom_target.clone());
    apply_agent_team_attachment(&mut mux, &inherited, &report_to_helper, None).unwrap();
    let tab = mux.get_tab(&report_to_helper).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id, None);
    assert_eq!(
        resolve_report_target(&mux, &report_to_helper).unwrap().1,
        Some(ReportTarget::Local(custom_target))
    );

    let explicit_parent = mux.create_tab(&workspace_id).unwrap();
    let parented_helper = mux.create_tab(&workspace_id).unwrap();
    apply_agent_team_attachment(
        &mut mux,
        &inherited,
        &parented_helper,
        Some(&explicit_parent),
    )
    .unwrap();
    let tab = mux.get_tab(&parented_helper).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id.as_deref(), Some(explicit_parent.as_str()));
    assert_eq!(
        resolve_report_target(&mux, &parented_helper).unwrap().1,
        Some(ReportTarget::Local(explicit_parent))
    );

    let explicit = resolve_agent_team_attachment(
        &mux,
        Some(&team_id),
        Some(&worker),
        &workspace_id,
        false,
        false,
    )
    .unwrap()
    .attachment
    .expect("explicit --team attaches");
    assert!(!explicit.inherited);
    let anchored_helper = mux.create_tab(&workspace_id).unwrap();
    apply_agent_team_attachment(&mut mux, &explicit, &anchored_helper, None).unwrap();
    let tab = mux.get_tab(&anchored_helper).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id.as_deref(), Some(orchestrator.as_str()));
    assert_eq!(tab.depth, 2);
}

#[test]
fn inherited_agent_spawn_falls_back_with_warning_when_team_cannot_authorize() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let other_ws = mux.create_workspace("Other".into(), None).id;

    let stale =
        resolve_agent_team_attachment(&mux, None, Some("tab_stale"), &workspace_id, false, false)
            .unwrap();
    assert!(stale.attachment.is_none());
    let warning = stale.warning.expect("stale creator warns");
    assert!(warning.contains("not found"), "{warning}");

    let cross_ws =
        resolve_agent_team_attachment(&mux, None, Some(&orchestrator), &other_ws, false, false)
            .unwrap();
    assert!(cross_ws.attachment.is_none());
    let warning = cross_ws.warning.expect("cross-workspace Team warns");
    assert!(warning.contains("belongs to workspace"), "{warning}");

    let mut locked_access = codeterm_entitlements::compiled_free();
    locked_access.limits.teams.max = Some(0);
    mux.set_limit_gate(codeterm_entitlements::LimitGate::new(locked_access, true));
    assert!(mux
        .item_write_lock(codeterm_entitlements::LimitKey::Teams, &team_id)
        .is_some());
    let locked =
        resolve_agent_team_attachment(&mux, None, Some(&orchestrator), &workspace_id, false, false)
            .unwrap();
    assert!(locked.attachment.is_none());
    let warning = locked.warning.expect("write-locked Team warns");
    assert!(
        warning.contains(codeterm_entitlements::PLAN_LIMIT_LOCKED),
        "{warning}"
    );
    assert!(resolve_agent_team_attachment(
        &mux,
        Some(&team_id),
        Some(&orchestrator),
        &workspace_id,
        false,
        false,
    )
    .is_err());

    mux.set_limit_gate(codeterm_entitlements::LimitGate::dormant());
    let member = mux.create_tab(&workspace_id).unwrap();
    mux.get_tab_mut(&member).unwrap().team_id = Some(team_id.clone());
    mux.get_tab_mut(&orchestrator).unwrap().role = None;
    let no_anchor =
        resolve_agent_team_attachment(&mux, None, Some(&member), &workspace_id, false, false)
            .unwrap();
    assert!(no_anchor.attachment.is_none());
    let warning = no_anchor.warning.expect("missing Orchestrator warns");
    assert!(warning.contains("no live Orchestrator"), "{warning}");
    assert!(resolve_agent_team_attachment(
        &mux,
        Some(&team_id),
        Some(&member),
        &workspace_id,
        false,
        false,
    )
    .is_err());
}

#[test]
fn applying_an_attachment_binds_team_parent_and_spawner() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let attached = mux.create_tab(&workspace_id).unwrap();
    let attachment =
        authorize_team_attachment(&mux, &team_id, &orchestrator, &workspace_id).unwrap();
    apply_team_attachment(&mut mux, &attachment, &attached).unwrap();
    let tab = mux.get_tab(&attached).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id.as_deref(), Some(orchestrator.as_str()));
    assert_eq!(
        tab.spawned_by_tab_id.as_deref(),
        Some(orchestrator.as_str())
    );
    assert_eq!(tab.depth, 2);
}

#[test]
fn utility_shell_parent_uses_caller_or_falls_back_to_team_anchor() {
    assert_eq!(
        utility_shell_parent(Some("worker")),
        AttachmentParent::Owner("worker")
    );
    assert_eq!(
        utility_shell_parent(Some("orchestrator")),
        AttachmentParent::Owner("orchestrator")
    );
    assert_eq!(utility_shell_parent(None), AttachmentParent::TeamAnchor);
    assert_eq!(
        utility_shell_parent(Some("  ")),
        AttachmentParent::TeamAnchor
    );
}

#[test]
fn adopt_agent_attaches_a_running_roleless_tab() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let agent_tab = mux.create_tab(&workspace_id).unwrap();
    let team = adopt_agent_into_team(&mut mux, &team_id, &agent_tab, &orchestrator).unwrap();
    assert_eq!(team.id, team_id);
    let tab = mux.get_tab(&agent_tab).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id.as_deref(), Some(orchestrator.as_str()));
    assert!(tab.spawned_by_tab_id.is_none());
}

#[test]
fn adopt_agent_preserves_the_original_spawner() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let agent_tab = mux.create_tab(&workspace_id).unwrap();
    mux.get_tab_mut(&agent_tab).unwrap().spawned_by_tab_id = Some("original-creator".into());
    adopt_agent_into_team(&mut mux, &team_id, &agent_tab, &orchestrator).unwrap();
    assert_eq!(
        mux.get_tab(&agent_tab)
            .unwrap()
            .spawned_by_tab_id
            .as_deref(),
        Some("original-creator")
    );
}

#[test]
fn adopt_agent_moves_a_running_plain_shell_into_utility_shells() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let shell = mux.create_tab(&workspace_id).unwrap();
    mux.link_pty(&shell, "running-server".into());
    adopt_agent_into_team(&mut mux, &team_id, &shell, &orchestrator).unwrap();
    let tab = mux.get_tab(&shell).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.pty_id.as_deref(), Some("running-server"));
    assert!(tab.is_utility_shell());
    assert!(tab.spawned_by_tab_id.is_none());
}

#[test]
fn adopt_agent_refuses_a_non_member_caller() {
    let (mut mux, team_id, _orchestrator, workspace_id) = anchored_team();
    let outsider = mux.create_tab(&workspace_id).unwrap();
    let agent_tab = mux.create_tab(&workspace_id).unwrap();
    let error = adopt_agent_into_team(&mut mux, &team_id, &agent_tab, &outsider).unwrap_err();
    assert!(error.contains("does not belong to Team"), "{error}");
    assert!(mux.get_tab(&agent_tab).unwrap().team_id.is_none());
}

#[test]
fn adopt_agent_refuses_a_missing_tab_and_an_already_bound_tab() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let missing =
        adopt_agent_into_team(&mut mux, &team_id, "tab_ghost", &orchestrator).unwrap_err();
    assert!(missing.contains("tab_ghost"), "{missing}");
    assert!(missing.contains("not found"), "{missing}");

    let agent_tab = mux.create_tab(&workspace_id).unwrap();
    adopt_agent_into_team(&mut mux, &team_id, &agent_tab, &orchestrator).unwrap();
    let bound = adopt_agent_into_team(&mut mux, &team_id, &agent_tab, &orchestrator).unwrap_err();
    assert!(bound.contains("already belongs to Team"), "{bound}");
}

#[test]
fn adopt_agent_refuses_a_role_bearing_tab() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let worker = mux.create_tab(&workspace_id).unwrap();
    mux.set_detached_worker_role(&worker, None).unwrap();
    let error = adopt_agent_into_team(&mut mux, &team_id, &worker, &orchestrator).unwrap_err();
    assert!(error.contains("roleless"), "{error}");
}

// ── General Agent membership guard ──────────────────────────────────

use codeterm_types::team::general_agent_membership::GENERAL_AGENT_TEAM_MEMBERSHIP_VIOLATION;

use crate::service::general_agent::identity::apply_general_agent_kind;

fn general_agent_tab(mux: &mut MultiplexerState, workspace_id: &str) -> String {
    let tab_id = mux.create_tab(workspace_id).unwrap();
    apply_general_agent_kind(mux.get_tab_mut(&tab_id).unwrap());
    tab_id
}

#[test]
fn general_agent_team_guard_refuses_the_shared_attachment_write_without_mutating() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let general = general_agent_tab(&mut mux, &workspace_id);
    let attachment =
        authorize_team_attachment(&mux, &team_id, &orchestrator, &workspace_id).unwrap();

    let error = apply_team_attachment(&mut mux, &attachment, &general)
        .expect_err("the shared attach write refuses the General Agent kind");

    assert!(
        error.contains(GENERAL_AGENT_TEAM_MEMBERSHIP_VIOLATION),
        "refusal must carry the stable violation id, got: {error}"
    );
    let tab = mux.get_tab(&general).unwrap();
    assert_eq!(tab.team_id, None, "the refused write must bind no Team");
    assert_eq!(tab.parent_tab_id, None);
    assert_eq!(tab.depth, 1);
}

#[test]
fn general_agent_team_guard_refuses_adoption_into_an_existing_team() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let general = general_agent_tab(&mut mux, &workspace_id);

    let error = adopt_agent_into_team(&mut mux, &team_id, &general, &orchestrator)
        .expect_err("adoption is the other membership door and refuses identically");

    assert!(
        error.contains(GENERAL_AGENT_TEAM_MEMBERSHIP_VIOLATION),
        "refusal must carry the stable violation id, got: {error}"
    );
    assert_eq!(mux.get_tab(&general).unwrap().team_id, None);
}

#[test]
fn general_agent_team_guard_refuses_a_general_agent_caller_attaching_others() {
    let (mut mux, team_id, _orchestrator, workspace_id) = anchored_team();
    let general = general_agent_tab(&mut mux, &workspace_id);
    mux.get_tab_mut(&general).unwrap().team_id = Some(team_id.clone());

    let error = authorize_team_attachment(&mux, &team_id, &general, &workspace_id)
        .expect_err("membership authority is refused to the General Agent kind");

    assert!(
        error.contains(GENERAL_AGENT_TEAM_MEMBERSHIP_VIOLATION),
        "refusal must carry the stable violation id, got: {error}"
    );
}

#[test]
fn general_agent_team_guard_keeps_ordinary_attachment_unchanged() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let ordinary = mux.create_tab(&workspace_id).unwrap();
    let attachment =
        authorize_team_attachment(&mux, &team_id, &orchestrator, &workspace_id).unwrap();

    apply_team_attachment(&mut mux, &attachment, &ordinary)
        .expect("a roleless tab still attaches exactly as before");

    let tab = mux.get_tab(&ordinary).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id.as_deref(), Some(orchestrator.as_str()));
    assert_eq!(tab.depth, 2);
}

#[test]
fn applying_an_attachment_under_an_owner_nests_below_that_member() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    mux.get_tab_mut(&orchestrator).unwrap().depth = 1;
    let surface = mux.create_tab(&workspace_id).unwrap();
    let attachment =
        authorize_team_attachment(&mux, &team_id, &orchestrator, &workspace_id).unwrap();
    apply_team_attachment_under(
        &mut mux,
        &attachment,
        &surface,
        AttachmentParent::Owner(&orchestrator),
    )
    .unwrap();
    let tab = mux.get_tab(&surface).unwrap();
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(tab.parent_tab_id.as_deref(), Some(orchestrator.as_str()));
    assert_eq!(
        tab.spawned_by_tab_id.as_deref(),
        Some(orchestrator.as_str())
    );
    assert_eq!(tab.depth, 2);
}

#[test]
fn applying_an_attachment_under_an_owner_outside_the_team_is_refused() {
    let (mut mux, team_id, orchestrator, workspace_id) = anchored_team();
    let outsider = mux.create_tab(&workspace_id).unwrap();
    let surface = mux.create_tab(&workspace_id).unwrap();
    let attachment =
        authorize_team_attachment(&mux, &team_id, &orchestrator, &workspace_id).unwrap();
    assert!(apply_team_attachment_under(
        &mut mux,
        &attachment,
        &surface,
        AttachmentParent::Owner(&outsider),
    )
    .is_err());
    assert!(mux.get_tab(&surface).unwrap().team_id.is_none());
}
