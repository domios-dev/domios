use super::fixtures::scene;
use crate::multiplexer::types::{AgentRole, TabBacking};
use crate::service::agent_runtime::clear;
use crate::service::background_work;
use crate::service::provider_update::ProviderUpdateHost;
use crate::service::tab_sleep::{self, TabSleepError};
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeTurnState};
use codeterm_types::agent::chat_types::ChatMsg;
use codeterm_types::pty::BootStage;
use serde_json::json;

fn runtime_tab_scene() -> (super::fixtures::Scene, String, u64) {
    let s = scene();
    let tab = s.session.context.lock().tab_id.clone();
    let epoch = s.session.context.lock().epoch;
    {
        let mut mux = s.fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.backing = TabBacking::ChatBackend {
            plugin_id: "runtime-subscriber-fixture".into(),
            session_id: "thread".into(),
        };
        target.boot_stage = Some(BootStage::AgentReady);
    }
    (s, tab, epoch)
}

fn turn_state(turn_id: &str, state: RuntimeTurnState) -> AgentRuntimeEvent {
    AgentRuntimeEvent::TurnState {
        thread_id: "thread".into(),
        turn_id: Some(turn_id.into()),
        started_at: None,
        completed_at: None,
        parent_thread_id: None,
        state,
        detail: None,
        status_line: None,
    }
}

fn bg_shell_item(
    task_id: &str,
    status: &str,
    run_token: &str,
    epoch: u64,
    nonce: &str,
) -> AgentRuntimeEvent {
    AgentRuntimeEvent::ChatItem {
        thread_id: "thread".into(),
        item: ChatMsg {
            id: format!("bg:{task_id}"),
            kind: "custom".into(),
            tool_name: Some("background_task".into()),
            tool_background_task_id: Some(task_id.into()),
            tool_input: Some(json!({
                "background_task_id": task_id,
                "background_native_task_id": task_id,
                "background_run_token": run_token,
                "background_tool_use_id": "toolu_01DThunCrA5XAHwnr1eX8vwV",
                "background_kind": "shell",
                "background_status": status,
                "background_is_backgrounded": true,
                "background_label": "Start 30-second background sleep with echo",
                "background_command": "sleep 30 && echo BG_SLEEP_DONE2",
                "background_description": "Start 30-second background sleep with echo",
                "background_handle_generation": 1,
                "background_binding_nonce": nonce,
                "background_runtime_epoch": epoch,
            })),
            ..Default::default()
        },
    }
}

fn bg_subagent_items(
    agent_id: &str,
    status: &str,
    turn_id: &str,
    run_token: &str,
    epoch: u64,
    nonce: &str,
) -> Vec<AgentRuntimeEvent> {
    let tool_status = match status {
        "running" => "running",
        "failed" => "error",
        "stopped" => "interrupted",
        _ => "completed",
    };
    vec![
        AgentRuntimeEvent::ChatItem {
            thread_id: "thread".into(),
            item: ChatMsg {
                id: format!("bg:{agent_id}"),
                kind: "custom".into(),
                tool_name: Some("background_task".into()),
                tool_background_task_id: Some(agent_id.into()),
                tool_flow_id: Some(turn_id.into()),
                tool_input: Some(json!({
                    "background_task_id": agent_id,
                    "background_agent_id": agent_id,
                    "background_run_token": run_token,
                    "background_tool_use_id": "toolu_018egMehSMiQk53vbUeDP9bY",
                    "background_kind": "subagent",
                    "background_status": status,
                    "background_is_backgrounded": true,
                    "background_label": "Run delayed echo in bash",
                    "background_description": "Run delayed echo in bash",
                    "background_handle_generation": 1,
                    "background_binding_nonce": nonce,
                    "background_runtime_epoch": epoch,
                })),
                ..Default::default()
            },
        },
        AgentRuntimeEvent::ChatItem {
            thread_id: "thread".into(),
            item: ChatMsg {
                id: format!("agent:{agent_id}"),
                kind: "tool_call".into(),
                tool_id: Some(agent_id.into()),
                tool_kind: Some("agent".into()),
                tool_name: Some("agent_activity".into()),
                tool_status: Some(tool_status.into()),
                tool_flow_id: Some(turn_id.into()),
                tool_input: Some(json!({
                    "agent_id": agent_id,
                    "agent_parent_thread_id": "thread",
                    "agent_ordinal": 1,
                    "agent_state": status,
                    "agent_description": "Run delayed echo in bash",
                    "background_run_token": run_token,
                    "background_tool_use_id": "toolu_018egMehSMiQk53vbUeDP9bY",
                    "background_is_backgrounded": true,
                    "background_handle_generation": 1,
                    "agent_binding_nonce": nonce,
                    "agent_runtime_epoch": epoch,
                })),
                ..Default::default()
            },
        },
        AgentRuntimeEvent::TurnState {
            thread_id: agent_id.into(),
            turn_id: None,
            started_at: None,
            completed_at: None,
            parent_thread_id: Some("thread".into()),
            state: if status == "running" {
                RuntimeTurnState::Working
            } else {
                RuntimeTurnState::Idle
            },
            detail: None,
            status_line: None,
        },
    ]
}

#[tokio::test]
async fn live_sdk_background_shell_blocks_sleep_clear_auto_actions_and_respects_guard_setting() {
    let (s, tab, epoch) = runtime_tab_scene();
    let svc = &s.fixture.service;

    // Exact live SDK order from session d9c75fff-c809-4372-b2e7-5fa97e526441:
    // turn starts -> background Bash (bxsazcja0) starts -> main turn finishes Idle.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![
            turn_state("turn-12", RuntimeTurnState::Working),
            bg_shell_item("bxsazcja0", "running", "bg_host1_1_1", epoch, "nonce"),
            turn_state("turn-12", RuntimeTurnState::Idle),
        ],
        1_797_284_932_140,
    )
    .await
    .unwrap();

    // 1. Manual sleep refuses with tab_busy_background_work, naming what runs and what to do.
    let sleep_err = svc.sleep_tab_async(&tab).await.unwrap_err();
    assert!(matches!(sleep_err, TabSleepError::Busy(_)), "{sleep_err}");
    assert_eq!(sleep_err.reason_code(), Some("tab_busy_background_work"));
    assert!(
        sleep_err
            .message()
            .contains("Start 30-second background sleep with echo"),
        "{}",
        sleep_err.message()
    );
    assert!(
        sleep_err
            .message()
            .contains("Stop it or wait for it to finish before sleeping this tab."),
        "{}",
        sleep_err.message()
    );
    assert!(
        !sleep_err.message().contains(&tab),
        "{}",
        sleep_err.message()
    );

    // 2. Idle compaction / require_idle refuses with tab_busy_background_work.
    let idle_err = tab_sleep::require_idle(svc, &tab).unwrap_err();
    assert_eq!(idle_err.reason_code(), Some("tab_busy_background_work"));

    // 3. Cloud machine auto-sleep and automatic provider CLI update always wait.
    let busy = svc.cloud_peer_busy_snapshot(0);
    assert_eq!(busy.running_background_jobs, 1);
    assert!(svc.provider_busy("runtime-subscriber-fixture"));

    // 4. /clear refuses with a distinct background-work reason because /clear tears down the runtime.
    assert_eq!(
        clear::refusal(svc, &tab, Some(&s.session), Some("thread")),
        Some(clear::BACKGROUND_WORK)
    );
    assert_eq!(
        clear::refusal_code(clear::BACKGROUND_WORK),
        Some("clear_background_work")
    );

    // 5. Restart / account / model-switch guard respects background_work_guard (default OFF = allowed).
    assert!(background_work::running(svc, &tab).is_empty());
    assert!(background_work::restart_guard(background_work::running(svc, &tab), false).is_ok());

    // Enabling background_work_guard protects running work from restarts.
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .agents
        .entry("runtime-subscriber-fixture".into())
        .or_default()
        .extra
        .insert("background_work_guard".into(), toml::Value::Boolean(true));
    let guarded = background_work::running(svc, &tab);
    assert_eq!(guarded.len(), 1, "{guarded:?}");
    assert!(guarded[0].contains("bxsazcja0"), "{guarded:?}");
    assert!(background_work::restart_guard(guarded, false).is_err());
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .agents
        .entry("runtime-subscriber-fixture".into())
        .or_default()
        .extra
        .insert("background_work_guard".into(), toml::Value::Boolean(false));

    // 6. Domios app update (require_idle = true) refuses; require_idle = false allows.
    let update_err = svc.require_update_ready(None, true).unwrap_err();
    assert!(
        update_err.contains("Background work is running"),
        "{update_err}"
    );
    assert!(svc.require_update_ready(None, false).is_ok());

    // 7. Close warning prompts once for a user tab.
    assert!(!svc.close_tab_as_owner_async(&tab, false).await.unwrap());
    assert_eq!(
        svc.tab_close_confirmation_message(&tab),
        Some("Background work is running in this tab. Close anyway?")
    );

    // End event (task_notification completed) clears the mark across every guard.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![bg_shell_item(
            "bxsazcja0",
            "completed",
            "bg_host1_1_1",
            epoch,
            "nonce",
        )],
        1_797_284_962_140,
    )
    .await
    .unwrap();

    assert!(!background_work::has_active(svc, &tab));
    assert!(tab_sleep::require_idle(svc, &tab).is_ok());
    assert_eq!(svc.cloud_peer_busy_snapshot(0).running_background_jobs, 0);
    assert!(!svc.provider_busy("runtime-subscriber-fixture"));
    assert_eq!(
        clear::refusal(svc, &tab, Some(&s.session), Some("thread")),
        None
    );
    assert!(svc.require_update_ready(None, true).is_ok());
    assert!(svc.sleep_tab_async(&tab).await.unwrap().frozen);
}

#[tokio::test]
async fn live_sdk_background_subagent_blocks_sleep_and_clears_on_stop_or_unknown() {
    let (s, tab, epoch) = runtime_tab_scene();
    let svc = &s.fixture.service;

    // Exact live SDK order from session d9c75fff-c809-4372-b2e7-5fa97e526441:
    // turn starts -> background Agent (a6dac22c76cbf0804) launches -> main turn finishes Idle.
    let mut events = vec![turn_state("turn-15", RuntimeTurnState::Working)];
    events.extend(bg_subagent_items(
        "a6dac22c76cbf0804",
        "running",
        "turn-15",
        "bg_host1_1_2",
        epoch,
        "nonce",
    ));
    events.push(turn_state("turn-15", RuntimeTurnState::Idle));

    super::publish_live_events(svc, &s.session, epoch, events, 1_797_285_076_153)
        .await
        .unwrap();

    // Parent turn end must not falsely settle the backgrounded subagent row as interrupted.
    let cached = s
        .session
        .cache
        .lock()
        .get("agent:a6dac22c76cbf0804")
        .cloned();
    assert_eq!(
        cached.and_then(|row| row.tool_status).as_deref(),
        Some("running")
    );

    let sleep_err = svc.sleep_tab_async(&tab).await.unwrap_err();
    assert_eq!(sleep_err.reason_code(), Some("tab_busy_background_work"));
    assert!(
        sleep_err.message().contains("Run delayed echo in bash"),
        "{}",
        sleep_err.message()
    );
    assert_eq!(
        clear::refusal(svc, &tab, Some(&s.session), Some("thread")),
        Some(clear::BACKGROUND_WORK)
    );
    assert!(background_work::has_active(svc, &tab));
    assert!(background_work::running(svc, &tab).is_empty());
    assert!(svc.require_update_ready(None, true).is_err());
    assert!(!svc.close_tab_as_owner_async(&tab, false).await.unwrap());

    // A finished Worker tab (no in-progress assignments) is never prompted for background work on close.
    svc.mux.write().get_tab_mut(&tab).unwrap().role = Some(AgentRole::Worker);
    assert_eq!(svc.tab_close_confirmation_message(&tab), None);
    svc.mux.write().get_tab_mut(&tab).unwrap().role = None;

    // Stop event (task stopped) clears the mark.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        bg_subagent_items(
            "a6dac22c76cbf0804",
            "stopped",
            "turn-15",
            "bg_host1_1_2",
            epoch,
            "nonce",
        ),
        1_797_285_082_502,
    )
    .await
    .unwrap();
    assert!(!background_work::has_active(svc, &tab));
    assert!(tab_sleep::require_idle(svc, &tab).is_ok());

    // A second subagent whose membership drops (`background_status: "unknown"`) never blocks forever.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        bg_subagent_items(
            "a7ebc33d87dcf1915",
            "running",
            "turn-16",
            "bg_host1_1_3",
            epoch,
            "nonce",
        ),
        1_797_285_090_000,
    )
    .await
    .unwrap();
    assert!(background_work::has_active(svc, &tab));

    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        bg_subagent_items(
            "a7ebc33d87dcf1915",
            "unknown",
            "turn-16",
            "bg_host1_1_3",
            epoch,
            "nonce",
        ),
        1_797_285_095_000,
    )
    .await
    .unwrap();
    assert!(!background_work::has_active(svc, &tab));
    assert!(tab_sleep::require_idle(svc, &tab).is_ok());
}

#[tokio::test]
async fn gone_process_clears_running_background_work_but_compaction_keeps_it() {
    let (s, tab, epoch) = runtime_tab_scene();
    let svc = &s.fixture.service;

    // Stale epoch/nonce events are ignored.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![bg_shell_item(
            "stale-task",
            "running",
            "bg_host1_1_9",
            epoch + 1,
            "nonce",
        )],
        1_797_285_100_000,
    )
    .await
    .unwrap();
    assert!(!background_work::has_active(svc, &tab));

    // Real live task starts, then runtime process exits (invalidation).
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![bg_shell_item(
            "lost-on-exit",
            "running",
            "bg_host1_1_10",
            epoch,
            "nonce",
        )],
        1_797_285_101_000,
    )
    .await
    .unwrap();
    assert!(background_work::has_active(svc, &tab));

    assert!(background_work::invalidate_runtime_session(
        svc,
        &tab,
        Some("thread"),
        "nonce"
    ));
    assert!(!background_work::has_active(svc, &tab));
    assert!(tab_sleep::require_idle(svc, &tab).is_ok());

    // Compaction keeps running background work alive, so sleep stays refused.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![bg_shell_item(
            "pre-compact",
            "running",
            "bg_host1_1_11",
            epoch,
            "nonce",
        )],
        1_797_285_102_000,
    )
    .await
    .unwrap();
    assert!(background_work::has_active(svc, &tab));

    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![AgentRuntimeEvent::ContextCompacted {
            thread_id: "thread".into(),
            item_id: "compact-1".into(),
        }],
        1_797_285_103_000,
    )
    .await
    .unwrap();
    assert!(background_work::has_active(svc, &tab));
    let sleep_err = svc.sleep_tab_async(&tab).await.unwrap_err();
    assert_eq!(sleep_err.reason_code(), Some("tab_busy_background_work"));
    assert!(
        sleep_err
            .message()
            .contains("Start 30-second background sleep with echo"),
        "{}",
        sleep_err.message()
    );
}

#[tokio::test]
async fn chat_backend_skips_jsonl_watcher_and_incomplete_history_never_locks_idle_tab() {
    use codeterm_types::agent::background_work::{BackgroundWorkObservation, BackgroundWorkState};
    use std::io::Write;

    let (s, tab, epoch) = runtime_tab_scene();
    let svc = &s.fixture.service;

    // Build a real >8 MiB JSONL chat file containing a compact_boundary record at the tail.
    let dir = tempfile::TempDir::new().unwrap();
    let jsonl = dir.path().join("thread.jsonl");
    {
        let file = std::fs::File::create(&jsonl).unwrap();
        let mut writer = std::io::BufWriter::new(file);
        let pad_line = format!(
            "{{\"type\":\"assistant\",\"sessionId\":\"thread\",\"pad\":\"{}\"}}\n",
            "x".repeat(4000)
        );
        let mut written = 0usize;
        while written <= 8 * 1024 * 1024 + 4096 {
            writer.write_all(pad_line.as_bytes()).unwrap();
            written += pad_line.len();
        }
        writer
            .write_all(b"{\"type\":\"system\",\"subtype\":\"compact_boundary\",\"sessionId\":\"thread\"}\n")
            .unwrap();
        writer.flush().unwrap();
    }
    let (records, _, incomplete, _) =
        crate::service::background_work_watch::read_file(&jsonl, 0, |value| {
            let is_boundary = value.get("type").and_then(serde_json::Value::as_str)
                == Some("system")
                && value.get("subtype").and_then(serde_json::Value::as_str)
                    == Some("compact_boundary");
            is_boundary.then(|| crate::agent::chat_types::RichMessage {
                provider_session_id: value
                    .get("sessionId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                background_work: vec![BackgroundWorkObservation {
                    id: String::new(),
                    state: BackgroundWorkState::SessionBoundary,
                    ..Default::default()
                }],
                ..Default::default()
            })
        })
        .unwrap();
    assert!(incomplete, "real >8 MiB file must trigger incomplete flag");
    assert_eq!(records.len(), 1, "real compact_boundary must be read");

    // Start a live SDK task, then invoke background_work_watch::ensure as external callers do:
    // ChatBackend tabs must skip the JSONL watcher so neither >8 MiB history nor compact_boundary
    // nor a missing file wipes live tasks or locks the tab.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![bg_shell_item(
            "live-sdk-task",
            "running",
            "bg_host1_1_20",
            epoch,
            "nonce",
        )],
        1_797_285_200_000,
    )
    .await
    .unwrap();
    crate::service::background_work_watch::ensure(svc, &tab);
    assert!(background_work::has_active(svc, &tab));

    // Compaction on the live SDK tab also keeps the task running and sleep refused.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![AgentRuntimeEvent::ContextCompacted {
            thread_id: "thread".into(),
            item_id: "compact-over-8mib".into(),
        }],
        1_797_285_202_000,
    )
    .await
    .unwrap();
    assert!(background_work::has_active(svc, &tab));
    assert_eq!(
        svc.sleep_tab_async(&tab).await.unwrap_err().reason_code(),
        Some("tab_busy_background_work")
    );

    // Complete the task, then apply the real incomplete/overflow flags from a >8 MiB file:
    // incomplete/overflow metadata with no running task must never lock an idle tab as busy.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![bg_shell_item(
            "live-sdk-task",
            "completed",
            "bg_host1_1_20",
            epoch,
            "nonce",
        )],
        1_797_285_205_000,
    )
    .await
    .unwrap();
    {
        let mut mux = svc.mux.write();
        let bg = &mut mux.get_tab_mut(&tab).unwrap().provider_signals.background;
        bg.history_initialized = false;
        bg.history_incomplete = incomplete;
        bg.overflow = true;
    }

    assert!(!background_work::has_active(svc, &tab));
    assert_eq!(
        clear::refusal(svc, &tab, Some(&s.session), Some("thread")),
        None
    );
    assert!(!svc.provider_busy("runtime-subscriber-fixture"));
    assert_eq!(svc.tab_close_confirmation_message(&tab), None);
    assert!(tab_sleep::require_idle(svc, &tab).is_ok());

    // Guard ON on an idle ChatBackend tab with history_initialized=false uses items() without failing closed.
    {
        let mut mux = svc.mux.write();
        let bg = &mut mux.get_tab_mut(&tab).unwrap().provider_signals.background;
        bg.history_incomplete = false;
        bg.overflow = false;
    }
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .agents
        .entry("runtime-subscriber-fixture".into())
        .or_default()
        .extra
        .insert("background_work_guard".into(), toml::Value::Boolean(true));
    assert!(background_work::running(svc, &tab).is_empty());
    assert!(svc.sleep_tab_async(&tab).await.unwrap().frozen);
}

#[tokio::test]
async fn agent_activity_keeps_interacted_and_unknown_words_and_clears_on_known_end() {
    let (s, tab, epoch) = runtime_tab_scene();
    let svc = &s.fixture.service;

    // Initial collab subagent activity keyed by agent_call_id before agent_id arrives.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![AgentRuntimeEvent::ChatItem {
            thread_id: "thread".into(),
            item: ChatMsg {
                id: "agent:call-1".into(),
                kind: "tool_call".into(),
                tool_kind: Some("agent".into()),
                tool_name: Some("agent_activity".into()),
                tool_input: Some(json!({
                    "agent_call_id": "call-1",
                    "agent_state": "started",
                    "agent_description": "Inspect diff",
                    "agent_parent_thread_id": "thread",
                    "agent_binding_nonce": "nonce",
                    "agent_runtime_epoch": epoch,
                })),
                ..Default::default()
            },
        }],
        1_797_285_300_000,
    )
    .await
    .unwrap();
    assert!(background_work::has_active(svc, &tab));

    // Non-terminal "interacted" kind and unrecognized words ("paused") change nothing:
    // running work stays visible and sleep remains refused.
    for non_terminal in ["interacted", "paused"] {
        super::publish_live_events(
            svc,
            &s.session,
            epoch,
            vec![AgentRuntimeEvent::ChatItem {
                thread_id: "thread".into(),
                item: ChatMsg {
                    id: "agent:call-1".into(),
                    kind: "tool_call".into(),
                    tool_kind: Some("agent".into()),
                    tool_name: Some("agent_activity".into()),
                    tool_input: Some(json!({
                        "agent_id": "sub-1",
                        "agent_call_id": "call-1",
                        "agent_state": non_terminal,
                        "agent_description": "Inspect diff",
                        "agent_parent_thread_id": "thread",
                        "agent_binding_nonce": "nonce",
                        "agent_runtime_epoch": epoch,
                    })),
                    ..Default::default()
                },
            }],
            1_797_285_302_000,
        )
        .await
        .unwrap();
        assert!(background_work::has_active(svc, &tab), "{non_terminal}");
        assert_eq!(
            svc.sleep_tab_async(&tab).await.unwrap_err().reason_code(),
            Some("tab_busy_background_work"),
            "{non_terminal}"
        );
    }

    // Shutdown -> "closed" with agent_id + agent_call_id clears the running entry and its alias.
    super::publish_live_events(
        svc,
        &s.session,
        epoch,
        vec![AgentRuntimeEvent::ChatItem {
            thread_id: "thread".into(),
            item: ChatMsg {
                id: "agent:call-1".into(),
                kind: "tool_call".into(),
                tool_kind: Some("agent".into()),
                tool_name: Some("agent_activity".into()),
                tool_input: Some(json!({
                    "agent_id": "sub-1",
                    "agent_call_id": "call-1",
                    "agent_state": "closed",
                    "agent_description": "Inspect diff",
                    "agent_parent_thread_id": "thread",
                    "agent_binding_nonce": "nonce",
                    "agent_runtime_epoch": epoch,
                })),
                ..Default::default()
            },
        }],
        1_797_285_305_000,
    )
    .await
    .unwrap();
    assert!(!background_work::has_active(svc, &tab));
    assert!(tab_sleep::require_idle(svc, &tab).is_ok());

    // Known terminal subagent states ("completed", "failed", "interrupted") and explicit
    // "notFound" / "not found" clear running marks.
    for (sub_id, start_state, end_state) in [
        ("sub-2", "pending_init", "interrupted"),
        ("sub-3", "running", "completed"),
        ("sub-4", "running", "failed"),
        ("sub-5", "running", "notFound"),
        ("sub-6", "running", "not found"),
    ] {
        super::publish_live_events(
            svc,
            &s.session,
            epoch,
            vec![AgentRuntimeEvent::ChatItem {
                thread_id: "thread".into(),
                item: ChatMsg {
                    id: format!("agent:{sub_id}"),
                    kind: "tool_call".into(),
                    tool_kind: Some("agent".into()),
                    tool_name: Some("agent_activity".into()),
                    tool_input: Some(json!({
                        "agent_id": sub_id,
                        "agent_state": start_state,
                        "agent_description": "Background worker",
                        "agent_parent_thread_id": "thread",
                        "agent_binding_nonce": "nonce",
                        "agent_runtime_epoch": epoch,
                    })),
                    ..Default::default()
                },
            }],
            1_797_285_310_000,
        )
        .await
        .unwrap();
        assert!(
            background_work::has_active(svc, &tab),
            "{sub_id} ({start_state})"
        );

        super::publish_live_events(
            svc,
            &s.session,
            epoch,
            vec![AgentRuntimeEvent::ChatItem {
                thread_id: "thread".into(),
                item: ChatMsg {
                    id: format!("agent:{sub_id}"),
                    kind: "tool_call".into(),
                    tool_kind: Some("agent".into()),
                    tool_name: Some("agent_activity".into()),
                    tool_input: Some(json!({
                        "agent_id": sub_id,
                        "agent_state": end_state,
                        "agent_parent_thread_id": "thread",
                        "agent_binding_nonce": "nonce",
                        "agent_runtime_epoch": epoch,
                    })),
                    ..Default::default()
                },
            }],
            1_797_285_315_000,
        )
        .await
        .unwrap();
        assert!(
            !background_work::has_active(svc, &tab),
            "{sub_id} with {end_state}"
        );
        assert!(tab_sleep::require_idle(svc, &tab).is_ok());
    }
}
