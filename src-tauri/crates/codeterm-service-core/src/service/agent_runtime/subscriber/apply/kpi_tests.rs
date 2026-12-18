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
    assert_eq!(usage.role.as_deref(), Some(identity_missing::NO_ROLE));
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
            assert_eq!(usage.role.as_deref(), Some(identity_missing::NO_ROLE));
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
