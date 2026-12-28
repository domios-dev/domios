use super::*;

type Completion = tokio::sync::watch::Receiver<Option<Result<(), String>>>;
static OWNERS: LazyLock<Mutex<HashMap<usize, Completion>>> = LazyLock::new(Default::default);

pub(super) fn retire(
    svc: ServiceContext,
    tab: String,
    session: Arc<Session>,
    process: Arc<Process>,
) -> Completion {
    let key = Arc::as_ptr(&session) as usize;
    let mut owners = OWNERS.lock();
    if let Some(completion) = owners.get(&key) {
        return completion.clone();
    }
    let (finished, completion) = tokio::sync::watch::channel(None);
    owners.insert(key, completion.clone());
    crate::async_runtime::spawn(async move {
        let retained = session.clone();
        let result = cleanup(svc, tab, session, process).await;
        finished.send_replace(Some(result));
        OWNERS.lock().remove(&key);
        drop(retained);
    });
    completion
}

pub(in crate::service::agent_runtime::engine) async fn finish_login_retirement(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
    process: Arc<Process>,
) -> Result<(), String> {
    let mut completion = retire(svc.clone(), tab.into(), session, process);
    loop {
        if let Some(result) = completion.borrow_and_update().clone() {
            return result;
        }
        completion
            .changed()
            .await
            .map_err(|_| "The previous sign-in exit is unconfirmed. Try again.".to_owned())?;
    }
}

async fn cleanup(
    svc: ServiceContext,
    tab: String,
    session: Arc<Session>,
    process: Arc<Process>,
) -> Result<(), String> {
    let mut ended = process.ended.clone();
    while ended.borrow_and_update().is_none() {
        ended
            .changed()
            .await
            .map_err(|_| "The previous sign-in exit is unconfirmed. Try again.".to_owned())?;
    }
    let _ = process.recheck_owned_cleanup().await;
    let still_mounted = SESSIONS
        .lock()
        .get(&tab)
        .is_some_and(|current| Arc::ptr_eq(current, &session));
    if !still_mounted {
        return Ok(());
    }
    authority::revoke(&tab);
    environment::revoke(&tab);
    capture::revoke(&tab);
    let cli_tab = tab.clone();
    let _ =
        codeterm_plugin::js_runtime::spawn_blocking(move || cli_exception::revoke(&cli_tab)).await;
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
    Ok(())
}
