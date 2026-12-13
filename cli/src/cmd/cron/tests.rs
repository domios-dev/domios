use super::cron_completion_params;

#[test]
fn history_tells_skips_check_errors_and_missed_runs_apart() {
    let unfired = |status: &str, reason: Option<&str>| {
        super::run_outcome(&serde_json::json!({
            "status": status, "cancel_reason": reason, "summary": "line 1\nline 2",
            "scheduled_occurrence_at": 1,
        }))
    };
    assert_eq!(
        unfired("Cancelled", Some("check_skipped")),
        "Skipped (line 1 line 2)"
    );
    assert_eq!(unfired("Failed", None), "CheckError (line 1 line 2)");
    assert_eq!(unfired("Cancelled", None), "Missed");
    let fired = serde_json::json!({
        "status": "Failed", "scheduled_occurrence_at": 1, "fired_at": 2, "late_by_ms": 9
    });
    assert_eq!(super::run_outcome(&fired), "Failed late_by_ms=9");
}

#[test]
fn cron_complete_carries_the_current_tab_binding() {
    assert_eq!(
        cron_completion_params(
            "run-token",
            Some("failed"),
            Some("summary-token"),
            Some("tab-token"),
            Some("nonce-token"),
            false,
        ),
        serde_json::json!({
            "run_id": "run-token",
            "status": "failed",
            "summary": "summary-token",
            "caller_tab_id": "tab-token",
            "session_binding_nonce": "nonce-token",
            "human_confirmed": false,
        })
    );
}

#[test]
fn cron_complete_without_tab_identity_is_unconfirmed_by_default() {
    assert_eq!(
        cron_completion_params("run-token", None, None, None, Some("unused"), false),
        serde_json::json!({ "run_id": "run-token", "human_confirmed": false })
    );
}

#[test]
fn cron_complete_carries_explicit_human_confirmation() {
    assert_eq!(
        cron_completion_params("run-token", None, None, None, None, true),
        serde_json::json!({ "run_id": "run-token", "human_confirmed": true })
    );
}

#[test]
fn curator_list_shows_team_and_plan() {
    let rows = super::curator_list_labels(&serde_json::json!([
        {"name":"curator:pl_a", "team_id":"team_a", "curator_team_name":"Team A", "curator_plan_name":"Plan A"},
        {"name":"curator:pl_b", "curator_plan_name":"Plan B"},
        {"name":"ordinary", "description":"unchanged"}
    ]));
    assert_eq!(rows[0]["description"], "Team Team A · plan Plan A");
    assert_eq!(rows[1]["description"], "Plan Plan B");
    assert_eq!(rows[2]["description"], "unchanged");
}
