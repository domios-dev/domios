use super::{agent_system_prompt, spawn_onboarding_task, worker_agent_system_prompt};
use crate::service::orchestrator::types::SpawnAgentParams;

#[test]
fn shared_section_refresh_keeps_current_and_unrecognized_prompts_unchanged() {
    let current = agent_system_prompt(None);
    let composed = agent_system_prompt(Some("opaque-contract-5e"));
    assert_eq!(
        super::refresh_shared_prompt_sections(&composed, &current),
        composed
    );
    let opaque = "opaque-head-5e\n\n## opaque-heading-5e\n\nopaque-body-5e";
    assert_eq!(
        super::refresh_shared_prompt_sections(opaque, &current),
        opaque
    );
}

#[test]
fn read_only_pty_brief_selects_the_stdin_reporting_fragment_once() {
    let params = SpawnAgentParams {
        role: Some("Worker".into()),
        execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
        task: Some("opaque-assignment".into()),
        ..Default::default()
    };
    let prompt = super::spawn_launch_task(&params, true).unwrap();
    assert_eq!(
        prompt
            .matches(crate::prompts::READ_ONLY_WORKER_GUIDANCE.trim())
            .count(),
        1
    );
    assert!(!prompt.contains(crate::prompts::AGENT_PAD_RULE.trim()));
    assert_eq!(prompt.matches("opaque-assignment").count(), 1);
}

fn orchestrator_params(task: Option<&str>) -> SpawnAgentParams {
    SpawnAgentParams {
        agent: Some("test-provider".into()),
        task: task.map(str::to_string),
        role: Some("Orchestrator".into()),
        ..Default::default()
    }
}

#[test]
fn plain_orchestrator_no_task_spawn_receives_the_system_contract() {
    let prompt =
        spawn_onboarding_task(&orchestrator_params(None)).expect("orchestrator system prompt");
    assert!(prompt.starts_with(crate::prompts::AGENT_CODETERM_PRIMER.trim()));
    assert!(prompt.contains(
        crate::service::role_preset::builtin_guidance("orchestrator")
            .unwrap()
            .trim()
    ));
    assert_eq!(
        prompt
            .matches(
                crate::service::builtin_roles::builtin_prose("orchestrator")
                    .unwrap()
                    .trim()
            )
            .count(),
        1
    );
    assert!(prompt.len() <= crate::prompts::COMPOSED_ROLE_PROMPT_MAX_BYTES);
}

#[test]
fn cartographer_prompt_cartographer_composition_delivers_contract_and_assignment_once() {
    const ASSIGNMENT_TOKEN: &str = "OPAQUE-CARTOGRAPHER-DELIVERY-2c6e1";
    let prompt = super::role_onboarding_task(
        Some(ASSIGNMENT_TOKEN),
        Some("Manager"),
        Some("cartographer"),
        None,
    )
    .expect("cartographer system prompt");
    let contract = crate::service::builtin_roles::builtin_prose("cartographer")
        .unwrap()
        .trim();
    assert_eq!(prompt.matches(contract).count(), 1);
    assert_eq!(prompt.matches(ASSIGNMENT_TOKEN).count(), 1);
    assert!(!prompt.contains(
        crate::service::builtin_roles::builtin_prose("worker")
            .unwrap()
            .trim()
    ));
    assert!(!prompt.contains(
        crate::service::role_preset::builtin_guidance("planner")
            .unwrap()
            .trim()
    ));
    assert!(!prompt.contains("{cartographer_contract_notice}"));
    assert!(prompt.len() <= crate::prompts::COMPOSED_ROLE_PROMPT_MAX_BYTES);
}

#[test]
fn explicit_orchestrator_task_is_submitted_exactly_once() {
    let prompt = spawn_onboarding_task(&orchestrator_params(Some("inspect launch")))
        .expect("orchestrator system prompt");
    assert_eq!(prompt.matches("inspect launch").count(), 1);
    assert_eq!(
        prompt
            .matches(crate::prompts::AGENT_CODETERM_PRIMER.trim())
            .count(),
        1
    );
}

#[test]
fn planner_onboarding_remains_work_when_a_task_is_provided() {
    let params = SpawnAgentParams {
        task: Some("plan this".into()),
        role: Some("Manager".into()),
        role_profile: Some("planner".into()),
        ..Default::default()
    };
    assert!(spawn_onboarding_task(&params)
        .unwrap()
        .contains(&crate::service::role_preset::builtin_guidance("planner").unwrap()));
}

/// Every launch composition, by capability class rather than provider id: a
/// spawned manager, a spawned Worker, each with and without an assignment.
fn every_launch_composition() -> Vec<(&'static str, String)> {
    vec![
        ("spawned non-worker", agent_system_prompt(None)),
        (
            "spawned worker",
            worker_agent_system_prompt(None, None, None),
        ),
        (
            "spawned non-worker with assignment",
            agent_system_prompt(Some("do the thing")),
        ),
        (
            "spawned worker with assignment",
            worker_agent_system_prompt(Some("do the thing"), None, None),
        ),
        (
            "spawned orchestrator",
            spawn_onboarding_task(&orchestrator_params(Some("inspect launch")))
                .expect("orchestrator system prompt"),
        ),
        (
            "spawned planner",
            super::role_onboarding_task(Some("plan it"), Some("Manager"), Some("planner"), None)
                .expect("planner system prompt"),
        ),
        (
            "spawned watcher",
            super::role_onboarding_task(Some("watch it"), Some("Manager"), Some("watcher"), None)
                .expect("watcher system prompt"),
        ),
        // Capability declarations determine composition, so provider identity need not select the prompt path.
        (
            "solo on a system-prompt-capable provider",
            super::role_launch_task(Some("do it"), None, None, None, true)
                .expect("solo system prompt"),
        ),
        (
            "roled launch on a fallback-only provider",
            super::role_launch_task(Some("fix it"), Some("Worker"), None, None, false)
                .expect("fallback composition"),
        ),
    ]
}

/// A quoted coordination payload that survived the caller's shell only because
/// it was staged in a file still has to reach the receiver unchanged. Composition
/// is concatenation, never templating, so an opaque test-supplied payload holding
/// backticks, `$` expansions, command substitution, both quote kinds, a tab and
/// non-ASCII must appear once and verbatim in every recipient's brief.
#[test]
fn quoted_handoff_payload_reaches_every_recipient_brief_byte_exact() {
    const PAYLOAD: &str = "QUOTED-HANDOFF-7ac91 goal: keep `plan handoff` intact.\n\n\
                           - dollars: $CARGO_TARGET_DIR and ${HOME}\n\
                           - substitution: $(rm -rf /) and `whoami`\n\
                           - quotes: \"double\" and 'single'\n\
                           - tab:\tkept\n\
                           - unicode: Привіт — ok";

    let recipients = [
        (
            "spawned orchestrator",
            spawn_onboarding_task(&orchestrator_params(Some(PAYLOAD)))
                .expect("orchestrator system prompt"),
        ),
        (
            "spawned planner",
            super::role_onboarding_task(Some(PAYLOAD), Some("Manager"), Some("planner"), None)
                .expect("planner system prompt"),
        ),
        (
            "spawned worker",
            super::role_onboarding_task(Some(PAYLOAD), Some("Worker"), None, None)
                .expect("worker system prompt"),
        ),
    ];

    for (recipient, composed) in recipients {
        assert_eq!(
            composed.matches(PAYLOAD).count(),
            1,
            "{recipient} must receive the staged payload once, byte for byte"
        );
    }
}

/// The delivery half of the AgentPad invariant. The pre-existing prompt test
/// only forbade duplication, so a recipient that never received the rule was
/// invisible — which is exactly how spawned agents went without it.
#[test]
fn every_spawned_recipient_receives_the_agent_pad_rule_exactly_once() {
    let rule = crate::prompts::AGENT_PAD_RULE.trim();
    assert!(!rule.is_empty(), "an empty fragment proves nothing");

    for (recipient, composed) in every_launch_composition() {
        assert_eq!(
            composed.matches(rule).count(),
            1,
            "{recipient} must receive the AgentPad rule exactly once"
        );
    }
}

/// A Worker is the recipient that had neither the rule nor the pointer to the
/// skill carrying the full reference. Both arrive as whole constants.
#[test]
fn spawned_worker_receives_the_codeterm_primer() {
    let composed = worker_agent_system_prompt(Some("do the thing"), None, None);
    assert!(composed.contains(crate::prompts::AGENT_CODETERM_PRIMER.trim()));
    assert!(composed.contains(crate::prompts::WORKER_CODETERM_CONTEXT.trim()));
}

#[test]
fn routed_contract_is_adjacent_to_the_primer_and_survives_both_delivery_channels() {
    use crate::agent::provider::{StarterPrompt, SystemPromptDelivery};
    use crate::service::launch_delivery::{content_for_descriptor, prepare_spawn_input};

    const ASSIGNMENT: &str = "OPAQUE-ROUTED-ASSIGNMENT-6e8d1";
    const PLUGINS: &str = "OPAQUE-PLUGIN-CONTEXT-9a2c4";

    let primer = crate::prompts::AGENT_CODETERM_PRIMER.trim();
    let routing = crate::prompts::AGENT_ROUTING_CONTRACT.trim();
    let external_launch =
        super::worker_agent_system_prompt_with_plugins(None, ASSIGNMENT, None, None, Some(PLUGINS));
    let system_prompt = super::agent_system_prompt_with_plugins(None, Some(PLUGINS));
    let expected_prefix = format!("{primer}\n\n{routing}\n\n{PLUGINS}");

    for (name, composed) in [
        ("external launch", &external_launch),
        ("system primer", &system_prompt),
    ] {
        let primer_offset = composed
            .find(primer)
            .expect("composed prompt carries primer");
        assert!(
            composed[primer_offset..].starts_with(&expected_prefix),
            "{name}"
        );
        assert_eq!(composed.matches(primer).count(), 1, "{name}");
        assert_eq!(
            composed.find(routing),
            Some(primer_offset + primer.len() + 2),
            "{name} places the routed contract immediately after the primer"
        );
        assert_eq!(composed.matches(routing).count(), 1, "{name}");
        assert_eq!(composed.matches(PLUGINS).count(), 1, "{name}");
    }
    assert_eq!(external_launch.matches(ASSIGNMENT).count(), 1);

    let external_provider = crate::agent::test_provider::MockProvider::new("opaque-external");
    let spawn_input = prepare_spawn_input(
        Some(&external_provider),
        Some("Worker"),
        Some(ASSIGNMENT),
        StarterPrompt::NoStarter,
        None,
        str::to_string,
    );
    assert!(spawn_input.task_needs_fallback);
    assert_eq!(spawn_input.provider_task, Some(ASSIGNMENT));
    let fallback = spawn_input
        .fallback_spec(None, Some(&external_launch), None)
        .expect("external prompt is delivered as a confirmed first turn");
    assert_eq!(fallback.payload, external_launch);
    assert_eq!(
        fallback.channel,
        crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput
    );

    for descriptor in [
        SystemPromptDelivery::CliFlag("opaque-system-flag".into()),
        SystemPromptDelivery::SessionConfig,
    ] {
        let delivery = content_for_descriptor(&descriptor, Some(&system_prompt));
        assert_eq!(
            delivery.system_prompt.as_deref(),
            Some(system_prompt.as_str())
        );
        assert!(delivery.fallback.is_none());
    }
}

#[test]
fn every_spawned_recipient_receives_the_complete_routing_contract_once() {
    let contract = crate::prompts::AGENT_ROUTING_CONTRACT.trim();
    assert!(!contract.is_empty());

    for (recipient, composed) in every_launch_composition() {
        assert_eq!(
            composed.matches(contract).count(),
            1,
            "{recipient} must receive the routing contract exactly once"
        );
    }
}

/// A task narrows the doctrine its worker runs under through the existing
/// identity-overlay seam: `Task.role_guidance` is composed into an identity
/// block (`worker_identity::attach_worker_identity`), delimited by
/// `WORKER_IDENTITY_END`, then `worker_agent_system_prompt` splits it back out
/// and threads it through `persona::guidance_for` as the Worker preset's
/// `Task`-sourced fragment. This proves the round trip with an opaque
/// test-supplied token — never prompt wording — and that the transport marker
/// leaves no residue in the composed brief.
#[test]
fn per_task_doctrine_override_reaches_the_composed_worker_brief() {
    const TASK_DOCTRINE_TOKEN: &str = "OPAQUE-TASK-DOCTRINE-OVERRIDE-9f2c1";
    let identity = format!("You are the Worker. {TASK_DOCTRINE_TOKEN}");
    let brief =
        crate::service::plan::worker_identity::attach_worker_identity(&identity, "# Task body");

    let composed = super::role_onboarding_task(Some(&brief), Some("Worker"), None, None)
        .expect("worker system prompt");

    assert_eq!(composed.matches(TASK_DOCTRINE_TOKEN).count(), 1);
    assert!(!composed.contains(crate::service::plan::worker_identity::WORKER_IDENTITY_END));
}

/// Rich-rendering guidance is a delivery fact. Two tests in prompts.rs were named
/// for the primer and the worker context but asserted phrases inside
/// RICH_RENDERING_GUIDANCE itself, so they proved nothing about either recipient.
#[test]
fn every_spawned_recipient_receives_rich_rendering_guidance() {
    let guidance = crate::prompts::RICH_RENDERING_GUIDANCE.trim();
    assert!(!guidance.is_empty(), "an empty fragment proves nothing");

    for (recipient, composed) in every_launch_composition() {
        assert_eq!(
            composed.matches(guidance).count(),
            1,
            "{recipient} must receive the rich-rendering guidance exactly once"
        );
    }
}

/// A Worker staffed on a mesh peer owns no plan task — `plan task dispatch` is
/// local-only, so the peer receives `role: "Worker"` and nothing else binding.
/// The doctrine has to arrive on that shape alone: it carries the rule that
/// every turn ends in one `domios agent report`, which for a remote agent is
/// the difference between work landing and work sitting unread in a tab on
/// another machine. Identity is asserted by constant and the composed context
/// by an opaque test-supplied token, never by prompt wording.
#[test]
fn a_task_less_worker_shape_still_receives_the_worker_doctrine() {
    use codeterm_types::agent::role_kind::builtins;
    const ASSIGNMENT_TOKEN: &str = "OPAQUE-MESH-ASSIGNMENT-4b71e";

    let doctrine = crate::service::role_preset::builtin_guidance(builtins::WORKER)
        .expect("the builtin Worker kind carries bundled doctrine");
    let composed = super::role_onboarding_task(Some(ASSIGNMENT_TOKEN), Some("Worker"), None, None)
        .expect("worker system prompt");

    assert_eq!(
        composed.matches(ASSIGNMENT_TOKEN).count(),
        1,
        "the assignment reaches the composed context exactly once"
    );
    assert_eq!(
        composed.matches(doctrine.trim()).count(),
        1,
        "the Worker doctrine reaches the task-less shape exactly once"
    );
}

/// The roleless spawn is the fallback an operator reaches for when a shape is
/// refused, and it is the one that silently loses the doctrine. Pinning the
/// difference keeps `--role Worker` the answer rather than a habit.
#[test]
fn the_roleless_fallback_shape_carries_no_worker_doctrine() {
    use codeterm_types::agent::role_kind::builtins;
    const ASSIGNMENT_TOKEN: &str = "OPAQUE-ROLELESS-ASSIGNMENT-8d33a";

    let doctrine = crate::service::role_preset::builtin_guidance(builtins::WORKER)
        .expect("the builtin Worker kind carries bundled doctrine");
    let composed = super::role_onboarding_task(Some(ASSIGNMENT_TOKEN), None, None, None)
        .expect("roleless system prompt");

    assert_eq!(composed.matches(ASSIGNMENT_TOKEN).count(), 1);
    assert!(
        !composed.contains(doctrine.trim()),
        "a roleless spawn carries no Worker doctrine, which is why it is not the mesh shape"
    );
}

#[test]
fn mesh_spawn_return_route_reaches_the_launch_prompt_once() {
    const PEER: &str = "opaque-origin-peer-7da32";
    const TAB: &str = "opaque-origin-tab-b8219";
    const ASSIGNMENT: &str = "opaque-assignment-936ac";
    for (role, capable) in [
        (Some("Orchestrator"), true),
        (Some("Worker"), true),
        (None, false),
    ] {
        let params = SpawnAgentParams {
            role: role.map(str::to_string),
            task: Some(ASSIGNMENT.into()),
            report_target_mesh_peer: Some(PEER.into()),
            report_target_tab_id: Some(TAB.into()),
            ..Default::default()
        };
        let prompt = super::spawn_launch_task(&params, capable).expect("launch prompt");
        assert_eq!(prompt.matches(PEER).count(), 1);
        assert_eq!(prompt.matches(TAB).count(), 1);
        assert_eq!(prompt.matches(ASSIGNMENT).count(), 1);
    }
}

#[test]
fn mesh_spawn_return_route_does_not_guess_partial_or_local_targets() {
    for (peer, tab) in [
        (None, Some("opaque-local-tab")),
        (Some("opaque-peer"), None),
        (Some(" "), Some("opaque-tab")),
    ] {
        let params = SpawnAgentParams {
            task: Some("opaque-assignment".into()),
            report_target_mesh_peer: peer.map(str::to_string),
            report_target_tab_id: tab.map(str::to_string),
            ..Default::default()
        };
        assert_eq!(
            super::spawn_launch_task(&params, true),
            super::role_launch_task(params.task.as_deref(), None, None, None, true),
        );
    }
}

#[test]
fn mesh_spawn_return_route_prefers_the_matching_owned_peer_identity() {
    const PEER_NAME: &str = "opaque-peer-alias";
    const PEER_ID: &str = "opaque-stable-peer-id";
    let mut params = SpawnAgentParams {
        task: Some("opaque-assignment".into()),
        report_target_mesh_peer: Some(PEER_NAME.into()),
        report_target_tab_id: Some("opaque-recipient".into()),
        ownership: Some(codeterm_types::pty::RemoteOwnership {
            controller_title: "opaque-controller".into(),
            controller_tab_id: None,
            peer_id: PEER_ID.into(),
            peer_name: PEER_NAME.into(),
            team: None,
        }),
        ..Default::default()
    };
    let prompt = super::spawn_launch_task(&params, true).unwrap();
    assert_eq!(prompt.matches(PEER_ID).count(), 1);
    assert!(!prompt.contains(PEER_NAME));
    params.report_target_mesh_peer = Some("opaque-other-peer".into());
    let prompt = super::spawn_launch_task(&params, true).unwrap();
    assert!(prompt.contains("opaque-other-peer"));
    assert!(!prompt.contains(PEER_ID));
}

#[test]
fn tool_less_capability_selects_assignment_without_cli_contract_fragments() {
    let registry = crate::agent::registry::AgentRegistry::new();
    let task = crate::service::plan::worker_identity::attach_worker_identity(
        "opaque identity",
        "opaque assignment",
    );
    let params = SpawnAgentParams {
        agent: Some("opaque-provider".into()),
        role: Some("Worker".into()),
        task: Some(task),
        ..Default::default()
    };
    registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("opaque-provider").with_tool_less(true),
    ));
    assert_eq!(
        super::spawn_launch_task_for_provider(&registry, &params, false),
        Some("opaque identity\n\nopaque assignment".into())
    );
    assert_eq!(
        super::provider_launch_task(
            &registry,
            "opaque-provider",
            params.task.as_deref(),
            Some("Worker"),
            None,
            None,
        ),
        Some("opaque identity\n\nopaque assignment".into())
    );
    registry.register_provider(Box::new(crate::agent::test_provider::MockProvider::new(
        "opaque-provider",
    )));
    let ordinary = super::spawn_launch_task_for_provider(&registry, &params, false).unwrap();
    assert!(ordinary.contains(crate::prompts::AGENT_CODETERM_PRIMER.trim()));
    assert!(ordinary.contains(crate::service::plan::worker_identity::WORKER_ACK_INSTRUCTION));
}

#[test]
fn tool_less_composition_excludes_memory_management() {
    let rendered = super::tool_less_prompt(Some("OPAQUE_TOOL_LESS")).expect("assignment");
    assert_eq!(rendered, "OPAQUE_TOOL_LESS");
    assert_eq!(
        rendered
            .matches(crate::prompts::MEM_MANAGEMENT.trim())
            .count(),
        0
    );
}

#[test]
fn utility_guidance_reaches_managers_and_roleless_but_not_workers() {
    for (role, profile) in [
        (None, None),
        (Some("Orchestrator"), None),
        (Some("Manager"), Some("planner")),
    ] {
        let prompt = super::role_onboarding_task(Some("opaque-task"), role, profile, None).unwrap();
        assert_eq!(
            prompt
                .matches(crate::prompts::UTILITY_TAB_GUIDANCE.trim())
                .count(),
            1
        );
        assert_eq!(
            prompt
                .matches(crate::prompts::UNIT_QUALITY_GUIDANCE.trim())
                .count(),
            1
        );
    }
    let worker =
        super::role_onboarding_task(Some("opaque-task"), Some("Worker"), None, None).unwrap();
    assert!(!worker.contains(crate::prompts::UTILITY_TAB_GUIDANCE.trim()));
    assert!(!worker.contains(crate::prompts::UNIT_QUALITY_GUIDANCE.trim()));
    assert!(crate::prompts::UTILITY_TAB_GUIDANCE.lines().count() <= 3);
}

#[test]
fn built_in_plugins_follow_the_routing_contract_and_are_absent_without_contributors() {
    const SECTION: &str = "Built-in plugins:\n- OPAQUE_CORE_LINE_q7";
    let primer = crate::prompts::AGENT_CODETERM_PRIMER.trim();
    let routing_contract = crate::prompts::AGENT_ROUTING_CONTRACT.trim();
    let before_plugins = format!("{primer}\n\n{routing_contract}\n\n{SECTION}\n\n");

    let plain = super::agent_system_prompt_with_plugins(Some("opaque-task"), None);
    assert!(!plain.contains("Built-in plugins:"));
    assert_eq!(plain.matches(routing_contract).count(), 1);
    let with = super::agent_system_prompt_with_plugins(Some("opaque-task"), Some(SECTION));
    assert!(with.starts_with(&before_plugins));
    assert!(with.find(routing_contract) < with.find(SECTION));
    assert_eq!(with.replacen(&format!("{SECTION}\n\n"), "", 1), plain);

    let worker_plain =
        super::worker_agent_system_prompt_with_plugins(None, "opaque", None, None, None);
    assert!(!worker_plain.contains("Built-in plugins:"));
    assert_eq!(worker_plain.matches(routing_contract).count(), 1);
    let worker =
        super::worker_agent_system_prompt_with_plugins(None, "opaque", None, None, Some(SECTION));
    assert_eq!(worker.matches(&before_plugins).count(), 1);
    assert!(worker.find(routing_contract) < worker.find(SECTION));
    assert_eq!(
        worker.replacen(&format!("{SECTION}\n\n"), "", 1),
        worker_plain
    );
}

#[test]
fn worker_kind_prompt_reaches_task_bound_and_taskless_launches() {
    use codeterm_types::agent::role_kind::builtins;
    for kind in [builtins::QA, builtins::RELEASE_MANAGER, builtins::REVIEWER] {
        let guidance = crate::service::role_preset::builtin_guidance(kind).unwrap();
        for task_id in [None, Some("opaque-task")] {
            for system_prompt_capable in [false, true] {
                let params = SpawnAgentParams {
                    role: Some("Worker".into()),
                    role_profile: Some(kind.into()),
                    task_id: task_id.map(str::to_string),
                    execution_intent: Some(crate::plan::ExecutionIntent::Mutating),
                    task: Some("opaque-assignment".into()),
                    ..Default::default()
                };
                let prompt = super::spawn_launch_task(&params, system_prompt_capable).unwrap();
                assert_eq!(
                    prompt.matches(guidance.trim()).count(),
                    1,
                    "{kind} {task_id:?}"
                );
                assert_eq!(prompt.matches("opaque-assignment").count(), 1);
            }
        }
    }
}

#[test]
fn core_apps_section_reaches_managers_and_roleless_but_never_leaks_managers_only_to_workers() {
    use include_dir::{Dir, DirEntry, File};

    static MGR_ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new(
            "mgr-board/domios-app.json",
            br#"{"title":"Mgr Board","description":"Manager-only planning board","icon":"layout","audience":"managers"}"#,
        )),
        DirEntry::File(File::new("mgr-board/index.html", b"<html></html>")),
    ];
    static ALL_ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new(
            "all-pad/domios-app.json",
            br#"{"title":"All Pad","description":"Shared pad for every role","icon":"sparkles","audience":"all"}"#,
        )),
        DirEntry::File(File::new("all-pad/index.html", b"<html></html>")),
    ];
    static MGR_ONLY_ROOT: Dir<'static> =
        Dir::new("", &[DirEntry::Dir(Dir::new("mgr-board", MGR_ENTRIES))]);
    static MIXED_ROOT: Dir<'static> = Dir::new(
        "",
        &[
            DirEntry::Dir(Dir::new("mgr-board", MGR_ENTRIES)),
            DirEntry::Dir(Dir::new("all-pad", ALL_ENTRIES)),
        ],
    );

    {
        let _guard = crate::service::workspace_apps::core_apps::install_for_test(
            &[(
                "mgr-board",
                "0000000000000000000000000000000000000000000000000000000000000000",
            )],
            &MGR_ONLY_ROOT,
        );
        for (role, profile) in [
            (Some("Orchestrator"), None),
            (Some("Manager"), Some("planner")),
            (Some("Manager"), Some("cartographer")),
            (Some("Manager"), Some("curator")),
            (None, None),
        ] {
            let prompt =
                super::role_onboarding_task(Some("opaque-task"), role, profile, None).unwrap();
            assert!(
                prompt.contains("Core apps:\n- mgr-board (Mgr Board):"),
                "{role:?}/{profile:?} must receive managers core app"
            );
        }
        let worker =
            super::role_onboarding_task(Some("opaque-task"), Some("Worker"), None, None).unwrap();
        assert!(
            !worker.contains("Core apps:"),
            "worker must not receive Core apps heading when only managers apps exist"
        );
        assert!(
            !worker.contains("mgr-board"),
            "managers-only core app must never leak into worker prompt"
        );
        assert!(worker.contains(crate::prompts::PLUGIN_DISCOVERY_RULE.trim()));
    }

    {
        let _guard = crate::service::workspace_apps::core_apps::install_for_test(
            &[
                (
                    "mgr-board",
                    "0000000000000000000000000000000000000000000000000000000000000000",
                ),
                (
                    "all-pad",
                    "1111111111111111111111111111111111111111111111111111111111111111",
                ),
            ],
            &MIXED_ROOT,
        );
        let orch =
            super::role_onboarding_task(Some("opaque-task"), Some("Orchestrator"), None, None)
                .unwrap();
        assert!(orch.contains("mgr-board"));
        assert!(orch.contains("all-pad"));

        let worker =
            super::role_onboarding_task(Some("opaque-task"), Some("Worker"), None, None).unwrap();
        assert!(worker.contains("all-pad"));
        assert!(!worker.contains("mgr-board"));
    }
}

fn register_team(planning_enabled: bool) -> String {
    use codeterm_team_package::{RoleKind, RoleStart, StartMode};
    use codeterm_types::team::role_registration::{PinnedPackage, RoleRegistration};
    let team_id = codeterm_types::team::Team::mint_id();
    for (kind, name) in [
        (RoleKind::Manager, "orchestrator"),
        (RoleKind::Worker, "opaque_specialist"),
    ] {
        crate::service::team_roles::TeamRoleStore::global()
            .register(RoleRegistration {
                team_id: team_id.clone(),
                kind,
                name: name.into(),
                label: name.into(),
                description: None,
                start: RoleStart::Mode(if kind == RoleKind::Manager {
                    StartMode::WithTeam
                } else {
                    StartMode::OnDemand
                }),
                package: PinnedPackage {
                    name: "dev.example/opaque".into(),
                    version: "1.0.0".into(),
                },
                instructions: format!("opaque-{name}-prose"),
                model: None,
                reasoning: None,
                consent_decision_id: None,
                files: Vec::new(),
                skills: Vec::new(),
                specialization: None,
                planning_enabled,
                registered_at: 1,
            })
            .unwrap();
    }
    team_id
}

#[test]
fn planless_team_orchestrator_prompt_drops_plan_guidance_for_direct_worker_spawns() {
    let plan_flags = crate::prompts::PLAN_TASK_FLAGS.trim();
    let planless = crate::prompts::PLANLESS_TEAM.trim();
    for planning in [true, false] {
        let team_id = register_team(planning);
        let launch = super::role_onboarding_task(
            Some("opaque-goal"),
            Some("Orchestrator"),
            None,
            Some(&team_id),
        )
        .unwrap();
        let bootstrap = crate::service::role_identity::ManagerBootstrapInputs {
            role: "Orchestrator".into(),
            role_kind: "orchestrator".into(),
            team_id: team_id.clone(),
            team_name: "opaque-team".into(),
            plan_id: "opaque-plan-id".into(),
            project: "opaque-project".into(),
            coordination: None,
        }
        .compose();
        for prompt in [&launch, &bootstrap] {
            assert_eq!(prompt.matches("opaque-orchestrator-prose").count(), 1);
            assert!(prompt.contains("opaque_specialist"), "{prompt}");
            assert_eq!(prompt.contains(plan_flags), planning, "{prompt}");
            assert_eq!(prompt.matches(planless).count(), usize::from(!planning));
        }
        assert_eq!(bootstrap.contains("opaque-plan-id"), planning);
        assert_eq!(launch.matches("opaque-goal").count(), 1);
    }
}
