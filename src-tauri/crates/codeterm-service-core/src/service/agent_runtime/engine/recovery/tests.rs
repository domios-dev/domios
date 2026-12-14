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
    let mut budget = Budget::default();
    assert_eq!(
        budget.claim(now, &RuntimeFailure::Deadline, true),
        Some(now + RECOVERY_WINDOW)
    );
    assert_eq!(
        budget.claim(now + Duration::from_secs(1), &cleanup_pending(), true),
        Some(now + RECOVERY_WINDOW)
    );
    assert!(budget.claim(now, &RuntimeFailure::Deadline, true).is_none());

    let mut budget = Budget::default();
    assert!(budget.claim(now, &cleanup_pending(), true).is_some());
    assert!(budget
        .claim(now + RECOVERY_WINDOW, &cleanup_pending(), true)
        .is_none());
}

#[test]
fn permanent_refusals_and_unsafe_bindings_consume_no_attempts() {
    let now = Instant::now();
    let mut budget = Budget::default();
    for reason in [
        RuntimeFailure::SignInRequired,
        RuntimeFailure::Refused("billing quota exceeded".into()),
        RuntimeFailure::Refused("provider text says processes survived Stop".into()),
        RuntimeFailure::SpawnFailed {
            reason: "missing CLI".into(),
        },
        RuntimeFailure::ConversationMissing,
        RuntimeFailure::Superseded,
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
    assert_eq!(control.opening_limit(), ATTEMPT_TIMEOUT);
    assert!(!control.cancel_for_stop());

    let pending = control.observe();
    {
        let _active = Active(&control);
        control.opening_large.store(true, Ordering::Release);
        assert_eq!(control.opening_limit(), LARGE_CHAT_TIMEOUT);
        assert!(control.cancel_for_stop());
        assert!(*pending.borrow());
        assert!(!control.active(), "a first start is not a recovery");
    }
    assert!(!control.opening_large());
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
        assert!(matches!(
            result,
            Err(RuntimeFailure::ProcessExited {
                requested: true,
                ..
            })
        ));
    });
    assert_eq!(attempts.load(Ordering::Acquire), 2);
    assert!(matches!(
        session.state.lock().phase,
        RuntimePhase::Degraded { .. }
    ));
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

#[test]
fn messages_retried_after_a_failed_start_open_the_chat_once_and_go_in_order() {
    use crate::service::chat_send_transaction::ChatSendState;
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    bind(svc, &session, "own-thread", false).unwrap();
    unload(&session);
    // The test drains by hand, so the background owner must not.
    svc.pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .running
        .store(true, Ordering::Release);
    let attempts = Arc::new(AtomicUsize::new(0));
    let submitted = Arc::new(Mutex::new(Vec::new()));
    let (calls, written) = (attempts.clone(), submitted.clone());
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0 | 1 => Err(RuntimeFailure::Refused("opaque refusal".into())),
                2 => Ok(serve(false, None, written.clone())),
                _ => panic!("the chat was opened again without being asked"),
            }
        })))
        .is_ok());
    let send = |text: &str, token: &str| {
        svc.start_human_chat_send(
            &tab,
            crate::service::messenger::HumanInput::composer(text),
            None,
            Some(token.into()),
        )
        .unwrap()
        .send_id
    };
    let drain = || crate::service::agent_runtime::user_delivery::drain(svc, &tab).unwrap();
    let stop_as_failed = || {
        *session.recovery.terminal.lock() = Some(RuntimeFailure::Deadline);
        let epoch = session.state.lock().epoch;
        session
            .state
            .lock()
            .degrade(epoch, &RuntimeFailure::Deadline);
        publish(svc, &tab, &session);
    };

    stop_as_failed();
    assert!(crate::async_runtime::block_on(super::super::ensure(svc, &tab)).is_err());
    assert_eq!(attempts.load(Ordering::Acquire), 0);

    let failed = send("first", "token-1");
    drain();
    assert_eq!(attempts.load(Ordering::Acquire), 1);
    let status = svc.chat_send_ledger.status(&failed).unwrap();
    assert_eq!(status.state, ChatSendState::Failed);
    drain();
    assert_eq!(attempts.load(Ordering::Acquire), 1);

    // The second attempt is refused too; the third opens the chat for both waiting messages.
    stop_as_failed();
    send("first", "token-2");
    drain();
    assert_eq!(attempts.load(Ordering::Acquire), 2);
    stop_as_failed();
    let retried = [send("first", "token-3"), send("second", "token-4")];
    drain();
    drain();
    assert_eq!(attempts.load(Ordering::Acquire), 3);
    assert_eq!(*submitted.lock(), retried);
}

fn serve_resume(deadline: bool, paused: Option<tokio::sync::oneshot::Sender<()>>) -> Arc<Process> {
    serve(deadline, paused, Default::default())
}

fn serve(
    deadline: bool,
    mut paused: Option<tokio::sync::oneshot::Sender<()>>,
    submitted: Arc<Mutex<Vec<String>>>,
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
                Some("fixture/submit") => {
                    let send = request["params"]["sendId"].as_str().unwrap().to_owned();
                    let turn = format!("turn-{send}");
                    submitted.lock().push(send);
                    json!({"jsonrpc":"2.0","id":id,"result":{"turnId":turn}})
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
