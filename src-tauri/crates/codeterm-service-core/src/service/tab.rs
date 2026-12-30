//! Tab lifecycle: close, rename, focus.

use super::ServiceContext;
use crate::multiplexer::types::{AgentRole, TabCloseReason, TitleLevel};
use crate::service::session_model::spawn_startup_model_refresh;
use crate::service::session_persist::{self, SessionPersistUrgency};
use crate::service::worker_loss::{busy_worker_close_warnings, BUSY_WORKER_CLOSE_REFUSAL_PREFIX};
use crate::service::MuxEmitCause;
use std::time::{SystemTime, UNIX_EPOCH};

#[path = "tab/lifecycle_exit.rs"]
mod lifecycle_exit;
pub(crate) use lifecycle_exit::clear_explicit_agent_identity;
mod runtime_shutdown;
#[cfg(any(test, feature = "test-support"))]
pub use runtime_shutdown::RuntimeStopOverride;
#[cfg(test)]
#[path = "tab/tests.rs"]
pub mod tests;
#[cfg(any(test, feature = "test-support"))]
pub use lifecycle_exit::clear_agent_identity_for_lifecycle_exit;

mod description;
pub(crate) use description::normalize_optional_tab_description;
pub use description::{
    normalize_tab_description, sanitize_auto_tab_description, task_tab_description,
    MAX_TAB_DESCRIPTION_CHARS,
};
pub const MAX_TAB_TITLE_CHARS: usize = 64;
pub const TAB_TITLE_ERROR: &str =
    "tab title must be one word of at most 64 characters with no whitespace or control characters; put descriptive text in description";
pub const MANUAL_TAB_TITLE_ERROR: &str =
    "tab title must be nonempty, at most 64 characters, and contain no control characters or line breaks";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum TabCloseCleanup {
    Standard,
    KeepPad,
    KeepWorkerLane,
}

pub fn validate_tab_title(title: &str) -> Result<(), String> {
    if title.is_empty()
        || title.chars().count() > MAX_TAB_TITLE_CHARS
        || title.chars().any(|character| {
            character.is_whitespace()
                || character.is_control()
                || matches!(character, '\u{2028}' | '\u{2029}')
        })
    {
        Err(TAB_TITLE_ERROR.to_string())
    } else {
        Ok(())
    }
}

pub fn validate_manual_tab_title(title: &str) -> Result<(), String> {
    if title.trim().is_empty()
        || title.chars().count() > MAX_TAB_TITLE_CHARS
        || title
            .chars()
            .any(|character| character.is_control() || matches!(character, '\u{2028}' | '\u{2029}'))
    {
        Err(MANUAL_TAB_TITLE_ERROR.to_string())
    } else {
        Ok(())
    }
}

/// Prefix on every self-termination refusal so transports can classify it.
pub const SELF_CLOSE_REFUSAL_PREFIX: &str = "self-termination refused";
pub(crate) const UNATTRIBUTED_CLOSE_REFUSAL_PREFIX: &str = "tab close refused";
mod cwd;
mod ownership;
mod remote_close;
pub use remote_close::REMOTE_TAB_CLOSE_REFUSAL_PREFIX;
mod rename_guard;
mod respond_screen;
mod respond_text;
mod scrollback;
mod task_personality;

pub(crate) use rename_guard::refuse_task_bound_rename;

/// A coordinator must not self-terminate. Planner identity comes from the plan
/// graph, not from the structural role.
pub(crate) fn is_coordinator(
    role: Option<AgentRole>,
    role_profile: Option<&str>,
    is_plan_owner: bool,
    is_bound_planner: bool,
) -> bool {
    codeterm_types::agent::role_kind::anchors_team(role, role_profile)
        || is_plan_owner
        || is_bound_planner
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl ServiceContext {
    pub fn release_tab_launch_artifacts(&self, tab_id: &str, provider_id: &str) {
        let closed_tab = [(tab_id.to_string(), provider_id.to_string())];
        super::launch_artifacts::release_closed_tabs(&self.agent_registry, &closed_tab);
    }

    pub(crate) fn tab_launch_artifact_provider(&self, tab_id: &str) -> Option<String> {
        let mux = self.mux.read();
        let canonical = mux
            .resolve_tab_id(tab_id)
            .unwrap_or_else(|| tab_id.to_string());
        mux.get_tab(&canonical)?.agent_type.clone()
    }

    pub(crate) fn prepare_tab_close(
        &self,
        tab_id: &str,
        reason: TabCloseReason,
    ) -> Result<(), String> {
        self.persist_router_before_close(tab_id);
        super::provider_accounts::prepare_tab_close(self, tab_id)?;
        self.pending_delivery_payloads
            .user_sends
            .tab(tab_id)
            .revoked
            .store(true, std::sync::atomic::Ordering::Release);
        self.invalidate_guarded_agent_input(tab_id);
        super::background_work_watch::cancel(self, tab_id);
        crate::flow_trace::cancel_tab(tab_id);
        self.shutdown_tab_agent_runtime(tab_id)?;
        self.deferred_session_bindings.clear(tab_id);

        if let Some((plugin_id, session_id)) = self.tab_chat_backing(tab_id) {
            let _ = self.chatbackend_close(&plugin_id, &session_id);
        }

        log::info!("[tab-close] tab={tab_id} reason={}", reason.label());
        self.record_lifecycle_end(
            tab_id,
            crate::session::lifecycle::LifecycleTransition::Closed {
                reason: reason.label().to_string(),
            },
        );
        self.discard_pending_delivery(tab_id)
            .map_err(|error| format!("pending delivery discard failed: {error}"))?;
        self.release_worker_persona_for_tab(tab_id);
        Ok(())
    }

    pub(crate) fn finish_tab_close(&self, tab_id: &str) -> Result<(), String> {
        self.finish_tab_close_with_cleanup(tab_id, TabCloseCleanup::Standard)
    }

    fn finish_tab_close_with_cleanup(
        &self,
        tab_id: &str,
        cleanup: TabCloseCleanup,
    ) -> Result<(), String> {
        if let Err(error) = self.settle_closed_live_transcript(tab_id, None) {
            log::warn!("[live-transcript] owner {tab_id} close settlement held: {error}");
        }
        if let Err(error) = self.settle_closed_transcript_router(tab_id) {
            log::warn!("[live-transcript] router {tab_id} close settlement held: {error}");
        }
        self.revoke_tab_credential(tab_id);
        super::local_preview::pad_shares::revoke(self, tab_id);
        self.revoke_image_grants(tab_id);
        super::supporter_tab_state::forget_observations(tab_id);
        self.release_managed_tabs(tab_id);
        self.ext::<std::sync::Arc<crate::service::reply_relay::ReplyRelayRegistry>>()
            .close(tab_id);
        if let Some(ports) = self.try_ext::<crate::ports::sentinel::SentinelPorts>() {
            ports.cleanup.cancel_tab_owned_runs(tab_id);
        }
        super::task_files::release_tab(self, tab_id);
        self.cancel_agent_startup_supervision(tab_id);
        let pad_result = if cleanup != TabCloseCleanup::KeepPad {
            self.retire_agent_pad(tab_id)
        } else {
            Ok(())
        };
        self.orchestration().clear_dead_planner_binding(tab_id);
        let owner_worker_close = cleanup == TabCloseCleanup::KeepWorkerLane;
        self.flag_gone_tab(tab_id, epoch_ms(), owner_worker_close);
        if !owner_worker_close {
            self.settle_lanes_held_by_closed_tab(tab_id);
        }
        self.prompt_detector.lock().remove_tab(tab_id);
        crate::service::prompt_answer::forget_tab(tab_id);
        self.forget_permission_auto_confirm(tab_id);
        self.forget_directory_trust(tab_id);
        crate::service::folder_trust_carryover::forget_tab(tab_id);
        crate::service::structured_prompt::clear_tab(tab_id);
        self.remote_workers.forget_orchestrator(tab_id);
        self.forget_receiver_targets_for_tab(tab_id);
        self.dispose_closed_surface_runtimes();
        let payload_result = if self.mux.read().get_tab(tab_id).is_none() {
            super::tab_chat::host_reader::clear(self, tab_id);
            self.pending_delivery_payloads
                .user_sends
                .purge_closed_tab(tab_id)
        } else {
            Ok(())
        };
        payload_result.and(pad_result)
    }

    /// True when `tab_id` is a coordinator (Orchestrator role, plan owner, or
    /// bound Planner) and so must not close itself. Keys off caller identity in
    /// the mux + plan graph, never a display name.
    pub(crate) fn is_self_close_protected(&self, tab_id: &str) -> Result<bool, String> {
        let (role, role_profile) = self
            .mux
            .read()
            .get_tab(tab_id)
            .map(|tab| (tab.role, tab.role_profile.clone()))
            .unwrap_or_default();
        if is_coordinator(role, role_profile.as_deref(), false, false) {
            return Ok(true);
        }
        let probe = self.tab_probe(tab_id);
        self.plan_store
            .coordinator_binding_projection(tab_id, &probe)
            .map_err(|error| error.to_string())
    }

    /// Close a tab on behalf of `caller_tab_id`. Refuses coordinator self-close,
    /// requires caller attribution before closing a coordinator Tab, and makes
    /// an agent caller pass `force` to close a Worker holding in-progress work.
    /// Returns the warnings a human close of such a Worker must surface.
    pub fn close_tab_guarded(
        &self,
        caller_tab_id: Option<&str>,
        target_tab_id: &str,
        force: bool,
    ) -> Result<Vec<String>, String> {
        let (canon_target, canon_caller) = {
            let mux = self.mux.read();
            let target = mux
                .resolve_tab_id(target_tab_id)
                .unwrap_or_else(|| target_tab_id.to_string());
            let caller = caller_tab_id.and_then(|c| mux.resolve_tab_id(c));
            (target, caller)
        };
        if self.is_self_close_protected(&canon_target)? {
            match canon_caller.as_deref() {
                Some(caller) if caller == canon_target => {
                    return Err(format!(
                        "{SELF_CLOSE_REFUSAL_PREFIX}: a coordinator cannot close its own Tab \
                         ({canon_target}) — have your parent or another Tab close it, or move first. \
                         Workers self-close on report+exit."
                    ));
                }
                None => {
                    // An unattributed CLI caller may be any local process, so the
                    // coordinator guard stays; the refusal names the command that works.
                    let team = self
                        .mux
                        .read()
                        .get_tab(&canon_target)
                        .and_then(|tab| tab.team_id.clone());
                    let route = match team {
                        Some(team) => format!(
                            "run `domios team close {team}`, which closes that Team with every \
                             member Tab"
                        ),
                        None => format!(
                            "it has no Team, so release its role with `domios agent unlink --tab \
                             {canon_target}` and close it again"
                        ),
                    };
                    return Err(format!(
                        "{UNATTRIBUTED_CLOSE_REFUSAL_PREFIX}: caller attribution is required to \
                         close coordinator Tab ({canon_target}); {route}, or close the Tab from \
                         the Domios window."
                    ));
                }
                Some(_) => {}
            }
        }
        let assignments = self
            .in_progress_assignments_for_tab(&canon_target)
            .map_err(|error| error.to_string())?;
        let agent_caller = caller_tab_id.is_some_and(|caller| !caller.trim().is_empty());
        if agent_caller && !force && !assignments.is_empty() {
            let lines: Vec<String> = assignments.iter().map(|loss| loss.refusal_line()).collect();
            return Err(format!(
                "{BUSY_WORKER_CLOSE_REFUSAL_PREFIX}: Tab {canon_target} is a Worker with unfinished work: {}. \
                 Rerun with --force to close it; its Orchestrator is then notified with the recovery command.",
                lines.join("; ")
            ));
        }
        if caller_tab_id.is_none() {
            self.close_tab_as_owner(&canon_target)?;
        } else {
            self.close_tab(target_tab_id)?;
        }
        Ok(busy_worker_close_warnings(&canon_target, &assignments))
    }

    /// Warnings for a close that bypassed the caller guard (human surfaces).
    pub fn busy_worker_close_warnings_for(
        &self,
        tab_id: &str,
    ) -> Result<Vec<String>, crate::service::plan::PlanError> {
        Ok(busy_worker_close_warnings(
            tab_id,
            &self.in_progress_assignments_for_tab(tab_id)?,
        ))
    }

    pub async fn close_tab_async(&self, tab_id: &str) -> Result<(), String> {
        self.close_tab_with_reason_async(tab_id, TabCloseReason::User)
            .await
    }

    pub async fn close_tab_with_reason_async(
        &self,
        tab_id: &str,
        reason: TabCloseReason,
    ) -> Result<(), String> {
        let svc = self.clone();
        let tab_id = tab_id.to_string();
        super::blocking::run(move || svc.close_tab_with_reason(&tab_id, reason)).await
    }

    pub fn close_tab(&self, tab_id: &str) -> Result<(), String> {
        self.close_tab_with_reason(tab_id, TabCloseReason::User)
    }

    /// Close a tab, tagging why. A `PolicyWorker` close of a task-owning hidden
    /// worker records a restorable recently-closed entry despite `hidden`.
    pub fn close_tab_with_reason(
        &self,
        tab_id: &str,
        reason: TabCloseReason,
    ) -> Result<(), String> {
        if self.close_bound_worker_executor(tab_id, reason)? {
            return Ok(());
        }
        self.close_tab_with_precondition(tab_id, reason, |_, _| Ok(()))
    }

    pub fn close_tab_with_precondition(
        &self,
        tab_id: &str,
        reason: TabCloseReason,
        validate: impl FnOnce(&crate::multiplexer::state::MultiplexerState, &str) -> Result<(), String>,
    ) -> Result<(), String> {
        self.close_tab_with_teardown(tab_id, reason, validate, || Ok(()), |_, _| Ok(()))
    }

    pub(crate) fn close_tab_with_teardown(
        &self,
        tab_id: &str,
        reason: TabCloseReason,
        validate: impl FnOnce(&crate::multiplexer::state::MultiplexerState, &str) -> Result<(), String>,
        teardown: impl FnOnce() -> Result<(), String>,
        validate_commit: impl FnOnce(
            &mut crate::multiplexer::state::MultiplexerState,
            &str,
        ) -> Result<(), String>,
    ) -> Result<(), String> {
        let tab_id = self
            .mux
            .read()
            .resolve_tab_id(tab_id)
            .unwrap_or_else(|| tab_id.to_string());
        self.close_tab_with_teardown_and_cleanup(
            &tab_id,
            reason,
            |mux, id| {
                validate(mux, id)?;
                mux.reserve_tab_close(id)
            },
            teardown,
            validate_commit,
            TabCloseCleanup::Standard,
        )
    }

    pub(crate) fn close_tab_with_teardown_and_cleanup(
        &self,
        tab_id: &str,
        reason: TabCloseReason,
        reserve: impl FnOnce(
            &mut crate::multiplexer::state::MultiplexerState,
            &str,
        ) -> Result<crate::multiplexer::state::TabCloseReservation, String>,
        teardown: impl FnOnce() -> Result<(), String>,
        validate_commit: impl FnOnce(
            &mut crate::multiplexer::state::MultiplexerState,
            &str,
        ) -> Result<(), String>,
        cleanup: TabCloseCleanup,
    ) -> Result<(), String> {
        let (pre_focus, reservation, provider_id, canonical_tab_id, session_id, curator_meta) = {
            let mut mux = self.mux.write();
            let canonical_tab_id = tab_id.to_string();
            self.remote_teams
                .ensure_tab_lifecycle_available(&canonical_tab_id)?;
            let tab = mux.get_tab(&canonical_tab_id);
            let provider_id = tab.and_then(|tab| tab.agent_type.clone());
            let session_id = tab.and_then(|tab| tab.agent_session_id.clone());
            let curator_meta = Self::closed_tab_curator_meta(tab);
            let cron_owner = tab
                .filter(|tab| {
                    cleanup != TabCloseCleanup::KeepPad
                        && tab.role_profile.as_deref() == Some("curator")
                })
                .and_then(|tab| self.run_watcher.cron_cleanup_owner_for_tab(tab));
            let reservation = reserve(&mut mux, &canonical_tab_id)?;
            if let Some(owner) = cron_owner {
                mux.abort_tab_close(&reservation);
                drop(mux);
                if self.run_watcher.recover_curator_close(self, &owner)? {
                    return Ok(());
                }
                if let Some(policy) = self.role_policy_for_tab(&canonical_tab_id) {
                    return policy.tab_closed(self, &canonical_tab_id);
                }
                return Ok(());
            }
            (
                mux.get_focused_tab_id().map(str::to_string),
                reservation,
                provider_id,
                canonical_tab_id,
                session_id,
                curator_meta,
            )
        };
        // Hookless providers can still be appending usage when the tab goes away.
        self.read_bound_usage_to_eof(tab_id);
        self.disarm_usage_follow(tab_id);
        let role_policy = self.role_policy_for_tab(&canonical_tab_id);
        let _neighbor_mutation = match self
            .neighbors()
            .prepare_neighbor_root_close(&canonical_tab_id)
        {
            Ok(mutation) => mutation,
            Err(error) => {
                self.mux.write().abort_tab_close(&reservation);
                return Err(error);
            }
        };
        if let Err(error) =
            teardown().and_then(|()| self.prepare_tab_close(&canonical_tab_id, reason))
        {
            self.mux.write().abort_tab_close(&reservation);
            return Err(error);
        }
        let (close_result, history_batch, utility_shells) = {
            let mut mux = self.mux.write();
            if let Err(error) = validate_commit(&mut mux, &canonical_tab_id) {
                mux.abort_tab_close(&reservation);
                return Err(error);
            }
            let utility_shells = mux.owned_utility_shells(&canonical_tab_id);
            let result = mux.close_reserved_tab_with_reason(reservation, reason);
            (result, mux.take_closed_history_batch(), utility_shells)
        };
        if let Some(batch) = history_batch {
            let evicted = batch.persist_on_blocking_thread_collect_evicted();
            self.retire_evicted_transcript_owners(&evicted);
            self.forget_evicted_tab_todos(evicted);
            crate::service::tab_chat::closed_transcript::forget_evicted(self);
        }
        let pty_ids = close_result?;
        crate::service::agent_runtime::login::close_cli(self, &canonical_tab_id);
        self.neighbors()
            .forget_neighbor_restore_wake(&canonical_tab_id);
        super::team_template_remote::release_hosting_lease(&canonical_tab_id);
        if let Err(error) = self.settle_closed_durable_deliveries(&canonical_tab_id) {
            log::error!("[agent-delivery] closed recipient settlement failed tab={canonical_tab_id}: {error}");
        }
        if let Some(policy) = role_policy {
            if let Err(error) = policy.tab_closed(self, &canonical_tab_id) {
                log::error!("[tab-close] role settlement {canonical_tab_id}: {error}");
            }
        }
        if let Err(error) = self.cancel_utility_timeout(&canonical_tab_id) {
            log::error!("[utility-timeout] closed shell deadline cleanup failed: {error}");
        }
        crate::service::prompt_resolution::clear_tab_prompt(None);
        crate::service::launch_readiness::owner_prompt_cleared(&canonical_tab_id);
        if let (Some(provider_id), Some(session_id)) =
            (provider_id.as_deref(), session_id.as_deref())
        {
            crate::service::integration_silence::clear_hook_binding_fallback_session(
                provider_id,
                session_id,
            );
        }
        let post_focus = self.mux.read().get_focused_tab_id().map(str::to_string);
        self.kill_ptys(&pty_ids);
        for shell in utility_shells {
            if let Err(error) = self.cancel_utility_timeout(&shell) {
                log::error!("[utility-timeout] closed shell deadline cleanup failed: {error}");
            }
            self.forget_utility_command(&shell);
            if let Err(error) = self.finish_tab_close(&shell) {
                log::error!("[tab-close] utility shell {shell} cleanup failed: {error}");
            }
        }
        self.forget_utility_command(&canonical_tab_id);
        if let Some(provider_id) = provider_id {
            self.release_tab_launch_artifacts(&canonical_tab_id, &provider_id);
        }
        self.finish_tab_close_with_cleanup(&canonical_tab_id, cleanup)?;
        self.retire_public_send_launch(&canonical_tab_id);
        self.reap_orphaned_startup_teams();
        self.retire_closed_tab_notifications(&canonical_tab_id);
        self.remove_prompt_suggestion(&canonical_tab_id);
        self.release_bridge_threads(&canonical_tab_id);
        session_persist::persist_session_after_close(self);
        self.emit_state_changed(MuxEmitCause::TabLifecycle);
        self.request_curator_reconcile_for_closed_tab(&canonical_tab_id, curator_meta);
        if pre_focus != post_focus {
            if let Some(new) = post_focus {
                self.emit_tab_focus_changed(&new);
            }
        }
        super::provider_accounts::tab_closed(self, &canonical_tab_id);
        Ok(())
    }

    pub fn rename_tab(&self, tab_id: &str, title: &str) -> Result<(), String> {
        validate_manual_tab_title(title)?;
        {
            let mux = self.mux.read();
            let tab = mux
                .get_tab(tab_id)
                .ok_or_else(|| format!("Tab not found: {tab_id}"))?;
            refuse_task_bound_rename(tab_id, tab.task_binding.as_ref())?;
        }
        let applied = {
            let mut mux = self.mux.write();
            mux.rename_tab(tab_id, title)?;
            mux.get_tab(tab_id)
                .map_or_else(|| title.to_string(), |tab| tab.title.clone())
        };
        self.emit_tab_title_pinned(tab_id, &applied);
        self.emit_state_changed(MuxEmitCause::Title);
        session_persist::persist_session_after_mutation(self, SessionPersistUrgency::Prompt)?;
        Ok(())
    }

    pub fn set_tab_title(&self, tab_id: &str, title: &str) -> Result<(), String> {
        validate_tab_title(title)?;
        self.mux
            .write()
            .rename_tab_at_level(tab_id, title, TitleLevel::Agent)?;
        self.emit_state_changed(MuxEmitCause::Title);
        let _ =
            session_persist::persist_session_after_mutation(self, SessionPersistUrgency::Prompt);
        Ok(())
    }

    pub fn set_tab_description(&self, tab_id: &str, description: &str) -> Result<(), String> {
        let description = normalize_tab_description(description)?;
        self.mux.write().set_tab_description(tab_id, description)?;
        self.emit_state_changed(MuxEmitCause::TabMetadata);
        let _ =
            session_persist::persist_session_after_mutation(self, SessionPersistUrgency::Prompt);
        Ok(())
    }

    pub fn update_task_tab_description(
        &self,
        tab_id: &str,
        description: &str,
    ) -> Result<bool, String> {
        let description = normalize_tab_description(description)?;
        let mut mux = self.mux.write();
        if mux.get_tab(tab_id).is_none() {
            return Ok(false);
        }
        let updated = mux.update_task_tab_description(tab_id, description)?;
        drop(mux);
        if !updated {
            return Ok(false);
        }
        self.emit_state_changed(MuxEmitCause::TabMetadata);
        let _ =
            session_persist::persist_session_after_mutation(self, SessionPersistUrgency::Prompt);
        Ok(true)
    }

    pub fn assign_task_tab_description(
        &self,
        tab_id: &str,
        description: &str,
    ) -> Result<bool, String> {
        let description = normalize_tab_description(description)?;
        let mut mux = self.mux.write();
        if mux.get_tab(tab_id).is_none() {
            return Ok(false);
        }
        let updated = mux.assign_task_tab_description(tab_id, description)?;
        drop(mux);
        if !updated {
            return Ok(false);
        }
        self.emit_state_changed(MuxEmitCause::TabMetadata);
        let _ =
            session_persist::persist_session_after_mutation(self, SessionPersistUrgency::Prompt);
        Ok(true)
    }

    pub fn focus_tab(&self, tab_id: &str) -> Result<(), String> {
        self.mux.read().require_focusable_tab(tab_id)?;
        self.ext::<std::sync::Arc<crate::user_last_activity::UserLastActivity>>()
            .mark();
        focus_tab_hot_path(
            &self.mux,
            tab_id,
            |focused| self.emit_tab_focus_changed(focused),
            || self.schedule_focused_tab_model_refresh(),
        )?;
        self.wake_opened_tab(tab_id);
        Ok(())
    }

    /// A tab someone opened wakes from lazy restore off the request path.
    pub(super) fn wake_opened_tab(&self, tab_id: &str) {
        let resolved = self.mux.read().resolve_tab_id(tab_id);
        if let Some(id) = resolved.as_deref() {
            super::lazy_restore::clear_recovered_removed_chatbackend_for_tab(self, id);
        }
        let eligible = resolved.as_deref().is_some_and(|id| {
            self.mux
                .read()
                .get_tab(id)
                .is_some_and(super::lazy_restore::wake_on_open_eligible)
        });
        let wake_target = resolved.clone().filter(|id| {
            eligible
                || super::agent_lifecycle::sleep_transition::is_active(
                    self.ext::<super::agent_lifecycle::RestartTracker>(),
                    id,
                )
        });
        if let Some(target) =
            wake_target.filter(|id| !super::restore_admission::owns_startup_restore(self, id))
        {
            let service = self.clone();
            crate::async_runtime::spawn_blocking(move || {
                if let Err(reason) = service.wake_tab_on_open(&target) {
                    log::warn!("[tab-focus] wake failed tab={target}: {reason}");
                }
            });
        } else if let Some(target) = resolved {
            super::agent_runtime::restore::try_recover_if_store_reachable(self, &target);
        }
    }

    pub fn link_pty(&self, tab_id: &str, pty_id: String) -> Result<String, String> {
        let claim = self.pty_ownership.acquire(tab_id)?;
        Ok(self
            .link_pty_with_claim(&claim, tab_id, pty_id, false)
            .pty_id)
    }

    pub fn link_pty_with_claim(
        &self,
        claim: &crate::service::pty_ownership::TabPtyClaim,
        tab_id: &str,
        pty_id: String,
        launch_owned: bool,
    ) -> crate::service::pty_ownership::PtySelection {
        self.link_pty_with_admission(
            claim,
            tab_id,
            pty_id,
            launch_owned,
            |selected| self.seed_pending_scrollback_before_link(tab_id, selected),
            |_, _| Ok(()),
        )
    }

    pub fn clear_tab_restored_flag(&self, tab_id: &str) {
        let mut mux = self.mux.write();
        if let Some(tab) = mux.get_tab_mut(tab_id) {
            tab.restored_from_snapshot = false;
        }
    }

    pub(crate) fn invalidate_guarded_agent_input(&self, tab_id: &str) {
        let pty_id = self
            .mux
            .read()
            .get_tab(tab_id)
            .and_then(|tab| tab.pty_id.clone());
        if let Some(pty_id) = pty_id {
            let gate = self.pty.lock().guarded_input_gate(&pty_id);
            if let Some(gate) = gate {
                gate.invalidate();
            }
        }
    }

    pub fn reconcile_authenticated_agent_input(&self, tab_id: &str) {
        if let Err(error) = self.bind_authenticated_durable_deliveries(tab_id) {
            log::error!(
                "[agent-delivery] authenticated launch binding failed tab={tab_id}: {error}"
            );
        }
        let pty_id = self.mux.read().get_tab(tab_id).and_then(|tab| {
            tab.launch_session_authenticated()
                .then(|| tab.pty_id.clone())
                .flatten()
        });
        if let Some(pty_id) = pty_id {
            let _ = self.pty.lock().rearm_guarded_input(&pty_id);
            crate::service::boot_wait::notify_boot_changed();
            self.reconcile_boot_stage_with_session_binding(tab_id);
            if let Ok(authority) = self.user_send_authority(tab_id) {
                self.latch_user_authority_ready(&authority);
            }
            self.wake_parked_user_send(tab_id);
            self.wake_agent_deliveries_on_state_change(tab_id);
        }
        // An Orchestrator proving its launch is the moment its Team can take Blueprints.
        crate::service::team_template_payload::settle_automation_for_tab(self, tab_id);
    }

    /// Boot path: refresh model once for every tab that already has an
    /// agent_type. Snapshot restore brings these back without a fresh
    /// `set_tab_agent_type` transition, so the per-set hook never fires.
    /// Also kicks the global focused-tab model poller — one thread total.
    pub fn kick_off_pollers_for_existing_agents(&self) {
        let restored: Vec<(String, String, bool)> = {
            let mux = self.mux.read();
            mux.snapshot()
                .tabs
                .values()
                .filter_map(|p| {
                    p.agent_type
                        .clone()
                        .map(|t| (p.id.clone(), t, p.agent_session_id.is_none()))
                })
                .collect()
        };
        let mut model_refreshes = Vec::with_capacity(restored.len());
        for (tab_id, agent_id, needs_session) in restored {
            if needs_session {
                let mut mux = self.mux.write();
                if let Some(tab) = mux.get_tab_mut(&tab_id) {
                    if tab.agent_session_id.is_none() && tab.agent_set_at.is_none() {
                        tab.agent_set_at = Some(std::time::Instant::now());
                    }
                }
            }
            let seeded = {
                use crate::agent::offline_state_classifier::{
                    AgentLiveState, TabVerdict, TimelineState,
                };
                let idle: AgentLiveState = TabVerdict {
                    state: TimelineState::Idle,
                    subtype: None,
                }
                .into();
                let mut mux = self.mux.write();
                match mux.get_tab_mut(&tab_id) {
                    Some(tab) if tab.agent_type.is_some() && tab.agent_state.is_none() => {
                        tab.agent_state = Some(idle);
                        true
                    }
                    _ => false,
                }
            };
            if seeded {
                self.emit_state_changed(MuxEmitCause::SessionBinding);
            }
            self.kick_off_session_name_detection(&tab_id, &agent_id);
            model_refreshes.push((tab_id, agent_id));
        }
        let svc = self.clone();
        if let Err(error) = spawn_startup_model_refresh(move || {
            for (tab_id, agent_id) in model_refreshes {
                svc.refresh_session_model_once(&tab_id, &agent_id);
            }
        }) {
            log::warn!("[session-model] failed to start restored-tab refresh: {error}");
        }
        self.heal_recovery_state_if_ready();
        self.start_focused_tab_model_poller();
    }

    /// Poll the screen for the provider's session display name once the agent
    /// is settled. Stops as soon as a name is found (or after a budget) so
    /// the regex doesn't spin on every output chunk. See AgentProvider::
    /// extract_session_name; Claude returns "vivid-bhabha-1234" etc. (#99).
    pub(crate) fn kick_off_session_name_detection(&self, tab_id: &str, agent_id: &str) {
        if tab_id.is_empty() || agent_id.is_empty() {
            return;
        }
        if !self
            .agent_registry
            .with_provider(agent_id, |p| p.supports_session_name_detection())
            .unwrap_or(false)
        {
            return;
        }
        let svc = self.clone();
        let tab_id = tab_id.to_string();
        let agent_id = agent_id.to_string();
        std::thread::spawn(move || {
            let step = std::time::Duration::from_millis(750);
            // 30 attempts × 750ms = ~22s — same magnitude as readiness strategy, long enough for the splash to settle on slow hosts.
            for _ in 0..30u32 {
                std::thread::sleep(step);
                let (pty_id, already, current_agent) = {
                    let mux = svc.mux.read();
                    let Some(p) = mux.get_tab(&tab_id) else {
                        return;
                    };
                    (
                        p.pty_id.clone(),
                        p.agent_session_name.clone(),
                        p.agent_type.clone(),
                    )
                };
                if already.is_some() {
                    return;
                }
                if current_agent.as_deref() != Some(agent_id.as_str()) {
                    return;
                }
                let Some(pty_id) = pty_id else { continue };
                let screen = svc
                    .screen_state
                    .get_screen_text(&pty_id)
                    .unwrap_or_default();
                if screen.is_empty() {
                    continue;
                }
                let name = svc
                    .agent_registry
                    .with_provider(&agent_id, |p| p.extract_session_name(&screen))
                    .flatten();
                if let Some(name) = name {
                    let mut mux = svc.mux.write();
                    if let Some(p) = mux.get_tab_mut(&tab_id) {
                        if p.agent_type.as_deref() == Some(agent_id.as_str())
                            && p.agent_session_name.is_none()
                        {
                            log::info!(
                                "[session-name] tab={} captured {} (provider={})",
                                tab_id,
                                name,
                                agent_id,
                            );
                            p.agent_session_name = Some(name);
                            drop(mux);
                            svc.emit_state_changed(MuxEmitCause::Title);
                        }
                    }
                    return;
                }
            }
        });
    }

    pub(crate) fn replay_inbound_buffer(&self, tab_id: &str, new_type: &str) {
        let queued = crate::bridge::inbound_buffer::drain(tab_id);
        if queued.is_empty() {
            return;
        }
        let service = self.clone();
        let tab_id = tab_id.to_string();
        let new_type = new_type.to_string();
        crate::async_runtime::spawn_blocking(move || {
            log::debug!(
                "[bridge] admitting {} buffered messages tab={} provider={}",
                queued.len(),
                tab_id,
                new_type
            );
            let mut messages = queued.into_iter();
            while let Some(message) = messages.next() {
                if let Err(error) = super::messenger::Messenger::restore_framed_delivery(&message)
                    .and_then(|frame| service.deliver_framed_input(&tab_id, frame))
                {
                    log::warn!("[bridge] buffered message admission held tab={tab_id}: {error}");
                    crate::bridge::inbound_buffer::push(&tab_id, message);
                    for remaining in messages {
                        crate::bridge::inbound_buffer::push(&tab_id, remaining);
                    }
                    break;
                }
            }
        });
    }

    /// Set chat view state on a tab.
    pub fn set_chat_view(&self, tab_id: &str, enabled: bool) {
        if let Some(tab) = self.mux.write().get_tab_mut(tab_id) {
            tab.chat_view = enabled;
        }
    }

    /// Default prompt navigation: arrow down + Enter (standard ANSI).
    fn default_prompt_response(&self, option_index: usize) -> Vec<Vec<u8>> {
        let mut steps = Vec::new();
        for _ in 0..option_index {
            steps.push(b"\x1b[B".to_vec());
        }
        steps.push(b"\r".to_vec());
        steps
    }

    /// Clear pending_prompt state without sending anything to PTY.
    /// Used for test cleanup and state reset.
    pub fn clear_prompt(&self, tab_id: &str) -> Result<(), String> {
        if let Some(identity) = self.clear_pending_prompt(tab_id) {
            self.resolve_prompt_notifications(tab_id, &identity);
        }
        // Reset PromptDetector state so next inject is accepted (not blocked by same_options check)
        self.prompt_detector.lock().clear(tab_id);
        self.emit_state_changed(MuxEmitCause::Prompt);
        Ok(())
    }

    pub fn respond_prompt(
        &self,
        tab_id: &str,
        value: &str,
    ) -> Result<RespondPromptOutcome, String> {
        self.respond_prompt_inner(tab_id, value, None)
    }

    pub fn respond_prompt_with_identity(
        &self,
        tab_id: &str,
        value: &str,
        identity: &codeterm_types::pty::PromptIdentity,
    ) -> Result<RespondPromptOutcome, String> {
        self.respond_prompt_inner(tab_id, value, Some(identity))
    }

    fn respond_prompt_inner(
        &self,
        tab_id: &str,
        value: &str,
        expected_identity: Option<&codeterm_types::pty::PromptIdentity>,
    ) -> Result<RespondPromptOutcome, String> {
        if let Some(result) = super::agent_runtime::prompt_answers::respond_blocking(
            self,
            tab_id,
            value,
            expected_identity,
        ) {
            return result;
        }
        if let Some(result) = crate::service::permission_decision::respond_with_identity(
            self,
            tab_id,
            value,
            expected_identity,
        ) {
            return result.map(|_| RespondPromptOutcome::Structured);
        }
        let Some(tab) = self.mux.read().get_tab(tab_id).cloned() else {
            return Err(format!("Tab not found: {}", tab_id));
        };
        let response_identity = tab.prompt_identity();
        if let Some(expected) = expected_identity {
            let current_identity = tab.prompt_identity();
            if current_identity.as_ref() != Some(expected) {
                return Ok(RespondPromptOutcome::StalePrompt);
            }
        }
        let structured_prompt = crate::service::structured_prompt::pending_for_tab(tab_id);
        if tab
            .pending_prompt_kind
            .is_some_and(|kind| kind.is_structured())
            && structured_prompt.is_none()
        {
            return Ok(RespondPromptOutcome::StalePrompt);
        }
        if let Some(expected) = expected_identity {
            if expected.kind.is_structured() {
                let current_identity = structured_prompt.as_ref().map(|prompt| {
                    codeterm_types::pty::PromptIdentity::new(
                        crate::service::structured_prompt::kind_for_tab(tab_id),
                        prompt,
                    )
                });
                if current_identity.as_ref() != Some(expected) {
                    return Ok(RespondPromptOutcome::StalePrompt);
                }
            } else if structured_prompt.is_some() {
                return Ok(RespondPromptOutcome::StalePrompt);
            }
        }
        if structured_prompt.is_some() {
            let Some(result) = crate::service::structured_prompt::respond(self, tab_id, value)
            else {
                return Ok(RespondPromptOutcome::StalePrompt);
            };
            match result? {
                crate::service::structured_prompt::StructuredResponse::Advanced => {}
                crate::service::structured_prompt::StructuredResponse::Answered {
                    option_index,
                } => {
                    if let Some(identity) = response_identity.as_ref() {
                        self.answer_prompt_notifications(
                            tab_id,
                            identity,
                            option_index,
                            "tab_respond",
                        );
                    }
                }
            }
            self.emit_state_changed(MuxEmitCause::Prompt);
            return Ok(RespondPromptOutcome::Structured);
        }
        let Some(option_index) = value
            .parse::<usize>()
            .ok()
            .and_then(|index| index.checked_sub(1))
        else {
            return Ok(RespondPromptOutcome::InvalidOption);
        };

        if structured_prompt
            .as_ref()
            .or(tab.pending_prompt.as_ref())
            .is_some_and(|prompt| prompt.multi_select == Some(true))
        {
            return Ok(RespondPromptOutcome::InvalidOption);
        }
        let pending_option_count = structured_prompt
            .as_ref()
            .map(|prompt| prompt.options.len())
            .or_else(|| {
                tab.pending_prompt
                    .as_ref()
                    .map(|prompt| prompt.options.len())
            });
        if pending_option_count.is_some_and(|count| option_index >= count) {
            return Ok(RespondPromptOutcome::InvalidOption);
        }

        let Ok(pty_id) = self.resolve_pty_id(tab_id) else {
            return Ok(RespondPromptOutcome::NoPty);
        };
        let screen = {
            self.screen_state
                .get_screen_text(&pty_id)
                .unwrap_or_default()
        };
        let steps = match respond_screen::response_steps(
            &self.agent_registry,
            tab.agent_type.as_deref(),
            &screen,
            option_index,
            expected_identity,
            || self.default_prompt_response(option_index),
        ) {
            Ok(steps) => steps,
            Err(outcome) => {
                log::debug!("[respond_prompt] Tab {} refused: {:?}", tab_id, outcome);
                return Ok(outcome);
            }
        };
        let fence = self.prompt_answer_fence(tab_id, &tab, &pty_id);
        if self.write_claimed_prompt_answer(tab_id, fence, steps)
            != crate::service::prompt_answer::ClaimVerdict::Granted
        {
            return Ok(RespondPromptOutcome::StalePrompt);
        }
        self.mark_prompt_responded(tab_id, option_index, response_identity.as_ref());
        self.emit_state_changed(MuxEmitCause::Prompt);
        Ok(RespondPromptOutcome::Sent)
    }

    pub fn clear_pending_prompt(
        &self,
        tab_id: &str,
    ) -> Option<codeterm_types::pty::PromptIdentity> {
        let mut mux = self.mux.write();
        let tab = mux.get_tab_mut(tab_id)?;
        let resolved_pty = tab.pending_prompt.as_ref().and(tab.pty_id.clone());
        let identity = crate::service::prompt_resolution::clear_tab_prompt(Some(tab));
        drop(mux);
        crate::service::permission_decision::clear_tab(tab_id);
        if let Some(pty_id) = resolved_pty {
            self.release_prompt_waiting(tab_id, &pty_id);
        }
        crate::service::launch_readiness::owner_prompt_cleared(tab_id);
        self.release_boot_owner_prompt(tab_id);
        identity
    }

    /// A resolved prompt no longer holds its PTY in Waiting; the next output
    /// re-derives Working from real activity.
    fn release_prompt_waiting(&self, tab_id: &str, pty_id: &str) {
        use crate::agent::status::TabStatus;
        let released = {
            let mut tracker = self.agent_tracker.lock();
            let waiting = tracker.get_status_if_tracked(pty_id) == Some(TabStatus::Waiting);
            if waiting {
                tracker.set_idle(pty_id);
            }
            waiting
        };
        if released {
            let now = self.reconciled_tab_status_for_id(tab_id, TabStatus::Idle);
            self.emit_tab_status_if_changed(pty_id, TabStatus::Waiting, now);
            crate::service::pty_io::submit_transaction::notify_submit_cycle_status_transition(
                pty_id,
                TabStatus::Waiting,
                TabStatus::Idle,
            );
        }
    }

    fn mark_prompt_responded(
        &self,
        tab_id: &str,
        option_index: usize,
        identity: Option<&codeterm_types::pty::PromptIdentity>,
    ) {
        if let Some(identity) = identity {
            self.answer_prompt_notifications(tab_id, identity, option_index, "tab_respond");
            if identity.kind.is_structured() {
                self.push_structured_prompt(tab_id, None);
            }
        }
        if let Some(identity) = self.clear_pending_prompt(tab_id) {
            self.resolve_prompt_notifications(tab_id, &identity);
            if crate::service::folder_trust_carryover::should_schedule_owner_clear(Some(
                identity.kind,
            )) {
                let agent_type = self
                    .mux
                    .read()
                    .get_tab(tab_id)
                    .and_then(|tab| tab.agent_type.clone());
                if let Some(agent_type) = agent_type {
                    crate::service::folder_trust_carryover::owner_trust_prompt_cleared(
                        self.clone(),
                        tab_id,
                        &agent_type,
                    );
                }
            }
        }
        self.prompt_detector.lock().mark_responded(tab_id);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RespondPromptOutcome {
    Sent,
    Structured,
    StalePrompt,
    PromptNotOnScreen,
    NoPty,
    InvalidOption,
}

#[cfg(test)]
#[path = "tab/respond_prompt_tests.rs"]
mod respond_prompt_tests;

pub(crate) fn focus_tab_hot_path(
    mux: &crate::multiplexer::commands::MuxState,
    tab_id: &str,
    emit_focus_changed: impl FnOnce(&str),
    schedule_model_refresh: impl FnOnce(),
) -> Result<(), String> {
    mux.write().set_focused_tab(tab_id)?;
    emit_focus_changed(tab_id);
    schedule_model_refresh();
    Ok(())
}

#[cfg(test)]
mod self_close_tests;

#[cfg(test)]
mod launch_artifact_close_tests;

#[cfg(test)]
mod tab_title_tests;

#[cfg(test)]
mod failed_relaunch_tests;

#[path = "tab/runtime_prompt.rs"]
mod runtime_prompt;
