use super::*;
use crate::team::TeamExt;
use crate::test_fixture::{install_team_close_ports, open_instance_with_mux, ServiceFixture};
use codeterm_service_core::cron::store::CronCreateParams;
use codeterm_service_core::multiplexer::types::{AgentRole, SleepReason};
use codeterm_service_core::plan::{OrchestratorRef, Plan};

fn cron_params(
    name: &str,
    workspace_id: &str,
    team_id: Option<&str>,
    cwd: Option<&str>,
    role: Option<&str>,
    task: &str,
) -> CronCreateParams {
    CronCreateParams {
        name: name.into(),
        workspace_id: workspace_id.into(),
        team_id: team_id.map(str::to_string),
        detach_from_team: false,
        schedule: "0 0 * * *".into(),
        task: task.into(),
        description: None,
        agent: Some("fixture-agent".into()),
        model: None,
        reasoning_effort: None,
        cwd: cwd.map(str::to_string),
        role: role.map(str::to_string),
        skill: None,
        creator_tab_id: None,
        report_target_tab_id: None,
        enabled: Some(true),
        max_history: None,
        oneshot: None,
        jitter_max_ms: Some(0),
        tz: None,
        timeout_seconds: None,
        check: None,
    }
}

#[test]
fn move_team_relocates_record_members_sleeping_utility_plan_and_crons() {
    let temp = tempfile::tempdir().unwrap();
    let sauron_dir = temp.path().join("sauron");
    let rekap_dir = temp.path().join("rekap");
    let sauron_sub = sauron_dir.join("sub");
    std::fs::create_dir_all(&sauron_sub).unwrap();
    std::fs::create_dir_all(&rekap_dir).unwrap();
    let sauron_path = codeterm_paths::strip_verbatim_prefix(&sauron_dir.display().to_string());
    let sauron_sub_path = codeterm_paths::strip_verbatim_prefix(&sauron_sub.display().to_string());
    let rekap_path = codeterm_paths::strip_verbatim_prefix(&rekap_dir.display().to_string());
    let rekap_sub_path =
        codeterm_paths::strip_verbatim_prefix(&rekap_dir.join("sub").display().to_string());

    let (mut mux, orch) = MultiplexerState::new();
    let ws_a = mux.find_workspace_for_tab(&orch).unwrap();
    mux.rename_workspace(&ws_a, "Sauron").unwrap();
    mux.get_workspace_mut(&ws_a).unwrap().cwd = Some(sauron_path.clone());
    mux.set_orchestrator_role(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;

    let planner = mux.create_tab(&ws_a).unwrap();
    {
        let tab = mux.get_tab_mut(&planner).unwrap();
        tab.team_id = Some(team_id.clone());
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some("planner".into());
        tab.parent_tab_id = Some(orch.clone());
    }

    let sleeping_worker = mux.create_tab(&ws_a).unwrap();
    {
        let tab = mux.get_tab_mut(&sleeping_worker).unwrap();
        tab.team_id = Some(team_id.clone());
        tab.role = Some(AgentRole::Worker);
        tab.parent_tab_id = Some(orch.clone());
        tab.frozen = true;
        tab.sleep_reason = Some(SleepReason::Idle);
    }

    let utility = mux.create_tab(&ws_a).unwrap();
    {
        let tab = mux.get_tab_mut(&utility).unwrap();
        tab.team_id = Some(team_id.clone());
        tab.parent_tab_id = Some(orch.clone());
    }

    let ws_b = mux
        .create_workspace("Rekap".into(), Some(rekap_path.clone()))
        .id;

    let instance = open_instance_with_mux(temp.path(), mux);
    install_team_close_ports(&instance, temp.path());
    let svc = &instance.fixture.service;

    let mut plan = Plan::new(
        "Rekap migration".into(),
        sauron_path.clone(),
        OrchestratorRef::from_tab(&orch),
    );
    plan.team_id = Some(team_id.clone());
    svc.plan_store.save(&mut plan, 10).unwrap();
    let plan_id = plan.id.clone();
    svc.plan_store
        .add_task(
            &plan_id,
            codeterm_service_core::service::plan::NewTask {
                name: "Migrate".into(),
                ..Default::default()
            },
            11,
        )
        .unwrap();
    let mut plan = svc.plan_store.get(&plan_id).unwrap();
    plan.tasks[0].lane.tab_id = Some(sleeping_worker.clone());
    plan.tasks[0].lane.workspace_id = Some(ws_a.clone());
    plan.tasks[0].lane.workspace_name = Some("Sauron".into());
    svc.plan_store.save(&mut plan, 12).unwrap();

    let cron = svc.ext::<CronState>().clone();
    let curator_job = commit(&cron, |store| {
        let mut prepared = store.prepare_create(cron_params(
            &format!("curator:{plan_id}"),
            &ws_a,
            Some(&team_id),
            Some(&sauron_path),
            Some("curator"),
            &plan_id,
        ))?;
        prepared.value.protected = true;
        prepared.changes = vec![CronChange::Create(prepared.value.clone())];
        Ok(prepared)
    })
    .unwrap()
    .value;
    let team_job = commit(&cron, |store| {
        store.prepare_create(cron_params(
            "team-check",
            &ws_a,
            Some(&team_id),
            Some(&sauron_sub_path),
            None,
            "check status",
        ))
    })
    .unwrap()
    .value;
    let unrelated_job = commit(&cron, |store| {
        store.prepare_create(cron_params(
            "unrelated-check",
            &ws_a,
            None,
            Some(&sauron_path),
            None,
            "stay put",
        ))
    })
    .unwrap()
    .value;

    let result = svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::Human)
        .unwrap();

    assert_eq!(result.team.id, team_id);
    assert_eq!(result.team.workspace_id, ws_b);
    assert_eq!(result.from_workspace_id, ws_a);
    assert_eq!(result.to_workspace_id, ws_b);
    assert_eq!(result.moved_tabs.len(), 4);
    assert_eq!(result.updated_plans, vec![plan_id.clone()]);
    assert!(result.updated_crons.contains(&curator_job.id));
    assert!(result.updated_crons.contains(&team_job.id));
    assert!(!result.updated_crons.contains(&unrelated_job.id));

    {
        let mux = svc.mux.read();
        assert_eq!(mux.get_team(&team_id).unwrap().workspace_id, ws_b);
        assert_eq!(mux.team_workspace(&team_id).as_deref(), Some(ws_b.as_str()));
        assert!(mux.get_workspace(&ws_a).unwrap().tabs.is_empty());
        assert_eq!(mux.teams_for_workspace(&ws_a).count(), 0);
        assert_eq!(mux.teams_for_workspace(&ws_b).count(), 1);
        for member in [&orch, &planner, &sleeping_worker, &utility] {
            assert_eq!(
                mux.find_workspace_for_tab(member).as_deref(),
                Some(ws_b.as_str())
            );
            assert_eq!(
                mux.get_tab(member).unwrap().team_id.as_deref(),
                Some(team_id.as_str())
            );
        }
        assert!(mux.get_tab(&sleeping_worker).unwrap().frozen);
        assert_eq!(
            mux.get_tab(&sleeping_worker).unwrap().sleep_reason,
            Some(SleepReason::Idle)
        );
    }

    let moved_plan = svc.plan_store.get(&plan_id).unwrap();
    assert_eq!(
        codeterm_paths::normalize_cwd(&moved_plan.project_path),
        codeterm_paths::normalize_cwd(&rekap_path)
    );
    assert_eq!(
        moved_plan.tasks[0].lane.workspace_id.as_deref(),
        Some(ws_b.as_str())
    );
    assert_eq!(
        moved_plan.tasks[0].lane.workspace_name.as_deref(),
        Some("Rekap")
    );

    let store = cron.lock();
    let moved_curator = store.get(&curator_job.id).unwrap();
    assert_eq!(moved_curator.workspace_id, ws_b);
    assert_eq!(
        moved_curator
            .cwd
            .as_deref()
            .map(codeterm_paths::normalize_cwd),
        Some(codeterm_paths::normalize_cwd(&rekap_path))
    );
    let moved_team_job = store.get(&team_job.id).unwrap();
    assert_eq!(moved_team_job.workspace_id, ws_b);
    assert_eq!(
        moved_team_job
            .cwd
            .as_deref()
            .map(codeterm_paths::normalize_cwd),
        Some(codeterm_paths::normalize_cwd(&rekap_sub_path))
    );
    let kept_unrelated = store.get(&unrelated_job.id).unwrap();
    assert_eq!(kept_unrelated.workspace_id, ws_a);
    assert_eq!(kept_unrelated.cwd.as_deref(), Some(sauron_path.as_str()));
}

#[test]
fn move_team_allows_general_agent_and_refuses_workers_and_protected_destination() {
    let (mut mux, general_tab) = MultiplexerState::new();
    let general_ws = mux.find_workspace_for_tab(&general_tab).unwrap();
    mux.get_workspace_mut(&general_ws).unwrap().protected = true;
    {
        let tab = mux.get_tab_mut(&general_tab).unwrap();
        tab.protected = true;
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some(codeterm_types::agent::role_kind::builtins::GENERAL_AGENT.into());
    }

    let ws_a = mux.create_workspace("Source".into(), None).id;
    let ws_b = mux.create_workspace("Target".into(), None).id;
    let orch = mux.create_tab(&ws_a).unwrap();
    mux.set_orchestrator_role(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;
    let worker = mux.create_tab(&ws_a).unwrap();
    {
        let tab = mux.get_tab_mut(&worker).unwrap();
        tab.team_id = Some(team_id.clone());
        tab.role = Some(AgentRole::Worker);
    }

    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;

    assert!(svc
        .move_team(
            &team_id,
            &ws_b,
            TeamMutationCaller::AgentTab(worker.clone())
        )
        .is_err());
    assert!(svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::Unattributed)
        .is_err());
    let general_refusal = svc
        .move_team(
            &team_id,
            &general_ws,
            TeamMutationCaller::AgentTab(general_tab.clone()),
        )
        .unwrap_err();
    assert!(general_refusal.contains("General"), "{general_refusal}");

    let moved = svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::AgentTab(general_tab))
        .unwrap();
    assert_eq!(moved.team.workspace_id, ws_b);
    assert_eq!(
        svc.mux.read().find_workspace_for_tab(&orch).as_deref(),
        Some(ws_b.as_str())
    );
    assert_eq!(
        svc.mux.read().find_workspace_for_tab(&worker).as_deref(),
        Some(ws_b.as_str())
    );
}

#[test]
fn move_team_reconciles_already_split_team_when_tabs_were_moved_first() {
    let (mut mux, orch) = MultiplexerState::new();
    let ws_a = mux.find_workspace_for_tab(&orch).unwrap();
    let _keep = mux.create_tab(&ws_a).unwrap();
    mux.set_orchestrator_role(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;
    let worker = mux.create_tab(&ws_a).unwrap();
    mux.get_tab_mut(&worker).unwrap().team_id = Some(team_id.clone());
    let ws_b = mux.create_workspace("Target".into(), None).id;
    mux.move_tab(&worker, &ws_a, &ws_b).unwrap();

    let fixture = ServiceFixture::new(mux);
    let moved = fixture
        .service
        .move_team(&team_id, &ws_b, TeamMutationCaller::Human)
        .unwrap();

    assert_eq!(moved.moved_tabs, vec![orch.clone()]);
    assert_eq!(moved.team.workspace_id, ws_b);
    let mux = fixture.service.mux.read();
    assert_eq!(
        mux.find_workspace_for_tab(&orch).as_deref(),
        Some(ws_b.as_str())
    );
    assert_eq!(
        mux.find_workspace_for_tab(&worker).as_deref(),
        Some(ws_b.as_str())
    );
    assert_eq!(mux.teams_for_workspace(&ws_a).count(), 0);
}

#[test]
fn non_member_team_authority_refusal_names_authorized_manager() {
    let (mut mux, guide) = MultiplexerState::new();
    let ws = mux.find_workspace_for_tab(&guide).unwrap();
    let verdi = mux.create_tab(&ws).unwrap();
    mux.get_tab_mut(&verdi).unwrap().title = "Verdi".into();
    mux.set_orchestrator_role(&verdi).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&verdi).unwrap().team_id;

    let error =
        crate::team::authorize_team_manager(&mux, &team_id, &TeamMutationCaller::AgentTab(guide))
            .unwrap_err();
    assert!(error.contains("is not a member of Team"), "{error}");
    assert!(error.contains("Verdi"), "{error}");
    assert!(error.contains(&verdi), "{error}");
}

#[test]
fn move_team_rolls_back_mux_on_plan_relocation_failure_and_allows_retry() {
    let temp = tempfile::tempdir().unwrap();
    let sauron_dir = temp.path().join("sauron");
    let rekap_dir = temp.path().join("rekap");
    std::fs::create_dir_all(&sauron_dir).unwrap();
    std::fs::create_dir_all(&rekap_dir).unwrap();
    let sauron_path = codeterm_paths::strip_verbatim_prefix(&sauron_dir.display().to_string());
    let rekap_path = codeterm_paths::strip_verbatim_prefix(&rekap_dir.display().to_string());

    let (mut mux, orch) = MultiplexerState::new();
    let ws_a = mux.find_workspace_for_tab(&orch).unwrap();
    mux.rename_workspace(&ws_a, "Sauron").unwrap();
    mux.get_workspace_mut(&ws_a).unwrap().cwd = Some(sauron_path.clone());
    mux.set_orchestrator_role(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;
    let worker = mux.create_tab(&ws_a).unwrap();
    mux.get_tab_mut(&worker).unwrap().team_id = Some(team_id.clone());
    let ws_b = mux
        .create_workspace("Rekap".into(), Some(rekap_path.clone()))
        .id;

    let instance = open_instance_with_mux(temp.path(), mux);
    install_team_close_ports(&instance, temp.path());
    let svc = &instance.fixture.service;

    let mut plan = Plan::new(
        "Rollback test".into(),
        sauron_path.clone(),
        OrchestratorRef::from_tab(&orch),
    );
    plan.team_id = Some(team_id.clone());
    svc.plan_store.save(&mut plan, 10).unwrap();
    let plan_id = plan.id.clone();

    let cron = svc.ext::<CronState>().clone();
    let team_job = commit(&cron, |store| {
        store.prepare_create(cron_params(
            "team-check",
            &ws_a,
            Some(&team_id),
            Some(&sauron_path),
            None,
            "check",
        ))
    })
    .unwrap()
    .value;

    // Inject a deterministic SQLite failure on plan relocation.
    let db_path = temp.path().join(".domios").join("plans.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_plan_relocate BEFORE UPDATE ON plans \
         BEGIN SELECT RAISE(ABORT, 'injected plan failure'); END;",
    )
    .unwrap();

    let err = svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::Human)
        .unwrap_err();
    assert!(err.contains("injected plan failure"), "{err}");
    assert!(err.contains("rolled back"), "{err}");

    {
        let mux = svc.mux.read();
        assert_eq!(mux.get_team(&team_id).unwrap().workspace_id, ws_a);
        assert_eq!(
            mux.find_workspace_for_tab(&orch).as_deref(),
            Some(ws_a.as_str())
        );
        assert_eq!(
            mux.find_workspace_for_tab(&worker).as_deref(),
            Some(ws_a.as_str())
        );
    }
    assert_eq!(cron.lock().get(&team_job.id).unwrap().workspace_id, ws_a);

    // Clearing the failure allows a clean retry to move everything.
    conn.execute_batch("DROP TRIGGER fail_plan_relocate;")
        .unwrap();
    drop(conn);

    let moved = svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::Human)
        .unwrap();
    assert_eq!(moved.team.workspace_id, ws_b);
    assert_eq!(moved.updated_plans, vec![plan_id.clone()]);
    assert_eq!(moved.updated_crons, vec![team_job.id.clone()]);
    assert_eq!(
        codeterm_paths::normalize_cwd(&svc.plan_store.get(&plan_id).unwrap().project_path),
        codeterm_paths::normalize_cwd(&rekap_path)
    );
}

#[test]
fn move_team_leaves_outside_repo_and_archived_plans_unchanged_with_warning_and_refuses_same_workspace(
) {
    let temp = tempfile::tempdir().unwrap();
    let sauron_dir = temp.path().join("sauron");
    let rekap_dir = temp.path().join("rekap");
    let other_repo_dir = temp.path().join("other-repo");
    std::fs::create_dir_all(&sauron_dir).unwrap();
    std::fs::create_dir_all(&rekap_dir).unwrap();
    std::fs::create_dir_all(&other_repo_dir).unwrap();
    let sauron_path = codeterm_paths::strip_verbatim_prefix(&sauron_dir.display().to_string());
    let rekap_path = codeterm_paths::strip_verbatim_prefix(&rekap_dir.display().to_string());
    let other_repo_path =
        codeterm_paths::strip_verbatim_prefix(&other_repo_dir.display().to_string());

    let (mut mux, orch) = MultiplexerState::new();
    let ws_a = mux.find_workspace_for_tab(&orch).unwrap();
    mux.rename_workspace(&ws_a, "Sauron").unwrap();
    mux.get_workspace_mut(&ws_a).unwrap().cwd = Some(sauron_path.clone());
    mux.set_orchestrator_role(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;
    let ws_b = mux
        .create_workspace("Rekap".into(), Some(rekap_path.clone()))
        .id;

    let instance = open_instance_with_mux(temp.path(), mux);
    let svc = &instance.fixture.service;

    // Refuses same-workspace move.
    let same_err = svc
        .move_team(&team_id, &ws_a, TeamMutationCaller::Human)
        .unwrap_err();
    assert!(same_err.contains("already in workspace"), "{same_err}");

    let mut outside_plan = Plan::new(
        "External repo plan".into(),
        other_repo_path.clone(),
        OrchestratorRef::from_tab(&orch),
    );
    outside_plan.team_id = Some(team_id.clone());
    svc.plan_store.save(&mut outside_plan, 10).unwrap();
    let outside_id = outside_plan.id.clone();

    let mut archived_plan = Plan::new(
        "Archived plan".into(),
        sauron_path.clone(),
        OrchestratorRef::from_tab(&orch),
    );
    archived_plan.team_id = Some(team_id.clone());
    archived_plan.status = codeterm_service_core::plan::PlanStatus::Archived;
    svc.plan_store.save(&mut archived_plan, 11).unwrap();
    let archived_id = archived_plan.id.clone();

    let result = svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::Human)
        .unwrap();

    assert_eq!(result.team.workspace_id, ws_b);
    assert!(
        result
            .warnings
            .iter()
            .any(|warning| warning.contains(&outside_id) && warning.contains("outside")),
        "{:?}",
        result.warnings
    );
    assert_eq!(
        codeterm_paths::normalize_cwd(&svc.plan_store.get(&outside_id).unwrap().project_path),
        codeterm_paths::normalize_cwd(&other_repo_path)
    );
    assert_eq!(
        codeterm_paths::normalize_cwd(&svc.plan_store.get(&archived_id).unwrap().project_path),
        codeterm_paths::normalize_cwd(&sauron_path)
    );
}

#[test]
fn destination_selector_prefers_exact_workspace_name_over_id_prefix() {
    let (mut mux, first_tab) = MultiplexerState::new();
    let first_ws = mux.find_workspace_for_tab(&first_tab).unwrap();
    let prefix = first_ws.chars().take(4).collect::<String>();
    let named_ws = mux.create_workspace(prefix.clone(), None).id;

    let resolved = resolve_destination_workspace(&mux, &prefix).unwrap();
    assert_eq!(resolved, named_ws);
}

#[test]
fn move_team_rebases_subfolder_plan_and_canonical_repo_root() {
    let temp = tempfile::tempdir().unwrap();
    let instance_dir = temp.path().join("instance");
    let repo_a = temp.path().join("repo_a");
    let repo_a_sub = repo_a.join("sub");
    let repo_b = temp.path().join("repo_b");
    let repo_b_sub = repo_b.join("sub");
    std::fs::create_dir_all(&instance_dir).unwrap();
    std::fs::create_dir_all(&repo_a_sub).unwrap();
    std::fs::create_dir_all(&repo_b_sub).unwrap();
    for repo in [&repo_a, &repo_b] {
        let out = codeterm_service_core::process_util::git_command()
            .current_dir(repo)
            .arg("init")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git init failed in {}: {}",
            repo.display(),
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let repo_a_root = codeterm_paths::strip_verbatim_prefix(&repo_a.display().to_string());
    let repo_a_sub_path = codeterm_paths::strip_verbatim_prefix(&repo_a_sub.display().to_string());
    let repo_b_root = codeterm_paths::strip_verbatim_prefix(&repo_b.display().to_string());
    let repo_b_sub_path = codeterm_paths::strip_verbatim_prefix(&repo_b_sub.display().to_string());

    let (mut mux, orch) = MultiplexerState::new();
    let ws_a = mux.find_workspace_for_tab(&orch).unwrap();
    mux.rename_workspace(&ws_a, "RepoA").unwrap();
    mux.get_workspace_mut(&ws_a).unwrap().cwd = Some(repo_a_sub_path.clone());
    mux.set_orchestrator_role(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;
    let ws_b = mux
        .create_workspace("RepoB".into(), Some(repo_b_sub_path.clone()))
        .id;

    // Keep the fixture store out of repo ancestors so .codeterm-test-project-root does not
    // short-circuit project_root() before Git repo-root resolution runs.
    let instance = open_instance_with_mux(&instance_dir, mux);
    let svc = &instance.fixture.service;

    assert_eq!(
        codeterm_paths::normalize_cwd(
            &codeterm_plan::service_plan::paths::project_root(&repo_a_sub)
                .display()
                .to_string(),
        ),
        codeterm_paths::normalize_cwd(&repo_a_root)
    );
    assert_eq!(
        codeterm_paths::normalize_cwd(
            &codeterm_plan::service_plan::paths::project_root(&repo_b_sub)
                .display()
                .to_string(),
        ),
        codeterm_paths::normalize_cwd(&repo_b_root)
    );

    let mut plan = Plan::new(
        "Subfolder plan".into(),
        repo_a_sub_path.clone(),
        OrchestratorRef::from_tab(&orch),
    );
    plan.canonical_project_path = repo_a_root;
    plan.team_id = Some(team_id.clone());
    svc.plan_store.save(&mut plan, 10).unwrap();
    let plan_id = plan.id.clone();

    let result = svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::Human)
        .unwrap();

    assert!(result.warnings.is_empty(), "{:?}", result.warnings);
    assert_eq!(result.updated_plans, vec![plan_id.clone()]);
    let moved_plan = svc.plan_store.get(&plan_id).unwrap();
    assert_eq!(
        codeterm_paths::normalize_cwd(&moved_plan.project_path),
        codeterm_paths::normalize_cwd(&repo_b_sub_path)
    );
    assert_eq!(
        codeterm_paths::normalize_cwd(&moved_plan.canonical_project_path),
        codeterm_paths::normalize_cwd(&repo_b_root)
    );
}

#[test]
fn move_team_cron_failure_restores_exact_empty_project_and_untouched_destination_lane() {
    let temp = tempfile::tempdir().unwrap();
    let sauron_dir = temp.path().join("sauron");
    let rekap_dir = temp.path().join("rekap");
    std::fs::create_dir_all(&sauron_dir).unwrap();
    std::fs::create_dir_all(&rekap_dir).unwrap();
    let sauron_path = codeterm_paths::strip_verbatim_prefix(&sauron_dir.display().to_string());
    let rekap_path = codeterm_paths::strip_verbatim_prefix(&rekap_dir.display().to_string());

    let (mut mux, orch) = MultiplexerState::new();
    let ws_a = mux.find_workspace_for_tab(&orch).unwrap();
    mux.rename_workspace(&ws_a, "Sauron").unwrap();
    mux.get_workspace_mut(&ws_a).unwrap().cwd = Some(sauron_path.clone());
    mux.set_orchestrator_role(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;
    let worker_a = mux.create_tab(&ws_a).unwrap();
    mux.get_tab_mut(&worker_a).unwrap().team_id = Some(team_id.clone());
    let ws_b = mux.create_workspace("Rekap".into(), Some(rekap_path)).id;
    let worker_b = mux.create_tab(&ws_b).unwrap();
    mux.get_tab_mut(&worker_b).unwrap().team_id = Some(team_id.clone());

    let instance = open_instance_with_mux(temp.path(), mux);
    install_team_close_ports(&instance, temp.path());
    let svc = &instance.fixture.service;

    // Plan starts with an empty project_path and two tasks: one on ws_a and one already on ws_b.
    let mut plan = Plan::new(
        "Exact restore test".into(),
        String::new(),
        OrchestratorRef::from_tab(&orch),
    );
    plan.canonical_project_path = String::new();
    plan.team_id = Some(team_id.clone());
    svc.plan_store.save(&mut plan, 10).unwrap();
    let plan_id = plan.id.clone();
    svc.plan_store
        .add_task(
            &plan_id,
            codeterm_service_core::service::plan::NewTask {
                name: "Task in source".into(),
                ..Default::default()
            },
            11,
        )
        .unwrap();
    svc.plan_store
        .add_task(
            &plan_id,
            codeterm_service_core::service::plan::NewTask {
                name: "Task already in destination".into(),
                ..Default::default()
            },
            12,
        )
        .unwrap();
    let mut plan = svc.plan_store.get(&plan_id).unwrap();
    plan.tasks[0].lane.tab_id = Some(worker_a.clone());
    plan.tasks[0].lane.workspace_id = Some(ws_a.clone());
    plan.tasks[0].lane.workspace_name = Some("Sauron".into());
    plan.tasks[1].lane.tab_id = Some(worker_b.clone());
    plan.tasks[1].lane.workspace_id = Some(ws_b.clone());
    plan.tasks[1].lane.workspace_name = Some("Rekap".into());
    svc.plan_store.save(&mut plan, 13).unwrap();

    let cron = svc.ext::<CronState>().clone();
    let team_job = commit(&cron, |store| {
        store.prepare_create(cron_params(
            "team-check",
            &ws_a,
            Some(&team_id),
            Some(&sauron_path),
            None,
            "check",
        ))
    })
    .unwrap()
    .value;

    // Inject a deterministic SQLite failure on cron patch commit.
    let state_db = temp.path().join("storage").join("state.db");
    let conn = rusqlite::Connection::open(&state_db).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_cron_relocate BEFORE UPDATE ON cron_jobs \
         BEGIN SELECT RAISE(ABORT, 'injected cron failure'); END;",
    )
    .unwrap();

    let err = svc
        .move_team(&team_id, &ws_b, TeamMutationCaller::Human)
        .unwrap_err();
    assert!(err.contains("injected cron failure"), "{err}");
    assert!(err.contains("rolled back"), "{err}");

    {
        let mux = svc.mux.read();
        assert_eq!(mux.get_team(&team_id).unwrap().workspace_id, ws_a);
        assert_eq!(
            mux.find_workspace_for_tab(&orch).as_deref(),
            Some(ws_a.as_str())
        );
        assert_eq!(
            mux.find_workspace_for_tab(&worker_a).as_deref(),
            Some(ws_a.as_str())
        );
        assert_eq!(
            mux.find_workspace_for_tab(&worker_b).as_deref(),
            Some(ws_b.as_str())
        );
    }
    assert_eq!(cron.lock().get(&team_job.id).unwrap().workspace_id, ws_a);

    let restored = svc.plan_store.get(&plan_id).unwrap();
    assert_eq!(restored.project_path, "");
    assert_eq!(restored.canonical_project_path, "");
    assert_eq!(
        restored.tasks[0].lane.workspace_id.as_deref(),
        Some(ws_a.as_str())
    );
    assert_eq!(
        restored.tasks[0].lane.workspace_name.as_deref(),
        Some("Sauron")
    );
    assert_eq!(
        restored.tasks[1].lane.workspace_id.as_deref(),
        Some(ws_b.as_str())
    );
    assert_eq!(
        restored.tasks[1].lane.workspace_name.as_deref(),
        Some("Rekap")
    );
}
