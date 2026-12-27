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

const SWITCH_INTERRUPT_CAP: Duration = Duration::from_secs(5);

#[derive(Debug, Default, PartialEq)]
pub struct SwitchRetirementOutcome {
    pub fallback_mirror: Option<transcript::SwitchFallbackMirror>,
    pub interrupted_turn: bool,
    pub shown_user_row: Option<codeterm_types::agent::chat_types::ChatMsg>,
    pub shown_assistant_rows: Vec<codeterm_types::agent::chat_types::ChatMsg>,
}

struct SwitchRetirement {
    source: crate::service::messenger::switch_handoff::SwitchSourceAuthority,
    context: RuntimeContext,
    process: Option<Arc<Process>>,
    require_fallback_mirror: bool,
    force: bool,
    cli: Mutex<Option<cli_exception::OwnedLease>>,
}

pub fn stop_switch_source_blocking(
    svc: &ServiceContext,
    source: &crate::service::messenger::switch_handoff::SwitchSourceAuthority,
    force: bool,
) -> Result<SwitchRetirementOutcome, String> {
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
        force,
        cli: Mutex::new(None),
    };
    let finish = || {
        crate::service::messenger::switch_handoff::with_switch_launch(svc, expected, || {
            let authority =
                crate::service::messenger::switch_handoff::launch_authority(svc, &expected.id);
            crate::async_runtime::block_on(crate::service::messenger::switch_handoff::scope_launch(
                authority,
                stop_session_scoped_with_deadlines(
                    svc,
                    &expected.id,
                    session,
                    Some(&retirement),
                    None,
                    None,
                    None,
                ),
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
    stop_session_scoped_with_deadlines(svc, tab, session, None, None, None, None)
        .await
        .map(|_| ())
}

#[cfg(test)]
async fn stop_session_scoped(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
    retirement: Option<&SwitchRetirement>,
) -> Result<Option<transcript::SwitchFallbackMirror>, String> {
    stop_session_scoped_with_deadlines(svc, tab, session, retirement, None, None, None)
        .await
        .map(|outcome| outcome.fallback_mirror)
}

#[cfg(test)]
async fn stop_session_scoped_with_deadline(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
    retirement: Option<&SwitchRetirement>,
    drain_deadline: Option<tokio::time::Instant>,
) -> Result<Option<transcript::SwitchFallbackMirror>, String> {
    stop_session_scoped_with_deadlines(svc, tab, session, retirement, None, drain_deadline, None)
        .await
        .map(|outcome| outcome.fallback_mirror)
}

async fn interrupt_active_turn_for_switch(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    interrupt_deadline: tokio::time::Instant,
) {
    let supports_interrupt = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|cap| {
            cap.request_methods
                .get("interrupt")
                .is_some_and(|methods| !methods.is_empty())
        });
    if !supports_interrupt {
        return;
    }
    let (tab_id, thread_id, epoch, nonce, active_turn_id, tracked_turns) = {
        let context = session.context.lock();
        let Some(thread_id) = context.thread_id.clone() else {
            return;
        };
        let mut tracked: Vec<(String, String)> = context
            .active_turns
            .iter()
            .map(|turn| (turn.thread_id.clone(), turn.turn_id.clone()))
            .collect();
        if let Some(root_turn) = context.active_turn_id.as_ref() {
            if !tracked
                .iter()
                .any(|(thread, turn)| thread == &thread_id && turn == root_turn)
            {
                tracked.push((thread_id.clone(), root_turn.clone()));
            }
        }
        (
            context.tab_id.clone(),
            thread_id,
            context.epoch,
            context.binding_nonce.clone(),
            context.active_turn_id.clone(),
            tracked,
        )
    };
    let mut changes = session.control_changes.subscribe();
    let mut ended = process.ended.clone();
    let _ = tokio::time::timeout_at(
        interrupt_deadline,
        client_bridge::cancel_all(svc, session, process, false),
    )
    .await;
    let sent = tokio::time::timeout_at(
        interrupt_deadline,
        run(
            svc,
            &session.provider,
            session,
            process,
            RuntimeOperation::Interrupt {
                thread_id,
                active_turn_id,
            },
        ),
    )
    .await;
    match sent {
        Ok(Ok(RuntimeResult::Done)) => {}
        Ok(Ok(_)) => {
            log::debug!(
                "[agent-runtime] switch interrupt was not accepted tab={} provider={}",
                tab_id,
                session.provider
            );
            return;
        }
        Ok(Err(error)) => {
            log::debug!(
                "[agent-runtime] switch interrupt failed tab={} provider={}: {error}",
                tab_id,
                session.provider
            );
            return;
        }
        Err(_) => {
            log::debug!(
                "[agent-runtime] switch interrupt RPC timed out tab={} provider={}",
                tab_id,
                session.provider
            );
            return;
        }
    }
    let settled = |session: &Session| -> bool {
        let (same_binding, active_in_context) = {
            let context = session.context.lock();
            (
                context.epoch == epoch && context.binding_nonce == nonce,
                context.active_turn_id.is_some() || !context.active_turns.is_empty(),
            )
        };
        if !same_binding {
            return true;
        }
        let (unloaded_or_degraded, active_started) = {
            let state = session.state.lock();
            (
                matches!(
                    state.phase,
                    RuntimePhase::Unloaded { .. } | RuntimePhase::Degraded { .. }
                ),
                state.active_turn_started_at_ms.is_some(),
            )
        };
        if unloaded_or_degraded {
            return true;
        }
        if active_in_context {
            return false;
        }
        if tracked_turns.is_empty() {
            return !active_started && !turn_requests::waiting(session, epoch);
        }
        let completions = session.completions.lock();
        tracked_turns
            .iter()
            .all(|(t_thread, t_turn)| completions.contains(t_thread, t_turn))
    };
    loop {
        changes.borrow_and_update();
        if settled(session) || ended.borrow_and_update().is_some() {
            break;
        }
        tokio::select! {
            changed = changes.changed() => {
                if changed.is_err() {
                    break;
                }
            }
            changed = ended.changed() => {
                if changed.is_err() {
                    break;
                }
            }
            _ = tokio::time::sleep_until(interrupt_deadline) => {
                log::debug!(
                    "[agent-runtime] switch interrupt settlement timed out tab={} provider={}",
                    tab_id,
                    session.provider
                );
                break;
            }
        }
    }
}

fn shown_turn_rows(
    session: &Session,
) -> (
    Option<codeterm_types::agent::chat_types::ChatMsg>,
    Vec<codeterm_types::agent::chat_types::ChatMsg>,
) {
    let cache = session.cache.lock();
    let rows: Vec<_> = cache.rows().cloned().collect();
    let user_index = rows.iter().rposition(|row| row.kind == "user");
    let user_row = user_index.map(|index| rows[index].clone());
    let start = user_index.map_or(0, |index| index + 1);
    let assistant_rows = rows[start..]
        .iter()
        .filter(|row| {
            row.kind == "assistant"
                && row.tool_kind.is_none()
                && row.tool_result.is_none()
                && row.tool_summary.is_none()
                && !row.content.trim().is_empty()
        })
        .cloned()
        .collect();
    (user_row, assistant_rows)
}

#[cfg(test)]
static EXIT_CLEANUP_HOOK: LazyLock<
    Mutex<HashMap<String, (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
> = LazyLock::new(Default::default);

fn retire_closed_session_on_exit(
    svc: ServiceContext,
    tab: String,
    session: Arc<Session>,
    process: Arc<Process>,
) {
    crate::async_runtime::spawn(async move {
        let mut ended = process.ended.clone();
        while ended.borrow_and_update().is_none() {
            if ended.changed().await.is_err() {
                break;
            }
        }
        let _ = process.recheck_owned_cleanup().await;
        let still_mounted = SESSIONS
            .lock()
            .get(&tab)
            .is_some_and(|current| Arc::ptr_eq(current, &session));
        if !still_mounted {
            return;
        }
        // Complete tab-scoped cleanup before freeing the SESSIONS slot so a restarted launch cannot be revoked.
        authority::revoke(&tab);
        environment::revoke(&tab);
        capture::revoke(&tab);
        let cli_tab = tab.clone();
        let _ =
            codeterm_plugin::js_runtime::spawn_blocking(move || cli_exception::revoke(&cli_tab))
                .await;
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
        remember_retired_epoch(&svc, &tab, &nonce, retired_epoch.max(context_epoch));
        svc.chat_send_ledger
            .mark_rpc_launch_ended(&tab, Some(&nonce));
        crate::service::background_work::invalidate_runtime_session(
            &svc,
            &tab,
            thread_id.as_deref(),
            &nonce,
        );
        session.process.close();
        if let Some(thread_id) = thread_id.as_deref() {
            crate::service::tab_chat::chatbackend_history::ChatBackendHistory::release_runtime(
                &session.provider,
                thread_id,
            );
        }
        #[cfg(test)]
        {
            let hook = EXIT_CLEANUP_HOOK.lock().remove(&tab);
            if let Some((entered, release)) = hook {
                entered.notify_one();
                release.notified().await;
            }
        }
        let removed = {
            let mut sessions = SESSIONS.lock();
            if sessions
                .get(&tab)
                .is_some_and(|current| Arc::ptr_eq(current, &session))
            {
                sessions.remove(&tab);
                true
            } else {
                false
            }
        };
        if removed {
            session.control_changes.send_replace(());
            publish(&svc, &tab, &session);
            svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
        }
    });
}

#[allow(clippy::too_many_arguments)]
async fn stop_session_scoped_with_deadlines(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
    retirement: Option<&SwitchRetirement>,
    stop_deadline_override: Option<tokio::time::Instant>,
    drain_deadline: Option<tokio::time::Instant>,
    interrupt_deadline: Option<tokio::time::Instant>,
) -> Result<SwitchRetirementOutcome, String> {
    if !SESSIONS
        .lock()
        .get(tab)
        .is_some_and(|current| Arc::ptr_eq(current, &session))
    {
        return Err(RuntimeFailure::Superseded.to_string());
    }
    let (active_in_context, epoch_at_stop) = {
        let context = session.context.lock();
        (
            context.active_turn_id.is_some() || !context.active_turns.is_empty(),
            context.epoch,
        )
    };
    let turn_active_at_stop = active_in_context
        || !session.prompts.lock().is_empty()
        || turn_requests::waiting(&session, epoch_at_stop)
        || session.state.lock().active_turn_started_at_ms.is_some();
    let interrupted_turn =
        retirement.is_some_and(|retirement| retirement.force) && turn_active_at_stop;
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
    let stop_deadline = stop_deadline_override
        .unwrap_or_else(|| tokio::time::Instant::now() + super::super::process::STOP_TIMEOUT);
    let drain_deadline = drain_deadline.unwrap_or(stop_deadline);
    let process = retirement
        .map(|retirement| retirement.process.clone())
        .unwrap_or_else(|| session.process.lock().clone());
    if interrupted_turn {
        if let Some(live_process) = process.as_ref() {
            let deadline = interrupt_deadline.unwrap_or_else(|| {
                stop_deadline.min(tokio::time::Instant::now() + SWITCH_INTERRUPT_CAP)
            });
            interrupt_active_turn_for_switch(svc, &session, live_process, deadline).await;
        }
    }
    if retirement.is_some() {
        turn_requests::end_for_lifecycle(
            svc,
            &session,
            "Runtime stopped before the turn completion reply",
        )
        .await;
    }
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
    let turn_active_at_shutdown = {
        let context = session.context.lock();
        context.active_turn_id.is_some() || !context.active_turns.is_empty()
    } || session.state.lock().active_turn_started_at_ms.is_some();
    if let Some(process) = process.as_ref() {
        let bridge_cancel = tokio::time::timeout_at(
            stop_deadline,
            client_bridge::cancel_all(svc, &session, process, true),
        )
        .await
        .map_err(|_| RuntimeFailure::Deadline)
        .and_then(|result| result);
        if let Err(reason) = bridge_cancel {
            let _ = process.finish_by(stop_deadline).await;
            let epoch = session.context.lock().epoch;
            session.state.lock().degrade(epoch, &reason);
            publish(svc, tab, &session);
            retire_closed_session_on_exit(
                svc.clone(),
                tab.to_owned(),
                session.clone(),
                process.clone(),
            );
            if retirement.is_some() && !process.terminated() {
                return Err(format!(
                    "provider_switch_source_stopping: the previous agent is still closing ({reason})"
                ));
            }
            return Err(reason.to_string());
        }
        if let Err(reason) = background::cleanup_with_deadline(
            svc,
            &session,
            process,
            background::Mode::Shutdown,
            Vec::new(),
            permit.is_some(),
            Some(stop_deadline),
        )
        .await
        {
            let epoch = session.context.lock().epoch;
            session.state.lock().degrade(epoch, &reason);
            publish(svc, tab, &session);
            retire_closed_session_on_exit(
                svc.clone(),
                tab.to_owned(),
                session.clone(),
                process.clone(),
            );
            if retirement.is_some() && !process.terminated() {
                return Err(format!(
                    "provider_switch_source_stopping: the previous agent is still closing ({reason})"
                ));
            }
            return Err(reason.to_string());
        }
        process
            .recheck_owned_cleanup()
            .await
            .map_err(|reason| reason.to_string())?;
    }
    let subscriber_complete = match process.as_ref() {
        Some(process) if check_fallback_mirror || interrupted_turn => {
            process.wait_subscriber_drained(drain_deadline).await
        }
        _ => true,
    };
    let (shown_user_row, shown_assistant_rows) = if interrupted_turn {
        shown_turn_rows(&session)
    } else {
        (None, Vec::new())
    };
    let reader_complete = process
        .as_ref()
        .is_none_or(|process| process.client.stdio_eof_clean());
    // Take the final checked snapshot after the subscriber drains so rows streamed during stop are kept.
    let fallback_flush = if check_fallback_mirror {
        Some(
            match transcript::flush_switch_fallback_mirror(&session).await {
                Ok(Some(mut flushed)) => {
                    flushed.truncated |=
                        !subscriber_complete || (turn_active_at_shutdown && !reader_complete);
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
    cli_cleanup.map(|()| SwitchRetirementOutcome {
        fallback_mirror: fallback_flush,
        interrupted_turn,
        shown_user_row,
        shown_assistant_rows,
    })
}

#[cfg(test)]
mod interrupt_tests;
#[cfg(test)]
mod tests;
