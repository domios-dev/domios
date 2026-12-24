use super::*;

impl CuratorManualExt for ServiceContext {
    fn control_loop_run(
        &self,
        plan_id: &str,
        caller: &AuthenticatedPlanCaller,
        now: u64,
    ) -> Result<ControlLoop, String> {
        self.authorize_plan_orchestrator(plan_id, caller)?;
        self.try_ext::<CuratorTabs>()
            .ok_or("Curator runtime is unavailable")?;
        let read = self
            .plan_store
            .curator_schedule_projection(plan_id)
            .map_err(|error| error.to_string())?;
        let plan = read.metadata();
        match plan.control_loop.mode {
            codeterm_types::plan::ControlLoopMode::Off => {
                return Err(
                    "Curator is off for this plan. Switch Team oversight to Curator in Plan settings."
                        .into(),
                );
            }
            codeterm_types::plan::ControlLoopMode::Heartbeat => {
                return Err(
                    "Plan is in Heartbeat mode. Switch Team oversight to Curator in Plan settings to run a Curator round."
                        .into(),
                );
            }
            codeterm_types::plan::ControlLoopMode::Curator => {}
        }
        if let Some(reason) = self.curator_suspended_reason_for_fields(
            &plan.mode,
            &plan.status,
            &plan.team_id,
            read.complete(),
        ) {
            let question = (reason == CuratorSuspension::WaitingOnHuman)
                .then(|| self.curator_waiting_question(&plan.team_id))
                .flatten();
            return Err(format!(
                "{}. {}",
                reason.description(question.as_deref()),
                reason.action_hint()
            ));
        }
        if let Err(refusal) = self.curator_live_seat(&plan.team_id, plan.owner.tab_id.as_deref()) {
            return Err(format!(
                "{}. {}",
                refusal.reason.description(refusal.cause.as_deref()),
                refusal.reason.action_hint()
            ));
        }
        if plan
            .team_id
            .as_deref()
            .and_then(|team| self.mux.read().team_workspace(team))
            .is_none()
        {
            return Err(format!(
                "{}. {}",
                CuratorFailure::ScheduleCreateFailed.description(Some("Team workspace absent")),
                CuratorFailure::ScheduleCreateFailed.action_hint()
            ));
        }
        if self.try_ext::<codeterm_service_core::CronState>().is_none() {
            return Err(format!(
                "{}. {}",
                CuratorFailure::ScheduleCreateFailed
                    .description(Some("Curator scheduler is unavailable")),
                CuratorFailure::ScheduleCreateFailed.action_hint()
            ));
        }
        drop(read);
        self.plan_store
            .edit_curator_state(plan_id, now, |plan| {
                curator::request_round_clearing_fallback(&mut plan.control_loop, true, now)
                    .map_err(codeterm_service_core::service::plan::PlanError::Validation)
            })
            .map_err(|error| error.to_string())?;
        self.reconcile_curator_id(plan_id, now)
            .map_err(|error| error.to_string())?;
        self.emit_committed_plan_changed(&plan_id);
        let state = super::project_control_loop(self, plan_id, now)?;
        if state.fallback_reason == Some(CuratorFailure::ScheduleCreateFailed) {
            return Err(format!(
                "{}. {}",
                CuratorFailure::ScheduleCreateFailed.description(state.schedule_error.as_deref()),
                CuratorFailure::ScheduleCreateFailed.action_hint()
            ));
        }
        Ok(state)
    }
}

pub trait CuratorManualExt {
    fn control_loop_run(
        &self,
        plan_id: &str,
        caller: &AuthenticatedPlanCaller,
        now: u64,
    ) -> Result<ControlLoop, String>;
}
