//! Pure attribution + kind-mapping rules shared by every choke point. Kept free of
//! `ServiceContext` so the wiring contract is unit-testable without a live daemon.

use crate::agent::kpi_ledger::{
    identity_missing, KpiEventInput, KpiEventKind, TabCreatedKind, TokenCounts,
};
use crate::service::messenger::MessageKind;

/// Identity of the tab an event is charged to, resolved once per event at the choke point.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct KpiAttribution {
    pub plan_id: Option<String>,
    pub task_id: Option<String>,
    pub tab_id: String,
    pub role: Option<&'static str>,
    pub provider: String,
    pub model: Option<String>,
    /// The workspace holding the tab when the event is written.
    pub workspace_id: Option<String>,
    /// Team charged for the event; may hold a missing-reason sentinel.
    pub team_id: Option<String>,
    /// Reasoning effort identity; may hold a missing-reason sentinel.
    pub effort: Option<String>,
    /// Weekly quota percent; None means unavailable after the settle stamp ran.
    pub quota_weekly_pct: Option<f64>,
    /// Settle stamp ran; required before a token_usage insert even when pct is None.
    pub quota_stamped: bool,
    /// Stable unit the fold COUNTs DISTINCT.
    pub work_unit_id: Option<String>,
    /// Wall duration carried onto token (and other) events.
    pub duration_ms: Option<u64>,
}

/// Descriptor labels keep the delivery path clear of `{:?}` formatting machinery.
fn role_label(
    role: crate::multiplexer::types::AgentRole,
    role_profile: Option<&str>,
) -> &'static str {
    codeterm_types::agent::role_kind::kind_label(Some(role), role_profile)
        .unwrap_or_else(|| role.label())
}

impl KpiAttribution {
    pub fn for_tab(tab_id: impl Into<String>) -> Self {
        Self {
            tab_id: tab_id.into(),
            ..Default::default()
        }
    }

    pub fn plan(mut self, plan_id: Option<String>, task_id: Option<String>) -> Self {
        self.plan_id = plan_id;
        self.task_id = task_id;
        self
    }

    pub fn role(
        mut self,
        role: Option<crate::multiplexer::types::AgentRole>,
        role_profile: Option<&str>,
    ) -> Self {
        self.role = Some(match role {
            Some(role) => role_label(role, role_profile),
            None => identity_missing::NO_ROLE,
        });
        self
    }

    pub fn provider(mut self, provider: Option<String>) -> Self {
        self.provider = provider
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| identity_missing::PROVIDER_NOT_REPORTED.to_string());
        self
    }

    pub fn model(mut self, model: Option<String>) -> Self {
        self.model = model;
        self
    }

    pub fn workspace(mut self, workspace_id: Option<String>) -> Self {
        self.workspace_id = workspace_id;
        self
    }

    pub fn team(mut self, team_id: Option<String>) -> Self {
        self.team_id = team_id;
        self
    }

    pub fn effort(mut self, effort: Option<String>) -> Self {
        self.effort = effort;
        self
    }

    pub fn quota_weekly_pct(mut self, quota_weekly_pct: Option<f64>) -> Self {
        self.quota_weekly_pct = quota_weekly_pct;
        self
    }

    pub fn work_unit(mut self, work_unit_id: Option<String>) -> Self {
        self.work_unit_id = work_unit_id;
        self
    }

    pub fn duration_ms(mut self, duration_ms: Option<u64>) -> Self {
        self.duration_ms = duration_ms;
        self
    }

    /// Marks the settle quota path complete; `None` stays the unavailable percent.
    pub fn mark_quota_stamped(&mut self) {
        self.quota_stamped = true;
    }

    /// First missing token_usage identity field, if any. Sentinels count as present.
    pub fn token_usage_refuse_reason(&self) -> Option<&'static str> {
        fn missing(value: Option<&str>) -> bool {
            value
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .is_none()
        }
        if self.provider.trim().is_empty() {
            return Some("provider");
        }
        if missing(self.model.as_deref()) {
            return Some("model");
        }
        if missing(self.effort.as_deref()) {
            return Some("effort");
        }
        if missing(self.role) {
            return Some("role");
        }
        if missing(self.workspace_id.as_deref()) {
            return Some("workspace_id");
        }
        if missing(self.team_id.as_deref()) {
            return Some("team_id");
        }
        if missing(self.plan_id.as_deref()) {
            return Some("plan_id");
        }
        if missing(self.work_unit_id.as_deref()) {
            return Some("work_unit_id");
        }
        if self.duration_ms.filter(|ms| *ms > 0).is_none() {
            return Some("duration_ms");
        }
        if !self.quota_stamped {
            return Some("quota");
        }
        None
    }

    /// Consumes the attribution — choke points resolve one per event, so moving the
    /// owned identity strings keeps the delivery path free of clone traffic.
    pub fn into_event(self, kind: KpiEventKind, bytes: u64) -> KpiEventInput {
        self.into_event_at(kind, bytes, now_epoch_secs())
    }

    pub fn into_event_at(self, kind: KpiEventKind, bytes: u64, timestamp: u64) -> KpiEventInput {
        KpiEventInput {
            plan_id: self.plan_id,
            task_id: self.task_id,
            tab_id: self.tab_id,
            role: self.role.map(str::to_string),
            provider: self.provider,
            model: self.model,
            timestamp,
            kind,
            bytes,
            tokens: None,
            dedup_key: None,
            workspace_id: self.workspace_id,
            tab_kind: None,
            team_id: self.team_id,
            effort: self.effort,
            quota_weekly_pct: self.quota_weekly_pct,
            work_unit_id: self.work_unit_id,
            duration_ms: self.duration_ms,
        }
    }

    pub fn event_at(&self, kind: KpiEventKind, bytes: u64, timestamp: u64) -> KpiEventInput {
        self.clone().into_event_at(kind, bytes, timestamp)
    }

    /// Same as [`Self::into_event`] but stamps a stable retry-safe `dedup_key` — use
    /// for kinds that have one (report id, `task_id:round:verdict`, ...).
    pub fn into_event_with_dedup(
        self,
        kind: KpiEventKind,
        bytes: u64,
        dedup_key: String,
    ) -> KpiEventInput {
        KpiEventInput {
            dedup_key: Some(dedup_key),
            ..self.into_event(kind, bytes)
        }
    }

    /// `response_key` names the provider response; the ledger keeps one row per key.
    pub fn token_event_at(
        &self,
        tokens: TokenCounts,
        timestamp: u64,
        response_key: String,
    ) -> KpiEventInput {
        KpiEventInput {
            tokens: Some(tokens),
            dedup_key: Some(response_key),
            ..self
                .clone()
                .into_event_at(KpiEventKind::TokenUsage, tokens.total(), timestamp)
        }
    }

    /// The identity a stored binding carries, so usage read after its tab closed is
    /// charged as the live tab would have charged it. The percent here is not the fact
    /// stamp; each fact is stamped from the snapshot at its own time.
    pub fn from_identity(identity: &KpiEventInput) -> Self {
        Self {
            plan_id: identity.plan_id.clone(),
            task_id: identity.task_id.clone(),
            tab_id: identity.tab_id.clone(),
            role: identity.role.as_deref().map(static_label),
            provider: identity.provider.clone(),
            model: identity.model.clone(),
            workspace_id: identity.workspace_id.clone(),
            team_id: identity.team_id.clone(),
            effort: identity.effort.clone(),
            quota_weekly_pct: identity.quota_weekly_pct,
            quota_stamped: true,
            work_unit_id: identity.work_unit_id.clone(),
            duration_ms: None,
        }
    }

    /// Creation precedes any task binding; keep attribution plan (usually `no_plan`).
    pub fn into_tab_created_event(self, kind: TabCreatedKind) -> KpiEventInput {
        KpiEventInput {
            task_id: None,
            tab_kind: Some(kind),
            ..self.into_event(KpiEventKind::TabCreated, 0)
        }
    }
}

/// Which ledger kind a `Messenger::deliver` call contributes. `Reminder` returns `None`
/// because the nudge scheduler is that traffic's single writer — counting it here too
/// would double-charge the same bytes.
pub fn deliver_event_kind(kind: MessageKind) -> Option<KpiEventKind> {
    match kind {
        MessageKind::Message | MessageKind::Mesh | MessageKind::Telegram | MessageKind::Pebble => {
            Some(KpiEventKind::Send)
        }
        MessageKind::Report | MessageKind::Reminder | MessageKind::System => None,
    }
}

/// Role labels are a small closed set, so each distinct stored label is leaked once.
fn static_label(label: &str) -> &'static str {
    static LABELS: std::sync::LazyLock<
        parking_lot::Mutex<std::collections::HashSet<&'static str>>,
    > = std::sync::LazyLock::new(Default::default);
    let mut labels = LABELS.lock();
    if let Some(known) = labels.get(label) {
        return *known;
    }
    let leaked: &'static str = Box::leak(label.to_owned().into_boxed_str());
    labels.insert(leaked);
    leaked
}

pub fn now_epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multiplexer::types::AgentRole;

    fn complete_attribution() -> KpiAttribution {
        let mut attribution = KpiAttribution::for_tab("tab-refuse")
            .plan(Some(identity_missing::NO_PLAN.into()), None)
            .role(Some(AgentRole::Worker), None)
            .provider(Some("acp".into()))
            .model(Some(identity_missing::MODEL_NOT_REPORTED.into()))
            .workspace(Some("ws-refuse".into()))
            .team(Some(identity_missing::NO_TEAM.into()))
            .effort(Some(identity_missing::EFFORT_NOT_REPORTED.into()))
            .work_unit(Some("tab:tab-refuse".into()))
            .duration_ms(Some(900));
        attribution.mark_quota_stamped();
        attribution
    }

    #[test]
    fn token_usage_refuse_reason_treats_none_and_zero_duration_as_missing() {
        let complete = complete_attribution();
        assert_eq!(complete.token_usage_refuse_reason(), None);

        let mut missing = complete.clone();
        missing.duration_ms = None;
        assert_eq!(missing.token_usage_refuse_reason(), Some("duration_ms"));

        let mut zero = complete;
        zero.duration_ms = Some(0);
        assert_eq!(zero.token_usage_refuse_reason(), Some("duration_ms"));
    }
}
