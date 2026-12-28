use super::*;
use serde_json::json;

fn usage(used: u64, window: u64) -> TurnContext {
    TurnContext {
        observation: None,
        used_tokens: used,
        window_tokens: window,
        compaction_threshold_tokens: None,
        cost_usd: None,
        tokens_per_sec: None,
        source: "claude-jsonl".into(),
    }
}

#[test]
fn parser_snapshot_without_an_observation_shows_last_known_without_an_age_or_foreign_capacity() {
    use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
    use crate::service::test_fixture::ServiceFixture;

    for unrelated_saved_reading in [false, true] {
        let (mut mux, id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some("fixture".into());
        tab.agent_session_id = Some("thread".into());
        tab.session_binding_nonce = Some("nonce".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "fixture".into(),
            session_id: "thread".into(),
        };
        if unrelated_saved_reading {
            tab.agent_session_id = Some("prior-thread".into());
            tab.record_context_reading(usage(900_000, 1_000_000), 1234);
            tab.agent_session_id = Some("thread".into());
        }
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .ext::<crate::config::ConfigState>()
            .lock()
            .agents
            .entry("fixture".into())
            .or_default()
            .extra
            .insert("context_feed".into(), toml::Value::Boolean(true));
        let mut parsed = usage(113_663, 0);
        parsed.compaction_threshold_tokens = Some(367_000);
        assert!(parsed.observation.is_none());
        apply_snapshot(
            &fixture.service,
            &id,
            "thread",
            Some("nonce"),
            Some(&parsed),
        );
        {
            let mux = fixture.service.mux.read();
            let reading = mux.get_tab(&id).unwrap().context.as_ref().unwrap();
            assert_eq!(reading.used_tokens, 113_663);
            assert_eq!(reading.window_tokens, 0);
            assert_eq!(reading.compaction_threshold_tokens, Some(367_000));
            let observation = reading.observation.as_ref().unwrap();
            assert!(observation.last_known);
            assert_eq!(observation.captured_at_ms, 0);
            assert_eq!(observation.session_id, "thread");
        }
        assert!(apply(&fixture.service, &id, "thread", "nonce", parsed));
        let mux = fixture.service.mux.read();
        let observation = mux
            .get_tab(&id)
            .unwrap()
            .context
            .as_ref()
            .unwrap()
            .observation
            .as_ref()
            .unwrap();
        assert!(!observation.last_known);
        assert!(observation.captured_at_ms > 0);
    }
}

#[test]
fn restored_runtime_reading_yields_to_fresh_partial_usage_and_explicit_disable() {
    use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
    use crate::service::test_fixture::ServiceFixture;
    use codeterm_plugin::agent_runtime::RuntimeContext;
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("thread".into());
    tab.session_binding_nonce = Some("nonce".into());
    tab.reported_session_binding_nonce = Some("nonce".into());
    tab.cwd = Some("fixture-cwd".into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "thread".into(),
    };
    let mut known = usage(113_663, 1_000_000);
    known.compaction_threshold_tokens = Some(367_000);
    tab.record_context_reading(known.clone(), 1234);
    let restored = MultiplexerState::from_session_snapshot(&mux.to_session_snapshot());
    let fixture = ServiceFixture::new(restored);
    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .agents
        .entry("fixture".into())
        .or_default()
        .extra
        .insert("context_feed".into(), toml::Value::Boolean(true));
    for _ in 0..2 {
        apply_snapshot(&fixture.service, &id, "thread", Some("nonce"), Some(&known));
        let mux = fixture.service.mux.read();
        let observation = mux
            .get_tab(&id)
            .unwrap()
            .context
            .as_ref()
            .unwrap()
            .observation
            .as_ref()
            .unwrap();
        assert!(observation.last_known);
        assert_eq!(observation.captured_at_ms, 1234);
    }
    assert!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&id)
            .unwrap()
            .context
            .as_ref()
            .unwrap()
            .observation
            .as_ref()
            .unwrap()
            .last_known
    );
    let context = RuntimeContext {
        tab_id: id.clone(),
        thread_id: Some("thread".into()),
        binding_nonce: "nonce".into(),
        cwd: "fixture-cwd".into(),
        ..Default::default()
    };
    let apply = |incoming| apply_runtime(&fixture.service, "fixture", &context, incoming);
    assert!(apply(usage(200, 0)));
    {
        let mux = fixture.service.mux.read();
        let fresh = mux.get_tab(&id).unwrap().context.as_ref().unwrap();
        assert_eq!(fresh.window_tokens, 0);
        assert_eq!(fresh.compaction_threshold_tokens, None);
        assert!(!fresh.observation.as_ref().unwrap().last_known);
    }
    assert!(apply(known));
    let mut disabled = usage(300, 0);
    disabled.compaction_threshold_tokens = Some(0);
    assert!(apply(disabled));
    assert!(apply(usage(400, 0)));
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&id)
            .unwrap()
            .context
            .as_ref()
            .unwrap()
            .compaction_threshold_tokens,
        Some(0)
    );
}

#[test]
fn runtime_zero_window_preserves_capacity_only_until_the_model_changes() {
    use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
    use crate::service::test_fixture::ServiceFixture;
    use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeSettings};

    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("thread".into());
    tab.session_binding_nonce = Some("nonce".into());
    tab.reported_session_binding_nonce = Some("nonce".into());
    tab.agent_session_model = Some("model-a".into());
    tab.cwd = Some("fixture-cwd".into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "thread".into(),
    };
    let fixture = ServiceFixture::new(mux);
    let context = RuntimeContext {
        tab_id: tab_id.clone(),
        thread_id: Some("thread".into()),
        binding_nonce: "nonce".into(),
        cwd: "fixture-cwd".into(),
        ..Default::default()
    };
    let apply = |incoming| apply_runtime(&fixture.service, "fixture", &context, incoming);
    let current = || {
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .context
            .clone()
            .unwrap()
    };
    let mut known = usage(100, 1_000_000);
    known.compaction_threshold_tokens = Some(650_000);
    assert!(apply(known));
    assert!(apply(usage(200, 0)));
    assert_eq!(current().used_tokens, 200);
    assert_eq!(current().window_tokens, 1_000_000);
    assert_eq!(current().compaction_threshold_tokens, Some(650_000));
    let mut disabled = usage(210, 0);
    disabled.compaction_threshold_tokens = Some(0);
    assert!(apply(disabled));
    assert_eq!(current().compaction_threshold_tokens, Some(0));
    assert!(apply(usage(220, 0)));
    assert_eq!(current().window_tokens, 1_000_000);
    assert_eq!(current().compaction_threshold_tokens, Some(0));
    assert!(apply(usage(230, 1_000_000)));
    assert_eq!(current().compaction_threshold_tokens, Some(0));
    fixture.service.record_runtime_controls(
        "fixture",
        &context,
        &RuntimeSettings {
            model: Some("model-a".into()),
            ..Default::default()
        },
    );
    assert!(apply(usage(300, 0)));
    assert_eq!(current().window_tokens, 1_000_000);
    fixture.service.record_runtime_controls(
        "fixture",
        &context,
        &RuntimeSettings {
            model: Some("model-b".into()),
            ..Default::default()
        },
    );
    assert!(apply(usage(400, 0)));
    assert_eq!(current().window_tokens, 0);
    assert_eq!(current().compaction_threshold_tokens, None);
}

#[test]
fn claude_context_feed_merges_authoritative_window_without_adding_turn_totals() {
    let mut previous = usage(100, 200000);
    previous.cost_usd = Some(1.5);
    let context = merge(Some(&previous), usage(25, 0), None).unwrap();
    assert_eq!(context.used_tokens, 25);
    assert_eq!(context.window_tokens, 200000);
    assert_eq!(context.cost_usd, Some(1.5));
    assert_eq!(
        merge(None, usage(25, 0), Some(1000000))
            .unwrap()
            .window_tokens,
        1000000
    );
    assert_eq!(merge(None, usage(25, 0), None).unwrap().window_tokens, 0);
    assert!(merge(None, usage(10_000_001, 0), None).is_none());
}

#[test]
fn claude_signals_compaction_resets_context_and_preserves_known_window_and_cost() {
    use codeterm_plugin::agent_claude::provider::ClaudeProvider;
    use codeterm_plugin::provider::AgentProvider;

    let previous = TurnContext {
        observation: None,
        used_tokens: 170000,
        window_tokens: 1000000,
        compaction_threshold_tokens: None,
        cost_usd: Some(1.5),
        tokens_per_sec: None,
        source: "claude-statusline".into(),
    };
    let provider = ClaudeProvider::new();
    let incoming = provider
        .parse_context_usage(&json!({
            "type":"system","subtype":"compact_boundary",
            "compactMetadata":{"preTokens":170000,"postTokens":25000}
        }))
        .unwrap();
    let merged = merge(Some(&previous), incoming, None).unwrap();
    assert_eq!(merged.used_tokens, 25000);
    assert_eq!(merged.window_tokens, 1000000);
    assert_eq!(merged.cost_usd, Some(1.5));
    assert_eq!(merged.source, "claude-jsonl-compaction");
}

#[test]
fn claude_context_feed_is_off_by_default_and_rejects_foreign_session() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;
    let (mux, tab_id) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let config = fixture.service.ext::<crate::config::ConfigState>().clone();
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("opaque".into());
        tab.agent_session_id = Some("own".into());
        tab.session_binding_nonce = Some("nonce".into());
    }
    assert!(!apply(
        &fixture.service,
        &tab_id,
        "own",
        "nonce",
        usage(4, 0)
    ));
    config
        .lock()
        .agents
        .entry("opaque".into())
        .or_default()
        .extra
        .insert("context_feed".into(), toml::Value::Boolean(true));
    assert!(!apply(
        &fixture.service,
        &tab_id,
        "foreign",
        "nonce",
        usage(4, 200000)
    ));
    assert!(apply(
        &fixture.service,
        &tab_id,
        "own",
        "nonce",
        usage(4, 200000)
    ));
    let wire = serde_json::to_value(fixture.service.mux.read().snapshot()).unwrap();
    assert_eq!(wire["tabs"][&tab_id]["context"]["used_tokens"], 4);
    assert!(!update(&fixture.service, &tab_id, "foreign", "nonce", None));
    assert!(update(&fixture.service, &tab_id, "own", "nonce", None));
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context
        .is_none());
}
