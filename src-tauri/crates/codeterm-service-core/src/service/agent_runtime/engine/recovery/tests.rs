use super::*;
use crate::service::agent_runtime::engine::sync_fixture::{
    runtime_fixture_without_remote_history, Cleanup, RUNTIME_FIXTURE_SOURCE,
};
use crate::service::{session_persist, test_fixture::ServiceFixture};
use serde_json::json;
use std::sync::atomic::AtomicUsize;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct DeskWorker(ServiceContext);

impl Drop for DeskWorker {
    fn drop(&mut self) {
        let _ = session_persist::stop_worker(&self.0);
    }
}

fn recovery_fixture(
    source: &str,
) -> (
    ServiceFixture,
    String,
    tokio::io::DuplexStream,
    (Cleanup, DeskWorker),
) {
    let (fixture, tab, peer, runtime) = runtime_fixture_without_remote_history(source);
    fixture.install_seeded_storage_desk();
    let desk = DeskWorker(fixture.service.clone());
    (fixture, tab, peer, (runtime, desk))
}

fn cleanup_pending() -> RuntimeFailure {
    RuntimeFailure::OwnedCleanupPending(
        "interrupted turn tool processes [123] survived Stop".into(),
    )
}

#[test]
fn clock_bounds_retry_count_and_duration() {
    let now = Instant::now();
    let mut budget = Budget::new(ATTEMPT_LIMIT);
    assert_eq!(
        budget.claim(now, &RuntimeFailure::Deadline, true),
        Some(now + RECOVERY_WINDOW)
    );
    assert_eq!(
        budget.claim(now + Duration::from_secs(1), &cleanup_pending(), true),
        Some(now + RECOVERY_WINDOW)
    );
    assert!(budget.claim(now, &RuntimeFailure::Deadline, true).is_none());

    let mut budget = Budget::new(ATTEMPT_LIMIT);
    assert!(budget.claim(now, &cleanup_pending(), true).is_some());
    assert!(budget
        .claim(now + RECOVERY_WINDOW, &cleanup_pending(), true)
        .is_none());

    let mut budget = Budget::new(1);
    assert!(budget.claim(now, &RuntimeFailure::PipeEof, true).is_some());
    assert!(budget.claim(now, &RuntimeFailure::PipeEof, true).is_none());
}

#[test]
fn permanent_refusals_and_unsafe_bindings_consume_no_attempts() {
    let now = Instant::now();
    let mut budget = Budget::new(ATTEMPT_LIMIT);
    for reason in [
        RuntimeFailure::SignInRequired,
        RuntimeFailure::Refused("billing quota exceeded".into()),
        RuntimeFailure::Refused("provider text says processes survived Stop".into()),
        RuntimeFailure::SpawnFailed {
            reason: "missing CLI".into(),
        },
        RuntimeFailure::ConversationMissing,
        RuntimeFailure::Superseded,
        RuntimeFailure::StoppedByPerson,
        RuntimeFailure::WrittenAwaitingEvidence,
        RuntimeFailure::ProcessExited {
            code: None,
            signal: None,
            stderr: String::new(),
            requested: true,
        },
    ] {
        assert!(budget.claim(now, &reason, true).is_none(), "{reason}");
    }
    assert!(budget
        .claim(now, &RuntimeFailure::Deadline, false)
        .is_none());
    assert_eq!(budget.attempts, 0);
}

#[test]
fn cancellation_retires_only_the_observed_generation() {
    let control = Control::default();
    let pending = control.observe();
    control.cancel();
    assert!(pending.has_changed().unwrap());

    let pending = control.observe();
    assert!(!pending.has_changed().unwrap());
    control.cancel_for_stop();
    assert!(pending.has_changed().unwrap());
    assert!(*pending.borrow());
}

#[test]
fn a_large_chat_opens_with_its_own_limit_and_stop_reaches_it() {
    let control = Control::default();
    let usual = Duration::from_secs(30);
    assert_eq!(control.opening_limit(), ATTEMPT_TIMEOUT);
    assert_eq!(control.reply_limit(usual), usual);
    assert!(!control.cancel_for_stop());

    let pending = control.observe();
    {
        let _active = Active(&control);
        control.starting.store(true, Ordering::Release);
        assert!(control.cancel_for_stop(), "Stop reaches a small chat too");
        assert!(*pending.borrow());
        assert!(!control.active(), "a first start is not a recovery");
        control.may_be_large.store(true, Ordering::Release);
        assert_eq!(control.opening_limit(), LARGE_CHAT_TIMEOUT);
        assert_eq!(control.reply_limit(usual), LARGE_CHAT_TIMEOUT);
    }
    assert_eq!(control.opening_limit(), ATTEMPT_TIMEOUT);
    assert!(!control.cancel_for_stop());
}

#[tokio::test(start_paused = true)]
async fn a_message_that_waited_before_the_chat_was_sized_waits_as_long_as_the_opening() {
    let control = Control::default();
    let never = control.within_opening(std::future::pending::<()>());
    assert_eq!(never.await, Err(RuntimeFailure::Deadline));

    let since = Instant::now();
    let sized = async {
        tokio::time::sleep(Duration::from_secs(5)).await;
        control.may_be_large.store(true, Ordering::Release);
    };
    let opened = tokio::time::sleep(Duration::from_secs(200));
    let (waited, ()) = tokio::join!(control.within_opening(opened), sized);
    assert_eq!(waited, Ok(()));
    assert_eq!(since.elapsed().as_secs(), 200);
}

/// Starts the chat with an agent that never answers the resume, and gives up as `give_up` says.
fn give_up_first_start(
    give_up: impl Fn(ServiceContext, String, Arc<Session>),
) -> (Arc<Session>, RuntimeFailure) {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    unload(&session);
    let (entered, resume_request) = tokio::sync::oneshot::channel();
    let entered = Mutex::new(Some(entered));
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            let entered = entered.lock().take();
            assert!(entered.is_some(), "nobody asked for another attempt");
            Ok(serve_resume(false, entered))
        })))
        .is_ok());
    let (result, ended) = crate::async_runtime::block_on(async {
        let start = super::super::ensure(svc, &tab);
        let stop = async {
            tokio::time::timeout(Duration::from_secs(10), resume_request)
                .await
                .unwrap()
                .unwrap();
            let ended = session.process.lock().as_ref().unwrap().ended.clone();
            give_up(svc.clone(), tab.clone(), session.clone());
            ended
        };
        tokio::join!(start, stop)
    });
    assert!(ended.borrow().is_some(), "the agent process has ended");
    assert!(session.process.lock().is_none());
    (session, result.err().expect("the start was given up"))
}

#[test]
fn stop_ends_the_agent_of_a_first_start() {
    let (session, failure) = give_up_first_start(|_, tab, _| {
        assert!(super::super::cancel_recovery_for_stop(&tab));
    });
    assert!(matches!(
        session.state.lock().phase,
        RuntimePhase::Unloaded { reason: None }
    ));
    assert!(matches!(failure, RuntimeFailure::StoppedByPerson));
}

#[test]
fn a_large_chat_past_its_limit_ends_its_agent_and_is_not_started_again() {
    let (session, failure) = give_up_first_start(|svc, tab, session| {
        announce_large(&svc, &tab, &session);
        let state = svc.mux.read().get_tab(&tab).unwrap().clone();
        assert_eq!(state.agent_runtime_state.unwrap()["openingLarge"], true);
        let process = session.process.lock().clone().unwrap();
        process.client.close(RuntimeFailure::Deadline);
    });
    assert!(matches!(
        session.state.lock().phase,
        RuntimePhase::Degraded { .. }
    ));
    assert_eq!(failure, RuntimeFailure::Deadline);
    assert_eq!(session.recovery.exhausted_counts(), Some((1, 1)));
}

#[test]
fn an_agent_that_already_runs_says_that_a_large_chat_is_opening() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let session = for_tab(&tab).unwrap();
    let published = || {
        let target = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
        target.agent_runtime_state.unwrap()
    };
    session.state.lock().phase = RuntimePhase::Unloaded { reason: None };
    announce_large(&fixture.service, &tab, &session);
    assert_eq!(published()["state"], "loading");
    assert_eq!(published()["openingLarge"], true);
}

#[test]
fn exact_session_recovers_and_resets_budget_after_ready() {
    let source = RUNTIME_FIXTURE_SOURCE.replace(
        "if (op.kind === 'resumeThread') return",
        "if (op.kind === 'resumeThread' && reply.value.deadline) return {kind:'refused',reason:{code:'deadline',message:'fixture deadline'},beforeAcceptance:true};\n    if (op.kind === 'resumeThread') return",
    );
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(&source);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    let nonce = session.context.lock().binding_nonce.clone();
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0 => Ok(serve_resume(true, None)),
                1 | 3 => Err(cleanup_pending()),
                _ => Ok(serve_resume(false, None)),
            }
        })))
        .is_ok());

    for expected_attempts in [3, 5] {
        unload(&session);
        crate::async_runtime::block_on(super::super::ensure(svc, &tab))
            .unwrap_or_else(|failure| panic!("{failure}"));
        assert_eq!(attempts.load(Ordering::Acquire), expected_attempts);
        let target = svc.mux.read().get_tab(&tab).unwrap().clone();
        assert_eq!(target.agent_session_id.as_deref(), Some("own-thread"));
        assert_eq!(
            target.session_binding_nonce.as_deref(),
            Some(nonce.as_str())
        );
        assert_eq!(
            target.boot_stage,
            Some(codeterm_types::pty::BootStage::AgentReady)
        );
        assert_eq!(target.agent_runtime_state.unwrap()["state"], "loaded");
        assert!(matches!(session.state.lock().phase, RuntimePhase::Ready));
    }
}

#[test]
fn exhausted_resume_stays_degraded_without_spawning_again() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    unload(&session);
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            calls.fetch_add(1, Ordering::AcqRel);
            Err(cleanup_pending())
        })))
        .is_ok());

    for _ in 0..2 {
        let result = crate::async_runtime::block_on(super::super::ensure(svc, &tab));
        assert!(
            matches!(result, Err(RuntimeFailure::OwnedCleanupPending(_))),
            "expected cleanup failure, got {:?}",
            result.err()
        );
        assert_eq!(attempts.load(Ordering::Acquire), 3);
    }
    let target = svc.mux.read().get_tab(&tab).unwrap().clone();
    let snapshot = target.agent_runtime_state.unwrap();
    assert_eq!(snapshot["state"], "degraded");
    assert_eq!(snapshot["failureCode"], "process_unavailable");
    assert_eq!(target.agent_session_id.as_deref(), Some("own-thread"));
}

#[test]
fn newly_admitted_send_reopens_exhausted_runtime_and_submits_once() {
    use crate::service::chat_send_transaction::ChatSendState;
    use crate::service::parked_user_delivery::UserWake;

    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    unload(&session);
    let submitted = Arc::new(Mutex::new(Vec::new()));
    let (submitted_tx, mut submitted_rx) = watch::channel(0);
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    let captured = submitted.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0..=2 => Err(cleanup_pending()),
                3 => Ok(serve_session_resume(
                    None,
                    Some(captured.clone()),
                    Some(submitted_tx.clone()),
                )),
                _ => panic!("unexpected extra start attempt"),
            }
        })))
        .is_ok());

    assert!(crate::async_runtime::block_on(super::super::ensure(svc, &tab)).is_err());
    session.recovery.clear_person_stop();
    assert!(crate::async_runtime::block_on(super::super::ensure(svc, &tab)).is_err());
    assert_eq!(attempts.load(Ordering::Acquire), 3);

    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = svc.user_send_authority(&tab).unwrap();
    let reservation = store
        .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
        .unwrap();
    let record = store.admit(&reservation, "opaque", "opaque", None).unwrap();
    svc.chat_send_ledger.admit_user(&record);
    drop(reservation);
    svc.wake_user_owner(&tab, UserWake::Admission);
    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(10), async {
            drop(submitted_rx.wait_for(|count| *count > 0).await.unwrap());
            drop(store.tab(&tab).runtime_drain.acquire().await.unwrap());
        })
        .await
        .unwrap();
    });

    svc.drain_user_owner(&tab).unwrap();
    assert_eq!(attempts.load(Ordering::Acquire), 4);
    assert_eq!(submitted.lock().as_slice(), ["opaque"]);
    assert!(store.queued(&tab).unwrap().is_empty());
    assert_eq!(
        svc.chat_send_ledger.status(&record.send_id).unwrap().state,
        ChatSendState::Written
    );
    assert_eq!(
        session.context.lock().thread_id.as_deref(),
        Some("own-thread")
    );
}

#[test]
fn idle_runtime_deadline_automatically_resumes_the_bound_thread() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    let epoch = session.context.lock().epoch;
    let old = session.process.lock().clone().unwrap();
    let mut changes = session.control_changes.subscribe();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(|| Ok(serve_resume(
            false, None
        )))))
        .is_ok());
    super::super::super::subscriber::start(
        svc.clone(),
        session.provider.clone(),
        session.clone(),
        old.clone(),
    );
    old.client.close(RuntimeFailure::Deadline);

    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                let ready = svc.mux.read().get_tab(&tab).is_some_and(|target| {
                    target.boot_stage == Some(codeterm_types::pty::BootStage::AgentReady)
                        && target.agent_session_id.as_deref() == Some("own-thread")
                        && target
                            .agent_runtime_state
                            .as_ref()
                            .is_some_and(|snapshot| snapshot["state"] == "loaded")
                });
                if ready && session.context.lock().epoch > epoch {
                    return;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap_or_else(|err| {
            let mux = svc.mux.read();
            let state = mux
                .get_tab(&tab)
                .and_then(|target| target.agent_runtime_state.as_ref());
            panic!("idle recovery did not reach readiness: {err}; runtime state {state:?}");
        });
    });
}

#[test]
fn refuses_permanent_failures_and_preserves_uncertain_input() {
    use crate::service::chat_send_transaction::{ChatSendState, SendLiveBinding};
    for uncertain in [false, true] {
        let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
        let svc = &fixture.service;
        let session = for_tab(&tab).unwrap();
        unload(&session);
        let ledger = &svc.chat_send_ledger;
        let send = uncertain.then(|| {
            let send = ledger.try_start(&tab, "opaque payload", None).unwrap();
            assert!(ledger.bind_rpc_send(
                &send.send_id,
                SendLiveBinding {
                    session_id: Some("own-thread".into()),
                    binding_nonce: Some(session.context.lock().binding_nonce.clone()),
                }
            ));
            ledger.mark_rpc_uncertain(&send.send_id).unwrap();
            send.send_id
        });
        let reason = if uncertain {
            RuntimeFailure::Deadline
        } else {
            RuntimeFailure::Refused("opaque permanent refusal".into())
        };
        let attempts = Arc::new(AtomicUsize::new(0));
        let calls = attempts.clone();
        assert!(svc
            .set_ext(TestProcessFactory(Box::new(move || {
                calls.fetch_add(1, Ordering::AcqRel);
                Err(reason.clone())
            })))
            .is_ok());

        let result = crate::async_runtime::block_on(super::super::ensure(svc, &tab));
        let failure = result.err().expect("resume should fail");
        assert_eq!(
            matches!(failure, RuntimeFailure::Deadline),
            uncertain,
            "{failure}"
        );
        assert_eq!(attempts.load(Ordering::Acquire), 1);
        if let Some(send) = send {
            let status = ledger.status(&send).unwrap();
            assert_eq!(status.state, ChatSendState::Unknown);
            assert!(status.error.is_none());
        }
    }
}

#[test]
fn owner_stop_cancels_a_pending_exact_resume() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    unload(&session);
    let (entered, resume_request) = tokio::sync::oneshot::channel();
    let entered = Mutex::new(Some(entered));
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0 => Err(cleanup_pending()),
                1 => Ok(serve_resume(false, entered.lock().take())),
                _ => panic!("Stop allowed another attempt"),
            }
        })))
        .is_ok());

    crate::async_runtime::block_on(async {
        let recover = super::super::ensure(svc, &tab);
        let stop = async {
            tokio::time::timeout(Duration::from_secs(10), resume_request)
                .await
                .unwrap()
                .unwrap();
            crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone())
                .await
                .unwrap()
        };
        let (result, stopped) = tokio::join!(recover, stop);
        assert_eq!(stopped["reason"], "recovery_cancelled");
        assert!(matches!(result, Err(RuntimeFailure::StoppedByPerson)));
    });
    assert_eq!(attempts.load(Ordering::Acquire), 2);
    assert!(matches!(
        session.state.lock().phase,
        RuntimePhase::Unloaded { reason: None }
    ));
}

struct StopTab(String);

impl Drop for StopTab {
    fn drop(&mut self) {
        test_support::stop_test(&self.0);
    }
}

fn prepare_sleeping_runtime_tab(svc: &ServiceContext, tab: &str) -> (String, String) {
    test_support::stop_test(tab);
    let mut mux = svc.mux.write();
    let target = mux.get_tab_mut(tab).unwrap();
    target.frozen = true;
    target.restored_from_snapshot = true;
    target.agent_booting = false;
    target.agent_runtime_state = None;
    target.boot_stage = Some(codeterm_types::pty::BootStage::AgentLaunching);
    target.boot_failure_reason = None;
    target.agent_runtime_config = Some(json!({ "systemPrompt": "fixture" }));
    (
        target.agent_type.clone().unwrap(),
        target.session_binding_nonce.clone().unwrap(),
    )
}

fn assert_quiet_stopped(svc: &ServiceContext, tab: &str) {
    let target = svc.mux.read().get_tab(tab).unwrap().clone();
    assert!(!target.frozen);
    assert!(!target.agent_booting);
    assert!(target.boot_stage.is_none(), "{:?}", target.boot_stage);
    assert!(target.boot_failure_reason.is_none());
    let snapshot = target.agent_runtime_state.unwrap();
    assert_eq!(snapshot["state"], "unloaded");
    assert!(snapshot.get("reason").is_none_or(Value::is_null));
    let session = for_tab(tab).unwrap();
    assert!(matches!(
        session.state.lock().phase,
        RuntimePhase::Unloaded { reason: None }
    ));
    assert!(session.process.lock().is_none());
    crate::async_runtime::block_on(async {
        let permit = tokio::time::timeout(Duration::from_secs(5), session.gate.acquire())
            .await
            .expect("session.gate must not stay held after Stop")
            .expect("session.gate must remain open after Stop");
        assert_eq!(session.gate.available_permits(), 0);
        drop(permit);
    });
}

#[test]
fn wake_stop_during_start_ends_quietly_and_restart_succeeds_first_time() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let (provider, nonce) = prepare_sleeping_runtime_tab(svc, &tab);
    let (entered, resume_request) = tokio::sync::oneshot::channel();
    let entered = Mutex::new(Some(entered));
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0 => Ok(serve_resume(false, entered.lock().take())),
                1 => Ok(serve_resume(false, None)),
                _ => panic!("unexpected extra start attempt"),
            }
        })))
        .is_ok());

    crate::async_runtime::block_on(async {
        let wake_svc = svc.clone();
        let wake_tab = tab.clone();
        let wake = tokio::task::spawn_blocking(move || wake_svc.wake_tab_on_open(&wake_tab));
        tokio::time::timeout(Duration::from_secs(10), resume_request)
            .await
            .unwrap()
            .unwrap();
        let stopped = crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone())
            .await
            .unwrap();
        assert_eq!(stopped["reason"], "recovery_cancelled");
        wake.await.unwrap().unwrap();
    });
    assert_quiet_stopped(svc, &tab);

    // Reopening the tab never starts it by itself after Stop.
    svc.wake_tab_on_open(&tab).unwrap();
    assert_eq!(attempts.load(Ordering::Acquire), 1);
    assert_quiet_stopped(svc, &tab);

    // Even when Stop landed before start_locked populated `adapter`, Restart succeeds first time.
    let session = for_tab(&tab).unwrap();
    session.adapter.lock().take();
    svc.thaw_tab_for_restart(&tab).unwrap();
    let restarted = crate::async_runtime::block_on(
        crate::service::agent_runtime::restart::restart(svc, &tab, &provider, &nonce, None, false),
    )
    .unwrap_or_else(|failure| panic!("restart after Stop failed: {failure}"));
    assert_eq!(attempts.load(Ordering::Acquire), 2);
    assert!(matches!(restarted.state.lock().phase, RuntimePhase::Ready));
    let target = svc.mux.read().get_tab(&tab).unwrap().clone();
    assert_eq!(
        target.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    assert!(!target.agent_booting);
    assert_eq!(target.agent_runtime_state.unwrap()["state"], "loaded");
}

#[test]
fn two_tabs_wake_stop_during_start_then_restart_succeeds_on_both() {
    let (fixture, tab1, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let (provider, nonce1) = prepare_sleeping_runtime_tab(svc, &tab1);
    let (workspace, cwd) = {
        let mux = svc.mux.read();
        (
            mux.snapshot().workspaces[0].id.clone(),
            mux.get_tab(&tab1).unwrap().cwd.clone(),
        )
    };
    let tab2 = svc.mux.write().create_tab(&workspace).unwrap();
    let _cleanup2 = StopTab(tab2.clone());
    let nonce2 = uuid::Uuid::new_v4().to_string();
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab2).unwrap();
        target.agent_type = Some(provider.clone());
        target.agent_session_id = Some("own-thread-2".into());
        target.session_binding_nonce = Some(nonce2.clone());
        target.reported_session_binding_nonce = Some(nonce2.clone());
        target.cwd = cwd;
        target.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: "own-thread-2".into(),
        };
    }
    super::super::super::authority::record_spawn(svc, &tab2, &provider, &nonce2).unwrap();
    prepare_sleeping_runtime_tab(svc, &tab2);

    let (entered1, req1) = tokio::sync::oneshot::channel();
    let (entered2, req2) = tokio::sync::oneshot::channel();
    let paused = Mutex::new(std::collections::VecDeque::from([entered1, entered2]));
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            let n = calls.fetch_add(1, Ordering::AcqRel);
            if n < 2 {
                Ok(serve_session_resume(paused.lock().pop_front(), None, None))
            } else {
                Ok(serve_session_resume(None, None, None))
            }
        })))
        .is_ok());

    crate::async_runtime::block_on(async {
        let (s1, t1) = (svc.clone(), tab1.clone());
        let (s2, t2) = (svc.clone(), tab2.clone());
        let wake1 = tokio::task::spawn_blocking(move || s1.wake_tab_on_open(&t1));
        let wake2 = tokio::task::spawn_blocking(move || s2.wake_tab_on_open(&t2));
        tokio::time::timeout(Duration::from_secs(10), async {
            req1.await.unwrap();
            req2.await.unwrap();
        })
        .await
        .unwrap();
        let stop1 = crate::service::stop_execution::stop_agent_turn(svc.clone(), tab1.clone())
            .await
            .unwrap();
        let stop2 = crate::service::stop_execution::stop_agent_turn(svc.clone(), tab2.clone())
            .await
            .unwrap();
        assert_eq!(stop1["reason"], "recovery_cancelled");
        assert_eq!(stop2["reason"], "recovery_cancelled");
        wake1.await.unwrap().unwrap();
        wake2.await.unwrap().unwrap();
    });
    assert_quiet_stopped(svc, &tab1);
    assert_quiet_stopped(svc, &tab2);

    for (tab, nonce) in [(&tab1, &nonce1), (&tab2, &nonce2)] {
        for_tab(tab).unwrap().adapter.lock().take();
        svc.thaw_tab_for_restart(tab).unwrap();
        let restarted =
            crate::async_runtime::block_on(crate::service::agent_runtime::restart::restart(
                svc, tab, &provider, nonce, None, false,
            ))
            .unwrap_or_else(|failure| panic!("restart after Stop failed for {tab}: {failure}"));
        assert!(matches!(restarted.state.lock().phase, RuntimePhase::Ready));
        let target = svc.mux.read().get_tab(tab).unwrap().clone();
        assert_eq!(
            target.boot_stage,
            Some(codeterm_types::pty::BootStage::AgentReady)
        );
        assert_eq!(target.agent_runtime_state.unwrap()["state"], "loaded");
    }
    assert_eq!(attempts.load(Ordering::Acquire), 4);
}

#[test]
fn stop_during_wake_keeps_waiting_message_and_next_message_starts_once() {
    use crate::service::chat_send_transaction::ChatSendState;
    use crate::service::parked_user_delivery::UserWake;

    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    prepare_sleeping_runtime_tab(svc, &tab);
    let (entered, resume_request) = tokio::sync::oneshot::channel();
    let entered = Mutex::new(Some(entered));
    let submitted = Arc::new(Mutex::new(Vec::<String>::new()));
    let (submitted_tx, mut submitted_rx) = tokio::sync::watch::channel(0usize);
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    let captured = submitted.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0 => Ok(serve_session_resume(entered.lock().take(), None, None)),
                1 => Ok(serve_session_resume(
                    None,
                    Some(captured.clone()),
                    Some(submitted_tx.clone()),
                )),
                _ => panic!("unexpected extra start attempt"),
            }
        })))
        .is_ok());

    let waiting_send_id = crate::async_runtime::block_on(async {
        let wake_svc = svc.clone();
        let wake_tab = tab.clone();
        let wake = tokio::task::spawn_blocking(move || wake_svc.wake_tab_on_open(&wake_tab));
        tokio::time::timeout(Duration::from_secs(10), resume_request)
            .await
            .unwrap()
            .unwrap();
        let store = &svc.pending_delivery_payloads.user_sends;
        let authority = svc.user_send_authority(&tab).unwrap();
        let reservation = store
            .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
            .unwrap();
        let record = store
            .admit(
                &reservation,
                "waiting before stop",
                "waiting before stop",
                None,
            )
            .unwrap();
        svc.chat_send_ledger.admit_user(&record);
        let send_id = record.send_id.clone();
        drop(reservation);

        let stopped = crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone())
            .await
            .unwrap();
        assert_eq!(stopped["reason"], "recovery_cancelled");
        wake.await.unwrap().unwrap();
        send_id
    });
    assert_quiet_stopped(svc, &tab);

    // A non-admission drain after Stop neither expires the waiting message nor auto-starts.
    crate::service::agent_runtime::user_delivery::drain(svc, &tab).unwrap();
    assert_eq!(attempts.load(Ordering::Acquire), 1);
    assert_eq!(
        svc.pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap()
            .len(),
        1
    );
    let waiting_status = svc.chat_send_ledger.status(&waiting_send_id).unwrap();
    assert_eq!(waiting_status.state, ChatSendState::Pending);
    assert_eq!(
        waiting_status.pending_reason.as_deref(),
        Some("stopped_by_person")
    );
    assert!(submitted.lock().is_empty());

    // A new message admitted after Stop clears the stop gate and delivers both messages once.
    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = svc.user_send_authority(&tab).unwrap();
    let reservation = store
        .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
        .unwrap();
    let next = store
        .admit(
            &reservation,
            "message after stop",
            "message after stop",
            None,
        )
        .unwrap();
    svc.chat_send_ledger.admit_user(&next);
    drop(reservation);
    svc.wake_user_owner(&tab, UserWake::Admission);

    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(10), async {
            while *submitted_rx.borrow_and_update() < 2 {
                submitted_rx.changed().await.unwrap();
            }
            drop(store.tab(&tab).runtime_drain.acquire().await.unwrap());
        })
        .await
        .unwrap();
    });
    assert_eq!(attempts.load(Ordering::Acquire), 2);
    assert_eq!(
        submitted.lock().as_slice(),
        ["waiting before stop", "message after stop"]
    );
    assert!(store.queued(&tab).unwrap().is_empty());
    let target = svc.mux.read().get_tab(&tab).unwrap().clone();
    assert_eq!(
        target.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    assert_eq!(target.agent_runtime_state.unwrap()["state"], "loaded");
}

#[test]
fn failed_wake_clears_restoring_stage_and_allows_restart() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let (provider, nonce) = prepare_sleeping_runtime_tab(svc, &tab);
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0 => Err(RuntimeFailure::SpawnFailed {
                    reason: "opaque wake failure".into(),
                }),
                1 => Ok(serve_resume(false, None)),
                _ => panic!("unexpected extra start attempt"),
            }
        })))
        .is_ok());

    assert!(svc.wake_tab_on_open(&tab).is_err());
    let target = svc.mux.read().get_tab(&tab).unwrap().clone();
    assert!(!target.frozen);
    assert!(!target.agent_booting);
    assert_eq!(
        target.boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );
    assert_eq!(target.agent_runtime_state.unwrap()["state"], "degraded");
    let session = for_tab(&tab).unwrap();
    assert_eq!(session.gate.available_permits(), 1);
    session.adapter.lock().take();

    svc.thaw_tab_for_restart(&tab).unwrap();
    let restarted = crate::async_runtime::block_on(
        crate::service::agent_runtime::restart::restart(svc, &tab, &provider, &nonce, None, false),
    )
    .unwrap_or_else(|failure| panic!("restart after failed wake failed: {failure}"));
    assert_eq!(attempts.load(Ordering::Acquire), 2);
    assert!(matches!(restarted.state.lock().phase, RuntimePhase::Ready));
    let target = svc.mux.read().get_tab(&tab).unwrap().clone();
    assert_eq!(
        target.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
}

fn unload(session: &Session) {
    let process = session.process.lock().take();
    let epoch = {
        let mut state = session.state.lock();
        let epoch = state.begin();
        state.phase = RuntimePhase::Unloaded { reason: None };
        epoch
    };
    session.context.lock().epoch = epoch;
    session.thread_loaded.store(false, Ordering::Release);
    if let Some(process) = process {
        process.stop();
    }
}

fn serve_resume(
    deadline: bool,
    mut paused: Option<tokio::sync::oneshot::Sender<()>>,
) -> Arc<Process> {
    let (host, peer) = tokio::io::duplex(4096);
    let (reader, writer) = tokio::io::split(host);
    let process = Process::for_test(super::super::super::rpc::Client::attach(reader, writer));
    let mut ended = process.ended.clone();
    crate::async_runtime::spawn(async move {
        let (reader, mut writer) = tokio::io::split(peer);
        let mut lines = BufReader::new(reader).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let request: Value = serde_json::from_str(&line).unwrap();
            let id = &request["id"];
            let reply = match request["method"].as_str() {
                Some("fixture/initialize") => json!({"jsonrpc":"2.0","id":id,"result":{}}),
                Some("fixture/resume") => {
                    assert_eq!(request["params"]["threadId"], "own-thread");
                    if let Some(entered) = paused.take() {
                        let _ = entered.send(());
                        let _ = ended.changed().await;
                        break;
                    }
                    json!({"jsonrpc":"2.0","id":id,"result":{"deadline":deadline}})
                }
                other => panic!("unexpected runtime request: {other:?}"),
            };
            if writer
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .is_err()
            {
                break;
            }
        }
    });
    Arc::new(process)
}

fn serve_session_resume(
    mut paused: Option<tokio::sync::oneshot::Sender<()>>,
    submitted: Option<Arc<Mutex<Vec<String>>>>,
    submitted_tx: Option<tokio::sync::watch::Sender<usize>>,
) -> Arc<Process> {
    let (host, peer) = tokio::io::duplex(4096);
    let (reader, writer) = tokio::io::split(host);
    let process = Process::for_test(super::super::super::rpc::Client::attach(reader, writer));
    let mut ended = process.ended.clone();
    crate::async_runtime::spawn(async move {
        let (reader, mut writer) = tokio::io::split(peer);
        let mut lines = BufReader::new(reader).lines();
        let mut turn = 0usize;
        while let Ok(Some(line)) = lines.next_line().await {
            let request: Value = serde_json::from_str(&line).unwrap();
            let id = &request["id"];
            let mut submitted_count = None;
            let reply = match request["method"].as_str() {
                Some("fixture/initialize") => json!({"jsonrpc":"2.0","id":id,"result":{}}),
                Some("fixture/resume") => {
                    if let Some(entered) = paused.take() {
                        let _ = entered.send(());
                        let _ = ended.changed().await;
                        break;
                    }
                    json!({"jsonrpc":"2.0","id":id,"result":{"deadline":false}})
                }
                Some("fixture/submit") => {
                    turn += 1;
                    let operation: RuntimeOperation =
                        serde_json::from_value(request["params"].clone()).unwrap();
                    if let RuntimeOperation::SubmitTurn { input, .. } = operation {
                        if let Some(list) = &submitted {
                            let mut guard = list.lock();
                            guard.push(input.text);
                            submitted_count = Some(guard.len());
                        }
                    }
                    json!({"jsonrpc":"2.0","id":id,"result":{"turnId":format!("turn-{turn}")}})
                }
                other => panic!("unexpected runtime request: {other:?}"),
            };
            if writer
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .is_err()
            {
                break;
            }
            if let (Some(count), Some(tx)) = (submitted_count, &submitted_tx) {
                tx.send_replace(count);
            }
        }
    });
    Arc::new(process)
}

#[test]
fn clear_failure_clears_latched_failure_without_clearing_person_stop_state() {
    let control = Control::default();
    control.starting.store(true, Ordering::Release);
    assert!(control.cancel_for_stop());
    control.record_person_stopped_turn(
        2,
        vec![("own-thread".into(), "turn-1".into())],
        vec![("own-thread".into(), "send-1".into())],
    );
    control.latch_failure(RuntimeFailure::Deadline, 0, 2, 2);
    *control.recovering.lock() = Some(model::RuntimeRestoreState::Recovering {
        attempt: 1,
        limit: 2,
        trigger: Some("provider_restart".into()),
    });

    control.clear_failure();

    assert!(control.terminal.lock().is_none());
    assert!(control.exhausted.lock().is_none());
    assert!(control.recovering.lock().is_none());
    assert!(control.quiet_stop());
    assert!(control.was_stopped_by_person(2, "own-thread", "turn-1", ""));
}

mod wake_stop;
