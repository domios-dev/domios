use super::*;
use crate::agent::kpi::KpiRecorder;
use crate::agent::kpi_ledger::{identity_missing, KpiEventKind, KpiLedger};
use crate::service::agent_runtime::engine::test_support::runtime_fixture_with;
use codeterm_plan::service_plan::state::analytics::BucketBound;

fn turn(thread: &str, state: RuntimeTurnState) -> AgentRuntimeEvent {
    AgentRuntimeEvent::TurnState {
        thread_id: thread.into(),
        turn_id: Some("usage-turn".into()),
        parent_thread_id: None,
        state,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
    }
}

#[test]
fn runtime_completion_ingests_provider_transcript_once_without_a_pty() {
    let directory = tempfile::tempdir().unwrap();
    let transcript = directory.path().join("rollout.jsonl");
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../../../../plugins/provider-shared/tests/fixtures/token-analytics.json"
    ))
    .unwrap();
    let case = cases.iter().find(|case| case["runtime"] == true).unwrap();
    let source_path = crate::test_support::fixture_manifest_dir()
        .join("../../..")
        .join(case["source"].as_str().unwrap());
    std::fs::copy(source_path, &transcript).unwrap();
    let parsed: serde_json::Map<String, serde_json::Value> = std::fs::read_to_string(&transcript)
        .unwrap()
        .lines()
        .filter_map(|line| {
            let record: serde_json::Value = serde_json::from_str(line).ok()?;
            let parsed = codeterm_plugin::token_usage::cumulative::parse_record(&record, 0)?;
            Some((
                record["timestamp"].as_str()?.to_owned(),
                serde_json::to_value(parsed).unwrap(),
            ))
        })
        .collect();
    let source = format!(
        "module.exports = {{ usageAccounting() {{ return 'transcript'; }}, parseUsageRecord(record) {{ return ({})[record.timestamp] ?? null; }}, usageSources() {{ return [{{path:{}}}]; }} }};",
        serde_json::to_string(&parsed).unwrap(), serde_json::to_string(&transcript).unwrap()
    );
    let (mut fixture, tab, _peer, _cleanup) = runtime_fixture_with(&source);
    let ledger = Arc::new(KpiLedger::open(directory.path()).unwrap());
    fixture.service.kpi = KpiRecorder::with_ledger(ledger.clone());
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.role = None;
        target.pty_id = None;
    }
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.as_deref().unwrap();
    let publish = |event| {
        crate::async_runtime::block_on(publish_events(
            &fixture.service,
            &session,
            context.epoch,
            vec![event],
            1_789_000_000_000,
        ))
        .unwrap();
        fixture.service.kpi.drain();
    };

    publish(turn(thread, RuntimeTurnState::Working));
    assert!(ledger.list_all().unwrap().is_empty());
    publish(turn(thread, RuntimeTurnState::Idle));
    let recorded = ledger.list_all().unwrap();
    assert_eq!(recorded.len(), 3);
    assert!(recorded.iter().all(|row| {
        row.kind == KpiEventKind::TokenUsage
            && row.tab_id == tab
            && row.provider == session.provider
            && row.role.as_deref() == Some(identity_missing::NO_ROLE)
    }));
    assert_eq!(
        recorded
            .iter()
            .map(|row| row.tokens.unwrap().input)
            .sum::<u64>(),
        50_000
    );
    assert_eq!(
        recorded
            .iter()
            .map(|row| row.tokens.unwrap().output)
            .sum::<u64>(),
        700
    );

    publish(turn(thread, RuntimeTurnState::Idle));
    assert_eq!(ledger.list_all().unwrap(), recorded);
    let aggregates = ledger
        .analytics_aggregates(&[BucketBound {
            start: 0,
            end: 1_790_000_000,
            label: "fixture".into(),
        }])
        .unwrap();
    let [usage] = aggregates.tokens.as_slice() else {
        panic!("expected one transcript usage group");
    };
    assert_eq!(usage.role, None);
    assert_eq!(usage.turns, 3);
    assert_eq!(usage.input_tokens, 50_000);
    assert_eq!(usage.uncached_input_tokens, 10_000);
    assert_eq!(usage.output_tokens, 700);
    fixture.service.kpi.rebuild_usage().unwrap();
    assert_eq!(ledger.list_all().unwrap(), recorded);
}

#[test]
fn runtime_usage_contract_archives_only_declared_runtime_responses_once() {
    for (mode, bound_mode, expected) in [
        ("runtime_turn", "runtime_turn", 1),
        ("transcript", "transcript", 0),
        ("unreported", "unreported", 0),
        ("transcript", "runtime_turn", 1),
        ("transcript", "unreported", 0),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let shadow = directory.path().join("shadow.jsonl");
        std::fs::write(&shadow, "{}\n").unwrap();
        let source = format!("module.exports = {{ usageAccounting() {{ return '{mode}'; }}, runtimeUsageAccounting() {{ return '{bound_mode}'; }}, usageSources(cwd,sid) {{ return [{{path:{},sessionId:sid}}]; }}, parseUsageRecord() {{ return {{kind:'response',timestamp:123,response_id:'shadow',tokens:{{input:100,uncached_input:100,output:1}}}}; }} }};", serde_json::to_string(&shadow).unwrap());
        let (mut fixture, tab, _peer, _cleanup) = runtime_fixture_with(&source);
        fixture.service.mux.write().get_tab_mut(&tab).unwrap().role = None;
        let ledger = Arc::new(KpiLedger::open(directory.path()).unwrap());
        fixture.service.kpi = KpiRecorder::with_ledger(ledger.clone());
        let session = engine::for_tab(&tab).unwrap();
        session.state.lock().active_turn_started_at_ms = Some(122_000);
        let context = session.context.lock().clone();
        if mode == "transcript" && bound_mode == "runtime_turn" {
            let prefix = &tab[..8];
            fixture.service.request_kpi_usage_ingest(prefix);
            fixture.service.kpi.drain();
            assert!(ledger.list_all().unwrap().is_empty());
            let empty = directory.path().join("old-empty.jsonl");
            std::fs::write(&empty, "").unwrap();
            let source = format!(
                "{}\u{1}{}",
                empty.display(),
                context.thread_id.as_deref().unwrap()
            );
            ledger
                .remember_usage_provider(&source, &session.provider)
                .unwrap();
            ledger
                .insert_usage_batch(
                    &[],
                    &source,
                    crate::agent::kpi_ledger::UsageCursorState::default(),
                )
                .unwrap();
            fixture
                .service
                .kpi
                .set_provider_registry(fixture.service.agent_registry.clone());
            fixture.service.kpi.rebuild_usage().unwrap();
        }
        let event = |response| AgentRuntimeEvent::Usage {
            thread_id: context.thread_id.clone().unwrap(),
            usage: TokenUsage {
                response_id: response,
                input_tokens: 20,
                output_tokens: 6,
                cache_read_tokens: Some(5),
                cache_write_tokens: None,
                used_tokens: None,
                window_tokens: None,
                compaction_threshold_tokens: None,
                cost_micros: None,
            },
        };
        for response in [None, Some("own-prompt".into()), Some("own-prompt".into())] {
            crate::async_runtime::block_on(publish_events(
                &fixture.service,
                &session,
                context.epoch,
                vec![event(response)],
                123_000,
            ))
            .unwrap();
        }
        fixture.service.kpi.drain();
        let rows = ledger.list_all().unwrap();
        assert_eq!(rows.len(), expected, "{mode}");
        let aggregates = ledger
            .analytics_aggregates(&[BucketBound {
                start: 122,
                end: 124,
                label: "fixture".into(),
            }])
            .unwrap();
        assert_eq!(aggregates.tokens.len(), expected, "{mode} / {bound_mode}");
        if expected > 0 {
            let usage = &aggregates.tokens[0];
            assert_eq!(usage.role, None);
            assert_eq!(usage.turns, 1);
            assert_eq!(usage.input_tokens, 20);
            assert_eq!(usage.uncached_input_tokens, 15);
            assert_eq!(usage.output_tokens, 6);
            assert_eq!(rows[0].tokens.unwrap().uncached_input, 15);
            assert_eq!(rows[0].timestamp, 123);
            assert_eq!(
                rows[0].duration_ms,
                Some(1_000),
                "turn start to usage stamp"
            );
        }
        fixture.service.kpi.rebuild_usage().unwrap();
        assert_eq!(ledger.list_all().unwrap(), rows);
    }
}

#[test]
fn non_mux_runtime_events_do_not_request_runtime_signal_emit() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_with("module.exports = {};");
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    let runtime_requests = || {
        fixture
            .service
            .ext::<Arc<crate::service::MuxEmitStats>>()
            .causes
            .snapshot()[&MuxEmitCause::RuntimeSignal]
            .requests
    };
    let before = runtime_requests();
    crate::async_runtime::block_on(publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![AgentRuntimeEvent::Usage {
            thread_id: thread.clone(),
            usage: TokenUsage {
                response_id: Some("r1".into()),
                input_tokens: 10,
                output_tokens: 5,
                cache_read_tokens: None,
                cache_write_tokens: None,
                used_tokens: None,
                window_tokens: None,
                compaction_threshold_tokens: None,
                cost_micros: None,
            },
        }],
        123_000,
    ))
    .unwrap();
    assert_eq!(runtime_requests(), before);

    crate::async_runtime::block_on(publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![turn(&thread, RuntimeTurnState::Working)],
        123_500,
    ))
    .unwrap();
    assert_eq!(runtime_requests(), before + 1);
}

#[test]
fn runtime_turn_completion_and_kpi_ingest_keep_turn_clock_empty_preserve_unit_and_allow_sleep_after_restart(
) {
    let directory = tempfile::tempdir().unwrap();
    let transcript = directory.path().join("rollout.jsonl");
    std::fs::write(&transcript, "").unwrap();
    let source = format!(
        "module.exports = {{ usageAccounting() {{ return 'transcript'; }}, parseUsageRecord() {{ return null; }}, usageSources() {{ return [{{path:{}}}]; }} }};",
        serde_json::to_string(&transcript).unwrap()
    );
    let (mut fixture, tab, _peer, _cleanup) = runtime_fixture_with(&source);
    let ledger = Arc::new(KpiLedger::open(directory.path()).unwrap());
    fixture.service.kpi = KpiRecorder::with_ledger(ledger);
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.role = None;
        target.pty_id = None;
        target.protected = false;
        target.cwd = Some(directory.path().display().to_string());
        target.boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);
        target.reported_session_binding_nonce = target.session_binding_nonce.clone();
    }
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    let publish = |event, at| {
        crate::async_runtime::block_on(publish_events(
            &fixture.service,
            &session,
            context.epoch,
            vec![event],
            at,
        ))
        .unwrap();
        fixture.service.kpi.drain();
    };

    let turn_event = |turn_id: &str, state, detail| AgentRuntimeEvent::TurnState {
        thread_id: thread.clone(),
        turn_id: Some(turn_id.into()),
        parent_thread_id: None,
        state,
        detail,
        status_line: None,
        started_at: None,
        completed_at: None,
    };

    // Turn 1: Working -> Idle triggers engine::publish and KPI ingest.
    publish(
        turn_event("turn-1", RuntimeTurnState::Working, None),
        1_789_000_000_000,
    );
    assert!(session.state.lock().active_turn_started_at_ms.is_some());
    publish(
        turn_event("turn-1", RuntimeTurnState::Idle, None),
        1_789_000_001_500,
    );

    let (unit_id, unit_started) = {
        let mux = fixture.service.mux.read();
        let state = mux
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .expect("published runtime state");
        assert!(
            state["active_turn_started_at_ms"].is_null(),
            "KPI ingest must not stamp active_turn_started_at_ms on an idle tab: {state}"
        );
        assert!(session.state.lock().active_turn_started_at_ms.is_none());
        let id = state["kpi_work_unit_id"]
            .as_str()
            .expect("KPI work unit minted")
            .to_string();
        assert!(id.starts_with("unit:"));
        let started = state[crate::service::unit_hint::STARTED_AT_KEY]
            .as_u64()
            .expect("KPI unit start recorded");
        (id, started)
    };

    // Turn 2: engine::publish must preserve kpi_work_unit_* across turns instead of minting anew,
    // and completing a live runtime turn must increment kpi_work_unit_rounds once (not on duplicate Idle).
    publish(
        turn_event("turn-2", RuntimeTurnState::Working, None),
        1_789_000_005_000,
    );
    publish(
        turn_event("turn-2", RuntimeTurnState::Idle, None),
        1_789_000_006_200,
    );
    publish(
        turn_event("turn-2", RuntimeTurnState::Idle, None),
        1_789_000_006_300,
    );

    // Non-settling steered reply must leave the running turn active and uncounted;
    // when the turn later settles for real, it counts once.
    crate::service::agent_runtime::turn_requests::tests::insert_pending_for_test(
        &session,
        context.clone(),
        "send-steer",
        "turn-steer",
    );
    let steered = session
        .turn_requests
        .lock()
        .get("send-steer")
        .cloned()
        .unwrap();
    publish(
        turn_event("turn-steer", RuntimeTurnState::Working, None),
        1_789_000_006_500,
    );
    crate::async_runtime::block_on(publish_turn_reply(
        &fixture.service,
        &session,
        context.epoch,
        &steered,
        false,
        vec![turn_event("turn-steer", RuntimeTurnState::Idle, None)],
        1_789_000_006_700,
    ))
    .unwrap();
    session.turn_requests.lock().remove("send-steer");
    {
        let mux = fixture.service.mux.read();
        let state = mux
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .unwrap();
        assert_eq!(
            state[crate::service::unit_hint::ROUNDS_KEY].as_u64(),
            Some(1),
            "non-settling steered Idle must not increment rounds"
        );
    }
    publish(
        turn_event("turn-steer", RuntimeTurnState::Idle, None),
        1_789_000_006_800,
    );

    // Stopped (interrupted) turn and compaction turns must not increment rounds.
    publish(
        turn_event("turn-stopped", RuntimeTurnState::Working, None),
        1_789_000_007_000,
    );
    publish(
        turn_event(
            "turn-stopped",
            RuntimeTurnState::Idle,
            Some(RuntimeTurnDetail::Interrupted),
        ),
        1_789_000_007_500,
    );
    publish(
        turn_event("turn-stopped", RuntimeTurnState::Idle, None),
        1_789_000_007_600,
    );
    publish(
        turn_event(
            "turn-compact",
            RuntimeTurnState::Working,
            Some(RuntimeTurnDetail::Compacting),
        ),
        1_789_000_008_000,
    );
    publish(
        turn_event("turn-compact", RuntimeTurnState::Idle, None),
        1_789_000_008_500,
    );
    session
        .compaction
        .lock()
        .begin_compacting(context.epoch, Some("turn-compact-host".into()));
    publish(
        turn_event("turn-compact-host", RuntimeTurnState::Idle, None),
        1_789_000_008_700,
    );

    // Loading/replay phase must not increment rounds either.
    {
        let mut st = session.state.lock();
        st.phase = crate::service::agent_runtime::model::RuntimePhase::Loading;
    }
    publish(
        turn_event("turn-replay", RuntimeTurnState::Working, None),
        1_789_000_009_000,
    );
    publish(
        turn_event("turn-replay", RuntimeTurnState::Idle, None),
        1_789_000_009_500,
    );
    assert!(session.state.lock().load(context.epoch, &thread));
    engine::publish(&fixture.service, &tab, &session);

    {
        let mux = fixture.service.mux.read();
        let state = mux
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .expect("published runtime state after turn 2");
        assert_eq!(state["state"], "loaded");
        assert!(
            state["active_turn_started_at_ms"].is_null(),
            "active_turn_started_at_ms must remain empty after turn 2: {state}"
        );
        assert_eq!(state["kpi_work_unit_id"].as_str(), Some(unit_id.as_str()));
        assert_eq!(
            state[crate::service::unit_hint::STARTED_AT_KEY].as_u64(),
            Some(unit_started)
        );
        assert_eq!(
            state[crate::service::unit_hint::ROUNDS_KEY].as_u64(),
            Some(2),
            "only live completed turns (turn-2 and settled turn-steer) must increment rounds"
        );
    }

    // Turn 3 after compaction and reload counts cleanly again.
    publish(
        turn_event("turn-3", RuntimeTurnState::Working, None),
        1_789_000_010_000,
    );
    publish(
        turn_event("turn-3", RuntimeTurnState::Idle, None),
        1_789_000_010_500,
    );
    {
        let mux = fixture.service.mux.read();
        let state = mux
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .expect("published runtime state after turn 3");
        assert_eq!(
            state[crate::service::unit_hint::ROUNDS_KEY].as_u64(),
            Some(3),
            "subsequent live completed turn must increment rounds to 3"
        );
    }

    // Capture pre-sleep snapshot for restart check, then verify live sleep succeeds.
    let snapshot = fixture.service.mux.read().to_session_snapshot();
    let slept = fixture
        .service
        .sleep_tab(&tab)
        .expect("idle runtime tab must allow sleep after turn completion and KPI ingest");
    assert!(slept.frozen);

    // Simulated restart: restored tab stays clean, does not falsely auto-wake, and allows sleep.
    let restored_mux =
        crate::multiplexer::state::MultiplexerState::from_session_snapshot(&snapshot);
    let restored_fixture = crate::service::test_fixture::ServiceFixture::new(restored_mux);
    crate::service::lazy_restore::initialize(&restored_fixture.service, 48);
    {
        let mux = restored_fixture.service.mux.read();
        let restored = mux.get_tab(&tab).unwrap();
        assert!(restored.frozen);
        let state = restored
            .agent_runtime_state
            .as_ref()
            .expect("restored runtime state");
        assert!(
            state
                .get("active_turn_started_at_ms")
                .is_none_or(serde_json::Value::is_null),
            "restarted idle tab must not carry active_turn_started_at_ms: {state}"
        );
        assert_eq!(state["kpi_work_unit_id"].as_str(), Some(unit_id.as_str()));
        assert_eq!(
            state[crate::service::unit_hint::ROUNDS_KEY].as_u64(),
            Some(3)
        );
    }
    {
        let mut mux = restored_fixture.service.mux.write();
        let restored = mux.get_tab_mut(&tab).unwrap();
        restored.frozen = false;
        restored.boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);
    }
    let slept_after_restart = restored_fixture
        .service
        .sleep_tab(&tab)
        .expect("idle runtime tab must still allow sleep after restart");
    assert!(slept_after_restart.frozen);
}

#[test]
fn non_settling_turn_reply_idle_never_ends_running_turn_or_swallows_real_completion() {
    let directory = tempfile::tempdir().unwrap();
    let transcript = directory.path().join("rollout.jsonl");
    std::fs::write(&transcript, "").unwrap();
    let source = format!(
        "module.exports = {{ usageAccounting() {{ return 'transcript'; }}, parseUsageRecord() {{ return null; }}, usageSources() {{ return [{{path:{}}}]; }} }};",
        serde_json::to_string(&transcript).unwrap()
    );
    let (mut fixture, tab, _peer, _cleanup) = runtime_fixture_with(&source);
    let ledger = Arc::new(KpiLedger::open(directory.path()).unwrap());
    fixture.service.kpi = KpiRecorder::with_ledger(ledger);
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.role = None;
        target.pty_id = None;
        target.cwd = Some(directory.path().display().to_string());
    }
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    let turn_event = |turn_id: &str, state| AgentRuntimeEvent::TurnState {
        thread_id: thread.clone(),
        turn_id: Some(turn_id.into()),
        parent_thread_id: None,
        state,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
    };

    let _ = fixture.service.kpi_attribution(&tab).unwrap();

    crate::async_runtime::block_on(publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![turn_event("turn-live", RuntimeTurnState::Working)],
        1_789_000_020_000,
    ))
    .unwrap();
    crate::service::agent_runtime::turn_requests::tests::insert_pending_for_test(
        &session,
        context.clone(),
        "send-steer",
        "turn-live",
    );
    let steered = session
        .turn_requests
        .lock()
        .get("send-steer")
        .cloned()
        .unwrap();

    // Non-settling reply carrying Idle must leave the live turn running and uncompleted.
    crate::async_runtime::block_on(publish_turn_reply(
        &fixture.service,
        &session,
        context.epoch,
        &steered,
        false,
        vec![turn_event("turn-live", RuntimeTurnState::Idle)],
        1_789_000_020_500,
    ))
    .unwrap();
    session.turn_requests.lock().remove("send-steer");

    assert!(session.state.lock().active_turn_started_at_ms.is_some());
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("turn-live")
    );
    assert!(!session.completions.lock().contains(&thread, "turn-live"));
    {
        let mux = fixture.service.mux.read();
        let target = mux.get_tab(&tab).unwrap();
        assert_eq!(
            target.agent_state.as_ref().map(|state| state.state),
            Some(codeterm_types::pty::TimelineState::Working)
        );
        let state = target.agent_runtime_state.as_ref().unwrap();
        assert!(state["active_turn_started_at_ms"].is_u64());
        assert_eq!(
            state[crate::service::unit_hint::ROUNDS_KEY].as_u64(),
            Some(0)
        );
    }

    // When the real Idle arrives later, the turn completes normally and counts once.
    crate::async_runtime::block_on(publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![turn_event("turn-live", RuntimeTurnState::Idle)],
        1_789_000_021_000,
    ))
    .unwrap();

    assert!(session.state.lock().active_turn_started_at_ms.is_none());
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(session.completions.lock().contains(&thread, "turn-live"));
    {
        let mux = fixture.service.mux.read();
        let target = mux.get_tab(&tab).unwrap();
        assert_eq!(
            target.agent_state.as_ref().map(|state| state.state),
            Some(codeterm_types::pty::TimelineState::Idle)
        );
        let state = target.agent_runtime_state.as_ref().unwrap();
        assert!(state["active_turn_started_at_ms"].is_null());
        assert_eq!(
            state[crate::service::unit_hint::ROUNDS_KEY].as_u64(),
            Some(1)
        );
    }
}

#[test]
fn racing_settling_reply_and_idle_notification_count_unit_round_at_most_once() {
    let directory = tempfile::tempdir().unwrap();
    let transcript = directory.path().join("rollout.jsonl");
    std::fs::write(&transcript, "").unwrap();
    let source = format!(
        "module.exports = {{ usageAccounting() {{ return 'transcript'; }}, parseUsageRecord() {{ return null; }}, usageSources() {{ return [{{path:{}}}]; }} }};",
        serde_json::to_string(&transcript).unwrap()
    );
    let (mut fixture, tab, _peer, _cleanup) = runtime_fixture_with(&source);
    let ledger = Arc::new(KpiLedger::open(directory.path()).unwrap());
    fixture.service.kpi = KpiRecorder::with_ledger(ledger);
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.role = None;
        target.pty_id = None;
        target.cwd = Some(directory.path().display().to_string());
    }
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    let _ = fixture.service.kpi_attribution(&tab).unwrap();

    for index in 0..8 {
        let turn_id = format!("turn-race-{index}");
        crate::async_runtime::block_on(publish_events(
            &fixture.service,
            &session,
            context.epoch,
            vec![AgentRuntimeEvent::TurnState {
                thread_id: thread.clone(),
                turn_id: Some(turn_id.clone()),
                parent_thread_id: None,
                state: RuntimeTurnState::Working,
                detail: None,
                status_line: None,
                started_at: None,
                completed_at: None,
            }],
            1_789_000_030_000 + index * 1_000,
        ))
        .unwrap();
        crate::service::agent_runtime::turn_requests::tests::insert_pending_for_test(
            &session,
            context.clone(),
            &format!("send-race-{index}"),
            &turn_id,
        );
        let settling = session
            .turn_requests
            .lock()
            .get(&format!("send-race-{index}"))
            .cloned()
            .unwrap();
        let idle = || RuntimeEvent::TurnUpdated {
            thread_id: thread.clone(),
            turn_id: Some(turn_id.clone()),
            parent_thread_id: None,
            state: RuntimeTurnState::Idle,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
        };
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let empty = std::collections::HashSet::new();
        let svc_a = fixture.service.clone();
        let session_a = Arc::clone(&session);
        let barrier_a = Arc::clone(&barrier);
        let event_a = idle();
        let empty_a = empty.clone();
        let handle_a = std::thread::spawn(move || {
            barrier_a.wait();
            apply(
                &svc_a,
                &session_a,
                context.epoch,
                1_789_000_030_500 + index * 1_000,
                event_a,
                PublishOrigin::TurnReply {
                    request: &settling,
                    settles: true,
                },
                &empty_a,
            );
        });
        let svc_b = fixture.service.clone();
        let session_b = Arc::clone(&session);
        let barrier_b = Arc::clone(&barrier);
        let event_b = idle();
        let handle_b = std::thread::spawn(move || {
            barrier_b.wait();
            apply(
                &svc_b,
                &session_b,
                context.epoch,
                1_789_000_030_500 + index * 1_000,
                event_b,
                PublishOrigin::RuntimeNotification,
                &empty,
            );
        });
        handle_a.join().unwrap();
        handle_b.join().unwrap();
        session
            .turn_requests
            .lock()
            .remove(&format!("send-race-{index}"));
    }

    // Resumed live turn state: clock is set, context.active_turn_id is None.
    // The duplicate loser must not steal the clock before the winner consumes it.
    for index in 0..8 {
        let turn_id = format!("turn-resumed-race-{index}");
        let start_at = 1_789_000_050_000 + index * 1_000;
        session.state.lock().working(false, start_at, None);
        session.context.lock().active_turn_id = None;
        crate::service::agent_runtime::turn_requests::tests::insert_pending_for_test(
            &session,
            context.clone(),
            &format!("send-resumed-race-{index}"),
            &turn_id,
        );
        let settling = session
            .turn_requests
            .lock()
            .get(&format!("send-resumed-race-{index}"))
            .cloned()
            .unwrap();
        let idle = || RuntimeEvent::TurnUpdated {
            thread_id: thread.clone(),
            turn_id: Some(turn_id.clone()),
            parent_thread_id: None,
            state: RuntimeTurnState::Idle,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
        };
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let empty = std::collections::HashSet::new();
        let svc_a = fixture.service.clone();
        let session_a = Arc::clone(&session);
        let barrier_a = Arc::clone(&barrier);
        let event_a = idle();
        let empty_a = empty.clone();
        let handle_a = std::thread::spawn(move || {
            barrier_a.wait();
            apply(
                &svc_a,
                &session_a,
                context.epoch,
                start_at + 500,
                event_a,
                PublishOrigin::TurnReply {
                    request: &settling,
                    settles: true,
                },
                &empty_a,
            );
        });
        let svc_b = fixture.service.clone();
        let session_b = Arc::clone(&session);
        let barrier_b = Arc::clone(&barrier);
        let event_b = idle();
        let handle_b = std::thread::spawn(move || {
            barrier_b.wait();
            apply(
                &svc_b,
                &session_b,
                context.epoch,
                start_at + 500,
                event_b,
                PublishOrigin::RuntimeNotification,
                &empty,
            );
        });
        handle_a.join().unwrap();
        handle_b.join().unwrap();
        session
            .turn_requests
            .lock()
            .remove(&format!("send-resumed-race-{index}"));
        assert!(session.state.lock().active_turn_started_at_ms.is_none());
    }

    let mux = fixture.service.mux.read();
    let state = mux
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_state
        .as_ref()
        .unwrap();
    assert_eq!(
        state[crate::service::unit_hint::ROUNDS_KEY].as_u64(),
        Some(16),
        "each raced normal and resumed turn must increment rounds exactly once"
    );
}
