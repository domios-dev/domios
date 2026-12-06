use super::chat_backend_only_fields;
use crate::agent::test_provider::MockProvider;
use crate::multiplexer::state::MultiplexerState;
use crate::service::orchestrator::SpawnAgentParams;
use crate::service::test_fixture::ServiceFixture;

const PROVIDER: &str = "pty-transport-fixture";

fn pty_params() -> SpawnAgentParams {
    SpawnAgentParams {
        agent: Some(PROVIDER.into()),
        ..Default::default()
    }
}

fn mismatched_cases() -> Vec<(&'static str, SpawnAgentParams)> {
    vec![
        (
            "--system",
            SpawnAgentParams {
                system_prompt: Some("x".into()),
                ..pty_params()
            },
        ),
        (
            "--preset",
            SpawnAgentParams {
                preset: Some("x".into()),
                ..pty_params()
            },
        ),
        (
            "--charter",
            SpawnAgentParams {
                charter: Some("x".into()),
                ..pty_params()
            },
        ),
        (
            "--interval",
            SpawnAgentParams {
                tick_interval_secs: Some(90),
                ..pty_params()
            },
        ),
        (
            "--nudge-cooldown",
            SpawnAgentParams {
                nudge_cooldown_secs: Some(600),
                ..pty_params()
            },
        ),
        (
            "--max-actions",
            SpawnAgentParams {
                max_actions_per_tick: Some(3),
                ..pty_params()
            },
        ),
    ]
}

#[test]
fn spawn_rejects_transport_mismatched_flags() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new(PROVIDER)
            .with_launch_binary(crate::agent::test_provider::test_shell_binary()),
    ));

    for (flag, params) in mismatched_cases() {
        assert_eq!(chat_backend_only_fields(&params), vec![flag]);
        let error = fixture
            .service
            .classify_spawn_target_for_params(PROVIDER, &params)
            .expect_err(flag)
            .to_string();
        assert!(error.contains(flag), "{flag}: {error}");
    }
    assert!(chat_backend_only_fields(&pty_params()).is_empty());
    assert_eq!(
        fixture
            .service
            .classify_spawn_target_for_params(PROVIDER, &pty_params()),
        Ok(false)
    );

    let before = fixture.service.mux.read().snapshot().tabs.len();
    let (_, params) = mismatched_cases().remove(1);
    assert!(fixture.service.spawn_agent_sync(params).is_err());
    assert_eq!(fixture.service.mux.read().snapshot().tabs.len(), before);
}

struct ShellFixture;

impl crate::chatbackend::ChatBackendProvider for ShellFixture {
    fn id(&self) -> &str {
        "shell-transport-fixture"
    }

    fn spawnable(&self) -> bool {
        true
    }

    fn open_session(
        &self,
        _: serde_json::Value,
    ) -> Result<String, crate::chatbackend::ChatBackendError> {
        Ok("session".into())
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), crate::chatbackend::ChatBackendError> {
        Ok(())
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<crate::agent::chat_types::StructuredChat, crate::chatbackend::ChatBackendError>
    {
        Ok(crate::agent::chat_types::StructuredChat::default())
    }

    fn close_session(&self, _: &str) -> Result<(), crate::chatbackend::ChatBackendError> {
        Ok(())
    }

    fn list_models(
        &self,
    ) -> Result<Vec<crate::agent::provider::ModelInfo>, crate::chatbackend::ChatBackendError> {
        Ok(Vec::new())
    }
}

#[test]
fn chat_backend_spawn_keeps_its_fields_and_refuses_pty_launch_args() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let shell = "shell-transport-fixture";
    fixture
        .service
        .chatbackend_registry
        .register(shell, std::sync::Arc::new(ShellFixture));
    let shell_params = |params: SpawnAgentParams| SpawnAgentParams {
        agent: Some(shell.into()),
        ..params
    };

    for (flag, params) in mismatched_cases().into_iter().take(2) {
        assert_eq!(
            fixture
                .service
                .classify_spawn_target_for_params(shell, &shell_params(params)),
            Ok(true),
            "{flag} belongs to a chatBackend shell"
        );
    }
    let error = fixture
        .service
        .classify_spawn_target_for_params(
            shell,
            &shell_params(SpawnAgentParams {
                args: Some(vec!["--launch-arg".into()]),
                ..Default::default()
            }),
        )
        .expect_err("PTY launch args have no chatBackend meaning");
    assert!(error.to_string().contains("--args"), "{error}");
}

#[test]
fn chatbackend_metadata_retains_prepared_worker_params_without_exposing_env() {
    let registry =
        crate::service::spawn_capability::test_backend::registry_with_spawnable("runtime-fixture");
    let mut params = SpawnAgentParams {
        agent: Some("runtime-fixture".into()),
        role: Some("Worker".into()),
        task: Some("opaque-task".into()),
        system_prompt: Some("opaque-system".into()),
        model: Some("opaque-model".into()),
        reasoning_effort: Some("opaque-effort".into()),
        ..Default::default()
    };
    params.task_launch_authority = Some(crate::service::TaskLaunchAuthority {
        plan_id: "plan-exact".into(),
        task_id: "task-exact".into(),
        attempt_id: "attempt-exact".into(),
        lane_base: Some("base-exact".into()),
    });
    let mut spec =
        crate::service::spawn::SpawnTabSpec::from_agent_params_with_chatbackends(&registry, params);
    spec.bind_worker_identity("runtime-fixture", "worker-exact")
        .unwrap();
    let metadata = spec.chatbackend_launch.as_ref().unwrap();
    assert_eq!(metadata.agent.worker_id.as_deref(), Some("worker-exact"));
    assert_eq!(metadata.agent.task.as_deref(), Some("opaque-task"));
    assert_eq!(
        metadata.agent.extra_env["CODETERM_ATTEMPT_ID"],
        "attempt-exact"
    );
    assert_eq!(
        metadata
            .params
            .task_launch_authority
            .as_ref()
            .unwrap()
            .attempt_id,
        "attempt-exact"
    );
    let crate::service::spawn::TabCommand::ChatBackend { config, .. } = &spec.command else {
        panic!("chat backend")
    };
    assert_eq!(config["customPrompt"], "opaque-system");
    assert_eq!(config["effort"], "opaque-effort");
    let wire = serde_json::to_value(&spec).unwrap();
    assert!(wire.get("chatbackend_launch").is_none());
    assert!(!wire.to_string().contains("attempt-exact"));
}

#[test]
fn direct_runtime_routing_preserves_hidden_worker_env_and_task() {
    let mut spec = crate::service::spawn::SpawnTabSpec {
        visibility: crate::service::spawn::TabVisibility::Hidden,
        command: crate::service::spawn::TabCommand::Agent(crate::service::spawn::AgentSpawnSpec {
            provider: "runtime-fixture".into(),
            worker_id: Some("worker-exact".into()),
            task: Some("opaque-task".into()),
            extra_env: std::collections::HashMap::from([("PATH".into(), "opaque-path".into())]),
            ..Default::default()
        }),
        ..Default::default()
    };
    spec.chatbackend_launch = Some(Box::new(crate::service::spawn::ChatBackendLaunchMetadata {
        agent: spec.agent_launch_mut().unwrap().clone(),
        params: SpawnAgentParams {
            system_prompt: Some("opaque-system".into()),
            preset: Some("opaque-preset".into()),
            task: Some("opaque-task".into()),
            ..Default::default()
        },
        owner_linkage: None,
        runtime_fork: None,
    }));
    let mut native_params = spec.chatbackend_launch.as_ref().unwrap().params.clone();
    let original_native =
        crate::service::orchestrator::compose_runtime_system_prompt(&mut native_params).unwrap();
    spec.route_agent_to_chatbackend().unwrap();
    assert_eq!(
        spec.chatbackend_launch
            .as_ref()
            .unwrap()
            .params
            .system_prompt
            .as_deref(),
        Some(original_native.as_str())
    );
    assert_eq!(
        spec.visibility,
        crate::service::spawn::TabVisibility::Hidden
    );
    let metadata = spec.chatbackend_launch.as_ref().unwrap();
    assert_eq!(metadata.agent.worker_id.as_deref(), Some("worker-exact"));
    assert_eq!(metadata.agent.extra_env["PATH"], "opaque-path");
    let crate::service::spawn::TabCommand::ChatBackend { config, .. } = &spec.command else {
        panic!("chat backend")
    };
    let prompt = metadata.params.system_prompt.as_deref().unwrap();
    assert_eq!(config["customPrompt"], "opaque-system");
    assert!(!config["hostSystemPrompt"]
        .as_str()
        .unwrap()
        .contains("opaque-system"));
    assert!(config.get("systemPrompt").is_none());
    assert_eq!(prompt.matches("opaque-system").count(), 1);
    assert_eq!(prompt.matches("opaque-task").count(), 1);
    assert!(prompt.contains(crate::service::orchestrator::ROLE_AUTHORITY));
    assert_eq!(config["preset"], "opaque-preset");
    assert_eq!(metadata.agent.task.as_deref(), Some("opaque-task"));
}

#[test]
fn runtime_capability_conversion_refuses_unmapped_args_before_mutation() {
    let mut spec = crate::service::spawn::SpawnTabSpec::from_agent_params(SpawnAgentParams {
        agent: Some("runtime-fixture".into()),
        args: Some(vec!["opaque-arg".into()]),
        model: Some("opaque-model".into()),
        reasoning_effort: Some("opaque-effort".into()),
        ..Default::default()
    });
    let error = spec.route_agent_to_chatbackend().unwrap_err();
    assert!(error.contains("runtime_launch_arguments"));
    let crate::service::spawn::TabCommand::Agent(agent) = spec.command else {
        panic!("refused conversion changed backing")
    };
    assert_eq!(agent.extra_args, ["opaque-arg"]);
    assert_eq!(agent.model.as_deref(), Some("opaque-model"));
    assert_eq!(agent.reasoning_effort.as_deref(), Some("opaque-effort"));
}

#[test]
fn runtime_routing_preserves_plan_task_authority_while_composing_identity() {
    let params = SpawnAgentParams {
        agent: Some("runtime-fixture".into()),
        role: Some("Worker".into()),
        plan_id: Some("plan-exact".into()),
        task_id: Some("task-exact".into()),
        plan_task: Some("task-reference".into()),
        task_launch_authority: Some(crate::service::TaskLaunchAuthority {
            plan_id: "plan-exact".into(),
            task_id: "task-exact".into(),
            attempt_id: "attempt-exact".into(),
            lane_base: Some("base-exact".into()),
        }),
        plan_skill_manifest: Some(vec![crate::plan::PlanSkillManifestEntry {
            slug: "opaque-skill".into(),
            title: "opaque-title".into(),
            purpose: "opaque-purpose".into(),
            content_digest: "sha256:opaque-digest".into(),
        }]),
        authorized_gates: vec!["opaque-gate\n$() `quoted`".into()],
        execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
        provider_reserve_pct: Some(17.25),
        task: Some("opaque-task\nUnicode: λ".into()),
        report_target_mesh_peer: Some("opaque-peer".into()),
        system_prompt: Some("opaque-system".into()),
        ..Default::default()
    };
    let mut expected = params.clone();
    expected.system_prompt = None;
    let expected = format!("{expected:?}").into_bytes();
    let mut spec = crate::service::spawn::SpawnTabSpec::from_agent_params(params);
    spec.route_agent_to_chatbackend().unwrap();
    let mut actual = spec.chatbackend_launch.unwrap().params;
    let prompt = actual.system_prompt.take().unwrap();
    assert_eq!(prompt.matches("opaque-system").count(), 1);
    assert_eq!(prompt.matches("opaque-task\nUnicode: λ").count(), 1);
    let layers = actual.chatbackend_prompt_layers.take().unwrap();
    assert_eq!(layers.custom_prompt.as_deref(), Some("opaque-system"));
    let host = layers.host_system_prompt.unwrap();
    assert!(host.contains(crate::service::orchestrator::ROLE_AUTHORITY));
    assert!(!host.contains("opaque-system"));
    assert_eq!(format!("{actual:?}").into_bytes(), expected);
}

#[test]
fn runtime_routing_refuses_a_spec_without_original_parameters() {
    let mut spec = crate::service::spawn::SpawnTabSpec {
        command: crate::service::spawn::TabCommand::Agent(crate::service::spawn::AgentSpawnSpec {
            provider: "runtime-fixture".into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    assert!(spec.route_agent_to_chatbackend().is_err());
    assert!(matches!(
        spec.command,
        crate::service::spawn::TabCommand::Agent(_)
    ));
}

#[test]
fn single_binary_runtime_preflights_declared_install_dirs_and_recovers_without_restart() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let install_dir = std::env::temp_dir().join(format!(
        "domios_runtime_install_dir_{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&install_dir).unwrap();
    let binary = format!("domios_rt_cli_{}", uuid::Uuid::new_v4().simple());
    #[cfg(windows)]
    let binary_path = install_dir.join(format!("{binary}.cmd"));
    #[cfg(not(windows))]
    let binary_path = install_dir.join(&binary);
    let platform = crate::agent::provider::current_platform_tag();
    let provider_id = "runtime-install-dir-fixture";
    let manifest_json = serde_json::json!({
        "id": provider_id,
        "version": "1.0.0",
        "displayName": "Runtime Install Dir Fixture",
        "binaryName": binary,
        "cliBinary": binary,
        "installer": { platform: "opaque-runtime-installer" },
        "cliInstallDirs": { platform: [install_dir.to_string_lossy().to_string()] },
        "capabilities": {
            "agentProvider": true,
            "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": false },
            "agentRuntime": {
                "runtime": "stdio-jsonrpc",
                "command": { "binary": binary, "args": [] },
                "requestMethods": { "initialize": ["initialize"] },
                "notificationMethods": []
            }
        },
        "permissions": { "subprocess": { "allow": [binary] } }
    })
    .to_string();
    let manifest = PluginManifest::from_json_str(&manifest_json).unwrap();
    let vm = PluginVm::from_source(provider_id, "module.exports = {};".into()).unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(manifest, std::sync::Arc::new(vm))));

    let params = SpawnAgentParams {
        agent: Some(provider_id.into()),
        ..Default::default()
    };
    let refused = fixture
        .service
        .classify_spawn_target_for_params(provider_id, &params)
        .expect_err("missing runtime CLI must refuse before tab creation")
        .to_string();
    assert!(refused.contains("Provider not installed:"), "{refused}");
    assert!(refused.contains("opaque-runtime-installer"), "{refused}");
    assert!(
        refused.contains(&install_dir.display().to_string()),
        "searched dirs must include declared cliInstallDirs: {refused}"
    );
    let before_values =
        crate::provider::values::list_agent_provider_values(&fixture.service.provider_registry);
    assert_eq!(before_values[0]["availability"], "unavailable");

    std::fs::write(&binary_path, b"#!/bin/sh\necho 1.0.0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perm = std::fs::metadata(&binary_path).unwrap().permissions();
        perm.set_mode(0o755);
        std::fs::set_permissions(&binary_path, perm).unwrap();
    }

    let after_values =
        crate::provider::values::list_agent_provider_values(&fixture.service.provider_registry);
    assert_eq!(after_values[0]["availability"], "available");
    assert_eq!(
        fixture
            .service
            .classify_spawn_target_for_params(provider_id, &params),
        Ok(true)
    );
    let _ = std::fs::remove_dir_all(&install_dir);
}

#[test]
fn non_session_config_spawn_only_opens_without_requested_instructions() {
    for (role, task, custom) in [
        (None, None, None),
        (Some("Orchestrator"), None, None),
        (None, Some("opaque-task-73"), None),
        (None, None, Some("opaque-custom-98")),
    ] {
        let requested = role.is_some() || task.is_some() || custom.is_some();
        let (mux, tab) = MultiplexerState::new();
        let fixture = ServiceFixture::new(mux);
        let registry = &fixture.service.chatbackend_registry;
        let provider = "shell-transport-fixture";
        registry.register(provider, std::sync::Arc::new(ShellFixture));
        let mut params = SpawnAgentParams {
            agent: Some(provider.into()),
            role: role.map(str::to_owned),
            task: task.map(str::to_owned),
            system_prompt: custom.map(str::to_owned),
            ..Default::default()
        };
        crate::service::orchestrator::move_chatbackend_task_to_system_prompt(
            registry,
            provider,
            &mut params,
        );
        let spec = crate::service::spawn::SpawnTabSpec::from_agent_params_with_chatbackends(
            registry, params,
        );
        let crate::service::spawn::TabCommand::ChatBackend { config, .. } = spec.command else {
            panic!("chat backend")
        };
        assert!(config.get("hostSystemPrompt").is_none());
        assert_eq!(config.get("customPrompt").is_some(), requested);
        let result = fixture
            .service
            .chatbackend_open_session(provider, &tab, config);
        if requested {
            assert!(result
                .unwrap_err()
                .contains("chat_backend_session_config_required"));
        } else {
            assert_eq!(result.unwrap(), "session");
        }
    }
}
