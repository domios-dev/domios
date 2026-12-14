//! An agent that left its conversation by its own command (`/clear`) and goes on in a new thread
//! inside the same process. The tab follows it; the old thread stays readable as an archive.

use super::{
    engine::{self, Session},
    idle_compaction,
    model::RuntimeFailure,
    prompt_answers, question_delivery, subscriber, transcript, turn_requests,
};
use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
use crate::service::{MuxEmitCause, ServiceContext};
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RpcFailure, RpcId, RuntimeContext};
use std::sync::Arc;

/// The thread the agent wants to go on in, and the request that waits for the answer.
pub(super) struct Replacement {
    pub thread: String,
    pub request: RpcId,
}

/// The events of the old thread, and the thread that takes its place.
pub(super) fn split(
    mut events: Vec<AgentRuntimeEvent>,
) -> (Vec<AgentRuntimeEvent>, Option<Replacement>) {
    let next = match events.last() {
        Some(AgentRuntimeEvent::ThreadReplaced {
            new_thread_id,
            request_id,
            ..
        }) => Some(Replacement {
            thread: new_thread_id.clone(),
            request: request_id.clone(),
        }),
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

#[derive(Clone)]
struct Moved {
    tab: String,
    nonce: String,
    previous: String,
}

pub(super) async fn answer(session: &Session, request: &RpcId, moved: Result<(), RuntimeFailure>) {
    session.prompts.lock().remove(request);
    let tab = session.context.lock().tab_id.clone();
    let reply = moved.map(|()| serde_json::json!({})).map_err(|failure| {
        log::warn!("[agent-runtime] tab={tab} conversation was not replaced: {failure}");
        RpcFailure {
            code: -32000,
            message: match failure {
                RuntimeFailure::Refused(reason) => reason,
                _ => "This tab could not move to the new conversation.".into(),
            },
            data: None,
        }
    });
    let Some(process) = session.process.lock().clone() else {
        return;
    };
    if let Err(reason) = process.client.reply(request, reply).await {
        log::warn!("[agent-runtime] tab={tab} thread replacement was not answered: {reason}");
    }
}

pub(super) async fn commit(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    next: &str,
) -> Result<(), RuntimeFailure> {
    engine::validate_binding(svc, session)?;
    let moving = {
        let mux = svc.mux.read();
        let context = session.context.lock();
        movable(&mux, &context, epoch, next)?
    };
    carry_task(svc, &moving, &moving.previous, next).await?;
    // The archive is read once the thread is gone, so it must hold the settled rows now.
    subscriber::settle_replaced_session(svc, session);
    if !session.cache.lock().tail(1).is_empty() {
        transcript::persist(session).await;
    }
    session.cache.lock().replace_thread();
    let moved = match rebind(svc, session, epoch, next) {
        Ok(moved) => moved,
        Err(failure) => {
            carry_task(svc, &moving, next, &moving.previous).await?;
            return Err(failure);
        }
    };
    let context = session.context.lock().clone();
    prompt_answers::follow_thread(&context, &moved.previous);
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
    // The tab has moved by now, so trouble here must not answer the agent with a refusal.
    if let Err(reason) = tokio::task::spawn_blocking(move || follow(&owner, &moved, &thread)).await
    {
        log::warn!("[agent-runtime] tab={tab} replaced conversation was not followed: {reason}");
    }
    svc.on_turn_resume_binding_changed(&tab);
    Ok(())
}

/// The open task of a Worker follows first, so a refusal leaves the assignment as it was.
async fn carry_task(
    svc: &ServiceContext,
    moving: &Moved,
    from: &str,
    to: &str,
) -> Result<(), RuntimeFailure> {
    let (owner, moving) = (svc.clone(), moving.clone());
    let (from, to) = (from.to_owned(), to.to_owned());
    tokio::task::spawn_blocking(move || {
        owner
            .carry_replaced_runtime_thread(&moving.tab, &from, &to, &moving.nonce)
            .map_err(|failure| {
                log::warn!(
                    "[agent-runtime] tab={} task attempt cannot follow: {}",
                    moving.tab,
                    failure.reason
                );
                RuntimeFailure::Refused(
                    "This tab works on a task, and the task cannot move to a new conversation."
                        .into(),
                )
            })
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?
}

fn movable(
    mux: &MultiplexerState,
    context: &RuntimeContext,
    epoch: u64,
    next: &str,
) -> Result<Moved, RuntimeFailure> {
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
            "The new conversation already belongs to another tab.".into(),
        ));
    }
    let tab = mux
        .get_tab(&context.tab_id)
        .ok_or(RuntimeFailure::Superseded)?;
    if context.epoch != epoch
        || tab.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
        || tab.agent_session_id.as_deref() != Some(previous.as_str())
    {
        return Err(RuntimeFailure::Superseded);
    }
    Ok(Moved {
        tab: context.tab_id.clone(),
        nonce: context.binding_nonce.clone(),
        previous,
    })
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
    let moved = movable(&mux, &context, epoch, next)?;
    let tab = mux
        .get_tab_mut(&context.tab_id)
        .ok_or(RuntimeFailure::Superseded)?;
    tab.archive_context_epoch(&session.provider, &moved.previous);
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
    Ok(moved)
}

/// Everything that remembers this tab's conversation by its id follows it to the new one.
fn follow(svc: &ServiceContext, moved: &Moved, next: &str) {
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
