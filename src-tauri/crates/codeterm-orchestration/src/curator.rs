use crate::traits::*;
use codeterm_plan::service_plan::curator::{self, digest, note, ControlLoopUpdate, DueAction};
use codeterm_service_core::cron::store::{
    commit, CronChange, CronCreateParams, CronJob, CronRunStatus, Prepared,
};
#[cfg(test)]
use codeterm_service_core::plan::Plan;
use codeterm_service_core::plan::{
    ControlLoop, CuratorGrant, CuratorRound, CuratorRun, PlanMode, PlanStatus,
};
use codeterm_service_core::service::role_policy::CronSettlement;
use codeterm_service_core::service::{AuthenticatedPlanCaller, ServiceContext};
use codeterm_types::plan::control_loop::{
    CuratorFailure, CuratorSuspension, CURATOR_ELEVATED_LANES, CURATOR_HIGH_LANES,
    CURATOR_MAX_OUTPUT_TOKENS, CURATOR_MAX_TURNS, CURATOR_TIMEOUT_MS, CURATOR_TIMEOUT_SECS,
};
use serde_json::json;

pub(crate) mod ask;
pub mod authority;
pub mod save;
pub mod skill;

pub struct CuratorGrantScope {
    pub blueprints: Vec<String>,
    pub plan_skills: Vec<String>,
    pub saves: Vec<String>,
}
pub mod completion;
pub mod digest_sources;
pub mod events;
pub mod manual;
pub mod movement_sources;

pub mod reconciliation;
mod recovery;
pub mod scheduling;
pub(crate) use reconciliation::CuratorReconciliations;
#[cfg(test)]
pub mod notification_tests;
#[cfg(test)]
pub mod tests;
pub use authority::CuratorIdentity;
pub use codeterm_service_core::service::curator_runtime::curator_bootstrap_ids;
pub use codeterm_service_core::service::curator_runtime::CuratorTabs;

fn curator_envelope() -> codeterm_service_core::service::messenger::MessageEnvelope {
    codeterm_service_core::service::messenger::MessageEnvelope::codeterm_reminder("curator")
}

fn curator_started_envelope(
    number: u64,
) -> codeterm_service_core::service::messenger::MessageEnvelope {
    codeterm_service_core::service::messenger::MessageEnvelope::codeterm_reminder(format!(
        "curator:round_started:{number}"
    ))
}

impl CuratorExt for ServiceContext {
    fn curator_turn_settled(&self, tab_id: &str) {
        if !self.is_curator_tab(tab_id) {
            return;
        }
        let service = self.clone();
        let tab_id = tab_id.to_string();
        drop(codeterm_service_core::async_runtime::spawn_blocking(
            move || {
                let plan_id = service
                    .try_ext::<CuratorTabs>()
                    .and_then(|index| index.0.read().get(&tab_id).cloned());
                let Some(plan_id) = plan_id else {
                    return;
                };
                let tokens = service
                    .kpi
                    .ledger()
                    .and_then(|l| l.output_tokens_for_tab(&tab_id).ok().flatten());
                let now = match service.curator_now() {
                    Ok(now) => now,
                    Err(error) => {
                        log::debug!("[curator] settle {tab_id}: {error}");
                        return;
                    }
                };
                let result = service
                    .plan_store
                    .edit_curator_round(&plan_id, now, |plan| {
                        let next_delay_secs = plan.control_loop.delay(None);
                        let Some(run) = plan
                            .control_loop
                            .running
                            .as_mut()
                            .filter(|run| run.tab_id.as_deref() == Some(&tab_id))
                        else {
                            return Ok(None);
                        };
                        run.turns += 1;
                        run.output_tokens = tokens;
                        if run.turns < CURATOR_MAX_TURNS
                            && tokens.is_none_or(|n| n < CURATOR_MAX_OUTPUT_TOKENS)
                        {
                            return Ok(None);
                        }
                        let round = CuratorRound {
                            run_id: run.run_id.clone(),
                            tab_id: run.tab_id.clone(),
                            number: run.number,
                            started_at: run.started_at,
                            ended_at: now,
                            outcome: codeterm_types::plan::CuratorOutcome::Partial,
                            reason: if run.turns >= CURATOR_MAX_TURNS {
                                "turns"
                            } else {
                                "tokens"
                            }
                            .into(),
                            summary: "Curator round reached its resource cap".into(),
                            next_delay_secs,
                            turns: run.turns,
                            output_tokens: tokens,
                            save_id: run.save_id.clone(),
                            synthesis: run.synthesis,
                            digest_hash: run.digest_hash.clone(),
                            section_sizes: run.section_sizes.clone(),
                            duration_ms: now.saturating_sub(run.started_at),
                            ..Default::default()
                        };
                        plan.control_loop.running = None;
                        plan.control_loop.last_real_round_at = Some(now);
                        plan.append_round(round.clone());
                        Ok(Some(round))
                    });
                match result {
                    Ok(Some(round)) => {
                        service.journal_curator(&plan_id, &round);
                        if let Err(error) = service.close_tab_with_reason(
                        &tab_id,
                        codeterm_service_core::multiplexer::types::TabCloseReason::AgentRunEnded,
                    ) {
                        log::debug!("[curator] close capped round {tab_id}: {error}");
                    }
                    }
                    Ok(None) => {}
                    Err(error) => log::debug!("[curator] settle {tab_id}: {error}"),
                }
            },
        ));
    }

    fn control_loop_show(&self, plan_id: &str) -> Result<ControlLoop, String> {
        let now = self.curator_now()?;
        self.reconcile_curator_id(plan_id, now)
            .map_err(|error| error.to_string())?;
        let read = self
            .plan_store
            .curator_schedule_projection(plan_id)
            .map_err(|error| error.to_string())?;
        let metadata = read.metadata();
        let mut state = read
            .projected_control_loop(now)
            .map_err(|error| error.to_string())?;
        state.suspended_reason = self.curator_suspended_reason_for_fields(
            &metadata.mode,
            &metadata.status,
            &metadata.team_id,
            read.complete(),
        );
        if state.suspended_reason.is_some() {
            state.next_at = None;
        }
        Ok(state)
    }

    fn control_loop_set(
        &self,
        plan_id: &str,
        caller: &AuthenticatedPlanCaller,
        update: ControlLoopUpdate,
        now: u64,
    ) -> Result<ControlLoop, String> {
        if caller.tab_id.is_some() || caller.session_id.is_some() || caller.binding_nonce.is_some()
        {
            return Err("Only the owner can change Team scheduling from the Team dashboard".into());
        }
        self.authorize_plan_orchestrator(plan_id, caller)?;
        self.plan_store
            .set_control_loop(plan_id, update, now)
            .map_err(|e| e.to_string())?;
        self.reconcile_curator_id(plan_id, now)
            .map_err(|error| error.to_string())?;
        self.emit_committed_plan_changed(&plan_id);
        self.control_loop_show(plan_id)
    }

    fn curator_suspended_reason_for_fields(
        &self,
        mode: &PlanMode,
        status: &PlanStatus,
        team_id: &Option<String>,
        complete: bool,
    ) -> Option<CuratorSuspension> {
        if !self.configuration().orchestration.plan_reminders {
            Some(CuratorSuspension::RemindersDisabled)
        } else if *mode == PlanMode::Paused {
            Some(CuratorSuspension::Paused)
        } else if *mode == PlanMode::Complete || *status == PlanStatus::Archived || complete {
            Some(CuratorSuspension::Complete)
        } else if codeterm_service_core::service::team_roles::curator_window(team_id.as_deref())
            .is_none()
        {
            Some(CuratorSuspension::NoCurator)
        } else if self.curator_human_wait(team_id) {
            Some(CuratorSuspension::WaitingOnHuman)
        } else {
            None
        }
    }

    fn curator_human_wait(&self, team_id: &Option<String>) -> bool {
        let team_tabs: Vec<_> = self
            .mux
            .read()
            .all_tabs()
            .filter(|tab| &tab.team_id == team_id)
            .map(|tab| tab.id.clone())
            .collect();
        self.notif.lock().list(false).iter().any(|n| {
            !n.resolved
                && n.level == Some(codeterm_notification_core::contract::NotifyLevel::ActionNeeded)
                && n.tab_id.as_ref().is_some_and(|tab| team_tabs.contains(tab))
                && n.answer
                    .as_ref()
                    .is_none_or(|answer| answer.answered.is_none())
        })
    }

    fn curator_finish(
        &self,
        caller: &AuthenticatedPlanCaller,
        text: &str,
        next_secs: u64,
        now: u64,
    ) -> Result<CuratorRound, String> {
        let (round, pending) = self.curator_finish_prepare(caller, text, next_secs, now)?;
        if let Some((plan, tab, close)) = pending {
            self.curator_finish_close(&plan, &tab, close)?;
        }
        Ok(round)
    }

    fn curator_finish_prepare(
        &self,
        caller: &AuthenticatedPlanCaller,
        text: &str,
        next_secs: u64,
        now: u64,
    ) -> Result<(CuratorRound, Option<(String, String, bool)>), String> {
        let (plan_id, tab_id) = recovery::caller_binding(self, caller)?;
        self.with_curator_plan_gate(&plan_id, || {
            if recovery::caller_binding(self, caller)? != (plan_id.clone(), tab_id.clone()) {
                return Err("Curator Team binding changed".into());
            }
            let projection = self
                .plan_store
                .curator_authority_projection(&plan_id)
                .map_err(|error| error.to_string())?;
            if recovery::is_orphan(projection.running.as_ref(), &tab_id) {
                let pending = self.ext_or_init(recovery::PendingFinish::default);
                if !pending.0.lock().insert(tab_id.clone()) {
                    return Err("Curator finish is already pending".into());
                }
                if let Err(error) = recovery::record_note(self, &plan_id, &tab_id, text, now) {
                    pending.0.lock().remove(&tab_id);
                    return Err(error);
                }
                return Ok((
                    CuratorRound {
                        tab_id: Some(tab_id.clone()),
                        ended_at: now,
                        reason: "round was no longer active; retro recorded, tab closed".into(),
                        ..Default::default()
                    },
                    Some((plan_id.clone(), tab_id.clone(), true)),
                ));
            }
            let pending = self.ext_or_init(recovery::PendingFinish::default);
            if !pending.0.lock().insert(tab_id.clone()) {
                return Err("Curator finish is already pending".into());
            }
            match self.finish_active_curator(caller, text, next_secs, now) {
                Ok(round) => Ok((round, Some((plan_id.clone(), tab_id.clone(), false)))),
                Err(error) => {
                    pending.0.lock().remove(&tab_id);
                    Err(error)
                }
            }
        })
    }

    fn curator_finish_close(&self, plan: &str, tab: &str, close: bool) -> Result<(), String> {
        let result = self.with_curator_plan_gate(plan, || {
            if !close {
                return Ok(());
            }
            let projection = self
                .plan_store
                .curator_authority_projection(plan)
                .map_err(|error| error.to_string())?;
            if !recovery::is_orphan(projection.running.as_ref(), tab) {
                return Err("Curator round changed before tab closure".into());
            }
            recovery::close_orphan(self, plan, tab)
        });
        self.ext_or_init(recovery::PendingFinish::default)
            .0
            .lock()
            .remove(tab);
        self.events
            .publish_internal("curator-reconcile", json!({"plan_id": plan}));
        result
    }

    fn finish_active_curator(
        &self,
        caller: &AuthenticatedPlanCaller,
        text: &str,
        next_secs: u64,
        now: u64,
    ) -> Result<CuratorRound, String> {
        let identity = self.authenticate_curator(caller)?;
        let run = self
            .plan_store
            .curator_authority_projection(&identity.plan_id)
            .map_err(|error| error.to_string())?
            .running
            .ok_or("Curator round is no longer active")?;
        let note = note::parse_for_round(text, next_secs, run.synthesis)?;
        if run.asked == (note.asked == codeterm_types::plan::CuratorAsked::None) {
            return Err("ASKED must match this round's message record".into());
        }
        let round = self
            .plan_store
            .finish_curator_round(&identity.plan_id, identity.number, &note, now)
            .map_err(|e| e.to_string())?;
        self.journal_curator(&identity.plan_id, &round);
        let owner = self.plan_store.plan_identity_projection(&identity.plan_id);
        let mut result_delivery_error = None;
        let owner = match owner {
            Ok(plan) => plan.owner.tab_id,
            Err(error) => {
                result_delivery_error = Some(error.to_string());
                None
            }
        };
        if let Some(owner) = owner {
            let body = format!(
                "Curator round {} {}. MOVE: {}",
                round.number, round.outcome, round.summary
            );
            result_delivery_error = self
                .deliver_cron_report(&owner, curator_envelope(), &body)
                .err();
        }
        if let Some(cron) = self.try_ext::<codeterm_service_core::CronState>() {
            let run = cron
                .lock()
                .get_tab_owner(&identity.tab_id)
                .map(|(job, run)| (job.to_string(), run.to_string()));
            if let Some((_job, run)) = run {
                self.run_watcher.request_cron_completion(
                    self,
                    &identity.tab_id,
                    &run,
                    &CronSettlement::success(&round.summary),
                )?;
            }
        }
        self.emit_committed_plan_changed(&identity.plan_id);
        if let Some(error) = result_delivery_error {
            return Err(format!(
                "round finalized; Orchestrator result delivery failed: {error}"
            ));
        }
        Ok(round)
    }

    fn journal_curator(&self, plan: &str, round: &CuratorRound) {
        let team = match self.plan_store.plan_identity_projection(plan) {
            Ok(plan) => plan.team_id,
            Err(error) => {
                log::debug!("[curator] journal plan lookup failed: {error}");
                return;
            }
        };
        let event = json!({"kind":"curator","label":round.outcome,"reason":"curator_round","plan_id":plan,"team_id":team,"time":round.ended_at,"action":"cron","round":round.number,"next_delay_secs":round.next_delay_secs,"learnings":round.learnings});
        if let Err(error) =
            codeterm_service_core::service::supporter::runtime_with_notifications(self)
                .heartbeat_event(event)
        {
            log::debug!("[curator] journal unavailable: {error}");
        }
        log::debug!(
            "[curator] plan={plan} round={}",
            serde_json::to_string(round).unwrap_or_default()
        );
    }
}

pub trait CuratorExt {
    fn curator_turn_settled(&self, tab_id: &str);
    fn control_loop_show(&self, plan_id: &str) -> Result<ControlLoop, String>;
    fn control_loop_set(
        &self,
        plan_id: &str,
        caller: &AuthenticatedPlanCaller,
        update: ControlLoopUpdate,
        now: u64,
    ) -> Result<ControlLoop, String>;
    fn curator_suspended_reason_for_fields(
        &self,
        mode: &PlanMode,
        status: &PlanStatus,
        team_id: &Option<String>,
        complete: bool,
    ) -> Option<CuratorSuspension>;
    fn curator_human_wait(&self, team_id: &Option<String>) -> bool;
    fn curator_finish(
        &self,
        caller: &AuthenticatedPlanCaller,
        text: &str,
        next_secs: u64,
        now: u64,
    ) -> Result<CuratorRound, String>;
    fn curator_finish_prepare(
        &self,
        caller: &AuthenticatedPlanCaller,
        text: &str,
        next_secs: u64,
        now: u64,
    ) -> Result<(CuratorRound, Option<(String, String, bool)>), String>;
    fn curator_finish_close(&self, plan: &str, tab: &str, close: bool) -> Result<(), String>;
    fn finish_active_curator(
        &self,
        caller: &AuthenticatedPlanCaller,
        text: &str,
        next_secs: u64,
        now: u64,
    ) -> Result<CuratorRound, String>;
    fn journal_curator(&self, plan: &str, round: &CuratorRound);
}

#[cfg(test)]
mod cron_completion_tests;
