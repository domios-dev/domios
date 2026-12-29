use super::*;

#[test]
fn profile_session_choices_are_opaque_and_never_replaced_with_provider_defaults() {
    let mut provider = ModelProvider::new("profile-fixture", &["static-default"]);
    provider.runtime = Some(
        serde_json::from_value(serde_json::json!({
            "runtime":"stdio-jsonrpc", "command":{"binary":"fixture-agent","args":[]},
            "requestMethods":{"initialize":["initialize"]}, "notificationMethods":[],
            "launchProfiles":{"local":{"binary":"fixture-agent","args":[]}}
        }))
        .unwrap(),
    );
    let registry = registry_with(provider);
    let requested = "other:Opaque/Model";
    let selected =
        resolve_agent_model_selection(&registry, Some("profile-fixture"), Some(requested), "other")
            .unwrap();
    assert_eq!(selected.model.as_deref(), Some(requested));
    assert!(
        super::super::spawn_reasoning_effort::validate_agent_reasoning_effort(
            &registry,
            "profile-fixture",
            Some(requested),
            Some("Dynamic/Effort")
        )
        .is_ok()
    );
    for model in [None, Some(requested.to_string())] {
        let resolved = super::super::spawn_model::resolve_fresh_agent_model_with_notice(
            &crate::config::schema::AppConfig::default(),
            &registry,
            "profile-fixture",
            model.clone(),
            None,
        );
        assert_eq!(resolved.model, model);
        assert!(resolved.fallback_notice.is_none());
    }
}

#[test]
fn explicit_qualified_model_is_stripped_and_catalogue_validated() {
    let registry = registry_with(
        ModelProvider::new("qualified-fixture", &["model-a"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative(),
        ),
    );
    let selected = resolve_agent_model_selection(
        &registry,
        Some("qualified-fixture"),
        Some("qualified-fixture:model-a"),
        "qualified-fixture",
    )
    .unwrap();
    assert_eq!(selected.provider_id, "qualified-fixture");
    assert_eq!(selected.model.as_deref(), Some("model-a"));
    let error = resolve_agent_model_selection(
        &registry,
        Some("qualified-fixture"),
        Some("qualified-fixture:missing"),
        "qualified-fixture",
    )
    .unwrap_err();
    assert_eq!(error.requested_model, "missing");
    assert_eq!(error.valid_model_ids, vec!["model-a"]);
}

#[tokio::test]
async fn qualified_provider_mismatch_refuses_all_spawn_routes_before_tab_creation() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    for provider in ["spawn-selected", "spawn-foreign"] {
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(ModelProvider::new(provider, &["model-a"])));
    }
    let before = fixture.service.mux.read().snapshot().tabs.len();
    let params = SpawnAgentParams {
        agent: Some("spawn-selected".into()),
        model: Some("spawn-foreign:model-a".into()),
        ..Default::default()
    };
    for error in [
        fixture
            .service
            .spawn_agent(params.clone(), None)
            .await
            .unwrap_err(),
        fixture
            .service
            .spawn_agent_sync(params.clone())
            .unwrap_err(),
        fixture
            .service
            .spawn_visible_agent_impl(SpawnTabSpec::from_agent_params(params.clone()), None)
            .unwrap_err(),
        fixture
            .service
            .spawn_hidden_agent_impl(SpawnTabSpec::from_agent_params(params))
            .unwrap_err(),
    ] {
        assert!(error.contains("spawn-foreign"), "{error}");
        assert!(error.contains("spawn-selected"), "{error}");
        assert_eq!(fixture.service.mux.read().snapshot().tabs.len(), before);
    }
}

fn registry_with_models(
    entries: &[(&'static str, &[&'static str])],
) -> crate::agent::registry::AgentRegistry {
    let registry = crate::agent::registry::AgentRegistry::new();
    for (provider_id, model_ids) in entries {
        registry.register_provider(Box::new(ModelProvider::new(*provider_id, *model_ids)));
    }
    registry
}

#[test]
fn validate_agent_model_accepts_advertised_id() {
    let provider = ModelProvider::new(
        "authoritative-catalogue",
        &["anthropic/claude-sonnet-4-6", "opencode/big-pickle"],
    )
    .with_model_catalogue(crate::agent::provider::ModelCatalogueCapability::authoritative());
    let registry = registry_with(provider);

    assert!(validate_agent_model(
        &registry,
        "authoritative-catalogue",
        Some("opencode/big-pickle")
    )
    .is_ok());
    assert!(validate_agent_model(
        &registry,
        "authoritative-catalogue",
        Some("anthropic/claude-sonnet-4-6")
    )
    .is_ok());
}

#[test]
fn free_form_provider_keeps_unknown_model_ids() {
    let provider_id = "free-form-no-live-fixture";
    let registry = registry_with(ModelProvider::new(provider_id, &["opencode/big-pickle"]));

    assert!(validate_agent_model(&registry, provider_id, Some("does-not-exist")).is_ok());
    let resolved = resolve_fresh_agent_model_with_notice(
        &crate::config::schema::AppConfig::default(),
        &registry,
        provider_id,
        Some("does-not-exist".into()),
        None,
    );
    assert_eq!(resolved.model.as_deref(), Some("does-not-exist"));
    assert_eq!(resolved.provider_resolved_model, None);
    assert!(resolved.fallback_notice.is_none());
}

#[test]
fn free_form_provider_refuses_unknown_ids_when_live_models_are_published() {
    let provider_id = "live-free-form-fixture";
    let registry = registry_with(ModelProvider::new(provider_id, &[]));
    crate::agent::model_catalog::put_live(
        provider_id,
        vec![crate::agent::provider::ModelInfo {
            id: "opencode/deepseek-v4-flash-free".into(),
            display_name: "OpenCode DeepSeek Flash".into(),
            ..Default::default()
        }],
        None,
    );
    let error = validate_agent_model(&registry, provider_id, Some("sonnet"))
        .expect_err("a live provider model list constrains free-form ids");
    assert!(
        error
            .to_string()
            .contains("opencode/deepseek-v4-flash-free"),
        "{error}"
    );
    assert!(validate_agent_model(
        &registry,
        provider_id,
        Some("opencode/deepseek-v4-flash-free")
    )
    .is_ok());
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn free_form_provider_keeps_declared_model_when_live_snapshot_omits_it() {
    let provider_id = "live-free-form-seed-fixture";
    let registry = registry_with(ModelProvider::new(
        provider_id,
        &["opencode/deepseek-v4-flash-free"],
    ));
    crate::agent::model_catalog::put_live(
        provider_id,
        vec![crate::agent::provider::ModelInfo {
            id: "opencode/big-pickle".into(),
            display_name: "OpenCode Big Pickle".into(),
            ..Default::default()
        }],
        None,
    );

    assert!(validate_agent_model(
        &registry,
        provider_id,
        Some("opencode/deepseek-v4-flash-free")
    )
    .is_ok());
    assert!(validate_agent_model(&registry, provider_id, Some("not-advertised")).is_err());
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn qualified_model_alias_matches_only_unique_catalogue_leaf() {
    let provider_id = "live-qualified-leaf-fixture";
    let registry = registry_with(ModelProvider::new(provider_id, &[]));
    crate::agent::model_catalog::put_live(
        provider_id,
        vec![crate::agent::provider::ModelInfo {
            id: "deepseek-v4-pro".into(),
            display_name: "DeepSeek V4 Pro".into(),
            ..Default::default()
        }],
        None,
    );

    assert!(catalogue_models_match(
        &registry,
        provider_id,
        "deepseek/deepseek-v4-pro",
        "deepseek-v4-pro"
    ));
    crate::agent::model_catalog::unregister(provider_id);

    let provider_id = "live-ambiguous-leaf-fixture";
    let registry = registry_with(ModelProvider::new(provider_id, &[]));
    crate::agent::model_catalog::put_live(
        provider_id,
        vec![
            crate::agent::provider::ModelInfo {
                id: "deepseek-cloud/deepseek-v4-pro".into(),
                display_name: "DeepSeek Cloud V4 Pro".into(),
                ..Default::default()
            },
            crate::agent::provider::ModelInfo {
                id: "deepseek-local/deepseek-v4-pro".into(),
                display_name: "DeepSeek Local V4 Pro".into(),
                ..Default::default()
            },
        ],
        None,
    );

    assert!(!catalogue_models_match(
        &registry,
        provider_id,
        "deepseek/deepseek-v4-pro",
        "deepseek-v4-pro"
    ));
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn spawn_model_validation_refuses_a_foreign_provider_alias() {
    let registry = crate::agent::registry::AgentRegistry::new();
    registry.register_provider(Box::new(ModelProvider::new("claude", &["sonnet", "opus"])));
    registry.register_provider(Box::new(ModelProvider::new("opencode", &[])));

    let error = validate_agent_model(&registry, "opencode", Some("sonnet"))
        .expect_err("Claude alias cannot be passed to a different provider");
    assert!(error.to_string().contains("claude"), "{error}");
    assert!(validate_agent_model(&registry, "claude", Some("sonnet")).is_ok());
}

#[test]
fn claude_alias_never_routes_to_another_provider() {
    let registry = registry_with_models(&[
        ("claude", &["sonnet", "opus"]),
        ("opencode", &["opencode/deepseek-v4-flash-free"]),
    ]);
    let selected = crate::service::spawn::resolve_agent_model_selection(
        &registry,
        None,
        Some("sonnet"),
        "opencode",
    )
    .expect("a unique advertised alias selects its provider");

    assert_eq!(selected.provider_id, "claude");
    assert_eq!(selected.model.as_deref(), Some("sonnet"));
}

#[test]
fn explicit_provider_accepts_a_model_it_shares_with_another_provider() {
    let registry = registry_with_models(&[
        ("provider-x", &["shared-model"]),
        ("provider-y", &["shared-model"]),
    ]);
    let selected = crate::service::spawn::resolve_agent_model_selection(
        &registry,
        Some("provider-x"),
        Some("shared-model"),
        "provider-y",
    )
    .expect("the selected provider advertises the requested id");

    assert_eq!(selected.provider_id, "provider-x");
    assert_eq!(selected.model.as_deref(), Some("shared-model"));
}

#[test]
fn qualified_model_selects_its_provider_and_normalizes_its_id() {
    let registry = registry_with_models(&[("claude", &["opus"]), ("codex", &["gpt-6-luna"])]);
    let selected = crate::service::spawn::resolve_agent_model_selection(
        &registry,
        None,
        Some("codex:gpt-6-luna"),
        "claude",
    )
    .expect("qualified model selects its registered provider");

    assert_eq!(selected.provider_id, "codex");
    assert_eq!(selected.model.as_deref(), Some("gpt-6-luna"));
}

#[test]
fn bare_provider_name_selects_that_providers_default() {
    let registry = registry_with_models(&[
        ("provider-default", &["model-a"]),
        ("provider-requested", &["model-b"]),
    ]);
    for explicit_provider in [None, Some("provider-requested")] {
        let selected = crate::service::spawn::resolve_agent_model_selection(
            &registry,
            explicit_provider,
            Some("provider-requested"),
            "provider-default",
        )
        .expect("provider name selects its own default model");

        assert_eq!(selected.provider_id, "provider-requested");
        assert_eq!(selected.model, None);
    }
}

#[test]
fn ambiguous_bare_model_requires_an_explicit_provider() {
    let registry = registry_with_models(&[
        ("provider-x", &["shared-model"]),
        ("provider-y", &["shared-model"]),
    ]);
    let error = crate::service::spawn::resolve_agent_model_selection(
        &registry,
        None,
        Some("shared-model"),
        "provider-x",
    )
    .expect_err("an ambiguous id must not fall through to the default provider");

    assert_eq!(
        error.ambiguous_providers,
        vec!["provider-x".to_string(), "provider-y".to_string()]
    );
    assert_eq!(error.rpc_data()["type"], "ambiguous_model");
    assert!(error.to_string().contains("ambiguous model id"), "{error}");
    assert!(error.to_string().contains("pass --agent"), "{error}");
}

#[test]
fn spawn_refuses_model_absent_from_free_form_providers_live_list() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        ModelProvider::new("live-spawn-fixture", &[]).with_cli("cmd.exe", "cmd.exe"),
    ));
    crate::agent::model_catalog::put_live(
        "live-spawn-fixture",
        vec![crate::agent::provider::ModelInfo {
            id: "opencode/deepseek-v4-flash-free".into(),
            display_name: "OpenCode DeepSeek Flash".into(),
            ..Default::default()
        }],
        None,
    );
    let before = fixture.service.mux.read().snapshot().tabs.len();
    let params = SpawnAgentParams {
        agent: Some("live-spawn-fixture".into()),
        model: Some("sonnet".into()),
        ..Default::default()
    };
    let error = fixture
        .service
        .spawn_visible_agent_impl(SpawnTabSpec::from_agent_params(params), None)
        .expect_err("spawn must refuse a model missing from the live list");

    assert!(error.contains("opencode/deepseek-v4-flash-free"), "{error}");
    assert_eq!(fixture.service.mux.read().snapshot().tabs.len(), before);
    crate::agent::model_catalog::unregister("live-spawn-fixture");
}

#[test]
fn validate_agent_model_accepts_claude_alias() {
    let registry = crate::agent::registry::AgentRegistry::new();
    registry.register_provider(Box::new(crate::plugin::agent_claude::ClaudeProvider::new()));

    let provider_id = registry.provider_ids().into_iter().next().unwrap();
    for alias in ["opus", "claude-opus-5", "claude-fable-5-1", "opus[1m]"] {
        assert!(
            validate_agent_model(&registry, "claude", Some(alias)).is_ok(),
            "{alias}"
        );
        for resumed in [None, Some("saved-choice-session")] {
            let result = resolve_fresh_agent_model_with_notice(
                &crate::config::schema::AppConfig::default(),
                &registry,
                &provider_id,
                Some(alias.into()),
                resumed,
            );
            assert_eq!(result.model.as_deref(), Some(alias));
            assert!(result.fallback_notice.is_none());
        }
    }
    assert_eq!(
        resolve_fresh_agent_model_with_notice(
            &crate::config::schema::AppConfig::default(),
            &registry,
            "claude",
            Some("opus[1m]".into()),
            None,
        )
        .model
        .as_deref(),
        Some("opus[1m]")
    );
}

#[test]
fn pinned_models_survive_selection_fresh_and_resumed_launch_with_an_alias_present() {
    let provider_id = "exact-pins-with-alias-fixture";
    let pins = ["model-v5-6", "model-v5-6-20261221", "model-v5-6[1m]"];
    let registry = registry_with(
        ModelProvider::new(provider_id, &["family-alias", pins[0], pins[1], pins[2]])
            .with_model_catalogue(
                crate::agent::provider::ModelCatalogueCapability::authoritative(),
            ),
    );
    for requested in pins {
        let selected = resolve_agent_model_selection(
            &registry,
            Some(provider_id),
            Some(requested),
            provider_id,
        )
        .unwrap();
        assert_eq!(selected.model.as_deref(), Some(requested));
        let args = registry
            .with_provider(provider_id, |provider| {
                provider.model_launch_args(requested)
            })
            .unwrap();
        assert_eq!(args, vec!["--model".to_string(), requested.to_string()]);
        for resumed in [None, Some("existing-session")] {
            let resolution = resolve_fresh_agent_model_with_notice(
                &crate::config::schema::AppConfig::default(),
                &registry,
                provider_id,
                Some(requested.into()),
                resumed,
            );
            assert_eq!(resolution.model.as_deref(), Some(requested));
            assert_eq!(
                resolution.provider_resolved_model.as_deref(),
                Some(requested)
            );
            assert!(!crate::service::session_model::session_model_matches(
                &registry,
                provider_id,
                requested,
                "model-v5-5"
            ));
        }
    }
    assert!(validate_agent_model(&registry, provider_id, Some("model-v5-7")).is_err());
    assert!(catalogue_models_match(
        &registry,
        provider_id,
        "family-alias",
        "family-alias"
    ));
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn concrete_claude_model_stays_concrete_when_provider_does_not_offer_alias() {
    let provider_id = "concrete-model-without-alias";
    let registry = registry_with(
        ModelProvider::new(provider_id, &["claude-opus-5"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative(),
        ),
    );

    let resolved = resolve_fresh_agent_model_with_notice(
        &crate::config::schema::AppConfig::default(),
        &registry,
        provider_id,
        Some("claude-opus-5".into()),
        None,
    );

    assert_eq!(resolved.model.as_deref(), Some("claude-opus-5"));
    let launch_args = registry
        .with_provider(provider_id, |provider| {
            provider.model_launch_args(resolved.model.as_deref().expect("resolved model"))
        })
        .expect("fixture provider remains registered");
    assert_eq!(
        launch_args,
        vec!["--model".to_string(), "claude-opus-5".to_string()]
    );
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn restore_with_model_missing_from_authoritative_catalogue_records_notice() {
    let provider_id = "restore-missing-model-fixture";
    let registry = registry_with(
        ModelProvider::new(provider_id, &["provider-default", "other-model"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative(),
        ),
    );

    let resumed = resolve_fresh_agent_model_with_notice(
        &crate::config::schema::AppConfig::default(),
        &registry,
        provider_id,
        Some("removed-model".into()),
        Some("restored-session"),
    );

    assert_eq!(resumed.model.as_deref(), Some("provider-default"));
    assert_eq!(resumed.requested_model.as_deref(), Some("removed-model"));
    let notice = resumed
        .restore_notification
        .as_deref()
        .expect("a removed saved model is notification-worthy");
    assert!(notice.contains("removed-model"), "{notice}");
    assert!(notice.contains("provider-default"), "{notice}");
    let warning = resumed
        .warning
        .expect("a removed saved model must produce a restore notice");
    assert!(warning.contains("removed-model"), "{warning}");
    assert!(warning.contains("provider-default"), "{warning}");
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn restore_with_undiscovered_live_catalogue_posts_no_notification() {
    let provider_id = "restore-undiscovered-live-catalogue-fixture";
    let (mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let registry = registry_with(
        ModelProvider::new(provider_id, &["seed-model"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative_live(),
        ),
    );
    let params = SpawnAgentParams {
        agent: Some(provider_id.into()),
        model: Some("saved-model".into()),
        resume_session_id: Some("restore-session".into()),
        ..Default::default()
    };

    crate::service::orchestrator::build_agent_command_for_service(
        &fixture.service,
        &tab_id,
        provider_id,
        &params,
        None,
        None,
        &registry,
    );

    assert!(fixture.service.notif.lock().list(false).is_empty());
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn restore_with_removed_authoritative_model_posts_notification() {
    let provider_id = "restore-removed-model-notification-fixture";
    let (mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let registry = registry_with(
        ModelProvider::new(provider_id, &["provider-default", "other-model"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative(),
        ),
    );
    let params = SpawnAgentParams {
        agent: Some(provider_id.into()),
        model: Some("removed-model".into()),
        resume_session_id: Some("restore-session".into()),
        ..Default::default()
    };

    crate::service::orchestrator::build_agent_command_for_service(
        &fixture.service,
        &tab_id,
        provider_id,
        &params,
        None,
        None,
        &registry,
    );

    {
        let store = fixture.service.notif.lock();
        let notifications = store.list(false);
        assert!(notifications.is_empty());
    }
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn free_form_provider_preserves_shortened_unknown_ids() {
    let provider_id = "free-form-short-id-fixture";
    let registry = registry_with(ModelProvider::new(
        provider_id,
        &["opencode/big-pickle", "opencode/ring-2.6-1t"],
    ));

    assert!(validate_agent_model(&registry, provider_id, Some("big-pickle")).is_ok());
    assert_eq!(
        resolve_fresh_agent_model(
            &crate::config::schema::AppConfig::default(),
            &registry,
            provider_id,
            Some("big-pickle".into()),
            None
        )
        .as_deref(),
        Some("big-pickle")
    );
}

#[test]
fn unknown_model_on_authoritative_catalogue_is_refused_before_spawn() {
    let provider = ModelProvider::new("codex-like", &["gpt-6-astra", "gpt-6-sol"])
        .with_model_catalogue(crate::agent::provider::ModelCatalogueCapability::authoritative());
    let registry = registry_with(provider);
    let (mut mux, _root) = crate::multiplexer::state::MultiplexerState::new();
    let workspace_id = mux.list_workspaces()[0].id.clone();
    let before = mux.snapshot().tabs.len();

    let validation = validate_agent_model(&registry, "codex-like", Some("gpt-9-bogus"));
    let data = validation
        .as_ref()
        .expect_err("unknown authoritative ids must be refused")
        .rpc_data();
    assert_eq!(data["type"], "invalid_model");
    assert_eq!(data["provider"], "codex-like");
    let valid = data["valid_model_ids"]
        .as_array()
        .expect("valid ids")
        .iter()
        .filter_map(serde_json::Value::as_str)
        .map(str::to_string)
        .collect::<Vec<_>>();
    assert_eq!(valid, ["gpt-6-sol", "gpt-6-astra"]);
    let refused = validation.map_err(|error| error.to_string()).and_then(|_| {
        let clearance = provider_launch_preflight(&registry, "codex-like", false)
            .map_err(|error| error.to_string())?;
        let gate = crate::service::billing::LimitGate::dormant();
        create_cleared_agent_tab(&mut mux, &workspace_id, &clearance, &gate)
            .map_err(|error| error.to_string())
    });
    let error = refused.expect_err("unknown authoritative ids must be refused");
    assert!(error.contains("gpt-9-bogus"), "{error}");
    assert!(error.contains("gpt-6-astra"), "{error}");
    assert!(error.contains("gpt-6-sol"), "{error}");
    assert_eq!(mux.snapshot().tabs.len(), before);
}

#[test]
fn unavailable_authoritative_catalogue_warns_and_preserves_requested_model() {
    let provider = ModelProvider::new("live-catalogue-fixture", &["gpt-6-sol"])
        .with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative_live(),
        );
    let registry = registry_with(provider);
    let requested = "gpt-9-bogus";

    assert!(validate_agent_model(&registry, "live-catalogue-fixture", Some(requested)).is_ok());
    let resolved = resolve_fresh_agent_model_with_notice(
        &crate::config::schema::AppConfig::default(),
        &registry,
        "live-catalogue-fixture",
        Some(requested.into()),
        None,
    );
    assert_eq!(resolved.model.as_deref(), Some(requested));
    let warning = resolved
        .warning
        .expect("unavailable live catalog must be visible");
    assert!(warning.contains("unchanged"), "{warning}");
    assert!(warning.contains("domios agent models"), "{warning}");

    let resumed = resolve_fresh_agent_model_with_notice(
        &crate::config::schema::AppConfig::default(),
        &registry,
        "live-catalogue-fixture",
        Some(requested.into()),
        Some("session-1"),
    );
    assert_eq!(resumed.model.as_deref(), Some(requested));
    assert!(resumed.warning.is_some());
}

#[test]
fn authoritative_live_catalogue_rejects_seed_only_models() {
    let provider_id = "live-authoritative-fixture";
    let provider = ModelProvider::new(provider_id, &["gpt-6-sol", "gpt-6-astra"])
        .with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative_live(),
        );
    let registry = registry_with(provider);
    crate::agent::model_catalog::put_live(
        provider_id,
        vec![crate::agent::provider::ModelInfo {
            default_reasoning_effort: None,
            id: "gpt-6-astra".into(),
            display_name: "GPT-6-Astra".into(),
            ..Default::default()
        }],
        Some("gpt-6-astra".into()),
    );

    let error = validate_agent_model(&registry, provider_id, Some("gpt-6-sol"))
        .expect_err("a static seed is not part of a live authoritative catalogue");
    assert!(
        error.to_string().ends_with("valid model ids: gpt-6-astra"),
        "{error}"
    );
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn authoritative_ids_accept_matching_provider_prefix() {
    let provider_id = "codex-prefix-fixture";
    let registry = registry_with(
        ModelProvider::new(provider_id, &["gpt-6-sol", "gpt-6-astra"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative(),
        ),
    );

    assert!(validate_agent_model(
        &registry,
        provider_id,
        Some("codex-prefix-fixture:gpt-6-sol")
    )
    .is_ok());
    assert_eq!(
        resolve_fresh_agent_model_with_notice(
            &crate::config::schema::AppConfig::default(),
            &registry,
            provider_id,
            Some("codex-prefix-fixture:gpt-6-sol".into()),
            None,
        )
        .model
        .as_deref(),
        Some("gpt-6-sol")
    );
    assert_eq!(
        crate::service::spawn::spawn_model_catalogue::normalize_requested_model(
            "codex",
            "codex:gpt-6-sol"
        ),
        "gpt-6-sol"
    );
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn harness_default_sends_no_model_until_one_is_chosen() {
    for capability in [
        crate::agent::provider::ModelCatalogueCapability::authoritative(),
        crate::agent::provider::ModelCatalogueCapability::authoritative_live(),
    ] {
        let provider_id = "harness-default-fixture";
        let registry = registry_with(
            ModelProvider::new(provider_id, &["declared", "chosen"]).with_model_catalogue(
                crate::agent::provider::ModelCatalogueCapability {
                    harness_default: true,
                    ..capability
                },
            ),
        );
        let resolve = |config: &crate::config::schema::AppConfig, requested: Option<&str>| {
            crate::service::spawn::resolve_personal_chat_model_with_notice(
                config,
                &registry,
                provider_id,
                requested.map(str::to_string),
                None,
            )
        };
        let mut config = crate::config::schema::AppConfig::default();
        let unset = resolve(&config, None);
        assert_eq!(unset.model, None);
        assert_eq!(unset.warning, None);
        assert_eq!(
            resolve(&config, Some("chosen")).model.as_deref(),
            Some("chosen")
        );
        let unwatched =
            resolve_fresh_agent_model_with_notice(&config, &registry, provider_id, None, None);
        assert_eq!(unwatched.model.as_deref(), Some("declared"));

        config
            .agents
            .entry(provider_id.into())
            .or_default()
            .default_model = Some("chosen".into());
        assert_eq!(resolve(&config, None).model.as_deref(), Some("chosen"));
    }
}

#[test]
fn authoritative_live_default_warns_when_provider_default_is_stale() {
    let provider_id = "live-default-fallback-fixture";
    let registry = registry_with(
        ModelProvider::new(provider_id, &["seed-default", "live-default"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative_live(),
        ),
    );
    crate::agent::model_catalog::put_live(
        provider_id,
        vec![crate::agent::provider::ModelInfo {
            default_reasoning_effort: None,
            id: "live-default".into(),
            display_name: "Live Default".into(),
            ..Default::default()
        }],
        Some("live-default".into()),
    );

    assert!(validate_agent_model(&registry, provider_id, None).is_ok());
    let resolution = resolve_fresh_agent_model_with_notice(
        &crate::config::schema::AppConfig::default(),
        &registry,
        provider_id,
        None,
        None,
    );
    assert_eq!(resolution.model.as_deref(), Some("live-default"));
    let warning = resolution.warning.expect("stale defaults must be visible");
    assert!(warning.contains("seed-default"), "{warning}");
    assert!(warning.contains("live-default"), "{warning}");
    crate::agent::model_catalog::unregister(provider_id);
}
#[test]
fn validate_agent_model_passes_through_non_enumerable_provider() {
    let registry = registry_with(ModelProvider::new("dynamic", &[]));

    assert!(validate_agent_model(&registry, "dynamic", Some("anything-goes")).is_ok());
}

#[test]
fn invalid_model_error_ranks_close_ids_deterministically() {
    let ids = [
        "alpha-1", "model-b", "model-a", "model-c", "model-d", "model-e", "zeta",
    ];
    let registry = registry_with(
        ModelProvider::new("full-list-fixture", &ids).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative(),
        ),
    );

    let listed = |requested: &str| {
        validate_agent_model(&registry, "full-list-fixture", Some(requested))
            .expect_err("unknown ids are refused")
            .valid_model_ids
    };

    assert_eq!(
        listed("model-z"),
        ["model-b", "model-a", "model-c", "model-d", "model-e"]
    );
    assert_eq!(
        listed("model-ab"),
        ["model-a", "model-b", "model-c", "model-d", "model-e"]
    );
    assert_eq!(
        listed("qqqqqqqqqqqqqqqq"),
        ["alpha-1", "model-b", "model-a", "model-c", "model-d"]
    );
}

#[test]
fn authoritative_live_provider_refuses_removed_seed_model_before_launch() {
    let provider_id = "required-live-spawn-564";
    let registry = registry_with(
        ModelProvider::new(provider_id, &["router/removed"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative_live(),
        ),
    );
    crate::agent::model_catalog::put_live(
        provider_id,
        vec![crate::agent::provider::ModelInfo {
            id: "router/working".into(),
            display_name: "Working".into(),
            ..Default::default()
        }],
        None,
    );
    let error = validate_agent_model(&registry, provider_id, Some("router/removed"))
        .expect_err("static seeds cannot authorize a removed live model");
    assert_eq!(error.requested_model, "router/removed");
    assert_eq!(error.valid_model_ids, vec!["router/working"]);
    assert!(validate_agent_model(&registry, provider_id, Some("router/working")).is_ok());
    crate::agent::model_catalog::unregister(provider_id);
}

#[test]
fn explicit_dispatch_provider_and_model_override_role_and_task_defaults() {
    let registry = registry_with(
        ModelProvider::new("launch-choice", &["special"]).with_model_catalogue(
            crate::agent::provider::ModelCatalogueCapability::authoritative(),
        ),
    );
    for recommendation in ["other:recommended", "launch-choice:removed", "removed"] {
        let selected = resolve_agent_model_selection_with_default(
            &registry,
            Some("launch-choice"),
            None,
            Some(recommendation),
            "other",
        )
        .unwrap();
        assert_eq!(selected.provider_id, "launch-choice");
        assert_eq!(selected.model, None);
        let selected = resolve_agent_model_selection_with_default(
            &registry,
            Some("launch-choice"),
            Some("special"),
            Some(recommendation),
            "other",
        )
        .unwrap();
        assert_eq!(selected.model.as_deref(), Some("special"));
    }
    let selected = resolve_agent_model_selection_with_default(
        &registry,
        None,
        None,
        Some("launch-choice:special"),
        "other",
    )
    .unwrap();
    assert_eq!(selected.provider_id, "launch-choice");
    assert_eq!(selected.model.as_deref(), Some("special"));
    assert!(resolve_agent_model_selection_with_default(
        &registry,
        Some("launch-choice"),
        Some("unknown"),
        Some("launch-choice:special"),
        "other",
    )
    .is_err());
}
