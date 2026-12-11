//! Same-session restart of a dead runtime, and the bounded loop that heals always-on Tabs.

use super::*;
use crate::service::agent_runtime::{engine, liveness::ATTEMPT_LIMIT, model::RuntimePhase};
use crate::service::MuxEmitCause;

pub(super) struct Interruption {
    pub(super) tab_id: String,
    pub(super) session: String,
    pub(super) nonce: String,
    pub(super) epoch: u64,
    pub(super) reason: String,
    pub(super) binding: Option<(String, String, String)>,
    pub(super) interrupted: bool,
}

impl ServiceContext {
    pub(crate) fn auto_restart_attempt(&self, tab_id: &str) -> Option<serde_json::Value> {
        let guards = self.try_ext::<Arc<TabReopenGuards>>()?;
        let attempt = guards.recoveries.lock().get(tab_id)?.auto_attempt?;
        Some(serde_json::json!({"attempt": attempt, "limit": ATTEMPT_LIMIT}))
    }

    fn set_auto_restart(&self, tab_id: &str, attempt: Option<usize>) {
        self.ext::<Arc<TabReopenGuards>>()
            .recoveries
            .lock()
            .entry(tab_id.into())
            .or_default()
            .auto_attempt = attempt;
        if let Some(runtime) = engine::for_tab(tab_id) {
            engine::publish(self, tab_id, &runtime);
        }
        let marker = self.auto_restart_attempt(tab_id);
        if let Some(state) = self
            .mux
            .write()
            .get_tab_mut(tab_id)
            .and_then(|tab| tab.agent_runtime_state.as_mut())
            .and_then(serde_json::Value::as_object_mut)
        {
            match marker {
                Some(marker) => state.insert("autoRestart".into(), marker),
                None => state.remove("autoRestart"),
            };
        }
        self.emit_state_changed(MuxEmitCause::RuntimeSignal);
    }

    /// False once someone else brought the runtime back, replaced the session, or Domios is quitting.
    fn still_needs_restart(&self, lost: &Interruption) -> bool {
        !crate::crash::shutdown::is_shutting_down()
            && self
                .mux
                .read()
                .get_tab(&lost.tab_id)
                .is_some_and(|tab| tab.agent_session_id.as_deref() == Some(lost.session.as_str()))
            && !engine::for_tab(&lost.tab_id)
                .is_some_and(|runtime| matches!(runtime.state.lock().phase, RuntimePhase::Ready))
    }

    pub(super) fn self_heal(&self, lost: &Interruption) {
        let mut last = String::from("The restart budget is spent");
        loop {
            let claimed = self
                .ext::<Arc<TabReopenGuards>>()
                .recoveries
                .lock()
                .entry(lost.tab_id.clone())
                .or_default()
                .budget
                .claim(Instant::now());
            let Some(attempt) = claimed else {
                break;
            };
            self.set_auto_restart(&lost.tab_id, Some(attempt.number));
            // Owner-required bounded backoff on this dedicated thread; it never proves readiness.
            if !attempt.delay.is_zero() {
                std::thread::sleep(attempt.delay);
            }
            if !self.still_needs_restart(lost) {
                self.set_auto_restart(&lost.tab_id, None);
                return;
            }
            match self.restart_same_session(lost) {
                Ok(()) => {
                    self.set_auto_restart(&lost.tab_id, None);
                    return;
                }
                Err(error) => {
                    log::warn!(
                        "[agent-runtime] tab={} automatic restart {}/{ATTEMPT_LIMIT} failed: {error}",
                        lost.tab_id,
                        attempt.number
                    );
                    last = error;
                }
            }
        }
        self.set_auto_restart(&lost.tab_id, None);
        self.report_unrecovered(
            lost,
            &format!("Automatic restart gave up after {ATTEMPT_LIMIT} attempts. {last}"),
        );
    }

    pub(super) fn report_unrecovered(&self, lost: &Interruption, failure: &str) {
        if let Some(runtime) = engine::for_tab(&lost.tab_id) {
            let context = runtime.context.lock().clone();
            if let Some(recovery) = self
                .ext::<Arc<TabReopenGuards>>()
                .recoveries
                .lock()
                .get_mut(&lost.tab_id)
            {
                recovery.incident_epoch =
                    Some(format!("{}:{}", context.binding_nonce, context.epoch));
            }
        }
        self.chatbackend_incident(&lost.tab_id, &format!("{}. {failure}", lost.reason));
    }

    /// Restarts into the saved session. No message is replayed.
    pub(super) fn restart_same_session(&self, lost: &Interruption) -> Result<(), String> {
        let Interruption {
            tab_id,
            session: expected,
            nonce,
            epoch,
            reason,
            binding,
            interrupted,
        } = lost;
        if let Some(forced) = crate::service::recovery_fault::take(tab_id) {
            return Err(format!("Automatic restart failed: {forced}"));
        }
        match self.lifecycle_port().agent_restart(tab_id, false, 0) {
            Ok(result)
                if result.agent_ready
                    && result.session_action() == "resumed"
                    && result.session_id.as_deref() == Some(expected) => {}
            Ok(_) => {
                return Err("Automatic restart did not confirm the same resumed session".into())
            }
            Err(error) => return Err(format!("Automatic restart failed: {error:?}")),
        }
        if let Some(tab) = self.mux.write().get_tab_mut(tab_id).filter(|tab| {
            tab.agent_session_id.as_deref() == Some(expected)
                && tab
                    .agent_runtime_state
                    .as_ref()
                    .is_some_and(|state| state["state"] == "loaded")
                && tab
                    .agent_state
                    .as_ref()
                    .is_some_and(|state| state.status_line.as_deref() == Some(reason))
        }) {
            tab.agent_state = Some(codeterm_types::pty::AgentLiveState::from(
                codeterm_types::pty::TabVerdict {
                    state: codeterm_types::pty::TimelineState::Idle,
                    subtype: None,
                },
            ));
        }
        if let Some(runtime) = engine::for_tab(tab_id) {
            engine::publish(self, tab_id, &runtime);
        }
        if let Some((plan, task, attempt)) = binding {
            let new_nonce = self
                .mux
                .read()
                .get_tab(tab_id)
                .and_then(|tab| tab.session_binding_nonce.clone())
                .unwrap_or_default();
            if let Err(error) = self.plan_store.record_runtime_recovery(
                plan,
                task,
                attempt,
                tab_id,
                expected,
                &new_nonce,
                nonce,
                *epoch,
                chrono::Utc::now().timestamp_millis().max(0) as u64,
            ) {
                self.chatbackend_incident(
                    tab_id,
                    &format!("Runtime resumed, but recovery receipt failed: {error}"),
                );
                return Ok(());
            }
        }
        self.emit_state_changed(MuxEmitCause::RuntimeSignal);
        if *interrupted {
            self.continue_recovered_runtime(tab_id, expected, &format!("{nonce}:{epoch}"));
        }
        Ok(())
    }
}
