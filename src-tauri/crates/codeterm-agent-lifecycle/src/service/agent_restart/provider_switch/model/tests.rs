use super::*;

#[test]
fn return_visit_requires_tab_recorded_account_profile_and_cwd() {
    use crate::multiplexer::types::{
        ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport, ProviderSessionVisit,
    };
    let visit = |session: &str| ContextEpochArchive {
        provider: "harness".into(),
        cwd: "cwd".into(),
        session_id: session.into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: session.into(),
            tab_id: "tab".into(),
            account_id: Some("account".into()),
            account_namespace: Some("namespace".into()),
            launch_profile: Some("profile".into()),
            model: None,
            session_name: None,
            last_used_ms: 0,
            start_after: None,
            end_at: None,
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: Some("identity".into()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let archives = vec![visit("old"), visit("new")];
    let mut context = ReturnContext {
        tab_id: "tab",
        provider: "harness",
        cwd: "cwd",
        account: Some("account"),
        namespace: Some("namespace"),
        profile: Some("profile"),
        transport: ContextEpochTransport::AgentProvider,
        requested_session: None,
    };
    assert_eq!(
        return_visit(&archives, &context)
            .unwrap()
            .unwrap()
            .session_id,
        "new"
    );
    assert_eq!(
        return_visits(&archives, &context)
            .unwrap()
            .iter()
            .map(|archive| archive.session_id.as_str())
            .collect::<Vec<_>>(),
        ["new", "old"]
    );
    context.requested_session = Some("old");
    assert_eq!(
        return_visit(&archives, &context)
            .unwrap()
            .unwrap()
            .session_id,
        "old"
    );
    context.requested_session = Some("foreign");
    assert!(return_visit(&archives, &context).is_err());
    context.requested_session = None;
    for different in [
        ReturnContext {
            tab_id: "foreign-tab",
            ..context
        },
        ReturnContext {
            account: Some("other"),
            ..context
        },
        ReturnContext {
            namespace: Some("other"),
            ..context
        },
        ReturnContext {
            cwd: "other",
            ..context
        },
        ReturnContext {
            profile: Some("other"),
            ..context
        },
    ] {
        assert!(return_visit(&archives, &different).unwrap().is_none());
        assert!(return_visit(
            &archives,
            &ReturnContext {
                requested_session: Some("session-visit-1"),
                ..different
            }
        )
        .is_err());
    }
    assert!(return_visit(
        &archives,
        &ReturnContext {
            provider: "unseen",
            ..context
        }
    )
    .unwrap()
    .is_none());
    let mut unknown = visit("unknown");
    unknown.visit = None;
    assert!(return_visit(&[unknown.clone()], &context)
        .unwrap()
        .is_none());
    assert!(return_visit(
        &[unknown],
        &ReturnContext {
            requested_session: Some("session-unknown"),
            ..context
        }
    )
    .is_err());
    let duplicate = vec![visit("same"), visit("same")];
    assert!(return_visit(&duplicate, &context).unwrap().is_none());
    assert!(return_visit(
        &duplicate,
        &ReturnContext {
            requested_session: Some("session-same"),
            ..context
        }
    )
    .is_err());
}

#[test]
fn handoff_routes_both_transport_directions_by_capability() {
    let pty = (ProviderTransport::Pty, false);
    let runtime = (ProviderTransport::ChatBackend, true);
    assert_eq!(
        route(pty, runtime, false, &TabBacking::Pty).unwrap(),
        HandoffRoute {
            source: TargetRoute::Pty,
            target: TargetRoute::Runtime
        }
    );
    assert_eq!(
        route(
            runtime,
            pty,
            false,
            &TabBacking::ChatBackend {
                plugin_id: "opaque".into(),
                session_id: "thread".into()
            }
        )
        .unwrap(),
        HandoffRoute {
            source: TargetRoute::Runtime,
            target: TargetRoute::Pty
        }
    );
    assert!(route(
        pty,
        (ProviderTransport::ChatBackend, false),
        false,
        &TabBacking::Pty
    )
    .is_err());
    assert!(route(pty, runtime, true, &TabBacking::Pty).is_err());
    assert!(route(runtime, pty, false, &TabBacking::Pty).is_err());
    let dual = (ProviderTransport::Pty, true);
    assert_eq!(
        route(dual, pty, false, &TabBacking::Pty).unwrap().source,
        TargetRoute::Pty
    );
    assert_eq!(
        route(pty, dual, false, &TabBacking::Pty).unwrap().target,
        TargetRoute::Runtime
    );
    assert_eq!(
        route(
            dual,
            pty,
            false,
            &TabBacking::ChatBackend {
                plugin_id: "opaque".into(),
                session_id: "thread".into()
            }
        )
        .unwrap()
        .source,
        TargetRoute::Runtime
    );
}

#[test]
fn sleeping_source_switches_without_waking_the_retired_provider() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.pty_id = None;
    tab.frozen = true;
    assert!(sleeping_source_idle(tab));
    tab.agent_booting = true;
    assert!(!sleeping_source_idle(tab));
    tab.agent_booting = false;
    tab.pty_id = Some("live-pty".into());
    assert!(!sleeping_source_idle(tab));
    for target in [TargetRoute::Pty, TargetRoute::Runtime] {
        tab.frozen = true;
        reset_for_target(tab, "target", target, &Default::default());
        assert!(!tab.frozen);
    }
}

#[test]
fn busy_switch_requires_explicit_stop_and_refuses_an_inflight_launch() {
    assert!(require_idle(true, false, false).is_ok());
    assert!(require_idle(false, false, false).is_err());
    assert!(require_idle(false, true, false).is_ok());
    assert!(require_idle(true, true, true).is_err());
}

#[test]
fn runtime_idle_requires_live_binding_and_no_active_turn_or_question() {
    assert!(runtime_idle(true, false, false));
    assert!(!runtime_idle(false, false, false));
    assert!(!runtime_idle(true, true, false));
    assert!(!runtime_idle(true, false, true));
}

#[test]
fn backing_transition_preserves_tab_and_task_identity_in_both_directions() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.title = "Baton".into();
    tab.description = Some("opaque-description".into());
    tab.team_id = Some("team".into());
    tab.parent_tab_id = Some("parent".into());
    tab.cwd = Some("lane".into());
    tab.role = Some(crate::multiplexer::types::AgentRole::Worker);
    tab.role_profile = Some("opaque-profile".into());
    tab.worker_id = Some("worker-token".into());
    tab.report_target_tab_id = Some("report-target".into());
    tab.task_binding = Some(crate::multiplexer::types::TaskBinding {
        plan_id: Some("plan".into()),
        task_id: Some("task".into()),
        attempt_id: Some("attempt".into()),
        spawn_handle: None,
        bound_at: 1,
    });
    let identity = |tab: &Tab| {
        serde_json::json!([
            tab.id,
            tab.title,
            tab.description,
            tab.role,
            tab.role_profile,
            tab.team_id,
            tab.parent_tab_id,
            tab.cwd,
            tab.task_binding,
            tab.worker_id,
            tab.report_target_tab_id
        ])
    };
    let before = identity(tab);
    for route in [TargetRoute::Runtime, TargetRoute::Pty] {
        reset_for_target(
            tab,
            "target",
            route,
            &RestorableLaunchParameters {
                captured: true,
                model: Some("opaque-model".into()),
                ..Default::default()
            },
        );
        assert_eq!(identity(tab), before);
        assert_eq!(tab.agent_type.as_deref(), Some("target"));
        assert!(tab.agent_session_id.is_none());
        assert!(tab.pty_id.is_none());
        assert_eq!(
            tab.agent_provider_resolved_model.as_deref(),
            Some("opaque-model")
        );
        assert_eq!(
            tab.backing.kind(),
            if route == TargetRoute::Runtime {
                "chat_backend"
            } else {
                "pty"
            }
        );
    }
}
