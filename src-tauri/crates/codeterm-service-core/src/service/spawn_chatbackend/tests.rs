use std::collections::{HashMap, HashSet};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::json;

use super::{
    accept_watcher_verdict_id, admission_busy_delay_ms, apply_watcher_outcome_to_spec,
    clear_stale_watcher_inflight_spec, delta_signature, execute_watcher_actions_with,
    extract_watcher_verdicts, next_poll_delay_ms, plan_poll_tick, plan_watcher_tick,
    tick_input_json, wait_poll_tick, WatcherTickPlan, POLL_ACTIVE_MS, POLL_ADMISSION_BUSY_MS,
    POLL_IDLE_MS, POLL_WAKE_FLOOR_MS,
};
use crate::agent::chat_types::{ChatMsg, StructuredChat};
use crate::multiplexer::types::{WatcherPolicy, WatcherSpec};
use crate::service::watcher::{apply_guardrails, parse_verdict, WatcherVerdictStatus};

fn delta(n: usize, cursor: Option<&str>) -> StructuredChat {
    StructuredChat {
        messages: (0..n)
            .map(|i| ChatMsg {
                id: i.to_string(),
                ..Default::default()
            })
            .collect(),
        cursor: cursor.map(|c| c.to_string()),
        done: None,
        observations: Vec::new(),
    }
}

#[test]
fn cadence_is_fast_while_active() {
    assert_eq!(next_poll_delay_ms(true, POLL_IDLE_MS), POLL_ACTIVE_MS);
    assert_eq!(next_poll_delay_ms(true, POLL_ACTIVE_MS), POLL_ACTIVE_MS);
    const { assert!(POLL_ACTIVE_MS <= 80, "active cadence must be near-token") };
}

#[test]
fn admission_busy_backs_off_without_shortening_an_idle_cadence() {
    assert_eq!(
        admission_busy_delay_ms(POLL_ACTIVE_MS),
        POLL_ADMISSION_BUSY_MS
    );
    assert_eq!(admission_busy_delay_ms(POLL_IDLE_MS), POLL_IDLE_MS);
}

#[test]
fn cadence_backs_off_to_idle_when_quiet() {
    let mut d = POLL_ACTIVE_MS;
    let mut steps = 0;
    loop {
        let next = next_poll_delay_ms(false, d);
        assert!((POLL_ACTIVE_MS..=POLL_IDLE_MS).contains(&next));
        assert!(next > d || next == POLL_IDLE_MS, "must grow until capped");
        d = next;
        steps += 1;
        if d == POLL_IDLE_MS {
            break;
        }
        assert!(steps < 20, "must converge to idle cap");
    }
    assert_eq!(next_poll_delay_ms(false, POLL_IDLE_MS), POLL_IDLE_MS);
}

#[test]
fn tick_emits_and_advances_cursor_on_nonempty_delta() {
    let tick = plan_poll_tick(&delta(2, Some("c2")), Some("c1".into()), POLL_IDLE_MS, None);
    assert!(tick.emit, "non-empty delta must emit");
    assert_eq!(tick.cursor.as_deref(), Some("c2"), "cursor advances");
    assert_eq!(tick.delay_ms, POLL_ACTIVE_MS, "active => fast next poll");
}

#[test]
fn tick_idle_does_not_emit_and_keeps_cursor() {
    let tick = plan_poll_tick(&delta(0, None), Some("c1".into()), POLL_ACTIVE_MS, None);
    assert!(!tick.emit, "empty delta must NOT emit");
    assert_eq!(
        tick.cursor.as_deref(),
        Some("c1"),
        "cursor unchanged when idle"
    );
    assert!(tick.delay_ms > POLL_ACTIVE_MS, "idle backs off");
}

#[test]
fn tick_suppresses_byte_identical_delta() {
    let d = delta(1, Some("liveFrom"));
    let sig = delta_signature(&d);
    let t1 = plan_poll_tick(&d, Some("c0".into()), POLL_ACTIVE_MS, None);
    assert!(t1.emit, "first delta must emit");
    assert_eq!(t1.signature, Some(sig));
    let t2 = plan_poll_tick(&d, t1.cursor.clone(), t1.delay_ms, t1.signature);
    assert!(!t2.emit, "byte-identical re-returned delta must NOT emit");
    assert_eq!(t2.signature, Some(sig), "signature unchanged");
    assert_eq!(t2.delay_ms, POLL_ACTIVE_MS, "still active while streaming");
}

#[test]
fn tick_emits_when_delta_grows() {
    let d1 = delta(1, Some("c1"));
    let t1 = plan_poll_tick(&d1, None, POLL_IDLE_MS, None);
    assert!(t1.emit);
    let d2 = delta(2, Some("c2"));
    let t2 = plan_poll_tick(&d2, t1.cursor.clone(), t1.delay_ms, t1.signature);
    assert!(t2.emit, "grown delta must emit");
    assert_ne!(t2.signature, t1.signature, "signature reflects new content");
}

#[test]
fn tick_idle_preserves_last_signature_for_later_dedup() {
    let d = delta(1, Some("c1"));
    let t1 = plan_poll_tick(&d, None, POLL_ACTIVE_MS, None);
    assert!(t1.emit);
    let idle = plan_poll_tick(
        &delta(0, None),
        t1.cursor.clone(),
        t1.delay_ms,
        t1.signature,
    );
    assert!(!idle.emit, "empty delta does not emit");
    assert_eq!(idle.signature, t1.signature, "idle keeps prior signature");
    let again = plan_poll_tick(&d, idle.cursor.clone(), idle.delay_ms, idle.signature);
    assert!(
        !again.emit,
        "same content after an idle gap must stay suppressed"
    );
}

#[test]
fn poll_loop_spawn_does_not_need_ambient_runtime() {
    assert!(
        tokio::runtime::Handle::try_current().is_err(),
        "test must reproduce the no-ambient-runtime context"
    );

    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let bare = std::panic::catch_unwind(|| {
        tokio::spawn(async {});
    });
    std::panic::set_hook(prev);
    assert!(
        bare.is_err(),
        "precondition: tokio::spawn must panic without an ambient runtime"
    );

    let (tx, rx) = mpsc::channel();
    super::spawn_bg(async move {
        let _ = tx.send(());
    });
    rx.recv_timeout(Duration::from_secs(5))
        .expect("poll loop future must run on the tauri runtime, not the ambient one");
}

fn watcher_spec() -> WatcherSpec {
    WatcherSpec {
        charter: "watch".into(),
        policy: WatcherPolicy::clamped(Some(30), Some(60), Some(3)),
        observations: json!({ "chatTail": 2 }),
        state: json!({ "phase": "start" }),
        tick: 4,
        last_tick_ms: Some(1_000),
        last_status: None,
        tick_inflight_since_ms: None,
    }
}

#[test]
fn watcher_due_tab_fires_exactly_one_tick_per_interval() {
    let mut spec = watcher_spec();
    let mut watcher_tick_calls = 0;

    let plan = plan_watcher_tick(&spec, 31_000, false);
    assert_eq!(plan, WatcherTickPlan::Arm { tick: 5 });
    let WatcherTickPlan::Arm { tick } = plan else {
        unreachable!();
    };
    watcher_tick_calls += 1;
    spec.tick = tick;
    spec.tick_inflight_since_ms = Some(31_000);
    let input = tick_input_json(tick, 31_000, spec.state.clone(), json!({ "tabs": [] }));
    assert_eq!(input["tick"], 5);
    assert_eq!(input["nowMs"], 31_000);
    assert_eq!(input["state"], json!({ "phase": "start" }));
    assert!(input.get("observations").is_some());

    assert_eq!(
        plan_watcher_tick(&spec, 31_001, false),
        WatcherTickPlan::BlockedInflight
    );
    assert_eq!(watcher_tick_calls, 1);
}

#[test]
fn watcher_does_not_tick_while_plugin_explicitly_busy_or_inflight() {
    let mut spec = watcher_spec();
    assert_eq!(
        plan_watcher_tick(&spec, 31_000, true),
        WatcherTickPlan::Wait
    );

    spec.tick_inflight_since_ms = Some(30_000);
    assert_eq!(
        plan_watcher_tick(&spec, 90_000, true),
        WatcherTickPlan::BlockedInflight
    );
}

#[test]
fn watcher_verdict_apply_path_clears_inflight_updates_state_and_yields_actions() {
    let delta = StructuredChat {
        messages: vec![ChatMsg {
            id: "v1".into(),
            kind: "watcher_verdict".into(),
            content: r#"{"status":"stalled","summary":"needs help","state":{"phase":"stalled"},"actions":[{"kind":"nudge","tab":"worker-1","message":"status?"}]}"#.into(),
            ..Default::default()
        }],
        cursor: Some("c1".into()),
        done: Some(true),
        observations: Vec::new(),
    };
    let verdicts = extract_watcher_verdicts(&delta);
    assert_eq!(verdicts.len(), 1);
    assert_eq!(verdicts[0].0, "v1");

    let verdict = parse_verdict(&verdicts[0].1);
    assert_eq!(verdict.status, WatcherVerdictStatus::Stalled);
    let group = HashSet::from(["worker-1".to_string()]);
    let outcome = apply_guardrails(
        &verdict,
        &WatcherPolicy::clamped(Some(30), Some(60), Some(3)),
        &group,
        &HashMap::new(),
        42_000,
        &json!({ "phase": "old" }),
    );
    assert_eq!(outcome.state, json!({ "phase": "stalled" }));
    assert_eq!(outcome.allowed_actions.len(), 1);

    let mut spec = watcher_spec();
    spec.tick_inflight_since_ms = Some(31_000);
    let actions = outcome.allowed_actions.clone();
    assert!(apply_watcher_outcome_to_spec(&mut spec, outcome, 42_000));
    let mut cooldowns = HashMap::new();
    let mut nudges: Vec<(String, String)> = Vec::new();
    let mut notifications: Vec<String> = Vec::new();
    let mut reports: Vec<String> = Vec::new();
    execute_watcher_actions_with(
        "watcher-1",
        &actions,
        42_000,
        &mut cooldowns,
        |tab, message| {
            nudges.push((tab.to_string(), message.to_string()));
            Ok(())
        },
        |message| notifications.push(message.to_string()),
        |message| {
            reports.push(message.to_string());
            Ok(())
        },
    );
    assert_eq!(spec.state, json!({ "phase": "stalled" }));
    assert_eq!(spec.last_status.as_deref(), Some("stalled"));
    assert_eq!(spec.last_tick_ms, Some(42_000));
    assert_eq!(spec.tick_inflight_since_ms, None);
    assert_eq!(
        nudges,
        vec![("worker-1".to_string(), "status?".to_string())]
    );
    assert_eq!(cooldowns.get("worker-1"), Some(&42_000));
    assert!(notifications.is_empty());
    assert!(reports.is_empty());
}

#[test]
fn late_verdict_after_watchdog_clear_is_dropped() {
    let mut spec = watcher_spec();
    spec.tick_inflight_since_ms = Some(1_000);
    assert!(clear_stale_watcher_inflight_spec(&mut spec, 301_000));
    assert_eq!(spec.tick_inflight_since_ms, None);
    assert_eq!(spec.last_tick_ms, Some(301_000));

    let verdict = parse_verdict(
        r#"{"status":"stalled","summary":"late","state":{"phase":"late"},"actions":[{"kind":"notify","message":"late"}]}"#,
    );
    let outcome = apply_guardrails(
        &verdict,
        &spec.policy,
        &HashSet::new(),
        &HashMap::new(),
        302_000,
        &spec.state,
    );
    let actions = outcome.allowed_actions.clone();
    let applied = apply_watcher_outcome_to_spec(&mut spec, outcome, 302_000);
    let mut action_count = 0;
    let mut cooldowns = HashMap::new();
    if applied {
        execute_watcher_actions_with(
            "watcher-1",
            &actions,
            302_000,
            &mut cooldowns,
            |_, _| Ok(()),
            |_| action_count += 1,
            |_| Ok(()),
        );
    }
    assert!(!applied);
    assert_eq!(action_count, 0);
    assert_eq!(spec.state, json!({ "phase": "start" }));
    assert_eq!(spec.last_status, None);
}

#[test]
fn replayed_verdict_id_executes_actions_once() {
    let mut seen = HashMap::new();
    let mut action_count = 0;
    let tab_id = "watcher-1";
    let verdict_id = "verdict-1";
    let raw = r#"{"status":"attention","summary":"notify","actions":[{"kind":"notify","message":"heads up"}]}"#;

    for _ in 0..2 {
        if !accept_watcher_verdict_id(&mut seen, tab_id, verdict_id) {
            continue;
        }
        let verdict = parse_verdict(raw);
        let outcome = apply_guardrails(
            &verdict,
            &WatcherPolicy::clamped(Some(30), Some(60), Some(3)),
            &HashSet::new(),
            &HashMap::new(),
            42_000,
            &json!({}),
        );
        action_count += outcome.allowed_actions.len();
    }

    assert_eq!(action_count, 1);
}

#[test]
fn restored_tab_with_ancient_last_tick_fires_one_tick_not_burst() {
    let mut restored = watcher_spec();
    restored.last_tick_ms = Some(1_000);
    restored.tick_inflight_since_ms = None;
    restored.state = json!({ "phase": "restored" });

    assert_eq!(
        plan_watcher_tick(&restored, 301_000, false),
        WatcherTickPlan::Arm { tick: 5 }
    );
    restored.tick = 5;
    restored.tick_inflight_since_ms = Some(301_000);
    assert_eq!(
        plan_watcher_tick(&restored, 301_001, false),
        WatcherTickPlan::BlockedInflight
    );
    assert_eq!(restored.state, json!({ "phase": "restored" }));
}

#[test]
fn guardrail_group_includes_the_orchestrator() {
    let group = super::guardrail_group(crate::service::watcher::WatchGroup {
        orchestrator_id: "orch-1".into(),
        tab_ids: vec!["worker-1".into(), "planner-1".into()],
    });
    assert!(
        group.contains("orch-1"),
        "nudging the own orchestrator is the canonical case"
    );
    assert!(group.contains("worker-1"));
    assert_eq!(group.len(), 3);
}

#[test]
fn runtime_task_without_instructions_keeps_preamble() {
    let mut agent = crate::service::spawn::AgentSpawnSpec {
        task: Some("opaque-task".into()),
        task_preamble: Some("opaque-prefix".into()),
        ..Default::default()
    };
    assert_eq!(
        super::runtime_initial_payload(&agent, None, None),
        Some(super::RuntimeFirstTurn::Task(
            "opaque-prefixopaque-task".into()
        ))
    );
    agent.task = Some("  ".into());
    assert!(super::runtime_initial_payload(&agent, None, None).is_none());
}

#[test]
fn runtime_brief_rides_instructions_when_manifest_declares_system_prompt() {
    let agent = crate::service::spawn::AgentSpawnSpec {
        task: Some("opaque-brief".into()),
        ..Default::default()
    };
    let provider =
        crate::agent::test_provider::MockProvider::with_system_prompt_flag("opaque", "--opaque");
    let Some(super::RuntimeFirstTurn::Starter(turn)) =
        super::runtime_initial_payload(&agent, Some(&provider), None)
    else {
        panic!("system-prompt provider must receive the starter only");
    };
    assert!(!turn.contains("opaque-brief"));
    let prefix = crate::agent::provider::StarterPrompt::AssignedTask
        .system_prefix()
        .expect("assigned-task starter is system-framed");
    assert!(turn.starts_with(prefix.as_str()));
}

#[test]
fn remote_chatbackend_worker_spawn_preserves_origin_parent_binding() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::{AgentRole, TabBacking};
    use crate::service::spawn::SpawnTabSpec;
    use crate::service::spawn_capability::test_backend::SpawnableTestBackend;

    const PROVIDER: &str = "opaque-backend";
    const PARENT: &str = "origin-orchestrator";
    const PEER: &str = "origin-peer";
    let mut mux = MultiplexerState::empty();
    let workspace_id = mux.create_workspace("Remote Worker".into(), None).id;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let service = &fixture.service;
    service.chatbackend_registry.register(
        PROVIDER,
        std::sync::Arc::new(SpawnableTestBackend { id: PROVIDER }),
    );
    let spec = SpawnTabSpec::from_agent_params_with_chatbackends(
        &service.chatbackend_registry,
        crate::service::SpawnAgentParams {
            agent: Some(PROVIDER.into()),
            workspace_id: Some(workspace_id),
            role: Some("Worker".into()),
            role_profile: Some("reviewer".into()),
            can_spawn: Some(false),
            report_target_tab_id: Some(PARENT.into()),
            report_target_mesh_peer: Some(PEER.into()),
            ownership: Some(codeterm_types::pty::RemoteOwnership {
                controller_title: "Orchestrator".into(),
                controller_tab_id: Some(PARENT.into()),
                peer_id: PEER.into(),
                peer_name: "Origin".into(),
                team: None,
            }),
            ..Default::default()
        },
    );

    let handle = service
        .spawn_chatbackend_impl_with_state_change(spec, true)
        .unwrap();
    {
        let mux = service.mux.read();
        let tab = mux.get_tab(&handle.tab_id).unwrap();
        assert!(matches!(
            &tab.backing,
            TabBacking::ChatBackend { plugin_id, session_id }
                if plugin_id == PROVIDER && session_id == "session"
        ));
        assert_eq!(tab.role.as_ref(), Some(&AgentRole::Worker));
        assert_eq!(tab.role_profile.as_deref(), Some("reviewer"));
        assert!(!tab.can_spawn);
        assert!(tab.parent_tab_id.is_none());
        assert!(tab.team_id.is_none());
        assert_eq!(tab.report_target_tab_id.as_deref(), Some(PARENT));
        assert_eq!(tab.report_target_mesh_peer.as_deref(), Some(PEER));
        let ownership = tab.ownership.as_ref().unwrap();
        assert_eq!(ownership.controller_tab_id.as_deref(), Some(PARENT));
        assert_eq!(ownership.peer_id, PEER);
    }
    service.close_tab(&handle.tab_id).unwrap();
}

#[test]
fn manager_launch_config_uses_committed_team_after_placement() {
    use crate::service::orchestrator::compose_runtime_system_prompt;
    use crate::service::spawn::SpawnTabSpec;
    use crate::service::spawn_capability::test_backend::SpawnableTestBackend;

    const ASSIGNMENT: &str = "fragment-97α\n$opaque `x` {task}";
    const OVERLAY: &str = "opaque-overlay";
    let (mut mux, owner) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&owner).unwrap();
    mux.set_orchestrator_role(&owner).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&owner).unwrap().team_id;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.chatbackend_registry.register(
        "opaque-backend",
        std::sync::Arc::new(SpawnableTestBackend {
            id: "opaque-backend",
        }),
    );
    let mut params = crate::service::SpawnAgentParams {
        agent: Some("opaque-backend".into()),
        role: Some("Orchestrator".into()),
        workspace_id: Some(workspace),
        existing_tab_id: Some(owner.clone()),
        task: Some(ASSIGNMENT.into()),
        system_prompt: Some(OVERLAY.into()),
        manager_bootstrap: Some(crate::service::role_identity::ManagerBootstrapInputs {
            role: "Orchestrator".into(),
            role_kind: "orchestrator".into(),
            team_id: "opaque-stale-team".into(),
            team_name: "opaque-stale-name".into(),
            plan_id: "opaque-plan".into(),
            project: "opaque-project".into(),
            coordination: Some("opaque-counterpart".into()),
        }),
        ..Default::default()
    };
    params.normalize_role_profile().unwrap();
    params.system_prompt = compose_runtime_system_prompt(&mut params);
    let spec = SpawnTabSpec::from_agent_params_with_chatbackends(
        &fixture.service.chatbackend_registry,
        params,
    );
    let (handle, launch) = fixture.service.stage_chatbackend_spawn(spec, true).unwrap();
    assert_eq!(handle.tab_id, owner);
    let prompt = format!(
        "{}\n\n{}",
        launch.config["hostSystemPrompt"].as_str().unwrap(),
        launch.config["customPrompt"].as_str().unwrap_or_default()
    );
    assert!(prompt.contains(&team_id));
    assert!(!prompt.contains("opaque-stale-team"));
    assert!(!prompt.contains("opaque-stale-name"));
    for fragment in [
        ASSIGNMENT,
        OVERLAY,
        "opaque-counterpart",
        "opaque-plan",
        "opaque-project",
    ] {
        assert_eq!(prompt.matches(fragment).count(), 1);
    }
    assert_eq!(launch.history_meta, launch.config);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&owner)
            .unwrap()
            .team_id
            .as_deref(),
        Some(team_id.as_str())
    );
}

#[test]
fn runtime_orchestrator_in_unfocused_folderless_workspace_delivers_brief_once() {
    use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
    use crate::service::{agent_runtime, test_fixture::ServiceFixture, SpawnAgentParams};
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    use serde_json::Value;
    use std::sync::Arc;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    const PROVIDER: &str = "orchestrator-runtime-fixture";
    const BRIEF: &str = "fragment-97α\n$opaque `x` {task}";
    const SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:op.kind,params:op}},state:null};
  },
  runtimeResponse(ctx, op) {
    const result = {
      initialize: {kind:'initialized'},
      openThread: {kind:'threadLoaded',threadId:ctx.bindingNonce,settings:op.settings},
      submitTurn: {kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:'fixture-turn'}
    }[op.kind];
    return {kind:'complete',result};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.create_workspace("unfocused fixture".into(), None);
    let tab_id = mux.create_tab(&workspace.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    fixture.set_agent_full_access(false);
    let _storage = fixture.install_seeded_storage_desk();
    let binary = std::env::current_exe().unwrap();
    let manifest = PluginManifest::from_json_str(
        &json!({
            "id":PROVIDER,"version":"1.0.0","displayName":"Runtime Fixture",
            "capabilities":{
                "agentProvider":true,
                "chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},
                "agentRuntime":{
                    "runtime":"stdio-jsonrpc","command":{"binary":binary,"args":[]},
                    "requestMethods":{"initialize":["initialize"],"openThread":["openThread"],"submitTurn":["submitTurn"]},
                    "notificationMethods":[]
                }
            },
            "spawn":{
                "readinessStrategy":{"kind":"fixed_delay","durationMs":0},
                "taskDelivery":"pty_input","verifySubmit":{"kind":"none"},
                "systemPromptDelivery":{"kind":"session_config"}
            },
            "permissions":{"subprocess":{"allow":[binary]}}
        })
        .to_string(),
    )
    .unwrap();
    let service = &fixture.service;
    service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(PROVIDER, SOURCE.into()).unwrap()),
        )));

    let requests = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let captured = requests.clone();
    let _process = agent_runtime::process::test_ports::register(&tab_id, move || {
        let (process, peer) = agent_runtime::process::test_ports::connected();
        let captured = captured.clone();
        crate::async_runtime::spawn(async move {
            let (reader, mut writer) = tokio::io::split(peer);
            let mut lines = BufReader::new(reader).lines();
            while let Some(line) = lines.next_line().await.unwrap() {
                let request: Value = serde_json::from_str(&line).unwrap();
                let reply = json!({"id":request["id"],"result":{}});
                captured.lock().push(request);
                writer
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        process
    });

    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let spawned = crate::async_runtime::block_on(async {
        let spawned = service
            .spawn_agent(
                SpawnAgentParams {
                    agent: Some(PROVIDER.into()),
                    role: Some("Orchestrator".into()),
                    can_spawn: Some(true),
                    workspace_id: Some(workspace.id.clone()),
                    existing_tab_id: Some(tab_id.clone()),
                    task: Some(BRIEF.into()),
                    ..Default::default()
                },
                Some(ready_tx),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), ready_rx)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        spawned
    });

    let thread = {
        let mux = service.mux.read();
        assert_ne!(mux.get_active_workspace().unwrap().id, workspace.id);
        assert!(mux.get_workspace(&workspace.id).unwrap().cwd.is_none());
        assert_eq!(spawned.tab_id, tab_id);
        assert!(spawned.team_id.is_none());
        let tab = mux.get_tab(&tab_id).unwrap();
        assert_eq!(tab.role_profile.as_deref(), Some("orchestrator"));
        let thread = tab
            .agent_session_id
            .clone()
            .filter(|id| !id.is_empty())
            .unwrap();
        assert_eq!(
            tab.backing,
            TabBacking::ChatBackend {
                plugin_id: PROVIDER.into(),
                session_id: thread.clone(),
            }
        );
        thread
    };
    assert_eq!(
        agent_runtime::process::test_ports::spawned_cwd(&tab_id),
        Some(codeterm_paths::strip_verbatim_prefix(
            std::env::current_dir().unwrap().to_str().unwrap()
        ))
    );

    {
        let requests = requests.lock();
        let frames: Vec<_> = requests
            .iter()
            .filter_map(|request| request["method"].as_str())
            .collect();
        assert_eq!(frames, ["initialize", "openThread", "submitTurn"]);
        let instructions = requests[1]["params"]["instructions"].as_str().unwrap();
        assert_eq!(instructions.matches(BRIEF).count(), 1);
        assert_eq!(requests[2]["params"]["threadId"], thread);
        let turn = requests[2]["params"]["input"]["text"].as_str().unwrap();
        assert!(!turn.contains(BRIEF));
    }
    agent_runtime::engine::stop_blocking(service, &tab_id).unwrap();
    crate::service::session_persist::stop_worker(service).unwrap();
}

#[test]
fn runtime_fresh_brief_survives_launch_ensure_for_every_role_and_system_channel() {
    use crate::agent::test_provider::MockProvider;
    use crate::service::orchestrator::{compose_runtime_system_prompt, ensure_tab_runtime_prompt};

    const BRIEF: &str = " \tfragment-97α\r\n$opaque `x` \\\" {task}\ntrailing\t ";
    const OVERLAY: &str = "fragment-overlay-62β";
    let providers = [
        MockProvider::with_system_prompt_flag("opaque-file", "--append-system-prompt-file"),
        MockProvider::with_system_prompt_flag("opaque-runtime", "-c developer_instructions"),
        MockProvider::new("opaque-config").with_session_config_delivery(),
    ];
    for (role, kind) in [
        (None, None),
        (Some("Worker"), None),
        (Some("Worker"), Some("release_manager")),
        (Some("Manager"), None),
        (Some("Manager"), Some("orchestrator")),
        (Some("Manager"), Some("planner")),
        (Some("Manager"), Some("watcher")),
    ] {
        let mut params = crate::service::SpawnAgentParams {
            role: role.map(str::to_string),
            role_profile: kind.map(str::to_string),
            task: Some(BRIEF.into()),
            system_prompt: Some(OVERLAY.into()),
            ..Default::default()
        };
        let prompt = compose_runtime_system_prompt(&mut params).unwrap();
        let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        let identity = codeterm_types::agent::restore_role(role, kind);
        tab.role = identity.as_ref().map(|identity| identity.role);
        tab.role_profile = identity.and_then(|identity| identity.role_profile);
        tab.agent_type = Some("opaque-runtime".into());
        tab.session_binding_nonce = Some("opaque-nonce".into());
        tab.agent_runtime_config = Some(json!({"systemPrompt":prompt}));
        let fixture = crate::service::test_fixture::ServiceFixture::new(mux);

        for _ in 0..2 {
            ensure_tab_runtime_prompt(&fixture.service, &id).unwrap();
        }
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        let actual = tab.agent_runtime_config.as_ref().unwrap()["systemPrompt"]
            .as_str()
            .unwrap();
        assert_eq!(actual, prompt, "{role:?}/{kind:?}");
        assert_eq!(actual.matches(BRIEF).count(), 1);
        assert_eq!(actual.matches(OVERLAY).count(), 1);
        assert!(tab.pending_delivery.is_none());
        for provider in &providers {
            let launch = crate::service::launch_delivery::command_task(provider, Some(actual));
            assert_eq!(launch.system_prompt.as_deref(), Some(actual));
            assert!(!launch.task_is_first_turn);
            let agent = crate::service::spawn::AgentSpawnSpec {
                task: Some(BRIEF.into()),
                role: params.role.clone(),
                role_profile: params.role_profile.clone(),
                ..Default::default()
            };
            let Some(super::RuntimeFirstTurn::Starter(turn)) =
                super::runtime_initial_payload(&agent, Some(provider), None)
            else {
                panic!("system channel must carry the brief before the starter");
            };
            assert!(!turn.contains(BRIEF));
            assert!(turn.starts_with(
                &crate::agent::provider::StarterPrompt::AssignedTask
                    .system_prefix()
                    .unwrap()
            ));
        }
    }
}

#[test]
fn runtime_worker_identity_is_stamped_before_launch() {
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("fixture".into(), None);
    let tab_id = mux.create_tab(&workspace.id).unwrap();
    let authority = crate::multiplexer::types::NeighborAuthority {
        uid: "owner".into(),
        friendship_id: "a".repeat(64),
        root_tab_id: None,
    };
    let ownership = codeterm_types::pty::RemoteOwnership {
        peer_id: "origin-peer".into(),
        peer_name: "Origin".into(),
        controller_tab_id: Some("origin-controller".into()),
        controller_title: "Controller".into(),
        team: None,
    };
    let mut metadata = crate::service::spawn::ChatBackendLaunchMetadata {
        agent: crate::service::spawn::AgentSpawnSpec {
            provider: "runtime-fixture".into(),
            account_id: Some("account-runtime".into()),
            worker_id: Some("worker-exact".into()),
            provisioned_cwd: Some("/fixture".into()),
            report_target_tab_id: Some("report-exact".into()),
            model: Some("model-exact".into()),
            reasoning_effort: Some("effort-exact".into()),
            ..Default::default()
        },
        params: crate::service::SpawnAgentParams {
            neighbor_authority: Some(authority.clone()),
            ownership: Some(ownership.clone()),
            report_target_mesh_peer: Some("origin-peer".into()),
            ..Default::default()
        },
        owner_linkage: None,
        runtime_fork: None,
    };
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    super::stamp_chatbackend_launch_identity(tab, &metadata);
    assert_eq!(tab.neighbor_authority.as_ref(), Some(&authority));
    assert_eq!(tab.ownership.as_ref(), Some(&ownership));
    assert_eq!(tab.report_target_mesh_peer.as_deref(), Some("origin-peer"));
    metadata.params.neighbor_authority = None;
    metadata.params.ownership = None;
    metadata.params.report_target_mesh_peer = None;
    super::stamp_chatbackend_launch_identity(tab, &metadata);
    assert_eq!(tab.neighbor_authority.as_ref(), Some(&authority));
    assert_eq!(
        tab.restorable_launch.account_id.as_deref(),
        Some("account-runtime")
    );
    assert_eq!(tab.ownership.as_ref(), Some(&ownership));
    assert_eq!(tab.report_target_mesh_peer.as_deref(), Some("origin-peer"));
    assert_eq!(tab.worker_id.as_deref(), Some("worker-exact"));
    assert_eq!(tab.agent_type.as_deref(), Some("runtime-fixture"));
    assert_eq!(tab.report_target_tab_id.as_deref(), Some("report-exact"));
    assert_eq!(tab.agent_requested_model.as_deref(), Some("model-exact"));
    assert_eq!(
        tab.reasoning_effort_identity.requested.as_deref(),
        Some("effort-exact")
    );
}

#[test]
fn runtime_resume_preserves_exact_thread_and_refuses_replacement() {
    assert_eq!(
        super::runtime_resume_thread(Some("thread-a"), Some("thread-a"))
            .unwrap()
            .as_deref(),
        Some("thread-a")
    );
    assert_eq!(
        super::runtime_resume_thread(Some("thread-a"), None)
            .unwrap()
            .as_deref(),
        Some("thread-a")
    );
    assert_eq!(
        super::runtime_resume_thread(None, Some("thread-a"))
            .unwrap()
            .as_deref(),
        Some("thread-a")
    );
    assert!(super::runtime_resume_thread(Some("thread-a"), Some("thread-b")).is_err());
    assert!(super::runtime_resume_thread(None, None).unwrap().is_none());
}

#[test]
fn runtime_launch_mode_uses_authorized_host_choice() {
    assert_eq!(super::runtime_launch_mode(true, false), "full-access");
    assert_eq!(
        super::runtime_launch_mode(false, false),
        "auto-accept-edits"
    );
    assert_eq!(super::runtime_launch_mode(true, true), "cli-default");
}

#[test]
fn chatbackend_manager_placement_preserves_named_profile() {
    let (mut mux, root) = crate::multiplexer::state::MultiplexerState::new();
    mux.set_orchestrator_role(&root).unwrap();
    let workspace = mux.find_workspace_for_tab(&root).unwrap();
    let planner = mux.create_tab(&workspace).unwrap();
    super::role::place_chatbackend_role_kind(
        &mut mux,
        &planner,
        "Manager",
        Some("planner"),
        Some(&root),
        None,
    )
    .unwrap();
    assert_eq!(
        mux.get_tab(&planner).unwrap().role_profile.as_deref(),
        Some("planner")
    );
    let anchor = mux.create_tab(&workspace).unwrap();
    super::role::place_chatbackend_role_kind(
        &mut mux,
        &anchor,
        "Manager",
        Some("orchestrator"),
        None,
        Some(true),
    )
    .unwrap();
    assert_eq!(
        mux.get_tab(&anchor).unwrap().role_profile.as_deref(),
        Some("orchestrator")
    );
}

#[test]
fn runtime_pending_initial_claim_is_retained_without_replacement() {
    let agent = crate::service::spawn::AgentSpawnSpec {
        task: Some("new-task".into()),
        ..Default::default()
    };
    let record = crate::multiplexer::types::PendingDeliveryRecord::new(
        "original-digest".into(),
        crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
    )
    .with_send_id("original-send".into());
    assert!(super::runtime_pending_payload(Some(&record), &agent, None, None).is_none());
    assert_eq!(record.send_id(), Some("original-send"));
    assert_eq!(record.content_digest, "original-digest");
    assert_eq!(
        super::runtime_pending_payload(None, &agent, None, None),
        Some(super::RuntimeFirstTurn::Task("new-task".into()))
    );
}

#[test]
fn chatbackend_only_session_config_provider_emits_starter_not_duplicate_task() {
    use crate::agent::provider::{StarterPrompt, SystemPromptDelivery};
    use crate::chatbackend::{ChatBackendError, ChatBackendProvider};
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::{PendingDeliveryChannel, PendingDeliveryRecord};
    use crate::service::test_fixture::ServiceFixture;

    struct SessionConfigTestBackend {
        id: &'static str,
        session_config: bool,
    }

    impl ChatBackendProvider for SessionConfigTestBackend {
        fn id(&self) -> &str {
            self.id
        }
        fn spawnable(&self) -> bool {
            true
        }
        fn supports_session_config(&self) -> bool {
            self.session_config
        }
        fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
            Ok("session".into())
        }
        fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
            Ok(())
        }
        fn poll(&self, _: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
            Ok(StructuredChat::default())
        }
        fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
            Ok(())
        }
        fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
            Ok(Vec::new())
        }
    }

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    const SESSION_CONFIG_ID: &str = "opaque-chatbackend-session-config";
    const EXTERNAL_ID: &str = "opaque-chatbackend-external";
    const HYBRID_ID: &str = "opaque-chatbackend-hybrid";
    svc.chatbackend_registry.register(
        SESSION_CONFIG_ID,
        std::sync::Arc::new(SessionConfigTestBackend {
            id: SESSION_CONFIG_ID,
            session_config: true,
        }),
    );
    svc.chatbackend_registry.register(
        EXTERNAL_ID,
        std::sync::Arc::new(SessionConfigTestBackend {
            id: EXTERNAL_ID,
            session_config: false,
        }),
    );
    svc.chatbackend_registry.register(
        HYBRID_ID,
        std::sync::Arc::new(SessionConfigTestBackend {
            id: HYBRID_ID,
            session_config: true,
        }),
    );
    svc.agent_registry
        .register_provider(Box::new(crate::agent::test_provider::MockProvider::new(
            HYBRID_ID,
        )));

    assert!(svc.agent_registry.provider_arc(SESSION_CONFIG_ID).is_none());
    assert!(svc.agent_registry.provider_arc(EXTERNAL_ID).is_none());

    let agent = crate::service::spawn::AgentSpawnSpec {
        provider: SESSION_CONFIG_ID.into(),
        task: Some("opaque-worker-brief-fragment".into()),
        ..Default::default()
    };
    let delivery = svc.runtime_system_prompt_delivery(SESSION_CONFIG_ID, None);
    assert_eq!(delivery, Some(SystemPromptDelivery::SessionConfig));
    let Some(super::RuntimeFirstTurn::Starter(turn)) =
        super::runtime_pending_payload(None, &agent, None, delivery.as_ref())
    else {
        panic!("chatBackend-only sessionConfig provider must emit AssignedTask starter");
    };
    assert!(!turn.contains("opaque-worker-brief-fragment"));
    let prefix = StarterPrompt::AssignedTask
        .system_prefix()
        .expect("assigned-task starter is system-framed");
    assert!(turn.starts_with(prefix.as_str()));
    let existing = PendingDeliveryRecord::new(
        "existing-digest".into(),
        PendingDeliveryChannel::InteractiveInput,
    );
    assert!(
        super::runtime_pending_payload(Some(&existing), &agent, None, delivery.as_ref()).is_none()
    );

    let external_delivery = svc.runtime_system_prompt_delivery(EXTERNAL_ID, None);
    assert_eq!(external_delivery, Some(SystemPromptDelivery::External));
    assert_eq!(
        super::runtime_pending_payload(None, &agent, None, external_delivery.as_ref()),
        Some(super::RuntimeFirstTurn::Task(
            "opaque-worker-brief-fragment".into()
        ))
    );

    let hybrid_provider = svc.agent_registry.provider_arc(HYBRID_ID);
    let hybrid_delivery = svc.runtime_system_prompt_delivery(HYBRID_ID, hybrid_provider.as_deref());
    assert_eq!(hybrid_delivery, Some(SystemPromptDelivery::SessionConfig));
    assert!(matches!(
        super::runtime_pending_payload(
            None,
            &agent,
            hybrid_provider.as_deref(),
            hybrid_delivery.as_ref(),
        ),
        Some(super::RuntimeFirstTurn::Starter(_))
    ));
}

#[test]
fn selected_profile_survives_spawn_routing_and_saved_tab_config() {
    use crate::service::spawn::{SpawnTabSpec, TabCommand};
    let mut spec = SpawnTabSpec::from_agent_params(crate::service::SpawnAgentParams {
        agent: Some("profile-fixture".into()),
        launch_profile: Some("selected-profile".into()),
        ..Default::default()
    });
    spec.route_agent_to_chatbackend().unwrap();
    let TabCommand::ChatBackend { config, .. } = &spec.command else {
        panic!("runtime route missing");
    };
    assert_eq!(config["launchProfile"], "selected-profile");
    assert_eq!(
        spec.chatbackend_launch
            .as_ref()
            .unwrap()
            .params
            .launch_profile
            .as_deref(),
        Some("selected-profile")
    );
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().agent_runtime_config = Some(config.clone());
    let saved = serde_json::to_vec(mux.get_tab(&tab_id).unwrap()).unwrap();
    let restored: crate::multiplexer::types::Tab = serde_json::from_slice(&saved).unwrap();
    assert_eq!(
        restored.agent_runtime_config.unwrap()["launchProfile"],
        "selected-profile"
    );
}

#[test]
fn tick_publishes_incremental_same_message_and_suppresses_duplicate_final() {
    let mut partial = delta(1, Some("cursor"));
    partial.done = Some(false);
    partial.messages[0].kind = "assistant".into();
    partial.messages[0].content = "first".into();
    let first = plan_poll_tick(&partial, None, POLL_IDLE_MS, None);
    assert!(first.emit);
    let mut final_delta = partial.clone();
    final_delta.done = Some(true);
    final_delta.messages[0].content = "first second".into();
    let final_tick = plan_poll_tick(&final_delta, first.cursor, first.delay_ms, first.signature);
    assert!(final_tick.emit);
    let duplicate = plan_poll_tick(
        &final_delta,
        final_tick.cursor,
        final_tick.delay_ms,
        final_tick.signature,
    );
    assert!(!duplicate.emit);
}
mod prompt_layers;
mod session_turn;

#[tokio::test(start_paused = true)]
async fn session_wake_ends_the_poll_wait_before_its_fallback_timer() {
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let started = tokio::time::Instant::now();
    let waiter = tokio::spawn({
        let wake = wake.clone();
        async move { wait_poll_tick(Some(wake.as_ref()), POLL_IDLE_MS, started).await }
    });
    tokio::task::yield_now().await;
    wake.notify_one();
    waiter.await.unwrap();
    let waited = started.elapsed();
    assert!(
        waited < Duration::from_millis(POLL_IDLE_MS),
        "waited {waited:?}"
    );

    // A signal raised while a tick runs is kept for the next wait, not lost.
    wake.notify_one();
    let tick = tokio::time::Instant::now();
    wait_poll_tick(Some(wake.as_ref()), POLL_IDLE_MS, tick).await;
    let waited = tick.elapsed();
    assert!(
        waited >= Duration::from_millis(POLL_WAKE_FLOOR_MS),
        "waited {waited:?}"
    );
    assert!(
        waited < Duration::from_millis(POLL_IDLE_MS),
        "waited {waited:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn poll_wait_without_a_wake_handle_runs_on_the_fallback_timer() {
    let started = tokio::time::Instant::now();
    wait_poll_tick(None, POLL_IDLE_MS, started).await;
    assert!(started.elapsed() >= Duration::from_millis(POLL_IDLE_MS));
}
