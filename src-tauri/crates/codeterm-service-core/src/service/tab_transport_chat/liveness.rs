use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::Duration;

const TURN_START_DEADLINE: Duration = Duration::from_secs(60);

pub(crate) struct BoundSession {
    pub(crate) tab_id: String,
    pub(crate) provider: Arc<dyn ChatBackendProvider>,
    pub(crate) binding_nonce: String,
    pub(super) usage_cursor: Mutex<super::usage::UsageCursor>,
    pub(super) inbound: super::inbound::InboundControl,
    pub(super) poll_gate: Mutex<()>,
    state: Mutex<Health>,
    sends: AtomicUsize,
    compacting: AtomicBool,
    retiring: AtomicBool,
}

/// One send between its preflight and its write; a session never closes under it.
pub(crate) struct SendSlot<'a>(&'a BoundSession);

impl Drop for SendSlot<'_> {
    fn drop(&mut self) {
        self.0.sends.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Prevents overlapping manual compactions on one chatBackend session.
pub(crate) struct CompactSlot<'a>(&'a BoundSession);

impl Drop for CompactSlot<'_> {
    fn drop(&mut self) {
        self.0.compacting.store(false, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct Health {
    failure: Option<String>,
    turn_start: Option<mpsc::Sender<()>>,
    assistant_ids: std::collections::HashSet<String>,
}

impl BoundSession {
    pub(super) fn new(
        tab_id: String,
        provider: Arc<dyn ChatBackendProvider>,
        binding_nonce: String,
    ) -> Self {
        Self {
            tab_id,
            provider,
            binding_nonce,
            usage_cursor: Mutex::new(Default::default()),
            inbound: Default::default(),
            poll_gate: Mutex::new(()),
            state: Mutex::new(Health::default()),
            sends: AtomicUsize::new(0),
            compacting: AtomicBool::new(false),
            retiring: AtomicBool::new(false),
        }
    }

    /// Admits a send unless a reopen is retiring this session; the refusal is pre-write.
    pub(crate) fn enter_send(&self) -> Result<SendSlot<'_>, String> {
        self.sends.fetch_add(1, Ordering::SeqCst);
        let slot = SendSlot(self);
        if self.retiring.load(Ordering::SeqCst) {
            return Err("tab_busy_refused: chat_backend_reopening: the session is moving to a reopened backend; message was not sent".into());
        }
        Ok(slot)
    }

    pub(crate) fn enter_compact(&self) -> Result<CompactSlot<'_>, String> {
        if self
            .compacting
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("Context compaction is already in progress".into());
        }
        Ok(CompactSlot(self))
    }

    /// Stops new sends; false (and nothing retired) while a send is between preflight and write.
    pub(super) fn begin_retire(&self) -> bool {
        self.retiring.store(true, Ordering::SeqCst);
        if self.sends.load(Ordering::SeqCst) == 0 {
            return true;
        }
        self.abort_retire();
        false
    }

    pub(super) fn abort_retire(&self) {
        self.retiring.store(false, Ordering::SeqCst);
    }

    pub(super) fn retiring(&self) -> bool {
        self.retiring.load(Ordering::SeqCst)
    }

    pub(crate) fn current(&self) -> Result<(), String> {
        if let Some(reason) = &self.state.lock().failure {
            return Err(reason.clone());
        }
        Ok(())
    }

    pub(super) fn preflight(&self, session: &str) -> Result<bool, String> {
        self.current()?;
        let snapshot = self
            .provider
            .poll(session, None)
            .map_err(|error| error.to_string())?;
        let mut state = self.state.lock();
        if state.turn_start.is_none() {
            state.assistant_ids = snapshot
                .messages
                .into_iter()
                .filter(|message| message.kind == "assistant")
                .map(|message| message.id)
                .collect();
        }
        Ok(snapshot.done != Some(false))
    }

    fn arm(&self) -> Option<mpsc::Receiver<()>> {
        let mut state = self.state.lock();
        if state.failure.is_some() || state.turn_start.is_some() {
            return None;
        }
        let (sender, receiver) = mpsc::channel();
        state.turn_start = Some(sender);
        Some(receiver)
    }

    pub(super) fn observe(&self, delta: &StructuredChat) {
        let mut state = self.state.lock();
        let new_assistant = delta.messages.iter().any(|message| {
            message.kind == "assistant" && !state.assistant_ids.contains(&message.id)
        });
        if delta.done == Some(false) || new_assistant {
            if let Some(sender) = state.turn_start.take() {
                let _ = sender.send(());
            }
        }
    }

    pub(super) fn fail(&self, reason: &str) -> bool {
        let mut state = self.state.lock();
        if state.failure.is_some() {
            return false;
        }
        state.failure = Some(reason.into());
        state.turn_start.take();
        true
    }

    pub(super) fn cancel(&self) {
        self.state.lock().turn_start.take();
    }
}

impl ServiceContext {
    pub(crate) fn chatbackend_bound_session(
        &self,
        plugin: &str,
        session: &str,
    ) -> Result<Arc<BoundSession>, String> {
        self.ext::<Arc<TabReopenGuards>>().sessions.lock().get(&(plugin.into(), session.into())).cloned()
            .ok_or_else(|| "tab_busy_refused: chat_backend_unavailable: no live session binding; restart the tab".into())
    }

    pub(crate) fn chatbackend_liveness_failure(
        &self,
        plugin: &str,
        session: &str,
        bound: &BoundSession,
        reason: &str,
    ) {
        if super::is_admission_busy(reason) {
            return;
        }
        let mut mux = self.mux.write();
        let Some(tab) = mux.get_tab_mut(&bound.tab_id) else {
            return;
        };
        if tab.session_binding_nonce.as_deref() != Some(bound.binding_nonce.as_str())
            || !matches!(&tab.backing, crate::multiplexer::types::TabBacking::ChatBackend { plugin_id, session_id } if plugin_id == plugin && session_id == session)
        {
            return;
        }
        if !bound.fail(reason) {
            return;
        }
        let message = format!("Chat backend for tab {} is unavailable: {reason}. Accepted input will not be replayed.", bound.tab_id);
        tab.boot_stage = Some(codeterm_types::pty::BootStage::SpawnFailed);
        tab.boot_failure_reason = Some(message.clone());
        let mut live = codeterm_types::pty::AgentLiveState::from(codeterm_types::pty::TabVerdict {
            state: codeterm_types::pty::TimelineState::Question,
            subtype: Some(codeterm_types::pty::QuestionSubtype::Error),
        });
        live.status_line = Some(message);
        tab.agent_state = Some(live);
        let nonce = tab.session_binding_nonce.clone();
        drop(mux);
        self.emit_state_changed(super::super::MuxEmitCause::TabLifecycle);
        if let Some(nonce) = nonce {
            if super::super::agent_runtime::requested_for_tab(self, &bound.tab_id) {
                self.recover_dead_chatbackend(&bound.tab_id, &nonce, 0, reason);
            } else {
                self.chatbackend_incident(&bound.tab_id, reason);
            }
        }
    }

    pub(crate) fn arm_chatbackend_turn_deadline(&self, bound: &Arc<BoundSession>) {
        let Some(receiver) = bound.arm() else {
            return;
        };
        let Some(nonce) = self
            .mux
            .read()
            .get_tab(&bound.tab_id)
            .and_then(|tab| tab.session_binding_nonce.clone())
        else {
            bound.cancel();
            return;
        };
        let svc = self.clone();
        let bound = bound.clone();
        std::thread::spawn(move || {
            if receiver.recv_timeout(TURN_START_DEADLINE) == Err(mpsc::RecvTimeoutError::Timeout) {
                bound.cancel();
                svc.chatbackend_turn_start_incident(&bound.tab_id, &nonce, 0);
            }
        });
    }
}

#[cfg(test)]
mod tests;
