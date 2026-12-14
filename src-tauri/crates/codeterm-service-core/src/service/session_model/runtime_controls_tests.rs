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
