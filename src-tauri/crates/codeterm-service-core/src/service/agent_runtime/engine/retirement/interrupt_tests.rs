use super::*;
use crate::agent::chat_types::ChatMsg;
use crate::multiplexer::state::MultiplexerState;
use crate::service::chat_send_transaction::ChatSendState;
use crate::service::messenger::HumanInput;
use crate::service::test_fixture::ServiceFixture;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct InterruptTestProvider {
    id: String,
    interrupt_calls: Arc<AtomicUsize>,
}

impl InterruptTestProvider {
    fn new(id: impl Into<String>, interrupt_calls: Arc<AtomicUsize>) -> Self {
        Self {
            id: id.into(),
            interrupt_calls,
        }
    }
}

#[async_trait::async_trait]
impl crate::agent::provider::AgentProvider for InterruptTestProvider {
    fn id(&self) -> &str {
        &self.id
    }
    fn display_name(&self) -> &str {
        &self.id
    }
    fn build_launch_command(&self, _: &crate::agent::provider::AgentLaunchParams) -> String {
        String::new()
    }
    fn readiness_strategy(&self) -> crate::agent::provider::ReadinessStrategy {
        crate::agent::provider::ReadinessStrategy::FixedDelay {
            duration: Duration::ZERO,
        }
    }
    fn task_delivery(&self) -> crate::agent::provider::TaskDelivery {
        crate::agent::provider::TaskDelivery::PtyInput
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<std::path::PathBuf> {
        None
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        None
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(
            serde_json::from_value(serde_json::json!({
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "git", "args": [] },
                "requestMethods": {
                    "initialize": ["initialize"],
                    "interrupt": ["turn/interrupt"]
                },
                "notificationMethods": ["item/updated", "turn/completed"]
            }))
            .unwrap(),
        )
    }
    async fn runtime_plan(
        &self,
        _ctx: &RuntimeContext,
        op: &RuntimeOperation,
    ) -> Result<RuntimePlan, codeterm_plugin::agent_runtime::RuntimeFailure> {
        match op {
            RuntimeOperation::Interrupt {
                thread_id,
                active_turn_id,
            } => {
                self.interrupt_calls.fetch_add(1, Ordering::SeqCst);
                Ok(RuntimePlan {
                    action: RuntimeAction::Request {
                        call: RpcCall {
                            target: Some(RuntimeCallTarget {
                                thread_id: thread_id.clone(),
                                turn_id: active_turn_id.clone(),
                            }),
                            method: "turn/interrupt".into(),
                            params: serde_json::json!({
                                "threadId": thread_id,
                                "turnId": active_turn_id,
                            }),
                        },
                    },
                    state: Value::Null,
                })
            }
            _ => Ok(RuntimePlan {
                action: RuntimeAction::Local,
                state: Value::Null,
            }),
        }
    }
    async fn runtime_response(
        &self,
        _ctx: &RuntimeContext,
        op: &RuntimeOperation,
        _state: &Value,
        reply: &RpcReply,
    ) -> Result<RuntimeStep, codeterm_plugin::agent_runtime::RuntimeFailure> {
        match (op, reply) {
            (RuntimeOperation::Interrupt { .. }, RpcReply::Success { .. }) => {
                Ok(RuntimeStep::Complete {
                    result: RuntimeResult::Done,
                    notification: None,
                    events: None,
                })
            }
            _ => Ok(RuntimeStep::Complete {
                result: RuntimeResult::Done,
                notification: None,
                events: None,
            }),
        }
    }
    async fn runtime_reduce(
        &self,
        _: &RuntimeContext,
        _: &Value,
        frames: &[RuntimeFrame],
    ) -> Result<RuntimeReduction, codeterm_plugin::agent_runtime::RuntimeFailure> {
        let mut events = Vec::new();
        for frame in frames {
            let RuntimeFrame::Notification { method, params } = frame else {
                continue;
            };
            match method.as_str() {
                "item/updated" => {
                    let item: ChatMsg = serde_json::from_value(params["item"].clone()).unwrap();
                    events.push(AgentRuntimeEvent::ChatItem {
                        thread_id: params["threadId"].as_str().unwrap().to_owned(),
                        item,
                    });
                }
                "turn/completed" => {
                    events.push(AgentRuntimeEvent::TurnState {
                        thread_id: params["threadId"].as_str().unwrap().to_owned(),
                        turn_id: params["turnId"].as_str().map(str::to_owned),
                        parent_thread_id: None,
                        state: RuntimeTurnState::Idle,
                        detail: Some(RuntimeTurnDetail::Interrupted),
                        status_line: None,
                        started_at: None,
                        completed_at: None,
                    });
                }
                _ => {}
            }
        }
        Ok(RuntimeReduction {
            state: Value::Null,
            events,
        })
    }
}

fn setup_active_session(
    provider: &str,
    thread: &str,
    nonce: &str,
    active_turn: Option<&str>,
    initial_rows: Vec<ChatMsg>,
    interrupt_calls: Arc<AtomicUsize>,
) -> (
    ServiceFixture,
    String,
    Arc<Session>,
    Arc<Process>,
    tokio::io::DuplexStream,
    tokio::sync::watch::Receiver<Option<bool>>,
    tokio::sync::watch::Sender<Option<RuntimeFailure>>,
) {
    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some("/tmp/switch-interrupt".into());
        tab.agent_type = Some(provider.to_owned());
        tab.agent_session_id = Some(thread.to_owned());
        tab.session_binding_nonce = Some(nonce.to_owned());
        tab.reported_session_binding_nonce = Some(nonce.to_owned());
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: provider.to_owned(),
            session_id: thread.to_owned(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(InterruptTestProvider::new(
            provider.to_owned(),
            interrupt_calls.clone(),
        )));
    let adapter: Arc<dyn crate::agent::provider::AgentProvider> = Arc::new(
        InterruptTestProvider::new(provider.to_owned(), interrupt_calls),
    );
    let tab_snap = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let (host, peer) = tokio::io::duplex(8192);
    let (reader, writer) = tokio::io::split(host);
    let (process, stop_rx, ended_tx) = Process::for_controlled_stop(
        crate::service::agent_runtime::rpc::Client::attach(reader, writer),
    );
    let process = Arc::new(process);
    let mut state = RuntimeState::unloaded(Some(thread.to_owned()));
    let epoch = state.begin();
    assert!(state.load(epoch, thread));
    if active_turn.is_some() {
        state.working(false, 10, Some(10));
    }
    let mut cache = ItemCache::default();
    for row in initial_rows {
        cache.reconcile(row);
    }
    let active_turns = active_turn
        .map(|turn_id| {
            vec![RuntimeActiveTurn {
                thread_id: thread.to_owned(),
                turn_id: turn_id.to_owned(),
                parent_thread_id: None,
                control_turn_id: None,
            }]
        })
        .unwrap_or_default();
    let session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider: provider.to_owned(),
        adapter: Mutex::new(Some(adapter)),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch,
                tab_id: tab_snap.id.clone(),
                binding_nonce: nonce.to_owned(),
                thread_id: Some(thread.to_owned()),
                active_turn_id: active_turn.map(str::to_owned),
                active_turns,
                cwd: tab_snap.cwd.clone().unwrap_or_default(),
                host_version: codeterm_build_info::version().into(),
                ..Default::default()
            },
        ),
        controls_confirmation: Mutex::new(None),
        control_changes: tokio::sync::watch::channel(()).0,
        reverted_thread: Mutex::new(None),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new("session.state", state),
        cache: Mutex::new(cache),
        host_publisher: Default::default(),
        auth: Mutex::new(RuntimeAuthState::SignedIn),
        login: TimedMutex::new("session.login", Default::default()),
        credential_stamp: Mutex::new(None),
        thread_loaded: std::sync::atomic::AtomicBool::new(true),
        stream_progress: tokio::sync::watch::channel(0).0,
        turn_requests: Mutex::new(HashMap::new()),
        hook_state: Mutex::new(Value::Null),
        maps: Mutex::new(crate::service::agent_runtime::events::RuntimeMaps::default()),
        bookkeeping: Default::default(),
        transcript_io: Default::default(),
        prompts: Mutex::new(HashMap::new()),
        prompts_cancelled: std::sync::atomic::AtomicBool::new(false),
        process: ProcessSlot::new(Some(process.clone())),
        gate: tokio::sync::Semaphore::new(1),
        initialization: Default::default(),
        compaction: Mutex::new(Default::default()),
        abort_note: Mutex::new(None),
        history_retry: Mutex::new(None),
        older_history: Default::default(),
        pending_store_binding: Mutex::new(None),
        capacity_retry: Mutex::new(Default::default()),
    });
    SESSIONS.lock().insert(tab_id.clone(), session.clone());
    (fixture, tab_id, session, process, peer, stop_rx, ended_tx)
}

#[tokio::test]
async fn forced_switch_interrupts_active_turn_waits_for_settlement_and_keeps_held_send_for_target()
{
    let provider = format!("interrupt-src-{}", uuid::Uuid::new_v4());
    let target_provider = format!("interrupt-dst-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-int-{}", uuid::Uuid::new_v4());
    let calls = Arc::new(AtomicUsize::new(0));
    let (fixture, tab_id, session, process, peer, mut stop_rx, ended_tx) = setup_active_session(
        &provider,
        &thread,
        "nonce-int-1",
        Some("turn-1"),
        vec![
            ChatMsg {
                id: "u-1".into(),
                seq: 0,
                kind: "user".into(),
                content: "write the report".into(),
                ..Default::default()
            },
            ChatMsg {
                id: "a-1".into(),
                seq: 1,
                kind: "assistant".into(),
                content: "first half".into(),
                ..Default::default()
            },
        ],
        calls.clone(),
    );
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(InterruptTestProvider::new(
            target_provider.clone(),
            Arc::new(AtomicUsize::new(0)),
        )));
    let sub = crate::service::agent_runtime::subscriber::start(
        fixture.service.clone(),
        provider.clone(),
        session.clone(),
        process.clone(),
    );

    // Hold sends for this switch and queue one human follow-up during the interrupt.
    let switch_hold = fixture
        .service
        .hold_sends_for_provider_switch(&tab_id)
        .unwrap();
    let held_send = fixture
        .service
        .start_human_chat_send(
            &tab_id,
            HumanInput::composer("follow-up during interrupt"),
            None,
            None,
        )
        .unwrap();
    fixture
        .service
        .end_sends_queued_before_provider_switch(&tab_id)
        .unwrap();
    fixture.service.note_provider_switch_source_retired(&tab_id);

    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session.context.lock().clone(),
        process: Some(process.clone()),
        require_fallback_mirror: false,
        force: true,
        cli: Mutex::new(None),
    };
    let (peer_read, mut peer_write) = tokio::io::split(peer);
    let (stopped_tx, stopped_rx) = tokio::sync::oneshot::channel();
    let thread_for_peer = thread.clone();
    let peer_task = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        let req_line = lines.next_line().await.unwrap().unwrap();
        let req: Value = serde_json::from_str(&req_line).unwrap();
        assert_eq!(req["method"], "turn/interrupt");
        assert_eq!(req["params"]["threadId"], thread_for_peer);
        assert_eq!(req["params"]["turnId"], "turn-1");
        let reply = serde_json::json!({
            "jsonrpc": "2.0",
            "id": req["id"],
            "result": {}
        })
        .to_string();
        peer_write.write_all(reply.as_bytes()).await.unwrap();
        peer_write.write_all(b"\n").await.unwrap();
        let flushed = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "item/updated",
            "params": {
                "threadId": thread_for_peer,
                "item": {
                    "id": "a-1",
                    "type": "assistant",
                    "content": "first half + flushed tail"
                }
            }
        })
        .to_string();
        peer_write.write_all(flushed.as_bytes()).await.unwrap();
        peer_write.write_all(b"\n").await.unwrap();
        let settled = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "turn/completed",
            "params": {
                "threadId": thread_for_peer,
                "turnId": "turn-1"
            }
        })
        .to_string();
        peer_write.write_all(settled.as_bytes()).await.unwrap();
        peer_write.write_all(b"\n").await.unwrap();
        peer_write.flush().await.unwrap();
        stop_rx.changed().await.unwrap();
        drop(peer_write);
        let _ = stopped_tx.send(());
        // Verify no queued human message was written to the retiring provider after settlement.
        assert!(lines.next_line().await.unwrap().is_none());
    });

    let svc = fixture.service.clone();
    let tab_for_task = tab_id.clone();
    let session_for_task = session.clone();
    let stop_task = tokio::spawn(async move {
        stop_session_scoped_with_deadlines(
            &svc,
            &tab_for_task,
            session_for_task,
            Some(&retirement),
            None,
            None,
            None,
        )
        .await
    });

    stopped_rx.await.unwrap();
    let exit_reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    process.client.close(exit_reason.clone());
    ended_tx.send_replace(Some(exit_reason));
    peer_task.await.unwrap();
    let outcome = stop_task.await.unwrap().unwrap();
    sub.await.unwrap();

    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(outcome.interrupted_turn);
    let shown: Vec<&str> = outcome
        .shown_assistant_rows
        .iter()
        .map(|row| row.content.as_str())
        .collect();
    assert_eq!(shown, vec!["first half + flushed tail"]);
    assert!(
        !session
            .cache
            .lock()
            .rows()
            .any(|row| row.id.starts_with("runtime-ended:")),
        "requested forced switch must not append a Turn aborted row"
    );
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .and_then(|state| state[crate::service::unit_hint::ROUNDS_KEY].as_u64())
            .unwrap_or(0),
        0,
        "interrupted turn must not count a completed KPI round"
    );

    // Held message stayed pending during interrupt and carries once to the new provider.
    let mid_status = fixture
        .service
        .chat_send_ledger
        .status(&held_send.send_id)
        .unwrap();
    assert_eq!(mid_status.state, ChatSendState::Pending);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(target_provider.clone());
        tab.agent_session_id = Some("target-session-1".into());
        tab.session_binding_nonce = Some("nonce-target-1".into());
        tab.reported_session_binding_nonce = Some("nonce-target-1".into());
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: target_provider.clone(),
            session_id: "target-session-1".into(),
        };
    }
    switch_hold.handoff_accepted(&target_provider, "target-session-1");
    drop(switch_hold);

    let queued = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab_id)
        .unwrap();
    assert_eq!(queued.len(), 1);
    let carried = fixture
        .service
        .carry_switched_user_send(&queued[0])
        .unwrap()
        .expect("held message must carry once to the target session");
    assert_eq!(carried.authority.provider_id, target_provider);
    assert_eq!(
        carried.authority.observed_session_id.as_deref(),
        Some("target-session-1")
    );
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .queued(&tab_id)
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn forced_switch_completes_when_provider_ignores_interrupt_until_deadline() {
    let provider = format!("interrupt-hang-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-hang-{}", uuid::Uuid::new_v4());
    let calls = Arc::new(AtomicUsize::new(0));
    let (fixture, tab_id, session, process, peer, mut stop_rx, ended_tx) = setup_active_session(
        &provider,
        &thread,
        "nonce-hang-1",
        Some("turn-hang"),
        vec![
            ChatMsg {
                id: "u-1".into(),
                seq: 0,
                kind: "user".into(),
                content: "long answer".into(),
                ..Default::default()
            },
            ChatMsg {
                id: "a-cut".into(),
                seq: 1,
                kind: "assistant".into(),
                content: "partial text shown before hang".into(),
                ..Default::default()
            },
        ],
        calls.clone(),
    );
    let sub = crate::service::agent_runtime::subscriber::start(
        fixture.service.clone(),
        provider.clone(),
        session.clone(),
        process.clone(),
    );
    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session.context.lock().clone(),
        process: Some(process.clone()),
        require_fallback_mirror: false,
        force: true,
        cli: Mutex::new(None),
    };
    let (peer_read, _peer_write) = tokio::io::split(peer);
    let (saw_interrupt_tx, saw_interrupt_rx) = tokio::sync::oneshot::channel();
    let peer_task = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        if let Ok(Some(req_line)) = lines.next_line().await {
            let req: Value = serde_json::from_str(&req_line).unwrap();
            assert_eq!(req["method"], "turn/interrupt");
            let _ = saw_interrupt_tx.send(());
        }
        // Ignore the interrupt completely until the host shuts us down.
        let _ = stop_rx.changed().await;
    });

    let svc = fixture.service.clone();
    let tab_for_task = tab_id.clone();
    let session_for_task = session.clone();
    let short_interrupt_deadline = tokio::time::Instant::now() + Duration::from_millis(250);
    let stop_task = tokio::spawn(async move {
        stop_session_scoped_with_deadlines(
            &svc,
            &tab_for_task,
            session_for_task,
            Some(&retirement),
            None,
            None,
            Some(short_interrupt_deadline),
        )
        .await
    });

    let _ = saw_interrupt_rx.await;
    peer_task.await.unwrap();
    let exit_reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    process.client.close(exit_reason.clone());
    ended_tx.send_replace(Some(exit_reason));
    let outcome = stop_task.await.unwrap().unwrap();
    sub.await.unwrap();

    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(outcome.interrupted_turn);
    let shown: Vec<&str> = outcome
        .shown_assistant_rows
        .iter()
        .map(|row| row.content.as_str())
        .collect();
    assert_eq!(shown, vec!["partial text shown before hang"]);
}

#[tokio::test]
async fn idle_unforced_and_refused_switches_never_send_interrupt() {
    // 1. Idle forced switch skips interrupt completely.
    let idle_provider = format!("interrupt-idle-{}", uuid::Uuid::new_v4());
    let idle_thread = format!("thread-idle-{}", uuid::Uuid::new_v4());
    let idle_calls = Arc::new(AtomicUsize::new(0));
    let (fixture, tab_id, session, process, _peer, mut stop_rx, ended_tx) = setup_active_session(
        &idle_provider,
        &idle_thread,
        "nonce-idle-1",
        None,
        Vec::new(),
        idle_calls.clone(),
    );
    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session.context.lock().clone(),
        process: Some(process.clone()),
        require_fallback_mirror: false,
        force: true,
        cli: Mutex::new(None),
    };
    let svc = fixture.service.clone();
    let tab_for_task = tab_id.clone();
    let session_for_task = session.clone();
    let stop_task = tokio::spawn(async move {
        stop_session_scoped_with_deadlines(
            &svc,
            &tab_for_task,
            session_for_task,
            Some(&retirement),
            None,
            None,
            None,
        )
        .await
    });
    stop_rx.changed().await.unwrap();
    let exit_reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    process.client.close(exit_reason.clone());
    ended_tx.send_replace(Some(exit_reason));
    let idle_outcome = stop_task.await.unwrap().unwrap();
    assert_eq!(idle_calls.load(Ordering::SeqCst), 0);
    assert!(!idle_outcome.interrupted_turn);
    assert!(idle_outcome.shown_assistant_rows.is_empty());

    // 2. Refused switch (superseded authority) leaves the active turn running and sends no interrupt.
    let refused_provider = format!("interrupt-refused-{}", uuid::Uuid::new_v4());
    let refused_thread = format!("thread-refused-{}", uuid::Uuid::new_v4());
    let refused_calls = Arc::new(AtomicUsize::new(0));
    let (fixture2, tab_id2, session2, process2, _peer2, _stop_rx2, _ended_tx2) =
        setup_active_session(
            &refused_provider,
            &refused_thread,
            "nonce-live-2",
            Some("turn-live-2"),
            Vec::new(),
            refused_calls.clone(),
        );
    let mut stale_snapshot = fixture2
        .service
        .mux
        .read()
        .get_tab(&tab_id2)
        .cloned()
        .unwrap();
    stale_snapshot.session_binding_nonce = Some("nonce-stale-2".into());
    let refused_retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &stale_snapshot,
        ),
        context: session2.context.lock().clone(),
        process: Some(process2),
        require_fallback_mirror: false,
        force: true,
        cli: Mutex::new(None),
    };
    let err = stop_session_scoped_with_deadlines(
        &fixture2.service,
        &tab_id2,
        session2.clone(),
        Some(&refused_retirement),
        None,
        None,
        None,
    )
    .await
    .unwrap_err();
    assert!(err.starts_with("provider_switch_superseded:"), "got {err}");
    assert_eq!(refused_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        session2.context.lock().active_turn_id.as_deref(),
        Some("turn-live-2")
    );
    assert!(!session2.gate.is_closed());
    SESSIONS.lock().remove(&tab_id2);
}

#[tokio::test]
async fn ignored_interrupt_bounds_cleanup_and_finish_inside_single_stop_deadline() {
    let provider = format!("interrupt-bound-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-bound-{}", uuid::Uuid::new_v4());
    let calls = Arc::new(AtomicUsize::new(0));
    let (fixture, tab_id, session, process, peer, stop_rx, ended_tx) = setup_active_session(
        &provider,
        &thread,
        "nonce-bound-1",
        Some("turn-bound"),
        vec![
            ChatMsg {
                id: "u-1".into(),
                seq: 0,
                kind: "user".into(),
                content: "still streaming".into(),
                ..Default::default()
            },
            ChatMsg {
                id: "a-1".into(),
                seq: 1,
                kind: "assistant".into(),
                content: "shown before deadline".into(),
                ..Default::default()
            },
        ],
        calls.clone(),
    );
    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session.context.lock().clone(),
        process: Some(process.clone()),
        require_fallback_mirror: false,
        force: true,
        cli: Mutex::new(None),
    };
    let (peer_read, _peer_write) = tokio::io::split(peer);
    let peer_reader = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        let _ = lines.next_line().await;
        // Ignore both interrupt and shutdown until the test confirms process exit.
        std::future::pending::<()>().await;
    });

    let mut retired_changes = session.control_changes.subscribe();
    // Share one tight absolute deadline across interrupt, background cleanup, and process finish.
    let shared_deadline = tokio::time::Instant::now() + Duration::from_millis(80);
    let err = stop_session_scoped_with_deadlines(
        &fixture.service,
        &tab_id,
        session.clone(),
        Some(&retirement),
        Some(shared_deadline),
        Some(shared_deadline),
        Some(shared_deadline),
    )
    .await
    .unwrap_err();

    assert!(
        err.starts_with("provider_switch_source_stopping:")
            && err.contains("previous agent is still closing"),
        "unconfirmed deadline expiry must report still closing: {err}"
    );
    assert!(
        stop_rx.borrow().is_some(),
        "process shutdown must still be signaled once interrupt hits the shared deadline"
    );
    assert!(
        matches!(session.state.lock().phase, RuntimePhase::Degraded { .. }),
        "expiring the shared stop deadline must degrade the session via existing failure handling"
    );
    assert!(
        for_tab(&tab_id).is_some_and(|current| Arc::ptr_eq(&current, &session)),
        "closed session must remain registered until process exit is confirmed"
    );

    // Once process exit is confirmed, the exit watcher completes tab-scoped cleanup BEFORE freeing
    // the SESSIONS slot so a restarted launch cannot be revoked by the old exit watcher.
    let cleanup_done = Arc::new(tokio::sync::Notify::new());
    let allow_slot_release = Arc::new(tokio::sync::Notify::new());
    EXIT_CLEANUP_HOOK.lock().insert(
        tab_id.clone(),
        (cleanup_done.clone(), allow_slot_release.clone()),
    );
    let exit_reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    process.client.close(exit_reason.clone());
    ended_tx.send_replace(Some(exit_reason));
    tokio::time::timeout(Duration::from_secs(5), cleanup_done.notified())
        .await
        .expect("exit watcher must run tab-scoped cleanup once process exit is confirmed");
    assert!(
        matches!(
            session.state.lock().phase,
            RuntimePhase::Unloaded { reason: None }
        ),
        "session teardown must complete before freeing SESSIONS"
    );
    assert!(
        for_tab(&tab_id).is_some_and(|current| Arc::ptr_eq(&current, &session)),
        "SESSIONS slot must remain held until tab-scoped cleanup finishes so Restart waits"
    );
    allow_slot_release.notify_one();
    tokio::time::timeout(Duration::from_secs(5), async {
        while for_tab(&tab_id).is_some() {
            retired_changes.changed().await.unwrap();
        }
    })
    .await
    .expect("exit watcher must remove the closed session once cleanup completes");
    assert!(for_tab(&tab_id).is_none());

    // A fresh session on the same tab now succeeds without hitting Superseded from the old closed gate.
    let (restarted_host, _restarted_peer) = tokio::io::duplex(4096);
    let (r_reader, r_writer) = tokio::io::split(restarted_host);
    let (restarted_proc, mut restarted_stop_rx, restarted_ended_tx) = Process::for_controlled_stop(
        crate::service::agent_runtime::rpc::Client::attach(r_reader, r_writer),
    );
    let restarted_proc = Arc::new(restarted_proc);
    let mut restarted_state = RuntimeState::unloaded(Some(thread.clone()));
    let restarted_epoch = restarted_state.begin();
    assert!(restarted_state.load(restarted_epoch, &thread));
    let restarted_adapter = session.adapter.lock().clone();
    let restarted_session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider: provider.clone(),
        adapter: Mutex::new(restarted_adapter),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch: restarted_epoch,
                tab_id: tab_id.clone(),
                binding_nonce: "nonce-bound-1".into(),
                thread_id: Some(thread.clone()),
                cwd: snapshot.cwd.clone().unwrap_or_default(),
                host_version: codeterm_build_info::version().into(),
                ..Default::default()
            },
        ),
        controls_confirmation: Mutex::new(None),
        control_changes: tokio::sync::watch::channel(()).0,
        reverted_thread: Mutex::new(None),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new("session.state", restarted_state),
        cache: Mutex::new(ItemCache::default()),
        host_publisher: Default::default(),
        auth: Mutex::new(RuntimeAuthState::SignedIn),
        login: TimedMutex::new("session.login", Default::default()),
        credential_stamp: Mutex::new(None),
        thread_loaded: std::sync::atomic::AtomicBool::new(true),
        stream_progress: tokio::sync::watch::channel(0).0,
        turn_requests: Mutex::new(HashMap::new()),
        hook_state: Mutex::new(Value::Null),
        maps: Mutex::new(crate::service::agent_runtime::events::RuntimeMaps::default()),
        bookkeeping: Default::default(),
        transcript_io: Default::default(),
        prompts: Mutex::new(HashMap::new()),
        prompts_cancelled: std::sync::atomic::AtomicBool::new(false),
        process: ProcessSlot::new(Some(restarted_proc.clone())),
        gate: tokio::sync::Semaphore::new(1),
        initialization: Default::default(),
        compaction: Mutex::new(Default::default()),
        abort_note: Mutex::new(None),
        history_retry: Mutex::new(None),
        older_history: Default::default(),
        pending_store_binding: Mutex::new(None),
        capacity_retry: Mutex::new(Default::default()),
    });
    SESSIONS
        .lock()
        .insert(tab_id.clone(), restarted_session.clone());
    assert!(
        restarted_session.gate.try_acquire().is_ok(),
        "restarted session must be live with an open gate"
    );
    let svc_cleanup = fixture.service.clone();
    let tab_cleanup = tab_id.clone();
    let stop_restarted =
        tokio::spawn(
            async move { stop_session(&svc_cleanup, &tab_cleanup, restarted_session).await },
        );
    restarted_stop_rx.changed().await.unwrap();
    let ok_exit = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    restarted_proc.client.close(ok_exit.clone());
    restarted_ended_tx.send_replace(Some(ok_exit));
    stop_restarted.await.unwrap().unwrap();
    peer_reader.abort();
}
