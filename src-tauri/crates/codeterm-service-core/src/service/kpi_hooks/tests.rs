use std::sync::Arc;

use codeterm_plugin::agent_runtime::TokenUsage;
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use codeterm_types::agent::role_kind::builtins;
use codeterm_types::team::Team;
use codeterm_usage::UsageSample;
use serde_json::json;

use crate::agent::kpi::KpiRecorder;
use crate::agent::kpi_ledger::{identity_missing, KpiEventKind, KpiLedger};
use crate::multiplexer::types::{AgentRole, ReasoningEffortIdentity};
use crate::service::test_fixture::ServiceFixture;

// Oracle fixture ids from live orch / Main (shape only; tests mint local tabs).
#[allow(dead_code)]
const ORACLE_ORCH_TAB: &str = "6bc19b9b";
#[allow(dead_code)]
const ORACLE_MAIN_TAB: &str = "4468166e";

fn fixture_with_kpi(
    mux: crate::multiplexer::state::MultiplexerState,
) -> (ServiceFixture, Arc<KpiLedger>) {
    let mut fixture = ServiceFixture::new(mux);
    let ledger = Arc::new(KpiLedger::open_at(&fixture.temp.path().join("kpi.db")).unwrap());
    fixture.service.kpi = KpiRecorder::with_ledger(ledger.clone());
    (fixture, ledger)
}

#[test]
fn kpi_attribution_team_bound_tab_writes_team_and_live_workspace() {
    // Shape mirrors live orch `6bc19b9b`: team-bound, workspace from team_workspace.
    let _ = ORACLE_ORCH_TAB;
    let (mut mux, orch) = crate::multiplexer::state::MultiplexerState::new();
    mux.set_orchestrator_role(&orch).unwrap();
    let mint_workspace = mux.find_workspace_for_tab(&orch).unwrap();
    let team_id = mux.resolve_or_mint_team_for_parent(&orch).unwrap().team_id;
    let _stay = mux.create_tab(&mint_workspace).unwrap();
    let moved_workspace = mux.create_workspace("moved-project".into(), None).id;
    mux.move_tab(&orch, &mint_workspace, &moved_workspace)
        .unwrap();
    {
        let tab = mux.get_tab_mut(&orch).unwrap();
        tab.agent_type = Some("grok".into());
        tab.team_id = Some(team_id.clone());
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some(builtins::ORCHESTRATOR.into());
    }
    assert_eq!(
        mux.get_team(&team_id).unwrap().workspace_id,
        mint_workspace,
        "mint-time Team.workspace_id stays put"
    );
    assert_eq!(
        mux.team_workspace(&team_id).as_deref(),
        Some(moved_workspace.as_str())
    );

    let (fixture, _) = fixture_with_kpi(mux);
    let attribution = fixture
        .service
        .kpi_attribution(&orch)
        .expect("team-bound tab resolves");

    assert_eq!(attribution.team_id.as_deref(), Some(team_id.as_str()));
    assert_eq!(
        attribution.workspace_id.as_deref(),
        Some(moved_workspace.as_str()),
        "team_workspace live placement wins over Team.workspace_id mint"
    );
    assert_ne!(
        attribution.workspace_id.as_deref(),
        Some(mint_workspace.as_str())
    );
    assert!(attribution.work_unit_id.is_some());
    assert_eq!(
        attribution.effort.as_deref(),
        Some(identity_missing::EFFORT_NOT_REPORTED)
    );
    assert_eq!(attribution.task_id, None, "orchestrator task stays NULL");
}

#[test]
fn kpi_attribution_main_like_tab_writes_no_team_with_real_workspace() {
    // Shape mirrors Main `4468166e`: real workspace, no team membership.
    let _ = ORACLE_MAIN_TAB;
    let (mut mux, main) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&main).unwrap();
    {
        let tab = mux.get_tab_mut(&main).unwrap();
        tab.team_id = None;
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some(builtins::GENERAL_AGENT.into());
        tab.agent_type = Some("grok".into());
    }

    let (fixture, _) = fixture_with_kpi(mux);
    let attribution = fixture
        .service
        .kpi_attribution(&main)
        .expect("main-like tab resolves");

    assert_eq!(
        attribution.team_id.as_deref(),
        Some(identity_missing::NO_TEAM)
    );
    assert_eq!(
        attribution.workspace_id.as_deref(),
        Some(workspace.as_str())
    );
    assert_eq!(attribution.task_id, None);
    assert_eq!(
        attribution.plan_id.as_deref(),
        Some(identity_missing::NO_PLAN)
    );
    assert!(attribution.work_unit_id.is_some());
}

#[test]
fn kpi_attribution_missing_model_writes_model_not_reported() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("grok".into());
    let (fixture, _) = fixture_with_kpi(mux);
    let attribution = fixture.service.kpi_attribution(&tab).unwrap();
    assert_eq!(
        attribution.model.as_deref(),
        Some(identity_missing::MODEL_NOT_REPORTED)
    );
    assert_eq!(attribution.provider.as_str(), "grok");
}

#[test]
fn kpi_attribution_unresolvable_tab_returns_err_and_inserts_nothing() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let (fixture, ledger) = fixture_with_kpi(mux);
    assert!(fixture.service.kpi_attribution("missing-tab-zz").is_err());
    fixture
        .service
        .record_kpi_event("missing-tab-zz", KpiEventKind::Send, 12);
    fixture.service.kpi.drain();
    assert!(ledger.list_all().unwrap().is_empty());
}

#[test]
fn record_kpi_quality_minus_persists_effort_from_attribution() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("grok".into());
        pane.role = Some(AgentRole::Worker);
        pane.role_profile = Some("rust-backend-dev".into());
        pane.reasoning_effort_identity = ReasoningEffortIdentity {
            actual: Some("low".into()),
            resolved: Some("medium".into()),
            requested: Some("high".into()),
            actual_source: None,
            ..Default::default()
        };
    }
    let team_ws = mux.find_workspace_for_tab(&tab).unwrap();
    mux.upsert_team(Team {
        locked: false,
        id: "team_fe2e4c2f".into(),
        name: Some("Felix".into()),
        lifecycle: Default::default(),
        created_at: 0,
        workspace_id: team_ws.clone(),
    });
    mux.get_tab_mut(&tab).unwrap().team_id = Some("team_fe2e4c2f".into());

    let (fixture, ledger) = fixture_with_kpi(mux);
    let response = fixture
        .service
        .record_kpi_quality_minus(&tab, "correction")
        .expect("quality minus records");
    assert_eq!(response["effort"], "low");
    fixture.service.kpi.drain();
    let rows = ledger.list_all().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].kind, KpiEventKind::QualityMinus);
    assert_eq!(rows[0].effort.as_deref(), Some("low"));
    assert_eq!(rows[0].team_id.as_deref(), Some("team_fe2e4c2f"));
    assert_eq!(rows[0].workspace_id.as_deref(), Some(team_ws.as_str()));
    assert!(rows[0].work_unit_id.is_some());
}

fn register_runtime_turn_provider(fixture: &ServiceFixture, id: &str) {
    let manifest = PluginManifest::from_json_str(
        &json!({
            "id": id,
            "version": "1.0.0",
            "displayName": id,
            "capabilities": {
                "agentProvider": true,
                "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": false },
                "agentRuntime": {
                    "runtime": "stdio-jsonrpc",
                    "usage": true,
                    "command": { "binary": "acp-agent", "args": [] },
                    "requestMethods": { "initialize": ["initialize"] },
                    "notificationMethods": []
                }
            },
            "permissions": { "subprocess": { "allow": ["acp-agent"] } }
        })
        .to_string(),
    )
    .unwrap();
    let vm = Arc::new(
        PluginVm::from_source(
            id,
            "module.exports = { usageAccounting() { return 'runtime_turn'; } };".into(),
        )
        .unwrap(),
    );
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(manifest, vm)));
}

#[test]
fn record_kpi_runtime_usage_skips_without_tokens() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("acp".into());
        pane.role = Some(AgentRole::Worker);
        pane.agent_runtime_state = Some(json!({"last_turn_duration_ms": 900}));
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    register_runtime_turn_provider(&fixture, "acp");
    fixture.service.record_kpi_runtime_usage(
        &tab,
        "acp",
        "thread-1",
        &TokenUsage {
            response_id: Some("empty-turn".into()),
            cost_micros: None,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: None,
            cache_write_tokens: None,
            used_tokens: None,
            window_tokens: None,
            compaction_threshold_tokens: None,
        },
        1_700_000_000_000,
        None,
    );
    fixture.service.kpi.drain();
    assert!(
        ledger.list_all().unwrap().is_empty(),
        "token_usage without tokens must not be written"
    );
}

#[test]
fn record_kpi_runtime_usage_rejects_despite_settled_tab_clock() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("acp".into());
        pane.role = Some(AgentRole::Worker);
        pane.agent_session_id = Some("thread-1".into());
        pane.agent_runtime_state = Some(json!({"last_turn_duration_ms": 1500}));
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    register_runtime_turn_provider(&fixture, "acp");
    fixture.service.record_kpi_runtime_usage(
        &tab,
        "acp",
        "thread-1",
        &TokenUsage {
            response_id: Some("no-clock".into()),
            cost_micros: None,
            input_tokens: 12,
            output_tokens: 3,
            cache_read_tokens: None,
            cache_write_tokens: None,
            used_tokens: None,
            window_tokens: None,
            compaction_threshold_tokens: None,
        },
        1_700_000_000_000,
        None,
    );
    fixture.service.kpi.drain();
    assert!(
        ledger.list_all().unwrap().is_empty(),
        "runtime token_usage must refuse when no duration source is >0"
    );
    assert_eq!(ledger.usage_fact_count().unwrap(), 0);
    assert_eq!(
        ledger.usage_reject_counts_by_reason().unwrap(),
        vec![("no_input_anchor".to_string(), 1)]
    );
}

fn quota_tab_runtime_usage(turn_started_at_ms: Option<u64>, check: impl FnOnce(&KpiLedger)) {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("acp".into());
        pane.role = Some(AgentRole::Worker);
        pane.role_profile = Some("rust-backend-dev".into());
        pane.agent_session_id = Some("thread-1".into());
        pane.reasoning_effort_identity = ReasoningEffortIdentity {
            actual: Some("low".into()),
            ..Default::default()
        };
        pane.agent_runtime_state = Some(json!({"last_turn_duration_ms": 1500}));
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    register_runtime_turn_provider(&fixture, "acp");
    fixture
        .service
        .usage_store
        .insert_runtime_snapshot(&UsageSample {
            usage_details: None,
            provider: "acp".into(),
            billing_mode: Default::default(),
            limits_reported: true,
            account_id: None,
            captured_at_ms: 1_700_000_000_000,
            session_pct: None,
            session_resets_at_ms: None,
            weekly_pct: Some(37.5),
            weekly_resets_at_ms: None,
            spend_cents: None,
            spend_limit_cents: None,
            spend_remaining_cents: None,
            spend_resets_at_ms: None,
            raw_text: String::new(),
        })
        .unwrap();

    fixture.service.record_kpi_runtime_usage(
        &tab,
        "acp",
        "thread-1",
        &TokenUsage {
            response_id: Some("turn-quota".into()),
            cost_micros: None,
            input_tokens: 40,
            output_tokens: 8,
            cache_read_tokens: Some(10),
            cache_write_tokens: None,
            used_tokens: None,
            window_tokens: None,
            compaction_threshold_tokens: None,
        },
        1_700_000_000_000,
        turn_started_at_ms,
    );
    fixture.service.kpi.drain();
    check(&ledger);
}

#[test]
fn record_kpi_runtime_usage_rejects_without_a_turn_start_even_with_quota() {
    quota_tab_runtime_usage(None, |ledger| {
        assert!(ledger.list_all().unwrap().is_empty());
        assert_eq!(ledger.usage_fact_count().unwrap(), 0);
        assert_eq!(
            ledger.usage_reject_counts_by_reason().unwrap(),
            vec![("no_input_anchor".to_string(), 1)],
            "the settled tab clock must not stand in for a response duration"
        );
    });
}

fn complete_token_usage_attribution(tab: &str) -> crate::agent::kpi::KpiAttribution {
    use crate::agent::kpi::KpiAttribution;
    let mut attribution = KpiAttribution::for_tab(tab)
        .plan(Some(identity_missing::NO_PLAN.into()), None)
        .role(Some(AgentRole::Worker), None)
        .provider(Some("acp".into()))
        .model(Some(identity_missing::MODEL_NOT_REPORTED.into()))
        .workspace(Some("ws-gate".into()))
        .team(Some(identity_missing::NO_TEAM.into()))
        .effort(Some(identity_missing::EFFORT_NOT_REPORTED.into()))
        .work_unit(Some(format!("tab:{tab}")))
        .duration_ms(Some(900));
    attribution.mark_quota_stamped();
    attribution
}

#[test]
fn token_usage_refuse_reason_refuses_zero_duration_ms() {
    let complete = complete_token_usage_attribution("tab-complete");
    assert_eq!(complete.token_usage_refuse_reason(), None);

    let mut zero = complete.clone();
    zero.duration_ms = Some(0);
    assert_eq!(zero.token_usage_refuse_reason(), Some("duration_ms"));

    let mut missing = complete;
    missing.duration_ms = None;
    assert_eq!(missing.token_usage_refuse_reason(), Some("duration_ms"));
}

#[test]
fn record_kpi_runtime_usage_refuses_incomplete_envelope() {
    let complete = complete_token_usage_attribution("tab-complete");
    assert_eq!(complete.token_usage_refuse_reason(), None);

    let mut missing_duration = complete.clone();
    missing_duration.duration_ms = None;
    assert_eq!(
        missing_duration.token_usage_refuse_reason(),
        Some("duration_ms")
    );

    let mut zero_duration = complete.clone();
    zero_duration.duration_ms = Some(0);
    assert_eq!(
        zero_duration.token_usage_refuse_reason(),
        Some("duration_ms")
    );

    let mut missing_quota = complete.clone();
    missing_quota.quota_stamped = false;
    assert_eq!(missing_quota.token_usage_refuse_reason(), Some("quota"));

    let mut missing_plan = complete.clone();
    missing_plan.plan_id = None;
    assert_eq!(missing_plan.token_usage_refuse_reason(), Some("plan_id"));

    let mut missing_model = complete.clone();
    missing_model.model = None;
    assert_eq!(missing_model.token_usage_refuse_reason(), Some("model"));

    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("acp".into());
        pane.role = Some(AgentRole::Worker);
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    register_runtime_turn_provider(&fixture, "acp");

    // Unstamped settle attribution must not reach kpi_events.
    let incomplete = fixture.service.kpi_attribution(&tab).expect("resolves");
    assert_eq!(incomplete.token_usage_refuse_reason(), Some("duration_ms"));
    if incomplete.token_usage_refuse_reason().is_none() {
        fixture.service.kpi.record_runtime_usage(
            crate::agent::kpi_ledger::UsageCandidate {
                event: incomplete.token_event_at(
                    crate::agent::kpi_ledger::TokenCounts {
                        input: 10,
                        uncached_input: 10,
                        output: 1,
                    },
                    1_700_000_000,
                    "usage:runtime:incomplete".into(),
                ),
                session_id: Some("thread".into()),
                response_id: Some("incomplete".into()),
                ts_end_ms: None,
            },
            None,
        );
    }
    fixture.service.kpi.drain();
    assert!(
        ledger.list_all().unwrap().is_empty(),
        "incomplete envelope must insert 0 token_usage rows"
    );
}

const SESSION_USAGE_FIXTURE: &str = concat!(
    r#"{"type":"user","timestamp":"2026-07-17T13:01:20.100Z","message":{"role":"user","content":"start"}}"#,
    "\n",
    r#"{"type":"assistant","timestamp":"2026-07-17T13:01:25.834Z","message":{"role":"assistant","model":"fixture-model","usage":{"input_tokens":2,"cache_creation_input_tokens":24382,"cache_read_input_tokens":25382,"output_tokens":204}}}"#,
    "\n",
    r#"{"type":"assistant","timestamp":"2026-07-17T13:02:01.010Z","message":{"role":"assistant","model":"fixture-model","usage":{"input_tokens":6,"cache_creation_input_tokens":1200,"cache_read_input_tokens":49764,"output_tokens":88}}}"#,
    "\n",
    r#"{"type":"system","subtype":"compact_boundary","timestamp":"2026-07-17T13:05:00.000Z","content":"Conversation compacted","compactMetadata":{"trigger":"auto","preTokens":944410,"postTokens":413282,"cumulativeDroppedTokens":531128,"durationMs":101922}}"#,
    "\n",
    r#"{"type":"assistant","timestamp":"2026-07-17T13:06:11.500Z","message":{"role":"assistant","model":"fixture-model","usage":{"input_tokens":10,"cache_creation_input_tokens":0,"cache_read_input_tokens":413282,"output_tokens":1508}}}"#,
    "\n",
);

#[test]
fn request_kpi_usage_ingest_refuses_incomplete_envelope() {
    use crate::agent::kpi::UsageSource;

    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("fixture-provider".into());
        pane.role = Some(AgentRole::Worker);
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    let session = fixture.temp.path().join("session.jsonl");
    std::fs::write(&session, SESSION_USAGE_FIXTURE).unwrap();

    let incomplete = crate::agent::kpi::KpiAttribution::for_tab(&tab)
        .provider(Some("fixture-provider".into()))
        .model(Some("fixture-model".into()));
    assert!(incomplete.token_usage_refuse_reason().is_some());
    fixture
        .service
        .kpi
        .request_ingest(UsageSource::new(&session), incomplete);
    fixture.service.kpi.drain();
    let token_rows = ledger
        .list_all()
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
        .count();
    assert_eq!(
        token_rows, 0,
        "incomplete transcript ingest must insert 0 token_usage rows"
    );
}

#[test]
fn tab_usage_sources_skips_without_session_id() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("worker-mock".into());
        pane.cwd = Some("/tmp/worker".into());
        pane.role = Some(AgentRole::Worker);
        pane.role_profile = Some("rust-backend-dev".into());
        pane.agent_session_id = None;
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    let session = fixture.temp.path().join("session.jsonl");
    std::fs::write(&session, SESSION_USAGE_FIXTURE).unwrap();
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session_file("worker-mock", session),
    ));

    fixture.service.on_agent_turn_settled(&tab);
    fixture.service.kpi.drain();
    let token_rows = ledger
        .list_all()
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
        .count();
    assert_eq!(
        token_rows, 0,
        "missing session_id must skip ingest instead of claiming a token_usage write"
    );
}

#[test]
fn usage_appended_after_settle_records_one_fact_for_session_file_turn_boundary() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("hookless".into());
        pane.cwd = Some("/tmp/hookless".into());
        pane.role = Some(AgentRole::Worker);
        pane.role_profile = Some("rust-backend-dev".into());
        pane.agent_session_id = Some("sess-1".into());
        pane.reasoning_effort_identity = ReasoningEffortIdentity {
            actual: Some("low".into()),
            ..Default::default()
        };
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    let session = fixture.temp.path().join("session.jsonl");
    std::fs::write(&session, "{\"type\":\"user\",\"timestamp\":\"2026-07-17T13:01:20.100Z\",\"message\":{\"role\":\"user\",\"content\":\"start\"}}\n").unwrap();
    let boundary = codeterm_plugin::provider::SessionFileTurnBoundary {
        event_pointer: "/sessionUpdate".into(),
        event_value: "turn_completed".into(),
        session_pointer: "/sessionId".into(),
    };
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session_file("hookless", session.clone())
            .with_session_file_turn_boundary(boundary)
            .with_session_model("sess-1", "grok-4.5"),
    ));

    fixture.service.on_agent_turn_settled(&tab);
    fixture.service.kpi.drain();
    let before = ledger
        .list_all()
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
        .count();
    assert_eq!(
        before, 0,
        "settle before the completion line records nothing"
    );

    let appended = "{\"type\":\"assistant\",\"timestamp\":\"2026-07-17T13:01:25.834Z\",\"sessionUpdate\":\"turn_completed\",\"sessionId\":\"sess-1\",\"message\":{\"role\":\"assistant\",\"model\":\"grok-4.5\",\"usage\":{\"input_tokens\":2,\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":3,\"output_tokens\":4}}}\n";
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&session)
        .unwrap();
    file.write_all(appended.as_bytes()).unwrap();
    fixture
        .service
        .observe_bound_source_growth(&tab, appended.as_bytes());
    fixture.service.kpi.drain();
    let after = ledger
        .list_all()
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
        .count();
    assert_eq!(after, 1, "the completion append records the turn once");
}

#[test]
fn hookless_source_growth_and_close_read_usage_appended_after_settle() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("hookless-plain".into());
        pane.cwd = Some("/tmp/hookless".into());
        pane.role = Some(AgentRole::Worker);
        pane.role_profile = Some("rust-backend-dev".into());
        pane.agent_session_id = Some("sess-plain".into());
        pane.reasoning_effort_identity = ReasoningEffortIdentity {
            actual: Some("low".into()),
            ..Default::default()
        };
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    let session = fixture.temp.path().join("plain.jsonl");
    std::fs::write(&session, "{\"type\":\"user\",\"timestamp\":\"2026-07-17T13:01:20.100Z\",\"message\":{\"role\":\"user\",\"content\":\"start\"}}\n").unwrap();
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session_file(
            "hookless-plain",
            session.clone(),
        )
        .with_session_model("sess-plain", "plain-model"),
    ));
    fixture.service.on_agent_turn_settled(&tab);
    fixture.service.kpi.drain();
    let appended = "{\"type\":\"assistant\",\"timestamp\":\"2026-07-17T13:01:25.834Z\",\"message\":{\"role\":\"assistant\",\"model\":\"plain-model\",\"usage\":{\"input_tokens\":2,\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":3,\"output_tokens\":4}}}\n";
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .open(&session)
        .unwrap()
        .write_all(appended.as_bytes())
        .unwrap();
    fixture
        .service
        .observe_bound_source_growth(&tab, appended.as_bytes());
    fixture.service.kpi.drain();
    let grown = ledger
        .list_all()
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
        .count();
    assert_eq!(grown, 1);

    let extra = "{\"type\":\"assistant\",\"timestamp\":\"2026-07-17T13:02:25.834Z\",\"message\":{\"role\":\"assistant\",\"model\":\"plain-model\",\"usage\":{\"input_tokens\":5,\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":6,\"output_tokens\":7}}}\n";
    std::fs::OpenOptions::new()
        .append(true)
        .open(&session)
        .unwrap()
        .write_all(extra.as_bytes())
        .unwrap();
    fixture.service.read_bound_usage_to_eof(&tab);
    fixture.service.kpi.drain();
    let closed = ledger
        .list_all()
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
        .count();
    assert_eq!(closed, 2, "tab close reads the source through EOF");
}

#[test]
fn on_agent_turn_settled_worker_with_sources_records_token_usage() {
    // Pico-shaped Worker: bound session + Transcript sources must follow the same
    // settle → tab_usage_sources → token_usage path as Orchestrator.
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    {
        let pane = mux.get_tab_mut(&tab).unwrap();
        pane.agent_type = Some("worker-mock".into());
        pane.cwd = Some("/tmp/worker".into());
        pane.role = Some(AgentRole::Worker);
        pane.role_profile = Some("rust-backend-dev".into());
        pane.agent_session_id = Some("sess-worker".into());
        pane.reasoning_effort_identity = ReasoningEffortIdentity {
            actual: Some("low".into()),
            ..Default::default()
        };
        pane.agent_runtime_state = Some(json!({"last_turn_duration_ms": 2_400}));
    }
    let (fixture, ledger) = fixture_with_kpi(mux);
    let session = fixture.temp.path().join("session.jsonl");
    std::fs::write(&session, SESSION_USAGE_FIXTURE).unwrap();
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session_file("worker-mock", session)
            .with_session_model("sess-worker", "grok-4.5"),
    ));

    fixture.service.on_agent_turn_settled(&tab);
    fixture.service.kpi.drain();
    let token_rows: Vec<_> = ledger
        .list_all()
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
        .collect();
    assert!(
        !token_rows.is_empty(),
        "worker-shaped settle with session_id + sources must record token_usage"
    );
    assert!(
        token_rows.iter().all(|row| row.tab_id == tab),
        "token_usage rows charge the worker tab that settled"
    );
    assert!(
        token_rows.iter().all(|row| row.tokens.is_some()),
        "settled token_usage carries a non-empty envelope of tokens"
    );
    assert!(
        token_rows
            .iter()
            .all(|row| row.duration_ms.is_some_and(|ms| ms > 0)),
        "settled token_usage must carry duration_ms > 0"
    );
}

#[test]
fn settle_tab_turn_duration_clears_the_sticky_start() {
    use crate::service::kpi_hooks::{settle_tab_turn_duration, stamp_tab_turn_started};

    let mut state = None;
    stamp_tab_turn_started(&mut state, 1_000);
    settle_tab_turn_duration(&mut state, 1_750);
    let map = state.as_ref().and_then(|v| v.as_object()).unwrap();
    assert!(map.get("active_turn_started_at_ms").is_none());
    assert_eq!(map["last_turn_duration_ms"], 750);
}

#[test]
fn open_kpi_work_unit_mints_and_restarts_unit_clock_without_touching_turn_clock() {
    let (mut mux, orch) = crate::multiplexer::state::MultiplexerState::new();
    mux.set_orchestrator_role(&orch).unwrap();
    let ws = mux.list_workspaces()[0].id.clone();
    let idle = mux.create_tab(&ws).unwrap();
    {
        let tab = mux.get_tab_mut(&orch).unwrap();
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some(builtins::ORCHESTRATOR.into());
        tab.agent_runtime_state = Some(json!({
            "kpi_work_unit_id": "unit:old",
            "kpi_work_unit_plan": "no_plan",
            "kpi_work_unit_started_at_ms": 1,
            "kpi_work_unit_rounds": 7,
            "last_turn_duration_ms": 9_654_016,
            "active_turn_started_at_ms": 1
        }));
    }
    let (fixture, _) = fixture_with_kpi(mux);
    let first = fixture
        .service
        .kpi_attribution(&orch)
        .expect("lazy unit")
        .work_unit_id
        .clone();
    assert_eq!(first.as_deref(), Some("unit:old"));
    let opened = fixture.service.open_kpi_work_unit(&orch).expect("unit new");
    let next = opened["work_unit_id"].as_str().expect("id");
    assert_ne!(next, "unit:old");
    assert!(next.starts_with("unit:"));
    assert_eq!(opened["previous_work_unit_id"], "unit:old");
    let after = fixture
        .service
        .kpi_attribution(&orch)
        .expect("new unit sticks")
        .work_unit_id;
    assert_eq!(after.as_deref(), Some(next));
    {
        let mux = fixture.service.mux.read();
        let state = mux
            .get_tab(&orch)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .unwrap();
        assert_eq!(state["last_turn_duration_ms"], 9_654_016);
        assert_eq!(state["active_turn_started_at_ms"], 1);
        assert_eq!(state["kpi_work_unit_rounds"], 0);
        assert!(state
            .get("kpi_work_unit_started_at_ms")
            .and_then(|value| value.as_u64())
            .is_some_and(|ms| ms > 1));
    }

    // Minting a unit on an idle tab must never create active_turn_started_at_ms.
    let minted = fixture
        .service
        .kpi_attribution(&idle)
        .expect("idle lazy unit");
    assert!(minted
        .work_unit_id
        .as_deref()
        .is_some_and(|id| id.starts_with("unit:")));
    fixture.service.open_kpi_work_unit(&idle).expect("idle new");
    let mux = fixture.service.mux.read();
    let idle_state = mux
        .get_tab(&idle)
        .unwrap()
        .agent_runtime_state
        .as_ref()
        .unwrap();
    assert!(idle_state.get("active_turn_started_at_ms").is_none());
    assert!(idle_state
        .get("kpi_work_unit_started_at_ms")
        .and_then(|value| value.as_u64())
        .is_some_and(|ms| ms > 0));
}

#[test]
fn open_kpi_work_unit_twice_mints_distinct_ids() {
    let (mut mux, orch) = crate::multiplexer::state::MultiplexerState::new();
    mux.set_orchestrator_role(&orch).unwrap();
    {
        let tab = mux.get_tab_mut(&orch).unwrap();
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some(builtins::ORCHESTRATOR.into());
    }
    let (fixture, _) = fixture_with_kpi(mux);
    let a = fixture.service.open_kpi_work_unit(&orch).unwrap()["work_unit_id"]
        .as_str()
        .unwrap()
        .to_string();
    let b = fixture.service.open_kpi_work_unit(&orch).unwrap()["work_unit_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(a, b);
}

#[test]
fn kpi_attribution_mints_a_new_unit_when_the_tab_moves_to_another_plan() {
    let (mut mux, orch) = crate::multiplexer::state::MultiplexerState::new();
    mux.set_orchestrator_role(&orch).unwrap();
    {
        let tab = mux.get_tab_mut(&orch).unwrap();
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some(builtins::ORCHESTRATOR.into());
        tab.agent_runtime_state = Some(json!({
            "kpi_work_unit_id": "unit:old",
            "kpi_work_unit_plan": "pl_previous"
        }));
    }
    let (fixture, _) = fixture_with_kpi(mux);
    let moved = fixture.service.kpi_attribution(&orch).expect("attribution");
    assert_ne!(moved.work_unit_id.as_deref(), Some("unit:old"));
    let again = fixture.service.kpi_attribution(&orch).expect("attribution");
    assert_eq!(again.work_unit_id, moved.work_unit_id);
}
