//! Declared wait tracking over tab checklists (`Blocked` todo items) and long-wait notices.

use super::{now_secs, ServiceContext};
use crate::multiplexer::types::AgentRole;
use crate::service::message_gateway::{DeliveryClass, MessageBody, MessageOrigin, OutboundMessage};
use crate::service::messenger::MessageEnvelope;
use crate::service::provider_signals::incident::{parent_target, plan_owner_target};
use codeterm_types::agent::{
    TabTodoChecklist, TabTodoChecklistStatus, TabTodoEventKind, TabTodoState,
};
use std::collections::HashSet;

pub const LONG_DECLARED_WAIT_SECS: u64 = 3600;
const LONG_WAIT_TOPIC: &str = "worker-long-wait";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclaredWait {
    pub item_id: String,
    pub title: String,
    pub reason: String,
    pub since_secs: u64,
}

#[derive(Default)]
struct LongWaitNotified {
    keys: parking_lot::Mutex<HashSet<String>>,
}

/// Extracts the oldest active `Blocked` checklist item as the tab's declared wait.
pub fn declared_wait_from_checklist(checklist: &TabTodoChecklist) -> Option<DeclaredWait> {
    if checklist.status != TabTodoChecklistStatus::Active {
        return None;
    }
    checklist
        .items
        .iter()
        .filter(|item| item.state == TabTodoState::Blocked)
        .map(|item| {
            let since_secs = item
                .history
                .iter()
                .rev()
                .find(|event| event.kind == TabTodoEventKind::Blocked)
                .map(|event| event.at)
                .unwrap_or(checklist.started_at);
            let reason = item
                .reason
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or(item.title.as_str())
                .to_owned();
            (
                since_secs,
                item.position,
                DeclaredWait {
                    item_id: item.id.clone(),
                    title: item.title.clone(),
                    reason,
                    since_secs,
                },
            )
        })
        .min_by_key(|(since_secs, position, _)| (*since_secs, *position))
        .map(|(_, _, wait)| wait)
}

pub fn format_long_wait_notice(
    worker_title: &str,
    tab_id: &str,
    plan_id: &str,
    task_id: &str,
    wait: &DeclaredWait,
    now: u64,
) -> String {
    let elapsed_min = now.saturating_sub(wait.since_secs) / 60;
    let since = i64::try_from(wait.since_secs)
        .ok()
        .and_then(|secs| chrono::DateTime::from_timestamp(secs, 0))
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_else(|| format!("epoch {}", wait.since_secs));
    format!(
        "[worker long wait] Tab {worker_title} ({tab_id}), plan {plan_id}, task {task_id}: waiting {elapsed_min} min (since {since}) on \"{}\" — {}. Check status with domios send --tab {tab_id}.",
        wait.title, wait.reason
    )
}

impl ServiceContext {
    /// Reads the tab's active declared wait (`Blocked` checklist item), if any.
    /// Offloads to an OS thread when called from inside a Tokio runtime thread (e.g. async tests).
    pub fn tab_todo_declared_wait_blocking(&self, tab_id: &str) -> Option<DeclaredWait> {
        let store = self.optional_todo_store()?;
        let owned = tab_id.to_owned();
        let checklist = if tokio::runtime::Handle::try_current().is_ok() {
            std::thread::spawn(move || crate::async_runtime::block_on(store.get(owned)))
                .join()
                .ok()?
                .ok()?
        } else {
            crate::async_runtime::block_on(store.get(owned)).ok()?
        }?;
        declared_wait_from_checklist(&checklist)
    }

    /// Scans active task Workers with a checklist and notifies their Orchestrator once when
    /// a declared wait (`Blocked` todo item) has lasted at least an hour.
    pub fn notify_long_declared_waits(&self) {
        self.notify_long_declared_waits_at(now_secs());
    }

    pub(crate) fn notify_long_declared_waits_at(&self, now: u64) -> usize {
        struct Candidate {
            tab_id: String,
            title: String,
            parent_tab_id: Option<String>,
            plan_id: String,
            task_id: String,
        }
        let candidates: Vec<Candidate> = {
            let mux = self.mux.read();
            mux.all_tabs()
                .filter(|tab| tab.role == Some(AgentRole::Worker) && tab.has_checklist)
                .filter_map(|tab| {
                    let binding = tab.task_binding.as_ref()?;
                    Some(Candidate {
                        tab_id: tab.id.clone(),
                        title: tab.title.clone(),
                        parent_tab_id: tab.parent_tab_id.clone(),
                        plan_id: binding.plan_id.clone()?,
                        task_id: binding.task_id.clone()?,
                    })
                })
                .collect()
        };
        if candidates.is_empty() {
            return 0;
        }
        let notified = self.ext_or_init::<LongWaitNotified>(LongWaitNotified::default);
        let mut sent = 0usize;
        for candidate in candidates {
            let Some(wait) = self.tab_todo_declared_wait_blocking(&candidate.tab_id) else {
                continue;
            };
            if now.saturating_sub(wait.since_secs) < LONG_DECLARED_WAIT_SECS {
                continue;
            }
            let key = format!(
                "{LONG_WAIT_TOPIC}:{}:{}:{}",
                candidate.tab_id, wait.item_id, wait.since_secs
            );
            if notified.keys.lock().contains(&key) {
                continue;
            }
            if !self.worker_attempt_open_unreported(
                &candidate.plan_id,
                &candidate.task_id,
                &candidate.tab_id,
            ) {
                continue;
            }
            let owner = match plan_owner_target(self, Some(&candidate.plan_id)) {
                Ok(owner) => owner,
                Err(error) => {
                    log::warn!(
                        "[declared-wait] owner routing read failed tab={}: {error}",
                        candidate.tab_id
                    );
                    continue;
                }
            };
            let Some(target) =
                parent_target(true, candidate.parent_tab_id, owner, &candidate.tab_id)
            else {
                continue;
            };
            if !notified.keys.lock().insert(key.clone()) {
                continue;
            }
            let body = format_long_wait_notice(
                &candidate.title,
                &candidate.tab_id,
                &candidate.plan_id,
                &candidate.task_id,
                &wait,
                now,
            );
            self.log_system_notice(
                "worker long wait".into(),
                Some(body.clone()),
                Some("warning"),
            );
            let result = self.gateway.submit(
                self,
                OutboundMessage {
                    target,
                    body: MessageBody::Text { body },
                    envelope: Some(MessageEnvelope::codeterm_reminder(LONG_WAIT_TOPIC)),
                    class: DeliveryClass::SystemNotice,
                    origin: MessageOrigin::System,
                    idempotency_key: Some(key.clone()),
                },
            );
            match result {
                Ok(_) => sent += 1,
                Err(error) => {
                    notified.keys.lock().remove(&key);
                    log::warn!(
                        "[declared-wait] long-wait notice delivery failed tab={}: {error:?}",
                        candidate.tab_id
                    );
                }
            }
        }
        sent
    }

    fn worker_attempt_open_unreported(&self, plan_id: &str, task_id: &str, tab_id: &str) -> bool {
        let read = self
            .plan_store
            .reminder_read_snapshot(crate::service::heartbeat_gate::scrubbed)
            .and_then(|snapshot| snapshot.admission(plan_id))
            .and_then(|read| {
                read.map(|read| read.with_worker_gate_facts(task_id))
                    .transpose()
            });
        let Ok(Some(read)) = read else {
            return false;
        };
        let Some(row) = read.tasks.iter().find(|row| row.id == task_id) else {
            return false;
        };
        if row.status != crate::plan::TaskStatus::InProgress {
            return false;
        }
        row.attempts.iter().any(|attempt| {
            !attempt.closed && attempt.executor_tab_id == tab_id && attempt.report_id.is_none()
        })
    }
}

#[cfg(test)]
mod tests;
