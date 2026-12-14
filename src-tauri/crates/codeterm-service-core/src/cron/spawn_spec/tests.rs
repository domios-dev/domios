use super::*;
use crate::service::spawn::{AgentSpawnSpec, TabCommand};
use crate::service::spawn_capability::test_backend::registry_with_spawnable;

const TASK: &str = "sweep the release lane and report";

fn inputs(agent: &str) -> CronSpawnInputs {
    CronSpawnInputs {
        job_id: "job-7".into(),
        run_id: "run-7".into(),
        job_name: "nightly".into(),
        agent: agent.into(),
        launch_profile: None,
        model: Some("some-model".into()),
        reasoning_effort: None,
        task_text: TASK.into(),
        role: None,
        cwd: Some("/lane".into()),
        workspace_id: Some("ws-1".into()),
        team_id: Some("team-1".into()),
        creator_tab_id: Some("tab-creator".into()),
        report_target_tab_id: Some("tab-report".into()),
    }
}

fn expected_pty_spec() -> SpawnTabSpec {
    SpawnTabSpec {
        shell: None,
        workspace_id: Some("ws-1".into()),
        parent_tab_id: None,
        team_id: Some("team-1".into()),
        creator_tab_id: Some("tab-creator".into()),
        detach_from_team: false,
        purpose: Default::default(),
        cwd: Some("/lane".into()),
        title: Some("Cron".into()),
        description: Some("nightly".into()),
        task_description_managed: false,
        icon: None,
        cmd: None,
        resume_lost_command: false,
        visibility: TabVisibility::Hidden,
        audience: TabAudience::UserOwnedAutomation,
        timeout: None,
        eager: false,
        chatbackend_launch: None,
        command: TabCommand::Agent(AgentSpawnSpec {
            provider: "pty-agent".into(),
            planned_model: None,
            model: Some("some-model".into()),
            task: Some(TASK.into()),
            role: None,
            report_target_tab_id: Some("tab-report".into()),
            spawned_by: Some("cron:job-7".into()),
            spawned_by_tab_id: Some("tab-creator".into()),
            provisioned_cwd: Some("/lane".into()),
            ..Default::default()
        }),
    }
}

/// Verdict (a): a job pinned to a provider the registry advertises as a
/// spawnable chat backend routes to the chat runtime and carries the job brief.
#[test]
fn spawn_routing_cron_chat_backend_reaches_the_chat_runtime_with_the_job_brief() {
    let chatbackends = registry_with_spawnable("gamma-shell");
    let spec = build_cron_spawn_spec(&chatbackends, inputs("gamma-shell"));

    assert_eq!(spec.visibility, TabVisibility::Hidden);
    assert_eq!(spec.team_id.as_deref(), Some("team-1"));
    assert_eq!(spec.title.as_deref(), Some("Cron"));
    assert_eq!(spec.description.as_deref(), Some("nightly"));
    match spec.command {
        TabCommand::ChatBackend {
            plugin_id, config, ..
        } => {
            assert_eq!(plugin_id, "gamma-shell");
            let brief = config["hostSystemPrompt"]
                .as_str()
                .expect("the job brief must reach the chat runtime");
            assert!(
                brief.contains(TASK),
                "the brief this test supplied must survive routing"
            );
        }
        other => panic!("expected the chat runtime for a spawnable backend, got {other:?}"),
    }
}

#[test]
fn spawn_routing_cron_pty_provider_spec_matches_the_expected_contract() {
    let chatbackends = registry_with_spawnable("gamma-shell");
    let spec = build_cron_spawn_spec(&chatbackends, inputs("pty-agent"));

    assert_eq!(
        serde_json::to_value(&spec).unwrap(),
        serde_json::to_value(expected_pty_spec()).unwrap()
    );
}

#[test]
fn cron_spawn_spec_fits_long_multiline_names_to_the_tab_description() {
    let registry = ChatBackendRegistry::new();
    let mut input = inputs("pty-agent");
    input.job_name = format!("Nightly\nrelease\u{2028}rollup\u{1b}{}", "é".repeat(250));

    let mut spec = build_cron_spawn_spec(&registry, input);
    crate::service::spawn::prepare_tab_identity_for_test(&mut spec).unwrap();

    assert_eq!(spec.title.as_deref(), Some("Cron"));
    let description = spec.description.unwrap();
    assert!(description.starts_with("Nightly release rollup "));
    assert_eq!(description.chars().count(), MAX_TAB_DESCRIPTION_CHARS);
}

#[test]
fn cron_spawn_spec_forwards_reasoning_effort() {
    let chatbackends = crate::chatbackend::ChatBackendRegistry::new();
    let mut inputs = inputs("pty-agent");
    inputs.reasoning_effort = Some("high".into());

    let spec = build_cron_spawn_spec(&chatbackends, inputs);
    match spec.command {
        TabCommand::Agent(agent) => assert_eq!(agent.reasoning_effort.as_deref(), Some("high")),
        other => panic!("expected the PTY agent runtime, got {other:?}"),
    }
}

#[test]
fn runtime_cron_carries_launch_identity_and_keeps_one_initial_task() {
    let registry =
        crate::service::spawn_capability::test_backend::registry_with_runtime("runtime-fixture");
    let mut args = inputs("runtime-fixture");
    args.reasoning_effort = Some("opaque-effort".into());
    let spec = build_cron_spawn_spec(&registry, args);
    assert_eq!(spec.visibility, TabVisibility::Hidden);
    let metadata = spec.chatbackend_launch.as_ref().unwrap();
    assert_eq!(
        metadata.owner_linkage,
        Some(crate::service::spawn::RuntimeOwnerLinkage::CronRun {
            job_id: "job-7".into(),
            run_id: "run-7".into(),
        })
    );
    assert_eq!(metadata.params.team_id.as_deref(), Some("team-1"));
    assert_eq!(
        metadata.params.creator_tab_id.as_deref(),
        Some("tab-creator")
    );
    assert_eq!(metadata.params.task.as_deref(), Some(TASK));
    assert_eq!(
        metadata.params.reasoning_effort.as_deref(),
        Some("opaque-effort")
    );
    assert_eq!(metadata.agent.task.as_deref(), Some(TASK));
    assert_eq!(
        metadata.agent.report_target_tab_id.as_deref(),
        Some("tab-report")
    );
    assert_eq!(metadata.agent.spawned_by.as_deref(), Some("cron:job-7"));
    let TabCommand::ChatBackend { config, .. } = &spec.command else {
        panic!("runtime")
    };
    let prompt = config["hostSystemPrompt"].as_str().unwrap();
    assert_eq!(prompt.matches(TASK).count(), 1);
    assert!(prompt.contains(crate::service::orchestrator::ROLE_AUTHORITY));
    assert_eq!(config["effort"], "opaque-effort");
}

#[test]
fn curator_launch_profile_reaches_the_runtime_config_on_both_transports() {
    let registry = registry_with_spawnable("gamma-shell");
    for provider in ["pty-agent", "gamma-shell"] {
        let mut input = inputs(provider);
        input.role = Some("curator".into());
        input.launch_profile = Some("opaque-profile".into());
        let mut spec = build_cron_spawn_spec(&registry, input);
        assert_eq!(
            spec.chatbackend_launch
                .as_ref()
                .unwrap()
                .params
                .launch_profile
                .as_deref(),
            Some("opaque-profile")
        );
        if matches!(spec.command, TabCommand::Agent(_)) {
            spec.route_agent_to_chatbackend().unwrap();
        }
        let TabCommand::ChatBackend { config, .. } = &spec.command else {
            panic!("runtime route missing")
        };
        assert_eq!(config["launchProfile"], "opaque-profile");
        assert_eq!(config["model"], "some-model");
    }
}

#[test]
fn curator_round_is_visible_manager_without_activation_for_both_transports() {
    let registry = registry_with_spawnable("gamma-shell");
    for provider in ["pty-agent", "gamma-shell"] {
        let mut input = inputs(provider);
        input.role = Some("curator".into());
        let spec = build_cron_spawn_spec(&registry, input);
        assert_eq!(spec.visibility, TabVisibility::Visible);
        assert_eq!(spec.title.as_deref(), Some("Curator"));
        assert_eq!(spec.description.as_deref(), Some("nightly"));
        assert_eq!(spec.team_id.as_deref(), Some("team-1"));
        assert_eq!(spec.parent_tab_id.as_deref(), Some("tab-creator"));
        match &spec.command {
            TabCommand::Agent(agent) => {
                assert_eq!(agent.role.as_deref(), Some("Manager"));
                assert_eq!(agent.role_profile.as_deref(), Some("curator"));
                assert!(!agent.activate.unwrap_or(false));
            }
            TabCommand::ChatBackend {
                role, role_profile, ..
            } => {
                assert_eq!(role.as_deref(), Some("Manager"));
                assert_eq!(role_profile.as_deref(), Some("curator"));
            }
            _ => panic!("agent runtime required"),
        }
    }
}
