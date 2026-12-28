//! Runtime session-model evidence: provider detection, refresh scheduling, and
//! the current-session guard every runtime write passes through.

use super::ServiceContext;
use crate::service::MuxEmitCause;

mod runtime_update;

impl ServiceContext {
    pub(crate) fn record_runtime_controls(
        &self,
        provider: &str,
        context: &codeterm_plugin::agent_runtime::RuntimeContext,
        settings: &codeterm_plugin::agent_runtime::RuntimeSettings,
    ) {
        let Some(thread) = context.thread_id.as_deref() else {
            return;
        };
        let mut mux = self.mux.write();
        let Some(tab) = mux.get_tab_mut(&context.tab_id) else {
            return;
        };
        if !runtime_model_update_matches_binding(
            tab,
            provider,
            thread,
            Some(&context.binding_nonce),
        ) {
            return;
        }
        let mut settings = settings.clone();
        if context.settings.modes.is_some() {
            settings.mode = None;
        }
        let persisted_choice = apply_runtime_controls(tab, thread, &settings);
        let profile = tab
            .agent_runtime_config
            .as_ref()
            .and_then(|config| config.get("launchProfile"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        drop(mux);
        if persisted_choice {
            if let Err(error) = super::session_persist::persist_session_after_mutation(
                self,
                super::session_persist::SessionPersistUrgency::Prompt,
            ) {
                log::warn!(
                    "[session-model] failed to persist chosen runtime controls tab={}: {error}",
                    context.tab_id
                );
            }
        }
        if let Some(profile) = profile {
            super::agent_runtime::profile_options::record(self, provider, &profile, &settings);
        }
    }

    pub(crate) fn start_focused_tab_model_poller(&self) {
        let svc = self.clone();
        std::thread::spawn(move || {
            let step = if cfg!(debug_assertions) {
                std::time::Duration::from_secs(3)
            } else {
                std::time::Duration::from_secs(15)
            };
            loop {
                std::thread::sleep(step);
                let target = {
                    let mux = svc.mux.read();
                    let focused = mux.snapshot().focused_tab_id;
                    focused.and_then(|id| {
                        mux.get_tab(&id)
                            .and_then(|p| p.agent_type.clone())
                            .map(|t| (id, t))
                    })
                };
                if let Some((pid, at)) = target {
                    svc.refresh_session_model_once(&pid, &at);
                }
            }
        });
    }

    /// Bam-refresh model on the newly focused tab so the badge updates the
    /// instant the user switches tabs, instead of waiting up to one tick.
    pub fn refresh_focused_tab_model(&self) {
        let target: Option<(String, String)> = {
            let mux = self.mux.read();
            mux.snapshot().focused_tab_id.and_then(|id| {
                mux.get_tab(&id)
                    .and_then(|p| p.agent_type.clone())
                    .map(|t| (id, t))
            })
        };
        if let Some((pid, at)) = target {
            self.refresh_session_model_once(&pid, &at);
        }
    }

    pub(crate) fn schedule_focused_tab_model_refresh(&self) {
        let svc = self.clone();
        std::thread::spawn(move || {
            svc.refresh_focused_tab_model();
        });
    }

    pub(crate) fn refresh_session_model_for_current_tab(&self, tab_id: &str) {
        let binding = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .and_then(|tab| Some((tab.agent_type.clone()?, tab.cwd.clone()?)))
        };
        let Some((agent_id, cwd)) = binding else {
            return;
        };
        self.refresh_session_model(tab_id, &agent_id, &cwd, false);
    }

    /// A model this binding already confirmed, such as one its launch reported, stays authoritative.
    pub(crate) fn refresh_unconfirmed_session_model(&self, tab_id: &str, session_id: &str) {
        let confirmed = self
            .mux
            .read()
            .get_tab(tab_id)
            .is_some_and(|tab| has_current_session_model(tab, session_id));
        if !confirmed {
            self.refresh_session_model_for_current_tab(tab_id);
        }
    }

    pub(crate) fn schedule_session_model_refresh_for_current_tab(&self, tab_id: &str) {
        let svc = self.clone();
        let tab_id = tab_id.to_string();
        if let Err(error) = std::thread::Builder::new()
            .name("session-model-event-refresh".into())
            .spawn(move || svc.refresh_session_model_for_current_tab(&tab_id))
        {
            log::warn!("[session-model] failed to start event refresh: {error}");
        }
    }

    pub fn schedule_session_model_refresh_after_stop(
        &self,
        tab_id: &str,
    ) -> Result<bool, crate::service::plan::PlanError> {
        if self.observe_post_launch_turn_after_stop(tab_id) {
            return Ok(true);
        }
        let (model_known, binding) = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return Ok(false);
            };
            if tab.agent_type.is_none() || tab.cwd.is_none() || tab.agent_session_id.is_none() {
                return Ok(false);
            }
            let binding = super::task_assignment::authenticated_tab_binding(tab);
            let model_known = tab.agent_session_model.is_some()
                && binding.as_ref().is_some_and(|binding| {
                    tab.agent_session_model_identity
                        .as_ref()
                        .is_some_and(|identity| {
                            identity.session_id == binding.session_id
                                && identity.session_binding_nonce == binding.session_binding_nonce
                        })
                });
            (model_known, binding)
        };
        if !model_known {
            self.schedule_session_model_refresh_for_current_tab(tab_id);
            return Ok(true);
        }
        let attempt_model_unknown = if let Some(binding) = binding {
            self.plan_store
                .open_attempt_task_for_tab(
                    tab_id,
                    &binding.session_id,
                    &binding.session_binding_nonce,
                )?
                .is_some()
        } else {
            false
        };
        if attempt_model_unknown {
            self.persist_current_attempt_session_model(tab_id);
        }
        self.schedule_session_model_refresh_for_current_tab(tab_id);
        Ok(true)
    }

    /// The model this tab's own claimed session is running. Runtime evidence first,
    /// else the provider re-reads its own record for that exact session id — the same
    /// authority the poller writes from, never a provider or launch-time guess.
    /// Read-only, so an observation path can call it without touching the badge.
    pub(crate) fn verified_session_model(&self, tab_id: &str) -> Option<String> {
        let (recorded, agent_id, cwd, session_id) = {
            let mux = self.mux.read();
            let tab = mux.get_tab(tab_id)?;
            let session_id = tab.agent_session_id.as_ref()?;
            let nonce = tab.session_binding_nonce.as_ref();
            let recorded = nonce
                .zip(tab.reported_session_binding_nonce.as_ref())
                .filter(|(nonce, reported)| nonce == reported)
                .and_then(|(nonce, _)| {
                    tab.agent_session_model_identity
                        .as_ref()
                        .filter(|identity| {
                            identity.session_id == *session_id
                                && identity.session_binding_nonce == *nonce
                        })
                })
                .and_then(|_| tab.agent_session_model.clone());
            (
                recorded,
                tab.agent_type.clone()?,
                tab.cwd.clone()?,
                session_id.clone(),
            )
        };
        if recorded.is_some() {
            return recorded;
        }
        if super::agent_runtime::requested_for_tab(self, tab_id) {
            return None;
        }
        let detected = self
            .agent_registry
            .with_provider(&agent_id, |p| p.detect_session_model(&cwd, &session_id))
            .flatten()
            .map(|model| crate::service::spawn::normalize_session_model(&model));
        if detected.is_none() {
            // A tab that records no model must not read like a tab that ran none.
            log::debug!(
                "[session-model] tab={tab_id} provider={agent_id} session={session_id}: no model reported"
            );
        }
        detected
    }

    pub(crate) fn refresh_session_model_once(&self, tab_id: &str, agent_id: &str) {
        let cwd = {
            let mux = self.mux.read();
            let Some(p) = mux.get_tab(tab_id) else {
                return;
            };
            p.cwd.clone()
        };
        let Some(cwd) = cwd else { return };
        self.refresh_session_model(tab_id, agent_id, &cwd, true);
    }

    fn refresh_session_model(
        &self,
        tab_id: &str,
        agent_id: &str,
        cwd: &str,
        detect_active_session: bool,
    ) {
        if super::agent_runtime::requested_for_tab(self, tab_id) {
            return;
        }
        let session_id = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .and_then(|tab| tab.agent_session_id.clone())
        };
        // Provider rolled its live session (e.g. opencode /model swap): follow it to the new sid before scanning the model. Provider-owned signal (screen/event), guarded so it never steals a sibling tab's session.
        if detect_active_session {
            if let Some(ref current) = session_id {
                if let Some(new_sid) = self
                    .agent_registry
                    .with_provider(agent_id, |p| p.detect_active_session(cwd, current))
                    .flatten()
                {
                    let claimed = {
                        let mut mux = self.mux.write();
                        if new_sid == *current || mux.other_session_ids(tab_id).contains(&new_sid) {
                            false
                        } else if let Some(p) = mux.get_tab_mut(tab_id) {
                            if p.agent_type.as_deref() == Some(agent_id) {
                                p.archive_context_epoch(agent_id, current);
                                p.agent_session_id = Some(new_sid.clone());
                                clear_runtime_model_evidence(p);
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    };
                    if claimed {
                        log::info!(
                            "[session-detect] rolled Tab {} from {} → {} ({})",
                            tab_id,
                            current,
                            new_sid,
                            agent_id,
                        );
                        self.emit_state_changed(MuxEmitCause::Model);
                        if let Err(error) = super::session_persist::persist_session_after_mutation(
                            self,
                            super::session_persist::SessionPersistUrgency::Prompt,
                        ) {
                            log::warn!("[context-epoch] failed to persist reset boundary: {error}");
                        }
                    }
                }
            }
        }
        // Model badge needs a bound session. Binding is provider-reported only — we never guess one from the filesystem here; an unbound tab just has no model badge yet.
        let sid = {
            let mux = self.mux.read();
            mux.get_tab(tab_id).and_then(|p| p.agent_session_id.clone())
        };
        let Some(sid) = sid else { return };
        self.refresh_session_reasoning_effort_once(tab_id, agent_id, cwd, &sid);
        let launch_report = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .and_then(|tab| current_launch_report(tab, &sid))
        };
        let pending_switch = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .and_then(|tab| tab.pending_model_switch_observation.clone())
                .filter(|pending| pending.session_id == sid)
        };
        let pending_binding_nonce = pending_switch.as_ref().and_then(|_| {
            let mux = self.mux.read();
            mux.get_tab(tab_id).and_then(|tab| {
                tab.session_binding_nonce
                    .as_ref()
                    .filter(|nonce| tab.reported_session_binding_nonce.as_ref() == Some(nonce))
                    .cloned()
            })
        });
        if let Some(pending) = pending_switch.as_ref() {
            if !pending.transcript_boundary.boundary_found {
                return;
            }
            let Some(binding_nonce) = pending_binding_nonce.as_deref() else {
                return;
            };
            let model = self
                .agent_registry
                .with_provider(agent_id, |provider| {
                    provider.detect_session_model_after_boundary(
                        cwd,
                        &sid,
                        &pending.transcript_boundary,
                    )
                })
                .flatten()
                .map(|model| crate::service::spawn::normalize_session_model(&model))
                .filter(|model| !model.is_empty());
            let Some(model) = model else {
                return;
            };
            self.apply_session_model(
                tab_id,
                agent_id,
                &sid,
                model.clone(),
                None,
                Some(binding_nonce),
                true,
            );
            if self.clear_pending_model_switch(tab_id, pending, binding_nonce) {
                super::boot_wait::notify_boot_changed();
            }
            return;
        }
        let transcript_model = self
            .agent_registry
            .with_provider(agent_id, |p| p.detect_session_model(cwd, &sid))
            .flatten()
            .map(|model| crate::service::spawn::normalize_session_model(&model));
        // A failed detection (None) must not clobber a known model — restore seeds it from the snapshot and the session file may not name the model yet.
        let evidence = session_model_evidence(launch_report.clone(), transcript_model.clone());
        let Some((model, launch_report)) = evidence else {
            return;
        };
        self.apply_session_model(tab_id, agent_id, &sid, model, launch_report, None, false);
        super::boot_wait::notify_boot_changed();
    }

    /// The provider named the model this binding runs at session start. That
    /// report outranks a transcript whose tail still predates the launch.
    pub fn record_launch_reported_model(
        &self,
        tab_id: &str,
        agent_id: &str,
        session_id: &str,
        reported_model: &str,
    ) {
        let model = crate::service::spawn::normalize_session_model(reported_model);
        if model.is_empty() {
            return;
        }
        let cwd = {
            let mux = self.mux.read();
            let Some(tab) = mux
                .get_tab(tab_id)
                .filter(|tab| runtime_model_update_matches_session(tab, agent_id, session_id))
            else {
                return;
            };
            let switch_turn_confirmed =
                tab.agent_session_model_identity
                    .as_ref()
                    .is_some_and(|identity| {
                        identity.session_id == session_id
                            && tab.session_binding_nonce.as_deref()
                                == Some(identity.session_binding_nonce.as_str())
                            && tab.reported_session_binding_nonce.as_deref()
                                == Some(identity.session_binding_nonce.as_str())
                            && identity.model_switch_turn_confirmed
                    });
            if switch_turn_confirmed
                || tab
                    .pending_model_switch_observation
                    .as_ref()
                    .is_some_and(|pending| pending.session_id == session_id)
            {
                return;
            }
            tab.cwd.clone()
        };
        let Some(cwd) = cwd else { return };
        let transcript_model_at_launch = self
            .agent_registry
            .with_provider(agent_id, |p| p.detect_session_model(&cwd, session_id))
            .flatten()
            .map(|model| crate::service::spawn::normalize_session_model(&model));
        let report = crate::multiplexer::types::LaunchModelReport {
            model: model.clone(),
            transcript_model_at_launch,
        };
        self.apply_session_model(
            tab_id,
            agent_id,
            session_id,
            model,
            Some(report),
            None,
            false,
        );
        super::boot_wait::notify_boot_changed();
    }

    fn record_post_launch_turn_model(
        &self,
        tab_id: &str,
        observation: crate::multiplexer::types::PendingModelSwitchObservation,
        binding_nonce: &str,
    ) {
        if !observation.transcript_boundary.boundary_found {
            return;
        }
        let (agent_id, cwd) = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return;
            };
            let verified_binding = tab.session_binding_nonce.as_deref() == Some(binding_nonce)
                && tab.reported_session_binding_nonce.as_deref() == Some(binding_nonce);
            let pending_observation_matches =
                tab.pending_model_switch_observation.as_ref() == Some(&observation);
            if !verified_binding
                || tab.agent_session_id.as_deref() != Some(&observation.session_id)
                || !pending_observation_matches
            {
                return;
            }
            (tab.agent_type.clone(), tab.cwd.clone())
        };
        let Some(agent_id) = agent_id else { return };
        let Some(cwd) = cwd else { return };
        self.refresh_session_reasoning_effort_once(
            tab_id,
            &agent_id,
            &cwd,
            &observation.session_id,
        );
        let Some(model) = self
            .agent_registry
            .with_provider(&agent_id, |provider| {
                provider.detect_session_model_after_boundary(
                    &cwd,
                    &observation.session_id,
                    &observation.transcript_boundary,
                )
            })
            .flatten()
            .map(|model| crate::service::spawn::normalize_session_model(&model))
            .filter(|model| !model.is_empty())
        else {
            return;
        };
        self.apply_session_model(
            tab_id,
            &agent_id,
            &observation.session_id,
            model.clone(),
            None,
            Some(binding_nonce),
            true,
        );
        if self.clear_pending_model_switch(tab_id, &observation, binding_nonce) {
            super::boot_wait::notify_boot_changed();
        }
    }

    pub(crate) fn clear_pending_model_switch(
        &self,
        tab_id: &str,
        observation: &crate::multiplexer::types::PendingModelSwitchObservation,
        binding_nonce: &str,
    ) -> bool {
        let mut mux = self.mux.write();
        let Some(tab) = mux.get_tab_mut(tab_id) else {
            return false;
        };
        if tab.agent_session_id.as_deref() != Some(&observation.session_id)
            || tab.session_binding_nonce.as_deref() != Some(binding_nonce)
            || tab.reported_session_binding_nonce.as_deref() != Some(binding_nonce)
            || tab.pending_model_switch_observation.as_ref() != Some(observation)
        {
            return false;
        }
        tab.pending_model_switch_observation = None;
        true
    }

    pub fn observe_post_launch_turn_after_stop(&self, tab_id: &str) -> bool {
        let (observation, binding_nonce) = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return false;
            };
            let Some(binding_nonce) = tab
                .session_binding_nonce
                .as_ref()
                .filter(|nonce| tab.reported_session_binding_nonce.as_ref() == Some(nonce))
            else {
                return false;
            };
            let Some(observation) =
                tab.pending_model_switch_observation
                    .as_ref()
                    .filter(|pending| {
                        pending.transcript_boundary.boundary_found
                            && tab.agent_session_id.as_deref() == Some(pending.session_id.as_str())
                    })
            else {
                return false;
            };
            (observation.clone(), binding_nonce.clone())
        };
        let svc = self.clone();
        let tab_id = tab_id.to_string();
        if let Err(error) = std::thread::Builder::new()
            .name("post-launch-session-model-refresh".into())
            .spawn(move || svc.record_post_launch_turn_model(&tab_id, observation, &binding_nonce))
        {
            log::warn!("[session-model] failed to start post-launch turn refresh: {error}");
            return false;
        }
        true
    }

    pub fn apply_session_model(
        &self,
        tab_id: &str,
        agent_id: &str,
        sid: &str,
        model: String,
        launch_report: Option<crate::multiplexer::types::LaunchModelReport>,
        binding_nonce: Option<&str>,
        post_relaunch_turn: bool,
    ) {
        let Some(update) = runtime_update::update(
            &self.mux,
            &self.agent_registry,
            tab_id,
            agent_id,
            sid,
            &model,
            launch_report,
            binding_nonce,
            post_relaunch_turn,
        ) else {
            return;
        };
        if update.model_changed {
            log::info!(
                "[session-model] tab={} {:?} -> {:?}",
                tab_id,
                update.previous_model,
                Some(&model)
            );
        }
        if update.should_notify {
            if let Some(mismatch) = update.mismatch.as_ref() {
                self.notify_session_model_mismatch(tab_id, sid, mismatch);
            }
        }
        if update.state_changed {
            self.emit_state_changed(MuxEmitCause::Model);
            self.request_curator_reconcile_for_tab(tab_id);
        }
        self.persist_attempt_session_model(tab_id, agent_id, sid, &model);
    }

    fn notify_session_model_mismatch(
        &self,
        tab_id: &str,
        _session_id: &str,
        mismatch: &crate::multiplexer::types::ModelIdentityMismatch,
    ) {
        if self.tab_is_user_facing(tab_id) {
            let title = format!(
                "model fallback: requested {}, actual {}",
                mismatch.requested_model, mismatch.actual_model
            );
            let body = "Provider runtime session metadata reported a different model than the launch request.";
            self.log_system_notice(title, Some(body.to_string()), Some("info"));
        }
        log::info!(
            "[session-model] tab={} requested_model={} actual_model={} severity=info fallback_reason=runtime_session_model_mismatch",
            tab_id,
            mismatch.requested_model,
            mismatch.actual_model,
        );
    }

    pub(crate) fn persist_attempt_session_model(
        &self,
        tab_id: &str,
        agent_id: &str,
        session_id: &str,
        model: &str,
    ) {
        self.emit_attempt_model_write(
            tab_id,
            self.write_attempt_model_identity(
                tab_id,
                agent_id,
                session_id,
                Some(model.to_string()),
            ),
        );
    }

    fn write_attempt_model_identity(
        &self,
        tab_id: &str,
        agent_id: &str,
        session_id: &str,
        detected_model: Option<String>,
    ) -> Result<Option<String>, crate::service::plan::PlanError> {
        let identity = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return Ok(None);
            };
            if !runtime_model_update_matches_session(tab, agent_id, session_id) {
                return Ok(None);
            }
            let Some(binding) = super::task_assignment::authenticated_tab_binding(tab) else {
                return Ok(None);
            };
            let actual_model = binding.session_model.clone().filter(|model| {
                detected_model
                    .as_ref()
                    .is_none_or(|detected| detected == model)
            });
            let mismatch = tab.model_identity_mismatch.as_ref().map(|mismatch| {
                crate::plan::AttemptModelIdentityMismatch {
                    requested_model: mismatch.requested_model.clone(),
                    provider_resolved_model: mismatch.provider_resolved_model.clone(),
                    actual_model: mismatch.actual_model.clone(),
                    reason: mismatch.reason.clone(),
                }
            });
            (
                binding,
                tab.agent_requested_model.clone(),
                tab.agent_provider_resolved_model.clone(),
                actual_model,
                mismatch,
            )
        };
        let (binding, requested_model, provider_resolved_model, session_model, mismatch) = identity;
        if binding.provider.as_deref() != Some(agent_id)
            || binding.session_id != session_id
            || binding.session_binding_nonce.trim().is_empty()
        {
            return Ok(None);
        }
        let Some((plan_id, task_id, attempt_id)) =
            self.plan_store.open_attempt_task_for_effort_for_tab(
                tab_id,
                &binding.session_id,
                &binding.session_binding_nonce,
            )?
        else {
            return Ok(None);
        };
        match self.plan_store.update_attempt_model_identity(
            &plan_id,
            &task_id,
            tab_id,
            &attempt_id,
            &binding.session_id,
            &binding.session_binding_nonce,
            requested_model,
            provider_resolved_model,
            session_model,
            mismatch,
            session_model_epoch_ms(),
        ) {
            Ok(true) => Ok(Some(plan_id)),
            Ok(false) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn persist_current_attempt_session_model(&self, tab_id: &str) {
        let identity = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .and_then(|tab| Some((tab.agent_type.clone()?, tab.agent_session_id.clone()?)))
        };
        if let Some((agent_id, session_id)) = identity {
            self.emit_attempt_model_write(
                tab_id,
                self.write_attempt_model_identity(tab_id, &agent_id, &session_id, None),
            );
        }
    }

    fn emit_attempt_model_write(
        &self,
        tab_id: &str,
        result: Result<Option<String>, crate::service::plan::PlanError>,
    ) {
        match result {
            Ok(Some(plan_id)) => self.emit_committed_plan_changed(&plan_id),
            Ok(None) => {}
            Err(error) => log::error!(
                "[session-model] failed to persist task attempt model tab={tab_id}: {error}"
            ),
        }
    }
}

fn session_model_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn spawn_startup_model_refresh(
    task: impl FnOnce() + Send + 'static,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    std::thread::Builder::new()
        .name("startup-session-model-refresh".into())
        .spawn(task)
}

fn models_match(requested: &str, actual: &str) -> bool {
    requested.trim().eq_ignore_ascii_case(actual.trim())
}

/// One equivalence for every "is the tab running the model it asked for" check.
pub fn session_model_matches(
    registry: &crate::agent::registry::AgentRegistry,
    agent_id: &str,
    requested: &str,
    actual: &str,
) -> bool {
    models_match(requested, actual)
        || crate::service::spawn::normalize_session_model(requested).eq_ignore_ascii_case(actual)
        || crate::service::spawn::catalogue_models_match(registry, agent_id, requested, actual)
}

fn session_model_evidence(
    launch_report: Option<crate::multiplexer::types::LaunchModelReport>,
    transcript_model: Option<String>,
) -> Option<(String, Option<crate::multiplexer::types::LaunchModelReport>)> {
    match (launch_report, transcript_model) {
        (Some(report), transcript)
            if transcript.as_deref().is_none_or(|transcript| {
                report
                    .transcript_model_at_launch
                    .as_deref()
                    .is_some_and(|at_launch| models_match(at_launch, transcript))
            }) =>
        {
            Some((report.model.clone(), Some(report)))
        }
        (_, Some(transcript)) => Some((transcript, None)),
        _ => None,
    }
}

/// This binding's launch report, only while the tab still holds the exact
/// session and verified nonce the report was recorded under.
pub fn current_launch_report(
    tab: &crate::multiplexer::types::Tab,
    session_id: &str,
) -> Option<crate::multiplexer::types::LaunchModelReport> {
    current_session_model_identity(tab, session_id)
        .and_then(|identity| identity.launch_report.clone())
}

fn current_session_model_identity<'a>(
    tab: &'a crate::multiplexer::types::Tab,
    session_id: &str,
) -> Option<&'a crate::multiplexer::types::SessionModelIdentity> {
    let nonce = tab.session_binding_nonce.as_deref()?;
    if tab.agent_session_id.as_deref() != Some(session_id)
        || tab.reported_session_binding_nonce.as_deref() != Some(nonce)
    {
        return None;
    }
    tab.agent_session_model_identity
        .as_ref()
        .filter(|identity| {
            identity.session_id == session_id && identity.session_binding_nonce == nonce
        })
}

fn runtime_mismatch_notice_needed(
    prior_fallback: Option<&crate::multiplexer::types::ModelFallbackNotice>,
    mismatch: Option<&crate::multiplexer::types::ModelIdentityMismatch>,
) -> bool {
    mismatch.is_some() && prior_fallback.is_none_or(|fallback| fallback.actual_model.is_none())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ModelIdentityUpdate {
    model_changed: bool,
    fallback: Option<crate::multiplexer::types::ModelFallbackNotice>,
    mismatch: Option<crate::multiplexer::types::ModelIdentityMismatch>,
}

fn model_identity_update(
    current_model: Option<&str>,
    planned_model: Option<&str>,
    requested_model: Option<&str>,
    provider_resolved_model: Option<&str>,
    current_fallback: Option<crate::multiplexer::types::ModelFallbackNotice>,
    actual_model: &str,
    requested_matches_actual: bool,
) -> ModelIdentityUpdate {
    let actual = actual_model.trim().to_string();
    let planned = planned_model
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let provider_resolved = provider_resolved_model
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mismatch = requested_model
        .map(str::trim)
        .filter(|requested| !requested.is_empty())
        .and_then(|requested| {
            (!requested_matches_actual).then(|| crate::multiplexer::types::ModelIdentityMismatch {
                planned_model: planned.map(str::to_string),
                requested_model: requested.to_string(),
                provider_resolved_model: provider_resolved.map(str::to_string),
                actual_model: actual.clone(),
                reason: "runtime_session_model_mismatch".to_string(),
            })
        });
    let fallback = current_fallback
        .map(|mut fallback| {
            fallback.actual_model = Some(actual.clone());
            fallback
        })
        .or_else(|| {
            mismatch
                .as_ref()
                .map(|mismatch| crate::multiplexer::types::ModelFallbackNotice {
                    planned_model: mismatch.planned_model.clone(),
                    requested_model: mismatch.requested_model.clone(),
                    provider_resolved_model: mismatch
                        .provider_resolved_model
                        .clone()
                        .unwrap_or_else(|| mismatch.actual_model.clone()),
                    actual_model: Some(mismatch.actual_model.clone()),
                    reason: mismatch.reason.clone(),
                })
        });
    ModelIdentityUpdate {
        model_changed: current_model.is_none_or(|current| !models_match(current, &actual)),
        fallback,
        mismatch,
    }
}

pub(crate) fn clear_runtime_model_evidence(tab: &mut crate::multiplexer::types::Tab) {
    tab.context = None;
    tab.agent_session_model = None;
    tab.agent_session_model_identity = None;
    tab.pending_model_switch_observation = None;
    tab.model_identity_mismatch = None;
    if let Some(fallback) = tab.model_fallback.as_mut() {
        fallback.actual_model = None;
    }
    super::reasoning_effort::clear_runtime_evidence(tab);
}

fn session_model_identity(
    tab: &crate::multiplexer::types::Tab,
    session_id: &str,
    launch_report: Option<crate::multiplexer::types::LaunchModelReport>,
    post_relaunch_turn: bool,
) -> Option<crate::multiplexer::types::SessionModelIdentity> {
    runtime_update::bound_identity(
        tab.agent_session_id.as_deref(),
        tab.session_binding_nonce.as_deref(),
        tab.reported_session_binding_nonce.as_deref(),
        tab.agent_session_model_identity.as_ref(),
        session_id,
        launch_report,
        post_relaunch_turn,
    )
}

pub fn has_current_session_model(tab: &crate::multiplexer::types::Tab, session_id: &str) -> bool {
    session_model_identity(tab, session_id, None, false).is_some()
        && tab.agent_session_model.is_some()
}

fn runtime_model_update_matches_session(
    tab: &crate::multiplexer::types::Tab,
    agent_id: &str,
    session_id: &str,
) -> bool {
    tab.agent_type.as_deref() == Some(agent_id)
        && tab.agent_session_id.as_deref() == Some(session_id)
}

fn runtime_model_update_matches_binding(
    tab: &crate::multiplexer::types::Tab,
    agent_id: &str,
    session_id: &str,
    binding_nonce: Option<&str>,
) -> bool {
    runtime_model_update_matches_session(tab, agent_id, session_id)
        && binding_nonce.is_none_or(|nonce| {
            tab.session_binding_nonce.as_deref() == Some(nonce)
                && tab.reported_session_binding_nonce.as_deref() == Some(nonce)
        })
}

fn apply_runtime_controls(
    tab: &mut crate::multiplexer::types::Tab,
    thread: &str,
    settings: &codeterm_plugin::agent_runtime::RuntimeSettings,
) -> bool {
    let mut persisted_choice = false;
    if let Some(model) = settings.model.as_ref() {
        if tab.agent_session_model.as_ref() != Some(model) {
            tab.context = None;
        }
        tab.agent_session_model = Some(model.clone());
        tab.agent_provider_resolved_model = Some(model.clone());
        tab.agent_session_model_identity = session_model_identity(tab, thread, None, true);
        if settings.chosen_model == Some(true) {
            super::agent_runtime::selections::apply_chosen_controls(
                tab,
                Some(model),
                Some(model),
                None,
                None,
            );
            persisted_choice = true;
        }
    }
    if let Some(effort) = settings.effort.as_ref() {
        if settings.chosen_effort == Some(true) {
            super::agent_runtime::selections::apply_chosen_controls(
                tab,
                None,
                None,
                Some(effort),
                Some(effort),
            );
            persisted_choice = true;
        }
        tab.reasoning_effort_identity.actual = Some(effort.clone());
        tab.reasoning_effort_identity.resolved = Some(effort.clone());
        tab.reasoning_effort_identity.actual_source = Some("session-owned".into());
    }
    if let Some(availability) = settings.service_tier_availability.as_ref() {
        let config = tab
            .agent_runtime_config
            .get_or_insert_with(|| serde_json::json!({}));
        config["serviceTierAvailability"] = serde_json::json!(availability);
        config["serviceTierAvailabilityBinding"] =
            serde_json::json!({"sessionId":thread,"bindingNonce":tab.session_binding_nonce});
    }
    if let Some(service_tier) = settings.service_tier.as_ref() {
        let config = tab
            .agent_runtime_config
            .get_or_insert_with(|| serde_json::json!({}));
        config["serviceTier"] = serde_json::json!(service_tier);
        config["confirmedServiceTier"] = serde_json::json!({
            "selection": service_tier,
            "sessionId": thread,
            "bindingNonce": tab.session_binding_nonce,
        });
    }
    if settings.modes.is_none() {
        if let Some(mode) = settings.mode.as_ref() {
            tab.structured_runtime_mode = Some(mode.clone());
            leave_restorable_plan_mode(tab, mode);
            record_plan_return_mode(tab, mode, settings.plan_return_mode.as_deref());
        }
    }
    persisted_choice
}

/// The mode before planning lives with the tab's runtime settings only while the tab plans.
fn record_plan_return_mode(
    tab: &mut crate::multiplexer::types::Tab,
    live: &str,
    before: Option<&str>,
) {
    const KEY: &str = "planReturnMode";
    if live != "plan" {
        if let Some(config) = tab
            .agent_runtime_config
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
        {
            config.remove(KEY);
        }
    } else if let Some(before) = before {
        tab.agent_runtime_config
            .get_or_insert_with(|| serde_json::json!({}))[KEY] = before.into();
    }
}

/// An approved plan ends planning inside the live session; a restart must not bring the tab back to planning.
fn leave_restorable_plan_mode(tab: &mut crate::multiplexer::types::Tab, live: &str) {
    const PLAN: &str = "plan";
    let launch = &mut tab.restorable_launch;
    if live == PLAN || launch.structured_runtime_mode.as_deref() != Some(PLAN) {
        return;
    }
    launch.structured_runtime_mode = Some(live.to_owned());
    if let Some(options) = launch.runtime_launch_options.as_mut() {
        options.mode = live.to_owned();
    }
    if let Some(config) = tab
        .agent_runtime_config
        .as_mut()
        .filter(|config| config["mode"] == PLAN)
    {
        config["mode"] = live.into();
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "session_model/runtime_controls_tests.rs"]
mod runtime_controls_tests;
