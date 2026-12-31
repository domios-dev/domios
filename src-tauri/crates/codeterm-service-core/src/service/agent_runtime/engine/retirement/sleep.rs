use super::*;
use crate::multiplexer::types::Tab;

pub(crate) struct SleepRecovery {
    tab: Tab,
    session: Arc<Session>,
    process: Option<Arc<Process>>,
    epoch: u64,
}

impl SleepRecovery {
    pub(crate) fn capture(svc: &ServiceContext, tab: &str) -> Option<Self> {
        let session = for_tab(tab)?;
        let context = session.context.lock().clone();
        let snapshot = svc.mux.read().get_tab(tab)?.clone();
        if snapshot.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
            || snapshot.agent_session_id != context.thread_id
            || snapshot.agent_type.as_deref() != Some(session.provider.as_str())
        {
            return None;
        }
        let process = session.process.lock().clone();
        Some(Self {
            tab: snapshot,
            session,
            process,
            epoch: context.epoch,
        })
    }

    pub(crate) fn after_error(self, svc: ServiceContext) {
        crate::async_runtime::spawn(async move {
            #[cfg(test)]
            let probe = svc.try_ext::<RecoveryDone>().cloned();
            let marked = if self.confirmed(&svc).await {
                match codeterm_plugin::js_runtime::spawn_blocking(move || self.restore(&svc)).await
                {
                    Ok(marked) => marked,
                    Err(reason) => {
                        log::debug!("[tab-sleep] recovery worker failed: {reason}");
                        false
                    }
                }
            } else {
                false
            };
            #[cfg(test)]
            if let Some(probe) = probe {
                let _ = probe.0.send(marked);
            }
            #[cfg(not(test))]
            let _ = marked;
        });
    }

    async fn confirmed(&self, svc: &ServiceContext) -> bool {
        if for_tab(&self.tab.id).is_none() {
            return matches!(
                self.session.state.lock().phase,
                RuntimePhase::Unloaded { .. }
            );
        }
        let Some(process) = self.process.clone() else {
            return false;
        };
        let mut completion = closed::retire(
            svc.clone(),
            self.tab.id.clone(),
            self.session.clone(),
            process,
        );
        loop {
            if let Some(Ok(())) = completion.borrow_and_update().as_ref() {
                return true;
            }
            if completion.changed().await.is_err() {
                return false;
            }
        }
    }

    fn restore(&self, svc: &ServiceContext) -> bool {
        if crate::crash::is_shutting_down() || self.session.context.lock().epoch != self.epoch {
            return false;
        }
        {
            let mut mux = svc.mux.write();
            let Some(tab) = mux.get_tab_mut(&self.tab.id) else {
                return false;
            };
            if !crate::service::messenger::switch_handoff::same_binding(&self.tab, tab)
                || for_tab(&tab.id).is_some()
                || tab
                    .agent_runtime_state
                    .as_ref()
                    .and_then(|state| state["epoch"].as_u64())
                    .is_some_and(|epoch| epoch != self.epoch)
                || tab.frozen
                || tab.agent_session_id.as_ref().is_none_or(|id| id.is_empty())
                || tab
                    .close_restore
                    .as_ref()
                    .is_some_and(|closed| closed.stopped)
            {
                return false;
            }
            tab.restored_from_snapshot = true;
        }
        let _ = crate::service::session_persist::persist_session_after_mutation(
            svc,
            crate::service::session_persist::SessionPersistUrgency::Prompt,
        );
        // Status publication itself can flush held agent deliveries on an Idle transition.
        if !self.session.recovery.quiet_stop() {
            svc.emit_state_changed(MuxEmitCause::TabLifecycle);
            svc.wake_user_owner_on_state_change(&self.tab.id);
            svc.wake_agent_deliveries_on_state_change(&self.tab.id);
        }
        true
    }
}

#[cfg(test)]
#[derive(Clone)]
struct RecoveryDone(std::sync::mpsc::Sender<bool>);

#[cfg(test)]
mod tests;
