//! An agent that left its conversation by its own command (`/clear`) and goes on in a new thread
//! inside the same process. The tab follows it; the old thread stays readable as an archive.

use super::{
    engine::{self, Session},
    idle_compaction,
    model::RuntimeFailure,
    question_delivery, subscriber, transcript, turn_requests,
};
use crate::multiplexer::types::TabBacking;
use crate::service::{MuxEmitCause, ServiceContext};
use codeterm_plugin::agent_runtime::AgentRuntimeEvent;
use std::sync::Arc;

/// The events of the old thread, and the thread that takes its place.
pub(super) fn split(
    mut events: Vec<AgentRuntimeEvent>,
) -> (Vec<AgentRuntimeEvent>, Option<String>) {
    let next = match events.last() {
        Some(AgentRuntimeEvent::ThreadReplaced { new_thread_id, .. }) => {
            Some(new_thread_id.clone())
        }
        _ => None,
    };
    if next.is_some() {
        events.pop();
    }
    (events, next)
}

/// No submit may slip between the old thread's last turn and the new binding.
pub(super) struct Hold<'a>(&'a Session);

impl<'a> Hold<'a> {
    pub fn new(session: &'a Session) -> Self {
        session.maps.lock().hold_for_replacement(true);
        Self(session)
    }
}

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        self.0.maps.lock().hold_for_replacement(false);
    }
}

struct Moved {
    tab: String,
    nonce: String,
    previous: String,
}

pub(super) async fn commit(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    next: &str,
) -> Result<(), RuntimeFailure> {
    // The archive is read once the thread is gone, so it must hold the settled rows now.
    subscriber::settle_replaced_session(svc, session);
    if !session.cache.lock().tail(1).is_empty() {
        transcript::persist(session).await;
    }
    session.cache.lock().replace_thread();
    let moved = rebind(svc, session, epoch, next)?;
    let context = session.context.lock().clone();
    session.maps.lock().replace_thread(&context);
    turn_requests::retire_replaced_thread(session);
    idle_compaction::reset(session);
    svc.clear_prompt_suggestion(&moved.tab);
    log::info!(
        "[agent-runtime] tab={} conversation replaced: {} -> {next}",
        moved.tab,
        moved.previous
    );
    engine::publish(svc, &moved.tab, session);
    svc.emit_state_changed(MuxEmitCause::SessionBinding);
    session.control_changes.send_replace(());
    if let Err(reason) = question_delivery::publish(svc, &moved.tab, session, Vec::new()) {
        log::debug!("[agent-runtime] questions of the replaced thread stay listed: {reason}");
    }
    let (owner, thread, tab) = (svc.clone(), next.to_owned(), moved.tab.clone());
    tokio::task::spawn_blocking(move || follow(&owner, &moved, &thread))
        .await
        .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?;
    svc.on_turn_resume_binding_changed(&tab);
    Ok(())
}

/// Tab, backing, context and state move in one step, so no reader sees two different threads.
fn rebind(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    next: &str,
) -> Result<Moved, RuntimeFailure> {
    engine::validate_binding(svc, session)?;
    let mut mux = svc.mux.write();
    let mut context = session.context.lock();
    let previous = context
        .thread_id
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    if mux
        .tab_ids_with_session(next)
        .iter()
        .any(|owner| *owner != context.tab_id)
    {
        return Err(RuntimeFailure::Refused(
            "The new conversation already belongs to another tab".into(),
        ));
    }
    let tab = mux
        .get_tab_mut(&context.tab_id)
        .ok_or(RuntimeFailure::Superseded)?;
    if context.epoch != epoch
        || tab.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
        || tab.agent_session_id.as_deref() != Some(previous.as_str())
    {
        return Err(RuntimeFailure::Superseded);
    }
    tab.archive_context_epoch(&session.provider, &previous);
    tab.agent_session_id = Some(next.into());
    tab.agent_session_name = None;
    tab.restored_from_snapshot = false;
    if let Some(restore) = tab.close_restore.as_mut() {
        restore.exact_session = false;
    }
    if let TabBacking::ChatBackend { session_id, .. } = &mut tab.backing {
        *session_id = next.into();
    }
    if let Some(config) = tab
        .agent_runtime_config
        .as_mut()
        .and_then(serde_json::Value::as_object_mut)
    {
        config.remove("usedThreadId");
        config.insert("unusedThreadId".into(), next.into());
    }
    svc.continue_tab_credential(&context.tab_id, &context.binding_nonce, next);
    context.thread_id = Some(next.into());
    context.active_turn_id = None;
    context.active_turns.clear();
    context.thread_parents.clear();
    context.claimed_sends.clear();
    context.pending_request = None;
    let mut state = session.state.lock();
    state.thread_id = Some(next.into());
    state.active_turn_started_at_ms = None;
    Ok(Moved {
        tab: context.tab_id.clone(),
        nonce: context.binding_nonce.clone(),
        previous,
    })
}

/// Everything that remembers this tab's conversation by its id follows it to the new one.
fn follow(svc: &ServiceContext, moved: &Moved, next: &str) {
    if let Err(failure) =
        svc.carry_replaced_runtime_thread(&moved.tab, &moved.previous, next, &moved.nonce)
    {
        log::warn!(
            "[agent-runtime] tab={} task attempt kept the replaced conversation: {}",
            moved.tab,
            failure.reason
        );
    }
    if let Err(reason) = svc.orchestration().bind_planner_session(&moved.tab) {
        log::warn!(
            "[agent-runtime] tab={} planner session bind failed: {reason}",
            moved.tab
        );
    }
    crate::service::hook_session_binding::propagate_runtime_session(
        svc,
        &moved.tab,
        next,
        &moved.nonce,
    );
    crate::service::general_agent::persist_switched_tab_session(&svc.mux, &moved.tab, next);
    if let Err(reason) = crate::service::session_persist::persist_session_after_mutation(
        svc,
        crate::service::session_persist::SessionPersistUrgency::Prompt,
    ) {
        log::warn!(
            "[agent-runtime] tab={} replaced conversation was not saved: {reason}",
            moved.tab
        );
    }
}
