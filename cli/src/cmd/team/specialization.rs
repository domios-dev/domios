use std::io::Read;

use serde_json::{json, Value};

use crate::args::team::specialization::TeamSpecializationAction;
use crate::client::{RpcClient, SocketCallError};

pub fn handle(client: &mut dyn RpcClient, json_output: bool, action: TeamSpecializationAction) {
    let caller_tab_id = (!client.is_remote())
        .then(|| crate::nonempty_env("CODETERM_TAB_ID"))
        .flatten();
    let result = match action {
        TeamSpecializationAction::Show { team_id, role } => {
            let mut params = json!({ "team_id": team_id });
            if let Some(role) = role {
                params["role"] = json!(role);
            }
            client.call_detailed("team.specialization.show", Some(params))
        }
        TeamSpecializationAction::Revise {
            team_id,
            role,
            harness,
            profile,
            source,
            summary,
            profile_file,
            expected_revision,
            reason,
        } => build_revise_params(
            team_id,
            role,
            harness,
            profile,
            source,
            summary,
            profile_file,
            expected_revision,
            reason,
            caller_tab_id.as_deref(),
            &mut std::io::stdin(),
        )
        .map_err(SocketCallError::Transport)
        .and_then(|params| client.call_detailed("team.specialization.revise", Some(params))),
    };
    match result {
        Ok(value) => {
            crate::cmd::print::exit_if_cli_refusal(json_output, &value);
            if json_output {
                println!(
                    "{}",
                    crate::cmd::output::encode(&value).unwrap_or_else(|_| "null".into())
                );
            } else {
                print_human(&value);
            }
        }
        Err(error) => crate::cmd::model_error::exit_with_socket_error(json_output, error),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_revise_params<R: Read>(
    team_id: String,
    role: String,
    harness: String,
    profile: String,
    source: String,
    summary: Option<String>,
    profile_file: Option<String>,
    expected_revision: Option<u64>,
    reason: Option<String>,
    caller_tab_id: Option<&str>,
    stdin: &mut R,
) -> Result<Value, String> {
    let mut params = json!({
        "team_id": team_id,
        "role": role,
        "harness": harness,
        "profile_id": profile,
        "source": source,
    });
    if let Some(summary) = summary {
        params["summary"] = json!(summary);
    }
    if let Some(expected_revision) = expected_revision {
        params["expected_revision"] = json!(expected_revision);
    }
    if let Some(reason) = reason {
        params["reason"] = json!(reason);
    }
    if let Some(caller_tab_id) = caller_tab_id.filter(|tab_id| !tab_id.trim().is_empty()) {
        params["caller_tab_id"] = json!(caller_tab_id);
    }
    if let Some(path) = profile_file {
        let (label, text) = if path == "-" {
            let mut buf = String::new();
            stdin
                .read_to_string(&mut buf)
                .map_err(|error| format!("failed to read --profile-file from stdin: {error}"))?;
            let hint = if buf.trim_start().starts_with('{') {
                "stdin.json"
            } else {
                "stdin.yaml"
            };
            (hint.to_string(), buf)
        } else {
            let text = std::fs::read_to_string(&path)
                .map_err(|error| format!("failed to read --profile-file `{path}`: {error}"))?;
            (path, text)
        };
        let parsed = codeterm_team_package::parse_specialization_text(&label, &text)?;
        params["profile_data"] = serde_json::to_value(parsed).map_err(|error| error.to_string())?;
    }
    Ok(params)
}

fn print_human(value: &Value) {
    if let Some(record) = value.get("record") {
        let team_id = value.get("team_id").and_then(Value::as_str).unwrap_or("?");
        let role = value.get("role").and_then(Value::as_str).unwrap_or("?");
        let rev = record.get("revision").and_then(Value::as_u64).unwrap_or(0);
        let source = value
            .get("specialization")
            .and_then(|s| s.get("source"))
            .and_then(Value::as_str)
            .unwrap_or("?");
        let profile = value
            .get("specialization")
            .and_then(|s| s.get("profile_id"))
            .and_then(Value::as_str)
            .unwrap_or("?");
        println!("Updated Team {team_id} role `{role}` specialization: {source} / {profile} (rev {rev}).");
        if let Some(diff) = record
            .get("diff")
            .and_then(Value::as_str)
            .filter(|d| !d.is_empty())
        {
            print!("{diff}");
        }
        if let Some(effect) = value.get("takes_effect").and_then(Value::as_str) {
            println!("{effect}");
        }
        return;
    }
    if let Some(role) = value.get("role").and_then(Value::as_str) {
        let team_id = value.get("team_id").and_then(Value::as_str).unwrap_or("?");
        match value.get("specialization").filter(|spec| !spec.is_null()) {
            Some(spec) => {
                let source = spec.get("source").and_then(Value::as_str).unwrap_or("?");
                let profile = spec
                    .get("profile_id")
                    .and_then(Value::as_str)
                    .unwrap_or("?");
                let harness = spec.get("harness").and_then(Value::as_str).unwrap_or("?");
                let rev = spec.get("revision").and_then(Value::as_u64).unwrap_or(0);
                println!("Team {team_id} role `{role}`: {source} / {profile} (harness={harness}, rev={rev})");
                if let Some(summary) = spec.get("summary").and_then(Value::as_str) {
                    println!("  summary: {summary}");
                }
                if let Some(history) = spec.get("history").and_then(Value::as_array) {
                    if !history.is_empty() {
                        println!("  revisions: {}", history.len());
                    }
                }
            }
            None => println!("Team {team_id} role `{role}` has no specialization binding."),
        }
        return;
    }
    let lines = super::team_specialization_lines(value);
    if lines.is_empty() {
        let team_id = value.get("team_id").and_then(Value::as_str).unwrap_or("?");
        println!("Team {team_id} has no role specializations.");
    } else {
        for line in lines {
            println!("{line}");
        }
    }
}
