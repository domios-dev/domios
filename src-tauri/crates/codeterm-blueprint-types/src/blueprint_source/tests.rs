use super::*;
fn probe(resource: &str) -> GithubProbe {
    serde_json::from_value(json!({"repo":"owner/repo","resource":resource,"id":42})).unwrap()
}

#[test]
fn github_reports_failing_before_completion_with_failed_and_timed_out_job_names() {
    for resource in ["run", "jobs"] {
        let reading = github_reading(&probe(resource), json!({"status":"in_progress", "conclusion":"", "url":"https://example.com/run", "jobs":[
            {"name":"Linux", "conclusion":"failure"}, {"name":"Windows", "conclusion":"timed_out"}, {"name":"macOS", "conclusion":"success"}
        ]})).unwrap().unwrap();
        assert_eq!(reading.state, "failing");
        assert!(!reading.lifecycle.as_ref().unwrap().finished);
        assert_eq!(reading.output["failed_jobs"], json!(["Linux", "Windows"]));
        assert_eq!(reading.output["status"], "in_progress");
        assert!(reading.summary.contains("Windows"));
    }
    for (status, conclusion) in [
        ("in_progress", ""),
        ("completed", "failure"),
        ("completed", "success"),
    ] {
        let reading = github_reading(
            &probe("run"),
            json!({"status":status,"conclusion":conclusion,"jobs":[]}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            reading.state,
            if status == "completed" {
                "done"
            } else {
                "pending"
            }
        );
        assert_eq!(reading.output["conclusion"], conclusion);
    }
    let checks = github_reading(&probe("pr_checks"), json!({"statusCheckRollup":[]}))
        .unwrap()
        .unwrap();
    assert_eq!(checks.state, "pending");
    assert!(!checks.lifecycle.unwrap().finished);
    assert!(github_reading(&probe("run"), json!({"error":"denied"})).is_err());
}

#[test]
fn github_runner_reading_counts_label_matches_across_pages_and_busy_is_online() {
    let probe: GithubProbe =
        serde_json::from_value(json!({"org":"owner","resource":"runners","label":"linux-build"}))
            .unwrap();
    let reading = github_reading(&probe, json!([
        {"runners":[{"name":"one","status":"online","busy":true,"labels":[{"name":"Linux-Build"}]}, {"status":"online","labels":[{"name":"other"}]}]},
        {"runners":[{"status":"online","labels":[{"name":"linux-build"}]}, {"status":"offline","labels":[{"name":"linux-build"}]}]}
    ])).unwrap().unwrap();
    assert_eq!(reading.state, "online");
    assert_eq!(reading.output["online_count"], 2);
    let reading = github_reading(&probe, json!({"runners":[]}))
        .unwrap()
        .unwrap();
    assert_eq!(reading.state, "offline");
    assert_eq!(reading.output["online_count"], 0);
    assert!(github_reading(&probe, json!({"message":"denied"})).is_err());
}

#[test]
fn github_run_status_distinguishes_pending_from_completion() {
    for (status, conclusion, expected) in [
        ("queued", "", "pending"),
        ("in_progress", "", "pending"),
        ("waiting", "", "pending"),
        ("completed", "success", "done"),
        ("completed", "failure", "done"),
    ] {
        let reading = github_reading(
            &probe("jobs"),
            json!({"status":status,"conclusion":conclusion,"jobs":[]}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(reading.state, expected, "{status}/{conclusion}");
        assert_eq!(reading.lifecycle.unwrap().finished, status == "completed");
    }
}

#[test]
fn github_pr_checks_finish_on_pass_or_failure_and_keep_pending_checks_silent() {
    for conclusion in ["SUCCESS", "FAILURE", "CANCELLED", "TIMED_OUT"] {
        let reading = github_reading(
            &probe("pr_checks"),
            json!({"statusCheckRollup":[
                {"name":"ci","status":"COMPLETED","conclusion":conclusion},
                {"context":"status","state":"SUCCESS"}
            ]}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(reading.state, "done");
        assert!(reading.lifecycle.unwrap().finished);
        assert_eq!(
            reading.output["checks"][0]["conclusion"],
            conclusion.to_ascii_lowercase()
        );
    }
    for checks in [
        json!([]),
        json!([{"name":"ci","status":"IN_PROGRESS","conclusion":""}]),
        json!([{"context":"status","state":"PENDING"}]),
    ] {
        let reading = github_reading(&probe("pr_checks"), json!({"statusCheckRollup":checks}))
            .unwrap()
            .unwrap();
        assert_eq!(reading.state, "pending");
        assert!(!reading.lifecycle.unwrap().finished);
    }
    let reading = github_reading(
        &probe("pr_checks"),
        json!({"statusCheckRollup":[
            {"name":"failed","status":"COMPLETED","conclusion":"FAILURE"},
            {"name":"running","status":"IN_PROGRESS","conclusion":""}
        ]}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(reading.state, "failing");
    assert!(!reading.lifecycle.unwrap().finished);
}

#[test]
fn finite_source_change_key_ignores_timing_and_job_order_but_tracks_new_failure() {
    let read = |jobs| {
        github_reading(
            &probe("jobs"),
            json!({"status":"in_progress","conclusion":"","jobs":jobs}),
        )
        .unwrap()
        .unwrap()
        .lifecycle
        .unwrap()
    };
    let first = read(
        json!([{"name":"a","conclusion":"failure","completedAt":"first"},{"name":"b","conclusion":"failure"}]),
    );
    let reordered = read(
        json!([{"name":"b","conclusion":"failure"},{"name":"a","conclusion":"failure","completedAt":"later"}]),
    );
    assert_eq!(first, reordered);
    assert_ne!(
        first,
        read(
            json!([{"name":"a","conclusion":"failure"},{"name":"b","conclusion":"failure"},{"name":"c","conclusion":"failure"}])
        )
    );
    let http: crate::blueprint_http::HttpProbe =
        serde_json::from_value(json!({"url":"https://example.com"})).unwrap();
    assert!(http.reading(Some(200)).lifecycle.is_none());
    let runners: GithubProbe =
        serde_json::from_value(json!({"repo":"owner/repo","resource":"runners"})).unwrap();
    assert!(github_reading(&runners, json!({"runners":[]}))
        .unwrap()
        .unwrap()
        .lifecycle
        .is_none());
}
