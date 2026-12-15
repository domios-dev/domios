use super::*;
use crate::service::{
    chat_send_transaction::ChatSendState,
    messenger::{AgentInput, Delivery, HumanInput, MessageEnvelope, Messenger},
    parked_user_delivery::UserWake,
};

#[test]
fn stop_during_wake_allows_new_envelope_telegram_and_cron_and_ignores_duplicate_envelope() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let submitted = Arc::new(Mutex::new(Vec::<String>::new()));
    let attempts = Arc::new(AtomicUsize::new(0));
    let paused: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>> = Arc::new(Mutex::new(None));
    let calls = attempts.clone();
    let captured = submitted.clone();
    let paused_slot = paused.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            calls.fetch_add(1, Ordering::AcqRel);
            if let Some(entered) = paused_slot.lock().take() {
                Ok(serve_session_resume(Some(entered), None, None))
            } else {
                Ok(serve_session_resume(None, Some(captured.clone()), None))
            }
        })))
        .is_ok());

    let stop_opening = |before_stop: Option<&dyn Fn(&ServiceContext, &str)>| {
        prepare_sleeping_runtime_tab(svc, &tab);
        let (entered, resume_request) = tokio::sync::oneshot::channel();
        *paused.lock() = Some(entered);
        crate::async_runtime::block_on(async {
            let wake_svc = svc.clone();
            let wake_tab = tab.clone();
            let wake = tokio::task::spawn_blocking(move || wake_svc.wake_tab_on_open(&wake_tab));
            tokio::time::timeout(Duration::from_secs(10), resume_request)
                .await
                .unwrap()
                .unwrap();
            if let Some(hook) = before_stop {
                hook(svc, &tab);
            }
            let stopped = crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone())
                .await
                .unwrap();
            assert_eq!(stopped["reason"], "recovery_cancelled");
            wake.await.unwrap().unwrap();
        });
        assert_quiet_stopped(svc, &tab);
    };

    // 1. Waiting envelope + duplicate retry does not start; new envelope starts once and delivers both.
    let queue_old_brief = |svc: &ServiceContext, tab: &str| {
        let store = &svc.pending_delivery_payloads.user_sends;
        let old_frame = Messenger::from(MessageEnvelope {
            id: Some("old-brief-token".into()),
            ..Default::default()
        })
        .framed_delivery("waiting brief before stop");
        let authority = svc.user_send_authority(tab).unwrap();
        let reservation = store
            .reserve(
                authority,
                Some("runtime-envelope:old-brief-token".into()),
                || svc.chat_send_ledger.reserve_identity(),
            )
            .unwrap();
        let old_record = store
            .admit_runtime_envelope(
                &reservation,
                &old_frame.to_message(),
                None,
                old_frame.provenance(),
            )
            .unwrap();
        svc.chat_send_ledger.admit_user(&old_record);
        drop(reservation);
    };
    stop_opening(Some(&queue_old_brief));
    assert_eq!(attempts.load(Ordering::Acquire), 1);

    let dup = Messenger::deliver(
        svc,
        &tab,
        MessageEnvelope {
            id: Some("old-brief-token".into()),
            ..Default::default()
        },
        "waiting brief before stop",
    )
    .unwrap();
    assert!(matches!(dup, Delivery::Pending { .. }), "{dup:?}");
    assert_eq!(attempts.load(Ordering::Acquire), 1);
    assert!(submitted.lock().is_empty());
    assert_quiet_stopped(svc, &tab);

    let delivered = Messenger::deliver(
        svc,
        &tab,
        MessageEnvelope {
            id: Some("new-brief-token".into()),
            ..Default::default()
        },
        "new brief after stop",
    )
    .unwrap();
    assert!(
        matches!(delivered, Delivery::ChatBackend { .. }),
        "{delivered:?}"
    );
    assert!(!svc.mux.read().get_tab(&tab).unwrap().restored_from_snapshot);
    assert!(crate::service::agent_runtime::user_delivery::ready_session(svc, &tab).is_some());
    assert_eq!(attempts.load(Ordering::Acquire), 2);
    {
        let sent = submitted.lock();
        assert_eq!(sent.len(), 2);
        assert!(sent[0].contains("waiting brief before stop"), "{}", sent[0]);
        assert!(sent[1].contains("new brief after stop"), "{}", sent[1]);
    }
    assert!(svc
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());

    // 2. Telegram inbound (`chatbackend_tab_send`) after Stop starts the tab once.
    stop_opening(None);
    assert_eq!(attempts.load(Ordering::Acquire), 3);
    svc.chatbackend_tab_send(
        &tab,
        &AgentInput::Human(HumanInput::composer("from telegram")),
    )
    .unwrap();
    assert_eq!(attempts.load(Ordering::Acquire), 4);
    assert_eq!(
        submitted.lock().last().map(String::as_str),
        Some("from telegram")
    );

    // 3. Cron (`send_text`) after Stop starts the tab once.
    stop_opening(None);
    assert_eq!(attempts.load(Ordering::Acquire), 5);
    let cron_input = svc.programmatic_input(&tab, "from cron");
    svc.send_text(&tab, &cron_input).unwrap();
    assert_eq!(attempts.load(Ordering::Acquire), 6);
    assert!(submitted
        .lock()
        .last()
        .is_some_and(|text| text.contains("from cron")));
}

#[test]
fn stop_with_waiting_start_interrupts_running_turn_instead_of_swallowing_stop() {
    let (_fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let session = for_tab(&tab).unwrap();
    let _waiting = WaitingStart::enter(&session.recovery);

    // While a turn is running on a ready session, Stop must never be swallowed as recovery_cancelled.
    session.context.lock().active_turn_id = Some("live-turn".into());
    assert!(
        !cancel_recovery_for_stop(&tab),
        "a waiting second start must never swallow Stop for a running turn"
    );

    // Even when idle on an already-ready session, a stale waiting_start does not swallow Stop.
    session.context.lock().active_turn_id = None;
    assert!(!cancel_recovery_for_stop(&tab));
}

#[test]
fn stale_waiter_after_stop_and_new_message_returns_superseded_and_tab_stays_started() {
    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let session = for_tab(&tab).unwrap();
    unload(&session);
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(|| Ok(serve_resume(
            false, None
        )))))
        .is_ok());

    let (gen_a, _cancel_a, _) = session.recovery.begin_start(false, false).unwrap();
    let (gen_b, cancel_b, _) = session.recovery.begin_start(false, false).unwrap();
    assert!(gen_b > gen_a);

    // Person stops while A and B are in flight, then a new message begins start C.
    session.recovery.cancel_for_stop();
    let (gen_c, cancel_c, _) = session.recovery.begin_start(false, false).unwrap();
    assert!(!session.recovery.quiet_stop());

    crate::async_runtime::block_on(async {
        let stale_wait = stopped_while_waiting(svc, &session, gen_b).await;
        assert_eq!(stale_wait, RuntimeFailure::Superseded);
        assert!(!session.recovery.quiet_stop());

        let stale_ensure = ensure(
            svc,
            &tab,
            &json!({}),
            &session,
            None,
            cancel_b,
            None,
            None,
            gen_b,
        )
        .await;
        assert_eq!(stale_ensure, Err(RuntimeFailure::Superseded));
        assert!(!session.recovery.quiet_stop());

        ensure(
            svc,
            &tab,
            &json!({}),
            &session,
            None,
            cancel_c,
            None,
            None,
            gen_c,
        )
        .await
        .unwrap_or_else(|failure| panic!("newer start after stale waiter failed: {failure}"));
    });
    assert!(matches!(session.state.lock().phase, RuntimePhase::Ready));
    assert!(!session.recovery.quiet_stop());
}

#[test]
fn new_message_during_stop_retirement_shows_no_error_loses_no_message_and_starts_once() {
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

    let store = &svc.pending_delivery_payloads.user_sends;
    let (m1_id, m2_id) = crate::async_runtime::block_on(async {
        let wake_svc = svc.clone();
        let wake_tab = tab.clone();
        let wake = tokio::task::spawn_blocking(move || wake_svc.wake_tab_on_open(&wake_tab));
        tokio::time::timeout(Duration::from_secs(10), resume_request)
            .await
            .unwrap()
            .unwrap();

        let authority = svc.user_send_authority(&tab).unwrap();
        let res1 = store
            .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
            .unwrap();
        let rec1 = store
            .admit(&res1, "first before stop", "first before stop", None)
            .unwrap();
        svc.chat_send_ledger.admit_user(&rec1);
        let m1_id = rec1.send_id.clone();
        drop(res1);

        // Stop cancels the wake; immediately admit a new message while the old start is retiring.
        let stopped = crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone())
            .await
            .unwrap();
        assert_eq!(stopped["reason"], "recovery_cancelled");

        let authority = svc.user_send_authority(&tab).unwrap();
        let res2 = store
            .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
            .unwrap();
        let rec2 = store
            .admit(&res2, "second during retire", "second during retire", None)
            .unwrap();
        svc.chat_send_ledger.admit_user(&rec2);
        let m2_id = rec2.send_id.clone();
        drop(res2);
        svc.wake_user_owner(&tab, UserWake::Admission);

        wake.await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while *submitted_rx.borrow_and_update() < 2 {
                submitted_rx.changed().await.unwrap();
            }
            drop(store.tab(&tab).runtime_drain.acquire().await.unwrap());
        })
        .await
        .unwrap();
        (m1_id, m2_id)
    });

    assert_eq!(attempts.load(Ordering::Acquire), 2);
    assert_eq!(
        submitted.lock().as_slice(),
        ["first before stop", "second during retire"]
    );
    assert!(store.queued(&tab).unwrap().is_empty());
    for id in [&m1_id, &m2_id] {
        assert_ne!(
            svc.chat_send_ledger.status(id).unwrap().state,
            ChatSendState::Failed
        );
    }
    let target = svc.mux.read().get_tab(&tab).unwrap().clone();
    assert_eq!(
        target.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    assert_eq!(target.agent_runtime_state.unwrap()["state"], "loaded");

    // Even when quiet_stop is already cleared before handle_ensure_failure runs,
    // StoppedByPerson never degrades the runtime or fails a pending message.
    let session = for_tab(&tab).unwrap();
    let authority = svc.user_send_authority(&tab).unwrap();
    let res3 = store
        .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
        .unwrap();
    let rec3 = store
        .admit(&res3, "pending after clear", "pending after clear", None)
        .unwrap();
    svc.chat_send_ledger.admit_user(&rec3);
    let m3_id = rec3.send_id.clone();
    drop(res3);
    session.recovery.clear_person_stop();
    crate::async_runtime::block_on(handle_ensure_failure(
        svc,
        &tab,
        &session,
        &RuntimeFailure::StoppedByPerson,
    ));
    assert!(matches!(
        session.state.lock().phase,
        RuntimePhase::Unloaded { reason: None }
    ));
    assert_eq!(
        svc.chat_send_ledger.status(&m3_id).unwrap().state,
        ChatSendState::Pending
    );
}

#[test]
fn stopped_tab_transcript_page_reads_kept_history_without_starting_runtime() {
    use crate::agent::chat_types::ChatMsg;
    use crate::service::tab_chat::chatbackend_history::{
        runtime_fallback_path, ChatBackendHistory,
    };

    struct RemoveFallback(std::path::PathBuf);
    impl Drop for RemoveFallback {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    let (fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let svc = &fixture.service;
    let thread = format!("wake-stop-kept-{}", uuid::Uuid::new_v4());
    let provider = {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        let provider = target.agent_type.clone().unwrap();
        target.agent_session_id = Some(thread.clone());
        target.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
        provider
    };
    let _remove = RemoveFallback(runtime_fallback_path(&provider, &thread));
    let mut kept = ChatMsg::default();
    kept.id = "kept-row-1".into();
    kept.kind = "assistant".into();
    kept.content = "kept answer before stop".into();
    ChatBackendHistory::runtime_fallback_shared(&provider, &thread)
        .lock()
        .snapshot(vec![kept])
        .unwrap();

    prepare_sleeping_runtime_tab(svc, &tab);
    let (entered, resume_request) = tokio::sync::oneshot::channel();
    let entered = Mutex::new(Some(entered));
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            calls.fetch_add(1, Ordering::AcqRel);
            Ok(serve_session_resume(entered.lock().take(), None, None))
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
    assert_eq!(for_tab(&tab).unwrap().cache.lock().rows().len(), 0);

    let page = crate::service::agent_runtime::transport::transcript_page(svc, &tab, None).unwrap();
    assert_eq!(page.messages.len(), 1);
    assert_eq!(page.messages[0].content, "kept answer before stop");
    let (snapshot_rows, total) =
        crate::service::tab_chat::tab_current_transcript_snapshot(svc, &tab, 0).unwrap();
    assert_eq!(total, 1);
    assert_eq!(snapshot_rows[0].content, "kept answer before stop");
    let read_out = svc
        .tab_transport(&tab)
        .unwrap()
        .read_output(None, None, false, false)
        .unwrap();
    assert_eq!(read_out["output"], "kept answer before stop");
    assert_eq!(attempts.load(Ordering::Acquire), 1);
    assert!(person_stopped(&tab));

    // A passive start racing Stop never clears quiet_stop or starts the runtime.
    let passive = crate::async_runtime::block_on(
        crate::service::agent_runtime::engine::ensure_if_not_stopped(svc, &tab),
    );
    assert!(matches!(passive, Err(RuntimeFailure::StoppedByPerson)));
    assert_eq!(attempts.load(Ordering::Acquire), 1);
    assert!(person_stopped(&tab));
}

#[test]
fn restored_worker_finalizes_attempt_before_clearing_restored_flag() {
    let (mut fixture, tab, _old_peer, _cleanup) = recovery_fixture(RUNTIME_FIXTURE_SOURCE);
    let store = crate::service::plan::PlanStore::new_for_test(fixture.temp.path());
    let plan = store
        .create_plan_for_team(
            "Restored worker".into(),
            fixture.temp.path().display().to_string(),
            crate::plan::OrchestratorRef::from_tab("orch"),
            "team-orch".into(),
            vec![],
            1,
        )
        .unwrap();
    let mut plan_doc = store.get(&plan.id).unwrap();
    plan_doc.mode = crate::plan::PlanMode::Approved;
    store.save(&mut plan_doc, 2).unwrap();
    let task_id = store
        .add_task(
            &plan.id,
            crate::service::plan::NewTask {
                name: "restored-worker-task".into(),
                handle: Some("restored-worker".into()),
                personality: Some("Ada".into()),
                role_guidance: Some("Keep it bounded.".into()),
                body: "Verify restored runtime binding.".into(),
                acceptance_criteria: vec!["Finalizes attempt.".into()],
                ..Default::default()
            },
            3,
        )
        .unwrap();
    fixture.service.plan_store = Arc::new(store);
    let svc = &fixture.service;
    let (provider, nonce) = {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.role = Some(crate::multiplexer::types::AgentRole::Worker);
        (
            target.agent_type.clone().unwrap(),
            target.session_binding_nonce.clone().unwrap(),
        )
    };
    let mut params = crate::service::SpawnAgentParams {
        agent: Some(provider),
        role: Some("Worker".into()),
        plan_id: Some(plan.id.clone()),
        plan_task: Some(task_id.clone()),
        execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
        ..Default::default()
    };
    svc.prepare_worker_plan_task_spawn(&mut params).unwrap();
    svc.prepare_runtime_worker_binding(&params, &tab).unwrap();
    let attempt_id = params
        .task_launch_authority
        .as_ref()
        .unwrap()
        .attempt_id
        .clone();
    let lane = svc
        .plan_store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .lane;
    svc.plan_store
        .finish_task_dispatch(
            &plan.id,
            &task_id,
            &tab,
            &attempt_id,
            "own-thread",
            "old-nonce",
            lane,
            10,
        )
        .unwrap();
    svc.plan_store
        .acknowledge_task_attempt(&plan.id, &task_id, &tab, &attempt_id, 11)
        .unwrap();

    prepare_sleeping_runtime_tab(svc, &tab);
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .task_binding
        .as_mut()
        .unwrap()
        .attempt_id = None;

    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    assert!(svc
        .set_ext(TestProcessFactory(Box::new(move || {
            match calls.fetch_add(1, Ordering::AcqRel) {
                0 => Err(RuntimeFailure::SpawnFailed {
                    reason: "opaque startup failure".into(),
                }),
                1 => Ok(serve_session_resume(None, None, None)),
                _ => panic!("unexpected extra start attempt"),
            }
        })))
        .is_ok());

    // A failed start keeps restored_from_snapshot intact for the subsequent wake.
    assert!(svc.wake_frozen_tab(&tab).is_err());
    assert!(svc.mux.read().get_tab(&tab).unwrap().restored_from_snapshot);
    assert!(svc
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .task_binding
        .as_ref()
        .unwrap()
        .attempt_id
        .is_none());

    // Succeeding start runs bind_restored_runtime_task_session before clearing restored_from_snapshot.
    crate::async_runtime::block_on(crate::service::agent_runtime::engine::ensure(svc, &tab))
        .unwrap();
    let target = svc.mux.read().get_tab(&tab).unwrap().clone();
    assert!(!target.restored_from_snapshot);
    assert_eq!(
        target
            .task_binding
            .as_ref()
            .and_then(|binding| binding.attempt_id.as_deref()),
        Some(attempt_id.as_str())
    );
    let detail = svc.plan_store.inspect_task_for_test(&task_id).unwrap();
    assert_eq!(detail.task.execution_attempts.len(), 1);
    let attempt = &detail.task.execution_attempts[0];
    assert_eq!(attempt.id, attempt_id);
    assert_eq!(attempt.session_id.as_deref(), Some("own-thread"));
    assert_eq!(
        attempt.session_binding_nonce.as_deref(),
        Some(nonce.as_str())
    );
    assert_eq!(attempt.acknowledged_at, Some(11));
    assert!(crate::service::agent_runtime::user_delivery::ready_session(svc, &tab).is_some());
}
