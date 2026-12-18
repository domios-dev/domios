//! Headless sessions under this instance's data dir. A cron run claims its
//! session or tab and is charged as a fact; anything else there is a named reject.

use std::path::Path;

use super::attribution::{now_epoch_secs, KpiAttribution};
use crate::agent::kpi_ledger::{identity_missing, KpiEventInput, KpiEventKind};

/// Reject reason for a data-dir transcript no cron run and no tab has claimed.
pub const REASON_UNBOUND_BACKGROUND: &str = "unbound_background";

/// Role stored on facts for a session a cron run owns.
pub const CRON_ROLE: &str = "Cron";

/// A tab or journal binding with no role, an empty role, or the `no_role` sentinel.
pub fn lacks_reported_role(role: Option<&str>) -> bool {
    match role.map(str::trim).filter(|role| !role.is_empty()) {
        None => true,
        Some(role) => role == identity_missing::NO_ROLE,
    }
}

/// A cron claim applies to a bound session only when that session has no real role.
/// A Worker or any other reported role is left unchanged.
pub fn cron_claim_for_roleless<'a>(
    role: Option<&str>,
    session_id: &str,
    tab_id: Option<&str>,
    claims: &'a [CronRunClaim],
) -> Option<&'a CronRunClaim> {
    if !lacks_reported_role(role) {
        return None;
    }
    matching_claim(session_id, tab_id, claims)
}

/// One cron history row that can claim a transcript, plus the job's charge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronRunClaim {
    pub run_id: String,
    pub started_at: u64,
    pub session_id: Option<String>,
    pub tab_id: Option<String>,
    pub workspace_id: String,
    pub team_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub provider: Option<String>,
}

/// How a data-dir or cron-linked transcript is charged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackgroundSession {
    Cron(CronRunClaim),
    Unbound,
}

/// `Some` when this session belongs to a cron run, or its cwd sits under one of
/// this instance's data-dir roots (`<data_dir>/workers`, `<data_dir>/general`)
/// and nothing claims it. A cwd that merely contains those words does not match.
pub fn classify_background_session(
    session_id: &str,
    tab_id: Option<&str>,
    cwd: Option<&str>,
    claims: &[CronRunClaim],
    data_roots: &[impl AsRef<Path>],
) -> Option<BackgroundSession> {
    if let Some(claim) = matching_claim(session_id, tab_id, claims) {
        return Some(BackgroundSession::Cron(claim.clone()));
    }
    let under_root = cwd.is_some_and(|cwd| {
        data_roots
            .iter()
            .any(|root| cwd_under_root(cwd, root.as_ref()))
    });
    under_root.then_some(BackgroundSession::Unbound)
}

fn matching_claim<'a>(
    session_id: &str,
    tab_id: Option<&str>,
    claims: &'a [CronRunClaim],
) -> Option<&'a CronRunClaim> {
    claims
        .iter()
        .filter(|claim| {
            claim.session_id.as_deref() == Some(session_id)
                || tab_id.is_some_and(|tab| claim.tab_id.as_deref() == Some(tab))
        })
        .max_by_key(|claim| claim.started_at)
}

/// The instance data dir's background roots. Callers pass `ServiceContext::data_dir`.
pub fn background_data_roots(data_dir: &Path) -> [std::path::PathBuf; 2] {
    [data_dir.join("workers"), data_dir.join("general")]
}

fn cwd_under_root(cwd: &str, root: &Path) -> bool {
    let root = normalize_path(&root.to_string_lossy());
    if root.is_empty() {
        return false;
    }
    let cwd = normalize_path(cwd);
    if paths_match(&cwd, &root) {
        return true;
    }
    let prefix = format!("{root}/");
    if cfg!(windows) {
        cwd.to_ascii_lowercase()
            .starts_with(&prefix.to_ascii_lowercase())
    } else {
        cwd.starts_with(&prefix)
    }
}

fn normalize_path(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_string()
}

fn paths_match(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn reported(value: Option<&str>, sentinel: &str) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != sentinel)
        .map(str::to_string)
}

/// Fact identity for a cron-owned session. Role is `Cron`. Workspace and team
/// come from the job. Model and effort stay with a prior live identity when the
/// job did not record them.
pub fn cron_identity(claim: &CronRunClaim, prior: Option<&KpiEventInput>) -> KpiEventInput {
    let model =
        reported(claim.model.as_deref(), identity_missing::MODEL_NOT_REPORTED).or_else(|| {
            reported(
                prior.and_then(|prior| prior.model.as_deref()),
                identity_missing::MODEL_NOT_REPORTED,
            )
        });
    let effort = reported(
        claim.effort.as_deref(),
        identity_missing::EFFORT_NOT_REPORTED,
    )
    .or_else(|| {
        reported(
            prior.and_then(|prior| prior.effort.as_deref()),
            identity_missing::EFFORT_NOT_REPORTED,
        )
    });
    let provider = reported(
        claim.provider.as_deref(),
        identity_missing::PROVIDER_NOT_REPORTED,
    )
    .or_else(|| {
        prior.and_then(|prior| {
            reported(
                Some(prior.provider.as_str()),
                identity_missing::PROVIDER_NOT_REPORTED,
            )
        })
    })
    .unwrap_or_else(|| identity_missing::PROVIDER_NOT_REPORTED.to_string());
    let mut attribution = KpiAttribution::for_tab(claim.tab_id.clone().unwrap_or_default());
    attribution.role = Some(CRON_ROLE);
    attribution.provider = provider;
    attribution.model =
        Some(model.unwrap_or_else(|| identity_missing::MODEL_NOT_REPORTED.to_string()));
    attribution.effort =
        Some(effort.unwrap_or_else(|| identity_missing::EFFORT_NOT_REPORTED.to_string()));
    attribution.workspace_id = Some(claim.workspace_id.clone());
    attribution.team_id = Some(
        reported(claim.team_id.as_deref(), "")
            .unwrap_or_else(|| identity_missing::NO_TEAM.to_string()),
    );
    attribution.plan_id = Some(identity_missing::NO_PLAN.to_string());
    attribution.work_unit_id = Some(format!("cron:{}", claim.run_id));
    attribution.mark_quota_stamped();
    attribution.event_at(KpiEventKind::TokenUsage, 0, now_epoch_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claim(session: Option<&str>, tab: Option<&str>, started: u64) -> CronRunClaim {
        CronRunClaim {
            run_id: format!("run-{started}"),
            started_at: started,
            session_id: session.map(str::to_string),
            tab_id: tab.map(str::to_string),
            workspace_id: "ws-cron".into(),
            team_id: Some("team-cron".into()),
            model: Some("sonnet".into()),
            effort: Some("medium".into()),
            provider: Some("fixture-provider".into()),
        }
    }

    #[test]
    fn a_cron_run_claims_its_session_or_its_tab() {
        let claims = vec![
            claim(Some("9fb4c092-session"), Some("0a03494a"), 10),
            claim(Some("older"), Some("0a03494a"), 4),
        ];
        let roots = [Path::new(r"D:\instances\dev\.domios")];
        let by_session = classify_background_session(
            "9fb4c092-session",
            None,
            Some(r"C:\elsewhere"),
            &claims,
            &roots,
        );
        assert!(
            matches!(by_session, Some(BackgroundSession::Cron(claim)) if claim.run_id == "run-10")
        );
        let by_tab = classify_background_session("other", Some("0a03494a"), None, &claims, &roots);
        assert!(matches!(by_tab, Some(BackgroundSession::Cron(claim)) if claim.started_at == 10));
    }

    #[test]
    fn only_this_instance_data_roots_are_unbound_background() {
        let roots = background_data_roots(Path::new(r"D:\instances\dev-data"));
        let claims = [claim(Some("owned"), None, 1)];
        assert!(matches!(
            classify_background_session(
                "loose",
                None,
                Some(r"D:\instances\dev-data\workers"),
                &claims,
                &roots,
            ),
            Some(BackgroundSession::Unbound)
        ));
        assert!(matches!(
            classify_background_session(
                "loose",
                None,
                Some(r"D:\instances\dev-data\general\pads"),
                &claims,
                &roots,
            ),
            Some(BackgroundSession::Unbound)
        ));
        assert_eq!(
            classify_background_session(
                "loose",
                None,
                Some(r"C:\Users\example\.domios\workers"),
                &claims,
                &roots,
            ),
            None,
            "another instance's data dir is not this service's root"
        );
        assert_eq!(
            classify_background_session(
                "loose",
                None,
                Some(r"D:\dev\domios-workers-notes"),
                &claims,
                &roots,
            ),
            None
        );
        assert!(matches!(
            classify_background_session("owned", None, Some(r"D:\dev\domios"), &claims, &roots),
            Some(BackgroundSession::Cron(_))
        ));
    }

    #[test]
    fn cron_identity_uses_the_run_role_workspace_and_team() {
        let claim = claim(Some("sid"), Some("tab-cron"), 3);
        let prior = KpiEventInput {
            plan_id: None,
            task_id: None,
            tab_id: "tab-cron".into(),
            role: Some(identity_missing::NO_ROLE.into()),
            provider: "fixture-provider".into(),
            model: Some("sonnet".into()),
            timestamp: 0,
            kind: KpiEventKind::TokenUsage,
            bytes: 0,
            tokens: None,
            dedup_key: None,
            workspace_id: None,
            tab_kind: None,
            team_id: None,
            effort: Some("medium".into()),
            quota_weekly_pct: None,
            work_unit_id: None,
            duration_ms: None,
        };
        let mut without_model = claim.clone();
        without_model.model = None;
        without_model.effort = None;
        let identity = cron_identity(&without_model, Some(&prior));
        assert_eq!(identity.role.as_deref(), Some(CRON_ROLE));
        assert_eq!(identity.workspace_id.as_deref(), Some("ws-cron"));
        assert_eq!(identity.team_id.as_deref(), Some("team-cron"));
        assert_eq!(identity.model.as_deref(), Some("sonnet"));
        assert_eq!(identity.effort.as_deref(), Some("medium"));
        assert_eq!(identity.work_unit_id.as_deref(), Some("cron:run-3"));
        assert_eq!(identity.plan_id.as_deref(), Some(identity_missing::NO_PLAN));
    }

    #[test]
    fn cron_identity_without_any_model_or_effort_carries_the_sentinels() {
        let mut bare = claim(Some("sid"), Some("tab-cron"), 3);
        bare.model = None;
        bare.effort = None;
        let identity = cron_identity(&bare, None);
        assert_eq!(
            identity.model.as_deref(),
            Some(identity_missing::MODEL_NOT_REPORTED)
        );
        assert_eq!(
            identity.effort.as_deref(),
            Some(identity_missing::EFFORT_NOT_REPORTED)
        );
    }

    #[test]
    fn a_tab_bound_roleless_session_takes_the_cron_claim_and_a_real_role_does_not() {
        let claims = vec![claim(Some("c354a8ed-session"), Some("907abf20"), 7)];
        let roleless = cron_claim_for_roleless(
            Some(identity_missing::NO_ROLE),
            "c354a8ed-session",
            Some("907abf20"),
            &claims,
        );
        assert!(matches!(roleless, Some(claim) if claim.run_id == "run-7"));
        let by_tab_only = cron_claim_for_roleless(None, "other-session", Some("907abf20"), &claims);
        assert!(by_tab_only.is_some());
        assert!(cron_claim_for_roleless(
            Some("Worker"),
            "c354a8ed-session",
            Some("907abf20"),
            &claims,
        )
        .is_none());
        assert!(
            cron_claim_for_roleless(None, "6ecea564-session", Some("unclaimed"), &claims).is_none()
        );
    }
}
