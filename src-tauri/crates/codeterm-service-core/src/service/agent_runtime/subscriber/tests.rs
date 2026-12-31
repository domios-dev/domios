use super::*;
use crate::service::agent_runtime::model::RuntimeState;
use serde_json::{json, Value};

#[test]
fn crash_classification_precedes_requested_cleanup_exit() {
    assert!(unexpected_exit(None));
    assert!(unexpected_exit(Some(&RuntimeFailure::PipeEof)));
    assert!(unexpected_exit(Some(&RuntimeFailure::ProcessExited {
        code: Some(1),
        signal: None,
        stderr: "crash".into(),
        requested: false,
    })));
    assert!(!unexpected_exit(Some(&RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    })));
    assert!(!unexpected_exit(Some(&RuntimeFailure::Superseded)));
}

#[test]
fn teardown_preserves_degraded_reason_and_refuses_old_epoch() {
    let mut state = RuntimeState::unloaded(Some("own".into()));
    let epoch = state.begin();
    state.load(epoch, "own");
    let failure = RuntimeFailure::HookFailed("durable status write failed".into());
    state.degrade(epoch, &failure);
    let reason = state.snapshot().reason;
    let failure_code = state.snapshot().failure_code;
    assert!(!unload_retaining_degradation(
        &mut state,
        epoch + 1,
        &RuntimeFailure::PipeEof
    ));
    assert!(unload_retaining_degradation(
        &mut state,
        epoch,
        &RuntimeFailure::PipeEof
    ));
    assert!(matches!(state.phase, RuntimePhase::Degraded { .. }));
    assert_eq!(state.snapshot().reason, reason);
    assert_eq!(state.snapshot().failure_code, failure_code);
}

#[test]
fn teardown_preserves_unbound_start_code_and_bound_refusal() {
    use codeterm_plugin::agent_runtime::RuntimeFailureCode;

    for (thread, expected) in [
        (None, RuntimeFailureCode::RuntimeStartUnbound),
        (Some("own".into()), RuntimeFailureCode::ProviderRefused),
    ] {
        let mut state = RuntimeState::unloaded(thread);
        let epoch = state.begin();
        state.degrade(epoch, &RuntimeFailure::Refused("opaque refusal".into()));
        assert_eq!(state.failure_code, Some(expected));
        assert!(unload_retaining_degradation(
            &mut state,
            epoch,
            &RuntimeFailure::PipeEof
        ));
        assert_eq!(state.failure_code, Some(expected));
        assert!(matches!(state.phase, RuntimePhase::Degraded { .. }));
    }
}

#[test]
fn ordinary_pipe_exit_still_unloads_without_fabricating_a_degraded_state() {
    let mut state = RuntimeState::unloaded(Some("own".into()));
    let epoch = state.begin();
    state.load(epoch, "own");
    assert!(unload_retaining_degradation(
        &mut state,
        epoch,
        &RuntimeFailure::PipeEof
    ));
    assert!(matches!(state.phase, RuntimePhase::Unloaded { .. }));
    assert!(!unload_retaining_degradation(
        &mut state,
        epoch,
        &RuntimeFailure::PipeEof
    ));
}

#[test]
fn outstanding_request_bound_refuses_at_capacity() {
    assert!(!outstanding_bound_exceeded(0));
    assert!(!outstanding_bound_exceeded(MAX_OUTSTANDING_REQUESTS - 1));
    assert!(outstanding_bound_exceeded(MAX_OUTSTANDING_REQUESTS));
    assert!(outstanding_bound_exceeded(usize::MAX));
}

#[test]
fn unmapped_requests_get_correlated_error_decision() {
    let context = RuntimeContext {
        restricted_cli: None,
        thread_id: Some("own".into()),
        ..Default::default()
    };
    let id = RpcId::String("request".into());
    assert_eq!(
        unmapped_request_error(&context, &id, &[]).unwrap().code,
        -32601
    );
    let prompt = codeterm_types::pty::PendingPrompt {
        request_id: None,
        question: "opaque".into(),
        options: Vec::new(),
        sections: None,
        multi_select: None,
        submit_available: None,
        selected_values: None,
    };
    let own = AgentRuntimeEvent::Prompt {
        thread_id: "own".into(),
        request_id: id.clone(),
        prompt: prompt.clone(),
        permission: None,
        file_diffs: None,
        elicitation: None,
        outlives_turn: None,
    };
    assert!(unmapped_request_error(&context, &id, &[own]).is_none());
    let foreign = AgentRuntimeEvent::Prompt {
        thread_id: "foreign".into(),
        request_id: id.clone(),
        prompt: prompt.clone(),
        permission: None,
        file_diffs: None,
        elicitation: None,
        outlives_turn: None,
    };
    assert!(unmapped_request_error(&context, &id, &[foreign]).is_some());
    let unrelated = AgentRuntimeEvent::Prompt {
        thread_id: "own".into(),
        request_id: RpcId::Number(4),
        prompt,
        permission: None,
        file_diffs: None,
        elicitation: None,
        outlives_turn: None,
    };
    assert!(unmapped_request_error(&context, &id, &[unrelated]).is_some());
}

#[tokio::test]
async fn mock_runtime_unmapped_requests_reply_and_capacity_stays_bounded() {
    let mut scene = fixtures::scene();
    let process = scene.session.process.lock().clone().unwrap();
    start(
        scene.fixture.service.clone(),
        scene.session.provider.clone(),
        scene.session.clone(),
        process.clone(),
    );
    for (id, method, params) in [
        (json!("unknown"), "fixture/unknown", json!({})),
        (json!(8), "fixture/known", json!({"threadId":"foreign"})),
        (json!(9), "fixture/known", json!({"malformed":true})),
    ] {
        fixtures::write(
            &mut scene.peer,
            json!({"id":id,"method":method,"params":params}),
        )
        .await;
        let reply = fixtures::read(&mut scene.peer).await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["error"]["code"], -32601);
        assert!(scene.session.prompts.lock().is_empty());
    }
    {
        let mut pending = scene.session.prompts.lock();
        for id in 0..MAX_OUTSTANDING_REQUESTS {
            let request_id = RpcId::Number(id as i64);
            pending.insert(
                request_id.clone(),
                engine::OutstandingRequest {
                    request: PendingRuntimeRequest {
                        request_id,
                        method: "opaque".into(),
                        params: Value::Null,
                    },
                    prompt: None,
                    permission: None,
                    outlives_turn: false,
                },
            );
        }
    }
    fixtures::write(
        &mut scene.peer,
        json!({"id":"over-bound","method":"fixture/known","params":{}}),
    )
    .await;
    let reply = fixtures::read(&mut scene.peer).await;
    assert_eq!(reply["id"], "over-bound");
    assert_eq!(reply["error"]["code"], -32601);
    assert_eq!(scene.session.prompts.lock().len(), MAX_OUTSTANDING_REQUESTS);
    process.client.close(RuntimeFailure::Superseded);
}

#[test]
fn live_trace_origin_requires_current_own_turn_and_never_contains_body() {
    use crate::service::tab_chat::structured_sink::live_runtime_origin;
    let before = RuntimeContext {
        restricted_cli: None,
        tab_id: "opaque-live-tab".into(),
        epoch: 7,
        binding_nonce: "opaque-nonce".into(),
        thread_id: Some("opaque-thread".into()),
        active_turn_id: Some("opaque-turn".into()),
        ..Default::default()
    };
    let item = crate::agent::chat_types::ChatMsg {
        id: "opaque-item".into(),
        kind: "assistant".into(),
        content: "opaque-private-body".into(),
        tool_flow_id: Some("opaque-turn".into()),
        ..Default::default()
    };
    let origin = live_runtime_origin(true, &before, &before, "opaque-thread", &item).unwrap();
    assert_eq!(
        serde_json::to_value(origin).unwrap(),
        json!({"kind":"runtime_live","turn":"opaque-turn"})
    );
    assert!(live_runtime_origin(false, &before, &before, "opaque-thread", &item).is_none(),
        "default runtimeResponse/control/goal publication cannot mark even an exact active assistant live");
    for current in [
        RuntimeContext {
            restricted_cli: None,
            tab_id: "foreign".into(),
            ..before.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            epoch: 8,
            ..before.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            epoch: 0,
            ..before.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            binding_nonce: "foreign".into(),
            ..before.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            thread_id: Some("foreign".into()),
            ..before.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            active_turn_id: None,
            ..before.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            active_turn_id: Some("stale-turn".into()),
            ..before.clone()
        },
    ] {
        assert!(live_runtime_origin(true, &before, &current, "opaque-thread", &item).is_none());
    }
    assert!(live_runtime_origin(true, &before, &before, "foreign", &item).is_none());
    for stale in [
        crate::agent::chat_types::ChatMsg {
            tool_flow_id: None,
            ..item.clone()
        },
        crate::agent::chat_types::ChatMsg {
            tool_flow_id: Some("stale-turn".into()),
            ..item.clone()
        },
        crate::agent::chat_types::ChatMsg {
            inherited_from_session_id: Some("parent".into()),
            ..item.clone()
        },
    ] {
        assert!(live_runtime_origin(true, &before, &before, "opaque-thread", &stale).is_none());
    }
}

#[test]
fn cached_assistant_emit_has_no_live_diagnostic_provenance() {
    use crate::service::agent_runtime::transport::host_read;
    use codeterm_types::host_transcript::HostTranscriptRead;

    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let HostTranscriptRead::Page { page: initial } =
        host_read(&fixture.service, &tab, None).unwrap()
    else {
        panic!("the cached publisher must have an attached owner")
    };
    let cached = crate::agent::chat_types::ChatMsg {
        id: "opaque-cached-assistant".into(),
        kind: "assistant".into(),
        tool_flow_id: Some("opaque-current-turn".into()),
        ..Default::default()
    };
    let cached = session.cache.lock().reconcile(cached);
    crate::service::tab_chat::structured_sink::emit_cached_runtime_chat_msgs(
        fixture.service.ui.as_ref(),
        &tab,
        std::slice::from_ref(&cached),
        None,
        context.thread_id.as_deref(),
        Some(&context.binding_nonce),
    );
    let events: Vec<_> = fixture
        .ui
        .0
        .lock()
        .iter()
        .filter(|(name, _)| name == &format!("tab-chat-msg-{tab}"))
        .map(|(_, payload)| payload.clone())
        .collect();
    assert_eq!(events.len(), 1);
    assert!(events[0].get("diagnostic_live").is_none());
    assert_eq!(events[0]["transcript_change"]["epoch"], initial.epoch);
    assert_eq!(
        events[0]["transcript_change"]["upserts"][0]["id"],
        "opaque-cached-assistant"
    );
    assert_eq!(
        events[0]["transcript_change"]["upserts"][0],
        serde_json::to_value(&cached).unwrap()
    );
    let HostTranscriptRead::Page { page } = host_read(&fixture.service, &tab, None).unwrap() else {
        panic!("the cached publication must remain readable")
    };
    assert_eq!(page.epoch, initial.epoch);
    assert_eq!(page.rows, vec![cached]);
    assert_eq!(events[0]["transcript_change"]["revision"], page.revision);
}

#[test]
fn requested_stop_never_unloads_as_error_even_with_nonzero_exit_or_early_eof() {
    let eof_during_stop = observed_exit(None, Some(RuntimeFailure::PipeEof), true);
    assert!(!unexpected_exit(eof_during_stop.as_ref()));
    assert!(eof_during_stop
        .as_ref()
        .is_some_and(RuntimeFailure::is_requested_stop));

    let crash_before_stop = observed_exit(
        Some(RuntimeFailure::ProcessExited {
            code: Some(1),
            signal: None,
            stderr: "crash".into(),
            requested: false,
        }),
        Some(RuntimeFailure::PipeEof),
        true,
    );
    assert!(unexpected_exit(crash_before_stop.as_ref()));

    let unrequested_eof = observed_exit(None, Some(RuntimeFailure::PipeEof), false);
    assert!(unexpected_exit(unrequested_eof.as_ref()));

    let mut state = RuntimeState::unloaded(Some("own".into()));
    let epoch = state.begin();
    assert!(state.load(epoch, "own"));
    let requested = RuntimeFailure::ProcessExited {
        code: Some(1),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    assert!(unload_retaining_degradation(&mut state, epoch, &requested));
    let snapshot = state.snapshot();
    assert_eq!(snapshot.state, "unloaded");
    assert_eq!(snapshot.reason, None);
    assert_eq!(snapshot.failure_code, None);
}

#[tokio::test]
async fn start_failure_after_process_is_up_preserves_cause_code_and_retry_in_both_orders() {
    use codeterm_plugin::agent_runtime::RuntimeFailureCode;
    use codeterm_types::pty::BootStage;

    let requested_exit = RuntimeFailure::ProcessExited {
        code: Some(1),
        signal: None,
        stderr: String::new(),
        requested: true,
    };

    for finish_failure_first in [true, false] {
        // 1. Refused unbound start after process is up: keeps degraded state, reason, code, SpawnFailed.
        {
            let s = super::fixtures::scene();
            let tab = s.session.context.lock().tab_id.clone();
            let epoch = {
                let mut state = s.session.state.lock();
                state.thread_id = None;
                state.begin()
            };
            s.session.context.lock().epoch = epoch;
            s.session.context.lock().thread_id = None;
            s.fixture
                .service
                .mux
                .write()
                .get_tab_mut(&tab)
                .unwrap()
                .boot_stage = Some(BootStage::AgentLaunching);

            let reason = RuntimeFailure::Refused("account policy refused".into());
            let run_unload = || {
                if unload_retaining_degradation(&mut s.session.state.lock(), epoch, &requested_exit)
                {
                    engine::publish(&s.fixture.service, &tab, &s.session);
                }
            };
            if finish_failure_first {
                engine::recovery::finish_failure(
                    &s.fixture.service,
                    &tab,
                    &s.session,
                    epoch,
                    &reason,
                );
                run_unload();
            } else {
                run_unload();
                engine::recovery::finish_failure(
                    &s.fixture.service,
                    &tab,
                    &s.session,
                    epoch,
                    &reason,
                );
            }

            let target = s.fixture.service.mux.read().get_tab(&tab).unwrap().clone();
            let published = target.agent_runtime_state.expect("published runtime state");
            assert_eq!(
                published["state"], "degraded",
                "order={finish_failure_first}"
            );
            assert_eq!(
                published["failureCode"],
                serde_json::json!(RuntimeFailureCode::RuntimeStartUnbound),
                "order={finish_failure_first}"
            );
            assert!(
                published["reason"]
                    .as_str()
                    .is_some_and(|text| text.contains("account policy refused")),
                "order={finish_failure_first} published={published}"
            );
            assert_eq!(
                target.boot_stage,
                Some(BootStage::SpawnFailed),
                "order={finish_failure_first}"
            );
        }

        // 2. Timed-out start with exhausted recovery budget: keeps Deadline code, BudgetExhausted restoreState, SpawnFailed.
        {
            let s = super::fixtures::scene();
            let tab = s.session.context.lock().tab_id.clone();
            let epoch = s.session.state.lock().begin();
            s.session.context.lock().epoch = epoch;
            s.session.recovery.set_exhausted_for_test(3, 3);
            s.fixture
                .service
                .mux
                .write()
                .get_tab_mut(&tab)
                .unwrap()
                .boot_stage = Some(BootStage::AgentLaunching);

            let reason = RuntimeFailure::Deadline;
            let run_unload = || {
                if unload_retaining_degradation(&mut s.session.state.lock(), epoch, &requested_exit)
                {
                    engine::publish(&s.fixture.service, &tab, &s.session);
                }
            };
            if finish_failure_first {
                engine::recovery::finish_failure(
                    &s.fixture.service,
                    &tab,
                    &s.session,
                    epoch,
                    &reason,
                );
                run_unload();
            } else {
                run_unload();
                engine::recovery::finish_failure(
                    &s.fixture.service,
                    &tab,
                    &s.session,
                    epoch,
                    &reason,
                );
            }

            let target = s.fixture.service.mux.read().get_tab(&tab).unwrap().clone();
            let published = target.agent_runtime_state.expect("published runtime state");
            assert_eq!(
                published["state"], "degraded",
                "order={finish_failure_first}"
            );
            assert_eq!(
                published["failureCode"],
                serde_json::json!(RuntimeFailureCode::Deadline),
                "order={finish_failure_first}"
            );
            assert_eq!(
                published["restoreState"]["kind"], "budget_exhausted",
                "order={finish_failure_first} published={published}"
            );
            assert_eq!(published["restoreState"]["attempts"], 3);
            assert_eq!(published["restoreState"]["limit"], 3);
            assert_eq!(
                target.boot_stage,
                Some(BootStage::SpawnFailed),
                "order={finish_failure_first}"
            );
        }

        // 3. Sign-in required after process is up: keeps LoginPending and AuthenticationRequired code.
        {
            let s = super::fixtures::scene();
            let tab = s.session.context.lock().tab_id.clone();
            let epoch = s.session.state.lock().begin();
            s.session.context.lock().epoch = epoch;
            s.fixture
                .service
                .mux
                .write()
                .get_tab_mut(&tab)
                .unwrap()
                .boot_stage = Some(BootStage::AgentLaunching);

            let reason = RuntimeFailure::SignInRequired;
            let run_unload = || {
                if unload_retaining_degradation(&mut s.session.state.lock(), epoch, &requested_exit)
                {
                    engine::publish(&s.fixture.service, &tab, &s.session);
                }
            };
            if finish_failure_first {
                engine::recovery::finish_failure(
                    &s.fixture.service,
                    &tab,
                    &s.session,
                    epoch,
                    &reason,
                );
                run_unload();
            } else {
                run_unload();
                engine::recovery::finish_failure(
                    &s.fixture.service,
                    &tab,
                    &s.session,
                    epoch,
                    &reason,
                );
            }

            let target = s.fixture.service.mux.read().get_tab(&tab).unwrap().clone();
            let published = target.agent_runtime_state.expect("published runtime state");
            assert_eq!(
                published["state"], "loginPending",
                "order={finish_failure_first} published={published}"
            );
            assert_eq!(
                s.session.state.lock().failure_code,
                Some(RuntimeFailureCode::AuthenticationRequired),
                "order={finish_failure_first}"
            );
            assert_ne!(
                target.boot_stage,
                Some(BootStage::SpawnFailed),
                "order={finish_failure_first}"
            );
        }
    }
}

#[test]
fn delayed_exit_journal_write_does_not_clobber_restarted_epoch_login_and_prompt() {
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    crate::async_runtime::block_on(async {
        let scene = super::fixtures::scene();
        let svc = scene.fixture.service.clone();
        let session = scene.session.clone();
        let tab = session.context.lock().tab_id.clone();
        let old_process = session.process.lock().clone().unwrap();
        {
            let mut mux = svc.mux.write();
            mux.get_tab_mut(&tab)
                .unwrap()
                .provider_signals
                .background
                .running
                .insert("bg-1".into(), "running".into());
        }

        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let locker_journal = svc.lifecycle_journal.clone();
        let locker = std::thread::spawn(move || {
            locker_journal.with_writer_held_for_test(|| {
                locked_tx.send(()).unwrap();
                let _ = release_rx.recv_timeout(Duration::from_secs(5));
            });
        });
        locked_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("lifecycle journal writer lock must be acquired");

        let mut changes = session.control_changes.subscribe();
        let sub = super::start(
            svc.clone(),
            session.provider.clone(),
            session.clone(),
            old_process.clone(),
        );
        old_process.stop();
        drop(scene.peer);

        // invalidate_runtime_session fires control_changes right before teardown drops session.gate
        // and enters the blocked append_minted journal write.
        tokio::time::timeout(Duration::from_secs(5), changes.changed())
            .await
            .expect("timed out waiting for old subscriber teardown signal")
            .unwrap();
        let gate = tokio::time::timeout(Duration::from_secs(5), session.gate.acquire())
            .await
            .expect("session.gate must be released before blocking exit journal write")
            .unwrap();
        assert!(
            !sub.is_finished(),
            "old subscriber must still be blocked on the held journal write"
        );
        assert!(
            !session.thread_loaded.load(Ordering::Acquire),
            "old epoch teardown must finish before releasing session.gate"
        );

        // Mount epoch 2 under session.gate with an active login and an open prompt.
        let (new_host, _new_peer) = tokio::io::duplex(4096);
        let (read, write) = tokio::io::split(new_host);
        let new_process = Arc::new(Process::for_test(super::super::rpc::Client::attach(
            read, write,
        )));
        let epoch2 = {
            let mut state = session.state.lock();
            let epoch2 = state.begin();
            state.load(epoch2, "thread");
            epoch2
        };
        session.context.lock().epoch = epoch2;
        session.thread_loaded.store(true, Ordering::Release);
        session.process.lock().replace(new_process);
        session.login.lock().login = Some(RuntimeLoginState {
            instructions: None,
            code_input: None,
            status: RuntimeLoginStatus::Pending,
            method: Some(RuntimeLoginMethod::ApiKey),
            login_id: Some("epoch2-login".into()),
            url: None,
            user_code: None,
            expires_at_ms: None,
            error: None,
        });
        let prompt_id = RpcId::String("epoch2-prompt".into());
        session.prompts.lock().insert(
            prompt_id.clone(),
            engine::OutstandingRequest {
                request: PendingRuntimeRequest {
                    request_id: prompt_id.clone(),
                    method: "fixture/prompt".into(),
                    params: json!({}),
                },
                prompt: None,
                permission: None,
                outlives_turn: false,
            },
        );
        drop(gate);

        let _ = release_tx.send(());
        locker.join().unwrap();
        tokio::time::timeout(Duration::from_secs(5), sub)
            .await
            .expect("old subscriber must finish once the journal write is released")
            .unwrap();

        assert_eq!(session.context.lock().epoch, epoch2);
        assert!(matches!(session.state.lock().phase, RuntimePhase::Ready));
        assert!(session.thread_loaded.load(Ordering::Acquire));
        assert_eq!(
            session
                .login
                .lock()
                .login
                .as_ref()
                .and_then(|login| login.login_id.as_deref()),
            Some("epoch2-login"),
            "old subscriber resuming after journal write must not clear epoch 2 login"
        );
        assert!(
            session.prompts.lock().contains_key(&prompt_id),
            "old subscriber resuming after journal write must not clear epoch 2 prompt"
        );
    });
}
