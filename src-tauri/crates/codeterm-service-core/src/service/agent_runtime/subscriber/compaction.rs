use super::{engine, RuntimeFailure, ServiceContext, Session};
use crate::service::MuxEmitCause;
use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeOperation, RuntimeResult};
use serde_json::Value;
use std::{collections::HashSet, sync::Arc};

#[derive(Default)]
pub(crate) struct CompactionState {
    epoch: Option<u64>,
    completed: HashSet<String>,
    failed: bool,
    restoring: usize,
    requests: HashSet<String>,
    request_epoch: Option<u64>,
    last_request_typed: Option<(u64, bool)>,
    compacting_epoch: Option<u64>,
    pub(in crate::service::agent_runtime) idle: super::super::idle_compaction::IdleState,
}

impl CompactionState {
    pub(crate) fn claim_request(&mut self, epoch: u64, id: &str) -> Result<(), String> {
        if self.request_epoch != Some(epoch) {
            self.request_epoch = Some(epoch);
            self.requests.clear();
        }
        if self.requests.contains(id) {
            return Err(
                "Compaction already requested; do not replay uncertain acknowledgements".into(),
            );
        }
        if self.requests.len() >= 128 {
            return Err("Compaction request capacity reached for this runtime epoch".into());
        }
        self.requests.insert(id.into());
        Ok(())
    }
    pub(crate) fn note_request_typed(&mut self, epoch: u64, typed: bool) {
        self.last_request_typed = Some((epoch, typed));
    }
    pub(crate) fn is_untyped_request(&self, epoch: u64) -> bool {
        self.last_request_typed == Some((epoch, false))
    }
    pub(crate) fn observed(&self, epoch: u64) -> bool {
        self.epoch == Some(epoch) && !self.completed.is_empty()
    }
    fn claim(&mut self, epoch: u64, item: &str) -> bool {
        if self.epoch != Some(epoch) {
            self.epoch = Some(epoch);
            self.completed.clear();
            self.failed = false;
            self.restoring = 0;
        }
        let claimed = self.completed.insert(item.into());
        if claimed {
            self.restoring += 1;
        }
        claimed
    }

    pub(crate) fn held(&self, epoch: u64) -> bool {
        self.epoch == Some(epoch) && (self.failed || self.restoring > 0)
    }

    pub(crate) fn begin_compacting(&mut self, epoch: u64) {
        self.compacting_epoch = Some(epoch);
    }

    pub(crate) fn end_compacting(&mut self, epoch: u64) -> bool {
        if self.compacting_epoch == Some(epoch) {
            self.compacting_epoch = None;
            true
        } else {
            false
        }
    }

    pub(crate) fn clear_compacting(&mut self) -> bool {
        self.compacting_epoch.take().is_some()
    }

    pub(crate) fn is_compacting(&self, epoch: u64) -> bool {
        self.compacting_epoch == Some(epoch)
    }

    pub(crate) fn busy(&self, epoch: u64) -> bool {
        self.is_compacting(epoch) || self.held(epoch)
    }

    fn finish(&mut self, epoch: u64, failed: bool) {
        if self.epoch == Some(epoch) {
            self.failed = failed;
            self.restoring = self.restoring.saturating_sub(1);
        }
    }
}

fn should_restore(
    expected: &RuntimeContext,
    current: &RuntimeContext,
    binding_valid: bool,
    has_content: bool,
) -> bool {
    has_content
        && binding_valid
        && expected.epoch == current.epoch
        && expected.tab_id == current.tab_id
        && expected.binding_nonce == current.binding_nonce
        && expected.thread_id.is_some()
        && expected.thread_id == current.thread_id
}

pub(super) fn on_completed(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    thread: &str,
    item: &str,
) {
    let ended = session.compaction.lock().end_compacting(epoch);
    if ended {
        session.control_changes.send_replace(());
    }
    let restore_task = schedule(svc, session, epoch, thread, item);
    if ended && restore_task.is_none() {
        let tab = session.context.lock().tab_id.clone();
        svc.wake_user_owner_on_state_change(&tab);
    }
}

pub(super) fn schedule(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    thread: &str,
    item: &str,
) -> Option<crate::async_runtime::JoinHandle<()>> {
    let expected = session.context.lock().clone();
    let restoration = RuntimeOperation::Control {
        thread_id: expected.thread_id.clone(),
        action: "restoreContext".into(),
        value: Value::Null,
    };
    let supports_restoration = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| {
            super::super::model::permits(&capability, &restoration, "thread/inject_items")
        });
    if !supports_restoration {
        return None;
    }
    if expected.epoch != epoch
        || expected.thread_id.as_deref() != Some(thread)
        || !session.compaction.lock().claim(epoch, item)
    {
        return None;
    }
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            let result = restore(&owner, &session, &expected).await;
            let current = session.context.lock().clone();
            if !should_restore(
                &expected,
                &current,
                engine::validate_binding(&owner, &session).is_ok(),
                true,
            ) {
                return;
            }
            session.compaction.lock().finish(epoch, result.is_err());
            if let Err(reason) = result {
                session.state.lock().degrade(epoch, &reason);
                engine::publish_degraded(&owner, &expected.tab_id, &session);
                owner.emit_state_changed(MuxEmitCause::RuntimeSignal);
                log::debug!(
                    "[agent-runtime] tab={} context restore failed: {reason}; sends held",
                    expected.tab_id
                );
            } else {
                owner.wake_user_owner_on_state_change(&expected.tab_id);
            }
        });
    Some(crate::async_runtime::spawn(task))
}

async fn restore(
    svc: &ServiceContext,
    session: &Arc<Session>,
    expected: &RuntimeContext,
) -> Result<(), RuntimeFailure> {
    let _permit = tokio::time::timeout(std::time::Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| RuntimeFailure::Deadline)?
        .map_err(|_| RuntimeFailure::Superseded)?;
    let current = session.context.lock().clone();
    if !should_restore(
        expected,
        &current,
        engine::validate_binding(svc, session).is_ok(),
        true,
    ) {
        return Err(RuntimeFailure::Superseded);
    }
    let value = {
        let mux = svc.mux.read();
        let tab = mux
            .get_tab(&expected.tab_id)
            .ok_or(RuntimeFailure::Superseded)?;
        crate::service::agent_runtime::owned_context::restore_value(
            tab.agent_runtime_config.as_ref().unwrap_or(&Value::Null),
            expected
                .thread_id
                .as_deref()
                .ok_or(RuntimeFailure::Superseded)?,
        )
    };
    let has_content = value["instructions"]
        .as_str()
        .is_some_and(|text| !text.is_empty())
        || value["additionalContext"]
            .as_array()
            .is_some_and(|entries| !entries.is_empty());
    if !should_restore(expected, &current, true, has_content) {
        return Ok(());
    }
    let result = async {
        let process = session
            .process
            .lock()
            .clone()
            .ok_or(RuntimeFailure::PipeEof)?;
        match engine::run(
            svc,
            &session.provider,
            session,
            &process,
            RuntimeOperation::Control {
                thread_id: expected.thread_id.clone(),
                action: "restoreContext".into(),
                value,
            },
        )
        .await?
        {
            RuntimeResult::Done => Ok(()),
            _ => Err(RuntimeFailure::HookFailed(
                "Context restoration returned an invalid result".into(),
            )),
        }
    }
    .await;
    result
}

#[cfg(test)]
#[path = "compaction_tests.rs"]
mod tests;
