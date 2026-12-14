use super::*;
use serde_json::json;

#[test]
fn summary_lists_only_live_utility_shells_from_the_target_team() {
    let tabs = vec![
        json!({"id":"shell-b","title":"tests","team_id":"team-a"}),
        json!({"id":"manager","title":"Ada","team_id":"team-a","role":"Manager"}),
        json!({"id":"shell-a","title":"dev","team_id":"team-a"}),
        json!({"id":"plugin","title":"LM Studio","team_id":"team-a","chat_backend_plugin_id":"lmstudio"}),
        json!({"id":"foreign","title":"other","team_id":"team-b"}),
    ];

    let output = render_team_utility_shells(&tabs, "team-a").unwrap();

    assert_eq!(
        output,
        "Team utility shells (2):\n  shell-a dev\n  shell-b tests\nClean up extras with `domios tab close --tab <ID>`."
    );
}

#[test]
fn single_team_shell_does_not_claim_that_cleanup_is_needed() {
    let tabs = vec![json!({"id":"shell","title":"terminal","team_id":"team"})];

    let output = render_team_utility_shells(&tabs, "team").unwrap();

    assert_eq!(output, "Team utility shells (1):\n  shell terminal");
}

#[test]
fn create_unconfirmed_command_submission_emits_indeterminate_hint_in_normal_and_team_paths() {
    let variants = [
        json!({
            "id": "tab-1", "tab_id": "tab-1", "pty_id": "pty-1",
            "command_submission": {
                "status": "submit_unconfirmed", "bytes_written": true,
                "bytes_queued": 71, "pty_id": "pty-1", "evidence": "pty_write_queue"
            }
        }),
        json!({
            "id": "tab-2", "tab_id": "tab-2",
            "command_submission": { "state": "submit_unconfirmed", "bytes_written": true }
        }),
    ];
    for receipt in variants {
        let mut normal_err = Vec::new();
        assert!(write_command_submission_unconfirmed_hints(
            &receipt,
            &mut normal_err
        ));
        let normal_err = String::from_utf8(normal_err).unwrap();
        assert!(
            normal_err.contains("indeterminate delivery"),
            "{normal_err}"
        );
        assert!(
            normal_err.contains("command may already have run"),
            "{normal_err}"
        );
        assert!(normal_err.contains("receipt/job logs"), "{normal_err}");
        assert!(normal_err.contains("before retry"), "{normal_err}");
        assert!(normal_err.contains("never auto-resend"), "{normal_err}");
        assert!(
            !normal_err.contains("send-status"),
            "no send_id means no send-status hint: {normal_err}"
        );

        let mut team_out = Vec::new();
        let mut team_err = Vec::new();
        write_team_create_tail(
            &receipt,
            "team-a",
            || {
                Ok(vec![
                    json!({"id":"tab-1","title":"shell","team_id":"team-a"}),
                ])
            },
            &mut team_out,
            &mut team_err,
        );
        let team_out = String::from_utf8(team_out).unwrap();
        let team_err = String::from_utf8(team_err).unwrap();
        assert!(team_out.contains("Team utility shells (1):"), "{team_out}");
        assert!(team_err.contains("indeterminate delivery"), "{team_err}");
        assert!(!team_err.contains("send-status"), "{team_err}");

        let encoded: serde_json::Value =
            serde_json::from_str(&crate::cmd::output::encode(&receipt).unwrap()).unwrap();
        assert_eq!(
            encoded["result"],
            crate::cmd::print::uniform_id_value(&receipt)
        );
        assert!(encoded["result"].get("hint").is_none());
        assert!(encoded.get("hint").is_none());
    }

    let with_send_id = json!({
        "id": "tab-3",
        "send_id": "send-real-1",
        "command_submission": { "status": "submit_unconfirmed", "bytes_written": true }
    });
    let mut err = Vec::new();
    assert!(write_command_submission_unconfirmed_hints(
        &with_send_id,
        &mut err
    ));
    let err = String::from_utf8(err).unwrap();
    assert!(err.contains("domios tab send-status send-real-1"), "{err}");
}

#[test]
fn create_submitted_and_proven_prewrite_refusal_emit_no_indeterminate_hint() {
    for receipt in [
        json!({
            "id": "tab-ok",
            "command_submission": { "status": "submitted", "bytes_written": true }
        }),
        json!({
            "id": "tab-state-ok",
            "command_submission": { "state": "submitted", "bytes_written": true }
        }),
        json!({
            "id": "tab-refused",
            "command_submission": { "status": "refused", "bytes_written": false }
        }),
        json!({
            "id": "tab-not-written",
            "command_submission": { "status": "submit_unconfirmed", "bytes_written": false }
        }),
        json!({ "id": "tab-plain" }),
    ] {
        let mut err = Vec::new();
        assert!(!write_command_submission_unconfirmed_hints(
            &receipt, &mut err
        ));
        assert!(err.is_empty(), "{receipt}");

        let mut team_out = Vec::new();
        let mut team_err = Vec::new();
        write_team_create_tail(
            &receipt,
            "team-a",
            || {
                Ok(vec![
                    json!({"id":"tab-ok","title":"shell","team_id":"team-a"}),
                ])
            },
            &mut team_out,
            &mut team_err,
        );
        assert!(team_err.is_empty(), "{receipt}");
    }
}
