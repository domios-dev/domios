use std::path::Path;

use serde_json::{json, Value};

use crate::args::app::AppAction;
use crate::client::SocketClient;
use crate::cmd::error_contract::ErrorCode;
use crate::cmd::print::CliError;
use crate::local_api::{LocalApiClient, LocalApiError, LocalApiResponse};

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
    let request = match build_request(&action, &cwd) {
        Ok(request) => request,
        Err(error) => crate::cmd::print::fail_with(2, &error),
    };
    let http = LocalApiClient::from_rpc(client);
    let outcome = dispatch(&http, &request);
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

fn build_request(action: &AppAction, cwd: &Path) -> Result<AppRequest, CliError> {
    match action {
        AppAction::Quit { .. } => unreachable!("app quit is handled pre-socket"),
        AppAction::List { workspace } => {
            let path = match workspace
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                Some(id) => format!("/api/apps?workspace_id={}", urlencoding::encode(id)),
                None => "/api/apps".to_string(),
            };
            Ok(AppRequest {
                method: "GET",
                path,
                body: None,
            })
        }
        AppAction::Open {
            title,
            dir,
            url,
            entry,
            description,
            icon,
            save,
            slug,
            workspace,
            open_handles,
        } => {
            let resolved_dir = dir.as_deref().map(|raw| resolve_dir_path(raw, cwd));
            let effective_entry = if url.is_some() {
                None
            } else {
                Some(entry.as_deref().unwrap_or("index.html"))
            };
            let mut body = json!({
                "workspace_id": workspace,
                "title": title,
                "description": description,
                "icon": icon,
                "dir": resolved_dir,
                "url": url,
                "entry": effective_entry,
                "save": save,
                "slug": slug,
            });
            if !open_handles.is_empty() {
                body["open_handles"] = json!(open_handles);
            }
            Ok(AppRequest {
                method: "POST",
                path: "/api/apps/open".to_string(),
                body: Some(body),
            })
        }
        AppAction::Launch { slug, workspace } => Ok(AppRequest {
            method: "POST",
            path: "/api/apps/launch".to_string(),
            body: Some(json!({
                "workspace_id": workspace,
                "slug": slug,
            })),
        }),
        AppAction::Save {
            app_id,
            slug,
            title,
            description,
            open_handles,
        } => {
            let mut body = json!({
                "slug": slug,
                "title": title,
                "description": description,
            });
            if !open_handles.is_empty() {
                body["open_handles"] = json!(open_handles);
            }
            Ok(AppRequest {
                method: "POST",
                path: format!("/api/apps/{}/save", urlencoding::encode(app_id)),
                body: Some(body),
            })
        }
        AppAction::Handles {
            app_id,
            open_handles,
            clear,
        } => {
            if open_handles.is_empty() && !clear {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "specify at least one --open-handle <NAME> or --clear",
                ));
            }
            let handles = if *clear {
                Vec::new()
            } else {
                open_handles.clone()
            };
            Ok(AppRequest {
                method: "POST",
                path: format!("/api/apps/{}/handles", urlencoding::encode(app_id)),
                body: Some(json!({ "open_handles": handles })),
            })
        }
        AppAction::Post {
            app_id,
            handle,
            payload,
        } => {
            let parsed = parse_post_payload(payload)?;
            let mut body = json!({ "payload": parsed });
            if let Some(handle_name) = handle.as_deref() {
                body["handle"] = json!(handle_name);
            }
            Ok(AppRequest {
                method: "POST",
                path: format!("/api/apps/{}/post", urlencoding::encode(app_id)),
                body: Some(body),
            })
        }
        AppAction::State { app_id } => Ok(AppRequest {
            method: "GET",
            path: format!("/api/apps/{}/state", urlencoding::encode(app_id)),
            body: None,
        }),
        AppAction::Reload { app_id } => Ok(AppRequest {
            method: "POST",
            path: format!("/api/apps/{}/reload", urlencoding::encode(app_id)),
            body: None,
        }),
        AppAction::Close { app_id } => Ok(AppRequest {
            method: "DELETE",
            path: format!("/api/apps/{}", urlencoding::encode(app_id)),
            body: None,
        }),
    }
}

fn resolve_dir_path(raw: &str, cwd: &Path) -> String {
    let path = Path::new(raw);
    if path.is_absolute() {
        raw.to_string()
    } else {
        cwd.join(path).to_string_lossy().into_owned()
    }
}

fn parse_post_payload(raw: &str) -> Result<Value, CliError> {
    serde_json::from_str::<Value>(raw).map_err(|error| {
        CliError::typed(
            ErrorCode::InvalidArgument,
            format!("invalid JSON payload: {error}"),
        )
    })
}

fn format_controller(tab_id: Option<&str>, tab_title: Option<&str>) -> String {
    match (tab_id, tab_title) {
        (Some(id), Some(title)) if !title.trim().is_empty() => format!("bound to {title} {id}"),
        (Some(id), _) => format!("bound to {id}"),
        (None, _) => "Owner-only".to_string(),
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
    }
    CliError::http(status, body)
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

fn dir_from_instance(value: &Value) -> Option<&str> {
    if let Some(source) = value.get("source") {
        if str_field(source, "kind") == Some("dir") {
            if let Some(path) = str_field(source, "path") {
                return Some(path);
            }
        }
    }
    str_field(value, "dir")
}

fn url_from_instance(value: &Value) -> Option<&str> {
    value
        .get("source")
        .filter(|source| str_field(source, "kind") == Some("url"))
        .and_then(|source| str_field(source, "url"))
}

fn open_handles_from(value: &Value) -> Vec<&str> {
    value
        .get("open_handles")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|item| !item.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn instance_summary_lines(value: &Value) -> Vec<String> {
    let mut lines = vec![
        format!("app_id: {}", str_field(value, "app_id").unwrap_or("-")),
        format!("title: {}", str_field(value, "title").unwrap_or("-")),
        format!(
            "serve_url: {}",
            str_field(value, "serve_url").unwrap_or("-")
        ),
        format!(
            "controller_tab_id: {}",
            match str_field(value, "controller_tab_id") {
                Some(id) => match str_field(value, "controller_tab_title") {
                    Some(title) => format!("{id} ({title})"),
                    None => id.to_string(),
                },
                None => "Owner-only".to_string(),
            }
        ),
        format!(
            "saved: {}",
            value.get("saved").and_then(Value::as_bool).unwrap_or(false)
        ),
    ];
    if let Some(slug) = str_field(value, "slug") {
        lines.push(format!("slug: {slug}"));
    }
    let handles = open_handles_from(value);
    if !handles.is_empty() {
        lines.push(format!("open_handles: {}", handles.join(", ")));
    }
    if let Some(dir) = dir_from_instance(value) {
        lines.push(format!("dir: {dir}"));
    } else if let Some(url) = url_from_instance(value) {
        lines.push(format!("url: {url}"));
    }
    lines
}

fn list_lines(value: &Value) -> Vec<String> {
    let active = value
        .get("active")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let saved = value
        .get("saved")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut lines = vec![format!("Active apps ({})", active.len())];
    for row in active {
        let app_id = str_field(row, "app_id").unwrap_or("-");
        let title = str_field(row, "title").unwrap_or("-");
        let lifecycle = if row.get("saved").and_then(Value::as_bool) == Some(true) {
            match str_field(row, "slug") {
                Some(slug) => format!("saved:{slug}"),
                None => "saved".to_string(),
            }
        } else {
            "ephemeral".to_string()
        };
        let controller = format_controller(
            str_field(row, "controller_tab_id"),
            str_field(row, "controller_tab_title"),
        );
        let serve_url = str_field(row, "serve_url").unwrap_or("-");
        let handles = open_handles_from(row);
        if handles.is_empty() {
            lines.push(format!(
                "  {app_id}  {title}  [{lifecycle}]  {controller}  {serve_url}"
            ));
        } else {
            lines.push(format!(
                "  {app_id}  {title}  [{lifecycle}]  {controller}  open_handles:[{}]  {serve_url}",
                handles.join(", ")
            ));
        }
    }

    lines.push(format!("Saved workspace apps ({})", saved.len()));
    for row in saved {
        let slug = str_field(row, "slug").unwrap_or("-");
        let title = str_field(row, "title").unwrap_or("-");
        let workspace_id = str_field(row, "workspace_id");
        let running = active.iter().find(|instance| {
            str_field(instance, "slug") == Some(slug)
                && (workspace_id.is_none() || str_field(instance, "workspace_id") == workspace_id)
        });
        let status = match running.and_then(|instance| str_field(instance, "app_id")) {
            Some(app_id) => format!("running ({app_id})"),
            None => "stopped".to_string(),
        };
        let handles = open_handles_from(row);
        let handles_suffix = if handles.is_empty() {
            String::new()
        } else {
            format!("  open_handles:[{}]", handles.join(", "))
        };
        match str_field(row, "description") {
            Some(desc) => {
                lines.push(format!(
                    "  {slug}  {title}  [{status}]{handles_suffix}  — {desc}"
                ));
            }
            None => lines.push(format!("  {slug}  {title}  [{status}]{handles_suffix}")),
        }
    }
    lines
}

fn human_lines(action: &AppAction, value: &Value) -> Vec<String> {
    match action {
        AppAction::Quit { .. } => unreachable!("app quit is handled pre-socket"),
        AppAction::List { .. } => list_lines(value),
        AppAction::Open { .. } | AppAction::Launch { .. } | AppAction::Save { .. } => {
            instance_summary_lines(value)
        }
        AppAction::Handles { .. } => {
            let mut lines = instance_summary_lines(value);
            if open_handles_from(value).is_empty() {
                lines.push("open_handles: (none)".to_string());
            }
            lines
        }
        AppAction::Post { app_id, handle, .. } => match handle.as_deref() {
            Some(name) => vec![format!("Posted message to {app_id} (handle: {name})")],
            None => vec![format!("Posted message to {app_id}")],
        },
        AppAction::State { app_id } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let controller = format_controller(
                str_field(value, "controller_tab_id"),
                str_field(value, "controller_tab_title"),
            );
            let state = match value.get("state") {
                Some(Value::Null) | None => "(none)".to_string(),
                Some(state) => serde_json::to_string_pretty(state).unwrap_or_default(),
            };
            vec![
                format!("app_id: {id}"),
                format!("revision: {revision}"),
                format!("controller: {controller}"),
                format!("state: {state}"),
            ]
        }
        AppAction::Reload { app_id } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            let title = str_field(value, "title").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            vec![format!("Reloaded {id} ({title}) revision={revision}")]
        }
        AppAction::Close { app_id } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            vec![format!("Closed {id}")]
        }
    }
}

#[cfg(test)]
mod tests;
