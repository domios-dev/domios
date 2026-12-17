use super::*;
use crate::service::agent_runtime::model::RuntimeFailure;
use std::time::Duration;

fn wait_requests(fixture: &RuntimeFixture, expected: usize) {
    crate::async_runtime::block_on(async {
        let mut events = fixture.request_events.clone();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                events.borrow_and_update();
                if fixture.requests().len() >= expected {
                    return;
                }
                events.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
}

fn wait_loaded(fixture: &RuntimeFixture, old_epoch: u64) {
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                if session.context.lock().epoch > old_epoch
                    && session
                        .thread_loaded
                        .load(std::sync::atomic::Ordering::Acquire)
                    && fixture
                        .service
                        .mux
                        .read()
                        .get_tab(&fixture.tab)
                        .unwrap()
                        .agent_state
                        .as_ref()
                        .is_some_and(|state| {
                            state.state == codeterm_types::pty::TimelineState::Idle
                        })
                {
                    return;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
}

fn crash_worker_during_turn(fixture: &RuntimeFixture) -> usize {
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    agent_runtime::transport::send(
        &fixture.service,
        &fixture.tab,
        &crate::service::messenger::AgentInput::Human(
            crate::service::messenger::HumanInput::composer("opaque interrupted input"),
        ),
        None,
    )
    .unwrap();
    assert!(session.context.lock().active_turn_id.is_some());
    let count = fixture.requests().len();
    fixture.exits.lock().pop().unwrap().send(()).unwrap();
    count
}

#[test]
fn crashed_worker_resumes_own_thread_once_and_replacement_crash_stops() {
    let mut methods = fixture_request_methods();
    methods.insert("control".into(), json!(["control", "thread/inject_items"]));
    let fixture =
        RuntimeFixture::prepared_with_runtime(SOURCE, true, json!({"requestMethods": methods}))
            .launch();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let original = session.context.lock().clone();
    let (notified, notification) = std::sync::mpsc::channel();
    fixture.ui.listen("notification-created", move |_| {
        let _ = notified.send(());
    });
    let count = crash_worker_during_turn(&fixture);
    wait_requests(&fixture, count + 5);
    let requests = fixture.requests();
    assert_eq!(
        requests[count..]
            .iter()
            .map(|r| r["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "initialize",
            "resumeThread",
            "readHistory",
            "thread/inject_items",
            "submitTurn"
        ]
    );
    assert_eq!(requests[count + 1]["params"]["threadId"], "own-thread");
    let injection = &requests[count + 3]["params"];
    assert_eq!(injection["threadId"], "own-thread");
    assert_eq!(injection["action"], "restoreContext");
    let abort_note = &injection["value"]["additionalContext"][0];
    assert_eq!(abort_note["key"], "domios-turn-aborted");
    assert_eq!(abort_note["kind"], "application");
    assert_eq!(requests[count + 4]["params"]["threadId"], "own-thread");
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["params"]["input"]["text"] == "opaque interrupted input")
            .count(),
        1
    );
    assert_ne!(
        requests[count - 1]["params"]["sendId"],
        requests[count + 4]["params"]["sendId"]
    );
    assert_ne!(session.context.lock().binding_nonce, original.binding_nonce);
    assert_eq!(session.context.lock().thread_id, original.thread_id);
    let records = fixture.service.lifecycle_journal.load().records;
    assert!(records.iter().any(|record| matches!(record,
        crate::session::lifecycle::JournalRecord::Transition { entry }
        if matches!(&entry.transition, crate::session::lifecycle::LifecycleTransition::RuntimeExited { diagnostics }
            if diagnostics.contains("PipeEof") && diagnostics.contains("after_compaction=false") && diagnostics.contains("unexpected=true") && diagnostics.contains("requested: false")))), "runtime exit must be journaled before replacement requests: {records:?}");
    session
        .process
        .lock()
        .as_ref()
        .unwrap()
        .client
        .close(RuntimeFailure::ProcessExited {
            code: Some(1),
            signal: None,
            stderr: "fixture repeated crash".into(),
            requested: false,
        });
    notification.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(fixture.requests().len(), count + 5);
    let state = session.state.lock().snapshot();
    assert_eq!(serde_json::to_value(state).unwrap()["state"], "degraded");
    assert!(fixture.service.lifecycle_journal.load().records.iter().any(|record| matches!(record,
        crate::session::lifecycle::JournalRecord::Transition { entry }
        if matches!(&entry.transition, crate::session::lifecycle::LifecycleTransition::RuntimeExited { diagnostics }
            if diagnostics.contains("fixture repeated crash") && diagnostics.contains("code: Some(1)")))));
    assert_eq!(
        fixture
            .service
            .notif
            .lock()
            .list(false)
            .iter()
            .filter(|n| n.title == "Chat backend unavailable")
            .count(),
        1
    );
}

#[test]
fn crashed_worker_without_context_injection_still_resumes() {
    let fixture = RuntimeFixture::new();
    let count = crash_worker_during_turn(&fixture);
    wait_requests(&fixture, count + 4);
    let requests = fixture.requests();
    assert_eq!(
        requests[count..]
            .iter()
            .map(|request| request["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["initialize", "resumeThread", "readHistory", "submitTurn"]
    );
    assert_eq!(requests[count + 1]["params"]["threadId"], "own-thread");
    assert_eq!(requests[count + 3]["params"]["threadId"], "own-thread");
}

#[test]
fn idle_runtime_recovers_without_a_continuation_for_every_role() {
    use crate::multiplexer::types::AgentRole;
    use codeterm_types::agent::role_kind::builtins;
    for (role, profile) in [
        (None, None),
        (Some(AgentRole::Manager), Some(builtins::GENERAL_AGENT)),
        (Some(AgentRole::Worker), Some(builtins::WORKER)),
        (Some(AgentRole::Manager), Some(builtins::ORCHESTRATOR)),
        (Some(AgentRole::Manager), Some(builtins::PLANNER)),
    ] {
        let fixture = RuntimeFixture::new();
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&fixture.tab)
            .unwrap()
            .role = role;
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&fixture.tab)
            .unwrap()
            .role_profile = profile.map(str::to_string);
        let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
        let old_epoch = session.context.lock().epoch;
        let count = fixture.requests().len();
        session
            .process
            .lock()
            .as_ref()
            .unwrap()
            .client
            .close(RuntimeFailure::PipeEof);
        wait_requests(&fixture, count + 3);
        wait_loaded(&fixture, old_epoch);
        assert_eq!(
            fixture.requests()[count + 1]["params"]["threadId"],
            "own-thread"
        );
        assert!(fixture.requests()[count..]
            .iter()
            .all(|r| r["method"] != "submitTurn"));
    }
}

#[test]
fn provider_update_non_cli_runtime_host_stays_ready_with_unrelated_version() {
    let fixture = RuntimeFixture::prepared_with_launch_profiles(
        SOURCE,
        true,
        Some(json!({"hosted": {"binary": "node", "args": []}})),
    );
    agent_runtime::transport::launch(
        &fixture.service,
        PROVIDER,
        &fixture.tab,
        json!({"launchProfile": "hosted", "systemPrompt": PROMPT, "model": "supplied-model"}),
    )
    .unwrap();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let original = session.context.lock().clone();
    let count = fixture.requests().len();
    crate::service::provider_runtime_update::completed(
        &fixture.service,
        PROVIDER,
        "2.1.351",
        "2.1.352",
    );
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                let context = session.context.lock().clone();
                if context.binding_nonce != original.binding_nonce
                    && session
                        .thread_loaded
                        .load(std::sync::atomic::Ordering::Acquire)
                    && matches!(
                        session.state.lock().phase,
                        agent_runtime::model::RuntimePhase::Ready
                    )
                {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
    let requests = fixture.requests();
    assert_eq!(
        requests[count..]
            .iter()
            .filter(|request| request["method"] == "initialize")
            .count(),
        1
    );
    assert_eq!(
        requests[count..]
            .iter()
            .filter(|request| request["method"] == "resumeThread")
            .count(),
        1
    );
    assert_eq!(session.context.lock().thread_id, original.thread_id);
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert_eq!(tab.agent_runtime_state.as_ref().unwrap()["state"], "loaded");
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["binaryVersion"],
        "fixture-runtime"
    );
    agent_runtime::transport::send(
        &fixture.service,
        &fixture.tab,
        &crate::service::messenger::AgentInput::Human(
            crate::service::messenger::HumanInput::composer("opaque post-update input"),
        ),
        None,
    )
    .unwrap();
}

fn wait_degraded(fixture: &RuntimeFixture, session: &Arc<agent_runtime::engine::Session>) {
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                if fixture
                    .service
                    .mux
                    .read()
                    .get_tab(&fixture.tab)
                    .unwrap()
                    .agent_runtime_state
                    .as_ref()
                    .is_some_and(|state| state["state"] == "degraded")
                {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
}

#[test]
fn provider_update_real_failure_shows_reason_and_recovers_on_next_send_or_wake() {
    for mode in ["send", "wake", "wake_agent_ready"] {
        let fixture = RuntimeFixture::new();
        let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
        let thread = session.context.lock().thread_id.clone();
        let count = fixture.requests().len();
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&fixture.tab)
            .unwrap()
            .agent_runtime_config =
            Some(json!({"systemPrompt": "opaque refused identity", "model": "supplied-model"}));
        crate::service::provider_runtime_update::completed(
            &fixture.service,
            PROVIDER,
            "1.0",
            "fixture-runtime",
        );
        wait_degraded(&fixture, &session);

        let requests = fixture.requests();
        assert_eq!(
            requests[count..]
                .iter()
                .filter(|request| request["method"] == "initialize")
                .count(),
            2
        );
        assert_eq!(
            requests[count..]
                .iter()
                .filter(|request| request["method"] == "resumeThread")
                .count(),
            2
        );
        let state = fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .agent_runtime_state
            .clone()
            .unwrap();
        assert_eq!(state["state"], "degraded");
        assert_eq!(state["failureCode"], "process_unavailable");
        assert!(
            state["reason"]
                .as_str()
                .is_some_and(|reason| reason.contains("fixture load refused")),
            "unexpected degraded reason: {state}"
        );

        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&fixture.tab)
            .unwrap()
            .agent_runtime_config =
            Some(json!({"systemPrompt": PROMPT, "model": "supplied-model"}));

        match mode {
            "send" => {
                agent_runtime::transport::send(
                    &fixture.service,
                    &fixture.tab,
                    &crate::service::messenger::AgentInput::Human(
                        crate::service::messenger::HumanInput::composer(
                            "opaque post-failure input",
                        ),
                    ),
                    None,
                )
                .unwrap();
            }
            "wake" => {
                fixture.service.wake_tab_on_request(&fixture.tab).unwrap();
            }
            "wake_agent_ready" => {
                fixture
                    .service
                    .mux
                    .write()
                    .get_tab_mut(&fixture.tab)
                    .unwrap()
                    .boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);
                fixture.service.wake_tab_on_request(&fixture.tab).unwrap();
            }
            _ => unreachable!(),
        }

        let current = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
        assert!(matches!(
            current.state.lock().phase,
            agent_runtime::model::RuntimePhase::Ready
        ));
        assert_eq!(current.context.lock().thread_id, thread);
        let tab = fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .clone();
        assert_eq!(tab.agent_runtime_state.as_ref().unwrap()["state"], "loaded");
    }
}
