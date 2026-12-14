//! Moves live chatBackend sessions onto a re-registered plugin VM, and restarts one in place.
//! Both close the old session and reopen through the restore path, so history and config carry over.

use super::liveness::BoundSession;
use super::*;
use crate::multiplexer::types::TabBacking;
use codeterm_types::pty::{QuestionSubtype, TabVerdict, TimelineState};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Rebind {
    /// A turn was running at reload; the session reopens once that turn ends.
    Pending,
    Running,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RebindMode {
    /// Plugin reload: moves only a session bound to a replaced backend; a running turn defers it.
    Reload,
    /// Explicit restart: always reopens; a running turn refuses unless forced.
    Restart { force: bool },
}

#[derive(Debug, PartialEq, Eq)]
pub enum ChatBackendRebind {
    Reopened(String),
    /// Already bound to the registered backend.
    Current,
    /// Busy; reopens when its turn ends or before its next send.
    Deferred,
    /// Another reopen of this tab is running and rechecks the backend when it ends.
    InProgress,
    /// No in-process chatBackend session to move.
    NotLive,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ChatBackendReopenError {
    /// Nothing changed; no input was written.
    Refused(String),
    /// The old session closed but the reopen failed; the next send retries the reopen.
    Failed(String),
}

fn same_provider(a: &Arc<dyn ChatBackendProvider>, b: &Arc<dyn ChatBackendProvider>) -> bool {
    std::ptr::addr_eq(Arc::as_ptr(a), Arc::as_ptr(b))
}

/// The adapter a poll loop was started for; a reopen that reuses the session id still ends that loop.
pub struct PollLoopBinding(Option<Weak<BoundSession>>);

impl ServiceContext {
    pub(crate) fn chatbackend_poll_loop_binding(
        &self,
        plugin: &str,
        session: &str,
    ) -> PollLoopBinding {
        let bound = self.chatbackend_bound_session(plugin, session).ok();
        PollLoopBinding(bound.as_ref().map(Arc::downgrade))
    }

    pub(crate) fn chatbackend_poll_loop_current(
        &self,
        tab_id: &str,
        plugin: &str,
        session: &str,
        binding: &PollLoopBinding,
    ) -> bool {
        self.tab_chat_backing(tab_id).as_ref() == Some(&(plugin.to_owned(), session.to_owned()))
            && binding.0.as_ref().is_none_or(|started| {
                self.chatbackend_bound_session(plugin, session)
                    .is_ok_and(|current| std::ptr::eq(Arc::as_ptr(&current), started.as_ptr()))
            })
    }

    /// Runs off the plugin watcher thread, because each reopen calls into the plugin VM.
    pub fn reopen_reloaded_chatbackend_tabs(&self, plugin_id: &str) {
        let svc = self.clone();
        let plugin = plugin_id.to_owned();
        if let Err(error) = std::thread::Builder::new()
            .name(format!("chatbackend-reload-{plugin_id}"))
            .spawn(move || {
                svc.reopen_reloaded_chatbackend_tabs_now(&plugin);
            })
        {
            log::warn!("[chatbackend] reload of {plugin_id} could not reopen its tabs: {error}");
        }
    }

    pub fn reopen_reloaded_chatbackend_tabs_now(
        &self,
        plugin_id: &str,
    ) -> Vec<(String, Result<ChatBackendRebind, ChatBackendReopenError>)> {
        let tabs: Vec<String> = self
            .mux
            .read()
            .snapshot()
            .tabs
            .values()
            .filter(|tab| {
                matches!(&tab.backing, TabBacking::ChatBackend { plugin_id: plugin, .. } if plugin == plugin_id)
            })
            .map(|tab| tab.id.clone())
            .collect();
        tabs.into_iter()
            .map(|tab_id| {
                let result = self.reload_rebind(&tab_id);
                (tab_id, result)
            })
            .collect()
    }

    /// Restarts a chatBackend tab in place on the registered backend, keeping its history.
    pub fn chatbackend_restart_session(
        &self,
        tab_id: &str,
        force: bool,
    ) -> Result<String, ChatBackendReopenError> {
        let session = match self.rebind_chatbackend_tab(tab_id, RebindMode::Restart { force })? {
            ChatBackendRebind::Reopened(session) => session,
            _ => {
                return Err(ChatBackendReopenError::Refused(
                    "tab has no chat backend session to restart".into(),
                ))
            }
        };
        let mut mux = self.mux.write();
        if let Some(tab) = mux.get_tab_mut(tab_id) {
            tab.boot_failure_reason = None;
            if tab
                .agent_state
                .as_ref()
                .is_some_and(|live| live.subtype == Some(QuestionSubtype::Error))
            {
                tab.agent_state = Some(
                    TabVerdict {
                        state: TimelineState::Idle,
                        subtype: None,
                    }
                    .into(),
                );
            }
        }
        Ok(session)
    }

    pub(super) fn resume_pending_rebind(&self, tab_id: &str) {
        if !self.take_pending_rebind(tab_id) {
            return;
        }
        let svc = self.clone();
        let tab_id = tab_id.to_owned();
        std::thread::spawn(move || {
            let _ = svc.reload_rebind(&tab_id);
        });
    }

    /// A send to a tab still waiting on a reload goes to the reloaded backend when it can.
    pub(super) fn rebind_pending_before_send(&self, tab_id: &str) {
        if self.take_pending_rebind(tab_id) {
            let _ = self.reload_rebind(tab_id);
        }
    }

    fn take_pending_rebind(&self, tab_id: &str) -> bool {
        let guards = self.ext::<Arc<TabReopenGuards>>();
        let mut rebinds = guards.rebinds.lock();
        if rebinds.get(tab_id) != Some(&Rebind::Pending) {
            return false;
        }
        rebinds.remove(tab_id);
        true
    }

    #[cfg(test)]
    pub(crate) fn chatbackend_rebind_pending(&self, tab_id: &str) -> bool {
        self.ext::<Arc<TabReopenGuards>>()
            .rebinds
            .lock()
            .get(tab_id)
            == Some(&Rebind::Pending)
    }

    fn reload_rebind(&self, tab_id: &str) -> Result<ChatBackendRebind, ChatBackendReopenError> {
        let mut result = self.rebind_chatbackend_tab(tab_id, RebindMode::Reload);
        // A registration landing during the reopen may leave the new session on a replaced VM.
        for _ in 0..2 {
            if !matches!(result, Ok(ChatBackendRebind::Reopened(_))) {
                break;
            }
            match self.rebind_chatbackend_tab(tab_id, RebindMode::Reload) {
                Ok(ChatBackendRebind::Current) => break,
                next => result = next,
            }
        }
        match &result {
            Ok(ChatBackendRebind::Reopened(session)) => {
                log::info!(
                    "[chatbackend] tab {tab_id} reopened on its reloaded backend as {session}"
                );
            }
            Ok(ChatBackendRebind::Deferred) => {
                log::info!(
                    "[chatbackend] tab {tab_id} reopens on its reloaded backend after its turn"
                );
            }
            Err(error) => {
                log::warn!("[chatbackend] tab {tab_id} could not reopen on its reloaded backend: {error:?}");
            }
            Ok(_) => {}
        }
        result
    }

    pub fn rebind_chatbackend_tab(
        &self,
        tab_id: &str,
        mode: RebindMode,
    ) -> Result<ChatBackendRebind, ChatBackendReopenError> {
        let guards = self.ext::<Arc<TabReopenGuards>>().clone();
        let previous = {
            let mut rebinds = guards.rebinds.lock();
            let previous = rebinds.get(tab_id).copied();
            if previous == Some(Rebind::Running) {
                return match mode {
                    RebindMode::Reload => Ok(ChatBackendRebind::InProgress),
                    RebindMode::Restart { .. } => Err(ChatBackendReopenError::Refused(
                        "a chat backend reopen is already running for this tab".into(),
                    )),
                };
            }
            rebinds.insert(tab_id.into(), Rebind::Running);
            previous
        };
        let result = self.rebind_claimed(tab_id, mode);
        let mut rebinds = guards.rebinds.lock();
        match (&result, previous) {
            (Ok(ChatBackendRebind::Deferred), _)
            | (Err(ChatBackendReopenError::Refused(_)), Some(Rebind::Pending)) => {
                rebinds.insert(tab_id.into(), Rebind::Pending);
            }
            _ => {
                rebinds.remove(tab_id);
            }
        }
        result
    }

    fn rebind_claimed(
        &self,
        tab_id: &str,
        mode: RebindMode,
    ) -> Result<ChatBackendRebind, ChatBackendReopenError> {
        use ChatBackendReopenError::Refused;
        let restart = matches!(mode, RebindMode::Restart { .. });
        let Some((plugin_id, session_id, nonce)) = self.rebind_target(tab_id, restart) else {
            return Ok(ChatBackendRebind::NotLive);
        };
        let current = self.chatbackend_provider(&plugin_id).map_err(Refused)?;
        let Some(bound) = self.live_binding(tab_id, &plugin_id, &session_id, nonce.as_deref())
        else {
            // A restored or failed tab has no adapter to close; restart reopens it directly.
            if !restart || !self.mark_for_reopen(tab_id, &plugin_id, &session_id, nonce.as_deref())
            {
                return Ok(ChatBackendRebind::NotLive);
            }
            return self.reopen_marked(tab_id);
        };
        if mode == RebindMode::Reload && same_provider(&bound.provider, &current) {
            return Ok(ChatBackendRebind::Current);
        }
        let busy = |reason: &str| match mode {
            RebindMode::Reload => Ok(ChatBackendRebind::Deferred),
            RebindMode::Restart { .. } => Err(Refused(format!("tab_busy_refused: {reason}"))),
        };
        if !bound.begin_retire() {
            return busy("a message is being written to this tab; retry the restart");
        }
        // A failed probe means the old session is already gone, so reopening it is the remedy;
        // a refused probe says nothing about the turn, which may still be running.
        if mode != (RebindMode::Restart { force: true }) {
            let reason = match bound.preflight(&session_id) {
                Ok(false) => Some("chat_backend_turn_active: the agent is working; wait for its turn to end or restart with --force"),
                Err(error) if super::is_admission_busy(&error) => Some("chat_backend_admission_busy: the plugin refused the turn probe; retry the restart"),
                Ok(true) | Err(_) => None,
            };
            if let Some(reason) = reason {
                bound.abort_retire();
                return busy(reason);
            }
        }
        if !self.mark_for_reopen(tab_id, &plugin_id, &session_id, nonce.as_deref()) {
            bound.abort_retire();
            return Ok(ChatBackendRebind::NotLive);
        }
        self.retire_bound_session(tab_id, &plugin_id, &session_id, &bound);
        if mode == RebindMode::Reload
            && crate::service::agent_runtime::engine::person_stopped(tab_id)
        {
            return Ok(ChatBackendRebind::NotLive);
        }
        self.reopen_marked(tab_id)
    }

    fn rebind_target(
        &self,
        tab_id: &str,
        restart: bool,
    ) -> Option<(String, String, Option<String>)> {
        if crate::service::agent_runtime::requested_for_tab(self, tab_id) {
            return None;
        }
        let mux = self.mux.read();
        let tab = mux.get_tab(tab_id).filter(|tab| restart || !tab.frozen)?;
        let TabBacking::ChatBackend {
            plugin_id,
            session_id,
        } = &tab.backing
        else {
            return None;
        };
        Some((
            plugin_id.clone(),
            session_id.clone(),
            tab.session_binding_nonce.clone(),
        ))
    }

    fn live_binding(
        &self,
        tab_id: &str,
        plugin_id: &str,
        session_id: &str,
        nonce: Option<&str>,
    ) -> Option<Arc<BoundSession>> {
        self.chatbackend_bound_session(plugin_id, session_id)
            .ok()
            .filter(|bound| bound.tab_id == tab_id && Some(bound.binding_nonce.as_str()) == nonce)
    }

    /// Routes the next reopen through the restore path, unless the binding changed meanwhile.
    fn mark_for_reopen(
        &self,
        tab_id: &str,
        plugin_id: &str,
        session_id: &str,
        nonce: Option<&str>,
    ) -> bool {
        let mut mux = self.mux.write();
        let Some(tab) = mux.get_tab_mut(tab_id) else {
            return false;
        };
        let unchanged = tab.session_binding_nonce.as_deref() == nonce
            && matches!(&tab.backing, TabBacking::ChatBackend { plugin_id: plugin, session_id: session }
                if plugin == plugin_id && session == session_id);
        if unchanged {
            tab.restored_from_snapshot = true;
        }
        unchanged
    }

    /// Failing the adapter first keeps the old poll loop's last error from raising an incident.
    fn retire_bound_session(
        &self,
        tab_id: &str,
        plugin_id: &str,
        session_id: &str,
        bound: &BoundSession,
    ) {
        bound.fail("chat backend session is reopening");
        if let Err(error) = self.chatbackend_close(plugin_id, session_id) {
            log::warn!("[chatbackend] tab {tab_id} closing its replaced session failed: {error}");
        }
    }

    fn reopen_marked(&self, tab_id: &str) -> Result<ChatBackendRebind, ChatBackendReopenError> {
        match self.chatbackend_reopen_if_restored(tab_id) {
            Ok(Some(session)) => Ok(ChatBackendRebind::Reopened(session)),
            Ok(None) => Ok(ChatBackendRebind::NotLive),
            Err(error) => Err(ChatBackendReopenError::Failed(error)),
        }
    }
}

#[cfg(test)]
mod tests;
