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
mod tests;
