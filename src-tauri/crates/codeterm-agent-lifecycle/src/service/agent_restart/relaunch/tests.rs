use super::*;

const IDENTITY: &str = "opaque-restart-identity-7c2e";
const PROVIDER: &str = "claude";

#[test]
fn account_relaunch_keeps_recorded_resume_and_immutable_target_environment() {
    use crate::service::agent_lifecycle::{AccountRestartBinding, AccountRestartTarget};
    let (fixture, snap, spawn) = restart_fixture(None);
    let expected = {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&snap.tab_id).unwrap();
        tab.session_binding_nonce = Some("old-nonce".into());
        tab.reported_session_binding_nonce = Some("old-nonce".into());
        AccountRestartBinding::capture(tab, None).unwrap()
    };
    let target = AccountRestartTarget {
        terminal_turn: None,
        expected,
        account_id: Some("account-b".into()),
        account_namespace: Some("namespace-b".into()),
        invocation: Some(
            codeterm_plugin::provider_account::InvocationContext::new(
                PROVIDER.into(),
                "account-b".into(),
                [(
                    "OPAQUE_ACCOUNT_ENV".into(),
                    Some("target-environment".into()),
                )]
                .into(),
                vec![],
                vec![],
            )
            .unwrap(),
        ),
    };
    let resumed = build_account_relaunch(&fixture.service, &snap, &target).unwrap();
    assert!(resumed.command.contains("session-restart"));
    assert!(resumed.command.contains(&spawn.model_flag));
    assert_carries(&resumed.command, &spawn.effort_args);
    assert_prompt_context(&resumed.command, IDENTITY);
    assert_eq!(
        resumed
            .command
            .direct
            .as_ref()
            .unwrap()
            .env_set
            .get("OPAQUE_ACCOUNT_ENV")
            .map(String::as_str),
        Some("target-environment")
    );
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&snap.tab_id)
        .unwrap()
        .restorable_launch
        .account_id
        .is_none());
}

struct RecordedSpawn {
    model: String,
    effort: String,
    model_flag: String,
    effort_args: Vec<String>,
}

fn recorded_spawn(svc: &ServiceContext) -> RecordedSpawn {
    svc.agent_registry
        .with_provider(PROVIDER, |provider| {
            let (model, effort) = provider
                .available_models()
                .into_iter()
                .find_map(|model| {
                    let effort = provider
                        .reasoning_efforts_for_model(Some(model.id.as_str()))
                        .into_iter()
                        .next()?;
                    Some((model.id, effort.id))
                })
                .expect("provider advertises a model with a reasoning effort");
            RecordedSpawn {
                model_flag: provider
                    .model_launch_args(&model)
                    .first()
                    .cloned()
                    .expect("provider renders a model flag"),
                effort_args: provider.reasoning_effort_launch_args(&effort),
                model,
                effort,
            }
        })
        .expect("provider registered")
}

fn restart_fixture(
    role: Option<&str>,
) -> (
    crate::service::test_fixture::ServiceFixture,
    TabRestartSnapshot,
    RecordedSpawn,
) {
    let fixture = crate::service::test_fixture::ServiceFixture::new(
        crate::multiplexer::state::MultiplexerState::new().0,
    );
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(crate::plugin::agent_claude::ClaudeProvider::new()));
    let spawn = recorded_spawn(&fixture.service);
    let tab_id = {
        let mut mux = fixture.service.mux.write();
        let workspace = mux.create_workspace("restart-args".into(), None).id;
        let tab_id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(PROVIDER.into());
        tab.agent_session_id = Some("session-restart".into());
        tab.restorable_launch = crate::multiplexer::types::RestorableLaunchParameters {
            context_files: None,
            context_skills: None,
            worker_restart: None,
            captured: true,
            requested_model: Some(spawn.model.clone()),
            model: Some(spawn.model.clone()),
            requested_reasoning_effort: Some(spawn.effort.clone()),
            resolved_reasoning_effort: Some(spawn.effort.clone()),
            identity_instructions: Some(IDENTITY.into()),
            ..Default::default()
        };
        tab_id
    };
    let snap = TabRestartSnapshot {
        tab_id,
        pty_id: "pty-restart".into(),
        provider: PROVIDER.into(),
        target_provider: None,
        session_id: Some("session-restart".into()),
        cwd: Some("fixture-cwd".into()),
        auto_approve: false,
        role: role.map(str::to_string),
        role_profile: None,
        handoff_history: None,
    };
    (fixture, snap, spawn)
}

fn delivered_prompt(command: &str) -> String {
    let path = command
        .rsplit_once("--append-system-prompt-file ")
        .expect("the relaunch names its system prompt file")
        .1
        .split_whitespace()
        .next()
        .unwrap()
        .trim_matches(['\'', '"']);
    let body = std::fs::read_to_string(path).expect("prompt file the command names");
    body.strip_prefix('\u{feff}').unwrap_or(&body).to_string()
}

fn assert_prompt_context(command: &str, context: &str) {
    let delivered = delivered_prompt(command);
    assert!(delivered.starts_with(context));
    assert_eq!(delivered.matches(context).count(), 1);
    let rule = crate::plugin::agent_claude::launch_prompt_rule().unwrap();
    assert_eq!(delivered.matches(rule.as_str()).count(), 1);
}

fn assert_carries(command: &str, args: &[String]) {
    assert!(!args.is_empty());
    for arg in args {
        assert!(
            command.contains(arg.as_str()),
            "{arg} missing from {command}"
        );
    }
}

#[test]
fn restart_preserves_launch_args() {
    for role in [None, Some("Worker")] {
        let (fixture, snap, spawn) = restart_fixture(role);

        let resumed = build_relaunch(&fixture.service, &snap, true).expect("resume relaunch");
        assert!(resumed.command.contains("session-restart"));
        assert!(resumed.command.contains(&spawn.model_flag));
        assert_carries(&resumed.command, &spawn.effort_args);
        assert_eq!(
            resumed
                .command
                .matches("--append-system-prompt-file")
                .count(),
            1
        );
        assert_prompt_context(&resumed.command, IDENTITY);
        assert_eq!(resumed.task.as_deref(), Some(IDENTITY));

        let fresh = build_relaunch(&fixture.service, &snap, false).expect("fresh relaunch");
        assert!(!fresh.command.contains("session-restart"));
        assert!(fresh.command.contains(&spawn.model_flag));
        assert_carries(&fresh.command, &spawn.effort_args);
        assert_prompt_context(&fresh.command, IDENTITY);
    }
}

#[test]
fn relaunch_regenerates_stale_shared_prompt_sections_and_keeps_task_context() {
    let primer = crate::prompts::AGENT_CODETERM_PRIMER.trim();
    let marker = primer.lines().next().unwrap().rsplit(' ').next().unwrap();
    let stale = "opaque-stale-shared-fragment-41d9";
    let brief = "opaque-brief-41d9";
    let saved =
        format!("{IDENTITY}\n\n## opaque-legacy {marker}\n\n{stale}\n\n## Assignment\n\n{brief}");
    for role in [None, Some("Worker")] {
        let (fixture, snap, _) = restart_fixture(role);
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&snap.tab_id)
            .unwrap()
            .restorable_launch
            .identity_instructions = Some(saved.clone());
        for session_present in [true, false] {
            let relaunch = build_relaunch(&fixture.service, &snap, session_present).unwrap();
            let delivered = delivered_prompt(&relaunch.command);
            assert!(delivered.starts_with(IDENTITY));
            assert!(!delivered.contains(stale));
            assert_eq!(delivered.matches(brief).count(), 1);
            for section in [
                primer,
                crate::prompts::AGENT_PAD_RULE.trim(),
                crate::prompts::RICH_RENDERING_GUIDANCE.trim(),
            ] {
                assert!(delivered.contains(section));
            }
            let rendering = delivered
                .find(crate::prompts::RICH_RENDERING_GUIDANCE.trim())
                .unwrap();
            assert!(rendering < delivered.find(brief).unwrap());
        }
    }
}

#[test]
fn restart_without_a_recorded_spawn_still_resumes_the_session() {
    let (fixture, snap, _) = restart_fixture(None);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&snap.tab_id)
        .unwrap()
        .restorable_launch = Default::default();

    let resumed = build_relaunch(&fixture.service, &snap, true).expect("resume relaunch");

    assert!(resumed.command.contains("session-restart"));
    assert_eq!(resumed.task, None);
}

#[test]
fn provider_handoff_relaunches_fresh_with_selected_history_in_launch_task() {
    let (fixture, mut snap, _) = restart_fixture(None);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("target-provider"),
    ));
    snap.target_provider = Some("target-provider".into());
    snap.handoff_history = Some("## User\nopaque-goal".into());

    let relaunch = build_relaunch(&fixture.service, &snap, false).expect("fresh handoff");

    assert!(relaunch.command.contains("target-provider"));
    assert!(!relaunch.command.contains("session-restart"));
    let task = relaunch.task.expect("bootstrap task");
    assert!(task.contains("opaque-goal"));
}

mod model_provider;
