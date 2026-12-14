use super::{FractionalTotals, GroupRow, KeyReason, NormalizedGroupRow, ScopeDirectory, Totals};

/// Write-contract sentinels stored in identity columns (same strings as kpi ledger).
pub mod identity_sentinel {
    pub const NO_TEAM: &str = "no_team";
    pub const NO_PLAN: &str = "no_plan";
    pub const WORKSPACE_NOT_RECORDED: &str = "workspace_not_recorded";
}

/// Strip empty / explicit-absent identity values so GROUP BY matches the row column.
pub fn identity_id<'a>(raw: Option<&'a str>, absent: &str) -> Option<&'a str> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        None => None,
        Some(id) if id == absent => None,
        Some(id) => Some(id),
    }
}

/// Team bucket from `row.team_id` — never a plans.db join.
pub fn team_from_row_id(
    directory: &ScopeDirectory,
    team_id: Option<&str>,
) -> (Option<String>, Option<KeyReason>) {
    match identity_id(team_id, identity_sentinel::NO_TEAM) {
        None => (None, Some(KeyReason::NoTeam)),
        Some(team) if directory.teams.contains_key(team) => (Some(team.to_string()), None),
        Some(team) => (Some(team.to_string()), Some(KeyReason::TeamDeleted)),
    }
}

/// The one display name of a canonical role id, for every Overview row.
pub fn role_label(id: &str) -> String {
    match id {
        "general_agent" => "Main".into(),
        other => {
            let mut chars = other.chars();
            chars
                .next()
                .map(|first| first.to_uppercase().chain(chars).collect())
                .unwrap_or_default()
        }
    }
}

/// Stable Overview unit key: COUNT DISTINCT work_unit_id.
pub fn work_unit_key(work_unit_id: Option<&str>, fallback: &str) -> String {
    work_unit_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

/// Canonical snake_case role id used by Overview filters and bounce counting.
pub fn normalize_role(role: Option<&str>) -> Option<String> {
    let raw = role.map(str::trim).filter(|value| !value.is_empty())?;
    let key = raw
        .chars()
        .map(|ch| {
            if ch.is_whitespace() || ch == '-' {
                '_'
            } else {
                ch.to_ascii_lowercase()
            }
        })
        .collect::<String>();
    Some(match key.as_str() {
        "main" | "general_agent" => "general_agent".into(),
        "orchestrator" => "orchestrator".into(),
        "planner" => "planner".into(),
        "worker" => "worker".into(),
        "curator" => "curator".into(),
        other => other.to_string(),
    })
}

pub fn owner_message_role(role: Option<&str>) -> bool {
    matches!(
        normalize_role(role).as_deref(),
        Some("orchestrator") | Some("general_agent")
    )
}

pub fn roles_equal(selected: &Option<String>, actual: Option<&str>) -> bool {
    selected.as_deref() == normalize_role(actual).as_deref()
}

pub fn counted_bounce_role(role: Option<&str>) -> bool {
    owner_message_role(role)
}

/// Turns/task below 1, or turns missing while tasks exist, is a defect — omit the average.
pub fn turns_per_task_or_defect(turns: u64, tasks: u64) -> Option<f64> {
    if tasks == 0 || turns == 0 {
        return None;
    }
    let value = turns as f64 / tasks as f64;
    if value < 1.0 {
        None
    } else {
        Some(value)
    }
}

pub fn divide_totals(totals: &Totals, tasks: u64) -> FractionalTotals {
    if tasks == 0 {
        return FractionalTotals::default();
    }
    let n = tasks as f64;
    FractionalTotals {
        new_input: totals.new_input as f64 / n,
        generated: totals.generated as f64 / n,
        read_from_cache: totals.read_from_cache as f64 / n,
        turns: totals.turns as f64 / n,
    }
}

/// Same hierarchy as totals; each volume column is the fractional mean per task.
pub fn normalize_group_tree(rows: &[GroupRow]) -> Vec<NormalizedGroupRow> {
    rows.iter()
        .map(|row| {
            let tasks = row
                .task_metrics
                .as_ref()
                .map(|metrics| metrics.tasks)
                .unwrap_or(0);
            NormalizedGroupRow {
                key: row.key.clone(),
                label: row.label.clone(),
                totals: divide_totals(&row.totals, tasks),
                children: normalize_group_tree(&row.children),
                task_metrics: row.task_metrics.clone(),
            }
        })
        .collect()
}
