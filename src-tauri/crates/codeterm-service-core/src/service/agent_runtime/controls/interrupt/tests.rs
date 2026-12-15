use super::*;
use codeterm_plugin::agent_runtime::{RuntimeActiveTurn, RuntimeThreadParent};
use std::future::Future;

fn context() -> RuntimeContext {
    RuntimeContext {
        restricted_cli: None,
        host_owned: Default::default(),
        epoch: 7,
        binding_nonce: "nonce".into(),
        thread_id: Some("root".into()),
        active_turn_id: Some("root-turn".into()),
        active_turns: vec![RuntimeActiveTurn {
            thread_id: "child".into(),
            turn_id: "child-turn".into(),
            parent_thread_id: Some("root".into()),
            control_turn_id: None,
        }],
        thread_parents: vec![RuntimeThreadParent {
            thread_id: "child".into(),
            parent_thread_id: "root".into(),
        }],
        ..Default::default()
    }
}

#[test]
fn captured_root_and_descendants_require_every_exact_completion() {
    let context = context();
    let target = InterruptTarget::capture(&context).unwrap();
    assert_eq!(target.turns.len(), 2);
    assert_eq!(
        target.state(&context, &RuntimePhase::Ready, |_, _| false),
        CompletionState::Waiting
    );
    assert_eq!(
        target.state(&context, &RuntimePhase::Ready, |thread, _| thread == "root"),
        CompletionState::Waiting
    );
    assert_eq!(
        target.state(&context, &RuntimePhase::Ready, |_, _| true),
        CompletionState::Waiting
    );
    let mut retired = context.clone();
    retired.active_turn_id = None;
    assert_eq!(
        target.state(&retired, &RuntimePhase::Ready, |_, _| true),
        CompletionState::Waiting
    );
    retired.active_turns.clear();
    assert_eq!(
        target.state(&retired, &RuntimePhase::Ready, |_, _| true),
        CompletionState::Complete
    );
    retired.active_turn_id = Some("next-root-turn".into());
    retired.active_turns.push(RuntimeActiveTurn {
        thread_id: "child".into(),
        turn_id: "next-child-turn".into(),
        parent_thread_id: Some("root".into()),
        control_turn_id: None,
    });
    assert_eq!(
        target.state(&retired, &RuntimePhase::Ready, |_, _| true),
        CompletionState::Complete
    );
}

#[test]
fn stop_without_a_live_turn_clears_stale_working_state_and_returns_not_working() {
    let (fixture, id) = super::super::tests::runtime_fixture();
    crate::async_runtime::block_on(async {
        let session = engine::ensure(&fixture.service, &id).await.unwrap();
        session.state.lock().working(false, 1, None);
        engine::publish(&fixture.service, &id, &session);
        let live = crate::agent::state_verdict::live_state_for_runtime(
            &codeterm_plugin::agent_runtime::RuntimeTurnState::Working,
            None,
            Some("stale command"),
        );
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&id)
            .unwrap()
            .agent_state = Some(live);
        assert!(session.context.lock().active_turn_id.is_none());
        assert!(session.context.lock().active_turns.is_empty());
        let result =
            crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), id.clone())
                .await
                .unwrap();
        assert_eq!(
            result,
            serde_json::json!({"ok":true,"stopped":false,"reason":"not_working","status":"idle","route":"runtime"})
        );
        assert!(session.state.lock().active_turn_started_at_ms.is_none());
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert_eq!(
            tab.agent_state.as_ref().unwrap().state,
            codeterm_types::pty::TimelineState::Idle
        );
        assert!(tab.agent_state.as_ref().unwrap().status_line.is_none());
        assert!(tab.agent_runtime_state.as_ref().unwrap()["active_turn_started_at_ms"].is_null());
    });
}

#[test]
fn captured_current_root_turn_replaces_a_stale_roster_entry() {
    let mut context = context();
    context.active_turns.push(RuntimeActiveTurn {
        thread_id: "root".into(),
        turn_id: "stale-root-turn".into(),
        parent_thread_id: None,
        control_turn_id: None,
    });
    let target = InterruptTarget::capture(&context).unwrap();
    assert_eq!(
        target
            .turns
            .iter()
            .filter(|turn| turn.thread_id == "root")
            .map(|turn| turn.turn_id.as_str())
            .collect::<Vec<_>>(),
        vec!["root-turn"]
    );
}

#[test]
fn superseded_epoch_and_unload_never_report_completion() {
    let context = context();
    let target = InterruptTarget::capture(&context).unwrap();
    let mut newer = context.clone();
    newer.epoch += 1;
    assert_eq!(
        target.state(&newer, &RuntimePhase::Ready, |_, _| true),
        CompletionState::Superseded
    );
    newer = context.clone();
    newer.binding_nonce = "other".into();
    assert_eq!(
        target.state(&newer, &RuntimePhase::Ready, |_, _| true),
        CompletionState::Superseded
    );
    assert_eq!(
        target.state(
            &context,
            &RuntimePhase::Unloaded { reason: None },
            |_, _| true
        ),
        CompletionState::Unloaded
    );
}

#[test]
fn mock_runtime_interrupt_waits_for_events_and_deadline_degrades_without_idle() {
    let (fixture, id) = super::super::tests::runtime_fixture();
    fixture
        .service
        .agent_switch_model_with_restart_fallback(
            &id,
            "target",
            None,
            None,
            crate::service::agent_runtime::model::ModelSwitchOptions {
                service_tier: None,
                force: false,
                restart_resume: false,
            },
        )
        .unwrap();
    let session = engine::for_tab(&id).unwrap();
    let process = session.process.lock().clone().unwrap();
    crate::async_runtime::block_on(async {
        let mut context = session.context.lock().clone();
        context.active_turn_id = Some("root-turn".into());
        context.active_turns.push(RuntimeActiveTurn {
            thread_id: "child".into(),
            turn_id: "child-turn".into(),
            parent_thread_id: Some("own-thread".into()),
            control_turn_id: None,
        });
        context.thread_parents.push(RuntimeThreadParent {
            thread_id: "child".into(),
            parent_thread_id: "own-thread".into(),
        });
        *session.context.lock() = context.clone();
        let target = InterruptTarget::capture(&context).unwrap();
        let mut changes = session.control_changes.subscribe();
        let mut ended = process.ended.clone();
        let waiting = wait(
            &fixture.service,
            &session,
            &target,
            &mut changes,
            &mut ended,
            Duration::from_secs(1),
        );
        tokio::pin!(waiting);
        std::future::poll_fn(|cx| {
            assert!(waiting.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        engine::record_completed_turn(&session, "own-thread", Some("root-turn"));
        std::future::poll_fn(|cx| {
            assert!(waiting.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        engine::record_completed_turn(&session, "child", Some("child-turn"));
        std::future::poll_fn(|cx| {
            assert!(waiting.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        session.context.lock().active_turn_id = None;
        session.control_changes.send_replace(());
        std::future::poll_fn(|cx| {
            assert!(waiting.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        session.context.lock().active_turns.clear();
        session.control_changes.send_replace(());
        waiting.await.unwrap();
    });
    {
        let mut context = session.context.lock();
        context.active_turn_id = Some("reply-turn".into());
        context
            .active_turns
            .retain(|turn| turn.thread_id != "own-thread");
        context.active_turns.push(RuntimeActiveTurn {
            thread_id: "own-thread".into(),
            turn_id: "reply-turn".into(),
            parent_thread_id: None,
            control_turn_id: None,
        });
    }
    super::interrupt(&fixture.service, &id).unwrap();
    assert!(session
        .completions
        .lock()
        .contains("own-thread", "reply-turn"));
    crate::async_runtime::block_on(async {
        session.context.lock().active_turn_id = Some("never-completes".into());
        let target = InterruptTarget::capture(&session.context.lock()).unwrap();
        let mut changes = session.control_changes.subscribe();
        let mut ended = process.ended.clone();
        session.context.lock().epoch += 1;
        assert!(matches!(
            wait(
                &fixture.service,
                &session,
                &target,
                &mut changes,
                &mut ended,
                Duration::from_secs(1)
            )
            .await,
            Err(RuntimeFailure::Superseded)
        ));
        session.context.lock().epoch = target.epoch;
        session.state.lock().phase = RuntimePhase::Unloaded {
            reason: Some("fixture unload".into()),
        };
        assert!(wait(
            &fixture.service,
            &session,
            &target,
            &mut changes,
            &mut ended,
            Duration::from_secs(1)
        )
        .await
        .is_err());
        session.state.lock().phase = RuntimePhase::Ready;
        let pending = fixture
            .service
            .chat_send_ledger
            .try_start(&id, "opaque uncertain input", None)
            .unwrap();
        assert!(fixture.service.chat_send_ledger.bind_rpc_send(
            &pending.send_id,
            crate::service::chat_send_transaction::SendLiveBinding {
                session_id: Some("own-thread".into()),
                binding_nonce: Some("own-nonce".into())
            }
        ));
        fixture
            .service
            .chat_send_ledger
            .mark_rpc_uncertain(&pending.send_id);
        let prior = fixture
            .service
            .chat_send_ledger
            .status(&pending.send_id)
            .unwrap()
            .state;
        assert!(wait(
            &fixture.service,
            &session,
            &target,
            &mut changes,
            &mut ended,
            Duration::ZERO
        )
        .await
        .is_err());
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&pending.send_id)
                .unwrap()
                .state,
            prior
        );
        assert!(matches!(
            session.state.lock().phase,
            RuntimePhase::Degraded { .. }
        ));
        assert!(session.context.lock().active_turn_id.is_none());
    });
    engine::stop_blocking(&fixture.service, &id).unwrap();
}

#[test]
fn stop_with_no_provider_turn_settles_at_once_without_interrupt_or_degrade() {
    use crate::service::agent_runtime::{
        engine::test_support::runtime_fixture_turn_scoped, turn_requests::tests as turn_fixture,
    };
    use std::{
        pin::Pin,
        task::{Context, Poll, Waker},
    };
    use tokio::io::{AsyncBufRead, BufReader};
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(turn_fixture::SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    crate::async_runtime::block_on(async {
        super::super::super::subscriber::publish_events(
            &fixture.service,
            &session,
            epoch,
            vec![
                codeterm_plugin::agent_runtime::AgentRuntimeEvent::TurnState {
                    thread_id: thread,
                    turn_id: Some("no-prompt-behind-this".into()),
                    parent_thread_id: None,
                    state: codeterm_plugin::agent_runtime::RuntimeTurnState::Working,
                    detail: None,
                    status_line: None,
                    started_at: None,
                    completed_at: None,
                },
            ],
            1,
        )
        .await
        .unwrap();
        assert!(session.context.lock().active_turn_id.is_some());
        let result =
            crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone())
                .await
                .unwrap();
        assert_eq!(
            result,
            serde_json::json!({"ok":true,"stopped":false,"reason":"not_working","status":"idle","route":"runtime"})
        );
    });
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(session.state.lock().active_turn_started_at_ms.is_none());
    assert!(matches!(session.state.lock().phase, RuntimePhase::Ready));
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_state
            .as_ref()
            .unwrap()
            .state,
        codeterm_types::pty::TimelineState::Idle
    );
    let mut peer = BufReader::new(peer);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "no interrupt reaches a provider that has no turn"
    );
}

#[test]
fn before_first_update_interrupt_requires_declaration_and_exact_outstanding_submit() {
    for (declared, outstanding, invoked) in [
        (false, true, false),
        (true, false, false),
        (true, true, true),
    ] {
        let (fixture, id) = super::super::tests::runtime_fixture_with_interrupt(declared);
        crate::async_runtime::block_on(async {
            let session = engine::ensure(&fixture.service, &id).await.unwrap();
            let context = session.context.lock().clone();
            assert!(context.active_turn_id.is_none());
            session.context.lock().provider_settings["interruptProbe"] = serde_json::json!(true);
            if outstanding {
                let status = fixture
                    .service
                    .chat_send_ledger
                    .try_start_scoped_with_normalization(
                        &id,
                        "opaque",
                        None,
                        None,
                        Default::default(),
                    )
                    .unwrap();
                assert!(fixture.service.chat_send_ledger.bind_rpc_send(
                    &status.send_id,
                    crate::service::chat_send_transaction::SendLiveBinding {
                        session_id: context.thread_id.clone(),
                        binding_nonce: Some(context.binding_nonce.clone())
                    }
                ));
                session.context.lock().claimed_sends.push(
                    codeterm_plugin::agent_runtime::ClaimedSend {
                        send_id: status.send_id,
                        thread_id: context.thread_id.unwrap(),
                        input: codeterm_plugin::agent_runtime::TurnInput {
                            text: "opaque".into(),
                            attachments: Vec::new(),
                        },
                    },
                );
            }
            let captured = session.context.lock().clone();
            assert!(!before_first_turn(
                &fixture.service,
                &session,
                &RuntimeContext {
                    epoch: captured.epoch + 1,
                    ..captured.clone()
                }
            ));
            assert!(!before_first_turn(
                &fixture.service,
                &session,
                &RuntimeContext {
                    binding_nonce: "foreign".into(),
                    ..captured.clone()
                }
            ));
            assert!(!before_first_turn(
                &fixture.service,
                &session,
                &RuntimeContext {
                    thread_id: Some("foreign".into()),
                    ..captured.clone()
                }
            ));
            assert_eq!(
                before_first_turn(&fixture.service, &session, &captured),
                declared && outstanding
            );
            let result = crate::service::stop_execution::stop_agent_turn(
                fixture.service.clone(),
                id.clone(),
            )
            .await
            .unwrap();
            assert_eq!(result["stopped"], serde_json::json!(invoked));
            assert_eq!(
                session.context.lock().settings.effort.as_deref() == Some("high"),
                invoked
            );
        });
    }
}

#[tokio::test]
async fn declared_cancel_without_reply_settles_interrupted_after_one_grace() {
    use crate::service::agent_runtime::{
        engine::test_support::runtime_fixture_turn_scoped, turn_requests::tests as turn_fixture,
    };
    use tokio::io::{AsyncBufReadExt, BufReader};
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(turn_fixture::SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let operation = turn_fixture::operation(&session.context.lock());
    let (accepted, receipt) = tokio::sync::oneshot::channel();
    let submit = async {
        let (result, _) = engine::run_submit(&fixture.service, &session, &process, operation).await;
        assert!(matches!(
            result,
            Ok(RuntimeResult::TurnAccepted { .. }) | Err(RuntimeFailure::WrittenAwaitingEvidence)
        ));
        accepted.send(()).unwrap();
    };
    let server = async {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        turn_fixture::accept(&fixture.service, &session).await;
        receipt.await.unwrap();
        let context = session.context.lock().clone();
        let target = InterruptTarget::capture(&context).unwrap();
        let mut changes = session.control_changes.subscribe();
        let mut ended = process.ended.clone();
        let result = engine::run(
            &fixture.service,
            &session.provider,
            &session,
            &process,
            RuntimeOperation::Interrupt {
                thread_id: context.thread_id.clone().unwrap(),
                active_turn_id: context.active_turn_id.clone(),
            },
        )
        .await
        .unwrap();
        assert!(matches!(result, RuntimeResult::Done));
        line.clear();
        peer.read_line(&mut line).await.unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&line).unwrap()["method"],
            "fixture/cancel"
        );
        tokio::time::pause();
        let (result, ()) = tokio::join!(biased;
            wait(&fixture.service,&session,&target,&mut changes,&mut ended,Duration::from_secs(30)),
            async {tokio::time::advance(Duration::from_secs(31)).await;},
        );
        assert!(result.is_ok());
        assert!(session.context.lock().active_turn_id.is_none());
        assert!(session
            .completions
            .lock()
            .contains(context.thread_id.as_deref().unwrap(), "turn"));
        assert!(session
            .cache
            .lock()
            .snapshot()
            .iter()
            .any(|row| row.content.contains("cancel grace expired")));
        peer
    };
    let ((), _peer) = tokio::join!(submit, server);
}

#[test]
fn an_interrupt_claim_is_exclusive_per_tab_until_released() {
    let first = InterruptClaim::take("claim-tab").unwrap();
    assert!(InterruptClaim::take("claim-tab").is_none());
    assert!(InterruptClaim::take("other-claim-tab").is_some());
    drop(first);
    assert!(InterruptClaim::take("claim-tab").is_some());
}

#[test]
fn a_repeated_stop_during_the_grace_gets_the_pending_outcome_and_sends_no_second_interrupt() {
    use crate::service::agent_runtime::{
        engine::test_support::runtime_fixture_turn_scoped, turn_requests::tests as turn_fixture,
    };
    use serde_json::{json, Value};
    use std::{
        pin::Pin,
        task::{Context, Poll, Waker},
    };
    use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(turn_fixture::SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let (cancel_written, cancel_seen) = tokio::sync::oneshot::channel::<()>();
    let (release, released) = tokio::sync::oneshot::channel::<()>();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let prompt: Value = serde_json::from_str(&line).unwrap();
        line.clear();
        peer.read_line(&mut line).await.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&line).unwrap()["method"],
            "fixture/cancel"
        );
        cancel_written.send(()).unwrap();
        released.await.unwrap();
        let reply = json!({"id":prompt["id"],"result":{"stopReason":"cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        peer
    });
    let operation = turn_fixture::operation(&session.context.lock());
    let (_, written) = crate::async_runtime::block_on(engine::run_submit(
        &fixture.service,
        &session,
        &process,
        operation,
    ));
    assert!(written);
    crate::async_runtime::block_on(async {
        let first = crate::async_runtime::spawn(crate::service::stop_execution::stop_agent_turn(
            fixture.service.clone(),
            tab.clone(),
        ));
        cancel_seen.await.unwrap();
        let repeated =
            crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone())
                .await
                .unwrap();
        assert_eq!(
            repeated,
            json!({"ok":true,"stopped":false,"reason":"interrupt_unconfirmed","route":"runtime"})
        );
        release.send(()).unwrap();
        assert_eq!(first.await.unwrap().unwrap()["stopped"], json!(true));
    });
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(matches!(session.state.lock().phase, RuntimePhase::Ready));
    let mut peer = crate::async_runtime::block_on(server).unwrap();
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "the repeated stop writes nothing"
    );
}

#[test]
fn a_late_interrupt_only_reaches_the_work_its_press_meant() {
    let session = Some((7, "nonce".to_owned(), Some("thread".to_owned())));
    let press = |turns: &[&str], sends: &[&str]| StopPress {
        session: session.clone(),
        turns: turns.iter().map(|id| (*id).to_owned()).collect(),
        sends: sends.iter().map(|id| (*id).to_owned()).collect(),
    };
    let ended = Some(InterruptDropped::TurnEnded);
    let changed = Some(InterruptDropped::TurnChanged);
    let turn_a = press(&["a"], &[]);
    assert_eq!(turn_a.dropped(&press(&["a"], &[]), Some("a")), None);
    assert_eq!(turn_a.dropped(&press(&["a"], &[]), None), None);
    assert_eq!(turn_a.dropped(&press(&[], &[]), None), ended);
    assert_eq!(turn_a.dropped(&press(&["b"], &[]), Some("b")), changed);
    assert_eq!(turn_a.dropped(&press(&["a", "b"], &[]), Some("b")), changed);
    let before_first = press(&[], &["send"]);
    assert_eq!(
        before_first.dropped(&press(&["a"], &["send"]), Some("a")),
        None
    );
    assert_eq!(before_first.dropped(&press(&[], &[]), None), ended);
    assert_eq!(
        before_first.dropped(&press(&["b"], &[]), Some("b")),
        changed
    );
    let nothing = press(&[], &[]);
    assert_eq!(nothing.dropped(&press(&[], &[]), None), None);
    assert_eq!(nothing.dropped(&press(&["b"], &[]), Some("b")), changed);
    let mut replaced = press(&["a"], &[]);
    replaced.session = Some((8, "nonce".to_owned(), Some("thread".to_owned())));
    assert_eq!(turn_a.dropped(&replaced, Some("a")), changed);
}

#[test]
fn a_stop_pending_on_a_busy_gate_sends_no_cancel_to_a_turn_that_started_after_it() {
    use crate::service::agent_runtime::{
        engine::test_support::runtime_fixture_turn_scoped, turn_requests::tests as turn_fixture,
    };
    use serde_json::{json, Value};
    use std::{
        pin::Pin,
        task::{Context, Poll, Waker},
    };
    use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
    let source = turn_fixture::SOURCE.replace("turnId:'turn'", "turnId:op.sendId");
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let (finish_first, first_finishes) = tokio::sync::oneshot::channel::<()>();
    let (second_written, second_seen) = tokio::sync::oneshot::channel::<()>();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let prompt: Value = serde_json::from_str(&line).unwrap();
        first_finishes.await.unwrap();
        let reply = json!({"id":prompt["id"],"result":{"stopReason":"end_turn"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        peer.read_line(&mut line).await.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&line).unwrap()["method"],
            "fixture/submit"
        );
        second_written.send(()).unwrap();
        peer
    });
    let submit = |send: &str| {
        let mut operation = turn_fixture::operation(&session.context.lock());
        if let RuntimeOperation::SubmitTurn { send_id, .. } = &mut operation {
            *send_id = send.into();
        }
        let (_, written) = crate::async_runtime::block_on(engine::run_submit(
            &fixture.service,
            &session,
            &process,
            operation,
        ));
        assert!(written);
    };
    submit("first");
    let press = StopPress::at_press(&fixture.service, &tab);
    assert!(press.is_some());
    let gate = session.gate.try_acquire().unwrap();
    let stopping = {
        let (svc, tab) = (fixture.service.clone(), tab.clone());
        crate::async_runtime::spawn_blocking(move || interrupt_pressed(&svc, &tab, press))
    };
    let mut changes = session.control_changes.subscribe();
    finish_first.send(()).unwrap();
    crate::async_runtime::block_on(async {
        while session.context.lock().active_turn_id.is_some()
            || !session.turn_requests.lock().is_empty()
        {
            changes.changed().await.unwrap();
        }
    });
    submit("second");
    crate::async_runtime::block_on(second_seen).unwrap();
    drop(gate);
    assert_eq!(
        crate::async_runtime::block_on(stopping).unwrap().unwrap(),
        InterruptOutcome::Dropped(InterruptDropped::TurnChanged)
    );
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("second")
    );
    assert!(matches!(session.state.lock().phase, RuntimePhase::Ready));
    let mut peer = crate::async_runtime::block_on(server).unwrap();
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "no cancel reaches the new turn"
    );
}

#[test]
fn failed_tool_capture_never_settles_stop_as_stopped() {
    let failed = || Err::<Option<u8>, _>(RuntimeFailure::Refused("snapshot exceeds 256".into()));
    let error = tool_settlement(failed(), false).unwrap_err();
    assert!(error.to_string().contains("snapshot exceeds 256"));
    assert!(matches!(tool_settlement(failed(), true), Ok(None)));
    assert!(matches!(tool_settlement(Ok(Some(3u8)), false), Ok(Some(3))));
    assert!(matches!(tool_settlement(Ok(None::<u8>), false), Ok(None)));
}

#[test]
fn control_turn_id_is_tracked_for_interrupt_addressing_while_completion_waits_for_outer_turn() {
    use super::super::super::events::{observe, RuntimeEvent};
    use codeterm_plugin::agent_runtime::RuntimeTurnState;

    let mut ctx = RuntimeContext {
        epoch: 7,
        binding_nonce: "nonce".into(),
        thread_id: Some("root".into()),
        active_turn_id: Some("outer".into()),
        active_turns: vec![RuntimeActiveTurn {
            thread_id: "root".into(),
            turn_id: "outer".into(),
            parent_thread_id: None,
            control_turn_id: None,
        }],
        ..Default::default()
    };

    // Inner sub-turn attaches control_turn_id without replacing outer turn_id.
    observe(
        &mut ctx,
        &RuntimeEvent::ControlTurnUpdated {
            thread_id: "root".into(),
            turn_id: "outer".into(),
            control_turn_id: Some("inner".into()),
        },
    );
    assert_eq!(ctx.active_turn_id.as_deref(), Some("outer"));
    assert_eq!(ctx.active_turns[0].turn_id, "outer");
    assert_eq!(
        ctx.active_turns[0].control_turn_id.as_deref(),
        Some("inner")
    );

    // A status update on the same outer turn preserves control_turn_id.
    observe(
        &mut ctx,
        &RuntimeEvent::TurnUpdated {
            thread_id: "root".into(),
            turn_id: Some("outer".into()),
            state: RuntimeTurnState::Working,
            detail: None,
            status_line: Some("Reviewing".into()),
            started_at: None,
            completed_at: None,
            parent_thread_id: None,
        },
    );
    assert_eq!(
        ctx.active_turns[0].control_turn_id.as_deref(),
        Some("inner")
    );

    // InterruptTarget preserves control_turn_id for wire addressing while waiting on outer turn completion.
    let target = InterruptTarget::capture(&ctx).unwrap();
    assert_eq!(target.turns.len(), 1);
    assert_eq!(target.turns[0].turn_id, "outer");
    assert_eq!(target.turns[0].control_turn_id.as_deref(), Some("inner"));
    assert_eq!(
        target.state(&ctx, &RuntimePhase::Ready, |_, turn| turn == "inner"),
        CompletionState::Waiting
    );

    // Clearing control_turn_id drops the inner address while outer remains active.
    observe(
        &mut ctx,
        &RuntimeEvent::ControlTurnUpdated {
            thread_id: "root".into(),
            turn_id: "outer".into(),
            control_turn_id: None,
        },
    );
    assert_eq!(ctx.active_turns[0].control_turn_id, None);
    let after_clear = InterruptTarget::capture(&ctx).unwrap();
    assert_eq!(after_clear.turns[0].control_turn_id, None);
}

#[test]
fn stop_releases_session_gate_before_transcript_persist() {
    use crate::multiplexer::types::TabBacking;
    use crate::service::tab_chat::chatbackend_history::ChatBackendHistory;
    use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeTurnDetail, RuntimeTurnState};
    use serde_json::{json, Value};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    const INTERRUPT_SOURCE: &str = r#"
    module.exports = {
      runtimePlan(ctx, op) {
        if (op.kind === 'interrupt') {
          return {action:{kind:'request',call:{method:'fixture/interrupt',params:{threadId:op.threadId,turnId:op.activeTurnId},target:{threadId:op.threadId,turnId:op.activeTurnId}}},state:null};
        }
        return {action:{kind:'request',call:{method:'fixture/submit',params:op}},state:null};
      },
      runtimeResponse(ctx, op) {
        if (op.kind === 'interrupt') return {kind:'complete',result:{kind:'done'}};
        return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId}};
      },
      runtimeReduce(ctx, state) { return {state,events:[]}; }
    };
    "#;

    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(INTERRUPT_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let thread = format!("persist-gate-{}", uuid::Uuid::new_v4());
    let provider = session.provider.clone();
    session.context.lock().thread_id = Some(thread.clone());
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_session_id = Some(thread.clone());
        target.backing = TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
    }
    let epoch = session.context.lock().epoch;
    crate::async_runtime::block_on(super::super::super::subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: thread.clone(),
            turn_id: Some("running-turn".into()),
            parent_thread_id: None,
            state: RuntimeTurnState::Working,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
        }],
        1,
    ))
    .unwrap();

    // Hold the shared transcript history mutex in a background OS thread so transcript::persist
    // blocks without holding any parking_lot guard across an await point.
    let (locked_tx, locked_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let lock_provider = provider.clone();
    let lock_thread_id = thread.clone();
    let locker = std::thread::spawn(move || {
        let shared = ChatBackendHistory::runtime_fallback_shared(&lock_provider, &lock_thread_id);
        let _guard = shared.lock();
        locked_tx.send(()).unwrap();
        let _ = release_rx.recv_timeout(Duration::from_secs(5));
    });
    locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("transcript history lock acquired");

    let (idle_tx, idle_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        let bytes = tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for fixture/interrupt")
            .unwrap();
        assert!(bytes > 0, "peer EOF waiting for fixture/interrupt");
        let req: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(req["method"], "fixture/interrupt");
        let reply = json!({"id": req["id"], "result": {}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::TurnState {
                thread_id: server_thread,
                turn_id: Some("running-turn".into()),
                parent_thread_id: None,
                state: RuntimeTurnState::Idle,
                detail: Some(RuntimeTurnDetail::Interrupted),
                status_line: None,
                started_at: None,
                completed_at: None,
            }],
            2,
        )
        .await
        .unwrap();
        idle_tx.send(()).unwrap();
        peer
    });

    let stop_task = crate::async_runtime::spawn(crate::service::stop_execution::stop_agent_turn(
        fixture.service.clone(),
        tab.clone(),
    ));

    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), idle_rx)
            .await
            .expect("timed out waiting for interrupted idle event")
            .unwrap();
        // While transcript::persist is blocked on the shared history mutex, session.gate must
        // already be free AND Marker::Interrupted must already be visible in session.cache.
        let gate = tokio::time::timeout(Duration::from_secs(5), session.gate.acquire())
            .await
            .expect("session.gate must not stay held across transcript::persist")
            .unwrap();
        assert!(
            session
                .cache
                .lock()
                .snapshot()
                .iter()
                .any(|row| row.system_subtype.as_deref() == Some("turn_interrupted")),
            "Marker::Interrupted must be appended before releasing session.gate"
        );
        drop(gate);
    });

    let _ = release_tx.send(());
    locker.join().unwrap();
    let stop = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), stop_task)
            .await
            .expect("timed out waiting for stop_agent_turn completion")
            .unwrap()
            .unwrap()
    });
    assert_eq!(stop["stopped"], json!(true));
    let _peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for interrupt server completion")
            .unwrap()
    });
    ChatBackendHistory::release(&format!("runtime-fallback:{provider}"), &thread);
    let _ = std::fs::remove_file(
        crate::service::tab_chat::chatbackend_history::runtime_fallback_path(&provider, &thread),
    );
}

#[test]
fn delayed_persist_after_stop_does_not_overwrite_newer_rows_on_disk() {
    use crate::multiplexer::types::TabBacking;
    use crate::service::tab_chat::chatbackend_history::{
        self, runtime_fallback_path, ChatBackendHistory,
    };
    use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeTurnDetail, RuntimeTurnState};
    use codeterm_types::agent::chat_types::ChatMsg;
    use serde_json::{json, Value};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    const INTERRUPT_SOURCE: &str = r#"
    module.exports = {
      runtimePlan(ctx, op) {
        if (op.kind === 'interrupt') {
          return {action:{kind:'request',call:{method:'fixture/interrupt',params:{threadId:op.threadId,turnId:op.activeTurnId},target:{threadId:op.threadId,turnId:op.activeTurnId}}},state:null};
        }
        return {action:{kind:'request',call:{method:'fixture/submit',params:op}},state:null};
      },
      runtimeResponse(ctx, op) {
        if (op.kind === 'interrupt') return {kind:'complete',result:{kind:'done'}};
        return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId}};
      },
      runtimeReduce(ctx, state) { return {state,events:[]}; }
    };
    "#;

    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(INTERRUPT_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let thread = format!("persist-order-{}", uuid::Uuid::new_v4());
    let provider = session.provider.clone();
    session.context.lock().thread_id = Some(thread.clone());
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_session_id = Some(thread.clone());
        target.backing = TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
    }
    let epoch = session.context.lock().epoch;
    crate::async_runtime::block_on(super::super::super::subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: thread.clone(),
            turn_id: Some("running-turn".into()),
            parent_thread_id: None,
            state: RuntimeTurnState::Working,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
        }],
        1,
    ))
    .unwrap();

    let (locked_tx, locked_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let lock_provider = provider.clone();
    let lock_thread_id = thread.clone();
    let locker = std::thread::spawn(move || {
        let shared = ChatBackendHistory::runtime_fallback_shared(&lock_provider, &lock_thread_id);
        let _guard = shared.lock();
        locked_tx.send(()).unwrap();
        let _ = release_rx.recv_timeout(Duration::from_secs(5));
    });
    locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("transcript history lock acquired");

    let (idle_tx, idle_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        let bytes = tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for fixture/interrupt")
            .unwrap();
        assert!(bytes > 0, "peer EOF waiting for fixture/interrupt");
        let req: Value = serde_json::from_str(&line).unwrap();
        let reply = json!({"id": req["id"], "result": {}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::TurnState {
                thread_id: server_thread,
                turn_id: Some("running-turn".into()),
                parent_thread_id: None,
                state: RuntimeTurnState::Idle,
                detail: Some(RuntimeTurnDetail::Interrupted),
                status_line: None,
                started_at: None,
                completed_at: None,
            }],
            2,
        )
        .await
        .unwrap();
        idle_tx.send(()).unwrap();
        peer
    });

    let stop_task = crate::async_runtime::spawn(crate::service::stop_execution::stop_agent_turn(
        fixture.service.clone(),
        tab.clone(),
    ));

    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), idle_rx)
            .await
            .expect("timed out waiting for interrupted idle event")
            .unwrap();
        let gate = tokio::time::timeout(Duration::from_secs(5), session.gate.acquire())
            .await
            .expect("session.gate must be free before transcript::persist completes")
            .unwrap();
        // A newer turn lands in session.cache after drop(permit) while Stop's persist waits on the history lock.
        session.cache.lock().show_live(
            ChatMsg {
                id: "turn-2-assistant".into(),
                kind: "assistant".into(),
                content: "newer reply after stop".into(),
                ..Default::default()
            },
            3,
        );
        drop(gate);
    });

    let _ = release_tx.send(());
    locker.join().unwrap();
    let stop = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), stop_task)
            .await
            .expect("timed out waiting for stop_agent_turn completion")
            .unwrap()
            .unwrap()
    });
    assert_eq!(stop["stopped"], json!(true));
    let _peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for interrupt server completion")
            .unwrap()
    });

    let path = runtime_fallback_path(&provider, &thread);
    let persisted = chatbackend_history::read_tail(&path)
        .expect("fallback transcript must exist after persist")
        .messages;
    assert!(
        persisted
            .iter()
            .any(|row| row.system_subtype.as_deref() == Some("turn_interrupted")),
        "persisted transcript must keep Marker::Interrupted"
    );
    assert!(
        persisted.iter().any(|row| row.id == "turn-2-assistant"),
        "delayed persist must read fresh cache under history lock and preserve newer rows"
    );
    ChatBackendHistory::release(&format!("runtime-fallback:{provider}"), &thread);
    let _ = std::fs::remove_file(&path);
}
