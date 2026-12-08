use super::*;
use crate::service::spawn::{AgentSpawnSpec, TabCommand};
use crate::service::spawn_capability::test_backend::registry_with_spawnable;
use crate::service::spawn_capability::MissingSpawnCapability;

const TASK: &str = "opaque_mem_worker_task_7b91";

#[test]
fn memory_worker_long_intent_uses_valid_short_title() {
    let chatbackends = ChatBackendRegistry::new();
    let mut args = inputs("pty-agent");
    args.intent = format!("extract:{}", "item ".repeat(100));
    let expected_description = args.intent.clone();
    let spec = build_mem_worker_spawn_spec(&chatbackends, worker_cwd(), args).unwrap();
    crate::service::tab::validate_tab_title(spec.title.as_deref().unwrap()).unwrap();
    assert_eq!(
        spec.description.as_deref(),
        Some(expected_description.as_str())
    );
}

fn inputs(agent: &str) -> MemWorkerSpawnInputs {
    MemWorkerSpawnInputs {
        agent_provider: agent.into(),
        model: "some-model".into(),
        task: TASK.into(),
        worker_id: "wk-42".into(),
        spawned_by: "mem:auto".into(),
        intent: "extract".into(),
        instance_cli_path: None,
        inherited_path: std::ffi::OsString::new(),
    }
}

fn worker_cwd() -> std::path::PathBuf {
    crate::paths::data_dir().join("workers")
}

/// The spec `spawn_headless_worker` hand-built before the routing seam existed.
fn legacy_pty_spec() -> SpawnTabSpec {
    SpawnTabSpec {
        shell: None,
        cwd: Some(worker_cwd().to_string_lossy().into_owned()),
        visibility: TabVisibility::Hidden,
        audience: TabAudience::Automation,
        title: Some("Memory".into()),
        description: Some("extract".into()),
        command: TabCommand::Agent(AgentSpawnSpec {
            provider: "pty-agent".into(),
            planned_model: None,
            model: Some("some-model".into()),
            task: Some(TASK.into()),
            worker_id: Some("wk-42".into()),
            spawned_by: Some("mem:auto".into()),
            provisioned_cwd: Some(worker_cwd().to_string_lossy().into_owned()),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Verdict (b): the memory-worker path refuses a chat backend for the capability
/// it lacks, and never by calling it unknown while the registry advertises it.
#[test]
fn spawn_routing_mem_worker_chat_backend_is_refused_for_the_missing_worker_identity() {
    let chatbackends = registry_with_spawnable("gamma-shell");
    let rejection = build_mem_worker_spawn_spec(&chatbackends, worker_cwd(), inputs("gamma-shell"))
        .expect_err("a chat backend cannot carry the memory-worker identity");

    assert_eq!(
        rejection.missing_capability(),
        Some(MissingSpawnCapability::WorkerIdentityHandoff)
    );
    assert_eq!(rejection.requested(), "gamma-shell");
    assert!(
        !rejection.advertises_requested_as_available(),
        "the refusal must not list the provider it refuses"
    );
}

/// Negative control: the PTY arm is byte-identical to the hand-built spec.
#[test]
fn spawn_routing_mem_worker_pty_provider_spec_is_byte_identical() {
    let chatbackends = registry_with_spawnable("gamma-shell");
    let spec = build_mem_worker_spawn_spec(&chatbackends, worker_cwd(), inputs("pty-agent"))
        .expect("a PTY agent carries the worker identity");

    assert_eq!(
        serde_json::to_value(&spec).unwrap(),
        serde_json::to_value(legacy_pty_spec()).unwrap()
    );
}

#[test]
fn spawn_routing_mem_worker_empty_model_stays_unset() {
    let chatbackends = crate::chatbackend::ChatBackendRegistry::new();
    let spec = build_mem_worker_spawn_spec(
        &chatbackends,
        worker_cwd(),
        MemWorkerSpawnInputs {
            model: String::new(),
            ..inputs("pty-agent")
        },
    )
    .expect("a PTY agent carries the worker identity");

    match spec.command {
        TabCommand::Agent(agent) => assert!(agent.model.is_none()),
        other => panic!("expected the PTY agent runtime, got {other:?}"),
    }
}

#[test]
fn headless_mem_worker_cwd_is_instance_owned() {
    let chatbackends = crate::chatbackend::ChatBackendRegistry::new();
    let spec = build_mem_worker_spawn_spec(&chatbackends, worker_cwd(), inputs("pty-agent"))
        .expect("a PTY agent carries the worker identity");
    let cwd = spec.cwd.expect("headless worker has an explicit cwd");
    let root = crate::paths::data_dir().join("workers");

    assert!(std::path::Path::new(&cwd).starts_with(root));
    let TabCommand::Agent(agent) = &spec.command else {
        panic!("memory worker spec launches an agent");
    };
    assert_eq!(agent.provisioned_cwd.as_deref(), Some(cwd.as_str()));
    assert!(!std::path::Path::new(&cwd).starts_with(std::env::current_dir().unwrap()));
}

#[test]
fn hidden_worker_path_prefers_instance_cli_dir() {
    let chatbackends = crate::chatbackend::ChatBackendRegistry::new();
    let temp = tempfile::tempdir().unwrap();
    let instance_dir = temp.path().join("tabstate").join("bin");
    let prod_dir = temp.path().join("prod").join("bin");
    std::fs::create_dir_all(&instance_dir).unwrap();
    std::fs::create_dir_all(&prod_dir).unwrap();
    let cli_name = format!("codeterm{}", std::env::consts::EXE_SUFFIX);
    let instance_cli = instance_dir.join(&cli_name);
    std::fs::write(&instance_cli, b"").unwrap();
    std::fs::write(prod_dir.join(&cli_name), b"").unwrap();
    let inherited =
        std::env::join_paths([prod_dir.clone(), std::path::PathBuf::from("/usr/bin")]).unwrap();
    let spec = build_mem_worker_spawn_spec(
        &chatbackends,
        worker_cwd(),
        MemWorkerSpawnInputs {
            instance_cli_path: Some(instance_cli.clone().into_os_string()),
            inherited_path: inherited,
            ..inputs("pty-agent")
        },
    )
    .expect("a PTY agent carries the worker identity");
    let TabCommand::Agent(agent) = spec.command else {
        panic!("memory worker uses a PTY agent");
    };
    assert_eq!(
        std::path::PathBuf::from(&agent.extra_env["CODETERM_CLI_PATH"]),
        instance_cli
    );
    let path =
        std::env::split_paths(std::ffi::OsStr::new(&agent.extra_env["PATH"])).collect::<Vec<_>>();
    assert_eq!(path.first(), Some(&instance_dir));
    assert!(path.iter().skip(1).any(|entry| entry == &prod_dir));
    let resolved_cli = path
        .iter()
        .map(|directory| directory.join(&cli_name))
        .find(|candidate| candidate.is_file())
        .expect("a codeterm executable resolves on the configured PATH");
    assert_eq!(resolved_cli, instance_cli);
}

#[test]
fn runtime_memory_workers_keep_exact_report_identity_and_environment() {
    let registry =
        crate::service::spawn_capability::test_backend::registry_with_runtime("runtime-fixture");
    for intent in ["dream", "extract"] {
        let spec = build_mem_worker_spawn_spec(
            &registry,
            worker_cwd(),
            MemWorkerSpawnInputs {
                intent: intent.into(),
                instance_cli_path: Some(
                    std::path::PathBuf::from("/fixture/bin/codeterm").into_os_string(),
                ),
                inherited_path: std::ffi::OsString::from("/usr/bin"),
                ..inputs("runtime-fixture")
            },
        )
        .unwrap();
        assert_eq!(spec.visibility, TabVisibility::Hidden);
        let TabCommand::ChatBackend { config, .. } = &spec.command else {
            panic!("runtime route missing");
        };
        let prompt = config["hostSystemPrompt"].as_str().unwrap();
        assert_eq!(prompt.matches(TASK).count(), 1);
        assert!(prompt.contains(crate::service::orchestrator::ROLE_AUTHORITY));
        let metadata = spec.chatbackend_launch.as_ref().unwrap();
        assert_eq!(metadata.agent.worker_id.as_deref(), Some("wk-42"));
        assert_eq!(metadata.agent.task.as_deref(), Some(TASK));
        assert_eq!(metadata.agent.spawned_by.as_deref(), Some("mem:auto"));
        assert_eq!(
            metadata.agent.extra_env["CODETERM_CLI_PATH"],
            "/fixture/bin/codeterm"
        );
        let path = std::env::split_paths(std::ffi::OsStr::new(&metadata.agent.extra_env["PATH"]))
            .collect::<Vec<_>>();
        assert_eq!(
            path.first(),
            Some(&std::path::PathBuf::from("/fixture/bin"))
        );
    }
}

#[test]
fn rem_worker_uses_native_shell_and_host_start_time() {
    let chatbackends = ChatBackendRegistry::new();
    let start = chrono::DateTime::parse_from_rfc3339("2026-11-24T05:26:54Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let mut args = inputs("pty-agent");
    args.intent = "dreaming:rem".into();
    args.task = codeterm_mem::dreaming::render_rem_prompt(
        start,
        "opaque_notify_fragment_519",
        "opaque_preface_fragment_612",
        "opaque_candidate_fragment_803",
    );
    let spec = build_mem_worker_spawn_spec(&chatbackends, worker_cwd(), args).unwrap();
    assert!(spec.shell.is_none());
    let TabCommand::Agent(agent) = spec.command else {
        panic!("REM requires a worker agent")
    };
    let task = agent.task.as_deref().unwrap();
    assert!(task.contains("2026-11-24T05:26:54Z"));
    assert!(task.contains("opaque_preface_fragment_612"));
    assert!(task.contains("opaque_candidate_fragment_803"));
    assert_eq!(agent.worker_id.as_deref(), Some("wk-42"));
}
