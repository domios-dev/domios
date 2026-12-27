use super::{RestartOutcome, TabRestartSnapshot};
use crate::agent::provider::ProviderTransport;
use crate::multiplexer::types::{
    ContextEpochTransport, RestorableLaunchParameters, Tab, TabBacking,
};
use crate::prelude::*;
use crate::service::{agent_runtime, provider_handoff, ServiceContext, SpawnAgentParams};

pub mod general;
pub mod input;
pub mod model;
pub mod operations;
#[cfg(test)]
use input::finalize_retired_source_handoff;
use input::{finalize_retired_source_handoff_with_outcome, prepare_handoff, SwitchHandoffMode};
use model::{
    is_asleep_restored_runtime, switch_attempt_error, switch_preflight_error, switch_restart_error,
    HandoffRoute, TargetRoute,
};
pub use operations::{
    AcceptedProviderSwitch, ProviderSwitchOperations, ProviderSwitchRequest, ProviderSwitchStatus,
};

#[cfg(test)]
mod forced_interrupt_tests;
#[cfg(test)]
mod retained_visit_tests;
#[cfg(test)]
mod roundtrip_tests;
#[cfg(test)]
mod tests;

pub use codeterm_wire::api_contracts::ProviderSwitchOutcome;

struct SwitchBindingCleanup<'a> {
    service: &'a ServiceContext,
    tab_id: &'a str,
    interrupt_on_failure: bool,
    preserve: bool,
}

impl Drop for SwitchBindingCleanup<'_> {
    fn drop(&mut self) {
        if self.preserve || !operations::owns_target(self.service, self.tab_id) {
            return;
        }
        self.service.clear_runtime_restart_binding(self.tab_id);
        if self.interrupt_on_failure {
            if let Err(error) = self.service.signal_worker_interruption(
                self.tab_id,
                crate::service::worker_interruption::WorkerInterruptionEvent::ForcedContextReset,
            ) {
                log::error!("[worker-interruption] signal failed: {error}");
            }
        }
    }
}

pub trait ProviderSwitchExt {
    fn provider_switch_sessions(
        &self,
        tab_id: &str,
        target: &str,
        profile: Option<&str>,
    ) -> Result<Vec<model::ReturnCandidate>, String>;
    fn switch_provider_in_place(
        &self,
        tab_id: &str,
        target: &str,
        requested_model: Option<String>,
        effort: Option<String>,
        launch_profile: Option<String>,
        force: bool,
    ) -> Result<ProviderSwitchOutcome, String>;
    fn switch_provider_in_place_selected(
        &self,
        tab_id: &str,
        request: ProviderSwitchRequest,
    ) -> Result<ProviderSwitchOutcome, String>;
    fn retire_provider_switch_input(&self, tab: &str) -> Result<(), String>;
    fn archive_provider_switch_source(&self, tab_id: &str, source: &Tab) -> Result<(), String>;
    fn archive_provider_switch_source_with_flush(
        &self,
        tab_id: &str,
        source: &Tab,
        fallback_flush: Option<agent_runtime::SwitchFallbackMirror>,
    ) -> Result<(), String>;
    fn archive_provider_switch_source_for_retirement(
        &self,
        tab_id: &str,
        source: &Tab,
        fallback_flush: Option<agent_runtime::SwitchFallbackMirror>,
        has_shown_rows: bool,
    ) -> Result<(), String>;
    fn provider_switch_idle(&self, tab_id: &str, route: TargetRoute) -> bool;
    fn provider_switch_launch(
        &self,
        snap: &TabRestartSnapshot,
        route: TargetRoute,
        input: &crate::service::restored_launch::RestoredFreshLaunchInput,
        prepared: Option<crate::service::orchestrator::PreparedAgentCommand>,
        carry_required: bool,
        force: bool,
    ) -> Result<(String, Tab), String>;
    fn provider_switch_route(
        &self,
        source: &str,
        target: &str,
        tab: &Tab,
    ) -> Result<HandoffRoute, String>;
    fn provider_switch_auth_preflight(&self, target: &str) -> Result<(), String>;
}

impl ProviderSwitchExt for ServiceContext {
    fn provider_switch_sessions(
        &self,
        tab_id: &str,
        target: &str,
        profile: Option<&str>,
    ) -> Result<Vec<model::ReturnCandidate>, String> {
        let tab = {
            let mux = self.mux.read();
            let id = mux
                .resolve_tab_id(tab_id)
                .ok_or("provider_switch_not_found: tab not found")?;
            mux.get_tab(&id)
                .cloned()
                .ok_or("provider_switch_not_found: tab not found")?
        };
        let selection = model::resolve_return(self, &tab, target, profile)?;
        let candidates = if model::has_resumable_visit_history(self, target, selection.transport) {
            let context = selection.context(&tab, target, profile, None);
            model::return_visits(&tab.context_epoch_archives, &context)?
                .into_iter()
                .filter_map(|archive| {
                    let visit = archive.visit.as_ref()?;
                    Some(model::ReturnCandidate {
                        session_id: archive.session_id.clone(),
                        model: visit.model.clone(),
                        session_name: visit.session_name.clone(),
                        last_used_ms: visit.last_used_ms,
                    })
                })
                .collect()
        } else {
            Vec::new()
        };
        if !self.mux.read().get_tab(&tab.id).is_some_and(|current| {
            operations::source_matches(&tab, current)
                && tab.context_epoch_archives == current.context_epoch_archives
                && crate::service::agent_runtime::launch_profile::of_tab(&tab)
                    == crate::service::agent_runtime::launch_profile::of_tab(current)
        }) {
            return Err("provider_switch_superseded: tab changed while listing sessions".into());
        }
        Ok(candidates)
    }
    fn switch_provider_in_place(
        &self,
        tab_id: &str,
        target: &str,
        requested_model: Option<String>,
        effort: Option<String>,
        launch_profile: Option<String>,
        force: bool,
    ) -> Result<ProviderSwitchOutcome, String> {
        self.switch_provider_in_place_selected(
            tab_id,
            ProviderSwitchRequest {
                provider: target.into(),
                model: requested_model,
                reasoning_effort: effort,
                launch_profile,
                resume_session_id: None,
                expect_latest: false,
                expected_source: None,
                force,
            },
        )
    }

    fn switch_provider_in_place_selected(
        &self,
        tab_id: &str,
        request: ProviderSwitchRequest,
    ) -> Result<ProviderSwitchOutcome, String> {
        let ProviderSwitchRequest {
            provider,
            model: requested_model,
            reasoning_effort: effort,
            launch_profile,
            resume_session_id: requested_session,
            expect_latest,
            expected_source,
            force,
        } = request;
        let target = provider.as_str();
        if let Some(refusal) = self.tab_write_lock(tab_id) {
            return Err(refusal.to_string());
        }
        let mut tab = {
            let mux = self.mux.read();
            let id = mux
                .resolve_tab_id(tab_id)
                .ok_or("provider_switch_not_found: tab not found")?;
            mux.get_tab(&id)
                .cloned()
                .ok_or("provider_switch_not_found: tab not found")?
        };
        let sends = self.hold_sends_for_provider_switch(&tab.id)?;
        if !operations::admitted_source_matches(&tab) {
            return Err("provider_switch_superseded: admitted source authority changed".into());
        }
        if expected_source.as_ref().is_some_and(|expected| {
            tab.agent_type.as_deref() != Some(expected.provider.as_str())
                || tab.agent_session_id != expected.session_id
                || tab.session_binding_nonce != expected.nonce
        }) {
            return Err(
                "provider_switch_superseded: source session changed; reopen the switch dialog"
                    .into(),
            );
        }
        let _ownership = operations::own_source(&tab);
        let source = tab
            .agent_type
            .as_deref()
            .ok_or("provider_switch_no_agent: tab has no provider")?;
        if crate::service::general_agent::is_general_agent(&tab) {
            crate::service::general_agent::validate_general_agent_provider(
                &self.agent_registry,
                target,
                launch_profile.as_deref(),
            )?;
        }
        let route = self.provider_switch_route(source, target, &tab)?;
        if let TabBacking::ChatBackend {
            plugin_id,
            session_id,
        } = &tab.backing
        {
            if plugin_id != source
                || tab.agent_session_id.as_deref() != Some(session_id.as_str())
                || session_id.is_empty()
            {
                return Err("provider_switch_binding_refused: source runtime session identity is inconsistent".into());
            }
        }
        let _general_claim = self.claim_general_provider_switch(&tab)?;
        let booting = tab.agent_booting && !is_asleep_restored_runtime(&tab);
        model::require_idle(
            self.provider_switch_idle(&tab.id, route.source),
            force,
            booting,
        )?;
        self.require_background_work_safe(&tab.id, force)
            .map_err(|error| switch_restart_error("provider_switch_background_work", error))?;
        let declares_launch_profiles = self
            .agent_registry
            .with_provider(target, |provider| {
                provider
                    .agent_runtime()
                    .is_some_and(|capability| capability.launch_profiles.is_some())
            })
            .unwrap_or(false);
        let selection = model::resolve_return(self, &tab, target, launch_profile.as_deref())?;
        let target_account = selection.account.clone();
        let target_namespace = selection.namespace.clone();
        let resumable_target =
            model::has_resumable_visit_history(self, target, selection.transport);
        let return_target = if resumable_target || requested_session.is_some() || expect_latest {
            model::return_visit(
                &tab.context_epoch_archives,
                &selection.context(
                    &tab,
                    target,
                    launch_profile.as_deref(),
                    requested_session.as_deref(),
                ),
            )?
            .cloned()
        } else {
            None
        };
        if expect_latest {
            if requested_session.is_none() {
                return Err(
                    "provider_switch_resume_unverified: expected latest session is missing".into(),
                );
            }
            let latest = model::return_visit(
                &tab.context_epoch_archives,
                &selection.context(&tab, target, launch_profile.as_deref(), None),
            )?;
            if latest.map(|archive| archive.session_id.as_str())
                != return_target
                    .as_ref()
                    .map(|archive| archive.session_id.as_str())
            {
                return Err(
                    "provider_switch_superseded: latest session changed; refresh the session list"
                        .into(),
                );
            }
        }
        let resume_session = return_target.as_ref().map(|visit| visit.session_id.clone());
        let mut profile_selection = SpawnAgentParams {
            agent: Some(target.into()),
            launch_profile: launch_profile.clone(),
            model: requested_model.clone(),
            reasoning_effort: effort.clone(),
            ..Default::default()
        };
        self.resolve_spawn_profile_options(target, &mut profile_selection)?;
        let selected_model = profile_selection.model;
        let selected_effort = profile_selection.reasoning_effort;
        crate::service::spawn::validate_agent_model(
            &self.agent_registry,
            target,
            selected_model.as_deref(),
        )
        .map_err(|error| error.to_string())?;
        let resolved = crate::service::spawn::resolve_launch_model_with_notice(
            crate::service::is_owner_chat(&tab),
            &self.configuration(),
            &self.agent_registry,
            target,
            selected_model,
            resume_session.as_deref(),
        );
        let model = resolved.model;
        crate::service::spawn::validate_agent_reasoning_effort(
            &self.agent_registry,
            target,
            model.as_deref(),
            selected_effort.as_deref(),
        )?;
        let permission = crate::service::permission_policy::configured_permission_bypass_for(
            self,
            &self.agent_registry,
            target,
        )?;
        if !declares_launch_profiles {
            crate::service::spawn::provider_launch_preflight(
                &self.agent_registry,
                target,
                permission.is_some(),
            )
            .map_err(switch_preflight_error)?;
        }
        self.provider_switch_auth_preflight(target)?;
        let _claim = self
            .claim_provider_switch(&tab.id)
            .map_err(|error| switch_restart_error("provider_switch_in_progress", error))?;
        if let Some(visit) = &return_target {
            crate::service::tab_chat::session_segments::validate_resume_visit(
                self, &tab.id, visit,
            )?;
            crate::service::tab_chat::session_segments::incremental_handoff(
                self,
                &tab.id,
                &tab.context_epoch_archives,
                visit,
            )?;
        }
        model::preflight_source_archive(self, &tab, return_target.is_some())?;
        let admitted_source =
            crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(&tab);
        let carry = self.authorize_provider_switch_binding_from_source(&admitted_source, target)?;
        if let Some(authority) = carry.as_ref() {
            let binding = authority.authorized_task_binding().clone();
            operations::authorize_task_carry(&binding);
            tab.task_binding = Some(binding);
        }
        if super::restart_carries_task_attempt(tab.task_binding.as_ref()) && carry.is_none() {
            return Err("provider_switch_binding_refused: task attempt cannot be carried".into());
        }
        if tab.restorable_launch.execution_sandbox.is_some() {
            return Err(
                "provider_switch_confinement: target execution access mapping is unavailable"
                    .into(),
            );
        }
        let pad = self.ensure_agent_pad(&tab.id)?;
        let source_invocation = crate::service::provider_accounts::recorded_invocation(
            self,
            source,
            tab.restorable_launch.account_id.as_deref(),
            tab.restorable_launch.account_namespace.as_deref(),
        )?;
        let (messages, _) =
            codeterm_plugin::provider_account::with_context(source_invocation, || {
                crate::service::tab_chat::tab_chat_snapshot(self, &tab.id, 0)
            })?;
        let archive = crate::service::launch_diagnostics::redact_secrets(
            &serde_json::to_string(&messages).map_err(|error| error.to_string())?,
        );
        let archive = pad.write_inbox_body(archive.as_bytes())?;
        let handoff_mode = if let Some(visit) = return_target.as_ref() {
            SwitchHandoffMode::Return(visit)
        } else {
            SwitchHandoffMode::Fresh(prepare_handoff(&self.provider_switch_input(
                &tab,
                &messages,
                &archive,
                target,
                model.as_deref(),
                false,
                None,
            )?)?)
        };
        let full_access = permission.is_some();
        let mut params = SpawnAgentParams {
            agent: Some(target.into()),
            cwd: tab.cwd.clone(),
            resume_session_id: resume_session.clone(),
            model: model.clone(),
            launch_profile,
            reasoning_effort: selected_effort.clone(),
            role: tab.role.map(|role| role.label().into()),
            role_profile: tab.role_profile.clone(),
            skip_permissions: Some(permission.is_some()),
            permission_bypass_authorization: permission,
            ..Default::default()
        };
        let identity_instructions =
            self.general_provider_switch_prompt(&tab, target)
                .or_else(|| {
                    (route.target == TargetRoute::Runtime)
                        .then(|| {
                            crate::service::orchestrator::compose_runtime_system_prompt(&mut params)
                        })
                        .flatten()
                });
        let input = crate::service::restored_launch::restored_fresh_launch_input(
            &self.agent_registry,
            params,
            RestorableLaunchParameters {
                explicit_report_target: tab.restorable_launch.explicit_report_target.clone(),
                account_id: target_account.clone(),
                account_namespace: target_namespace.clone(),
                identity_instructions,
                captured: true,
                requested_model,
                model: model.clone(),
                requested_reasoning_effort: effort,
                resolved_reasoning_effort: selected_effort,
                permission_bypass_requested: full_access,
                ..Default::default()
            },
        );
        let prepared = if route.target == TargetRoute::Pty {
            let invocation = crate::service::provider_accounts::recorded_invocation(
                self,
                target,
                target_account.as_deref(),
                target_namespace.as_deref(),
            )?;
            Some(
                input
                    .prepared_command_with_invocation(self, &tab.id, invocation)
                    .ok_or(
                        "provider_switch_launch_unavailable: target returned no launch command",
                    )?,
            )
        } else {
            None
        };
        let snap = TabRestartSnapshot {
            tab_id: tab.id.clone(),
            pty_id: tab.pty_id.clone().unwrap_or_default(),
            provider: source.into(),
            target_provider: Some(target.into()),
            session_id: tab.agent_session_id.clone(),
            cwd: tab.cwd.clone(),
            auto_approve: input.params.permission_bypass_requested(target),
            role: input.params.role.clone(),
            role_profile: tab.role_profile.clone(),
            handoff_history: None,
        };
        {
            let mux = self.mux.read();
            let current = mux
                .get_tab(&tab.id)
                .ok_or("provider_switch_superseded: tab closed")?;
            if !operations::source_matches(&tab, current)
                || crate::service::agent_runtime::launch_profile::of_tab(&tab)
                    != crate::service::agent_runtime::launch_profile::of_tab(current)
                || current.context_epoch_archives != tab.context_epoch_archives
            {
                return Err("provider_switch_superseded: source binding changed".into());
            }
        }
        model::require_idle(
            self.provider_switch_idle(&tab.id, route.source),
            force,
            false,
        )?;
        self.validate_provider_switch_binding(&tab.id, carry.as_ref())?;
        let source_authority =
            crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(&tab);
        operations::progress(self, &tab.id, "source_retirement");
        self.retire_provider_switch_input(&tab.id)?;
        crate::service::orchestrator::supersede_tab_launch(&tab.id);
        let carry_required = carry.is_some();
        self.stage_runtime_restart_binding(&tab.id, carry);
        let mut binding_cleanup = SwitchBindingCleanup {
            service: self,
            tab_id: &tab.id,
            interrupt_on_failure: carry_required,
            preserve: false,
        };
        let retirement_outcome = match route.source {
            TargetRoute::Runtime => {
                let outcome = match agent_runtime::engine::stop_switch_source_blocking(
                    self,
                    &source_authority,
                    force,
                ) {
                    Ok(outcome) => outcome,
                    Err(reason) => {
                        if reason.starts_with("provider_switch_superseded:") {
                            binding_cleanup.preserve = true;
                            return Err(reason);
                        }
                        if reason.starts_with("provider_switch_source_stopping:") {
                            return Err(reason);
                        }
                        // Only claim [source_stopped] when exit was confirmed and the session left SESSIONS.
                        let source_stopped = agent_runtime::engine::for_tab(&tab.id).is_none();
                        if source_stopped
                            && model::rollback_failed_source_retirement(
                                self,
                                &source_authority,
                                &reason,
                            )
                        {
                            return Err(format!("{reason} [source_stopped]"));
                        }
                        return Err(reason);
                    }
                };
                self.finish_provider_switch_source_exit(&source_authority, false)?;
                outcome
            }
            TargetRoute::Pty => {
                let _pty_claim = self.pty_ownership.acquire(&tab.id)?;
                if !self.mux.read().get_tab(&tab.id).is_some_and(|current| {
                    operations::source_matches(&tab, current)
                        && current.context_epoch_archives == tab.context_epoch_archives
                        && crate::service::agent_runtime::launch_profile::of_tab(current)
                            == crate::service::agent_runtime::launch_profile::of_tab(&tab)
                }) {
                    binding_cleanup.preserve = true;
                    return Err(
                        "provider_switch_superseded: source authority changed before retirement"
                            .into(),
                    );
                }
                self.request_graceful_exit(
                    &snap,
                    force,
                    std::time::Duration::from_secs(super::DEFAULT_GRACE_SECS),
                );
                self.tear_down_switch_pty(&snap, &source_authority)?;
                agent_runtime::engine::SwitchRetirementOutcome::default()
            }
        };
        let (handoff, archive) = match finalize_retired_source_handoff_with_outcome(
            self,
            &tab,
            &source_authority,
            target,
            model.as_deref(),
            archive,
            &messages,
            handoff_mode,
            retirement_outcome,
        ) {
            Ok(result) => result,
            Err(reason) => {
                if reason.starts_with("provider_switch_superseded:") {
                    binding_cleanup.preserve = true;
                }
                return Err(reason);
            }
        };
        let launch_snapshot = {
            let mut mux = self.mux.write();
            let current = mux
                .get_tab_mut(&tab.id)
                .ok_or("provider_switch_superseded: tab closed after retirement")?;
            if !source_authority.matches_retired(current) {
                binding_cleanup.preserve = true;
                return Err(
                    "provider_switch_superseded: source context changed before target reset".into(),
                );
            }
            model::reset_for_target(current, target, route.target, &input.launch_parameters);
            if let Some(session_id) = resume_session.as_ref() {
                current.agent_session_id = Some(session_id.clone());
                if let TabBacking::ChatBackend {
                    session_id: bound, ..
                } = &mut current.backing
                {
                    *bound = session_id.clone();
                }
            }
            if route.target == TargetRoute::Runtime {
                if let Some(profile) = input.params.launch_profile.as_ref() {
                    current
                        .agent_runtime_config
                        .get_or_insert_with(|| serde_json::json!({}))["launchProfile"] =
                        serde_json::json!(profile);
                }
            }
            current.agent_type_locked = true;
            current.clone()
        };
        if crate::service::general_agent::is_general_agent(&tab) {
            crate::service::general_agent::generate_instructions(
                self.configuration().general_agent.capability_hints,
                target,
                Some(&self.mem),
            );
        }
        let result = crate::service::messenger::switch_handoff::with_switch_launch(
            self,
            &launch_snapshot,
            || {
                self.provider_switch_launch(
                    &snap,
                    route.target,
                    &input,
                    prepared,
                    carry_required,
                    force,
                )
            },
        );
        if result.is_err() {
            binding_cleanup.preserve = result.as_ref().err().is_some_and(|error| {
                error.starts_with("provider_switch_readiness_unconfirmed:")
                    || error.starts_with("provider_switch_superseded:")
            });
            if let Err(reason) = &result {
                log::debug!(
                    "[provider-switch] tab={} target={} launch failed: {}",
                    tab.id,
                    target,
                    reason
                );
                if !binding_cleanup.preserve
                    && !reason.starts_with("provider_switch_superseded:")
                    && operations::owns_target(self, &tab.id)
                {
                    let mut mux = self.mux.write();
                    if let Some(current) = mux.get_tab_mut(&tab.id) {
                        current.agent_booting = false;
                        if !current.launch_session_authenticated() {
                            crate::service::boot_stage::apply_boot_stage(
                                current,
                                codeterm_types::pty::BootStage::SpawnFailed,
                                Some(reason),
                            );
                        }
                    }
                }
            }
            self.schedule_session_persist_debounced();
            self.emit_state_changed(crate::service::MuxEmitCause::AgentRestart);
        }
        let (session_id, ready_target) = result.map_err(|reason| format!("{reason}; source {} session {} retired; transcript {} retained; target {} in tab {} is recoverable only by exact current binding", source, tab.agent_session_id.as_deref().unwrap_or("unknown"), archive.display(), target, tab.id))?;
        binding_cleanup.interrupt_on_failure = false;
        if !operations::owns_target(self, &tab.id) {
            return Err(
                "provider_switch_superseded: target changed before handoff; input was not sent"
                    .into(),
            );
        }
        if route.target == TargetRoute::Runtime
            && (input.launch_parameters.requested_model.is_some()
                || input.launch_parameters.requested_reasoning_effort.is_some())
        {
            let mut mux = self.mux.write();
            if let Some(current) = mux.get_tab_mut(&tab.id) {
                if current.agent_type.as_deref() == Some(target)
                    && current.agent_session_id.as_deref() == Some(session_id.as_str())
                {
                    if let Some(requested) = input.launch_parameters.requested_model.as_ref() {
                        current.agent_requested_model = Some(requested.clone());
                        current.restorable_launch.requested_model = Some(requested.clone());
                    }
                    if let Some(requested) =
                        input.launch_parameters.requested_reasoning_effort.as_ref()
                    {
                        current.reasoning_effort_identity.requested = Some(requested.clone());
                        current.restorable_launch.requested_reasoning_effort =
                            Some(requested.clone());
                    }
                }
            }
        }
        self.persist_general_provider_switch(
            &tab,
            target,
            input.params.launch_profile.as_deref(),
            &input.launch_parameters,
            &session_id,
        )?;
        let authority = source_authority.ready_target(&ready_target)?;
        let persisted = crate::service::session_persist::write_session_snapshot(self, &self.mux)?;
        if !matches!(persisted, crate::session::store::SaveOutcome::Saved) {
            return Err("provider_switch_persist_failed: target binding was not saved; handoff was not sent".into());
        }
        operations::progress(self, &tab.id, "handoff");
        if let Err(error) = self.send_provider_switch_handoff(authority, &handoff) {
            self.schedule_session_persist_debounced();
            self.emit_state_changed(crate::service::MuxEmitCause::AgentRestart);
            self.request_curator_reconcile_for_tab(&tab.id);
            return Err(format!("provider_switch_handoff_failed: target session {session_id}; input will not be replayed: {error}"));
        }
        sends.handoff_accepted(target, &session_id);
        self.schedule_session_persist_debounced();
        self.emit_state_changed(crate::service::MuxEmitCause::AgentRestart);
        self.request_curator_reconcile_for_tab(&tab.id);
        Ok(ProviderSwitchOutcome {
            tab_id: tab.id.clone(),
            provider: target.into(),
            session_id,
            previous_provider: source.into(),
            previous_session_id: tab.agent_session_id,
            previous_history_path: archive.display().to_string(),
            binding_restored: true,
            handoff_delivered: true,
        })
    }

    fn retire_provider_switch_input(&self, tab: &str) -> Result<(), String> {
        self.end_sends_queued_before_provider_switch(tab)?;
        self.discard_pending_delivery(tab)
            .map_err(|error| error.to_string())?;
        self.note_provider_switch_source_retired(tab);
        Ok(())
    }

    fn archive_provider_switch_source(&self, tab_id: &str, source: &Tab) -> Result<(), String> {
        self.archive_provider_switch_source_for_retirement(tab_id, source, None, false)
    }

    fn archive_provider_switch_source_with_flush(
        &self,
        tab_id: &str,
        source: &Tab,
        fallback_flush: Option<agent_runtime::SwitchFallbackMirror>,
    ) -> Result<(), String> {
        self.archive_provider_switch_source_for_retirement(tab_id, source, fallback_flush, false)
    }

    fn archive_provider_switch_source_for_retirement(
        &self,
        tab_id: &str,
        source: &Tab,
        fallback_flush: Option<agent_runtime::SwitchFallbackMirror>,
        has_shown_rows: bool,
    ) -> Result<(), String> {
        let (provider, session_id, transport) = match &source.backing {
            TabBacking::Pty => (
                source.agent_type.clone(),
                source.agent_session_id.clone(),
                ContextEpochTransport::AgentProvider,
            ),
            TabBacking::ChatBackend {
                plugin_id,
                session_id,
            } => (
                Some(plugin_id.clone()),
                Some(session_id.clone())
                    .filter(|id| !id.is_empty())
                    .or_else(|| source.agent_session_id.clone()),
                ContextEpochTransport::ChatBackend,
            ),
            TabBacking::Surface(_) => (None, None, ContextEpochTransport::AgentProvider),
        };
        let (Some(provider), Some(session_id)) = (provider, session_id) else {
            return Ok(());
        };
        if !has_shown_rows && model::never_had_a_turn(source, &provider, &session_id) {
            return Ok(());
        }
        let resumable_history = model::has_resumable_visit_history(self, &provider, transport);
        if source.launch_session_authenticated()
            && !resumable_history
            && source.cwd.as_deref().is_some_and(|cwd| !cwd.is_empty())
            && crate::service::tab_chat::session_segments::uses_fallback_mirror_visit(
                self, &provider, transport,
            )
        {
            return model::archive_fallback_mirror_visit(
                self,
                tab_id,
                source,
                &provider,
                &session_id,
                transport,
                fallback_flush,
            );
        }
        if !source.launch_session_authenticated()
            || !resumable_history
            || source.cwd.as_deref().is_none_or(str::is_empty)
        {
            return model::archive_unvisited_handoff(
                self,
                tab_id,
                source,
                &provider,
                &session_id,
                transport,
            );
        }
        let invocation = crate::service::provider_accounts::recorded_invocation(
            self,
            &provider,
            source.restorable_launch.account_id.as_deref(),
            source.restorable_launch.account_namespace.as_deref(),
        )?;
        let (rows, end_offset, initial_identity, final_identity) =
            codeterm_plugin::provider_account::with_context(invocation, || {
                let cwd = source.cwd.as_deref().unwrap_or_default();
                let identity = crate::service::tab_chat::session_file_identity(
                    self,
                    &provider,
                    cwd,
                    &session_id,
                );
                let (mut rows, end_offset) = if transport == ContextEpochTransport::ChatBackend {
                    let (rows, _, end) = crate::service::tab_chat::provider_visit_window(
                        self,
                        &provider,
                        cwd,
                        &session_id,
                        None,
                    )?;
                    (rows, Some(end))
                } else {
                    let (rows, _) = crate::service::tab_chat::session_chat_window(
                        self,
                        &provider,
                        cwd,
                        &session_id,
                    )?;
                    (rows, None)
                };
                crate::service::tab_chat::stamp_session_incarnation(
                    self,
                    &provider,
                    cwd,
                    &session_id,
                    &mut rows,
                )?;
                let final_identity = crate::service::tab_chat::session_file_identity(
                    self,
                    &provider,
                    cwd,
                    &session_id,
                );
                Ok::<_, String>((rows, end_offset, identity, final_identity))
            })?;
        let end_at = rows.iter().rev().find(|row| row.kind != "system")
            .map(|row| row.source_record.clone().or_else(|| row.runtime_source_item_id.as_ref().map(|item| {
                codeterm_types::agent::delivery::SourceRecord::Structured {
                    thread_id: session_id.clone(), item_id: item.clone(),
                }
            })).ok_or("provider_switch_history_unverified: source has no stable transcript cursor"))
            .transpose()?;
        let source_identity = match &end_at {
            Some(codeterm_types::agent::delivery::SourceRecord::Structured {
                thread_id, ..
            }) if thread_id == &session_id => format!("structured:{session_id}"),
            Some(codeterm_types::agent::delivery::SourceRecord::Structured { .. }) => {
                return Err(
                    "provider_switch_history_unverified: source cursor belongs to another session"
                        .into(),
                )
            }
            _ if initial_identity.as_ref().ok() == final_identity.as_ref().ok() => final_identity
                .map(crate::service::tab_chat::registry::DurableFileId::into_string)
                .map_err(|_| {
                    "provider_switch_history_unverified: source transcript identity is unavailable"
                })?,
            _ => {
                return Err("provider_switch_history_unverified: source transcript changed".into())
            }
        };
        let invocation = crate::service::provider_accounts::recorded_invocation(
            self,
            &provider,
            source.restorable_launch.account_id.as_deref(),
            source.restorable_launch.account_namespace.as_deref(),
        )?;
        let end_digest = codeterm_plugin::provider_account::with_context(invocation, || {
            end_at
                .as_ref()
                .map(|record| {
                    crate::service::tab_chat::session_record_digest(
                        self,
                        &provider,
                        source.cwd.as_deref().unwrap_or_default(),
                        &session_id,
                        record,
                    )
                })
                .transpose()
                .map(Option::flatten)
        })?;
        let previous_archive = source.context_epoch_archives.iter().rev().find(|archive| {
            archive.provider == provider
                && archive.session_id == session_id
                && archive.transport == transport
                && archive.cwd == source.cwd.as_deref().unwrap_or_default()
                && archive.visit.as_ref().is_some_and(|visit| {
                    visit.tab_id == source.id
                        && visit.account_id
                            == source
                                .restorable_launch
                                .account_id
                                .clone()
                                .filter(|id| id != "default")
                        && visit.account_namespace == source.restorable_launch.account_namespace
                        && visit.launch_profile
                            == crate::service::agent_runtime::launch_profile::of_tab(source)
                })
        });
        if let Some(archive) = previous_archive {
            crate::service::tab_chat::session_segments::validate_resume_visit(
                self, &source.id, archive,
            )?;
        }
        let previous = previous_archive.and_then(|archive| archive.visit.as_ref());
        let mut start_after = previous.and_then(|visit| visit.end_at.clone());
        if !source_identity.starts_with("structured:") {
            if let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                incarnation, ..
            }) = start_after.as_mut()
            {
                *incarnation = source_identity.clone();
            }
        }
        let start_digest = previous.and_then(|visit| visit.end_digest.clone());
        let mut mux = self.mux.write();
        let tab = mux
            .get_tab_mut(tab_id)
            .ok_or("provider_switch_superseded: tab closed after source retirement")?;
        if !crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(source)
            .matches_retired(tab)
            || tab.context_epoch_archives != source.context_epoch_archives
            || crate::service::agent_runtime::launch_profile::of_tab(tab)
                != crate::service::agent_runtime::launch_profile::of_tab(source)
        {
            return Err(
                "provider_switch_superseded: source authority changed before archive commit".into(),
            );
        }
        tab.archive_provider_visit(
            &provider,
            source.cwd.as_deref().unwrap_or_default(),
            &session_id,
            transport,
            crate::multiplexer::types::ProviderSessionVisit {
                id: uuid::Uuid::new_v4().to_string(),
                tab_id: source.id.clone(),
                account_id: source
                    .restorable_launch
                    .account_id
                    .clone()
                    .filter(|id| id != "default"),
                account_namespace: source.restorable_launch.account_namespace.clone(),
                launch_profile: crate::service::agent_runtime::launch_profile::of_tab(source),
                model: source.agent_session_model.clone(),
                session_name: source.agent_session_name.clone(),
                last_used_ms: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
                    .min(u64::MAX as u128) as u64,
                start_after,
                end_at,
                end_offset,
                start_digest,
                end_digest,
                source_identity: Some(source_identity),
            },
        );
        Ok(())
    }

    fn provider_switch_idle(&self, tab_id: &str, route: TargetRoute) -> bool {
        let tab = self.mux.read().get_tab(tab_id).cloned();
        let Some(tab) = tab else {
            return false;
        };
        if model::sleeping_source_idle(&tab) || is_asleep_restored_runtime(&tab) {
            return true;
        }
        if route == TargetRoute::Pty {
            return self.tab_is_idle(tab_id);
        }
        let Some(session) = agent_runtime::engine::for_tab(tab_id) else {
            return false;
        };
        let live = agent_runtime::engine::has_live_bound_session(&tab);
        let context = session.context.lock().clone();
        let active = context.active_turn_id.is_some() || !context.active_turns.is_empty();
        let prompts = !session.prompts.lock().is_empty();
        model::runtime_idle(live, active, prompts)
    }

    fn provider_switch_launch(
        &self,
        snap: &TabRestartSnapshot,
        route: TargetRoute,
        input: &crate::service::restored_launch::RestoredFreshLaunchInput,
        prepared: Option<crate::service::orchestrator::PreparedAgentCommand>,
        carry_required: bool,
        force: bool,
    ) -> Result<(String, Tab), String> {
        let target = snap
            .target_provider
            .as_deref()
            .ok_or("provider switch target absent")?;
        let mut outcome = RestartOutcome::accepted(snap, false, force);
        operations::progress(self, &snap.tab_id, "target_launch");
        let binding;
        match route {
            TargetRoute::Runtime => {
                let launch =
                    crate::service::messenger::switch_handoff::launch_authority(self, &snap.tab_id)
                        .ok_or(
                            "provider_switch_superseded: admitted launch authority unavailable",
                        )?;
                let nonce = agent_runtime::engine::reserve_switch_launch(self, &launch)?;
                binding = operations::TargetBinding::capture(self, &snap.tab_id, target, &nonce)?;
                operations::target_launched(&binding);
                if let Some(prompt) = input.launch_parameters.identity_instructions.as_ref() {
                    if let Some(tab) = self.mux.write().get_tab_mut(&snap.tab_id) {
                        if !launch.matches(tab) {
                            return Err(
                                "provider_switch_superseded: target prompt authority changed"
                                    .into(),
                            );
                        }
                        tab.agent_runtime_config
                            .get_or_insert_with(|| serde_json::json!({}))["systemPrompt"] =
                            serde_json::json!(prompt);
                    }
                }
                self.prepare_agent_runtime_launch_options(&snap.tab_id, &input.params)?;
                self.prepare_agent_runtime_launch_env(&snap.tab_id, &Default::default())?;
                let mut config = self
                    .mux
                    .read()
                    .get_tab(&snap.tab_id)
                    .and_then(|tab| tab.agent_runtime_config.clone())
                    .unwrap_or_default();
                if let Some(session_id) = &input.params.resume_session_id {
                    config["switchExactResume"] = serde_json::json!(session_id);
                }
                agent_runtime::engine::launch_switch_target(self, &launch, config)?;
            }
            TargetRoute::Pty => {
                let nonce = crate::service::orchestrator::launch_agent_in_background_with_env(
                    self.clone(),
                    snap.tab_id.clone(),
                    prepared.ok_or("target command unavailable")?,
                    target.into(),
                    crate::service::launch_diagnostics::AgentLaunchOrigin::Restart,
                    false,
                    None,
                    input.launch_task.clone(),
                    None,
                    Default::default(),
                    None,
                    None,
                    input.params.resume_session_id.clone(),
                )
                .ok_or("provider_switch_launch_failed: target did not reserve a launch")?;
                binding = operations::TargetBinding::capture(self, &snap.tab_id, target, &nonce)?;
                operations::target_launched(&binding);
                self.emit_state_changed(crate::service::MuxEmitCause::SessionBinding);
            }
        }
        let session = operations::await_target_binding(
            self,
            &snap.tab_id,
            &binding,
            std::time::Duration::from_secs(super::RESTART_READY_TIMEOUT_SECS),
        )?;
        if input
            .params
            .resume_session_id
            .as_ref()
            .is_some_and(|expected| expected != &session)
        {
            return Err("provider_switch_resume_mismatch: target did not bind the requested session; handoff was not sent".into());
        }
        operations::progress(self, &snap.tab_id, "target_ready");
        outcome.agent_ready = true;
        outcome.new_pty_id = self
            .mux
            .read()
            .get_tab(&snap.tab_id)
            .and_then(|tab| tab.pty_id.clone());
        let outcome = self
            .settle_restored_binding(outcome, snap, carry_required)
            .map_err(|error| switch_attempt_error("provider_switch_binding_failed", error))?;
        let mux = self.mux.read();
        let current = mux
            .get_tab(&outcome.tab_id)
            .filter(|tab| {
                binding.matches(tab)
                    && tab.agent_session_id.as_deref() == Some(session.as_str())
                    && tab.launch_session_authenticated()
            })
            .ok_or("provider_switch_superseded: target binding changed during settlement")?;
        operations::target_launched(&binding.pin_ready(current));
        Ok((
            current
                .agent_session_id
                .clone()
                .ok_or("provider_switch_binding_failed: target session unavailable")?,
            current.clone(),
        ))
    }

    fn provider_switch_route(
        &self,
        source: &str,
        target: &str,
        tab: &Tab,
    ) -> Result<HandoffRoute, String> {
        let describe = |id| {
            self.agent_registry.with_provider(id, |provider| {
                (
                    provider.describe().transport,
                    provider.agent_runtime().is_some(),
                )
            })
        };
        let source = describe(source)
            .ok_or("provider_switch_unavailable: source provider is not installed")?;
        let target_capability = describe(target)
            .ok_or("provider_switch_unavailable: target provider is not installed")?;
        model::route(
            source,
            target_capability,
            tab.agent_type.as_deref() == Some(target),
            &tab.backing,
        )
    }

    fn provider_switch_auth_preflight(&self, target: &str) -> Result<(), String> {
        let probe = self
            .agent_registry
            .with_provider(target, |provider| {
                Some((
                    provider.binary_name().to_owned(),
                    provider.cli_install_dirs(crate::agent::provider::current_platform_tag()),
                    provider.auth_status_probe()?,
                ))
            })
            .flatten();
        if let Some((binary, install_dirs, probe)) = probe {
            let record = crate::service::provider_signals_probe::capture_result_in(
                &binary,
                &install_dirs,
                &probe,
            )
                .map_err(|failure| match failure {
                    crate::service::provider_signals_probe::ProbeFailure::TimedOut =>
                        "provider_switch_auth_timeout: target authentication check timed out; retry the switch",
                    crate::service::provider_signals_probe::ProbeFailure::Unavailable =>
                        "provider_switch_auth_unknown: target authentication could not be verified",
                })?;
            let auth = self
                .agent_registry
                .with_provider(target, |provider| provider.parse_auth_status(&record))
                .flatten()
                .ok_or("provider_switch_auth_unknown: target returned no authentication status")?;
            if !auth.logged_in {
                return Err(
                    "provider_switch_auth_required: sign in to the target provider first".into(),
                );
            }
        }
        Ok(())
    }
}
