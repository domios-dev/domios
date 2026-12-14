//! Choke-point hooks for the KPI ledger. Every entry point returns immediately when
//! `kpi.enabled` is off, so a disabled ledger costs one boolean test and resolves no
//! attribution at all.
//!
//! Attribution target per kind: deliver/nudge/heartbeat charge the *recipient* tab
//! (where the injected bytes land), report charges the *reporting* tab, spawn charges
//! the *spawned* tab, tab creation charges the *created* tab.

use super::messenger::MessageKind;
use super::ServiceContext;
use crate::agent::kpi::{deliver_event_kind, KpiAttribution, UsageSource};
use crate::agent::kpi_ledger::{KpiEventKind, TabCreatedKind};

impl ServiceContext {
    pub(crate) fn kpi_attribution(
        &self,
        tab_id: &str,
    ) -> Result<KpiAttribution, super::plan::PlanError> {
        let (resolved, role, role_profile, provider, workspace_id) = {
            let mux = self.mux.read();
            let resolved = mux
                .resolve_tab_id(tab_id)
                .unwrap_or_else(|| tab_id.to_string());
            let tab = mux.get_tab(&resolved);
            (
                resolved.clone(),
                tab.and_then(|p| p.role),
                tab.and_then(|p| p.role_profile.clone()),
                tab.and_then(|p| p.agent_type.clone()),
                mux.find_workspace_for_tab(&resolved),
            )
        };
        // Session-scoped provider evidence, or nothing: a tab the model poller has
        // not reached must not fall back to a provider or launch-time guess.
        let model = self.verified_session_model(&resolved);
        let context = self.plan_store.kpi_plan_context_projection(&resolved)?;
        Ok(KpiAttribution::for_tab(resolved)
            .plan(context.plan_id, context.task_id)
            .role(role, role_profile.as_deref())
            .provider(provider)
            .model(model)
            .workspace(workspace_id))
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
        }
        if let Some(model) = model {
            attribution.model = Some(model.to_string());
        }
        self.kpi.record(attribution.into_event_with_dedup(
            KpiEventKind::Report,
            bytes as u64,
            report_id.to_string(),
        ));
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
        let dedup_key = format!("{task_id}:{review_round}:{}", verdict.label());
        self.kpi
            .record(attribution.into_event_with_dedup(verdict, bytes as u64, dedup_key));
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
        self.request_kpi_usage_ingest(tab_id);
        self.record_lane_turn_boundary(tab_id);
    }

    /// Queues a forward-only pass over each of the tab's provider session logs, every one
    /// on its own cursor. Paths come from provider capabilities, never a per-provider layout.
    pub(crate) fn request_kpi_usage_ingest(&self, tab_id: &str) {
        if !self.kpi.is_enabled() {
            return;
        }
        self.kpi.set_provider_registry(self.agent_registry.clone());
        let Some(sources) = self.tab_usage_sources(tab_id) else {
            return;
        };
        let attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) => attribution,
            Err(error) => {
                log::warn!("[kpi] plan attribution failed: {error}; event not recorded");
                return;
            }
        };
        for source in sources {
            self.kpi.request_ingest(source, attribution.clone());
        }
    }

    pub(crate) fn record_kpi_runtime_usage(
        &self,
        tab_id: &str,
        provider_id: &str,
        thread_id: &str,
        usage: &codeterm_plugin::agent_runtime::TokenUsage,
        at_ms: u64,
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
        let attribution = match self.kpi_attribution(tab_id) {
            Ok(attribution) if attribution.provider == provider_id => attribution,
            Ok(_) => return,
            Err(error) => {
                log::warn!("[kpi] runtime usage attribution failed: {error}");
                return;
            }
        };
        let tokens = crate::agent::kpi_ledger::TokenCounts {
            input: usage.input_tokens,
            uncached_input: usage
                .input_tokens
                .saturating_sub(usage.cache_read_tokens.unwrap_or(0)),
            output: usage.output_tokens,
        };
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
                ts_end_ms: None,
            },
            None,
        );
    }

    /// An unresolvable source used to return `None` without a trace, so a tab whose
    /// session was never bound recorded nothing and said nothing. Name the missing
    /// input instead: silence here reads exactly like a tab that spent nothing.
    fn tab_usage_sources(&self, tab_id: &str) -> Option<Vec<UsageSource>> {
        let (resolved, agent_type, cwd, session_id) = {
            let mux = self.mux.read();
            let resolved = mux.resolve_tab_id(tab_id)?;
            let tab = mux.get_tab(&resolved)?;
            (
                resolved,
                tab.agent_type.clone(),
                tab.cwd.clone(),
                tab.agent_session_id.clone(),
            )
        };
        let missing = match (&agent_type, &cwd, &session_id) {
            (None, _, _) => Some("agent_type"),
            (_, None, _) => Some("cwd"),
            (_, _, None) => Some("session_id"),
            _ => None,
        };
        if let Some(missing) = missing {
            log::debug!("[kpi] tab {tab_id}: no usage source, {missing} unknown");
            return None;
        }
        let (agent_type, cwd, session_id) = (agent_type?, cwd?, session_id?);
        let runtime_context = super::agent_runtime::engine::for_tab(&resolved)
            .filter(|session| session.provider == agent_type)
            .map(|session| session.context.lock().clone())
            .filter(|context| context.thread_id.as_deref() == Some(session_id.as_str()));
        // Every source is keyed off the tab's own session id, never a sibling's.
        let Some(sources) = self.agent_registry.with_provider(&agent_type, |provider| {
            let accounting = match &runtime_context {
                Some(context) => provider.runtime_usage_accounting(context),
                None => provider.usage_accounting(),
            };
            if accounting != codeterm_plugin::token_usage::UsageAccounting::Transcript {
                return Vec::new();
            }
            provider.usage_sources(&cwd, &session_id)
        }) else {
            log::debug!("[kpi] tab {tab_id}: provider {agent_type} is not registered");
            return None;
        };
        if sources.is_empty() {
            log::debug!(
                "[kpi] tab {tab_id}: provider {agent_type} names no usage source for {session_id}"
            );
        }
        Some(
            sources
                .into_iter()
                .map(|source| UsageSource {
                    path: source.path,
                    session_id: source.session_id,
                })
                .collect(),
        )
    }
}
