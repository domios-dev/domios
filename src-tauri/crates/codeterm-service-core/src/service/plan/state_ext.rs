use std::collections::HashSet;

use crate::plan::coverage::compute_coverage_report;
use crate::plan::peer::resolve_planner_ref;
use crate::plan::{CuratorOutcome, PlanMode, PlanStatus, PlannerRef};
use crate::service::curator_runtime::CuratorStatusInput;
use crate::service::plan::ui_projections::views::PlanSummaryControlLoop;
use crate::service::plan::{build_plan_state_snapshot, PlanError, PlanStateSnapshot};
use crate::service::ServiceContext;
use codeterm_plan::service_plan::state::{lane_rows, window::StateWindowRequest};

fn fallback_round_cause(
    last_round: Option<&crate::plan::CuratorRound>,
    fallback: Option<crate::plan::CuratorFailure>,
) -> Option<&str> {
    let round = last_round?;
    let reason = fallback?;
    (round.outcome == CuratorOutcome::Fallback
        && round.reason == reason.as_str()
        && !round.summary.trim().is_empty()
        && round.summary.trim() != reason.as_str())
    .then_some(round.summary.as_str())
}

impl ServiceContext {
    pub fn build_plan_board_state(
        &self,
        plan_id: &str,
        now_ms: u64,
        event_offset: usize,
        include_events: bool,
    ) -> Result<serde_json::Value, PlanError> {
        let mut read = self.plan_store.board_state_projection(
            plan_id,
            now_ms,
            event_offset,
            include_events,
        )?;
        let last_cause = fallback_round_cause(
            read.value.control_loop.last_round.as_ref(),
            read.value.control_loop.fallback_reason,
        );
        let projected = self
            .orchestration()
            .curator_status_projection(&CuratorStatusInput {
                plan_id: Some(plan_id),
                plan_mode: &read.mode,
                plan_status: &read.status,
                team_id: &read.team_id,
                owner_tab_id: read.owner_tab_id.as_deref(),
                complete: read.complete,
                loop_mode: read.value.control_loop.mode,
                running: read.value.control_loop.running.is_some(),
                next_at: read.value.control_loop.next_at,
                fallback_reason: read.value.control_loop.fallback_reason,
                schedule_error: read.value.control_loop.schedule_error.as_deref(),
                last_round_cause: last_cause,
            });
        read.value.control_loop.suspended_reason = Some(projected.suspended_reason);
        read.value.control_loop.fallback_reason = projected.fallback_reason;
        read.value.control_loop.status_reason = projected.status_reason;
        read.value.control_loop.next_at = projected.next_at;
        read.value.mission_control.spend = Some(super::mission_control_ext::machine_spend(self));
        serde_json::to_value(read.value).map_err(|error| PlanError::Io(error.to_string()))
    }

    pub fn overlay_plan_summary_control_loop(&self, value: &mut serde_json::Value) {
        let Some(control_value) = value.get("control_loop").filter(|entry| entry.is_object())
        else {
            return;
        };
        let Ok(mut control) =
            serde_json::from_value::<PlanSummaryControlLoop>(control_value.clone())
        else {
            return;
        };
        let Ok(mode) = serde_json::from_value::<PlanMode>(value["mode"].clone()) else {
            return;
        };
        let Ok(status) = serde_json::from_value::<PlanStatus>(value["status"].clone()) else {
            return;
        };
        let team_id = value["team_id"].as_str().map(str::to_string);
        let owner_tab_id = value["owner"]["tab_id"].as_str();
        let total = value["task_counts"]["total"].as_u64().unwrap_or(0);
        let done = value["task_counts"]["done"].as_u64().unwrap_or(0);
        let cancelled = value["task_counts"]["cancelled"].as_u64().unwrap_or(0);
        let complete = total > 0 && done + cancelled == total;
        let projected = self
            .orchestration()
            .curator_status_projection(&CuratorStatusInput {
                plan_id: value["id"].as_str(),
                plan_mode: &mode,
                plan_status: &status,
                team_id: &team_id,
                owner_tab_id,
                complete,
                loop_mode: control.mode,
                running: control.running.is_some(),
                next_at: control.next_at,
                fallback_reason: control.fallback_reason,
                schedule_error: control.schedule_error.as_deref(),
                last_round_cause: None,
            });
        control.suspended_reason = projected.suspended_reason;
        control.fallback_reason = projected.fallback_reason;
        control.status_reason = projected.status_reason;
        control.next_at = projected.next_at;
        if let Ok(encoded) = serde_json::to_value(control) {
            value["control_loop"] = encoded;
        }
    }

    pub fn build_plan_state(
        &self,
        plan_id: &str,
        now_ms: u64,
    ) -> Result<PlanStateSnapshot, PlanError> {
        self.build_plan_state_with_window(plan_id, now_ms, StateWindowRequest::default())
    }

    pub fn build_plan_state_with_window(
        &self,
        plan_id: &str,
        now_ms: u64,
        window: StateWindowRequest,
    ) -> Result<PlanStateSnapshot, PlanError> {
        let read = self.plan_store.status_projection(plan_id, now_ms)?;
        let plan = read.input();
        let coverage = compute_coverage_report(plan);
        let reconcile = self.reconcile_plan_record(plan, false, None, now_ms)?;
        let drift = reconcile.drift;
        let cleanup_debt = reconcile.cleanup_debt;

        let mut live_tabs: HashSet<String> = HashSet::new();
        let mut probed: HashSet<String> = HashSet::new();
        for task in &plan.tasks {
            if let Some(tab) = task.assigned_tab_id.as_deref() {
                if probed.insert(tab.to_string()) && self.tab_probe(tab).live_agent {
                    live_tabs.insert(tab.to_string());
                }
            }
        }
        if let Some(PlannerRef::Tab { tab_id, .. }) = &plan.planner {
            if probed.insert(tab_id.clone()) && self.tab_probe(tab_id).live_agent {
                live_tabs.insert(tab_id.clone());
            }
        }
        let lanes = lane_rows::build_lane_rows(plan, |p| self.tab_probe(p), now_ms);
        let planner_resolution =
            resolve_planner_ref(&plan.planner, &plan.owner, |tab_id| self.tab_probe(tab_id));
        let mut snapshot = build_plan_state_snapshot(
            plan,
            coverage,
            drift,
            cleanup_debt,
            lanes,
            &live_tabs,
            Some(planner_resolution),
            now_ms,
        );
        read.apply_history_facts(&mut snapshot, now_ms);
        snapshot.mission_control.kpi = super::mission_control_ext::plan_kpi(self, plan_id);
        let last_cause = fallback_round_cause(
            snapshot.control_loop.last_round.as_ref(),
            snapshot.control_loop.fallback_reason,
        );
        let projected = self
            .orchestration()
            .curator_status_projection(&CuratorStatusInput {
                plan_id: Some(plan_id),
                plan_mode: &plan.mode,
                plan_status: &plan.status,
                team_id: &plan.team_id,
                owner_tab_id: plan.owner.tab_id.as_deref(),
                complete: snapshot.task_counts.total > 0
                    && snapshot.task_counts.done + snapshot.task_counts.cancelled
                        == snapshot.task_counts.total,
                loop_mode: snapshot.control_loop.mode,
                running: snapshot.control_loop.running.is_some(),
                next_at: snapshot.control_loop.next_at,
                fallback_reason: snapshot.control_loop.fallback_reason,
                schedule_error: snapshot.control_loop.schedule_error.as_deref(),
                last_round_cause: last_cause,
            });
        snapshot.control_loop.suspended_reason = projected.suspended_reason;
        snapshot.control_loop.fallback_reason = projected.fallback_reason;
        snapshot.control_loop.status_reason = projected.status_reason;
        snapshot.control_loop.next_at = projected.next_at;
        snapshot.mission_control.spend = super::mission_control_ext::machine_spend(self);
        snapshot.window_details(window);
        Ok(snapshot)
    }
}
