use super::cron_completion_params;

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

#[test]
fn summary_file_bytes_are_the_summary_and_a_missing_file_errors() {
    let dir = std::env::temp_dir().join(format!("cron-summary-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("finding.md");
    let text = "=== OWNER SUMMARY ===\nhi\n=== MAIN DETAILS ===\nmore\n";
    std::fs::write(&path, text).unwrap();
    assert_eq!(
        super::resolve_summary(None, Some(&path))
            .unwrap()
            .as_deref(),
        Some(text)
    );
    assert_eq!(
        super::resolve_summary(Some("inline".into()), None)
            .unwrap()
            .as_deref(),
        Some("inline")
    );
    assert!(super::resolve_summary(None, Some(&dir.join("missing.md"))).is_err());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn summary_file_enforces_server_summary_size_cap() {
    let dir = std::env::temp_dir().join(format!("cron-summary-cap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let exact = dir.join("exact.md");
    let exact_body = "a".repeat(super::MAX_CRON_SUMMARY_BYTES);
    std::fs::write(&exact, &exact_body).unwrap();
    assert_eq!(
        super::resolve_summary(None, Some(&exact))
            .unwrap()
            .as_deref(),
        Some(exact_body.as_str())
    );

    let oversized = dir.join("oversized.md");
    std::fs::write(&oversized, "a".repeat(super::MAX_CRON_SUMMARY_BYTES + 1)).unwrap();
    let err = super::resolve_summary(None, Some(&oversized)).unwrap_err();
    assert!(err.contains("--summary-file"), "{err}");
    assert!(
        err.contains(&super::MAX_CRON_SUMMARY_BYTES.to_string()),
        "{err}"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
