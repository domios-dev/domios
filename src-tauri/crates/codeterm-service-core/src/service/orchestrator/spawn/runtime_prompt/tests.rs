use super::*;
use crate::service::role_preset::{FragmentSource, PresetFragment};

#[test]
fn fresh_read_only_manager_keeps_assignment_while_applying_reporting_authority() {
    const BRIEF: &str = "fragment-81α\n$opaque `x` {brief}";
    let mut params = SpawnAgentParams {
        role: Some("Manager".into()),
        role_profile: Some("planner".into()),
        task: Some(BRIEF.into()),
        ..Default::default()
    };
    let prompt = compose_runtime_system_prompt(&mut params).unwrap();
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.role = Some(AgentRole::Manager);
    tab.role_profile = Some("planner".into());
    tab.agent_type = Some("opaque-runtime".into());
    tab.session_binding_nonce = Some("opaque-nonce".into());
    tab.agent_runtime_config = Some(serde_json::json!({"systemPrompt":prompt}));
    tab.restorable_launch.execution_sandbox = Some(codeterm_types::plan::ExecutionSandboxPolicy {
        intent: crate::plan::ExecutionIntent::ReadOnly,
        cwd: String::new(),
        launch_args: vec![],
        runtime_mode: Some("opaque-mode".into()),
        writable_roots: vec![],
        environment: Default::default(),
    });
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    ensure_tab_runtime_prompt(&fixture.service, &id).unwrap();
    let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let actual = tab.agent_runtime_config.as_ref().unwrap()["systemPrompt"]
        .as_str()
        .unwrap();
    assert_eq!(actual.matches(BRIEF).count(), 1);
    assert_eq!(
        actual
            .matches(crate::prompts::READ_ONLY_WORKER_GUIDANCE.trim())
            .count(),
        1
    );
    assert!(!actual.contains(crate::prompts::AGENT_PAD_RULE.trim()));
    assert!(tab.pending_delivery.is_none());
}

#[test]
fn general_runtime_prompt_preserves_fresh_context_and_rebuilds_restored_identity() {
    const CONTEXT: &str = "fragment-a19\nfragment-b72 λ $() `opaque`";
    for (restored, supplied) in [
        (false, Some(CONTEXT)),
        (true, Some(CONTEXT)),
        (false, None),
        (false, Some("  ")),
    ] {
        let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        crate::service::general_agent::identity::apply_general_agent_kind(tab);
        tab.agent_type = Some("opaque-runtime-provider".into());
        tab.session_binding_nonce = Some("opaque-nonce".into());
        tab.restored_from_snapshot = restored;
        tab.agent_runtime_config = Some(serde_json::json!({"systemPrompt":supplied}));
        let fixture = crate::service::test_fixture::ServiceFixture::new(mux);

        ensure_tab_runtime_prompt(&fixture.service, &id).unwrap();

        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        let prompt = tab.agent_runtime_config.as_ref().unwrap()["systemPrompt"]
            .as_str()
            .unwrap();
        if !restored && supplied == Some(CONTEXT) {
            assert_eq!(prompt, CONTEXT);
        } else {
            assert!(!prompt.trim().is_empty());
            assert_ne!(prompt, CONTEXT);
        }
        assert!(tab.pending_delivery.is_none());
    }
}

#[test]
fn read_only_runtime_brief_selects_the_stdin_reporting_fragment_once() {
    let mut params = SpawnAgentParams {
        role: Some("Worker".into()),
        execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
        task: Some("opaque-assignment".into()),
        ..Default::default()
    };
    let prompt = compose_runtime_system_prompt(&mut params).unwrap();
    assert_eq!(
        prompt
            .matches(crate::prompts::READ_ONLY_WORKER_GUIDANCE.trim())
            .count(),
        1
    );
    assert!(!prompt.contains(crate::prompts::AGENT_PAD_RULE.trim()));
    assert_eq!(prompt.matches("opaque-assignment").count(), 1);
}

fn opaque_fragments() -> RuntimeFragments<'static> {
    RuntimeFragments {
        primer: "opaque-primer",
        plugins: Some("opaque-plugins"),
        core_apps: None,
        authority: "opaque-authority",
        context: "opaque-context",
        pad: "opaque-pad",
        rendering: "opaque-rendering",
    }
}

#[test]
fn every_runtime_role_composes_opaque_identity_after_primer_without_residue() {
    for (role, kind) in [
        (AgentRole::Manager, "orchestrator"),
        (AgentRole::Manager, "planner"),
        (AgentRole::Manager, "cartographer"),
        (AgentRole::Manager, "watcher"),
        (AgentRole::Manager, "general_agent"),
        (AgentRole::Manager, "opaque-manager-kind"),
        (AgentRole::Worker, "worker"),
        (AgentRole::Worker, "opaque-worker-kind"),
    ] {
        let contract = format!("opaque-contract-{kind}");
        let preset = RolePreset {
            role,
            kind_id: kind.into(),
            label: format!("opaque-label-{kind}"),
            fragments: vec![PresetFragment {
                source: FragmentSource::Host,
                text: contract.clone(),
            }],
        };
        let params = SpawnAgentParams {
            task: Some("opaque-assignment".into()),
            system_prompt: Some("opaque-overlay".into()),
            ..Default::default()
        };
        let prompt = compose_with(&params, Some(&preset), None, opaque_fragments());
        for fragment in [
            "opaque-primer",
            "opaque-plugins",
            "opaque-authority",
            &contract,
            "opaque-context",
            "opaque-pad",
            "opaque-rendering",
            "opaque-assignment",
            "opaque-overlay",
        ] {
            assert_eq!(prompt.matches(fragment).count(), 1, "{kind}: {fragment}");
        }
        assert!(prompt.find("opaque-primer") < prompt.find(&contract));
        assert!(prompt.find(&contract) < prompt.find("opaque-assignment"));
        assert!(!prompt.contains('{'));
        assert!(!prompt.contains('}'));
    }
}

#[test]
fn manager_bootstrap_and_overlay_are_each_delivered_once_with_assignment() {
    let mut params = SpawnAgentParams {
        role: Some("Manager".into()),
        role_profile: Some("planner".into()),
        task: Some("opaque-assignment".into()),
        system_prompt: Some("opaque-overlay".into()),
        ..Default::default()
    };
    let prompt = compose_with(&params, None, Some("opaque-bootstrap"), opaque_fragments());
    assert_eq!(prompt.matches("opaque-bootstrap").count(), 1);
    assert_eq!(prompt.matches("opaque-assignment").count(), 1);
    assert!(prompt.find("opaque-primer") < prompt.find("opaque-bootstrap"));
    assert!(prompt.find("opaque-bootstrap") < prompt.find("opaque-assignment"));
    let prompt = compose_runtime_system_prompt(&mut params).unwrap();
    assert_eq!(prompt.matches("opaque-assignment").count(), 1);
    assert_eq!(params.task.as_deref(), Some("opaque-assignment"));
    params.system_prompt = Some(prompt.clone());
    assert_eq!(compose_runtime_system_prompt(&mut params), Some(prompt));
}

#[test]
fn worker_runtime_keeps_personality_executor_guidance_and_brief() {
    let identity = crate::service::plan::worker_identity::compose_worker_identity_contract(
        Some("opaque-personality"),
        Some("opaque-guidance"),
        Some("opaque-executor"),
        "opaque-task-name",
    );
    let mut params = SpawnAgentParams {
        role: Some("Worker".into()),
        task: Some(
            crate::service::plan::worker_identity::attach_worker_identity(
                &identity,
                "opaque-brief",
            ),
        ),
        ..Default::default()
    };
    let prompt = compose_runtime_system_prompt(&mut params).unwrap();
    for fragment in [
        "opaque-personality",
        "opaque-executor",
        "opaque-guidance",
        "opaque-brief",
    ] {
        assert_eq!(prompt.matches(fragment).count(), 1);
    }
    assert!(
        prompt.find(crate::prompts::AGENT_CODETERM_PRIMER.trim())
            < prompt.find("opaque-personality")
    );
    assert!(params.task.unwrap().contains("opaque-brief"));
}

#[test]
fn taskless_runtime_preserves_idle_kickoff_parity() {
    let mut params = SpawnAgentParams {
        role: Some("Worker".into()),
        ..Default::default()
    };
    assert!(compose_runtime_system_prompt(&mut params)
        .unwrap()
        .contains(ROLE_AUTHORITY));
    assert!(params.task.is_none());
}

#[test]
fn runtime_planner_spawn_config_carries_assignment_and_plan_identity() {
    const ASSIGNMENT: &str = " \tfragment-97α\r\n$opaque `x` \\\" {task}\ntrailing\t ";
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("opaque-project".into(), None);
    let owner = mux.create_tab(&workspace.id).unwrap();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let plan = fixture
        .service
        .plan_store
        .create_plan_for_team(
            "opaque-plan-title".into(),
            fixture.temp.path().display().to_string(),
            crate::plan::OrchestratorRef::from_tab(&owner),
            "opaque-team".into(),
            vec![],
            1,
        )
        .unwrap();
    let mut params = SpawnAgentParams {
        agent: Some("runtime-fixture".into()),
        role: Some("Manager".into()),
        role_profile: Some("planner".into()),
        plan_id: Some(plan.id.clone()),
        task: Some(ASSIGNMENT.into()),
        ..Default::default()
    };
    prepare_runtime_identity(&fixture.service, &mut params).unwrap();
    params.system_prompt = compose_runtime_system_prompt(&mut params);
    let registry =
        crate::service::spawn_capability::test_backend::registry_with_runtime("runtime-fixture");
    let spec =
        crate::service::spawn::SpawnTabSpec::from_agent_params_with_chatbackends(&registry, params);
    let crate::service::spawn::TabCommand::ChatBackend { config, .. } = &spec.command else {
        panic!("runtime route absent");
    };
    let prompt = config["hostSystemPrompt"].as_str().unwrap();
    assert_eq!(prompt.matches(ASSIGNMENT).count(), 1);
    assert!(prompt.contains(&plan.id));
    assert!(prompt.contains("opaque-team"));
    assert!(prompt.contains(
        crate::service::builtin_roles::builtin_prose("planner")
            .unwrap()
            .trim()
    ));
    assert!(prompt.contains(ROLE_AUTHORITY));
    let kickoff = spec
        .chatbackend_launch
        .as_ref()
        .unwrap()
        .agent
        .task
        .as_deref()
        .unwrap();
    assert_eq!(kickoff.matches(ASSIGNMENT).count(), 1);
    assert!(kickoff.contains(&owner));
}

#[test]
fn roleless_system_overlay_cannot_supply_a_different_tab_role() {
    let mut params = SpawnAgentParams {
        system_prompt: Some("opaque-project-overlay".into()),
        ..Default::default()
    };
    let prompt = compose_runtime_system_prompt(&mut params).unwrap();
    assert_eq!(prompt.matches("opaque-project-overlay").count(), 1);
    assert_eq!(prompt.matches(ROLE_AUTHORITY).count(), 1);
    assert!(params.task.is_none());
}

#[test]
fn restored_runtime_identity_is_persisted_once_without_fabricating_kickoff() {
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("opaque-workspace".into(), None);
    let tab_id = mux.create_tab(&workspace.id).unwrap();
    let target = mux.get_tab_mut(&tab_id).unwrap();
    target.restored_from_snapshot = true;
    target.agent_type = Some("runtime-fixture".into());
    target.role = Some(AgentRole::Manager);
    target.role_profile = Some("planner".into());
    target.session_binding_nonce = Some("opaque-nonce".into());
    target.agent_session_id = Some("opaque-thread".into());
    target.restorable_launch.identity_instructions = Some("opaque-saved-identity".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    ensure_tab_runtime_prompt(&fixture.service, &tab_id).unwrap();
    let first = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    let prompt = first.agent_runtime_config.as_ref().unwrap()["systemPrompt"]
        .as_str()
        .unwrap();
    assert_eq!(prompt.matches("opaque-saved-identity").count(), 0);
    assert_eq!(
        prompt
            .matches(
                crate::service::builtin_roles::builtin_prose("planner")
                    .unwrap()
                    .trim()
            )
            .count(),
        1
    );
    assert!(first.pending_delivery.is_none());
    assert_eq!(first.agent_session_id.as_deref(), Some("opaque-thread"));
    ensure_tab_runtime_prompt(&fixture.service, &tab_id).unwrap();
    let second = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    assert_eq!(first.agent_runtime_config, second.agent_runtime_config);
    assert!(second.pending_delivery.is_none());
}

#[test]
fn restored_manager_prompt_uses_its_live_team_instead_of_cached_identity() {
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("opaque-workspace".into(), None);
    let tab_id = mux.create_tab(&workspace.id).unwrap();
    let live_team = "team_live_7f3a";
    let stale_team = "team_stale_91c2";
    let target = mux.get_tab_mut(&tab_id).unwrap();
    target.restored_from_snapshot = true;
    target.agent_type = Some("runtime-fixture".into());
    target.role = Some(AgentRole::Manager);
    target.role_profile = Some("orchestrator".into());
    target.team_id = Some(live_team.into());
    target.session_binding_nonce = Some("opaque-nonce".into());
    target.agent_runtime_config = Some(serde_json::json!({
        "systemPrompt": format!("{ROLE_AUTHORITY} {stale_team}"),
    }));
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);

    ensure_tab_runtime_prompt(&fixture.service, &tab_id).unwrap();

    let prompt = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .agent_runtime_config
        .as_ref()
        .unwrap()["systemPrompt"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(prompt.contains(live_team));
    assert!(!prompt.contains(stale_team));
}

#[test]
fn restored_runtime_worker_keeps_its_saved_persona_once() {
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("opaque-workspace".into(), None);
    let tab_id = mux.create_tab(&workspace.id).unwrap();
    let target = mux.get_tab_mut(&tab_id).unwrap();
    target.restored_from_snapshot = true;
    target.agent_type = Some("runtime-fixture".into());
    target.role = Some(AgentRole::Worker);
    target.session_binding_nonce = Some("opaque-nonce".into());
    target.restorable_launch.identity_instructions = Some("opaque-worker-persona".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    ensure_tab_runtime_prompt(&fixture.service, &tab_id).unwrap();
    let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    let prompt = tab.agent_runtime_config.as_ref().unwrap()["systemPrompt"]
        .as_str()
        .unwrap();
    assert_eq!(prompt.matches("opaque-worker-persona").count(), 1);
    assert_eq!(prompt.matches(ROLE_AUTHORITY).count(), 1);
}

#[test]
fn runtime_prompt_filters_core_apps_by_manager_vs_worker_audience() {
    use include_dir::{Dir, DirEntry, File};

    static MGR_ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new(
            "rt-mgr/domios-app.json",
            br#"{"title":"Runtime Mgr","description":"Manager board","icon":"layout","audience":"managers"}"#,
        )),
        DirEntry::File(File::new("rt-mgr/index.html", b"<html></html>")),
    ];
    static ALL_ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new(
            "rt-all/domios-app.json",
            br#"{"title":"Runtime All","description":"All-agent helper","icon":"box","audience":"all"}"#,
        )),
        DirEntry::File(File::new("rt-all/index.html", b"<html></html>")),
    ];
    static ROOT: Dir<'static> = Dir::new(
        "",
        &[
            DirEntry::Dir(Dir::new("rt-mgr", MGR_ENTRIES)),
            DirEntry::Dir(Dir::new("rt-all", ALL_ENTRIES)),
        ],
    );

    let _guard = crate::service::workspace_apps::core_apps::install_for_test(
        &[
            (
                "rt-mgr",
                "0000000000000000000000000000000000000000000000000000000000000000",
            ),
            (
                "rt-all",
                "1111111111111111111111111111111111111111111111111111111111111111",
            ),
        ],
        &ROOT,
    );

    let mut manager_params = SpawnAgentParams {
        role: Some("Manager".into()),
        role_profile: Some("planner".into()),
        ..Default::default()
    };
    let manager_prompt = compose_runtime_system_prompt(&mut manager_params).unwrap();
    assert!(manager_prompt.contains("rt-mgr"));
    assert!(manager_prompt.contains("rt-all"));

    let mut roleless_params = SpawnAgentParams::default();
    let roleless_prompt = compose_runtime_system_prompt(&mut roleless_params).unwrap();
    assert!(roleless_prompt.contains("rt-mgr"));
    assert!(roleless_prompt.contains("rt-all"));

    let mut worker_params = SpawnAgentParams {
        role: Some("Worker".into()),
        ..Default::default()
    };
    let worker_prompt = compose_runtime_system_prompt(&mut worker_params).unwrap();
    assert!(!worker_prompt.contains("rt-mgr"));
    assert!(worker_prompt.contains("rt-all"));
}

#[test]
fn manager_binding_rewrites_full_and_host_only_layers_from_one_original_identity() {
    let (fixture, plan, _, owner) = crate::service::plan_authority::test_fixture::fixture();
    let tab = owner.tab_id.as_deref().unwrap();
    let mut params = SpawnAgentParams {
        role: Some("Manager".into()),
        role_profile: Some("planner".into()),
        system_prompt: Some("opaque-custom-739".into()),
        manager_bootstrap: Some(crate::service::role_identity::ManagerBootstrapInputs {
            role: "Orchestrator".into(),
            role_kind: "orchestrator".into(),
            team_id: "old-team-19".into(),
            team_name: "old-name-71".into(),
            plan_id: plan,
            project: "opaque-project".into(),
            coordination: None,
        }),
        ..Default::default()
    };
    params.system_prompt = compose_runtime_system_prompt(&mut params);
    let previous = params.manager_bootstrap.as_ref().unwrap().compose();
    let full = params.system_prompt.clone().unwrap();
    let host = params
        .chatbackend_prompt_layers
        .as_ref()
        .unwrap()
        .host_system_prompt
        .clone()
        .unwrap();
    bind_manager_launch_identity(&fixture.service, tab, &mut params).unwrap();
    let current = params.manager_bootstrap.as_ref().unwrap().compose();
    assert_ne!(previous, current);
    assert_eq!(
        params.manager_bootstrap.as_ref().unwrap().team_id,
        fixture
            .service
            .mux
            .read()
            .get_tab(tab)
            .unwrap()
            .team_id
            .as_deref()
            .unwrap()
    );
    assert_eq!(
        params.system_prompt.as_deref(),
        Some(full.replacen(&previous, &current, 1).as_str())
    );
    let layers = params.chatbackend_prompt_layers.as_ref().unwrap();
    assert_eq!(
        layers.host_system_prompt.as_deref(),
        Some(host.replacen(&previous, &current, 1).as_str())
    );
    assert_eq!(layers.custom_prompt.as_deref(), Some("opaque-custom-739"));
    assert!(!layers
        .host_system_prompt
        .as_ref()
        .unwrap()
        .contains("opaque-custom-739"));
}
