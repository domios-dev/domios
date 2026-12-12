use std::io::Write;

use crate::cmd::hints::write_command_submission_unconfirmed_hints;
use crate::cmd::print::{exit_if_cli_refusal, handle_result, print_human};
use crate::{build_local_api, read_api_config};

pub(super) fn handle_create_result(
    json: bool,
    team_id: Option<&str>,
    mut result: Result<serde_json::Value, String>,
) {
    if !json {
        if let Ok(serde_json::Value::Object(value)) = &mut result {
            if let Some(serde_json::Value::String(hint)) = value.remove("timeout_hint") {
                println!("{hint}");
            }
        }
    }
    if json || team_id.is_none() || result.is_err() {
        let receipt = result.as_ref().ok().cloned();
        handle_result(json, result);
        if let Some(value) = receipt {
            write_command_submission_unconfirmed_hints(&value, &mut std::io::stderr());
        }
        return;
    }

    let value = result.unwrap();
    exit_if_cli_refusal(false, &value);
    print_human(&value);
    write_team_create_tail(
        &value,
        team_id.unwrap(),
        fetch_live_tabs,
        &mut std::io::stdout(),
        &mut std::io::stderr(),
    );
}

fn write_team_create_tail(
    value: &serde_json::Value,
    team_id: &str,
    fetch_tabs: impl FnOnce() -> Result<Vec<serde_json::Value>, String>,
    out: &mut impl Write,
    err: &mut impl Write,
) {
    write_command_submission_unconfirmed_hints(value, err);
    match fetch_tabs() {
        Ok(tabs) => {
            if let Some(summary) = render_team_utility_shells(&tabs, team_id) {
                let _ = writeln!(out, "\n{summary}");
            }
        }
        Err(error) => {
            let _ = writeln!(
                err,
                "warning: tab created, but Team utility shells could not be listed: {error}"
            );
        }
    }
}

fn fetch_live_tabs() -> Result<Vec<serde_json::Value>, String> {
    let (base, _) = read_api_config();
    let api = build_local_api().map_err(|error| error.to_string())?;
    let response = api
        .get(format!("{base}/api/tabs"))
        .send()
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let text = response.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!("HTTP {}: {text}", status.as_u16()));
    }
    serde_json::from_str::<serde_json::Value>(&text)
        .map_err(|error| error.to_string())?
        .as_array()
        .cloned()
        .ok_or_else(|| "tab list response is not an array".to_string())
}

fn render_team_utility_shells(tabs: &[serde_json::Value], team_id: &str) -> Option<String> {
    let mut shells = tabs
        .iter()
        .filter(|tab| string_field(tab, "team_id") == team_id)
        .filter(|tab| string_field(tab, "role").is_empty())
        .filter(|tab| string_field(tab, "chat_backend_plugin_id").is_empty())
        .filter_map(|tab| {
            let id = string_field(tab, "id");
            if id.is_empty() {
                return None;
            }
            let title = crate::tab_name::tab_name(tab);
            let title = if title.is_empty() { "shell" } else { title };
            Some((title.to_string(), id.to_string()))
        })
        .collect::<Vec<_>>();
    if shells.is_empty() {
        return None;
    }
    shells.sort();

    let mut lines = vec![format!("Team utility shells ({}):", shells.len())];
    lines.extend(shells.iter().map(|(title, id)| format!("  {id} {title}")));
    if shells.len() > 1 {
        lines.push("Clean up extras with `domios tab close --tab <ID>`.".to_string());
    }
    Some(lines.join("\n"))
}

fn string_field<'a>(value: &'a serde_json::Value, field: &str) -> &'a str {
    value
        .get(field)
        .and_then(|item| item.as_str())
        .unwrap_or("")
}

#[cfg(test)]
mod tests {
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
            assert!(normal_err.contains("indeterminate delivery"), "{normal_err}");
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
                || Ok(vec![json!({"id":"tab-1","title":"shell","team_id":"team-a"})]),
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
                || Ok(vec![json!({"id":"tab-ok","title":"shell","team_id":"team-a"})]),
                &mut team_out,
                &mut team_err,
            );
            assert!(team_err.is_empty(), "{receipt}");
        }
    }
}
