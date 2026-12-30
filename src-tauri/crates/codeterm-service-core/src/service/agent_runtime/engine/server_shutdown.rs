use super::super::{authority, capture, cli_exception, environment, login, transcript};
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

pub struct PendingAgentShutdown {
    processes: Vec<(String, String, Arc<Process>, Option<String>)>,
    revokes: Vec<(String, Arc<Session>)>,
}

/// Polite shutdown across every live session in `SESSIONS` (unfiltered against `mux`)
/// under one shared deadline: interrupt active turns, close sessions when supported,
/// drain subscriber output, and persist/archive transcripts so no shown rows are lost.
pub fn polite_stop_all_for_server_exit(
    svc: &ServiceContext,
    polite_timeout: Duration,
) -> Vec<(String, Arc<Session>)> {
    let sessions: Vec<(String, Arc<Session>)> = SESSIONS
        .lock()
        .iter()
        .map(|(tab, session)| (tab.clone(), session.clone()))
        .collect();
    if sessions.is_empty() {
        return sessions;
    }
    for (_, session) in &sessions {
        transcript::mark_final_flush_pending(session);
    }
    let run_polite = || {
        crate::async_runtime::block_on(polite_stop_sessions(svc, &sessions, polite_timeout));
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(run_polite);
        }
        Ok(_) => {
            for (tab, session) in &sessions {
                session.recovery.cancel();
                cancel_stop_retry(svc, tab);
                session.gate.close();
                if let Some(process) = session.process.lock().clone() {
                    process.stop();
                }
            }
        }
        Err(_) => run_polite(),
    }
    sessions
}

async fn polite_stop_sessions(
    svc: &ServiceContext,
    sessions: &[(String, Arc<Session>)],
    polite_timeout: Duration,
) {
    let total_deadline = tokio::time::Instant::now() + polite_timeout;
    let rpc_deadline =
        tokio::time::Instant::now() + polite_timeout.saturating_sub(Duration::from_millis(500));
    let mut persisted_flags = Vec::with_capacity(sessions.len());
    let mut tasks = tokio::task::JoinSet::new();
    for (tab, session) in sessions {
        let svc = svc.clone();
        let tab = tab.clone();
        let session = session.clone();
        let persisted = Arc::new(AtomicBool::new(false));
        persisted_flags.push((session.clone(), persisted.clone()));
        tasks.spawn(async move {
            polite_stop_one(&svc, &tab, &session, rpc_deadline).await;
            let committed = transcript::persist_final(&session, total_deadline).await;
            persisted.store(committed, Ordering::Release);
        });
    }
    let _ = tokio::time::timeout_at(total_deadline, async {
        while tasks.join_next().await.is_some() {}
    })
    .await;
    drop(tasks);

    // Flush any session whose polite RPC ran out of time before reaching `transcript::persist`.
    let mut fallback_flushes = tokio::task::JoinSet::new();
    let fallback_deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    for (session, persisted) in persisted_flags {
        if !persisted.load(Ordering::Acquire) {
            fallback_flushes.spawn(async move {
                transcript::persist_final(&session, fallback_deadline).await;
            });
        }
    }
    if !fallback_flushes.is_empty() {
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            while fallback_flushes.join_next().await.is_some() {}
        })
        .await;
    }
}

async fn polite_stop_one(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    rpc_deadline: tokio::time::Instant,
) {
    session.recovery.cancel();
    cancel_stop_retry(svc, tab);
    session.gate.close();
    let process = session.process.lock().clone();
    let Some(live_process) = process.as_ref().filter(|process| !process.terminated()) else {
        return;
    };
    let (thread_id, context_active) = {
        let context = session.context.lock();
        let active = context.active_turn_id.is_some() || !context.active_turns.is_empty();
        (context.thread_id.clone(), active)
    };
    let (turn_active, supports_close) = {
        let state = session.state.lock();
        let active = context_active || state.active_turn_started_at_ms.is_some();
        let close = state
            .session_capabilities
            .as_ref()
            .is_some_and(|caps| caps.close);
        (active, close)
    };
    if turn_active {
        super::retirement::interrupt_active_turn(svc, session, live_process, rpc_deadline).await;
    }
    if supports_close {
        if let Some(thread_id) = thread_id {
            let _ = tokio::time::timeout_at(
                rpc_deadline,
                run(
                    svc,
                    &session.provider,
                    session,
                    live_process,
                    RuntimeOperation::Control {
                        thread_id: Some(thread_id),
                        action: "closeSession".into(),
                        value: serde_json::json!({}),
                    },
                ),
            )
            .await;
        }
    }
    live_process.stop();
    let _ = live_process.wait_subscriber_drained(rpc_deadline).await;
}

/// Immediately sends termination to every still-live agent process handle/group (Windows Job
/// Object or Unix process group) for every entry in `SESSIONS` without filtering by `mux`.
/// Blocking policy file revokes are deferred until after all agent and PTY kills are sent.
pub fn kill_all_for_server_exit(
    svc: &ServiceContext,
    mut sessions: Vec<(String, Arc<Session>)>,
) -> PendingAgentShutdown {
    let remaining: Vec<(String, Arc<Session>)> = SESSIONS.lock().drain().collect();
    for (tab, session) in remaining {
        if !sessions
            .iter()
            .any(|(_, existing)| Arc::ptr_eq(existing, &session))
        {
            sessions.push((tab, session));
        }
    }
    let mut processes = Vec::new();
    let mut revokes = Vec::with_capacity(sessions.len());
    for (tab, session) in sessions {
        session.recovery.cancel();
        cancel_stop_retry(svc, &tab);
        session.gate.close();
        if let Some(process) = session.process.close() {
            let terminate_error = if process.terminated() {
                None
            } else {
                process.force_terminate_tree().err().map(|e| e.to_string())
            };
            processes.push((
                tab.clone(),
                session.provider.clone(),
                process,
                terminate_error,
            ));
        }
        revokes.push((tab, session));
    }
    PendingAgentShutdown { processes, revokes }
}

impl PendingAgentShutdown {
    /// Revokes in-memory runtime authority, env, capture, and login state after kills are sent.
    pub fn revoke_access(&self) {
        for (tab, session) in &self.revokes {
            authority::revoke(tab);
            environment::revoke(tab);
            capture::revoke(tab);
            login::forget(session);
        }
    }

    /// Waits in parallel up to `timeout` for every killed agent process to confirm exit,
    /// cleans up CLI policy files once child handles have been waited on, and returns only
    /// the sessions whose exit could not be confirmed.
    pub fn wait_bounded(self, timeout: Duration) -> Vec<String> {
        let Self { processes, revokes } = self;
        let leftovers = if processes.is_empty() {
            Vec::new()
        } else if timeout.is_zero() {
            processes
                .into_iter()
                .filter_map(|(tab, provider, process, err)| {
                    format_unconfirmed_agent_exit(
                        &tab,
                        &provider,
                        process.terminated(),
                        err.as_deref(),
                    )
                })
                .collect()
        } else {
            let finish = |processes: Vec<(String, String, Arc<Process>, Option<String>)>| {
                crate::async_runtime::block_on(async move {
                    let deadline = tokio::time::Instant::now() + timeout;
                    let mut waits = tokio::task::JoinSet::new();
                    for (tab, provider, process, terminate_error) in processes {
                        waits.spawn(async move {
                            let exited = process.wait_ended(deadline).await;
                            format_unconfirmed_agent_exit(
                                &tab,
                                &provider,
                                exited,
                                terminate_error.as_deref(),
                            )
                        });
                    }
                    let mut leftovers = Vec::new();
                    while let Some(result) = waits.join_next().await {
                        match result {
                            Ok(Some(leftover)) => leftovers.push(leftover),
                            Ok(None) => {}
                            Err(error) => {
                                leftovers.push(format!("Agent runtime exit wait failed: {error}"))
                            }
                        }
                    }
                    leftovers
                })
            };
            match tokio::runtime::Handle::try_current() {
                Ok(handle)
                    if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread =>
                {
                    tokio::task::block_in_place(|| finish(processes))
                }
                Ok(_) => processes
                    .into_iter()
                    .filter_map(|(tab, provider, process, err)| {
                        format_unconfirmed_agent_exit(
                            &tab,
                            &provider,
                            process.terminated(),
                            err.as_deref(),
                        )
                    })
                    .collect(),
                Err(_) => finish(processes),
            }
        };
        let mut leftovers = leftovers;
        for (tab, session) in revokes {
            if transcript::final_flush_uncommitted(&session) {
                leftovers.push(format!(
                    "Runtime transcript for tab {tab} was not durably flushed before shutdown"
                ));
            }
            if let Err(error) = cli_exception::revoke(&tab) {
                leftovers.push(format!(
                    "CLI policy cleanup for tab {tab} failed during shutdown: {error}"
                ));
            }
        }
        leftovers
    }
}

fn format_unconfirmed_agent_exit(
    tab: &str,
    provider: &str,
    terminated: bool,
    terminate_error: Option<&str>,
) -> Option<String> {
    if terminated {
        return None;
    }
    match terminate_error {
        Some(error) => Some(format!(
            "Agent runtime {tab} ({provider}) exit unconfirmed (force-terminate error: {error})"
        )),
        None => Some(format!(
            "Agent runtime {tab} ({provider}) exit unconfirmed before shutdown deadline"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::tab_chat::chatbackend_history;
    use crate::service::test_fixture::ServiceFixture;

    struct HostTranscriptFixtureProvider {
        id: String,
    }

    impl crate::agent::provider::AgentProvider for HostTranscriptFixtureProvider {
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
                    "requestMethods": { "initialize": ["initialize"] },
                    "notificationMethods": ["item/updated"]
                }))
                .unwrap(),
            )
        }
    }

    struct RemovePathsOnDrop(Vec<std::path::PathBuf>);
    impl Drop for RemovePathsOnDrop {
        fn drop(&mut self) {
            for path in &self.0 {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    fn test_row(
        id: &str,
        seq: i64,
        kind: &str,
        content: &str,
    ) -> codeterm_types::agent::chat_types::ChatMsg {
        codeterm_types::agent::chat_types::ChatMsg {
            id: id.into(),
            seq,
            kind: kind.into(),
            content: content.into(),
            ..Default::default()
        }
    }

    fn fixture_session(
        provider: &str,
        tab_id: &str,
        thread_id: &str,
        binding_nonce: &str,
        adapter: Arc<dyn crate::agent::provider::AgentProvider>,
    ) -> (
        Arc<Session>,
        tokio::sync::watch::Receiver<Option<bool>>,
        tokio::sync::watch::Sender<Option<RuntimeFailure>>,
        tokio::io::DuplexStream,
    ) {
        let (host, peer) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(host);
        let (process, stop_rx, ended_tx) = Process::for_controlled_stop(
            crate::service::agent_runtime::rpc::Client::attach(reader, writer),
        );
        let process = Arc::new(process);
        let mut state = RuntimeState::unloaded(Some(thread_id.into()));
        let epoch = state.begin();
        assert!(state.load(epoch, thread_id));
        let mut cache = ItemCache::default();
        cache.track_archive();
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
                    tab_id: tab_id.to_owned(),
                    binding_nonce: binding_nonce.to_owned(),
                    thread_id: Some(thread_id.to_owned()),
                    cwd: std::env::temp_dir().to_string_lossy().into_owned(),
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
            process: ProcessSlot::new(Some(process)),
            gate: tokio::sync::Semaphore::new(1),
            initialization: Default::default(),
            compaction: Mutex::new(Default::default()),
            abort_note: Mutex::new(None),
            history_retry: Mutex::new(None),
            older_history: Default::default(),
            pending_store_binding: Mutex::new(None),
            capacity_retry: Mutex::new(Default::default()),
        });
        (session, stop_rx, ended_tx, peer)
    }

    #[test]
    fn confirmed_exit_produces_no_leftover_even_if_force_terminate_raced_with_exit() {
        assert_eq!(
            format_unconfirmed_agent_exit(
                "tab-1",
                "fixture",
                true,
                Some("Owned process group leader identity changed"),
            ),
            None
        );
        let err = format_unconfirmed_agent_exit("tab-1", "fixture", false, Some("EPERM")).unwrap();
        assert!(err.contains("tab-1"));
        assert!(err.contains("EPERM"));
        let deadline = format_unconfirmed_agent_exit("tab-2", "fixture", false, None).unwrap();
        assert!(deadline.contains("tab-2"));
        assert!(deadline.contains("shutdown deadline"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn host_transcript_rows_younger_than_archive_tick_survive_server_stop_and_unfiltered_sessions_are_killed(
    ) {
        let (mut mux, tab_id) = MultiplexerState::new();
        let provider = format!("host-transcript-fixture-{}", uuid::Uuid::new_v4());
        let thread = format!("thread-shutdown-{}", uuid::Uuid::new_v4());
        let orphan_tab = format!("orphan-tab-{}", uuid::Uuid::new_v4());
        let orphan_thread = format!("orphan-thread-{}", uuid::Uuid::new_v4());
        let _cleanup = RemovePathsOnDrop(vec![
            chatbackend_history::runtime_path(&provider, &thread),
            chatbackend_history::archive_path(&provider, &thread),
            chatbackend_history::archive_rotated_path(&provider, &thread),
            chatbackend_history::runtime_path(&provider, &orphan_thread),
            chatbackend_history::archive_path(&provider, &orphan_thread),
            chatbackend_history::archive_rotated_path(&provider, &orphan_thread),
        ]);
        {
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.agent_type = Some(provider.clone());
            tab.agent_session_id = Some(thread.clone());
            tab.session_binding_nonce = Some("nonce-main".into());
        }
        let fixture = ServiceFixture::new(mux);
        let adapter: Arc<dyn crate::agent::provider::AgentProvider> =
            Arc::new(HostTranscriptFixtureProvider {
                id: provider.clone(),
            });
        let capability = adapter.agent_runtime().unwrap();

        let (session, mut stop_rx, ended_tx, _peer) = fixture_session(
            &provider,
            &tab_id,
            &thread,
            "nonce-main",
            Arc::clone(&adapter),
        );
        // Turn 1 settled and persisted to `runtime_path`, and archive tick just fired.
        {
            let mut cache = session.cache.lock();
            cache.reconcile(test_row("u1", 0, "user", "first prompt"));
            cache.reconcile(test_row("a1", 1, "assistant", "first reply"));
        }
        transcript::persist(&session).await;
        transcript::archive_tick(&session);

        // Turn 2 streams rows younger than the 5 s `ARCHIVE_TICK_MS` window.
        {
            let mut cache = session.cache.lock();
            cache.reconcile(test_row("u2", 2, "user", "second prompt"));
            cache.reconcile(test_row(
                "a2",
                3,
                "assistant",
                "streamed-tail-younger-than-5s",
            ));
        }
        transcript::archive_tick(&session);
        let before_stop = transcript::retained(&provider, &thread, &capability)
            .unwrap()
            .unwrap();
        assert_eq!(
            before_stop.last().map(|row| row.content.as_str()),
            Some("first reply"),
            "rate-limited archive_tick must not have flushed turn 2 yet"
        );

        // Also register an unfiltered session whose tab is absent from `mux` (switching/closing).
        let (orphan_session, mut orphan_stop_rx, orphan_ended_tx, _orphan_peer) = fixture_session(
            &provider,
            &orphan_tab,
            &orphan_thread,
            "nonce-orphan",
            Arc::clone(&adapter),
        );
        {
            let mut sessions = SESSIONS.lock();
            sessions.insert(tab_id.clone(), Arc::clone(&session));
            sessions.insert(orphan_tab.clone(), Arc::clone(&orphan_session));
        }

        let exit_main = tokio::spawn(async move {
            while stop_rx.borrow().is_none() {
                if stop_rx.changed().await.is_err() {
                    return;
                }
            }
            let _ = ended_tx.send(Some(RuntimeFailure::ProcessExited {
                code: Some(0),
                signal: None,
                stderr: String::new(),
                requested: true,
            }));
        });
        let exit_orphan = tokio::spawn(async move {
            while orphan_stop_rx.borrow().is_none() {
                if orphan_stop_rx.changed().await.is_err() {
                    return;
                }
            }
            let _ = orphan_ended_tx.send(Some(RuntimeFailure::ProcessExited {
                code: Some(0),
                signal: None,
                stderr: String::new(),
                requested: true,
            }));
        });

        let polite = polite_stop_all_for_server_exit(&fixture.service, Duration::from_secs(4));
        let pending = kill_all_for_server_exit(&fixture.service, polite);
        pending.revoke_access();
        let leftovers = pending.wait_bounded(Duration::from_secs(2));
        exit_main.await.unwrap();
        exit_orphan.await.unwrap();

        assert!(leftovers.is_empty(), "unexpected leftovers: {leftovers:?}");
        assert!(for_tab(&tab_id).is_none());
        assert!(for_tab(&orphan_tab).is_none());

        let after_stop = transcript::retained(&provider, &thread, &capability)
            .unwrap()
            .unwrap();
        assert_eq!(
            after_stop.last().map(|row| row.content.as_str()),
            Some("streamed-tail-younger-than-5s"),
            "retained transcript must hold streamed rows younger than the 5 s archive tick"
        );
        let (restored_session, _r_stop, _r_end, _r_peer) =
            fixture_session(&provider, &tab_id, &thread, "nonce-restored", adapter);
        transcript::restore(&restored_session).await.unwrap();
        let restored_rows = restored_session.cache.lock().snapshot();
        assert_eq!(
            restored_rows.last().map(|row| row.content.as_str()),
            Some("streamed-tail-younger-than-5s"),
            "restored chat must hold streamed rows younger than the 5 s archive tick"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn due_delayed_and_parked_sends_remain_pending_during_shutdown_and_no_turn_starts() {
        use crate::delayed_send::{DelayedMessageState, DelayedSendQueue, ReminderCreator};
        use crate::service::parked_user_delivery::{UserDrain, UserWake};
        use crate::service::pending_delivery_payloads::user_sends::{
            UserSendAuthority, UserSendState,
        };

        let (mut mux, tab_id) = MultiplexerState::new();
        let provider = format!("host-transcript-fixture-{}", uuid::Uuid::new_v4());
        let thread = format!("thread-pending-{}", uuid::Uuid::new_v4());
        let nonce = "nonce-pending".to_string();
        {
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.agent_type = Some(provider.clone());
            tab.agent_session_id = Some(thread.clone());
            tab.session_binding_nonce = Some(nonce.clone());
            tab.reported_session_binding_nonce = Some(nonce.clone());
            tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
                plugin_id: provider.clone(),
                session_id: thread.clone(),
            };
        }
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&tab_id)
            .unwrap()
            .cwd = Some(fixture.temp.path().to_string_lossy().into_owned());
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(HostTranscriptFixtureProvider {
                id: provider.clone(),
            }));
        authority::record_spawn(&fixture.service, &tab_id, &provider, &nonce).unwrap();

        let delayed = fixture
            .service
            .ext::<DelayedSendQueue>()
            .enqueue(
                tab_id.clone(),
                None,
                Some(thread.clone()),
                "deliver after restart".into(),
                Some(100),
                ReminderCreator::default(),
            )
            .unwrap();
        let reservation = fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .reserve_with_replay_only(
                UserSendAuthority {
                    tab_id: tab_id.clone(),
                    pty_id: None,
                    binding_nonce: nonce,
                    pty_session_generation: None,
                    provider_id: provider.clone(),
                    session_id: Some(thread.clone()),
                    observed_session_id: Some(thread.clone()),
                    prelaunch: false,
                },
                Some("parked-token".into()),
                false,
                || fixture.service.chat_send_ledger.reserve_identity(),
            )
            .unwrap();
        let parked = fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .admit(
                &reservation,
                "parked during stop",
                "parked during stop",
                None,
            )
            .unwrap();

        let service_state = Arc::new(fixture.service.clone());
        {
            let _shutdown = crate::crash::arm_shutdown_for_test();
            assert!(
                crate::delayed_send::claim_due_if_running(&service_state, 200)
                    .unwrap()
                    .is_empty()
            );
            assert!(crate::delayed_send::send_message_now(
                Arc::clone(&service_state),
                delayed.id.clone()
            )
            .await
            .is_err());
            fixture
                .service
                .wake_user_owner(&tab_id, UserWake::Readiness);
            assert!(matches!(
                fixture.service.drain_user_owner(&tab_id),
                Ok(UserDrain::Idle)
            ));
            assert!(fixture.service.admit_update_input(&tab_id).is_err());
            assert!(matches!(
                ensure(&fixture.service, &tab_id).await,
                Err(RuntimeFailure::Refused(ref reason)) if reason.contains("shutting down")
            ));
            assert!(for_tab(&tab_id).is_none());

            let still_delayed = fixture
                .service
                .ext::<DelayedSendQueue>()
                .list(Some(&tab_id));
            assert_eq!(still_delayed.len(), 1);
            assert_eq!(still_delayed[0].id, delayed.id);
            assert_eq!(still_delayed[0].state, DelayedMessageState::Queued);
            assert!(still_delayed[0].error.is_none());
            assert_eq!(still_delayed[0].tick_index, 0);

            let still_parked = fixture
                .service
                .pending_delivery_payloads
                .user_sends
                .queued(&tab_id)
                .unwrap();
            assert_eq!(still_parked.len(), 1);
            assert_eq!(still_parked[0].send_id, parked.send_id);
            assert_eq!(still_parked[0].state, UserSendState::Queued);
        }

        // Once shutdown is not armed (equivalent to after restart), the due delayed message is claimable.
        let claimed = crate::delayed_send::claim_due_if_running(&service_state, 200).unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].id, delayed.id);
        authority::revoke(&tab_id);
    }
}
