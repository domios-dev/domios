//! Session identity on a tab: the provider session id and the per-launch
//! binding nonce that proves a session-start report belongs to this tab.

use crate::service::MuxEmitCause;
use std::time::{SystemTime, UNIX_EPOCH};

use super::session_model::clear_runtime_model_evidence;
use super::ServiceContext;

pub(crate) struct MintedGeneration<'a> {
    tab: &'a crate::multiplexer::types::Tab,
    restored: bool,
}
impl MintedGeneration<'_> {
    pub(crate) fn tab(&self) -> &crate::multiplexer::types::Tab {
        self.tab
    }
    pub(crate) fn restored(&self) -> bool {
        self.restored
    }
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn rotate_tab_nonce(
    tab: &mut crate::multiplexer::types::Tab,
    nonce: &str,
    resume_target: Option<&str>,
    launch_starting: bool,
) -> Option<codeterm_types::pty::PromptIdentity> {
    let prompt = (tab.is_chat_backend()
        && tab
            .pending_prompt
            .as_ref()
            .is_some_and(|prompt| prompt.request_id.is_some()))
    .then(|| tab.prompt_identity())
    .flatten();
    if prompt.is_some() {
        tab.pending_prompt = None;
        tab.pending_prompt_kind = None;
    }
    tab.remember_superseded_binding_nonce();
    tab.session_binding_nonce = Some(nonce.into());
    tab.reported_session_binding_nonce = None;
    tab.provider_signals = Default::default();
    if launch_starting {
        if tab
            .restorable_launch
            .exited_chat_binding
            .as_ref()
            .is_some_and(|exit| {
                resume_target != Some(exit.session_id.as_str())
                    || tab
                        .agent_type
                        .as_ref()
                        .is_some_and(|provider| provider != &exit.provider_id)
            })
        {
            tab.restorable_launch.exited_chat_binding = None;
        }
        tab.restored_from_snapshot = false;
        tab.agent_booting = true;
        crate::service::boot_stage::apply_boot_stage(
            tab,
            codeterm_types::pty::BootStage::PtyStarting,
            None,
        );
    }
    if let Some(session) = resume_target {
        tab.remember_resume_binding_nonce(session);
    }
    prompt
}

impl ServiceContext {
    /// Reject a session_id already claimed by another tab: parallel detection
    /// in one cwd otherwise locks two tabs onto the same fresh session.
    pub fn set_agent_session_id(&self, tab_id: &str, session_id: Option<String>) {
        let session_bound = session_id.is_some();
        let bound_session_id = session_id.clone();
        let mut mux = self.mux.write();
        if let Some(ref new_sid) = session_id {
            if mux
                .get_tab(tab_id)
                .is_some_and(|tab| tab.fork_source_session_id.is_some())
            {
                return;
            }
            let conflict = mux
                .tab_ids_with_session(new_sid)
                .into_iter()
                .any(|other| other != tab_id);
            if conflict {
                log::info!(
                    "[set_agent_session_id] rejecting duplicate sid {} for Tab {} (claimed elsewhere)",
                    new_sid, tab_id,
                );
                return;
            }
        }
        let mut changed = false;
        if let Some(tab) = mux.get_tab_mut(tab_id) {
            changed = tab.agent_session_id != session_id;
            if changed {
                if tab
                    .restorable_launch
                    .exited_chat_binding
                    .as_ref()
                    .is_some_and(|exit| {
                        session_id
                            .as_ref()
                            .is_some_and(|session| session != &exit.session_id)
                    })
                {
                    tab.restorable_launch.exited_chat_binding = None;
                }
                self.tab_credential_session_changed(tab_id, session_id.as_deref());
            }
            if changed && session_id.is_none() && tab.agent_session_id.is_some() {
                tab.remember_superseded_binding_nonce();
            }
            tab.agent_session_id = session_id;
            tab.reported_session_binding_nonce = None;
            if changed {
                clear_runtime_model_evidence(tab);
                tab.provider_signals = Default::default();
            }
        }
        drop(mux);
        if changed {
            super::background_work::clear_tab_labels(tab_id);
            super::structured_prompt::wake_for_tab(tab_id);
            self.deferred_session_bindings.clear(tab_id);
            self.schedule_session_model_refresh_for_current_tab(tab_id);
            self.emit_session_binding_state(tab_id);
            // The binding commit shuts this tab's tailer down, and chat reads
            // its authority from the tab record: no broadcast, no re-attach.
            self.emit_state_changed(MuxEmitCause::SessionBinding);
            crate::service::provider_signals::refresh_auth(self, tab_id);
            let _ = crate::service::session_persist::persist_session_after_mutation(
                self,
                crate::service::session_persist::SessionPersistUrgency::Prompt,
            );
            self.invalidate_guarded_agent_input(tab_id);
        }
        if session_bound {
            crate::service::general_agent::binding_wait::notify_binding_state_changed();
            crate::service::folder_trust_carryover::tab_session_bound(self.clone(), tab_id);
        }
        if let Some(session_id) = bound_session_id.as_deref() {
            match self
                .plan_store
                .mark_live_task_attempt_runtime_ready_for_tab(tab_id, session_id, epoch_ms())
            {
                Ok(Some(ready)) => {
                    if let Err(error) = self.arm_bound_worker_ack_deadline_for_tab(
                        tab_id,
                        format!(
                            "domios plan task dispatch {} {}",
                            ready.plan_id, ready.task_id
                        ),
                    ) {
                        log::warn!(
                            "[set_agent_session_id] task ACK supervision failed tab={tab_id}: {error}"
                        );
                    }
                    self.emit_committed_plan_changed(&ready.plan_id);
                }
                Ok(None) => {}
                Err(error) => log::warn!(
                    "[set_agent_session_id] task attempt readiness failed tab={tab_id}: {error}"
                ),
            }
        }
        if let Err(error) = self.orchestration().bind_planner_session(tab_id) {
            log::warn!("[hierarchy] planner session bind lookup failed for {tab_id}: {error}");
        }
        self.heal_recovery_state_if_ready();
    }

    /// Retire the echoed launch nonce where the process that echoed it is gone
    /// or belongs to an earlier launch. A proof no live agent stands behind
    /// must never outrank an honest spawn failure.
    pub(crate) fn void_launch_session_proof(&self, tab_id: &str) {
        self.retire_launch_credential_file(tab_id);
        if let Some(tab) = self.mux.write().get_tab_mut(tab_id) {
            tab.reported_session_binding_nonce = None;
        }
    }

    /// Rotate the per-launch binding nonce before a provider command is
    /// written. This is the launch boundary, so it opens the operation.
    pub fn rotate_session_binding_nonce(&self, tab_id: &str) -> String {
        self.rotate_session_binding_nonce_with_resume_target(tab_id, None, false)
    }

    pub(crate) fn reserve_agent_launch_binding_nonce(
        &self,
        tab_id: &str,
        resume_target: Option<&str>,
    ) -> String {
        self.rotate_session_binding_nonce_with_resume_target(tab_id, resume_target, true)
    }

    pub(crate) fn reserve_agent_launch_binding_nonce_if_current(
        &self,
        expected: &crate::multiplexer::types::Tab,
        resume_target: Option<&str>,
        owned_pty_transition: Option<&str>,
    ) -> Result<(Option<String>, crate::multiplexer::types::Tab), String> {
        use crate::session::lifecycle::{LifecycleKey, LifecycleTransition};
        let key = LifecycleKey::new(
            &expected.id,
            self.lifecycle_journal.next_epoch_for_tab(&expected.id),
            uuid::Uuid::new_v4().to_string(),
        );
        let nonce = uuid::Uuid::new_v4().to_string();
        let authority = {
            let mut mux = self.mux.write();
            let current = mux
                .get_tab_mut(&expected.id)
                .ok_or("launch_account_source_unavailable")?;
            if current.agent_type != expected.agent_type
                || current.agent_session_id != expected.agent_session_id
                || current.session_binding_nonce != expected.session_binding_nonce
                || current.reported_session_binding_nonce != expected.reported_session_binding_nonce
                || current.lifecycle_epoch != expected.lifecycle_epoch
                || current.lifecycle_operation_id != expected.lifecycle_operation_id
                || current.restorable_launch.account_id != expected.restorable_launch.account_id
                || current.restorable_launch.account_namespace
                    != expected.restorable_launch.account_namespace
                || current.prior_session_binding_nonces != expected.prior_session_binding_nonces
                || current.restorable_launch.exited_chat_binding
                    != expected.restorable_launch.exited_chat_binding
                || current.role != expected.role
                || current.role_profile != expected.role_profile
                || current.team_id != expected.team_id
                || current.parent_tab_id != expected.parent_tab_id
                || current.task_binding != expected.task_binding
                || current.cwd != expected.cwd
                || current.can_spawn != expected.can_spawn
                || current.depth != expected.depth
                || current.report_target_tab_id != expected.report_target_tab_id
                || current.report_target_mesh_peer != expected.report_target_mesh_peer
                || current.spawned_by_tab_id != expected.spawned_by_tab_id
                || current.neighbor_authority != expected.neighbor_authority
                || current.pty_id.as_deref() != owned_pty_transition.or(expected.pty_id.as_deref())
                || current.backing != expected.backing
                || current.frozen != expected.frozen
                || current.ownership != expected.ownership
                || current.remote_origin_peer_id != expected.remote_origin_peer_id
                || current.protected != expected.protected
                || current
                    .close_restore
                    .as_ref()
                    .is_some_and(|closed| closed.stopped)
                    != expected
                        .close_restore
                        .as_ref()
                        .is_some_and(|closed| closed.stopped)
            {
                return Err("launch_account_source_changed: reservation authority changed".into());
            }
            if current.launch_session_authenticated() {
                return Ok((None, current.clone()));
            }
            self.revoke_tab_credential(&expected.id);
            if let Some(pty) = current.pty_id.as_deref() {
                let gate = self.pty.lock().guarded_input_gate(pty);
                if let Some(gate) = gate {
                    gate.invalidate();
                }
            }
            current.lifecycle_epoch = Some(key.epoch.0);
            current.lifecycle_operation_id = Some(key.operation_id.clone());
            let restored = current.restored_from_snapshot;
            let _ = rotate_tab_nonce(current, &nonce, resume_target, true);
            super::agent_runtime::authority::seed_generation(
                self,
                MintedGeneration {
                    tab: current,
                    restored,
                },
            );
            (
                current.role.map(|role| format!("{role:?}")),
                current.role_profile.clone(),
                current.can_spawn,
                current.depth,
                current.team_id.clone(),
                current.parent_tab_id.clone(),
                current.clone(),
            )
        };
        let append = |transition| {
            crate::service::tab_lifecycle::append(&self.lifecycle_journal, key.clone(), transition)
        };
        append(LifecycleTransition::EpochOpened);
        append(LifecycleTransition::RoleBinding {
            role: authority.0,
            role_profile: authority.1,
            can_spawn: authority.2,
            depth: authority.3,
        });
        append(LifecycleTransition::TeamBinding {
            team_id: authority.4,
            parent_tab_id: authority.5,
        });
        if let Some(session) = resume_target {
            append(LifecycleTransition::ResumeTargetRecorded {
                session_id: session.into(),
            });
        }
        crate::service::provider_signals::refresh_auth(self, &expected.id);
        Ok((Some(nonce), authority.6))
    }

    fn rotate_session_binding_nonce_with_resume_target(
        &self,
        tab_id: &str,
        resume_target: Option<&str>,
        launch_starting: bool,
    ) -> String {
        self.revoke_tab_credential(tab_id);
        self.invalidate_guarded_agent_input(tab_id);
        self.open_lifecycle_epoch(tab_id);
        let nonce = uuid::Uuid::new_v4().to_string();
        let retired_prompt = self.mux.write().get_tab_mut(tab_id).and_then(|tab| {
            let restored = tab.restored_from_snapshot;
            let prompt = rotate_tab_nonce(tab, &nonce, resume_target, launch_starting);
            super::agent_runtime::authority::seed_generation(
                self,
                MintedGeneration { tab, restored },
            );
            prompt
        });
        if let Some(identity) = retired_prompt {
            self.resolve_prompt_notifications(tab_id, &identity);
            self.emit_structured_prompt(tab_id, None, identity.kind);
        }
        if let Some(session_id) = resume_target {
            self.record_lifecycle(
                tab_id,
                crate::session::lifecycle::LifecycleTransition::ResumeTargetRecorded {
                    session_id: session_id.to_string(),
                },
            );
        }
        crate::service::provider_signals::refresh_auth(self, tab_id);
        nonce
    }

    /// Per-launch binding nonce for a tab. Injected as CODETERM_SESSION_BINDING_NONCE so a provider's session-start report can prove it owns this tab; a report carrying a different nonce is a stale/foreign claim and gets rejected.
    pub fn ensure_session_binding_nonce(&self, tab_id: &str) -> String {
        let (nonce, minted) = {
            let mut mux = self.mux.write();
            match mux.get_tab_mut(tab_id) {
                Some(tab) => match tab.session_binding_nonce.clone() {
                    Some(nonce) => (nonce, false),
                    None => {
                        let nonce = uuid::Uuid::new_v4().to_string();
                        tab.session_binding_nonce = Some(nonce.clone());
                        tab.reported_session_binding_nonce = None;
                        super::agent_runtime::authority::seed_generation(
                            self,
                            MintedGeneration {
                                restored: tab.restored_from_snapshot,
                                tab,
                            },
                        );
                        (nonce, true)
                    }
                },
                None => (uuid::Uuid::new_v4().to_string(), false),
            }
        };
        // A freshly minted nonce is a new launch, so it starts a new operation.
        if minted {
            self.open_lifecycle_epoch(tab_id);
            crate::service::provider_signals::refresh_auth(self, tab_id);
        }
        nonce
    }

    /// Per-session nonce exported as CODETERM_SHELL_NONCE. The OSC 633;E
    /// consumer rejects command text whose nonce mismatches.
    pub fn ensure_shell_integration_nonce(&self, tab_id: &str) -> String {
        let mut mux = self.mux.write();
        if let Some(tab) = mux.get_tab_mut(tab_id) {
            if let Some(ref n) = tab.shell_integration_nonce {
                return n.clone();
            }
            let nonce = uuid::Uuid::new_v4().to_string();
            tab.shell_integration_nonce = Some(nonce.clone());
            nonce
        } else {
            uuid::Uuid::new_v4().to_string()
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;
    use std::sync::atomic::Ordering;

    /// Chat reads its authority from the tab record, and the binding commit
    /// shuts that tab's tailer down. A binding change that never reaches the
    /// tab-state subscribers therefore leaves the transcript frozen with no
    /// tailer and nothing to re-attach it.
    #[test]
    fn binding_change_broadcasts_tab_state() {
        let (mux, tab) = MultiplexerState::new();
        let fixture = ServiceFixture::new(mux);
        let svc = &fixture.service;

        let before = svc
            .ext::<std::sync::Arc<crate::service::MuxEmitStats>>()
            .requests
            .load(Ordering::Relaxed);
        svc.set_agent_session_id(&tab, Some("session-1".into()));
        let after_bind = svc
            .ext::<std::sync::Arc<crate::service::MuxEmitStats>>()
            .requests
            .load(Ordering::Relaxed);
        assert!(
            after_bind > before,
            "a binding change must broadcast tab state (before={before} after={after_bind})"
        );

        svc.set_agent_session_id(&tab, Some("session-1".into()));
        assert_eq!(
            svc.ext::<std::sync::Arc<crate::service::MuxEmitStats>>()
                .requests
                .load(Ordering::Relaxed),
            after_bind,
            "an unchanged binding must not broadcast"
        );
    }

    #[test]
    fn agent_fork_legacy_guess_cannot_bind_a_distinct_session() {
        let (mut mux, tab) = MultiplexerState::new();
        mux.get_tab_mut(&tab).unwrap().fork_source_session_id = Some("source".into());
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .set_agent_session_id(&tab, Some("guessed-distinct".into()));
        assert!(fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_session_id
            .is_none());
    }
}
