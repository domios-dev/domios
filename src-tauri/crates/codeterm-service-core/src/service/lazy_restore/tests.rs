use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

#[test]
fn captured_failed_launch_survives_real_initialization_and_startup_admission() {
    use crate::multiplexer::types::AgentRole;
    use crate::service::restore_admission::{
        admit_restored_pty, Admission, AdmissionPermit, Priority,
    };
    for historical in [false, true] {
        for continuing in [Ok(false), Ok(true), Err("plan unavailable".to_owned())] {
            let (mut mux, _) = MultiplexerState::new();
            super::super::general_agent::ensure_general_workspace(&mut mux, false);
            let general = super::super::general_agent::general_workspace_id(&mux).unwrap();
            let id = mux.create_tab(&general).unwrap();
            let tab = mux.get_tab_mut(&id).unwrap();
            tab.role = Some(AgentRole::Manager);
            tab.role_profile = Some("orchestrator".into());
            tab.team_id = Some("captured-team".into());
            tab.parent_tab_id = Some("captured-parent".into());
            tab.boot_stage = Some(BootStage::SpawnFailed);
            tab.boot_failure_reason = Some("opaque account failure".into());
            tab.last_active_at_ms = Some(u64::MAX);
            if historical {
                tab.agent_type = Some("uninstalled-historical-provider".into());
                tab.agent_session_id = Some("historical-session".into());
                tab.session_binding_nonce = Some("historical-nonce".into());
                crate::multiplexer::types::observe_turn(
                    &mut tab.turn_resume,
                    Some("historical-session"),
                    "prior-turn",
                );
            }
            let restored = MultiplexerState::from_session_snapshot(&mux.to_session_snapshot());
            let fixture = ServiceFixture::new(restored);
            let before =
                serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap();
            let failed_projection_read = std::cell::Cell::new(false);
            initialize_with_continuing(&fixture.service, 48, |candidate| {
                if candidate == id {
                    failed_projection_read.set(true);
                }
                continuing.clone()
            });
            assert!(!failed_projection_read.get());
            assert!(fixture.service.mux.read().get_tab(&id).unwrap().frozen);
            let result = admit_restored_pty(
                &fixture.service,
                &id,
                Admission {
                    priority: Priority::Focused,
                    permit: AdmissionPermit::Ungated,
                },
            );
            assert!(result
                .unwrap_err()
                .starts_with("restored_failed_launch_preserved:"));
            assert!(fixture.service.wake_frozen_tab(&id).is_err());
            fixture.service.wake_tab_on_open(&id).unwrap();
            let after =
                serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap();
            assert_eq!(
                after, before,
                "initialization/admission must conserve actual failed evidence"
            );
        }
    }
}

#[test]
fn contradictory_restored_failure_refuses_admission_without_becoming_a_passive_success() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.restored_from_snapshot = true;
    tab.boot_stage = Some(BootStage::SpawnFailed);
    tab.agent_type = Some("fixture".into());
    tab.reported_session_binding_nonce = Some("forged-ready-proof".into());
    let fixture = ServiceFixture::new(mux);
    initialize_with_continuing(&fixture.service, 48, |_| Ok(true));
    let before = serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap();
    let result = crate::service::restore_admission::admit_restored_pty(
        &fixture.service,
        &id,
        crate::service::restore_admission::Admission {
            priority: crate::service::restore_admission::Priority::Focused,
            permit: crate::service::restore_admission::AdmissionPermit::Ungated,
        },
    );
    assert!(result
        .unwrap_err()
        .starts_with("restored_failed_launch_refused:"));
    assert_eq!(
        serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap(),
        before
    );
}

#[test]
fn ordinary_shell_failure_keeps_ordinary_recent_activity_restore_policy() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.role = None;
    tab.role_profile = None;
    tab.boot_stage = Some(BootStage::SpawnFailed);
    tab.boot_failure_reason = Some("shell process exited".into());
    tab.last_active_at_ms = Some(u64::MAX);
    let fixture = ServiceFixture::new(MultiplexerState::from_session_snapshot(
        &mux.to_session_snapshot(),
    ));
    initialize(&fixture.service, 48);
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert!(automatic_restore_refusal(tab).is_none());
    assert!(!tab.frozen);
    assert!(tab.role.is_none());
    assert!(tab.agent_type.is_none());
    assert!(tab.agent_session_id.is_none());
}

#[test]
fn restored_surface_keeps_activation_and_failure_with_its_runtime() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.backing = TabBacking::Surface(crate::multiplexer::types::SurfaceBacking {
        plugin_id: "fixture".into(),
        surface_id: "board".into(),
        instance_id: "saved-surface".into(),
        owner_label: false,
        resume_url: None,
        resume_profile: None,
    });
    tab.restored_from_snapshot = true;
    tab.frozen = true;
    assert!(!wake_on_open_eligible(tab));
    tab.boot_stage = Some(BootStage::SpawnFailed);
    tab.boot_failure_reason = Some("stale PTY wake refusal".into());
    let fixture = ServiceFixture::new(mux);

    initialize(&fixture.service, 0);
    fixture.service.wake_tab_on_open(&id).unwrap();

    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert!(!tab.frozen);
    assert!(tab.pty_id.is_none());
    assert!(tab.boot_stage.is_none());
    assert!(tab.boot_failure_reason.is_none());
    assert_eq!(tab.surface().unwrap().instance_id, "saved-surface");
}

#[test]
fn startup_does_not_freeze_an_already_owned_pty_with_idle_hooks() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.restored_from_snapshot = true;
    tab.agent_type = Some("fixture".into());
    tab.pty_id = Some("own-working-pty".into());
    tab.agent_state = Some(
        codeterm_types::pty::TabVerdict {
            state: codeterm_types::pty::TimelineState::Idle,
            subtype: None,
        }
        .into(),
    );
    let fixture = ServiceFixture::new(mux);
    initialize(&fixture.service, 0);
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert!(!tab.frozen);
    assert_eq!(tab.pty_id.as_deref(), Some("own-working-pty"));
}

#[test]
fn opening_a_tab_never_reloads_a_session_the_provider_lost() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.boot_stage = Some(BootStage::SpawnFailed);
    assert!(
        wake_eligible(tab, true),
        "another failed launch still retries"
    );
    tab.agent_runtime_state = Some(serde_json::json!({
        "state": "degraded",
        "failureCode": "session_load_refused",
    }));
    assert!(!wake_eligible(tab, true));
    tab.frozen = true;
    assert!(wake_eligible(tab, false), "a sleeping tab still wakes");
}

#[test]
fn degraded_retryable_runtime_guards_refusals_and_allows_limited_access_tabs() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;

    for code in ["process_unavailable", "deadline"] {
        tab.agent_runtime_state = Some(serde_json::json!({
            "state": "degraded",
            "failureCode": code,
        }));
        assert!(degraded_retryable_runtime(tab), "{code} stays retryable");

        tab.agent_runtime_state = Some(serde_json::json!({
            "state": "degraded",
            "failureCode": code,
            "accessFailure": "full_access_unavailable: opaque",
        }));
        assert!(
            degraded_retryable_runtime(tab),
            "{code} with full_access_unavailable stays retryable"
        );
    }

    for state in [
        serde_json::json!({
            "state": "degraded",
            "failureCode": "provider_refused",
        }),
        serde_json::json!({
            "state": "degraded",
            "failureCode": "provider_refused",
            "accessFailure": "neighbor_restore_grant_required",
        }),
        serde_json::json!({
            "state": "degraded",
            "failureCode": "process_unavailable",
            "accessFailure": "neighbor_restore_grant_required",
        }),
        serde_json::json!({
            "state": "degraded",
            "failureCode": "deadline",
            "accessFailure": "neighbor_restore_grant_required",
        }),
    ] {
        tab.agent_runtime_state = Some(state.clone());
        assert!(
            !degraded_retryable_runtime(tab),
            "must not auto-retry on wake: {state}"
        );
    }
}

#[test]
fn opening_sleeping_chat_and_explicit_retry_keep_its_own_session() {
    for explicit in [false, true] {
        let (mut mux, id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.protected = false;
        tab.frozen = true;
        tab.restored_from_snapshot = true;
        tab.agent_type = Some("fixture-runtime".into());
        tab.agent_session_id = Some("own-thread".into());
        tab.session_binding_nonce = Some("own-nonce".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "fixture-runtime".into(),
            session_id: "own-thread".into(),
        };
        tab.boot_stage = Some(if explicit {
            BootStage::SpawnFailed
        } else {
            BootStage::AgentReady
        });
        let fixture = ServiceFixture::new(mux);
        let service = fixture.service.clone();
        let target = id.clone();
        let (completed, completion) = std::sync::mpsc::channel();
        let _port = test_boundary::Boundary::install(
            &id,
            std::sync::Arc::new(move || {
                let mut mux = service.mux.write();
                let tab = mux.get_tab_mut(&target).unwrap();
                assert!(!tab.frozen);
                assert_eq!(tab.agent_session_id.as_deref(), Some("own-thread"));
                assert_eq!(tab.session_binding_nonce.as_deref(), Some("own-nonce"));
                tab.reported_session_binding_nonce = Some("own-nonce".into());
                tab.restored_from_snapshot = false;
                super::super::boot_stage::apply_boot_stage(tab, BootStage::AgentReady, None);
                completed.send(()).unwrap();
                Ok(())
            }),
        );
        if explicit {
            fixture.service.wake_tab_on_request(&id).unwrap();
        } else {
            fixture.service.focus_tab(&id).unwrap();
        }
        completion
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert_eq!(tab.boot_stage, Some(BootStage::AgentReady));
        assert!(tab.pty_id.is_none());
    }
}

#[test]
fn opening_stopped_shell_preserves_restore_state_without_materializing() {
    for frozen in [false, true] {
        let (mut mux, id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.protected = false;
        tab.frozen = frozen;
        tab.restored_from_snapshot = true;
        tab.pty_id = None;
        tab.close_restore = Some(crate::multiplexer::types::CloseRestoreTabState {
            stopped: true,
            command: Some("saved command".into()),
            ..Default::default()
        });
        assert!(!wake_on_open_eligible(tab));
        let fixture = ServiceFixture::new(mux);
        let _port = test_boundary::Boundary::install(
            &id,
            std::sync::Arc::new(|| panic!("stopped shell reached materialization")),
        );

        fixture
            .service
            .record_client_selection(None, Some(&id))
            .unwrap();
        fixture.service.wake_tab_on_open(&id).unwrap();
        fixture.service.wake_frozen_tab(&id).unwrap();
        fixture.service.wake_tab_on_request(&id).unwrap();

        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        let restored = tab.close_restore.as_ref().unwrap();
        assert!(restored.stopped);
        assert_eq!(restored.command.as_deref(), Some("saved command"));
        assert_eq!(tab.frozen, frozen);
        assert!(tab.pty_id.is_none());
        assert!(tab.boot_stage.is_none());
        assert!(tab.boot_failure_reason.is_none());
    }
}

#[test]
fn opening_failed_tabs_preserves_failure_until_explicit_retry() {
    for frozen in [false, true] {
        for (stage, reason) in [
            (Some(BootStage::SpawnFailed), "opaque launch failure"),
            (None, r#"{"class":"requires_workspace_repair"}"#),
            (
                Some(BootStage::AgentReady),
                r#"{"code":"workspace_cwd_missing"}"#,
            ),
        ] {
            let (mut mux, id) = MultiplexerState::new();
            let tab = mux.get_tab_mut(&id).unwrap();
            tab.protected = false;
            tab.frozen = frozen;
            tab.pty_id = None;
            tab.boot_stage = stage;
            tab.boot_failure_reason = Some(reason.into());
            tab.agent_session_id = Some("own-session".into());
            let fixture = ServiceFixture::new(mux);
            let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let observed = calls.clone();
            let _port = test_boundary::Boundary::install(
                &id,
                std::sync::Arc::new(move || {
                    observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Err("explicit retry reached materialization".into())
                }),
            );
            for _ in 0..4 {
                fixture
                    .service
                    .record_client_selection(None, Some(&id))
                    .unwrap();
                fixture.service.focus_tab(&id).unwrap();
                fixture.service.wake_tab_on_open(&id).unwrap();
                let mux = fixture.service.mux.read();
                let tab = mux.get_tab(&id).unwrap();
                assert_eq!(tab.boot_stage, stage);
                assert_eq!(tab.boot_failure_reason.as_deref(), Some(reason));
                assert_eq!(tab.frozen, frozen);
                assert_eq!(tab.agent_session_id.as_deref(), Some("own-session"));
            }
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
            {
                let mut mux = fixture.service.mux.write();
                mux.get_tab_mut(&id).unwrap().boot_stage = Some(BootStage::SpawnFailed);
            }
            assert_eq!(
                fixture.service.wake_tab_on_request(&id).unwrap_err(),
                "explicit retry reached materialization"
            );
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        }
    }
}

#[test]
fn queued_open_rechecks_failure_before_materialization() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.pty_id = None;
    assert!(wake_on_open_eligible(tab));
    tab.boot_stage = Some(BootStage::SpawnFailed);
    let fixture = ServiceFixture::new(mux);
    let _port = test_boundary::Boundary::install(
        &id,
        std::sync::Arc::new(|| panic!("queued open retried a failed launch")),
    );
    fixture.service.wake_tab_on_open(&id).unwrap();
    assert_eq!(
        fixture.service.mux.read().get_tab(&id).unwrap().boot_stage,
        Some(BootStage::SpawnFailed)
    );
}

#[test]
fn wake_refuses_missing_cwd_before_starting_or_materializing() {
    for explicit in [false, true] {
        let (mut mux, id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.protected = false;
        tab.frozen = true;
        tab.pty_id = None;
        let fixture = ServiceFixture::new(mux);
        fixture.service.mux.write().get_tab_mut(&id).unwrap().cwd = Some(
            fixture
                .temp
                .path()
                .join("missing-workspace")
                .to_string_lossy()
                .into_owned(),
        );
        let _port = test_boundary::Boundary::install(
            &id,
            std::sync::Arc::new(|| panic!("invalid cwd reached materialization")),
        );
        let error = if explicit {
            fixture.service.wake_tab_on_request(&id)
        } else {
            fixture.service.wake_tab_on_open(&id)
        }
        .unwrap_err();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&error).unwrap()["class"],
            "requires_workspace_repair"
        );
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert!(
            tab.frozen,
            "preflight failure must not enter the starting transition"
        );
        assert_eq!(tab.boot_stage, Some(BootStage::SpawnFailed));
        assert_eq!(tab.boot_failure_reason.as_deref(), Some(error.as_str()));
        assert!(tab.pty_id.is_none());
    }
}

#[test]
fn restart_thaws_before_runtime_ensure_without_opening_a_second_backend() {
    for backing in [
        TabBacking::Pty,
        TabBacking::ChatBackend {
            plugin_id: "fixture".into(),
            session_id: "own-session".into(),
        },
    ] {
        let (mut mux, id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.protected = false;
        tab.backing = backing;
        tab.frozen = true;
        tab.agent_session_id = Some("own-session".into());
        tab.session_binding_nonce = Some("own-nonce".into());
        let fixture = ServiceFixture::new(mux);
        let _port = test_boundary::Boundary::install(
            &id,
            std::sync::Arc::new(|| panic!("restart must own materialization")),
        );
        assert!(fixture.service.mux.read().get_tab(&id).unwrap().frozen);
        fixture.service.thaw_tab_for_restart(&id).unwrap();
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert_eq!(tab.agent_session_id.as_deref(), Some("own-session"));
        assert_eq!(tab.session_binding_nonce.as_deref(), Some("own-nonce"));
        assert!(!tab.frozen);
    }
}

#[test]
fn addressed_sleeping_chat_wakes_before_opening_its_backend() {
    use crate::service::messenger::{MessageEnvelope, Messenger};
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.frozen = true;
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "own-session".into(),
    };
    let fixture = ServiceFixture::new(mux);
    let _port = test_boundary::Boundary::install(
        &id,
        std::sync::Arc::new(|| Err("injected wake reached before input".into())),
    );
    assert_eq!(
        Messenger::deliver(
            &fixture.service,
            &id,
            MessageEnvelope::codeterm_reminder("fixture"),
            "opaque-body"
        )
        .unwrap_err(),
        "injected wake reached before input"
    );
}

#[test]
fn startup_materializes_interrupted_tabs_without_plan_or_live_state() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("saved-session".into());
    crate::multiplexer::types::observe_turn(
        &mut tab.turn_resume,
        Some("saved-session"),
        "previous-start",
    );
    let restored = MultiplexerState::from_session_snapshot(&mux.to_session_snapshot());
    let fixture = ServiceFixture::new(restored);
    initialize(&fixture.service, 48);
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert!(tab.agent_state.is_none());
    assert!(!tab.frozen);
    assert_eq!(tab.agent_session_id.as_deref(), Some("saved-session"));
}

#[test]
fn explicit_chat_wake_bypasses_pending_boot_restore() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.frozen = false;
    tab.restored_from_snapshot = true;
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "own-session".into(),
    };
    assert!(!wake_eligible(tab, false));
    assert!(wake_eligible(tab, true));
    tab.protected = true;
    assert!(!wake_eligible(tab, true));
    tab.protected = false;
    tab.restored_from_snapshot = false;
    assert!(!wake_eligible(tab, true));
}

#[test]
fn startup_keeps_general_awake_and_freezes_unknown_project_activity() {
    let (mut mux, general) = MultiplexerState::new();
    mux.register_alias(super::super::general_agent::GENERAL_ALIAS, &general);
    let general_ws = mux.list_workspaces()[0].id.clone();
    let sibling = mux.create_tab(&general_ws).unwrap();
    for id in [&general, &sibling] {
        mux.get_tab_mut(id).unwrap().restored_from_snapshot = true;
    }
    let fixture = ServiceFixture::new(mux);
    initialize(&fixture.service, 48);
    for id in [&general, &sibling] {
        assert!(!fixture.service.mux.read().get_tab(id).unwrap().frozen);
    }
}

#[test]
fn startup_freezes_recent_idle_agents_but_preserves_busy_and_protected_tabs() {
    let (mut mux, idle) = MultiplexerState::new();
    mux.register_alias(super::super::general_agent::GENERAL_ALIAS, &idle);
    let workspace = mux.list_workspaces()[0].id.clone();
    let busy = mux.create_tab(&workspace).unwrap();
    let protected = mux.create_tab(&workspace).unwrap();
    for id in [&idle, &busy, &protected] {
        let tab = mux.get_tab_mut(id).unwrap();
        tab.restored_from_snapshot = true;
        tab.agent_type = Some("fixture".into());
        tab.last_active_at_ms = Some(u64::MAX);
    }
    mux.get_tab_mut(&protected).unwrap().protected = true;
    mux.get_tab_mut(&busy).unwrap().agent_runtime_state =
        Some(serde_json::json!({"active_turn_started_at_ms": 42}));
    let fixture = ServiceFixture::new(mux);
    initialize(&fixture.service, 48);
    let mux = fixture.service.mux.read();
    assert!(mux.get_tab(&idle).unwrap().frozen);
    assert!(!mux.get_tab(&busy).unwrap().frozen);
    assert!(!mux.get_tab(&protected).unwrap().frozen);
}

#[test]
fn materializer_failure_is_visible_and_explicit_wake_retries_once() {
    let (mut mux, id) = MultiplexerState::new();
    mux.get_tab_mut(&id).unwrap().frozen = true;
    mux.get_tab_mut(&id).unwrap().agent_type = Some("fixture".into());
    let fixture = ServiceFixture::new(mux);
    let reason = "fixture materializer error";
    assert_eq!(
        wake_with(&fixture.service, &id, false, |_, _| Err(reason.into())),
        Err(reason.into())
    );
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert_eq!(tab.boot_stage, Some(BootStage::SpawnFailed));
        assert_eq!(tab.boot_failure_reason.as_deref(), Some(reason));
    }
    wake_with(&fixture.service, &id, false, |_, _| {
        panic!("address retried failed wake")
    })
    .unwrap();
    let calls = std::cell::Cell::new(0);
    wake_with(
        &fixture.service,
        &id,
        true,
        |resolved, retry_started_agent| {
            assert!(retry_started_agent);
            calls.set(calls.get() + 1);
            let tab = fixture
                .service
                .mux
                .read()
                .get_tab(resolved)
                .cloned()
                .unwrap();
            assert_eq!(tab.boot_stage, Some(BootStage::PtyStarting));
            assert!(tab.boot_failure_reason.is_none());
            wake_with(&fixture.service, resolved, true, |_, _| {
                panic!("wake duplicated while materializing")
            })?;
            fixture
                .service
                .mux
                .write()
                .get_tab_mut(resolved)
                .unwrap()
                .pty_id = Some("materialized".into());
            Ok(())
        },
    )
    .unwrap();
    wake_with(&fixture.service, &id, true, |_, _| {
        panic!("completed wake duplicated")
    })
    .unwrap();
    assert_eq!(calls.get(), 1);
}

#[test]
fn repeated_wakes_materialize_once() {
    let (mut mux, id) = MultiplexerState::new();
    mux.get_tab_mut(&id).unwrap().frozen = true;
    let fixture = ServiceFixture::new(mux);
    let calls = std::cell::Cell::new(0);
    for _ in 0..2 {
        wake_with(&fixture.service, &id, false, |_, _| {
            calls.set(calls.get() + 1);
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(calls.get(), 1);
}

#[test]
fn waking_keeps_runtime_sleep_marker_and_exact_session() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.frozen = true;
    tab.slept_at_ms = Some(42);
    tab.agent_session_id = Some("own-session".into());
    let fixture = ServiceFixture::new(mux);
    wake_with(&fixture.service, &id, false, |resolved, _| {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(resolved).unwrap();
        assert!(!tab.frozen);
        assert_eq!(tab.slept_at_ms, Some(42));
        assert_eq!(tab.agent_session_id.as_deref(), Some("own-session"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn missing_backend_wake_eligibility_excludes_owned_stopped_and_protected_tabs() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.frozen = false;
    tab.pty_id = None;
    assert!(!wake_eligible(tab, false));
    assert!(wake_eligible(tab, true));
    tab.protected = true;
    assert!(!wake_eligible(tab, true));
    tab.protected = false;
    tab.pty_id = Some("owned".into());
    assert!(!wake_eligible(tab, true));
    tab.pty_id = None;
    tab.close_restore = Some(crate::multiplexer::types::CloseRestoreTabState {
        stopped: true,
        ..Default::default()
    });
    assert!(!wake_eligible(tab, true));
}

#[test]
fn awake_missing_backend_materializes_without_restart_and_publishes_failure() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.frozen = false;
    tab.pty_id = None;
    tab.agent_session_id = Some("exact-session".into());
    let fixture = ServiceFixture::new(mux);
    let reason = r#"{"code":"workspace_cwd_missing","path":"/deleted"}"#;
    assert_eq!(
        wake_with(&fixture.service, &id, true, |resolved, restart| {
            assert_eq!(resolved, id);
            assert!(!restart);
            wake_with(&fixture.service, resolved, true, |_, _| {
                panic!("duplicate wake")
            })?;
            Err(reason.into())
        }),
        Err(reason.into())
    );
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert_eq!(tab.agent_session_id.as_deref(), Some("exact-session"));
    assert_eq!(tab.boot_stage, Some(BootStage::SpawnFailed));
    assert_eq!(tab.boot_failure_reason.as_deref(), Some(reason));
}

#[test]
fn frozen_address_materializes_before_delivery() {
    let (mut mux, id) = MultiplexerState::new();
    mux.get_tab_mut(&id).unwrap().frozen = true;
    let fixture = ServiceFixture::new(mux);
    let mut events = Vec::new();
    wake_with(&fixture.service, &id, false, |resolved, _| {
        assert_eq!(resolved, id);
        assert!(!fixture.service.mux.read().get_tab(resolved).unwrap().frozen);
        events.push("materialize");
        Ok(())
    })
    .unwrap();
    events.push("deliver");
    assert_eq!(events, ["materialize", "deliver"]);
}

#[test]
fn blueprint_v2_call_durable_review_lazy_failure_wakes_and_preserves_materializer_cause() {
    use crate::service::messenger::{Delivery, MessageEnvelope, Messenger};
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("saved-session".into());
    let fixture = ServiceFixture::new(MultiplexerState::from_session_snapshot(
        &mux.to_session_snapshot(),
    ));
    let writes = fixture.record_agent_deliveries(&id);
    let mut envelope = MessageEnvelope::codeterm_reminder("blueprint:result");
    envelope.durable_delivery = Some(fixture.service.durable_delivery("run", &id));
    assert!(matches!(
        Messenger::deliver(&fixture.service, &id, envelope, "result"),
        Ok(Delivery::Pending { .. })
    ));
    writes.wait_for_flush();
    let reason = "fixture materializer refused missing workspace";
    assert_eq!(
        wake_with(&fixture.service, &id, true, |_, _| Err(reason.into())),
        Err(reason.into())
    );
    writes.wait_for_flush();
    let events = fixture.ui.0.lock();
    let failure = events
        .iter()
        .find(|(kind, value)| kind == "agent-delivery-status" && value["status"] == "failed")
        .expect("lazy restore failure settles pending result");
    assert_eq!(failure.1["code"], "recipient_launch_failed");
    assert_eq!(failure.1["detail"], reason);
    assert!(writes.texts.lock().is_empty());
}

#[test]
fn initialize_clears_stale_removed_chatbackend_failure_only_when_plugin_is_registered() {
    use crate::multiplexer::types::TabBacking;
    use crate::service::spawn_capability::test_backend::SpawnableTestBackend;

    let (mut mux, present_id) = MultiplexerState::new();
    let ws = mux.list_workspaces()[0].id.clone();
    let missing_id = mux.create_tab(&ws).unwrap();
    for (id, plugin) in [
        (&present_id, "reinstalled-backend"),
        (&missing_id, "absent-backend"),
    ] {
        let tab = mux.get_tab_mut(id).unwrap();
        tab.protected = false;
        tab.restored_from_snapshot = true;
        tab.agent_type = Some(plugin.into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: plugin.into(),
            session_id: id.clone(),
        };
        tab.boot_stage = Some(BootStage::SpawnFailed);
        tab.boot_failure_reason =
            Some(crate::service::tab_transport_chat::removed_chatbackend_error(plugin));
    }

    let fixture = ServiceFixture::new(mux);
    fixture.service.chatbackend_registry.register(
        "reinstalled-backend",
        std::sync::Arc::new(SpawnableTestBackend {
            id: "reinstalled-backend",
        }),
    );

    initialize(&fixture.service, 48);

    let mux = fixture.service.mux.read();
    let present = mux.get_tab(&present_id).unwrap();
    assert_eq!(present.boot_stage, None);
    assert_eq!(present.boot_failure_reason, None);
    assert!(automatic_restore_refusal(present).is_none());

    let missing = mux.get_tab(&missing_id).unwrap();
    assert_eq!(missing.boot_stage, Some(BootStage::SpawnFailed));
    assert!(missing.boot_failure_reason.is_some());
    assert!(missing.frozen);
}

#[test]
fn pre_unfreeze_wake_refusal_clears_agent_booting_and_allows_retry_after_fix() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.frozen = true;
    tab.agent_booting = true;
    tab.boot_stage = Some(BootStage::AgentLaunching);
    tab.pty_id = None;
    let fixture = ServiceFixture::new(mux);
    let missing_dir = fixture
        .temp
        .path()
        .join("missing-pre-unfreeze-dir")
        .to_string_lossy()
        .into_owned();
    fixture.service.mux.write().get_tab_mut(&id).unwrap().cwd = Some(missing_dir);

    let err = fixture.service.wake_tab_on_request(&id).unwrap_err();
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert!(tab.frozen);
        assert!(!tab.agent_booting);
        assert_eq!(tab.boot_stage, Some(BootStage::SpawnFailed));
        assert_eq!(tab.boot_failure_reason.as_deref(), Some(err.as_str()));
    }

    // Automatic open must not re-attempt while settled as failed.
    fixture.service.wake_tab_on_open(&id).unwrap();
    assert_eq!(
        fixture.service.mux.read().get_tab(&id).unwrap().boot_stage,
        Some(BootStage::SpawnFailed)
    );

    // Restoring a valid folder lets explicit retry unfreeze and clear the failure.
    fixture.service.mux.write().get_tab_mut(&id).unwrap().cwd =
        Some(fixture.temp.path().to_string_lossy().into_owned());
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = calls.clone();
    let _port = test_boundary::Boundary::install(
        &id,
        std::sync::Arc::new(move || {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }),
    );
    fixture.service.wake_tab_on_request(&id).unwrap();
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert!(!tab.frozen);
    assert_ne!(tab.boot_stage, Some(BootStage::SpawnFailed));
    assert!(tab.boot_failure_reason.is_none());
}

#[test]
fn restored_curator_tab_is_refused_for_automatic_restore_and_wake() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.role = Some(crate::multiplexer::types::AgentRole::Manager);
    tab.role_profile = Some("curator".into());
    tab.agent_type = Some("provider-neutral".into());
    tab.agent_session_id = Some("old-round-session".into());
    tab.session_binding_nonce = Some("old-round-nonce".into());
    tab.reported_session_binding_nonce = Some("old-round-nonce".into());
    tab.restored_from_snapshot = true;
    tab.pty_id = None;
    tab.frozen = true;

    let restored = mux.get_tab(&id).unwrap();
    assert!(automatic_restore_refusal(restored).is_some());
    assert!(!wake_eligible(restored, false));
    assert!(!wake_eligible(restored, true));
}

#[test]
fn restart_cleans_stale_idle_turn_mark_while_keeping_real_interrupted_turns_awake() {
    use crate::multiplexer::types::{observe_turn, AgentRole};
    use codeterm_types::pty::{TabVerdict, TimelineState};
    use serde_json::json;

    let (mut mux, stale_idle) = MultiplexerState::new();
    let ws = mux.list_workspaces()[0].id.clone();
    let real_interrupted = mux.create_tab(&ws).unwrap();
    let worker_interrupted = mux.create_tab(&ws).unwrap();

    for id in [&stale_idle, &real_interrupted, &worker_interrupted] {
        let tab = mux.get_tab_mut(id).unwrap();
        tab.protected = false;
        tab.agent_type = Some("fixture".into());
        tab.agent_session_id = Some(format!("sess-{id}"));
        tab.session_binding_nonce = Some(format!("nonce-{id}"));
        tab.reported_session_binding_nonce = Some(format!("nonce-{id}"));
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    // Legacy 1.25.0 stale row: idle tab carrying KPI-stamped active_turn_started_at_ms.
    {
        let tab = mux.get_tab_mut(&stale_idle).unwrap();
        tab.agent_state = Some(
            TabVerdict {
                state: TimelineState::Idle,
                subtype: None,
            }
            .into(),
        );
        tab.agent_runtime_state = Some(json!({
            "state": "loaded",
            "epoch": 4,
            "active_turn_started_at_ms": 1_700_000_010_000u64,
            "kpi_work_unit_id": "unit:legacy-stale",
            "kpi_work_unit_plan": "no_plan",
            "kpi_work_unit_started_at_ms": 1_700_000_010_000u64,
            "kpi_work_unit_rounds": 2
        }));
    }

    // Real interrupted chat turn: Working + unsettled turn_resume mark.
    {
        let tab = mux.get_tab_mut(&real_interrupted).unwrap();
        tab.agent_state = Some(
            TabVerdict {
                state: TimelineState::Working,
                subtype: None,
            }
            .into(),
        );
        observe_turn(
            &mut tab.turn_resume,
            Some(&format!("sess-{real_interrupted}")),
            "before-restart",
        );
        tab.agent_runtime_state = Some(json!({
            "state": "loaded",
            "epoch": 5,
            "active_turn_started_at_ms": 1_700_000_020_000u64
        }));
    }

    // Real interrupted role-policy tab (no turn_resume mark, relies on active_turn_started_at_ms).
    {
        let tab = mux.get_tab_mut(&worker_interrupted).unwrap();
        tab.role = Some(AgentRole::Worker);
        tab.role_profile = Some("worker".into());
        tab.agent_state = Some(
            TabVerdict {
                state: TimelineState::Working,
                subtype: None,
            }
            .into(),
        );
        tab.agent_runtime_state = Some(json!({
            "state": "loaded",
            "epoch": 6,
            "active_turn_started_at_ms": 1_700_000_030_000u64
        }));
    }

    let restored_mux = MultiplexerState::from_session_snapshot(&mux.to_session_snapshot());
    let fixture = ServiceFixture::new(restored_mux);
    initialize(&fixture.service, 48);

    {
        let mux = fixture.service.mux.read();
        let stale = mux.get_tab(&stale_idle).unwrap();
        assert!(stale.frozen, "stale idle row must not falsely auto-wake");
        assert!(stale
            .agent_runtime_state
            .as_ref()
            .and_then(|state| state.get("active_turn_started_at_ms"))
            .is_none());
        assert_eq!(
            stale.agent_runtime_state.as_ref().unwrap()["kpi_work_unit_id"],
            "unit:legacy-stale"
        );

        let interrupted = mux.get_tab(&real_interrupted).unwrap();
        assert!(
            !interrupted.frozen,
            "real interrupted turn must auto-wake on restart"
        );
        assert_eq!(
            interrupted.agent_runtime_state.as_ref().unwrap()["active_turn_started_at_ms"],
            1_700_000_020_000u64
        );

        let worker = mux.get_tab(&worker_interrupted).unwrap();
        assert!(
            !worker.frozen,
            "real interrupted role-policy turn must auto-wake on restart"
        );
        assert_eq!(
            worker.agent_runtime_state.as_ref().unwrap()["active_turn_started_at_ms"],
            1_700_000_030_000u64
        );
    }

    // Recovery notice remains owed for the real interrupted turn and absent for the stale idle row.
    let owed = crate::service::turn_resume::owed_tab_ids(&fixture.service.mux, "after-restart");
    assert!(owed.contains(&real_interrupted));
    assert!(!owed.contains(&stale_idle));

    // Once unfrozen/ready without a new turn, the cleaned legacy row can sleep immediately.
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&stale_idle).unwrap();
        tab.frozen = false;
        tab.boot_stage = Some(BootStage::AgentReady);
        tab.cwd = Some(fixture.temp.path().display().to_string());
    }
    let slept = fixture
        .service
        .sleep_tab(&stale_idle)
        .expect("cleaned stale row must allow sleep");
    assert!(slept.frozen);
}

#[test]
fn frozen_restore_clears_launch_progress_and_wake_sets_it_only_when_materializing() {
    for chat in [false, true] {
        for unreadable_plan in [false, true] {
            let (mut mux, id) = MultiplexerState::new();
            let tab = mux.get_tab_mut(&id).unwrap();
            tab.agent_type = Some("fixture".into());
            tab.restored_from_snapshot = true;
            tab.agent_booting = true;
            tab.boot_stage = Some(BootStage::AgentLaunching);
            if chat {
                tab.backing = TabBacking::ChatBackend {
                    plugin_id: "fixture".into(),
                    session_id: "own-session".into(),
                };
            }
            let fixture = ServiceFixture::new(mux);
            initialize_with_continuing(&fixture.service, 48, |_| {
                if unreadable_plan {
                    Err("opaque read failure".into())
                } else {
                    Ok(false)
                }
            });
            {
                let mux = fixture.service.mux.read();
                let tab = mux.get_tab(&id).unwrap();
                assert!(tab.frozen);
                assert!(!tab.agent_booting);
                assert_eq!(tab.boot_stage, None);
            }
            wake_with(&fixture.service, &id, false, |resolved, _| {
                let mux = fixture.service.mux.read();
                let tab = mux.get_tab(resolved).unwrap();
                assert!(!tab.frozen);
                assert_eq!(
                    tab.boot_stage,
                    Some(if chat {
                        BootStage::AgentLaunching
                    } else {
                        BootStage::PtyStarting
                    })
                );
                Ok(())
            })
            .unwrap();
        }
    }
}
