use super::super::{
    authority, background, capture, cli_exception, client_bridge, environment, login, transcript,
    turn_requests,
};
use super::*;

static RETIRED_EPOCHS: LazyLock<Mutex<HashMap<String, (String, u64)>>> =
    LazyLock::new(Default::default);

fn remember_retired_epoch(svc: &ServiceContext, tab: &str, nonce: &str, epoch: u64) {
    let tab_present = svc.mux.read().get_tab(tab).is_some();
    let mut epochs = RETIRED_EPOCHS.lock();
    if !tab_present || nonce.is_empty() || epoch == 0 {
        if !tab_present {
            epochs.remove(tab);
        }
        return;
    }
    let entry = epochs
        .entry(tab.to_owned())
        .or_insert_with(|| (nonce.to_owned(), 0));
    if entry.0 == nonce {
        entry.1 = entry.1.max(epoch);
    } else {
        *entry = (nonce.to_owned(), epoch);
    }
}

pub(super) fn initial_state(
    tab: &str,
    nonce: &str,
    thread: Option<String>,
    saved_state: Option<&Value>,
) -> RuntimeState {
    let mut state = RuntimeState::unloaded(thread);
    state.restore_timing(saved_state);
    let floor = RETIRED_EPOCHS
        .lock()
        .get(tab)
        .filter(|(saved_nonce, _)| saved_nonce == nonce)
        .map_or(0, |(_, epoch)| *epoch);
    state.epoch = state.epoch.max(floor);
    state
}

struct SwitchRetirement {
    source: crate::service::messenger::switch_handoff::SwitchSourceAuthority,
    context: RuntimeContext,
    process: Option<Arc<Process>>,
    require_fallback_mirror: bool,
    cli: Mutex<Option<cli_exception::OwnedLease>>,
}

pub fn stop_switch_source_blocking(
    svc: &ServiceContext,
    source: &crate::service::messenger::switch_handoff::SwitchSourceAuthority,
) -> Result<Option<transcript::SwitchFallbackMirror>, String> {
    let expected = source.snapshot();
    let session =
        for_tab(&expected.id).ok_or("provider_switch_superseded: source runtime unavailable")?;
    let context = session.context.lock().clone();
    let process = session.process.lock().clone();
    {
        let mux = svc.mux.read();
        if !mux
            .get_tab(&expected.id)
            .is_some_and(|current| source.matches(current))
            || Some(session.provider.as_str()) != expected.agent_type.as_deref()
            || context.thread_id != expected.agent_session_id
            || Some(context.binding_nonce.as_str()) != expected.session_binding_nonce.as_deref()
        {
            return Err("provider_switch_superseded: source runtime authority changed".into());
        }
    }
    let unused_thread = context.thread_id.as_deref().is_none_or(|thread_id| {
        expected
            .agent_runtime_config
            .as_ref()
            .is_some_and(|config| {
                config["unusedThreadId"].as_str() == Some(thread_id)
                    && config.get("usedThreadId").is_none()
            })
            && !expected.context_epoch_archives.iter().any(|archive| {
                archive.provider == session.provider && archive.session_id == thread_id
            })
    });
    let require_fallback_mirror = !unused_thread
        && expected.launch_session_authenticated()
        && expected.cwd.as_deref().is_some_and(|cwd| !cwd.is_empty());
    let retirement = SwitchRetirement {
        source: source.clone(),
        context,
        process,
        require_fallback_mirror,
        cli: Mutex::new(None),
    };
    let finish = || {
        crate::service::messenger::switch_handoff::with_switch_launch(svc, expected, || {
            let authority =
                crate::service::messenger::switch_handoff::launch_authority(svc, &expected.id);
            crate::async_runtime::block_on(crate::service::messenger::switch_handoff::scope_launch(
                authority,
                stop_session_scoped(svc, &expected.id, session, Some(&retirement)),
            ))
        })
    };
    let result = match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(finish)
        }
        Ok(_) => Err("Runtime stop requires a blocking executor".into()),
        Err(_) => finish(),
    };
    let cleanup = retirement
        .cli
        .lock()
        .take()
        .map(cli_exception::revoke_owned)
        .transpose()
        .map(|_| ());
    let flush = result?;
    cleanup?;
    Ok(flush)
}

pub(crate) fn stop_removed_provider(svc: &ServiceContext, provider: &str) {
    if svc.agent_registry.provider_arc(provider).is_some() {
        return;
    }
    let tabs: Vec<_> = SESSIONS
        .lock()
        .iter()
        .filter(|(_, session)| session.provider == provider)
        .map(|(tab, _)| tab.clone())
        .collect();
    for tab in tabs {
        let svc = svc.clone();
        let provider = provider.to_string();
        crate::async_runtime::spawn(async move {
            if svc.agent_registry.provider_arc(&provider).is_none() {
                if let Err(error) = stop(&svc, &tab).await {
                    log::warn!("[runtime] removed provider shutdown failed for {tab}: {error}");
                }
            }
        });
    }
}

pub(super) async fn stop_session(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
) -> Result<(), String> {
    stop_session_scoped(svc, tab, session, None)
        .await
        .map(|_| ())
}

async fn stop_session_scoped(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
    retirement: Option<&SwitchRetirement>,
) -> Result<Option<transcript::SwitchFallbackMirror>, String> {
    stop_session_scoped_with_deadline(svc, tab, session, retirement, None).await
}

async fn stop_session_scoped_with_deadline(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
    retirement: Option<&SwitchRetirement>,
    drain_deadline: Option<tokio::time::Instant>,
) -> Result<Option<transcript::SwitchFallbackMirror>, String> {
    if !SESSIONS
        .lock()
        .get(tab)
        .is_some_and(|current| Arc::ptr_eq(current, &session))
    {
        return Err(RuntimeFailure::Superseded.to_string());
    }
    if retirement.is_none() {
        session.recovery.cancel();
        cancel_stop_retry(svc, tab);
    }
    svc.clear_prompt_suggestion(tab);
    super::super::subscriber::compaction::clear_on_session_end(svc, &session);
    if retirement.is_none() {
        turn_requests::end_for_lifecycle(
            svc,
            &session,
            "Runtime stopped before the turn completion reply",
        )
        .await;
    }
    let permit = session.gate.try_acquire().ok();
    let mut check_fallback_mirror = false;
    if let Some(retirement) = retirement {
        {
            let mux = svc.mux.read();
            let context = session.context.lock().clone();
            let current = session.process.lock().clone();
            if permit.is_none()
                || !mux
                    .get_tab(tab)
                    .is_some_and(|tab| retirement.source.matches_retired(tab))
                || context.epoch != retirement.context.epoch
                || context.binding_nonce != retirement.context.binding_nonce
                || context.thread_id != retirement.context.thread_id
                || !current
                    .as_ref()
                    .zip(retirement.process.as_ref())
                    .is_some_and(|(current, expected)| Arc::ptr_eq(current, expected))
            {
                return Err("provider_switch_superseded: exact source runtime changed before process retirement".into());
            }
        }
        // Verify the fallback mirror is writable and non-empty before stopping the live process.
        if retirement.require_fallback_mirror && transcript::is_fallback_mirror_session(&session) {
            let flushed = transcript::flush_switch_fallback_mirror(&session).await?;
            if flushed.is_none() {
                return Err(
                    "provider_switch_history_unavailable: source transcript mirror has no rows to flush"
                        .into(),
                );
            }
            check_fallback_mirror = true;
        }
        session.gate.close();
    }
    if retirement.is_none() {
        session.gate.close();
    }
    if retirement.is_some() {
        turn_requests::end_for_lifecycle(
            svc,
            &session,
            "Runtime stopped before the turn completion reply",
        )
        .await;
    }
    let process = retirement
        .map(|retirement| retirement.process.clone())
        .unwrap_or_else(|| session.process.lock().clone());
    if retirement.is_none() && permit.is_some() {
        let should_close = session
            .state
            .lock()
            .session_capabilities
            .as_ref()
            .is_some_and(|caps| caps.close);
        let thread_id = session.context.lock().thread_id.clone();
        if let (true, Some(thread_id), Some(live_process)) =
            (should_close, thread_id, process.as_ref())
        {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                run(
                    svc,
                    &session.provider,
                    &session,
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
    let stop_deadline = drain_deadline
        .unwrap_or_else(|| tokio::time::Instant::now() + super::super::process::STOP_TIMEOUT);
    if let Some(process) = process.as_ref() {
        if let Err(reason) = client_bridge::cancel_all(svc, &session, process, true).await {
            process.finish().await.map_err(|error| error.to_string())?;
            return Err(reason.to_string());
        }
        if let Err(reason) = background::cleanup(
            svc,
            &session,
            process,
            background::Mode::Shutdown,
            Vec::new(),
            permit.is_some(),
        )
        .await
        {
            let epoch = session.context.lock().epoch;
            session.state.lock().degrade(epoch, &reason);
            publish(svc, tab, &session);
            return Err(reason.to_string());
        }
        process
            .recheck_owned_cleanup()
            .await
            .map_err(|reason| reason.to_string())?;
    }
    let subscriber_complete = match process.as_ref() {
        Some(process) if check_fallback_mirror => {
            process.wait_subscriber_drained(stop_deadline).await
        }
        _ => true,
    };
    // Take the final checked snapshot after the subscriber drains so rows streamed during stop are kept.
    let fallback_flush = if check_fallback_mirror {
        Some(
            match transcript::flush_switch_fallback_mirror(&session).await {
                Ok(Some(mut flushed)) => {
                    flushed.truncated |= !subscriber_complete;
                    transcript::SwitchFallbackMirror::Flushed(flushed)
                }
                Ok(None) => transcript::SwitchFallbackMirror::PostStopFailed(
                    "provider_switch_history_unavailable: source transcript mirror has no rows after stop"
                        .into(),
                ),
                Err(reason) if reason.starts_with("provider_switch_superseded:") => {
                    return Err(reason);
                }
                Err(reason) => transcript::SwitchFallbackMirror::PostStopFailed(reason),
            },
        )
    } else {
        transcript::archive(&session).await;
        None
    };
    {
        let mux = retirement.map(|_| svc.mux.read());
        if retirement.is_some_and(|retirement| {
            !mux.as_ref()
                .and_then(|mux| mux.get_tab(tab))
                .is_some_and(|current| retirement.source.matches_retired(current))
        }) {
            return Err(
                "provider_switch_superseded: source context changed while runtime stopped".into(),
            );
        }
        let mut sessions = SESSIONS.lock();
        if !sessions
            .get(tab)
            .is_some_and(|current| Arc::ptr_eq(current, &session))
        {
            return Err(RuntimeFailure::Superseded.to_string());
        }
        if let Some(retirement) = retirement {
            if session.context.lock().epoch != retirement.context.epoch {
                return Err(
                    "provider_switch_superseded: source runtime epoch changed during retirement"
                        .into(),
                );
            }
            *retirement.cli.lock() =
                cli_exception::take_owned(&session.provider, &retirement.context)?;
            authority::revoke(tab);
            environment::revoke(tab);
            capture::revoke(tab);
        }
        sessions.remove(tab);
    }
    let cli_cleanup = if retirement.is_some() {
        Ok(())
    } else {
        authority::revoke(tab);
        environment::revoke(tab);
        capture::revoke(tab);
        let cli_tab = tab.to_string();
        codeterm_plugin::js_runtime::spawn_blocking(move || cli_exception::revoke(&cli_tab))
            .await
            .map_err(|error| error.to_string())
            .and_then(|result| result)
    };
    login::forget(&session);
    let retired_epoch = {
        let mut state = session.state.lock();
        state.failure_code = None;
        state.phase = RuntimePhase::Unloaded { reason: None };
        state.epoch
    };
    let (nonce, thread_id, context_epoch) = {
        let context = session.context.lock();
        (
            context.binding_nonce.clone(),
            context.thread_id.clone(),
            context.epoch,
        )
    };
    remember_retired_epoch(svc, tab, &nonce, retired_epoch.max(context_epoch));
    svc.chat_send_ledger
        .mark_rpc_launch_ended(tab, Some(&nonce));
    crate::service::background_work::invalidate_runtime_session(
        svc,
        tab,
        thread_id.as_deref(),
        &nonce,
    );
    session.control_changes.send_replace(());
    session.process.close();
    if let Some(thread_id) = thread_id.as_deref() {
        crate::service::tab_chat::chatbackend_history::ChatBackendHistory::release_runtime(
            &session.provider,
            thread_id,
        );
    }
    cli_cleanup.map(|()| fallback_flush)
}

#[cfg(test)]
mod tests {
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
            crate::service::tab_chat::chatbackend_history::runtime_fallback_path(
                &provider, &thread,
            ),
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
                    crate::service::tab_chat::session_segments::retained_visit_identity(
                        &thread, false,
                    ),
                ),
            }),
            empty: false,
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
            crate::service::tab_chat::chatbackend_history::runtime_fallback_path(
                &provider, &thread,
            ),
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
            crate::service::tab_chat::chatbackend_history::runtime_fallback_path(
                &provider, &thread,
            ),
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
}
