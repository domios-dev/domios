use super::{for_tab, model, recovery, RuntimePhase, Session};

pub fn has_live_bound_session(tab: &crate::multiplexer::types::Tab) -> bool {
    let Some(session) = for_tab(&tab.id) else {
        return false;
    };
    let context = session.context.lock().clone();
    let ready = matches!(session.state.lock().phase, RuntimePhase::Ready);
    let process_live = session
        .process
        .lock()
        .as_ref()
        .is_some_and(|process| process.ended.borrow().is_none());
    *session.account.lock()
        == tab
            .restorable_launch
            .account_id
            .as_deref()
            .unwrap_or("default")
        && session.provider == tab.agent_type.as_deref().unwrap_or_default()
        && context.tab_id == tab.id
        && Some(context.binding_nonce.as_str()) == tab.session_binding_nonce.as_deref()
        && context.thread_id == tab.agent_session_id
        && session
            .thread_loaded
            .load(std::sync::atomic::Ordering::Acquire)
        && ready
        && process_live
}

pub fn snapshot(session: &Session) -> model::RuntimeSnapshot {
    let mut snapshot = session.state.lock().snapshot();
    recovery::overlay_snapshot(session, &mut snapshot);
    super::super::update::mask_recoverable_failure(
        &mut snapshot,
        session
            .update_recovery_available
            .load(std::sync::atomic::Ordering::Acquire),
    );
    {
        let cache = session.cache.lock();
        snapshot.history = Some(cache.backfill());
        snapshot.history_pages = Some(cache.history_pages());
    }
    snapshot.history_error = session
        .history_retry
        .lock()
        .as_ref()
        .map(|failure| failure.error.clone());
    snapshot
}
