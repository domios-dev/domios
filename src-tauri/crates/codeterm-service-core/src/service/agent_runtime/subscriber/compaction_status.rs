use super::{engine, ServiceContext, Session};
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::json;
use std::{sync::Arc, time::Duration};

const LONG_WAIT: Duration = Duration::from_secs(15 * 60);

fn should_report_unknown(elapsed: Duration, stopped: bool) -> bool {
    stopped || elapsed >= LONG_WAIT
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Running,
    Unknown,
    Completed,
}

#[derive(Clone)]
pub(super) struct Presentation {
    pub epoch: u64,
    pub generation: u64,
    pub turn: Option<String>,
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub phase: Phase,
    pub waiting: bool,
    pub completion_id: Option<String>,
}

impl Presentation {
    pub fn new(epoch: u64, generation: u64, turn: Option<String>, at: u64) -> Self {
        Self {
            epoch,
            generation,
            turn,
            started_at: at,
            ended_at: None,
            phase: Phase::Running,
            waiting: false,
            completion_id: None,
        }
    }

    pub fn settle(&mut self, phase: Phase, at: u64, waiting: bool) -> bool {
        if self.phase == Phase::Completed || self.phase == phase {
            return false;
        }
        self.phase = phase;
        self.ended_at = Some(at);
        self.waiting = phase == Phase::Unknown && waiting;
        true
    }

    pub fn row(&self) -> ChatMsg {
        let state = match self.phase {
            Phase::Running => "running",
            Phase::Unknown => "unknown",
            Phase::Completed => "completed",
        };
        ChatMsg {
            id: format!(
                "runtime-compaction-{}-{}-{}",
                self.epoch, self.generation, self.started_at
            ),
            kind: "system".into(),
            content: match self.phase {
                Phase::Running => "Compacting the conversation",
                Phase::Unknown => "Compaction has not been confirmed",
                Phase::Completed => "Conversation compacted",
            }
            .into(),
            system_subtype: Some("compaction_status".into()),
            timestamp: chrono::DateTime::from_timestamp_millis(self.started_at as i64)
                .map(|t| t.to_rfc3339()),
            tool_flow_id: self.turn.clone(),
            tool_input: Some(
                json!({ "state": state, "startedAt": self.started_at, "endedAt": self.ended_at, "waiting": self.waiting, "completionId": self.completion_id }),
            ),
            ..ChatMsg::default()
        }
    }
}

pub(super) fn now() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

fn publish(svc: &ServiceContext, session: &Session, epoch: u64) {
    let context = session.context.lock().clone();
    if context.epoch != epoch || engine::validate_binding(svc, session).is_err() {
        return;
    }
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    let compaction = session.compaction.lock();
    let Some(status) = compaction
        .presentation
        .as_ref()
        .filter(|s| s.epoch == epoch)
    else {
        return;
    };
    let (row, cursor) = {
        let mut cache = session.cache.lock();
        let row = cache.reconcile_live(status.row(), now());
        let cursor = cache.items_cursor_for(&row);
        (row, cursor)
    };
    crate::service::agent_runtime::events::fold(
        &mut session.maps.lock(),
        epoch,
        &crate::service::agent_runtime::events::RuntimeEvent::ItemUpdated {
            thread_id: thread.into(),
            item: row.clone(),
        },
    );
    crate::service::tab_chat::structured_sink::emit_chat_msgs(
        svc.ui.as_ref(),
        &context.tab_id,
        &[row],
        Some(&cursor),
        Some(thread),
        Some(&context.binding_nonce),
    );
}

pub(super) fn settle(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    generation: Option<u64>,
    phase: Phase,
) {
    let waiting = phase == Phase::Unknown && messages_waiting(svc, session);
    let changed = session
        .compaction
        .lock()
        .presentation
        .as_mut()
        .filter(|s| s.epoch == epoch && generation.is_none_or(|g| g == s.generation))
        .is_some_and(|s| s.settle(phase, now(), waiting));
    if changed {
        publish(svc, session, epoch);
        session.control_changes.send_replace(());
    }
}

fn messages_waiting(svc: &ServiceContext, session: &Session) -> bool {
    let tab = session.context.lock().tab_id.clone();
    let alive = session
        .process
        .lock()
        .as_ref()
        .is_some_and(|p| p.ended.borrow().is_none());
    alive
        && svc
            .pending_delivery_payloads
            .user_sends
            .has_queued_in_memory(&tab)
        && crate::service::agent_runtime::turn_requests::holds_submit(session, "")
}

async fn clear_obsolete_hint(svc: &ServiceContext, session: &Session, epoch: u64, generation: u64) {
    let tab = session.context.lock().tab_id.clone();
    let mut changes = session.control_changes.subscribe();
    let mut deliveries = svc
        .pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .dispatch_events
        .subscribe();
    let mut ended = session.process.lock().as_ref().map(|p| p.ended.clone());
    loop {
        let showing_hint = session
            .compaction
            .lock()
            .presentation
            .as_ref()
            .is_some_and(|s| {
                s.epoch == epoch
                    && s.generation == generation
                    && s.phase == Phase::Unknown
                    && s.waiting
            });
        if !showing_hint || session.context.lock().epoch != epoch {
            return;
        }
        if !messages_waiting(svc, session) {
            if let Some(status) = session
                .compaction
                .lock()
                .presentation
                .as_mut()
                .filter(|s| s.epoch == epoch && s.generation == generation)
            {
                status.waiting = false;
            }
            publish(svc, session, epoch);
            return;
        }
        tokio::select! {
            change = changes.changed() => { if change.is_err() { return; } },
            change = deliveries.changed() => { if change.is_err() { return; } },
            change = async { match ended.as_mut() {
                Some(p) => p.changed().await,
                None => std::future::pending().await,
            }} => { if change.is_err() { return; } },
        }
    }
}

pub(super) fn start(svc: &ServiceContext, session: &Arc<Session>, epoch: u64, generation: u64) {
    publish(svc, session, epoch);
    session.control_changes.send_replace(());
    let svc = svc.clone();
    let session = Arc::clone(session);
    let mut changes = session.control_changes.subscribe();
    let mut ended = session.process.lock().as_ref().map(|p| p.ended.clone());
    let started = tokio::time::Instant::now();
    drop(crate::async_runtime::spawn(async move {
        let limit = tokio::time::sleep_until(started + LONG_WAIT);
        tokio::pin!(limit);
        let mut stopped = false;
        loop {
            let running = session
                .compaction
                .lock()
                .presentation
                .as_ref()
                .is_some_and(|s| {
                    s.epoch == epoch && s.generation == generation && s.phase == Phase::Running
                });
            let same_epoch = session.context.lock().epoch == epoch;
            if !running || !same_epoch {
                clear_obsolete_hint(&svc, &session, epoch, generation).await;
                return;
            }
            if ended.as_ref().is_some_and(|p| p.borrow().is_some()) {
                stopped = true;
                break;
            }
            tokio::select! {
                _ = &mut limit => break,
                change = changes.changed() => { if change.is_err() { return; } },
                change = async { match ended.as_mut() {
                    Some(p) => p.changed().await,
                    None => std::future::pending().await,
                }} => { if change.is_err() { stopped = true; break; } },
            }
        }
        if should_report_unknown(started.elapsed(), stopped) {
            settle(&svc, &session, epoch, Some(generation), Phase::Unknown);
            clear_obsolete_hint(&svc, &session, epoch, generation).await;
        }
    }));
}

pub(super) fn complete(svc: &ServiceContext, session: &Session, epoch: u64, item: &str) {
    let updated = {
        let mut state = session.compaction.lock();
        if let Some(status) = state.presentation.as_mut().filter(|s| s.epoch == epoch) {
            status.settle(Phase::Completed, now(), false);
            status.completion_id = Some(item.into());
            true
        } else {
            false
        }
    };
    if updated {
        publish(svc, session, epoch);
        session.control_changes.send_replace(());
    }
}

#[cfg(test)]
#[path = "compaction_status_tests.rs"]
mod tests;
