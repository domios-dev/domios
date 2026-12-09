use serde_json::{json, Value};

use crate::args::app::AppAction;
use crate::client::SocketClient;
use crate::cmd::print::CliError;
use crate::local_api::{LocalApiClient, LocalApiError, LocalApiResponse};

mod domapp;
mod guide;
mod human;
mod requests;
mod run;

use human::human_lines;
#[cfg(test)]
use human::{instance_summary_lines, list_lines};
use requests::build_request;

#[derive(Debug, PartialEq)]
struct AppRequest {
    method: &'static str,
    path: String,
    body: Option<Value>,
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Ok(Value),
    Refused { status: u16, body: String },
    Failed(String),
}

pub fn handle(client: SocketClient, json: bool, action: AppAction) {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    if let AppAction::Run {
        ref slug,
        ref instance,
        ref args,
    } = action
    {
        let http = LocalApiClient::from_rpc(client);
        run::handle(&http, &action, slug, instance.as_deref(), args, &cwd);
        return;
    }
    if matches!(action, AppAction::Import { yes: true, .. }) {
        let http = LocalApiClient::from_rpc(client);
        domapp::handle_import_yes(&http, &action, &cwd, json);
        return;
    }
    let request = match build_request(&action, &cwd) {
        Ok(request) => request,
        Err(error) => crate::cmd::print::fail_with(2, &error),
    };
    let http = LocalApiClient::from_rpc(client);
    let outcome = dispatch(&http, &request);
    let outcome = match outcome {
        Outcome::Ok(value) => Outcome::Ok(guide::annotate(&action, value)),
        other => other,
    };
    match outcome {
        Outcome::Ok(value) if json => crate::cmd::print::print_json(&value),
        Outcome::Ok(value) => {
            for line in human_lines(&action, &value) {
                println!("{line}");
            }
        }
        Outcome::Refused { status, body } => {
            let error = format_http_error(&action, status, &body);
            crate::cmd::print::fail_with(1, &error);
        }
        Outcome::Failed(message) => crate::cmd::print::fail(1, message),
    }
}

fn dispatch(http: &LocalApiClient, request: &AppRequest) -> Outcome {
    let mut req = match request.method {
        "GET" => http.get(&request.path),
        "POST" => http.post(&request.path),
        "DELETE" => http.delete(&request.path),
        other => return Outcome::Failed(format!("unsupported HTTP method: {other}")),
    };
    if let Some(body) = &request.body {
        req = req.json(body);
    }
    classify(req.send())
}

fn classify(result: Result<LocalApiResponse, LocalApiError>) -> Outcome {
    match result {
        Ok(response) if response.status().is_success() => {
            let text = response.text().unwrap_or_default();
            let parsed = if text.trim().is_empty() {
                json!({ "ok": true })
            } else {
                serde_json::from_str(&text).unwrap_or_else(|_| json!({ "ok": true }))
            };
            Outcome::Ok(parsed)
        }
        Ok(response) => Outcome::Refused {
            status: response.status().as_u16(),
            body: response.text().unwrap_or_default(),
        },
        Err(error) => Outcome::Failed(error.to_string()),
    }
}

fn format_controller(tab_id: Option<&str>, tab_title: Option<&str>) -> String {
    match (tab_id, tab_title) {
        (Some(id), Some(title)) if !title.trim().is_empty() => format!("bound to {title} {id}"),
        (Some(id), _) => format!("bound to {id}"),
        (None, _) => "Owner-only".to_string(),
    }
}

fn format_scope(scope: Option<&Value>) -> String {
    let Some(scope) = scope else {
        return "-".to_string();
    };
    match str_field(scope, "kind") {
        Some("tab") => match str_field(scope, "tab_id") {
            Some(id) => format!("tab:{id}"),
            None => "tab".to_string(),
        },
        Some("team") => match str_field(scope, "team_id") {
            Some(id) => format!("team:{id}"),
            None => "team".to_string(),
        },
        Some("general") => "general".to_string(),
        _ => "-".to_string(),
    }
}

fn format_http_error(action: &AppAction, status: u16, body: &str) -> CliError {
    let parsed = serde_json::from_str::<Value>(body.trim())
        .ok()
        .filter(Value::is_object);
    if let Some(mut data) = parsed {
        let code = data.get("error").and_then(Value::as_str);
        if status == 409 && code == Some("app_already_running") {
            let slug = match action {
                AppAction::Launch { slug, .. } => slug.as_str(),
                AppAction::Open {
                    app: Some(slug), ..
                } => slug.as_str(),
                _ => data.get("slug").and_then(Value::as_str).unwrap_or("app"),
            };
            let controller = format_controller(
                data.get("controller_tab_id").and_then(Value::as_str),
                data.get("controller_tab_title").and_then(Value::as_str),
            );
            let message = match data.get("app_id").and_then(Value::as_str) {
                Some(app_id) if !app_id.is_empty() => {
                    format!("App '{slug}' is already running ({app_id}, {controller})")
                }
                _ => format!("App '{slug}' is already running ({controller})"),
            };
            data["http_status"] = json!(status);
            return CliError {
                message,
                code: None,
                data: Some(data),
            };
        }
        if status == 403 && code == Some("app_controlled_by_another_tab") {
            let target = match action {
                AppAction::Save { app_id, .. }
                | AppAction::Handles { app_id, .. }
                | AppAction::Post { app_id, .. }
                | AppAction::Reload { app_id }
                | AppAction::Dock { app_id, .. }
                | AppAction::Undock { app_id, .. }
                | AppAction::Focus { app_id }
                | AppAction::Close { app_id } => app_id.as_str(),
                _ => data.get("app_id").and_then(Value::as_str).unwrap_or("app"),
            };
            let controller = format_controller(
                data.get("controller_tab_id").and_then(Value::as_str),
                data.get("controller_tab_title").and_then(Value::as_str),
            );
            let message = format!("App '{target}' cannot be controlled by this tab ({controller})");
            data["http_status"] = json!(status);
            return CliError {
                message,
                code: None,
                data: Some(data),
            };
        }
        if status == 403 && code == Some("app_bundled_with_team") {
            let team = data
                .get("bundled_by_team")
                .and_then(Value::as_str)
                .unwrap_or("team");
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Cannot modify app bundled with team '{team}'"));
            data["http_status"] = json!(status);
            return CliError {
                message,
                code: None,
                data: Some(data),
            };
        }
        if status == 403 && code == Some("app_bundled_with_plugin") {
            let plugin = data
                .get("bundled_by_plugin")
                .and_then(Value::as_str)
                .unwrap_or("plugin");
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Cannot modify app bundled with plugin '{plugin}'"));
            data["http_status"] = json!(status);
            return CliError {
                message,
                code: None,
                data: Some(data),
            };
        }
        if status == 404 && code == Some("app_not_available") {
            let slug = data.get("slug").and_then(Value::as_str).unwrap_or("app");
            let install_hint = data
                .get("install_hint")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| match install_hint.as_deref() {
                    Some(hint) => {
                        format!("App '{slug}' is not installed or visible in this scope ({hint})")
                    }
                    None => format!("App '{slug}' is not installed or visible in this scope"),
                });
            let message = if let Some(hint) = install_hint {
                data["hint"] = json!(hint);
                if message.contains(&hint) {
                    message
                } else {
                    format!("{message} ({hint})")
                }
            } else {
                message
            };
            data["http_status"] = json!(status);
            return CliError {
                message,
                code: None,
                data: Some(data),
            };
        }
        if status == 403 && code == Some("app_is_core") {
            let slug = data.get("slug").and_then(Value::as_str).unwrap_or("app");
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!("Cannot modify core app '{slug}'; fork it first with `domios app fork {slug}`.")
                });
            data["http_status"] = json!(status);
            return CliError {
                message,
                code: None,
                data: Some(data),
            };
        }
        if matches!(
            code,
            Some(
                "target_inside_source"
                    | "target_not_empty"
                    | "target_not_writable"
                    | "move_in_progress"
                    | "verification_failed"
                    | "apps_root_forbidden"
                    | "app_not_running"
                    | "backend_not_running"
                    | "ambiguous_instance"
                    | "cli_entry_missing"
                    | "invalid_manifest"
                    | "zone_full"
                    | "zone_unavailable"
                    | "placement_owner_unavailable"
                    | "placement_timeout"
            )
        ) {
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "Workspace app operation failed ({})",
                        code.unwrap_or("error")
                    )
                });
            data["http_status"] = json!(status);
            return CliError {
                message,
                code: None,
                data: Some(data),
            };
        }
        if let Some(domapp_err) = domapp::format_domapp_http_error(status, data) {
            return domapp_err;
        }
    }
    CliError::http(status, body)
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

#[cfg(test)]
mod domapp_tests;
#[cfg(test)]
mod open_link_tests;
#[cfg(test)]
mod placement_tests;
#[cfg(test)]
mod root_tests;
#[cfg(test)]
mod run_tests;
#[cfg(test)]
mod surface_tests;
#[cfg(test)]
mod tests;
