//! In-place recovery of a provider that exited to its tab's surviving shell:
//! the owning provider resumes the tab's own verified session on the same PTY.

use crate::prelude::*;
use crate::service::MuxEmitCause;
pub mod general_fresh;

use std::time::Duration;

use codeterm_types::pty::{AgentLiveness, BootStage};

use super::{
    evidenced_transcript_block, AgentRestartError, RestartAttemptError, RestartOutcome,
    TabRestartSnapshot, RESTART_READY_TIMEOUT_SECS,
};
use crate::agent::provider_identity::provider_for_claimed_session;
use crate::multiplexer::types::{PriorBindingNonce, Tab, TabBacking};
use crate::service::ServiceContext;
use crate::session::lifecycle::{JournalRecord, LifecycleTransition};

pub(crate) const EXIT_RECOVERY_NO_LIVE_SHELL: &str = "exit_recovery_no_live_shell";
pub(crate) const EXIT_RECOVERY_NO_VERIFIED_SESSION: &str = "exit_recovery_no_verified_session";
pub(crate) const EXIT_RECOVERY_SESSION_NOT_OWNED: &str = "exit_recovery_session_not_owned";

pub struct ExitedShell {
    pty_id: String,
    live_generation: Option<u64>,
    cwd: Option<String>,
    lineage: Vec<PriorBindingNonce>,
    binding_nonce: Option<String>,
    role: Option<String>,
    role_profile: Option<String>,
}

fn recovery_has_launch_host(live_shell: bool, direct: bool) -> bool {
    live_shell || direct
}

fn refusal(code: &str, detail: String) -> AgentRestartError {
    AgentRestartError::BadRequest(format!("{code}: {detail}"))
}

fn launch_exit_tab_matches(
    tab: &Tab,
    attempt: &crate::service::launch_readiness::LaunchAttempt,
    claim_active: bool,
) -> bool {
    tab.pty_id.as_deref() == Some(attempt.pty_id.as_str())
        && tab.agent_type.is_none()
        && tab.session_binding_nonce.is_none()
        && tab.agent_booting == claim_active
        && tab
            .prior_session_binding_nonces
            .last()
            .is_some_and(|binding| binding.nonce == attempt.binding_nonce)
}

/// The journal records `session_bound` and checkpoint authority only for
/// nonce-proven bindings, so every id returned was verified in this tab.
pub(super) fn verified_session_ids(records: &[JournalRecord], tab_id: &str) -> Vec<String> {
    records
        .iter()
        .filter(|record| record.tab_id() == tab_id)
        .filter_map(|record| match record {
            JournalRecord::Transition { entry } => match &entry.transition {
                LifecycleTransition::SessionBound { session_id, .. } => Some(session_id.clone()),
                _ => None,
            },
            JournalRecord::Checkpoint { checkpoint } => {
                Some(checkpoint.authority.session_id.clone())
            }
        })
        .collect()
}

/// The newest lineage entry names the session; the journal must prove it was
/// verified. A tab without lineage falls back to its newest journaled binding.
pub(super) fn select_recovery_session(
    lineage: &[PriorBindingNonce],
    verified: &[String],
) -> Result<String, AgentRestartError> {
    let Some(latest) = lineage.last() else {
        return verified.last().cloned().ok_or_else(|| {
            refusal(
                EXIT_RECOVERY_NO_VERIFIED_SESSION,
                "no agent in this Tab and no verified prior session to recover; spawn a fresh agent"
                    .to_string(),
            )
        });
    };
    let Some(session_id) = latest
        .session_id
        .as_deref()
        .or(latest.resume_target_session_id.as_deref())
    else {
        return Err(refusal(
            EXIT_RECOVERY_NO_VERIFIED_SESSION,
            "the exited launch never bound a session; spawn a fresh agent".to_string(),
        ));
    };
    if verified.iter().any(|verified| verified == session_id) {
        return Ok(session_id.to_string());
    }
    Err(refusal(
        EXIT_RECOVERY_NO_VERIFIED_SESSION,
        format!("session {session_id} was never nonce-verified in this Tab; spawn a fresh agent"),
    ))
}

pub(super) fn select_journal_recovery_session(
    records: &[JournalRecord],
    tab_id: &str,
    current_session: Option<&str>,
    lineage: &[PriorBindingNonce],
) -> Result<String, AgentRestartError> {
    let candidates = records
        .iter()
        .filter(|record| record.tab_id() == tab_id)
        .filter_map(|record| match record {
            JournalRecord::Transition { entry } => match &entry.transition {
                LifecycleTransition::SessionBound { session_id, .. }
                | LifecycleTransition::ResumeTargetRecorded { session_id }
                | LifecycleTransition::RestoreAwaitingAgentRestart { session_id } => {
                    Some(session_id.clone())
                }
                _ => None,
            },
            JournalRecord::Checkpoint { checkpoint } => {
                Some(checkpoint.authority.session_id.clone())
            }
        })
        .collect::<Vec<_>>();
    if let Some(session_id) = current_session {
        return candidates.iter().any(|candidate| candidate == session_id)
            .then(|| session_id.to_string())
            .ok_or_else(|| refusal(EXIT_RECOVERY_NO_VERIFIED_SESSION,
                format!("session {session_id} has no launch target or binding provenance in this Tab")));
    }
    select_recovery_session(lineage, &candidates)
}

pub(super) fn recovery_provider(
    registry: &crate::agent::registry::AgentRegistry,
    cwd: Option<&str>,
    session_id: &str,
) -> Result<String, AgentRestartError> {
    let cwd = cwd.ok_or_else(|| {
        refusal(
            EXIT_RECOVERY_SESSION_NOT_OWNED,
            format!("session {session_id} cannot be checked: the Tab has no working directory"),
        )
    })?;
    provider_for_claimed_session(registry, cwd, session_id).ok_or_else(|| {
        refusal(
            EXIT_RECOVERY_SESSION_NOT_OWNED,
            format!("no single provider owns session {session_id} in {cwd}; spawn a fresh agent"),
        )
    })
}

pub trait ExitRecoveryExt {
    fn absent_restart_target(&self, tab_id: &str) -> Result<Option<String>, AgentRestartError>;
    fn recover_exited_provider(
        &self,
        tab_id: &str,
        force: bool,
        automatic: bool,
    ) -> Result<RestartOutcome, RestartAttemptError>;
    fn recover_exited_provider_after_launch_exit(
        &self,
        attempt: &crate::service::launch_readiness::LaunchAttempt,
    ) -> Result<RestartOutcome, RestartAttemptError>;
    fn recover_general_agent_provider_exit(
        &self,
        exited: &Tab,
    ) -> Result<RestartOutcome, RestartAttemptError>;
    fn recover_exited_provider_inner(
        &self,
        tab_id: &str,
        force: bool,
        automatic: bool,
        attempt: Option<&crate::service::launch_readiness::LaunchAttempt>,
        fresh_provider: Option<&str>,
    ) -> Result<RestartOutcome, RestartAttemptError>;
    fn exited_shell(
        &self,
        tab_id: &str,
        attempt: Option<&crate::service::launch_readiness::LaunchAttempt>,
    ) -> Result<ExitedShell, AgentRestartError>;
    fn claim_exited_shell_for_recovery(
        &self,
        attempt: &crate::service::launch_readiness::LaunchAttempt,
    ) -> Result<(), AgentRestartError>;
    fn release_exited_shell_recovery_claim(
        &self,
        snap: &TabRestartSnapshot,
        attempt: &crate::service::launch_readiness::LaunchAttempt,
    );
    fn retire_exited_shell_stage(
        &self,
        snap: &TabRestartSnapshot,
        shell: &ExitedShell,
        attempt: Option<&crate::service::launch_readiness::LaunchAttempt>,
    ) -> Result<(), String>;
}

impl ExitRecoveryExt for ServiceContext {
    /// `Some` when the tab's agent is observed absent; its stale identity is
    /// first retired into lineage by the ordinary lifecycle teardown.
    fn absent_restart_target(&self, tab_id: &str) -> Result<Option<String>, AgentRestartError> {
        let resolved = self
            .mux
            .read()
            .resolve_tab_id(tab_id)
            .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {} not found", tab_id)))?;
        if crate::agent::live_state::observe_tab_liveness(self, &resolved) != AgentLiveness::Absent
        {
            return Ok(None);
        }
        let spawn_failed = self.mux.read().get_tab(&resolved).is_some_and(|tab| {
            tab.boot_stage == Some(BootStage::SpawnFailed) && !tab.agent_booting
        });
        if spawn_failed {
            self.clear_tab_spawn_failed_identity_if_absent(&resolved, "provider launch failed");
            return Ok(Some(resolved));
        }
        self.reconcile_tab_restored_without_agent(&resolved);
        Ok(Some(resolved))
    }

    fn recover_exited_provider(
        &self,
        tab_id: &str,
        force: bool,
        automatic: bool,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        self.recover_exited_provider_inner(tab_id, force, automatic, None, None)
    }

    fn recover_exited_provider_after_launch_exit(
        &self,
        attempt: &crate::service::launch_readiness::LaunchAttempt,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        self.recover_exited_provider_inner(&attempt.tab_id, false, true, Some(attempt), None)
    }

    fn recover_general_agent_provider_exit(
        &self,
        exited: &Tab,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        if !crate::service::general_agent::session_contract::owns_main(&self.mux.read(), exited) {
            return Err(AgentRestartError::BadRequest(
                "exit recovery target is not the General Agent".into(),
            )
            .into());
        }
        let provider = exited.agent_type.as_deref().ok_or_else(|| {
            AgentRestartError::BadRequest("exited provider identity is missing".into())
        })?;
        self.recover_exited_provider_inner(&exited.id, false, true, None, Some(provider))
    }

    fn recover_exited_provider_inner(
        &self,
        tab_id: &str,
        force: bool,
        automatic: bool,
        attempt: Option<&crate::service::launch_readiness::LaunchAttempt>,
        fresh_provider: Option<&str>,
    ) -> Result<RestartOutcome, RestartAttemptError> {
        let shell = self.exited_shell(tab_id, attempt)?;
        let admission = if automatic {
            super::RestartAdmission::AutomaticRecovery
        } else {
            super::RestartAdmission::Standard
        };
        let mut restart_claim = self.claim_restart(tab_id, admission)?;
        let records = self.lifecycle_journal.load().records;
        let store_overlay =
            crate::service::agent_runtime::session_store::overlay_for_tab_or_default(self, tab_id);
        let recovery = select_journal_recovery_session(&records, tab_id, None, &shell.lineage)
            .and_then(|session_id| {
                codeterm_plugin::provider_account::with_store_environment(
                    store_overlay.clone(),
                    || recovery_provider(&self.agent_registry, shell.cwd.as_deref(), &session_id),
                )
                .map(|provider| (provider, Some(session_id)))
            });
        let (provider, session_id) = recovery_target(recovery, fresh_provider)?;
        let auto_approve = crate::service::permission_policy::configured_permission_bypass_for(
            self,
            &self.agent_registry,
            &provider,
        )
        .map_err(AgentRestartError::BadRequest)?
        .is_some();
        let snap = TabRestartSnapshot {
            tab_id: tab_id.to_string(),
            pty_id: shell.pty_id.clone(),
            provider,
            target_provider: None,
            session_id,
            cwd: shell.cwd.clone(),
            auto_approve,
            role: shell.role.clone(),
            role_profile: shell.role_profile.clone(),
            handoff_history: None,
        };
        restart_claim.remember_target(&snap);
        if snap.session_id.is_none() && fresh_provider.is_some() {
            return self.recover_general_agent_fresh(&snap, force);
        }
        if let Some(reason) = evidenced_transcript_block(&snap) {
            return Err(AgentRestartError::BadRequest(reason).into());
        }
        crate::service::task_files::release_tab(self, &snap.tab_id);

        self.record_lifecycle(
            &snap.tab_id,
            crate::session::lifecycle::LifecycleTransition::RestartRequested,
        );
        let mut outcome = RestartOutcome::accepted(&snap, false, force);
        outcome.recovered_in_place = true;
        let relaunch = match super::relaunch::build_relaunch(self, &snap, snap.session_id.is_some())
        {
            Ok(relaunch) => relaunch,
            Err(reason) => {
                crate::service::task_files::release_tab(self, &snap.tab_id);
                return Err(RestartAttemptError::Failed {
                    reason,
                    outcome,
                    timed_out: false,
                });
            }
        };
        let direct = relaunch.command.direct.is_some();
        if !recovery_has_launch_host(shell.live_generation.is_some(), direct) {
            return Err(refusal(
                EXIT_RECOVERY_NO_LIVE_SHELL,
                "provider requires a live shell for exit recovery".into(),
            )
            .into());
        }
        outcome.recovered_in_place = !direct;
        let pty_claim = self
            .pty_ownership
            .acquire(&snap.tab_id)
            .map_err(AgentRestartError::BadRequest)?;
        if let Some(attempt) = attempt {
            self.claim_exited_shell_for_recovery(attempt)?;
        }
        if let Err(reason) = self.retire_exited_shell_stage(&snap, &shell, attempt) {
            crate::service::task_files::release_tab(self, &snap.tab_id);
            if let Some(attempt) = attempt {
                self.release_exited_shell_recovery_claim(&snap, attempt);
            }
            return Err(RestartAttemptError::Failed {
                outcome,
                reason,
                timed_out: false,
            });
        }

        self.set_and_lock_tab_agent_type_from(
            &snap.tab_id,
            snap.provider.clone(),
            crate::session::lifecycle::AgentTypeWriteOrigin::Spawn,
            None,
        );
        let launch_failure = match crate::service::recovery_fault::take(&snap.tab_id) {
            Some(forced) => Some(forced),
            None => {
                let (launched, mut launch_result) = tokio::sync::oneshot::channel();
                crate::service::orchestrator::launch_agent_in_background_with_env(
                    self.clone(),
                    snap.tab_id.clone(),
                    relaunch.command,
                    snap.provider.clone(),
                    if attempt.is_some() {
                        crate::service::launch_diagnostics::AgentLaunchOrigin::AutomaticExitRecovery
                    } else {
                        crate::service::launch_diagnostics::AgentLaunchOrigin::ExitRecovery
                    },
                    false,
                    None,
                    relaunch.task,
                    None,
                    Default::default(),
                    None,
                    Some(launched),
                    snap.session_id.clone(),
                );
                launch_result.try_recv().ok().and_then(Result::err)
            }
        };
        if let Some(reason) = launch_failure {
            if let Some(tab) = self.mux.write().get_tab_mut(&snap.tab_id).filter(|tab| {
                tab.pty_id.as_deref() == Some(snap.pty_id.as_str())
                    && tab.session_binding_nonce == shell.binding_nonce
                    && tab.agent_type.as_deref() == Some(snap.provider.as_str())
                    && !tab.launch_session_authenticated()
            }) {
                tab.agent_booting = false;
                crate::service::boot_stage::apply_boot_stage(
                    tab,
                    BootStage::SpawnFailed,
                    Some(&reason),
                );
            }
            crate::service::boot_wait::notify_boot_changed();
            self.emit_state_changed(MuxEmitCause::AgentRestart);
            if let Some(session_id) = snap.session_id.as_deref() {
                self.keep_session_after_failed_relaunch(&snap.tab_id, &snap.provider, session_id);
            }
            crate::service::task_files::release_tab(self, &snap.tab_id);
            return Err(RestartAttemptError::Failed {
                outcome,
                reason,
                timed_out: false,
            });
        }
        drop(pty_claim);
        restart_claim.begin_settling();

        let ready = self.finish_observed_restart(
            outcome,
            None,
            Duration::from_secs(RESTART_READY_TIMEOUT_SECS),
        );
        let mut ready = match ready {
            Ok(ready) => ready,
            Err(error) => {
                crate::service::task_files::release_tab(self, &snap.tab_id);
                return Err(error);
            }
        };
        if direct {
            ready.old_pty_torn_down = self.old_pty_was_torn_down(&snap);
        }
        self.settle_restored_binding(ready, &snap, false)
    }

    fn exited_shell(
        &self,
        tab_id: &str,
        attempt: Option<&crate::service::launch_readiness::LaunchAttempt>,
    ) -> Result<ExitedShell, AgentRestartError> {
        let (pty_id, cwd, lineage, binding_nonce, role, role_profile) = {
            let mux = self.mux.read();
            let tab = mux
                .get_tab(tab_id)
                .ok_or_else(|| AgentRestartError::NotFound(format!("Tab {} not found", tab_id)))?;
            if matches!(tab.backing, TabBacking::ChatBackend { .. }) {
                return Err(AgentRestartError::BadRequest(
                    "agent session is closed; a chat-backend Tab has no provider shell to recover"
                        .to_string(),
                ));
            }
            if attempt.is_some_and(|attempt| !launch_exit_tab_matches(tab, attempt, false)) {
                return Err(refusal(
                    EXIT_RECOVERY_NO_LIVE_SHELL,
                    "the Tab moved on from the exited launch before automatic recovery".into(),
                ));
            }
            (
                tab.pty_id.clone(),
                tab.cwd.clone(),
                tab.prior_session_binding_nonces.clone(),
                tab.session_binding_nonce.clone(),
                tab.role.map(|role| format!("{role:?}")),
                tab.role_profile.clone(),
            )
        };
        let live_generation = pty_id
            .as_deref()
            .filter(|pty_id| self.pty_child_is_live(pty_id))
            .and_then(|pty_id| self.pty.lock().get_session(pty_id))
            .map(|session| session.generation);
        let pty_id = pty_id
            .filter(|_| live_generation.is_some() || !lineage.is_empty())
            .ok_or_else(|| {
                refusal(
                    EXIT_RECOVERY_NO_LIVE_SHELL,
                    "the agent process is absent and the Tab has no live shell to relaunch it in"
                        .to_string(),
                )
            })?;
        Ok(ExitedShell {
            pty_id,
            live_generation,
            cwd,
            lineage,
            binding_nonce,
            role,
            role_profile,
        })
    }

    fn claim_exited_shell_for_recovery(
        &self,
        attempt: &crate::service::launch_readiness::LaunchAttempt,
    ) -> Result<(), AgentRestartError> {
        let mut mux = self.mux.write();
        let tab = mux.get_tab_mut(&attempt.tab_id).ok_or_else(|| {
            refusal(
                EXIT_RECOVERY_NO_LIVE_SHELL,
                "the Tab disappeared before automatic recovery could claim it".into(),
            )
        })?;
        if !launch_exit_tab_matches(tab, attempt, false) {
            return Err(refusal(
                EXIT_RECOVERY_NO_LIVE_SHELL,
                "the Tab moved on from the exited launch before automatic recovery".into(),
            ));
        }
        tab.agent_booting = true;
        Ok(())
    }

    fn release_exited_shell_recovery_claim(
        &self,
        snap: &TabRestartSnapshot,
        attempt: &crate::service::launch_readiness::LaunchAttempt,
    ) {
        let mut mux = self.mux.write();
        if let Some(tab) = mux.get_tab_mut(&snap.tab_id) {
            if tab.pty_id.as_deref() == Some(attempt.pty_id.as_str())
                && tab.agent_type.is_none()
                && tab.session_binding_nonce.is_none()
                && tab
                    .prior_session_binding_nonces
                    .last()
                    .is_some_and(|binding| binding.nonce == attempt.binding_nonce)
            {
                tab.agent_booting = false;
            }
        }
    }

    /// The exited shell's own stage must never satisfy the in-place readiness wait.
    fn retire_exited_shell_stage(
        &self,
        snap: &TabRestartSnapshot,
        shell: &ExitedShell,
        attempt: Option<&crate::service::launch_readiness::LaunchAttempt>,
    ) -> Result<(), String> {
        {
            let mut mux = self.mux.write();
            let tab = mux
                .get_tab_mut(&snap.tab_id)
                .ok_or_else(|| format!("Tab {} disappeared during recovery", snap.tab_id))?;
            if tab.pty_id.as_deref() != Some(snap.pty_id.as_str())
                || shell.live_generation.is_some_and(|generation| {
                    !self
                        .pty
                        .lock()
                        .session_generation_matches(&snap.pty_id, generation)
                })
            {
                return Err(format!(
                    "Tab {} changed its shell during recovery",
                    snap.tab_id
                ));
            }
            if tab.agent_type.is_some()
                || tab.agent_booting != attempt.is_some()
                || tab.session_binding_nonce != shell.binding_nonce
                || tab.prior_session_binding_nonces != shell.lineage
                || attempt.is_some_and(|attempt| !launch_exit_tab_matches(tab, attempt, true))
            {
                return Err(format!(
                    "Tab {} moved on from the exited launch during recovery",
                    snap.tab_id
                ));
            }
            tab.auto_approve = snap.auto_approve;
            if shell.live_generation.is_some() && self.recovery_shell_has_idle_prompt(&snap.pty_id)
            {
                crate::service::boot_stage::apply_boot_stage(tab, BootStage::ShellReady, None);
            } else if tab.boot_stage == Some(BootStage::AgentReady) {
                crate::service::boot_stage::apply_boot_stage(tab, BootStage::PtyStarting, None);
            }
        }
        crate::service::boot_wait::notify_boot_changed();
        self.emit_state_changed(MuxEmitCause::AgentRestart);
        self.request_curator_reconcile_for_tab(&snap.tab_id);
        Ok(())
    }
}

fn recovery_target(
    recovery: Result<(String, Option<String>), AgentRestartError>,
    fresh_provider: Option<&str>,
) -> Result<(String, Option<String>), AgentRestartError> {
    match recovery {
        Ok(recovery) => Ok(recovery),
        Err(error) => match fresh_provider {
            Some(provider) => Ok((provider.to_string(), None)),
            None => Err(error),
        },
    }
}

#[cfg(test)]
mod general_agent_tests;

#[cfg(test)]
mod tests;
