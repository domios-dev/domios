use super::*;

#[test]
fn runtime_confirmation_projects_all_controls_without_changing_requested_identity() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_session_id = Some("thread".into());
    tab.session_binding_nonce = Some("nonce".into());
    tab.reported_session_binding_nonce = Some("nonce".into());
    tab.agent_requested_model = Some("requested".into());
    let settings = codeterm_plugin::agent_runtime::RuntimeSettings {
        model: Some("actual".into()),
        effort: Some("high".into()),
        mode: Some("approval-mode".into()),
        ..Default::default()
    };
    apply_runtime_controls(tab, "thread", &settings);
    assert_eq!(tab.agent_session_model.as_deref(), Some("actual"));
    assert_eq!(tab.agent_provider_resolved_model.as_deref(), Some("actual"));
    assert_eq!(tab.agent_requested_model.as_deref(), Some("requested"));
    assert_eq!(
        tab.reasoning_effort_identity.actual.as_deref(),
        Some("high")
    );
    assert_eq!(
        tab.structured_runtime_mode.as_deref(),
        Some("approval-mode")
    );
    assert_eq!(
        tab.agent_session_model_identity
            .as_ref()
            .unwrap()
            .session_binding_nonce,
        "nonce"
    );
}

#[test]
fn fast_tier_projection_requires_confirmation_and_retains_own_binding() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.session_binding_nonce = Some("nonce".into());
    tab.agent_runtime_config = Some(serde_json::json!({"serviceTier":{"id":"priority"}}));
    apply_runtime_controls(tab, "thread", &Default::default());
    assert!(tab
        .agent_runtime_config
        .as_ref()
        .unwrap()
        .get("confirmedServiceTier")
        .is_none());
    for id in [None, Some("priority"), Some("ultrafast")] {
        apply_runtime_controls(
            tab,
            "thread",
            &codeterm_plugin::agent_runtime::RuntimeSettings {
                service_tier: Some(
                    codeterm_plugin::agent_runtime::RuntimeServiceTierSelection {
                        id: id.map(str::to_owned),
                    },
                ),
                ..Default::default()
            },
        );
        assert_eq!(
            tab.agent_runtime_config.as_ref().unwrap()["confirmedServiceTier"],
            serde_json::json!({"selection":{"id":id},"sessionId":"thread","bindingNonce":"nonce"})
        );
    }
}

#[test]
fn a_restart_follows_the_live_mode_only_out_of_planning() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    for (saved, live, restored) in [
        ("plan", "auto-accept-edits", "auto-accept-edits"),
        ("plan", "plan", "plan"),
        ("full-access", "plan", "full-access"),
    ] {
        tab.restorable_launch.structured_runtime_mode = Some(saved.into());
        tab.agent_runtime_config = Some(serde_json::json!({"mode": saved}));
        apply_runtime_controls(
            tab,
            "thread",
            &codeterm_plugin::agent_runtime::RuntimeSettings {
                mode: Some(live.into()),
                ..Default::default()
            },
        );
        assert_eq!(tab.structured_runtime_mode.as_deref(), Some(live));
        assert_eq!(
            tab.restorable_launch.structured_runtime_mode.as_deref(),
            Some(restored)
        );
        assert_eq!(tab.agent_runtime_config.as_ref().unwrap()["mode"], restored);
    }
}

#[test]
fn the_mode_before_planning_is_kept_until_planning_ends() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    for (live, before, kept) in [
        ("plan", Some("full-access"), Some("full-access")),
        ("plan", None, Some("full-access")),
        ("auto-accept-edits", None, None),
    ] {
        apply_runtime_controls(
            tab,
            "thread",
            &codeterm_plugin::agent_runtime::RuntimeSettings {
                mode: Some(live.into()),
                plan_return_mode: before.map(str::to_owned),
                ..Default::default()
            },
        );
        let config = tab
            .agent_runtime_config
            .clone()
            .unwrap_or(serde_json::Value::Null);
        let saved = crate::service::agent_runtime::model::settings_from_config(&config);
        assert_eq!(saved.plan_return_mode.as_deref(), kept);
    }
}

#[test]
fn declared_session_modes_never_become_persisted_host_runtime_modes() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    apply_runtime_controls(
        tab,
        "thread",
        &codeterm_plugin::agent_runtime::RuntimeSettings {
            mode: Some("session-mode".into()),
            modes: Some(Vec::new()),
            ..Default::default()
        },
    );
    assert!(tab.structured_runtime_mode.is_none());
}

#[test]
fn chosen_in_session_model_and_effort_persist_launch_config_and_clear_fallback() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_session_id = Some("thread".into());
    tab.session_binding_nonce = Some("nonce".into());
    tab.reported_session_binding_nonce = Some("nonce".into());
    tab.agent_requested_model = Some("model-initial".into());
    tab.restorable_launch.requested_model = Some("model-initial".into());
    tab.restorable_launch.model = Some("model-initial".into());
    tab.agent_runtime_config = Some(serde_json::json!({"model": "model-initial", "effort": "low"}));
    tab.model_fallback = Some(crate::multiplexer::types::ModelFallbackNotice {
        planned_model: Some("model-initial".into()),
        requested_model: "model-initial".into(),
        provider_resolved_model: "other".into(),
        actual_model: Some("other".into()),
        reason: "runtime_session_model_mismatch".into(),
    });
    tab.model_identity_mismatch = Some(crate::multiplexer::types::ModelIdentityMismatch {
        planned_model: Some("model-initial".into()),
        requested_model: "model-initial".into(),
        provider_resolved_model: Some("other".into()),
        actual_model: "other".into(),
        reason: "runtime_session_model_mismatch".into(),
    });

    assert!(apply_runtime_controls(
        tab,
        "thread",
        &codeterm_plugin::agent_runtime::RuntimeSettings {
            model: Some("model-chosen".into()),
            chosen_model: Some(true),
            ..Default::default()
        },
    ));
    assert_eq!(tab.agent_session_model.as_deref(), Some("model-chosen"));
    assert_eq!(
        tab.agent_provider_resolved_model.as_deref(),
        Some("model-chosen")
    );
    assert_eq!(tab.agent_requested_model.as_deref(), Some("model-chosen"));
    assert_eq!(
        tab.restorable_launch.requested_model.as_deref(),
        Some("model-chosen")
    );
    assert_eq!(tab.restorable_launch.model.as_deref(), Some("model-chosen"));
    assert_eq!(
        tab.agent_runtime_config.as_ref().unwrap()["model"],
        "model-chosen"
    );
    assert!(tab.model_fallback.is_none());
    assert!(tab.model_identity_mismatch.is_none());

    assert!(apply_runtime_controls(
        tab,
        "thread",
        &codeterm_plugin::agent_runtime::RuntimeSettings {
            effort: Some("high".into()),
            chosen_effort: Some(true),
            ..Default::default()
        },
    ));
    assert_eq!(
        tab.reasoning_effort_identity.actual.as_deref(),
        Some("high")
    );
    assert_eq!(
        tab.reasoning_effort_identity.resolved.as_deref(),
        Some("high")
    );
    assert_eq!(
        tab.reasoning_effort_identity.requested.as_deref(),
        Some("high")
    );
    assert_eq!(
        tab.restorable_launch.requested_reasoning_effort.as_deref(),
        Some("high")
    );
    assert_eq!(
        tab.restorable_launch.resolved_reasoning_effort.as_deref(),
        Some("high")
    );
    assert_eq!(tab.agent_runtime_config.as_ref().unwrap()["effort"], "high");

    let saved = crate::service::agent_runtime::model::settings_from_config(
        tab.agent_runtime_config.as_ref().unwrap(),
    );
    assert_eq!(saved.model.as_deref(), Some("model-chosen"));
    assert_eq!(saved.effort.as_deref(), Some("high"));
}

#[test]
fn unsolicited_fallback_and_effort_choice_during_fallback_keep_launch_model() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_session_id = Some("thread".into());
    tab.session_binding_nonce = Some("nonce".into());
    tab.reported_session_binding_nonce = Some("nonce".into());
    tab.agent_requested_model = Some("model-requested".into());
    tab.restorable_launch.requested_model = Some("model-requested".into());
    tab.restorable_launch.model = Some("model-requested".into());
    tab.agent_runtime_config =
        Some(serde_json::json!({"model": "model-requested", "effort": "medium"}));

    assert!(!apply_runtime_controls(
        tab,
        "thread",
        &codeterm_plugin::agent_runtime::RuntimeSettings {
            model: Some("model-fallback".into()),
            ..Default::default()
        },
    ));
    assert_eq!(tab.agent_session_model.as_deref(), Some("model-fallback"));
    assert_eq!(
        tab.agent_requested_model.as_deref(),
        Some("model-requested")
    );
    assert_eq!(
        tab.restorable_launch.model.as_deref(),
        Some("model-requested")
    );
    assert_eq!(
        tab.agent_runtime_config.as_ref().unwrap()["model"],
        "model-requested"
    );

    assert!(apply_runtime_controls(
        tab,
        "thread",
        &codeterm_plugin::agent_runtime::RuntimeSettings {
            model: Some("model-fallback".into()),
            effort: Some("max".into()),
            chosen_effort: Some(true),
            ..Default::default()
        },
    ));
    assert_eq!(
        tab.agent_requested_model.as_deref(),
        Some("model-requested")
    );
    assert_eq!(
        tab.restorable_launch.model.as_deref(),
        Some("model-requested")
    );
    assert_eq!(
        tab.agent_runtime_config.as_ref().unwrap()["model"],
        "model-requested"
    );
    assert_eq!(tab.agent_runtime_config.as_ref().unwrap()["effort"], "max");
    assert_eq!(
        tab.restorable_launch.requested_reasoning_effort.as_deref(),
        Some("max")
    );
}

#[test]
fn confirming_a_model_clears_only_pending_state_for_that_model() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.pending_model_selection = Some(crate::multiplexer::types::PendingModelSelection {
        model: "model-next".into(),
        effort: None,
        confirmation_pending: false,
    });
    tab.pending_model_switch_observation =
        Some(crate::multiplexer::types::PendingModelSwitchObservation {
            session_id: "thread".into(),
            launched_model: "model-next".into(),
            transcript_boundary: Default::default(),
        });

    crate::service::agent_runtime::selections::apply_chosen_controls(
        tab,
        Some("model-first"),
        Some("model-first"),
        None,
        None,
    );
    assert_eq!(
        tab.pending_model_selection
            .as_ref()
            .map(|pending| pending.model.as_str()),
        Some("model-next")
    );
    assert_eq!(
        tab.pending_model_switch_observation
            .as_ref()
            .map(|observation| observation.launched_model.as_str()),
        Some("model-next")
    );

    crate::service::agent_runtime::selections::apply_chosen_controls(
        tab,
        Some("model-next"),
        Some("model-next"),
        None,
        None,
    );
    assert!(tab.pending_model_selection.is_none());
    assert!(tab.pending_model_switch_observation.is_none());
}
