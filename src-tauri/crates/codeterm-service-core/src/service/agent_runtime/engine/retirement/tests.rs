use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

#[test]
fn retired_epoch_floor_keeps_sleep_wake_epochs_monotonic_for_same_binding() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    remember_retired_epoch(&fixture.service, &tab, "nonce-a", 3);
    let woken = initial_state(&tab, "nonce-a", Some("thread".into()), None);
    assert_eq!(woken.epoch, 3);
    let other_nonce = initial_state(&tab, "nonce-b", Some("thread".into()), None);
    assert_eq!(other_nonce.epoch, 0);
    fixture.service.mux.write().remove_tab(&tab);
    remember_retired_epoch(&fixture.service, &tab, "nonce-a", 4);
    let after_close = initial_state(&tab, "nonce-a", Some("thread".into()), None);
    assert_eq!(after_close.epoch, 0);
}

struct MirrorTestProvider {
    id: String,
    reduce_gate: Option<(String, Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
}

impl MirrorTestProvider {
    fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            reduce_gate: None,
        }
    }

    fn with_reduce_gate(
        id: impl Into<String>,
        item_id: impl Into<String>,
        entered: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    ) -> Self {
        Self {
            id: id.into(),
            reduce_gate: Some((item_id.into(), entered, release)),
        }
    }
}

#[async_trait::async_trait]
impl crate::agent::provider::AgentProvider for MirrorTestProvider {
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
                    "readHistory": ["session.messages"]
                },
                "notificationMethods": ["item/updated"]
            }))
            .unwrap(),
        )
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
            if method != "item/updated" {
                continue;
            }
            let item: codeterm_types::agent::chat_types::ChatMsg =
                serde_json::from_value(params["item"].clone()).unwrap();
            if let Some((gate_id, entered, release)) = &self.reduce_gate {
                if item.id == *gate_id {
                    entered.notify_one();
                    release.notified().await;
                }
            }
            events.push(AgentRuntimeEvent::ChatItem {
                thread_id: params["threadId"].as_str().unwrap().to_owned(),
                item,
            });
        }
        Ok(RuntimeReduction {
            state: Value::Null,
            events,
        })
    }
}

async fn push_chat_item_notification(
    peer: &mut tokio::io::DuplexStream,
    thread_id: &str,
    item: &codeterm_types::agent::chat_types::ChatMsg,
) {
    use tokio::io::AsyncWriteExt;
    let line = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "item/updated",
        "params": {
            "threadId": thread_id,
            "item": item,
        }
    })
    .to_string();
    peer.write_all(line.as_bytes()).await.unwrap();
    peer.write_all(b"\n").await.unwrap();
    peer.flush().await.unwrap();
}

struct RemoveMirrorOnDrop(std::path::PathBuf);
impl Drop for RemoveMirrorOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn controlled_mirror_session(
    provider: &str,
    adapter: Arc<dyn crate::agent::provider::AgentProvider>,
    tab: &crate::multiplexer::types::Tab,
    initial_rows: Vec<codeterm_types::agent::chat_types::ChatMsg>,
) -> (
    Arc<Session>,
    Arc<Process>,
    tokio::io::DuplexStream,
    tokio::sync::watch::Receiver<Option<bool>>,
    tokio::sync::watch::Sender<Option<RuntimeFailure>>,
) {
    let (host, peer) = tokio::io::duplex(4096);
    let (reader, writer) = tokio::io::split(host);
    let (process, stop_rx, ended_tx) = Process::for_controlled_stop(
        crate::service::agent_runtime::rpc::Client::attach(reader, writer),
    );
    let process = Arc::new(process);
    let mut state = RuntimeState::unloaded(tab.agent_session_id.clone());
    let epoch = state.begin();
    assert!(state.load(epoch, tab.agent_session_id.as_deref().unwrap()));
    let mut cache = ItemCache::default();
    for row in initial_rows {
        cache.reconcile(row);
    }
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
                tab_id: tab.id.clone(),
                binding_nonce: tab.session_binding_nonce.clone().unwrap(),
                thread_id: tab.agent_session_id.clone(),
                cwd: tab.cwd.clone().unwrap_or_default(),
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
    (session, process, peer, stop_rx, ended_tx)
}

#[tokio::test]
async fn stop_switch_waits_for_subscriber_drain_and_includes_queued_delta_in_handoff() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let provider = format!("mirror-retire-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-retire-{}", uuid::Uuid::new_v4());
    let _cleanup = RemoveMirrorOnDrop(
        crate::service::tab_chat::chatbackend_history::runtime_fallback_path(&provider, &thread),
    );
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some("/tmp/mirror-retire".into());
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some(thread.clone());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.reported_session_binding_nonce = Some("nonce-1".into());
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(MirrorTestProvider::new(provider.clone())));
    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let adapter: Arc<dyn crate::agent::provider::AgentProvider> =
        Arc::new(MirrorTestProvider::with_reduce_gate(
            provider.clone(),
            "r2",
            entered.clone(),
            release.clone(),
        ));
    let (session, process, mut peer, mut stop_rx, ended_tx) =
        controlled_mirror_session(&provider, adapter, &snapshot, Vec::new());
    SESSIONS.lock().insert(tab_id.clone(), session.clone());
    let sub = crate::service::agent_runtime::subscriber::start(
        fixture.service.clone(),
        provider.clone(),
        session.clone(),
        process.clone(),
    );
    let mut tap = process.client.subscribe();

    // Deliver the initial row through the real subscriber queue before starting the switch.
    let mut progress = session.stream_progress.subscribe();
    push_chat_item_notification(
        &mut peer,
        &thread,
        &codeterm_types::agent::chat_types::ChatMsg {
            id: "r1".into(),
            seq: 0,
            kind: "user".into(),
            content: "before-stop-line".into(),
            ..Default::default()
        },
    )
    .await;
    let _ = tap.recv().await.unwrap();
    progress.wait_for(|&seq| seq >= 1).await.unwrap();

    let retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session.context.lock().clone(),
        process: Some(process.clone()),
        require_fallback_mirror: true,
        force: false,
        cli: Mutex::new(None),
    };
    let svc = fixture.service.clone();
    let tab_for_task = tab_id.clone();
    let session_for_task = session.clone();
    let stop_task = tokio::spawn(async move {
        stop_session_scoped(&svc, &tab_for_task, session_for_task, Some(&retirement)).await
    });

    // Wait until pre-stop flush succeeded and process.finish() requested shutdown.
    stop_rx.changed().await.unwrap();
    let mid_rows = transcript::fallback_rows(&provider, &thread)
        .unwrap()
        .expect("pre-stop check must have flushed initial row");
    assert_eq!(mid_rows.len(), 1);
    assert_eq!(mid_rows[0].content, "before-stop-line");

    // Queue r2 (held mid-reduction) and r3 (still queued in broadcast) before process exit.
    push_chat_item_notification(
        &mut peer,
        &thread,
        &codeterm_types::agent::chat_types::ChatMsg {
            id: "r2".into(),
            seq: 1,
            kind: "assistant".into(),
            content: "streamed-during-stop-line".into(),
            ..Default::default()
        },
    )
    .await;
    let _ = tap.recv().await.unwrap();
    entered.notified().await;
    push_chat_item_notification(
        &mut peer,
        &thread,
        &codeterm_types::agent::chat_types::ChatMsg {
            id: "r3".into(),
            seq: 2,
            kind: "assistant".into(),
            content: "queued-behind-stop-line".into(),
            ..Default::default()
        },
    )
    .await;
    let _ = tap.recv().await.unwrap();

    let exit_reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    process.client.close(exit_reason.clone());
    ended_tx.send_replace(Some(exit_reason));

    // Process ended, but retirement must wait for the subscriber to drain r2 and r3.
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert!(
        !stop_task.is_finished(),
        "final snapshot must wait for subscriber::start to finish draining"
    );

    release.notify_one();
    let outcome = stop_task.await.unwrap().unwrap();
    sub.await.unwrap();
    assert_eq!(
        outcome,
        Some(transcript::SwitchFallbackMirror::Flushed(
            transcript::FallbackMirrorFlush { truncated: false }
        ))
    );
    let final_rows = transcript::fallback_rows(&provider, &thread)
        .unwrap()
        .expect("post-stop snapshot must contain initial and drained subscriber rows");
    let texts: Vec<&str> = final_rows.iter().map(|row| row.content.as_str()).collect();
    assert_eq!(
        texts,
        vec![
            "before-stop-line",
            "streamed-during-stop-line",
            "queued-behind-stop-line",
        ]
    );

    // Pre-stop, in-flight, and broadcast-queued rows all enter the incremental return handoff.
    let target_visit = crate::multiplexer::types::ContextEpochArchive {
        provider: "prior-provider".into(),
        cwd: "/tmp/mirror-retire".into(),
        session_id: "prior-s1".into(),
        transport: crate::multiplexer::types::ContextEpochTransport::ChatBackend,
        boundary: crate::multiplexer::types::ContextEpochBoundary::ProviderHandoff,
        visit: Some(crate::multiplexer::types::ProviderSessionVisit {
            id: "v-prior".into(),
            tab_id: tab_id.clone(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 1,
            start_after: None,
            end_at: None,
            end_offset: Some(1),
            start_digest: None,
            end_digest: None,
            source_identity: Some("structured:prior-s1".into()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let mirror_visit = crate::multiplexer::types::ContextEpochArchive {
        provider: provider.clone(),
        cwd: "/tmp/mirror-retire".into(),
        session_id: thread.clone(),
        transport: crate::multiplexer::types::ContextEpochTransport::ChatBackend,
        boundary: crate::multiplexer::types::ContextEpochBoundary::ProviderHandoff,
        visit: Some(crate::multiplexer::types::ProviderSessionVisit {
            id: "v-mirror".into(),
            tab_id: tab_id.clone(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 2,
            start_after: None,
            end_at: None,
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: Some(
                crate::service::tab_chat::session_segments::retained_visit_identity(&thread, false),
            ),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let handoff = crate::service::tab_chat::session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &[target_visit.clone(), mirror_visit],
        &target_visit,
    )
    .unwrap();
    let handoff_texts: Vec<&str> = handoff
        .messages
        .iter()
        .map(|row| row.content.as_str())
        .collect();
    assert_eq!(
        handoff_texts,
        vec![
            "before-stop-line",
            "streamed-during-stop-line",
            "queued-behind-stop-line",
        ]
    );
    assert!(handoff.reference.get("truncated_visits").is_none());
}

#[tokio::test]
async fn stop_switch_marks_visit_truncated_when_subscriber_drain_exceeds_deadline() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let provider = format!("mirror-deadline-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-deadline-{}", uuid::Uuid::new_v4());
    let _cleanup = RemoveMirrorOnDrop(
        crate::service::tab_chat::chatbackend_history::runtime_fallback_path(&provider, &thread),
    );
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some("/tmp/mirror-deadline".into());
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some(thread.clone());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.reported_session_binding_nonce = Some("nonce-1".into());
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(MirrorTestProvider::new(provider.clone())));
    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let adapter: Arc<dyn crate::agent::provider::AgentProvider> =
        Arc::new(MirrorTestProvider::with_reduce_gate(
            provider.clone(),
            "r2",
            entered.clone(),
            release.clone(),
        ));
    let (session, process, mut peer, mut stop_rx, ended_tx) =
        controlled_mirror_session(&provider, adapter, &snapshot, Vec::new());
    SESSIONS.lock().insert(tab_id.clone(), session.clone());
    let sub = crate::service::agent_runtime::subscriber::start(
        fixture.service.clone(),
        provider.clone(),
        session.clone(),
        process.clone(),
    );

    let mut progress = session.stream_progress.subscribe();
    push_chat_item_notification(
        &mut peer,
        &thread,
        &codeterm_types::agent::chat_types::ChatMsg {
            id: "r1".into(),
            seq: 0,
            kind: "user".into(),
            content: "kept-before-deadline".into(),
            ..Default::default()
        },
    )
    .await;
    progress.wait_for(|&seq| seq >= 1).await.unwrap();

    let retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session.context.lock().clone(),
        process: Some(process.clone()),
        require_fallback_mirror: true,
        force: false,
        cli: Mutex::new(None),
    };
    let svc = fixture.service.clone();
    let tab_for_task = tab_id.clone();
    let session_for_task = session.clone();
    let expired_deadline = tokio::time::Instant::now();
    let stop_task = tokio::spawn(async move {
        stop_session_scoped_with_deadline(
            &svc,
            &tab_for_task,
            session_for_task,
            Some(&retirement),
            Some(expired_deadline),
        )
        .await
    });

    stop_rx.changed().await.unwrap();
    push_chat_item_notification(
        &mut peer,
        &thread,
        &codeterm_types::agent::chat_types::ChatMsg {
            id: "r2".into(),
            seq: 1,
            kind: "assistant".into(),
            content: "stuck-after-deadline".into(),
            ..Default::default()
        },
    )
    .await;
    entered.notified().await;

    let exit_reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    process.client.close(exit_reason.clone());
    ended_tx.send_replace(Some(exit_reason));

    // Drain deadline already elapsed: take snapshot anyway and mark truncated, never fail.
    let outcome = stop_task.await.unwrap().unwrap();
    assert_eq!(
        outcome,
        Some(transcript::SwitchFallbackMirror::Flushed(
            transcript::FallbackMirrorFlush { truncated: true }
        ))
    );
    let final_rows = transcript::fallback_rows(&provider, &thread)
        .unwrap()
        .expect("deadline fallback must still write the flushed mirror");
    let texts: Vec<&str> = final_rows.iter().map(|row| row.content.as_str()).collect();
    assert_eq!(texts, vec!["kept-before-deadline"]);

    release.notify_one();
    sub.await.unwrap();
}

#[tokio::test]
async fn stop_switch_keeps_process_live_on_pre_stop_empty_and_reports_post_stop_failure() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let provider = format!("mirror-fail-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-fail-{}", uuid::Uuid::new_v4());
    let _cleanup = RemoveMirrorOnDrop(
        crate::service::tab_chat::chatbackend_history::runtime_fallback_path(&provider, &thread),
    );
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some("/tmp/mirror-fail".into());
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some(thread.clone());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.reported_session_binding_nonce = Some("nonce-1".into());
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();

    // 1. Pre-stop empty cache refuses BEFORE closing gate or signalling stop.
    let (empty_session, _proc1, _peer1, stop_rx1, _ended1) = controlled_mirror_session(
        &provider,
        Arc::new(MirrorTestProvider::new(provider.clone())),
        &snapshot,
        Vec::new(),
    );
    SESSIONS
        .lock()
        .insert(tab_id.clone(), empty_session.clone());
    let retirement1 = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: empty_session.context.lock().clone(),
        process: empty_session.process.lock().clone(),
        require_fallback_mirror: true,
        force: false,
        cli: Mutex::new(None),
    };
    let pre_err = stop_session_scoped(
        &fixture.service,
        &tab_id,
        empty_session.clone(),
        Some(&retirement1),
    )
    .await
    .unwrap_err();
    assert!(
        pre_err.starts_with("provider_switch_history_unavailable:"),
        "{pre_err}"
    );
    assert!(!pre_err.contains("[source_stopped]"));
    assert!(!stop_rx1.has_changed().unwrap());
    assert!(!empty_session.gate.is_closed());
    assert!(SESSIONS.lock().contains_key(&tab_id));
    SESSIONS.lock().remove(&tab_id);

    // 2. Post-stop failure (cache emptied before exit) finishes teardown and reports PostStopFailed.
    let initial = codeterm_types::agent::chat_types::ChatMsg {
        id: "r1".into(),
        seq: 0,
        kind: "user".into(),
        content: "initial-line".into(),
        ..Default::default()
    };
    let (session2, _proc2, _peer2, mut stop_rx2, ended_tx2) = controlled_mirror_session(
        &provider,
        Arc::new(MirrorTestProvider::new(provider.clone())),
        &snapshot,
        vec![initial],
    );
    SESSIONS.lock().insert(tab_id.clone(), session2.clone());
    let retirement2 = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session2.context.lock().clone(),
        process: session2.process.lock().clone(),
        require_fallback_mirror: true,
        force: false,
        cli: Mutex::new(None),
    };
    let svc = fixture.service.clone();
    let tab_for_task = tab_id.clone();
    let session_for_task = session2.clone();
    let stop_task = tokio::spawn(async move {
        stop_session_scoped(&svc, &tab_for_task, session_for_task, Some(&retirement2)).await
    });
    stop_rx2.changed().await.unwrap();
    session2.cache.lock().reset();
    ended_tx2.send_replace(Some(RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    }));
    let outcome = stop_task.await.unwrap().unwrap();
    match outcome {
        Some(transcript::SwitchFallbackMirror::PostStopFailed(reason)) => {
            assert!(
                reason.starts_with("provider_switch_history_unavailable:"),
                "{reason}"
            );
        }
        other => panic!("expected PostStopFailed after post-stop mirror loss, got {other:?}"),
    }
    assert!(!SESSIONS.lock().contains_key(&tab_id));
}

#[tokio::test]
async fn stop_switch_drains_stdio_eof_when_child_writes_last_message_and_exits() {
    use crate::service::agent_runtime::launch_profile::ResolvedLaunch;
    use codeterm_plugin::agent_runtime::{
        AgentRuntimeCapability, AgentRuntimeCommand, AgentRuntimeProtocol, RpcCall,
    };

    let (mut mux, tab_id) = MultiplexerState::new();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().into_owned();
    let provider = format!("mirror-eof-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-eof-{}", uuid::Uuid::new_v4());
    let _cleanup = RemoveMirrorOnDrop(
        crate::service::tab_chat::chatbackend_history::runtime_fallback_path(&provider, &thread),
    );
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some(cwd.clone());
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some(thread.clone());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.reported_session_binding_nonce = Some("nonce-1".into());
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(MirrorTestProvider::new(provider.clone())));
    let snapshot = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();

    let script = r#"
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const emit = (id, seq, kind, content) => JSON.stringify({
  jsonrpc: '2.0',
  method: 'item/updated',
  params: { threadId: process.env.TEST_THREAD, item: { id, seq, type: kind, content } },
}) + '\n';
fs.writeSync(1, emit('r1', 0, 'user', 'before-stop-line'));
rl.once('line', () => {
  fs.writeSync(1, emit('r2', 1, 'assistant', 'last-pipe-line'));
});
"#;
    let cap: AgentRuntimeCapability = serde_json::from_value(serde_json::json!({
        "runtime": "stdio-jsonrpc",
        "command": { "binary": "node", "args": ["-e", script] },
        "requestMethods": { "initialize": ["initialize"], "readHistory": ["session.messages"] },
        "notificationMethods": ["item/updated"]
    }))
    .unwrap();
    assert_eq!(cap.runtime, AgentRuntimeProtocol::StdioJsonrpc);
    assert_eq!(
        cap.command,
        AgentRuntimeCommand {
            binary: "node".into(),
            args: vec!["-e".into(), script.into()],
        }
    );
    let mut env = HashMap::new();
    env.insert("TEST_THREAD".into(), thread.clone());
    let process = Arc::new(
        crate::service::agent_runtime::process::spawn(
            &ResolvedLaunch::unprofiled("node", cap),
            &cwd,
            env,
            &tab_id,
        )
        .unwrap(),
    );

    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let adapter: Arc<dyn crate::agent::provider::AgentProvider> =
        Arc::new(MirrorTestProvider::with_reduce_gate(
            provider.clone(),
            "r2",
            entered.clone(),
            release.clone(),
        ));
    let mut state = RuntimeState::unloaded(Some(thread.clone()));
    let epoch = state.begin();
    assert!(state.load(epoch, &thread));
    let session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider: provider.clone(),
        adapter: Mutex::new(Some(adapter)),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch,
                tab_id: tab_id.clone(),
                binding_nonce: "nonce-1".into(),
                thread_id: Some(thread.clone()),
                active_turn_id: Some("turn-active".into()),
                cwd: cwd.clone(),
                host_version: codeterm_build_info::version().into(),
                ..Default::default()
            },
        ),
        controls_confirmation: Mutex::new(None),
        control_changes: tokio::sync::watch::channel(()).0,
        reverted_thread: Mutex::new(None),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new("session.state", state),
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
    let sub = crate::service::agent_runtime::subscriber::start(
        fixture.service.clone(),
        provider.clone(),
        session.clone(),
        process.clone(),
    );

    let mut progress = session.stream_progress.subscribe();
    progress.wait_for(|&seq| seq >= 1).await.unwrap();

    // Child writes r2 synchronously to stdout and stays alive until stop_session_scoped stops it (requested=true).
    process
        .client
        .notify(&RpcCall {
            target: None,
            method: "fixture/exit".into(),
            params: Value::Null,
        })
        .await
        .unwrap();
    entered.notified().await;

    let retirement = SwitchRetirement {
        source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
            &snapshot,
        ),
        context: session.context.lock().clone(),
        process: Some(process.clone()),
        require_fallback_mirror: true,
        force: false,
        cli: Mutex::new(None),
    };
    let svc = fixture.service.clone();
    let tab_for_task = tab_id.clone();
    let session_for_task = session.clone();
    let stop_task = tokio::spawn(async move {
        stop_session_scoped(&svc, &tab_for_task, session_for_task, Some(&retirement)).await
    });
    let mut ended = process.ended.clone();
    ended.wait_for(|reason| reason.is_some()).await.unwrap();
    assert!(process.client.stdio_eof_clean());
    release.notify_one();

    let outcome = stop_task.await.unwrap().unwrap();
    sub.await.unwrap();
    assert_eq!(
        outcome,
        Some(transcript::SwitchFallbackMirror::Flushed(
            transcript::FallbackMirrorFlush { truncated: false }
        ))
    );
    let final_rows = transcript::fallback_rows(&provider, &thread)
        .unwrap()
        .expect("mirror must keep message written right before child exit");
    let texts: Vec<&str> = final_rows.iter().map(|row| row.content.as_str()).collect();
    assert_eq!(texts, vec!["before-stop-line", "last-pipe-line"]);

    let target_visit = crate::multiplexer::types::ContextEpochArchive {
        provider: "prior-provider".into(),
        cwd: cwd.clone(),
        session_id: "prior-s1".into(),
        transport: crate::multiplexer::types::ContextEpochTransport::ChatBackend,
        boundary: crate::multiplexer::types::ContextEpochBoundary::ProviderHandoff,
        visit: Some(crate::multiplexer::types::ProviderSessionVisit {
            id: "v-prior".into(),
            tab_id: tab_id.clone(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 1,
            start_after: None,
            end_at: None,
            end_offset: Some(1),
            start_digest: None,
            end_digest: None,
            source_identity: Some("structured:prior-s1".into()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let mirror_visit = crate::multiplexer::types::ContextEpochArchive {
        provider: provider.clone(),
        cwd,
        session_id: thread.clone(),
        transport: crate::multiplexer::types::ContextEpochTransport::ChatBackend,
        boundary: crate::multiplexer::types::ContextEpochBoundary::ProviderHandoff,
        visit: Some(crate::multiplexer::types::ProviderSessionVisit {
            id: "v-mirror".into(),
            tab_id: tab_id.clone(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 2,
            start_after: None,
            end_at: None,
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: Some(
                crate::service::tab_chat::session_segments::retained_visit_identity(&thread, false),
            ),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let handoff = crate::service::tab_chat::session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &[target_visit.clone(), mirror_visit],
        &target_visit,
    )
    .unwrap();
    let handoff_texts: Vec<&str> = handoff
        .messages
        .iter()
        .map(|row| row.content.as_str())
        .collect();
    assert_eq!(handoff_texts, vec!["before-stop-line", "last-pipe-line"]);
    assert!(handoff.reference.get("truncated_visits").is_none());
}

#[tokio::test]
async fn stop_switch_marks_active_turn_incomplete_without_stdio_eof_but_keeps_idle_clean() {
    for (active_turn, expected_truncated) in [(Some("turn-running"), true), (None, false)] {
        let (mut mux, tab_id) = MultiplexerState::new();
        let provider = format!("mirror-non-eof-{}", uuid::Uuid::new_v4());
        let thread = format!("thread-non-eof-{}", uuid::Uuid::new_v4());
        let _cleanup = RemoveMirrorOnDrop(
            crate::service::tab_chat::chatbackend_history::runtime_fallback_path(
                &provider, &thread,
            ),
        );
        {
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.cwd = Some("/tmp/mirror-non-eof".into());
            tab.agent_type = Some(provider.clone());
            tab.agent_session_id = Some(thread.clone());
            tab.session_binding_nonce = Some("nonce-1".into());
            tab.reported_session_binding_nonce = Some("nonce-1".into());
            tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
                plugin_id: provider.clone(),
                session_id: thread.clone(),
            };
        }
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(MirrorTestProvider::new(provider.clone())));
        let snapshot = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .cloned()
            .unwrap();
        let initial = codeterm_types::agent::chat_types::ChatMsg {
            id: "r1".into(),
            seq: 0,
            kind: "user".into(),
            content: "known-line".into(),
            ..Default::default()
        };
        let (session, process, _peer, mut stop_rx, ended_tx) = controlled_mirror_session(
            &provider,
            Arc::new(MirrorTestProvider::new(provider.clone())),
            &snapshot,
            vec![initial],
        );
        session.context.lock().active_turn_id = active_turn.map(str::to_owned);
        SESSIONS.lock().insert(tab_id.clone(), session.clone());
        let sub = crate::service::agent_runtime::subscriber::start(
            fixture.service.clone(),
            provider.clone(),
            session.clone(),
            process.clone(),
        );
        let retirement = SwitchRetirement {
            source: crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
                &snapshot,
            ),
            context: session.context.lock().clone(),
            process: Some(process.clone()),
            require_fallback_mirror: true,
            force: false,
            cli: Mutex::new(None),
        };
        let svc = fixture.service.clone();
        let tab_for_task = tab_id.clone();
        let session_for_task = session.clone();
        let stop_task = tokio::spawn(async move {
            stop_session_scoped(&svc, &tab_for_task, session_for_task, Some(&retirement)).await
        });
        stop_rx.changed().await.unwrap();
        // Close client without pipe EOF (simulating SSE stop or reader deadline/error).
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
        assert_eq!(
            outcome,
            Some(transcript::SwitchFallbackMirror::Flushed(
                transcript::FallbackMirrorFlush {
                    truncated: expected_truncated,
                }
            ))
        );
    }
}

#[tokio::test]
async fn publish_exit_skips_eof_wait_on_unexpected_exit_and_drains_on_requested_stop() {
    use crate::service::agent_runtime::{process::publish_exit, rpc::Client};

    let far_deadline = tokio::time::Instant::now() + Duration::from_secs(60);

    // 1. Unexpected exit while another writer keeps stdout open publishes immediately without waiting for EOF.
    let (host_crash, _open_writer) = tokio::io::duplex(4096);
    let (reader_crash, writer_crash) = tokio::io::split(host_crash);
    let crash_client = Client::attach(reader_crash, writer_crash);
    let (crash_ended_tx, crash_ended_rx) = tokio::sync::watch::channel(None);
    publish_exit(
        &crash_client,
        &crash_ended_tx,
        RuntimeFailure::ProcessExited {
            code: Some(1),
            signal: None,
            stderr: String::new(),
            requested: false,
        },
        false,
        false,
        far_deadline,
    )
    .await;
    // Event order: ended is already published while _open_writer still holds the pipe open.
    assert!(crash_ended_rx.borrow().is_some());
    assert!(!crash_client.stdio_eof_clean());
    drop(_open_writer);

    // 2. Requested stop waits for stdio EOF, delivers the last message written before EOF, then publishes ended.
    let (host_stop, mut peer_stop) = tokio::io::duplex(4096);
    let (reader_stop, writer_stop) = tokio::io::split(host_stop);
    let stop_client = Client::attach(reader_stop, writer_stop);
    let mut stop_events = stop_client.subscribe();
    let (stop_ended_tx, stop_ended_rx) = tokio::sync::watch::channel(None);
    let stop_client_task = stop_client.clone();
    let publish_task = tokio::spawn(async move {
        publish_exit(
            &stop_client_task,
            &stop_ended_tx,
            RuntimeFailure::ProcessExited {
                code: Some(0),
                signal: None,
                stderr: String::new(),
                requested: true,
            },
            true,
            false,
            far_deadline,
        )
        .await;
    });
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert!(
        stop_ended_rx.borrow().is_none(),
        "requested stop must wait for stdio EOF before publishing ended"
    );
    push_chat_item_notification(
        &mut peer_stop,
        "thread-eof-order",
        &codeterm_types::agent::chat_types::ChatMsg {
            id: "r-last".into(),
            seq: 0,
            kind: "assistant".into(),
            content: "last-before-eof".into(),
            ..Default::default()
        },
    )
    .await;
    drop(peer_stop);
    publish_task.await.unwrap();
    assert!(stop_ended_rx.borrow().is_some());
    assert!(stop_client.stdio_eof_clean());
    let drained = stop_events.try_recv().unwrap();
    match drained.frame {
        Some(RuntimeFrame::Notification { method, params }) => {
            assert_eq!(method, "item/updated");
            assert_eq!(params["item"]["content"], "last-before-eof");
        }
        other => panic!("expected drained notification frame, got {other:?}"),
    }
}
