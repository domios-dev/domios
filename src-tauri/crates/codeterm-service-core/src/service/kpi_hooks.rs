//! Choke-point hooks for the KPI ledger. Every entry point returns immediately when
//! `kpi.enabled` is off, so a disabled ledger costs one boolean test and resolves no
//! attribution at all.
//!
//! Attribution target per kind: deliver/nudge/heartbeat charge the *recipient* tab
//! (where the injected bytes land), report charges the *reporting* tab, spawn charges
//! the *spawned* tab, tab creation charges the *created* tab.

use super::messenger::MessageKind;
use super::ServiceContext;
use crate::agent::kpi::{deliver_event_kind, KpiAttribution};
use crate::agent::kpi_ledger::{identity_missing, KpiEventKind, TabCreatedKind};
use codeterm_types::agent::role_kind::{builtins, query};

impl ServiceContext {
    /// Single identity choke-point: first hit wins, missing values become sentinels.
    /// Unresolvable tabs return `Err` so every writer skips the insert.
    pub(crate) fn kpi_attribution(
        &self,
        tab_id: &str,
    ) -> Result<KpiAttribution, super::plan::PlanError> {
        let resolved_tab = self.mux.read().resolve_tab_id(tab_id);
        if let Some(id) = resolved_tab.as_deref() {
            self.ensure_launch_effort_resolved(id);
        }
        let snapshot = {
            let mux = self.mux.read();
            let resolved = mux.resolve_tab_id(tab_id).ok_or_else(|| {
                super::plan::PlanError::Validation(format!(
                    "unresolvable tab for kpi attribution: {tab_id}"
                ))
            })?;
            let tab = mux.get_tab(&resolved).ok_or_else(|| {
                super::plan::PlanError::Validation(format!(
                    "unresolvable tab for kpi attribution: {tab_id}"
                ))
            })?;
            let kpi_work_unit_id = tab
                .agent_runtime_state
                .as_ref()
                .and_then(|state| state.get("kpi_work_unit_id"))
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let kpi_work_unit_plan = tab
                .agent_runtime_state
                .as_ref()
                .and_then(|state| state.get("kpi_work_unit_plan"))
                .and_then(|value| value.as_str())
                .map(str::to_string);
            let tab_team_id = tab.team_id.clone();
            let effort = tab
                .reasoning_effort_identity
                .actual
                .clone()
                .or_else(|| tab.reasoning_effort_identity.resolved.clone())
                .or_else(|| tab.reasoning_effort_identity.requested.clone())
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let workspace_from_tab = mux.find_workspace_for_tab(&resolved);
            let workspace_from_team_live = tab_team_id
                .as_deref()
                .and_then(|team_id| mux.team_workspace(team_id));
            let workspace_from_team_mint = tab_team_id.as_deref().and_then(|team_id| {
                mux.get_team(team_id)
                    .map(|team| team.workspace_id.clone())
                    .filter(|value| !value.trim().is_empty())
            });
            let unique_live_team_for_workspace =
                workspace_from_tab.as_ref().and_then(|workspace_id| {
                    let mut matches: Vec<String> = mux
                        .list_teams()
                        .into_iter()
                        .filter_map(|team| {
                            mux.team_workspace(&team.id)
                                .filter(|live| live == workspace_id)
                                .map(|_| team.id)
                        })
                        .collect();
                    matches.sort();
                    matches.dedup();
                    (matches.len() == 1).then(|| matches.pop().expect("len checked"))
                });
            AttributionMuxSnapshot {
                resolved,
                role: tab.role,
                role_profile: tab.role_profile.clone(),
                provider: tab.agent_type.clone(),
                tab_team_id,
                effort,
                workspace_from_tab,
                workspace_from_team_live,
                workspace_from_team_mint,
                unique_live_team_for_workspace,
                kpi_work_unit_id,
                kpi_work_unit_plan,
            }
        };

        // Session-scoped provider evidence only — never a launch-time guess.
        let model = self
            .verified_session_model(&snapshot.resolved)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let mut context = self
            .plan_store
            .kpi_plan_context_projection(&snapshot.resolved)?;

        let orch_like = query::anchors_team(snapshot.role, snapshot.role_profile.as_deref())
            || matches!(
                snapshot.role_profile.as_deref(),
                Some(builtins::ORCHESTRATOR) | Some(builtins::GENERAL_AGENT)
            );

        self.inherit_team_plan(&mut context, snapshot.tab_team_id.as_deref());

        let workspace_id = snapshot
            .workspace_from_tab
            .or(snapshot.workspace_from_team_live)
            .or(snapshot.workspace_from_team_mint);

        let plan_team = context
            .plan_id
            .as_deref()
            .and_then(|plan_id| self.plan_store.plan_team_id(plan_id))
            .flatten();
        let team_id = snapshot
            .tab_team_id
            .or(snapshot.unique_live_team_for_workspace)
            .or(plan_team);

        // Assigned task only; Orchestrator / Main stay NULL.
        let task_id = if orch_like { None } else { context.task_id };
        let plan_id = Some(kpi_plan_identity(context.plan_id));

        let work_unit_id = if let Some(task) = task_id.clone() {
            task
        } else if let Some(existing) = snapshot
            .kpi_work_unit_id
            .clone()
            .filter(|_| snapshot.kpi_work_unit_plan == plan_id)
        {
            existing
        } else {
            // A unit belongs to one plan: a tab that moved plans starts a new unit.
            self.store_kpi_work_unit(
                &snapshot.resolved,
                mint_kpi_work_unit_id(),
                plan_id.as_deref().unwrap_or_default(),
            )
            .map_err(|error| super::plan::PlanError::Validation(error))?
        };

        Ok(KpiAttribution::for_tab(snapshot.resolved)
            .plan(plan_id, task_id)
            .role(snapshot.role, snapshot.role_profile.as_deref())
            .provider(snapshot.provider)
            .model(Some(model.unwrap_or_else(|| {
                identity_missing::MODEL_NOT_REPORTED.to_string()
            })))
            .workspace(Some(workspace_id.unwrap_or_else(|| {
                identity_missing::WORKSPACE_NOT_RECORDED.to_string()
            })))
            .team(Some(
                team_id.unwrap_or_else(|| identity_missing::NO_TEAM.to_string()),
            ))
            .effort(Some(snapshot.effort.unwrap_or_else(|| {
                identity_missing::EFFORT_NOT_REPORTED.to_string()
            })))
            .work_unit(Some(work_unit_id)))
    }

    pub(crate) fn record_kpi_delivery(&self, to_tab: &str, kind: MessageKind, bytes: usize) {
        if !self.kpi.is_enabled() {
            return;
        }
        let Some(event_kind) = deliver_event_kind(kind) else {
            return;
        };
        let attribution = match self.kpi_attribution(to_tab) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        self.kpi
            .record(attribution.into_event(event_kind, bytes as u64));
    }

    /// Reports carry a plan/task already resolved through the report's own priority
    /// chain, which outranks the tab's raw binding. `report_id` is the ledger's own
    /// stable identity for this report (already used to guard its delivery state), so
    /// reusing it as the KPI dedup key makes a retried `submit_report` a no-op here too.
    pub fn record_kpi_report(
        &self,
        tab_id: &str,
        plan_id: Option<&str>,
        task_id: Option<&str>,
        model: Option<&str>,
        bytes: usize,
        report_id: &str,
    ) {
        if !self.kpi.is_enabled() {
            return;
        }
        let mut attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        if plan_id.is_some() {
            attribution.plan_id = plan_id.map(str::to_string);
            attribution.task_id = task_id.map(str::to_string);
            if let Some(task_id) = task_id {
                attribution.work_unit_id = Some(task_id.to_string());
            }
        }
        if let Some(model) = model {
            attribution.model = Some(model.to_string());
        }
        self.kpi.record(attribution.into_event_with_dedup(
            KpiEventKind::Report,
            bytes as u64,
            report_id.to_string(),
        ));
        // Worker reports often land before PTY idle quiescence; pull transcript
        // token_usage on the same tab so spawn/report cannot outrun settle ingest.
        self.request_kpi_usage_ingest(tab_id);
    }

    /// At spawn time the tab has no runtime model evidence yet, so the launch model is
    /// the only identity available.
    #[cfg(test)]
    pub(crate) fn record_kpi_spawn(&self, tab_id: &str, model: Option<&str>, brief_bytes: usize) {
        self.record_kpi_spawn_with_analytics(tab_id, model, brief_bytes, true);
    }

    pub(crate) fn record_kpi_spawn_with_analytics(
        &self,
        tab_id: &str,
        model: Option<&str>,
        brief_bytes: usize,
        record_product_analytics: bool,
    ) {
        if record_product_analytics {
            self.record_product_agent_spawned(tab_id);
        }
        if !self.kpi.is_enabled() {
            return;
        }
        let mut attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        if attribution.model.is_none() {
            attribution.model = model.map(str::to_string);
        }
        self.kpi
            .record(attribution.into_event(KpiEventKind::Spawn, brief_bytes as u64));
    }

    /// One row per tab a service path creates. Restores re-open recorded tabs through
    /// the multiplexer and never reach this, so they are not counted as new tabs.
    pub(crate) fn record_kpi_tab_created(&self, tab_id: &str, kind: TabCreatedKind) {
        if !self.kpi.is_enabled() {
            return;
        }
        let attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        self.kpi.record(attribution.into_tab_created_event(kind));
    }

    /// Single writer for the bounce/accept review verdicts (`socket/server/plan_review.rs`).
    /// `review_round` is fixed for the duration of a round (bounce is what bumps it), so
    /// `task_id:round:verdict` is already the system's own stable identity for "this
    /// round's verdict" — reusing it as the dedup key makes a retried RPC a no-op.
    pub fn record_kpi_review_verdict(
        &self,
        tab_id: &str,
        plan_id: &str,
        task_id: &str,
        verdict: KpiEventKind,
        review_round: u32,
        bytes: usize,
    ) {
        if !self.kpi.is_enabled() {
            return;
        }
        let mut attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        attribution.plan_id = Some(plan_id.to_string());
        attribution.task_id = Some(task_id.to_string());
        attribution.work_unit_id = Some(task_id.to_string());
        let dedup_key =
            crate::agent::kpi_ledger::review_verdict_dedup_key(task_id, review_round, verdict);
        self.kpi
            .record(attribution.into_event_with_dedup(verdict, bytes as u64, dedup_key));
    }

    /// Explicit owner-repeat bounce for an Overview owner-message unit (`owner:{send_id}`).
    /// Does not consult Use Jev and does not invent a judgment — the caller must already
    /// know the unit is a recorded repeat. Dedup makes a retried mark a no-op.
    pub fn record_kpi_owner_repeat_bounce(&self, tab_id: &str, owner_unit_id: &str, bytes: usize) {
        if !self.kpi.is_enabled() {
            return;
        }
        let owner_unit_id = owner_unit_id.trim();
        if owner_unit_id.is_empty() {
            log::warn!("[kpi] owner-repeat bounce missing unit id; event not recorded");
            return;
        }
        let mut attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        attribution.task_id = Some(owner_unit_id.to_string());
        attribution.work_unit_id = Some(owner_unit_id.to_string());
        let dedup_key = crate::agent::kpi_ledger::owner_repeat_bounce_dedup_key(owner_unit_id);
        self.kpi.record(attribution.into_event_with_dedup(
            KpiEventKind::Bounce,
            bytes as u64,
            dedup_key,
        ));
    }

    /// Self-reported Overview unit for Orchestrator/Main (no plan task_id).
    /// Restarts the tab turn clock. Quality minus stays on the previous unit
    /// until this call.
    /// Any tab of a Team with an active plan inherits that plan while unbound to a task.
    fn inherit_team_plan(
        &self,
        context: &mut codeterm_plan::service_plan::KpiPlanContextRead,
        team_id: Option<&str>,
    ) {
        if context.plan_id.is_some() {
            return;
        }
        if let Some((plan_id, _)) = team_id.and_then(|id| self.plan_store.active_plan_for_team(id))
        {
            context.plan_id = Some(plan_id);
            context.task_id = None;
        }
    }

    pub fn open_kpi_work_unit(&self, tab_id: &str) -> Result<serde_json::Value, String> {
        if !self.kpi.is_enabled() {
            return Err("kpi ledger not recording".into());
        }
        let snapshot = {
            let mux = self.mux.read();
            let resolved = mux
                .resolve_tab_id(tab_id)
                .ok_or_else(|| format!("unresolvable tab for usage unit new: {tab_id}"))?;
            let tab = mux
                .get_tab(&resolved)
                .ok_or_else(|| format!("unresolvable tab for usage unit new: {tab_id}"))?;
            let orch_like = query::anchors_team(tab.role, tab.role_profile.as_deref())
                || matches!(
                    tab.role_profile.as_deref(),
                    Some(builtins::ORCHESTRATOR) | Some(builtins::GENERAL_AGENT)
                );
            let previous = tab
                .agent_runtime_state
                .as_ref()
                .and_then(|state| state.get("kpi_work_unit_id"))
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            (resolved, orch_like, previous, tab.team_id.clone())
        };
        let (resolved, orch_like, previous, team_id) = snapshot;
        let mut context = self
            .plan_store
            .kpi_plan_context_projection(&resolved)
            .map_err(|error| format!("plan attribution failed: {error}"))?;
        if context.task_id.is_some() && !orch_like {
            return Err("this tab has an assigned plan task; Overview n is that task_id".into());
        }
        self.inherit_team_plan(&mut context, team_id.as_deref());
        let work_unit_id = mint_kpi_work_unit_id();
        self.store_kpi_work_unit(
            &resolved,
            work_unit_id.clone(),
            &kpi_plan_identity(context.plan_id),
        )?;
        Ok(serde_json::json!({
            "work_unit_id": work_unit_id,
            "previous_work_unit_id": previous,
        }))
    }

    fn store_kpi_work_unit(
        &self,
        tab_id: &str,
        work_unit_id: String,
        plan_id: &str,
    ) -> Result<String, String> {
        let at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let mut mux = self.mux.write();
        let tab = mux
            .get_tab_mut(tab_id)
            .ok_or_else(|| format!("unresolvable tab for usage unit: {tab_id}"))?;
        let state = tab
            .agent_runtime_state
            .get_or_insert_with(|| serde_json::json!({}));
        let Some(map) = state.as_object_mut() else {
            return Err("agent runtime state is not an object".into());
        };
        map.insert(
            "kpi_work_unit_id".into(),
            serde_json::json!(work_unit_id.clone()),
        );
        map.insert("kpi_work_unit_plan".into(), serde_json::json!(plan_id));
        map.insert(
            super::unit_hint::STARTED_AT_KEY.into(),
            serde_json::json!(at_ms),
        );
        map.insert(super::unit_hint::ROUNDS_KEY.into(), serde_json::json!(0));
        Ok(work_unit_id)
    }

    /// Executor self-minus. Effort comes from attribution onto the row. Never stores message text.
    pub fn record_kpi_quality_minus(
        &self,
        tab_id: &str,
        reason: &str,
    ) -> Result<serde_json::Value, String> {
        let reason = reason.trim();
        if reason != "correction" && reason != "scolding" {
            return Err("quality minus reason must be correction or scolding".into());
        }
        if !self.kpi.is_enabled() {
            return Err("kpi ledger not recording".into());
        }
        let attribution = self
            .kpi_attribution(tab_id)
            .map_err(|error| format!("plan attribution failed: {error}"))?;
        let effort = attribution.effort.clone();
        let nonce = uuid::Uuid::new_v4().to_string();
        let dedup_key =
            crate::agent::kpi_ledger::quality_minus_dedup_key(reason, effort.as_deref(), &nonce);
        let role = attribution.role.map(str::to_string);
        let model = attribution.model.clone();
        let provider = attribution.provider.clone();
        let recorded_tab = attribution.tab_id.clone();
        self.kpi.record(attribution.into_event_with_dedup(
            KpiEventKind::QualityMinus,
            0,
            dedup_key,
        ));
        Ok(serde_json::json!({
            "kind": "quality_minus",
            "reason": reason,
            "tab_id": recorded_tab,
            "role": role,
            "provider": provider,
            "model": model,
            "effort": effort,
        }))
    }

    pub fn record_kpi_event(&self, tab_id: &str, kind: KpiEventKind, bytes: usize) {
        if !self.kpi.is_enabled() {
            return;
        }
        let attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        self.kpi.record(attribution.into_event(kind, bytes as u64));
    }

    /// The tab's agent turn just settled, which is the one event that means its
    /// provider log grew. Bound to the turn boundary itself and never to a tab
    /// status value: a tab whose status never flips still finishes turns.
    pub fn on_agent_turn_settled(&self, tab_id: &str) {
        self.orchestration().curator_turn_settled(tab_id);
        self.count_unit_round(tab_id);
        // A declared session-file completion is the usage boundary. Settle reads through
        // the cursor; the follow records the completion line if it is appended later.
        match self.usage_follow_kind(tab_id) {
            super::kpi_usage_follow::UsageFollowKind::CompletionEvent
            | super::kpi_usage_follow::UsageFollowKind::Growth => {
                // Cursor ingest is cheap and off the ledger thread's caller. The follow
                // records bytes appended after this read; it is not a second full scan.
                self.request_kpi_usage_ingest(tab_id);
                self.arm_usage_follow(tab_id);
            }
            super::kpi_usage_follow::UsageFollowKind::SettleOnly => {
                self.request_kpi_usage_ingest(tab_id);
            }
        }
        self.record_lane_turn_boundary(tab_id);
    }

    pub(crate) fn count_unit_round(&self, tab_id: &str) {
        let mut mux = self.mux.write();
        let Some(map) = mux
            .get_tab_mut(tab_id)
            .and_then(|tab| tab.agent_runtime_state.as_mut())
            .and_then(|state| state.as_object_mut())
            .filter(|map| map.contains_key(super::unit_hint::STARTED_AT_KEY))
        else {
            return;
        };
        let rounds = map
            .get(super::unit_hint::ROUNDS_KEY)
            .and_then(|value| value.as_u64())
            .unwrap_or(0);
        map.insert(
            super::unit_hint::ROUNDS_KEY.into(),
            serde_json::json!(rounds + 1),
        );
    }

    /// Records the tab's current and archived provider sessions as bindings, then queues a
    /// forward-only pass over every source ever bound to the tab, each on its own cursor,
    /// so a session switched away from before its last turn was read still lands.
    /// Paths come from provider capabilities, never a per-provider layout.
    pub(crate) fn request_kpi_usage_ingest(&self, tab_id: &str) {
        if !self.kpi.is_enabled() {
            return;
        }
        self.kpi.set_provider_registry(self.agent_registry.clone());
        let mut attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        attribution.mark_quota_stamped();
        attribution.duration_ms = None;
        let session_id = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .and_then(|tab| tab.agent_session_id.clone())
        };
        self.stamp_roleless_cron(&mut attribution, session_id.as_deref());
        let bindings = self.tab_usage_bindings(&attribution);
        if bindings.is_empty() {
            log::debug!("[kpi] tab {tab_id}: no bound usage source yet");
        }
        self.kpi.register_bindings(bindings);
        self.kpi
            .request_tab_ingest(&attribution.tab_id.clone(), attribution);
    }

    pub(crate) fn record_kpi_runtime_usage(
        &self,
        tab_id: &str,
        provider_id: &str,
        thread_id: &str,
        usage: &codeterm_plugin::agent_runtime::TokenUsage,
        at_ms: u64,
        turn_started_at_ms: Option<u64>,
    ) {
        use codeterm_plugin::token_usage::UsageAccounting;
        if !self.kpi.is_enabled() {
            return;
        }
        let owns_session = {
            let mux = self.mux.read();
            mux.get_tab(tab_id).is_some_and(|tab| {
                tab.agent_type.as_deref() == Some(provider_id)
                    && tab.agent_session_id.as_deref() == Some(thread_id)
            })
        };
        if !owns_session {
            return;
        }
        let context = super::agent_runtime::engine::for_tab(tab_id)
            .filter(|session| session.provider == provider_id)
            .map(|session| session.context.lock().clone())
            .filter(|context| context.thread_id.as_deref() == Some(thread_id));
        let accounting = self
            .agent_registry
            .with_provider(provider_id, |p| match &context {
                Some(context) => p.runtime_usage_accounting(context),
                None => p.usage_accounting(),
            });
        if accounting != Some(UsageAccounting::RuntimeTurn) {
            return;
        }
        let Some(response) = usage.response_id.as_deref().filter(|id| !id.is_empty()) else {
            log::debug!("[kpi] runtime usage has no response identity");
            return;
        };
        let tokens = crate::agent::kpi_ledger::TokenCounts {
            input: usage.input_tokens,
            uncached_input: usage
                .input_tokens
                .saturating_sub(usage.cache_read_tokens.unwrap_or(0)),
            output: usage.output_tokens,
        };
        // token_usage without tokens is never written.
        if tokens.total() == 0 {
            log::debug!("[kpi] runtime usage skipped: zero tokens");
            return;
        }
        let mut attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) if attribution.provider == provider_id => attribution,
            Ok(_) => return,
            Err(error) => {
                log::warn!("[kpi] runtime usage attribution failed: {error}");
                return;
            }
        };
        attribution.mark_quota_stamped();
        // The response starts when the runtime turn's input was accepted; the tab clock
        // never stands in.
        let span = turn_started_at_ms.and_then(|start| at_ms.checked_sub(start));
        attribution.duration_ms = span.filter(|ms| *ms > 0);
        let refused = attribution.token_usage_refuse_reason().map(|reason| {
            match (reason, attribution.duration_ms) {
                ("duration_ms", None) => crate::agent::kpi::REASON_NO_INPUT_ANCHOR,
                _ => reason,
            }
        });
        if let Some(reason) = refused {
            log::warn!("[kpi] runtime token_usage refused: incomplete envelope ({reason})");
        }
        let identity = serde_json::json!([provider_id, thread_id, response]);
        self.kpi.record_runtime_usage(
            crate::agent::kpi_ledger::UsageCandidate {
                event: attribution.token_event_at(
                    tokens,
                    at_ms / 1000,
                    format!("usage:runtime:{identity}"),
                ),
                session_id: Some(thread_id.to_string()),
                response_id: Some(response.to_string()),
                ts_end_ms: attribution.duration_ms.map(|_| at_ms),
            },
            refused,
        );
    }
}

fn kpi_plan_identity(plan_id: Option<String>) -> String {
    plan_id
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| identity_missing::NO_PLAN.to_string())
}

fn mint_kpi_work_unit_id() -> String {
    format!("unit:{}", uuid::Uuid::new_v4())
}

pub(crate) fn preserve_kpi_work_unit(
    previous: Option<&serde_json::Value>,
    next: &mut serde_json::Value,
) {
    let (Some(prev), Some(dest)) = (
        previous.and_then(serde_json::Value::as_object),
        next.as_object_mut(),
    ) else {
        return;
    };
    for key in [
        "kpi_work_unit_id",
        "kpi_work_unit_plan",
        super::unit_hint::STARTED_AT_KEY,
        super::unit_hint::ROUNDS_KEY,
    ] {
        if !dest.contains_key(key) {
            if let Some(value) = prev.get(key) {
                dest.insert(key.into(), value.clone());
            }
        }
    }
}

pub(crate) fn with_preserved_kpi_work_unit(
    previous: Option<&serde_json::Value>,
    mut next: Option<serde_json::Value>,
) -> Option<serde_json::Value> {
    if let Some(dest) = next.as_mut() {
        preserve_kpi_work_unit(previous, dest);
    }
    next
}

pub(crate) fn stamp_tab_turn_started(runtime_state: &mut Option<serde_json::Value>, at_ms: u64) {
    let state = runtime_state.get_or_insert_with(|| serde_json::json!({}));
    let Some(map) = state.as_object_mut() else {
        return;
    };
    if map
        .get("active_turn_started_at_ms")
        .and_then(|value| value.as_u64())
        .is_some()
    {
        return;
    }
    map.insert("active_turn_started_at_ms".into(), serde_json::json!(at_ms));
}

pub(crate) fn settle_tab_turn_duration(runtime_state: &mut Option<serde_json::Value>, at_ms: u64) {
    let Some(state) = runtime_state.as_mut() else {
        return;
    };
    let Some(map) = state.as_object_mut() else {
        return;
    };
    let start = map
        .remove("active_turn_started_at_ms")
        .and_then(|value| value.as_u64());
    let Some(start) = start else {
        return;
    };
    let ms = at_ms.saturating_sub(start);
    if ms > 0 {
        map.insert("last_turn_duration_ms".into(), serde_json::json!(ms));
    }
}

struct AttributionMuxSnapshot {
    resolved: String,
    role: Option<crate::multiplexer::types::AgentRole>,
    role_profile: Option<String>,
    provider: Option<String>,
    tab_team_id: Option<String>,
    effort: Option<String>,
    workspace_from_tab: Option<String>,
    workspace_from_team_live: Option<String>,
    workspace_from_team_mint: Option<String>,
    unique_live_team_for_workspace: Option<String>,
    kpi_work_unit_id: Option<String>,
    kpi_work_unit_plan: Option<String>,
}

#[cfg(test)]
mod tests;
