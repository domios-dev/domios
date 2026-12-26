use super::*;

fn window(name: &str, used: f64, minutes: u64) -> RuntimeRateLimit {
    RuntimeRateLimit {
        window: name.into(),
        used_percent: used,
        resets_at: Some(9000),
        window_minutes: Some(minutes),
    }
}

#[test]
fn all_windows_contribute_to_dispatch_headroom_at_host_receipt_time() {
    let windows = vec![
        window("short", 8.0, 300),
        window("long", 20.0, 10080),
        window("other", 97.0, 60),
    ];
    let sample = rate_sample("fixture", &windows, 1234);
    let dir = tempfile::tempdir().unwrap();
    let store = crate::usage::UsageStore::open(dir.path()).unwrap();
    store.insert_runtime_snapshot(&sample).unwrap();
    let row = store.get_latest("fixture", None).unwrap().unwrap();
    assert_eq!(row.captured_at, 1234);
    assert_eq!(crate::usage::allowance_remaining_pct(&row), 3.0);
    assert_eq!(row.session_resets_at, Some(9000));
    assert!(row.spend_cents.is_none());
}

#[test]
fn empty_rates_report_no_limits_or_tokens() {
    let sample = rate_sample("fixture", &[], 10);
    assert!(!sample.limits_reported);
    assert_eq!(sample.session_pct, None);
    assert_eq!(sample.weekly_pct, None);
}
#[test]
fn ordinary_two_windows_keep_the_existing_session_and_weekly_meaning() {
    let sample = rate_sample(
        "fixture",
        &[window("short", 10.0, 300), window("long", 80.0, 10080)],
        100,
    );
    assert_eq!(sample.session_pct, Some(10.0));
    assert_eq!(sample.weekly_pct, Some(80.0));
}

#[test]
fn a_per_model_week_is_listed_beside_the_account_windows() {
    let sample = rate_sample(
        "fixture",
        &[
            window("primary", 10.0, 300),
            window("secondary", 20.0, 10080),
            window("model:Large", 90.0, 10080),
        ],
        100,
    );
    assert_eq!(sample.session_pct, Some(10.0));
    assert_eq!(sample.weekly_pct, Some(20.0));
    let details = sample.usage_details.unwrap();
    assert_eq!(details["limits"].as_array().unwrap().len(), 1);
    assert_eq!(details["limits"][0]["kind"], "weekly_scoped");
    assert_eq!(details["limits"][0]["percent"], 90.0);
    assert_eq!(details["limits"][0]["resets_at"], 9000);
    let alone = rate_sample("fixture", &[window("model:Large", 90.0, 10080)], 100);
    assert_eq!((alone.session_pct, alone.weekly_pct), (None, None));
}

#[test]
fn secondary_window_never_becomes_the_session_window() {
    let sample = rate_sample("fixture", &[window("secondary", 80.0, 10080)], 100);
    assert_eq!(sample.session_pct, None);
    assert_eq!(sample.session_resets_at_ms, None);
    assert_eq!(sample.weekly_pct, Some(80.0));
    assert_eq!(sample.weekly_resets_at_ms, Some(9000));
}

#[test]
fn token_only_reading_is_visible_without_fabricating_allowance() {
    let reading = UsageProjection {
        tab_id: "own".into(),
        thread_id: Some("thread".into()),
        account_id: None,
        provider: "fixture".into(),
        nonce: "nonce".into(),
        epoch: 1,
        billing_mode: codeterm_usage::contract::BillingMode::Api,
        captured_at: 10,
        token_usage: Some(Reading {
            captured_at: 10,
            value: TokenUsage {
                response_id: None,
                cost_micros: None,
                input_tokens: 12,
                output_tokens: 3,
                cache_read_tokens: Some(4),
                cache_write_tokens: None,
                used_tokens: Some(15),
                window_tokens: Some(100),
                compaction_threshold_tokens: None,
            },
        }),
        rate_limits: None,
        resets: None,
        account_credits: None,
    };
    let wire = enrich_latest(None, "fixture", vec![reading]).unwrap();
    assert_eq!(
        wire["runtime_usage"][0]["token_usage"]["value"]["input_tokens"],
        12
    );
    assert_eq!(wire["runtime_usage"][0]["token_usage"]["captured_at"], 10);
    assert!(wire.get("session_pct").is_none());
    assert_eq!(wire["limits_reported"], false);
    assert!(wire["runtime_usage"][0].get("nonce").is_none());
    assert!(enrich_latest(None, "fixture", vec![]).unwrap().is_null());
}
#[test]
fn runtime_usage_binding_changes_clear_tokens_but_keep_account_limits() {
    let mut readings = HashMap::new();
    let mut context: RuntimeContext = serde_json::from_value(serde_json::json!({
        "epoch":1,"tabId":"own","cwd":"/fixture","hostVersion":"1",
        "bindingNonce":"nonce","settings":{},"providerSettings":{},
        "activeTurns":[],"threadParents":[],"claimedSends":[]
    }))
    .unwrap();
    let first = projection(&mut readings, "fixture", &context, None);
    first.billing_mode = codeterm_usage::contract::BillingMode::Subscription;
    first.rate_limits = Some(Reading {
        captured_at: 10,
        value: vec![window("primary", 20.0, 300)],
    });
    first.resets = Some(codeterm_plugin::agent_runtime::ResetCredits {
        available_count: 3,
        next_expiry: None,
        credits: None,
    });
    first.account_credits = Some(RuntimeAccountCredits::Balance {
        balance: "12.50".into(),
    });
    context.thread_id = Some("thread".into());
    let loaded = projection(&mut readings, "fixture", &context, None);
    assert_eq!(
        loaded.billing_mode,
        codeterm_usage::contract::BillingMode::Subscription
    );
    assert_eq!(
        loaded.rate_limits.as_ref().unwrap().value[0].used_percent,
        20.0
    );
    assert_eq!(loaded.resets.as_ref().unwrap().available_count, 3);
    assert_eq!(
        loaded.account_credits,
        Some(RuntimeAccountCredits::Balance {
            balance: "12.50".into()
        })
    );
    let other_account = projection(&mut readings, "fixture", &context, Some("work"));
    assert_eq!(other_account.account_id.as_deref(), Some("work"));
    assert!(other_account.rate_limits.is_none());
    assert!(other_account.resets.is_none());
    assert!(other_account.account_credits.is_none());
    context.binding_nonce = "new".into();
    let rebound = projection(&mut readings, "fixture", &context, None);
    assert_eq!(
        rebound.billing_mode,
        codeterm_usage::contract::BillingMode::Unknown
    );
    assert!(rebound.resets.is_none());
    assert!(rebound.account_credits.is_none());
    assert!(rebound.rate_limits.is_none());
    assert!(rebound.token_usage.is_none());
}

#[test]
fn partial_confirmation_preserves_other_runtime_controls() {
    let prior = RuntimeSettings {
        model: Some("old".into()),
        effort: Some("high".into()),
        mode: Some("mode".into()),
        ..Default::default()
    };
    assert_eq!(
        merge_settings(
            &prior,
            RuntimeSettings {
                model: Some("new".into()),
                ..Default::default()
            }
        ),
        RuntimeSettings {
            model: Some("new".into()),
            ..prior
        }
    );
}

#[test]
fn the_words_of_a_retired_model_stay_until_others_arrive() {
    let info = |id: &str| reported(serde_json::json!({"modelInfo":{"id":id,"displayName":id}}));
    let kept = merge_settings(&info("old"), RuntimeSettings::default());
    assert_eq!(kept.model_info.unwrap().id, "old");
    let replaced = merge_settings(&info("old"), info("new"));
    assert_eq!(replaced.model_info.unwrap().id, "new");
}

fn mode_option(current: &str) -> serde_json::Value {
    serde_json::json!({
        "id": "opaque-mode",
        "name": "Mode",
        "category": "mode",
        "currentValue": current,
        "options": [{"value": "a", "name": "A"}, {"value": "b", "name": "B"}],
    })
}

fn reported(value: serde_json::Value) -> RuntimeSettings {
    serde_json::from_value(value).unwrap()
}

fn both_modes(settings: &RuntimeSettings) -> (Option<&str>, Option<&str>) {
    (settings.mode.as_deref(), settings.effective_mode())
}

#[test]
fn a_mode_option_change_moves_the_session_mode_with_it() {
    let prior = reported(serde_json::json!({"mode": "a", "configOptions": [mode_option("a")]}));
    let merged = merge_settings(
        &prior,
        reported(serde_json::json!({"configOptions": [mode_option("b")]})),
    );
    assert_eq!(both_modes(&merged), (Some("b"), Some("b")));
}

#[test]
fn a_session_mode_report_moves_the_mode_option_with_it() {
    let prior = reported(serde_json::json!({"mode": "a", "configOptions": [mode_option("a")]}));
    let merged = merge_settings(&prior, reported(serde_json::json!({"mode": "b"})));
    assert_eq!(both_modes(&merged), (Some("b"), Some("b")));
}

#[test]
fn a_report_carrying_both_settles_on_the_option() {
    let merged = merge_settings(
        &RuntimeSettings::default(),
        reported(serde_json::json!({"mode": "a", "configOptions": [mode_option("b")]})),
    );
    assert_eq!(both_modes(&merged), (Some("b"), Some("b")));
}

#[test]
fn a_session_mode_the_option_cannot_express_stands_and_the_option_reads_it() {
    let merged = merge_settings(
        &RuntimeSettings::default(),
        reported(serde_json::json!({"mode": "c", "configOptions": [mode_option("a")]})),
    );
    assert_eq!(both_modes(&merged), (Some("c"), Some("c")));
}

#[test]
fn a_session_without_a_mode_option_keeps_its_session_mode() {
    let merged = merge_settings(
        &RuntimeSettings::default(),
        reported(serde_json::json!({"mode": "a", "configOptions": []})),
    );
    assert_eq!(both_modes(&merged), (Some("a"), Some("a")));
}

fn declare_usage(svc: &ServiceContext, provider: &str, enabled: bool) {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    let manifest=PluginManifest::from_json_str(&serde_json::json!({
        "id":provider,"version":"1.0.0","displayName":"Fixture",
        "capabilities":{"agentProvider":true,"chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},"agentRuntime":{"runtime":"stdio-jsonrpc","usage":enabled,
            "command":{"binary":"fixture-cli","args":[]},"requestMethods":{"initialize":["initialize"]},"notificationMethods":[]}},
        "permissions":{"subprocess":{"allow":["fixture-cli"]}}
    }).to_string()).unwrap();
    svc.agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            std::sync::Arc::new(
                PluginVm::from_source(provider, "module.exports={}".into()).unwrap(),
            ),
        )));
}

#[test]
fn runtime_and_stored_views_keep_resets_after_partial_and_credit_only_events() {
    let (fixture, tab, _peer, _cleanup) = super::super::engine::test_support::runtime_fixture();
    let session = super::super::engine::for_tab(&tab).unwrap();
    *session.account.lock() = "usage-account".into();
    declare_usage(&fixture.service, &session.provider, true);
    let at = chrono::Utc::now().timestamp_millis() as u64;
    let mut primary = window("primary", 20.0, 300);
    primary.resets_at = Some(at + 3_600_000);
    let mut secondary = window("secondary", 40.0, 10080);
    secondary.resets_at = Some(at + 86_400_000);
    crate::async_runtime::block_on(async {
        for (offset, windows) in [
            (0, vec![primary.clone(), secondary.clone()]),
            (
                1,
                vec![RuntimeRateLimit {
                    resets_at: None,
                    ..primary.clone()
                }],
            ),
            (2, vec![]),
        ] {
            rate_limits(
                &fixture.service,
                &session,
                windows,
                Some(codeterm_plugin::agent_runtime::RuntimeQuotaSource::Turn),
                None,
                None,
                at + offset,
            )
            .await
            .unwrap();
        }
    });
    let stored = fixture
        .service
        .usage_store
        .get_latest_with_stale_reason(&session.provider, Some("usage-account"))
        .unwrap()
        .unwrap();
    assert_eq!(
        stored.session_resets_at,
        primary.resets_at.map(|at| at as i64)
    );
    assert_eq!(
        stored.weekly_resets_at,
        secondary.resets_at.map(|at| at as i64)
    );
    assert!(fixture
        .service
        .usage_store
        .get_latest(&session.provider, None)
        .unwrap()
        .is_none());
    let history = fixture
        .service
        .usage_store
        .get_history(&session.provider, at as i64, 10, Some("usage-account"))
        .unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].session_pct, Some(20.0));
    assert_eq!(history[0].weekly_pct, None);
    assert_eq!(history[1].weekly_pct, Some(40.0));
    let readings = USAGE.lock();
    assert_eq!(readings[&tab].account_id.as_deref(), Some("usage-account"));
    let runtime = readings[&tab].rate_limits.as_ref().unwrap();
    assert_eq!(runtime.value.len(), 2);
    assert_eq!(runtime.value[0].resets_at, primary.resets_at);
    assert_eq!(runtime.value[1].resets_at, secondary.resets_at);
}

#[test]
fn context_reports_and_token_usage_project_only_observed_fill_and_cost() {
    use super::super::{engine, subscriber};
    use codeterm_plugin::agent_runtime::AgentRuntimeEvent;
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    declare_usage(&fixture.service, &session.provider, true);
    let epoch = session.context.lock().epoch;
    let report = |used, window, cost| AgentRuntimeEvent::Context {
        thread_id: "own-thread".into(),
        used_tokens: used,
        window_tokens: window,
        compaction_threshold_tokens: None,
        cost_micros: cost,
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![report(25, 100, Some(1_250_000))],
        10,
    ))
    .unwrap();
    let wire = serde_json::to_value(fixture.service.mux.read().snapshot()).unwrap();
    assert_eq!(
        wire["tabs"][&tab]["context"],
        serde_json::json!({
            "used_tokens":25,"window_tokens":100,"cost_usd":1.25,"source":"agent-runtime"
        })
    );
    assert!(
        USAGE
            .lock()
            .get(&tab)
            .and_then(|reading| reading.token_usage.as_ref())
            .is_none(),
        "A context report must not create token counters"
    );
    crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![report(4, 200, None)],
        11,
    ))
    .unwrap();
    let current = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .context
        .clone()
        .unwrap();
    assert_eq!(current.used_tokens, 4);
    assert_eq!(current.window_tokens, 200);
    assert_eq!(current.cost_usd, None);
    let mut token_usage = TokenUsage {
        response_id: None,
        input_tokens: 1000,
        output_tokens: 2000,
        cost_micros: Some(500_000),
        cache_read_tokens: None,
        cache_write_tokens: None,
        used_tokens: Some(6),
        window_tokens: Some(300),
        compaction_threshold_tokens: Some(250),
    };
    usage(&fixture.service, &session, token_usage.clone(), 12);
    let current = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .context
        .clone()
        .unwrap();
    assert_eq!(current.used_tokens, 6);
    assert_eq!(current.window_tokens, 300);
    assert_eq!(current.compaction_threshold_tokens, Some(250));
    assert_eq!(current.cost_usd, Some(0.5));
    token_usage.used_tokens = None;
    token_usage.window_tokens = None;
    usage(&fixture.service, &session, token_usage.clone(), 13);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .context
            .as_ref(),
        Some(&current)
    );
    token_usage.used_tokens = Some(999);
    usage(&fixture.service, &session, token_usage, 14);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .context
            .as_ref(),
        Some(&current)
    );
    let _ = crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::Context {
            thread_id: "foreign-thread".into(),
            used_tokens: 99,
            window_tokens: 100,
            compaction_threshold_tokens: None,
            cost_micros: None,
        }],
        15,
    ));
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .context
            .as_ref(),
        Some(&current)
    );
    crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![report(0, 300, Some(0))],
        16,
    ))
    .unwrap();
    let current = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .context
        .clone()
        .unwrap();
    assert_eq!(current.used_tokens, 0);
    assert_eq!(current.cost_usd, Some(0.0));
}

#[test]
fn runtime_context_requires_declared_usage_and_exact_current_binding() {
    use super::super::engine;
    use crate::multiplexer::types::{Tab, TabBacking};
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    declare_usage(&fixture.service, &session.provider, false);
    context(&fixture.service, &session, 5, 100, None, None);
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .context
        .is_none());
    declare_usage(&fixture.service, &session.provider, true);
    context(&fixture.service, &session, 5, 100, None, None);
    let original = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
    assert_eq!(original.context.as_ref().unwrap().used_tokens, 5);
    for changed in [
        Tab {
            agent_session_id: Some("foreign-session".into()),
            ..original.clone()
        },
        Tab {
            session_binding_nonce: Some("foreign-nonce".into()),
            ..original.clone()
        },
        Tab {
            reported_session_binding_nonce: Some("foreign-nonce".into()),
            ..original.clone()
        },
        Tab {
            cwd: Some("foreign-cwd".into()),
            ..original.clone()
        },
        Tab {
            agent_type: Some("foreign-provider".into()),
            ..original.clone()
        },
        Tab {
            backing: TabBacking::ChatBackend {
                plugin_id: session.provider.clone(),
                session_id: "foreign-session".into(),
            },
            ..original.clone()
        },
    ] {
        *fixture.service.mux.write().get_tab_mut(&tab).unwrap() = changed;
        context(&fixture.service, &session, 50, 100, None, Some(1_000_000));
        assert_eq!(
            fixture.service.mux.read().get_tab(&tab).unwrap().context,
            original.context
        );
    }
    *fixture.service.mux.write().get_tab_mut(&tab).unwrap() = original.clone();
    context(&fixture.service, &session, 10_000_001, 100, None, None);
    context(&fixture.service, &session, 5, 10_000_001, None, None);
    context(&fixture.service, &session, 5, 100, None, Some(u64::MAX));
    assert_eq!(
        fixture.service.mux.read().get_tab(&tab).unwrap().context,
        original.context
    );
}

#[test]
fn runtime_turn_usage_accumulates_distinct_responses_and_resets_on_thread_change() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

    let (fixture, tab, _peer, _cleanup) = super::super::engine::test_support::runtime_fixture();
    let session = super::super::engine::for_tab(&tab).unwrap();
    let manifest = PluginManifest::from_json_str(
        &serde_json::json!({
            "id": session.provider,
            "version": "1.0.0",
            "displayName": "Fixture",
            "capabilities": {
                "agentProvider": true,
                "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": true },
                "agentRuntime": {
                    "runtime": "stdio-jsonrpc",
                    "usage": true,
                    "command": { "binary": "fixture-cli", "args": [] },
                    "requestMethods": { "initialize": ["initialize"] },
                    "notificationMethods": []
                }
            },
            "permissions": { "subprocess": { "allow": ["fixture-cli"] } }
        })
        .to_string(),
    )
    .unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            std::sync::Arc::new(
                PluginVm::from_source(
                    &session.provider,
                    "module.exports = { usageAccounting() { return 'runtime_turn'; } };".into(),
                )
                .unwrap(),
            ),
        )));

    usage(
        &fixture.service,
        &session,
        TokenUsage {
            response_id: Some("turn-1".into()),
            cost_micros: Some(1_500),
            input_tokens: 1_000,
            output_tokens: 200,
            cache_read_tokens: Some(400),
            cache_write_tokens: Some(100),
            used_tokens: Some(1_000),
            window_tokens: Some(100_000),
            compaction_threshold_tokens: Some(80_000),
        },
        10,
    );
    usage(
        &fixture.service,
        &session,
        TokenUsage {
            response_id: Some("turn-1".into()),
            cost_micros: Some(2_000),
            input_tokens: 1_000,
            output_tokens: 250,
            cache_read_tokens: Some(400),
            cache_write_tokens: Some(100),
            used_tokens: Some(1_000),
            window_tokens: Some(100_000),
            compaction_threshold_tokens: Some(80_000),
        },
        11,
    );
    usage(
        &fixture.service,
        &session,
        TokenUsage {
            response_id: Some("turn-2".into()),
            cost_micros: Some(4_000),
            input_tokens: 3_000,
            output_tokens: 500,
            cache_read_tokens: Some(1_200),
            cache_write_tokens: None,
            used_tokens: Some(3_000),
            window_tokens: Some(100_000),
            compaction_threshold_tokens: Some(80_000),
        },
        12,
    );
    let accumulated = USAGE.lock()[&tab]
        .token_usage
        .as_ref()
        .unwrap()
        .value
        .clone();
    assert_eq!(accumulated.input_tokens, 4_000);
    assert_eq!(accumulated.output_tokens, 750);
    assert_eq!(accumulated.cache_read_tokens, Some(1_600));
    assert_eq!(accumulated.cache_write_tokens, Some(100));
    assert_eq!(accumulated.cost_micros, Some(6_000));
    let tab_context = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .context
        .clone()
        .unwrap();
    assert_eq!(tab_context.used_tokens, 3_000);
    assert_eq!(tab_context.cost_usd, Some(0.006));

    // A zero-cost local command turn without context occupancy must not overwrite session cost.
    usage(
        &fixture.service,
        &session,
        TokenUsage {
            response_id: Some("turn-cost-cmd".into()),
            cost_micros: Some(0),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: Some(0),
            cache_write_tokens: Some(0),
            used_tokens: None,
            window_tokens: None,
            compaction_threshold_tokens: None,
        },
        12,
    );
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .context
            .as_ref()
            .unwrap()
            .cost_usd,
        Some(0.006)
    );

    session.context.lock().thread_id = Some("next-thread".into());
    usage(
        &fixture.service,
        &session,
        TokenUsage {
            response_id: Some("turn-3".into()),
            cost_micros: None,
            input_tokens: 500,
            output_tokens: 50,
            cache_read_tokens: None,
            cache_write_tokens: None,
            used_tokens: None,
            window_tokens: None,
            compaction_threshold_tokens: None,
        },
        13,
    );
    let reset = USAGE.lock()[&tab]
        .token_usage
        .as_ref()
        .unwrap()
        .value
        .clone();
    assert_eq!(reset.input_tokens, 500);
    assert_eq!(reset.output_tokens, 50);
    assert_eq!(reset.cache_read_tokens, None);
    assert_eq!(reset.cache_write_tokens, None);
    assert_eq!(reset.cost_micros, None);
}

#[test]
fn compaction_threshold_carries_only_for_omitted_or_identical_positive_window() {
    let base = TokenUsage {
        response_id: Some("turn-1".into()),
        cost_micros: None,
        input_tokens: 100,
        output_tokens: 10,
        cache_read_tokens: None,
        cache_write_tokens: None,
        used_tokens: Some(100),
        window_tokens: Some(200_000),
        compaction_threshold_tokens: Some(180_000),
    };
    let same_window = TokenUsage {
        response_id: Some("turn-2".into()),
        window_tokens: Some(200_000),
        compaction_threshold_tokens: None,
        ..base.clone()
    };
    let omitted_window = TokenUsage {
        response_id: Some("turn-2".into()),
        window_tokens: None,
        compaction_threshold_tokens: None,
        ..base.clone()
    };
    let unknown_window = TokenUsage {
        response_id: Some("turn-2".into()),
        window_tokens: Some(0),
        compaction_threshold_tokens: None,
        ..base.clone()
    };
    let different_window = TokenUsage {
        response_id: Some("turn-2".into()),
        window_tokens: Some(128_000),
        compaction_threshold_tokens: None,
        ..base.clone()
    };
    for combine in [max_token_usage, sum_token_usage] {
        assert_eq!(
            combine(&base, &same_window).compaction_threshold_tokens,
            Some(180_000)
        );
        assert_eq!(
            combine(&base, &omitted_window).compaction_threshold_tokens,
            Some(180_000)
        );
        assert_eq!(
            combine(&base, &unknown_window).compaction_threshold_tokens,
            None
        );
        assert_eq!(
            combine(&base, &different_window).compaction_threshold_tokens,
            None
        );
    }
}

#[test]
fn merge_settings_clears_chosen_flags_so_later_fallback_cannot_persist() {
    let prior = RuntimeSettings {
        model: Some("model-initial".into()),
        effort: Some("low".into()),
        ..Default::default()
    };
    let merged = merge_settings(
        &prior,
        RuntimeSettings {
            model: Some("model-chosen".into()),
            effort: Some("high".into()),
            chosen_model: Some(true),
            chosen_effort: Some(true),
            ..Default::default()
        },
    );
    assert_eq!(merged.model.as_deref(), Some("model-chosen"));
    assert_eq!(merged.effort.as_deref(), Some("high"));
    assert_eq!(merged.chosen_model, None);
    assert_eq!(merged.chosen_effort, None);
}

#[test]
fn controls_persists_chosen_in_session_model_and_keeps_fallback_display_only() {
    let (fixture, tab, _peer, _cleanup) = super::super::engine::test_support::runtime_fixture();
    let session = super::super::engine::for_tab(&tab).unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.reported_session_binding_nonce = target.session_binding_nonce.clone();
        target.agent_requested_model = Some("model-initial".into());
        target.restorable_launch.requested_model = Some("model-initial".into());
        target.restorable_launch.model = Some("model-initial".into());
        target.agent_runtime_config =
            Some(serde_json::json!({"model": "model-initial", "effort": "low"}));
    }

    controls(
        &fixture.service,
        &session,
        RuntimeSettings {
            model: Some("model-chosen".into()),
            chosen_model: Some(true),
            ..Default::default()
        },
    );
    {
        let settings = session.context.lock().settings.clone();
        assert_eq!(settings.model.as_deref(), Some("model-chosen"));
        assert_eq!(settings.chosen_model, None);
        let mux = fixture.service.mux.read();
        let target = mux.get_tab(&tab).unwrap();
        assert_eq!(target.agent_session_model.as_deref(), Some("model-chosen"));
        assert_eq!(
            target.agent_requested_model.as_deref(),
            Some("model-chosen")
        );
        assert_eq!(
            target.restorable_launch.model.as_deref(),
            Some("model-chosen")
        );
        assert_eq!(
            target.agent_runtime_config.as_ref().unwrap()["model"],
            "model-chosen"
        );
    }

    controls(
        &fixture.service,
        &session,
        RuntimeSettings {
            model: Some("model-fallback".into()),
            ..Default::default()
        },
    );
    let mux = fixture.service.mux.read();
    let target = mux.get_tab(&tab).unwrap();
    assert_eq!(
        target.agent_session_model.as_deref(),
        Some("model-fallback")
    );
    assert_eq!(
        target.agent_requested_model.as_deref(),
        Some("model-chosen")
    );
    assert_eq!(
        target.restorable_launch.model.as_deref(),
        Some("model-chosen")
    );
    assert_eq!(
        target.agent_runtime_config.as_ref().unwrap()["model"],
        "model-chosen"
    );
}

#[test]
fn rate_sample_classifies_by_window_minutes_and_keeps_claude_and_acp_shapes() {
    let only_primary_weekly = rate_sample("codex", &[window("primary", 10.0, 10_080)], 100);
    assert_eq!(only_primary_weekly.session_pct, None);
    assert_eq!(only_primary_weekly.session_resets_at_ms, None);
    assert_eq!(only_primary_weekly.weekly_pct, Some(10.0));
    assert_eq!(only_primary_weekly.weekly_resets_at_ms, Some(9000));

    let mut short = window("primary", 18.0, 300);
    short.resets_at = Some(1500);
    let mut long = window("secondary", 42.0, 10_080);
    long.resets_at = Some(9000);
    let normal = rate_sample("codex", &[short.clone(), long.clone()], 100);
    assert_eq!(normal.session_pct, Some(18.0));
    assert_eq!(normal.session_resets_at_ms, Some(1500));
    assert_eq!(normal.weekly_pct, Some(42.0));
    assert_eq!(normal.weekly_resets_at_ms, Some(9000));

    let swapped = rate_sample(
        "codex",
        &[
            RuntimeRateLimit {
                window: "primary".into(),
                ..long.clone()
            },
            RuntimeRateLimit {
                window: "secondary".into(),
                ..short.clone()
            },
        ],
        100,
    );
    assert_eq!(swapped.session_pct, Some(18.0));
    assert_eq!(swapped.session_resets_at_ms, Some(1500));
    assert_eq!(swapped.weekly_pct, Some(42.0));
    assert_eq!(swapped.weekly_resets_at_ms, Some(9000));

    let day_boundary = rate_sample(
        "codex",
        &[window("primary", 33.0, 1439), window("secondary", 66.0, 1440)],
        100,
    );
    assert_eq!(day_boundary.session_pct, Some(33.0));
    assert_eq!(day_boundary.weekly_pct, Some(66.0));

    let no_length = rate_sample(
        "codex",
        &[
            RuntimeRateLimit {
                window: "primary".into(),
                used_percent: 15.0,
                resets_at: Some(1200),
                window_minutes: None,
            },
            RuntimeRateLimit {
                window: "secondary".into(),
                used_percent: 55.0,
                resets_at: Some(8000),
                window_minutes: None,
            },
        ],
        100,
    );
    assert_eq!(no_length.session_pct, Some(15.0));
    assert_eq!(no_length.weekly_pct, Some(55.0));

    let claude_plan = rate_sample(
        "claude",
        &[
            window("primary", 22.0, 300),
            window("secondary", 48.0, 10_080),
            window("model:Opus", 70.0, 10_080),
            window("model:Sonnet", 12.0, 10_080),
        ],
        100,
    );
    assert_eq!(claude_plan.session_pct, Some(22.0));
    assert_eq!(claude_plan.weekly_pct, Some(48.0));
    assert_eq!(
        claude_plan.usage_details.unwrap()["limits"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let claude_turn_session = rate_sample("claude", &[window("primary", 24.0, 300)], 101);
    assert_eq!(claude_turn_session.session_pct, Some(24.0));
    assert_eq!(claude_turn_session.weekly_pct, None);
    let claude_turn_weekly = rate_sample("claude", &[window("secondary", 50.0, 10_080)], 102);
    assert_eq!(claude_turn_weekly.session_pct, None);
    assert_eq!(claude_turn_weekly.weekly_pct, Some(50.0));

    let acp_single = rate_sample(
        "acp",
        &[RuntimeRateLimit {
            window: "daily-quota".into(),
            used_percent: 31.0,
            resets_at: Some(4000),
            window_minutes: None,
        }],
        100,
    );
    assert_eq!(acp_single.session_pct, Some(31.0));
    assert_eq!(acp_single.weekly_pct, None);
    let acp_pair = rate_sample(
        "acp",
        &[
            RuntimeRateLimit {
                window: "5h-limit".into(),
                used_percent: 12.0,
                resets_at: Some(4000),
                window_minutes: None,
            },
            RuntimeRateLimit {
                window: "7d-limit".into(),
                used_percent: 44.0,
                resets_at: Some(9000),
                window_minutes: None,
            },
        ],
        100,
    );
    assert_eq!(acp_pair.session_pct, Some(12.0));
    assert_eq!(acp_pair.weekly_pct, Some(44.0));
}

#[test]
fn runtime_weekly_only_reading_clears_previous_session_in_store_and_memory() {
    let (fixture, tab, _peer, _cleanup) = super::super::engine::test_support::runtime_fixture();
    let session = super::super::engine::for_tab(&tab).unwrap();
    *session.account.lock() = "codex-account".into();
    declare_usage(&fixture.service, &session.provider, true);
    let at = chrono::Utc::now().timestamp_millis() as u64;
    let mut short = window("primary", 25.0, 300);
    short.resets_at = Some(at + 3_600_000);
    let mut long = window("secondary", 10.0, 10_080);
    long.resets_at = Some(at + 86_400_000);
    let mut primary_weekly = window("primary", 12.0, 10_080);
    primary_weekly.resets_at = Some(at + 86_400_000);
    let mut side = window("model:Spark", 55.0, 10_080);
    side.resets_at = Some(at + 86_400_000);

    crate::async_runtime::block_on(async {
        rate_limits(
            &fixture.service,
            &session,
            vec![short.clone(), long.clone()],
            None,
            None,
            None,
            at,
        )
        .await
        .unwrap();
        rate_limits(
            &fixture.service,
            &session,
            vec![primary_weekly.clone()],
            None,
            None,
            None,
            at + 1,
        )
        .await
        .unwrap();
    });

    let stored = fixture
        .service
        .usage_store
        .get_latest_with_stale_reason(&session.provider, Some("codex-account"))
        .unwrap()
        .unwrap();
    assert_eq!(stored.session_pct, None);
    assert_eq!(stored.session_resets_at, None);
    assert_eq!(stored.weekly_pct, Some(12.0));
    assert_eq!(
        stored.weekly_resets_at,
        primary_weekly.resets_at.map(|ts| ts as i64)
    );
    {
        let readings = USAGE.lock();
        let runtime = readings[&tab].rate_limits.as_ref().unwrap();
        assert_eq!(runtime.value.len(), 1);
        assert_eq!(runtime.value[0].window, "primary");
        assert_eq!(runtime.value[0].window_minutes, Some(10_080));
    }

    crate::async_runtime::block_on(async {
        for (offset, windows) in [(2, vec![]), (3, vec![side])] {
            rate_limits(
                &fixture.service,
                &session,
                windows,
                None,
                None,
                None,
                at + offset,
            )
            .await
            .unwrap();
        }
    });
    let after_no_account_limits = fixture
        .service
        .usage_store
        .get_latest_with_stale_reason(&session.provider, Some("codex-account"))
        .unwrap()
        .unwrap();
    assert_eq!(after_no_account_limits.session_pct, None);
    assert_eq!(after_no_account_limits.weekly_pct, Some(12.0));

    let mut returned_short = window("primary", 6.0, 300);
    returned_short.resets_at = Some(at + 7_200_000);
    let mut returned_long = window("secondary", 13.0, 10_080);
    returned_long.resets_at = Some(at + 86_400_000);
    crate::async_runtime::block_on(async {
        rate_limits(
            &fixture.service,
            &session,
            vec![returned_short, returned_long],
            None,
            None,
            None,
            at + 4,
        )
        .await
        .unwrap();
    });
    let restored = fixture
        .service
        .usage_store
        .get_latest_with_stale_reason(&session.provider, Some("codex-account"))
        .unwrap()
        .unwrap();
    assert_eq!(restored.session_pct, Some(6.0));
    assert_eq!(restored.weekly_pct, Some(13.0));
}
