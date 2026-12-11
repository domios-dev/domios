use std::path::Path;

use serde_json::{json, Value};

use crate::client::SocketClient;
use crate::cmd::print::CliError;
use crate::local_api::{LocalApiClient, LocalApiError, LocalApiResponse};

enum Outcome {
    Ok(Value),
    Refused { status: u16, body: String },
    Failed(String),
}

fn resolve_path(raw: &str, cwd: &Path) -> String {
    let p = Path::new(raw);
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    };
    let mut normalized = std::path::PathBuf::new();
    for component in abs.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized.to_string_lossy().into_owned()
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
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

fn post_json(http: &LocalApiClient, path: &str, body: &Value) -> Outcome {
    classify(http.post(path).json(body).send())
}

fn format_http_error(status: u16, body: &str) -> CliError {
    if let Ok(mut data) = serde_json::from_str::<Value>(body) {
        let message = data
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Plugin package request failed (HTTP {status})"));
        data["http_status"] = json!(status);
        return CliError {
            message,
            code: None,
            data: Some(data),
        };
    }
    let trimmed = body.trim();
    let msg = if trimmed.is_empty() {
        format!("Plugin package request failed (HTTP {status})")
    } else {
        trimmed.to_string()
    };
    CliError {
        message: msg,
        code: None,
        data: None,
    }
}

fn connect_http() -> LocalApiClient {
    let (client, _) =
        SocketClient::connect_local().unwrap_or_else(|error| crate::cmd::print::fail(1, error));
    LocalApiClient::from_rpc(client)
}

pub(super) fn run_export(json_output: bool, id: &str, out: Option<&str>) {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let body = build_export_body(id, out, &cwd);
    let http = connect_http();
    match post_json(&http, "/api/plugins/export", &body) {
        Outcome::Ok(value) if json_output => crate::cmd::print::print_json(&value),
        Outcome::Ok(value) => {
            for line in export_summary_lines(&value) {
                println!("{line}");
            }
        }
        Outcome::Refused { status, body } => {
            let error = format_http_error(status, &body);
            crate::cmd::print::fail_with(1, &error);
        }
        Outcome::Failed(message) => crate::cmd::print::fail(1, message),
    }
}

pub(super) fn run_import(json_output: bool, file: &str, accept: bool) {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let resolved_file = resolve_path(file, &cwd);
    let http = connect_http();

    let preview_body = json!({ "path": resolved_file });
    if !accept {
        match post_json(&http, "/api/plugins/import/preview", &preview_body) {
            Outcome::Ok(value) if json_output => crate::cmd::print::print_json(&value),
            Outcome::Ok(value) => {
                for line in import_preview_lines(&value) {
                    println!("{line}");
                }
            }
            Outcome::Refused { status, body } => {
                let error = format_http_error(status, &body);
                crate::cmd::print::fail_with(1, &error);
            }
            Outcome::Failed(message) => crate::cmd::print::fail(1, message),
        }
        return;
    }

    let decision_id = match post_json(&http, "/api/plugins/import/preview", &preview_body) {
        Outcome::Ok(preview) => preview
            .get("consent")
            .and_then(|c| c.get("decision_id"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        Outcome::Refused { status, body } => {
            let error = format_http_error(status, &body);
            crate::cmd::print::fail_with(1, &error);
        }
        Outcome::Failed(message) => crate::cmd::print::fail(1, message),
    };

    let mut confirm_body = json!({ "path": resolved_file });
    if let Some(id) = decision_id.as_deref() {
        confirm_body["decision_id"] = json!(id);
    }

    match post_json(&http, "/api/plugins/import", &confirm_body) {
        Outcome::Ok(value) if json_output => crate::cmd::print::print_json(&value),
        Outcome::Ok(value) => {
            for line in import_result_lines(&value) {
                println!("{line}");
            }
        }
        Outcome::Refused { status, body } => {
            let error = format_http_error(status, &body);
            crate::cmd::print::fail_with(1, &error);
        }
        Outcome::Failed(message) => crate::cmd::print::fail(1, message),
    }
}

pub(crate) fn build_export_body(id: &str, out: Option<&str>, cwd: &Path) -> Value {
    let default_name = format!("{}.dompl", id.trim());
    let resolved_out = match out.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => resolve_path(raw, cwd),
        None => resolve_path(&default_name, cwd),
    };
    json!({
        "id": id.trim(),
        "out": resolved_out,
    })
}

pub(crate) fn export_summary_lines(value: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(path) = str_field(value, "path") {
        lines.push(format!("exported: {path}"));
    }
    let id = str_field(value, "id").unwrap_or("-");
    let version = str_field(value, "version").unwrap_or("-");
    lines.push(format!("plugin: {id} v{version}"));
    let files = value.get("file_count").and_then(Value::as_u64).unwrap_or(0);
    let bytes = value.get("size_bytes").and_then(Value::as_u64).unwrap_or(0);
    lines.push(format!("files: {files} ({bytes} bytes)"));
    if let Some(hash) = str_field(value, "content_hash") {
        lines.push(format!("content_hash: {hash}"));
    }
    if let Some(hash) = str_field(value, "file_hash") {
        lines.push(format!("file_hash: {hash}"));
    }
    if let Some(ver) = str_field(value, "exported_by") {
        lines.push(format!("exported_by: {ver}"));
    }
    lines
}

pub(crate) fn import_preview_lines(value: &Value) -> Vec<String> {
    let display = str_field(value, "display_name").unwrap_or("-");
    let id = str_field(value, "id").unwrap_or("-");
    let version = str_field(value, "version").unwrap_or("-");
    let mut lines = vec![format!("preview: {display} ({id} v{version})")];
    if let Some(desc) = str_field(value, "description") {
        lines.push(format!("description: {desc}"));
    }
    if let Some(entry) = str_field(value, "entry") {
        lines.push(format!("entry: {entry}"));
    }
    let compatible = value
        .get("compatible")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let host_ver = str_field(value, "host_version").unwrap_or("-");
    if let Some(min) = str_field(value, "min_codeterm") {
        if compatible {
            lines.push(format!(
                "compatibility: OK (minCodeterm {min}, host {host_ver})"
            ));
        } else {
            let reason = str_field(value, "compatibility_error").unwrap_or("incompatible");
            lines.push(format!("compatibility: INCOMPATIBLE ({reason})"));
        }
    } else {
        lines.push(format!("compatibility: OK (host {host_ver})"));
    }
    let files = value.get("file_count").and_then(Value::as_u64).unwrap_or(0);
    let bytes = value
        .get("total_bytes")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    lines.push(format!("files: {files} ({bytes} bytes)"));
    if let Some(hash) = str_field(value, "content_hash") {
        lines.push(format!("content_hash: {hash}"));
    }
    if let Some(perms) = value.get("sensitive_permissions").and_then(Value::as_array) {
        if !perms.is_empty() {
            lines.push("sensitive_permissions:".to_string());
            for perm in perms {
                let cat = str_field(perm, "category").unwrap_or("other");
                let label = str_field(perm, "label").unwrap_or("-");
                let details: Vec<&str> = perm
                    .get("details")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                if details.is_empty() {
                    lines.push(format!("  [{cat}] {label}"));
                } else {
                    lines.push(format!("  [{cat}] {label}: {}", details.join(", ")));
                }
            }
        }
    }
    if let Some(apps) = value.get("bundled_apps").and_then(Value::as_array) {
        if !apps.is_empty() {
            let names: Vec<String> = apps
                .iter()
                .filter_map(|app| {
                    let slug = str_field(app, "slug")?;
                    let title = str_field(app, "title").unwrap_or(slug);
                    Some(format!("{title} ({slug})"))
                })
                .collect();
            if !names.is_empty() {
                lines.push(format!("bundled_apps: {}", names.join(", ")));
            }
        }
    }
    if let Some(doc_preview) = str_field(value, "doc_preview") {
        let source = str_field(value, "doc_source").unwrap_or("SKILL.md");
        lines.push(format!("doc ({source}):"));
        for line in doc_preview.lines() {
            lines.push(format!("  {line}"));
        }
    }
    if !compatible {
        lines.push("hint: upgrade Domios to satisfy minCodeterm before importing".to_string());
        return lines;
    }
    let has_decision = value
        .get("consent")
        .and_then(|c| c.get("decision_id"))
        .and_then(Value::as_str)
        .is_some();
    lines.push("consent: explicit confirmation required (unsigned third-party plugin)".to_string());
    if has_decision {
        lines.push("hint: run again with --accept to approve and install".to_string());
    } else {
        lines.push(
            "hint: import unavailable for this caller (confined launch profile or insufficient access)"
                .to_string(),
        );
    }
    lines
}

pub(crate) fn import_result_lines(value: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    let id = str_field(value, "id").unwrap_or("-");
    let version = str_field(value, "version").unwrap_or("-");
    lines.push(format!("installed: {id} v{version}"));
    if let Some(path) = str_field(value, "path") {
        lines.push(format!("path: {path}"));
    }
    if let Some(apps) = value.get("bundled_apps").and_then(Value::as_array) {
        let names: Vec<&str> = apps.iter().filter_map(Value::as_str).collect();
        if !names.is_empty() {
            lines.push(format!("bundled_apps: {}", names.join(", ")));
        }
    }
    if let Some(verbs) = value.get("agent_verbs").and_then(Value::as_array) {
        let names: Vec<&str> = verbs.iter().filter_map(Value::as_str).collect();
        if !names.is_empty() {
            lines.push(format!("agent_verbs: {}", names.join(", ")));
        }
    }
    if value.get("reload_required").and_then(Value::as_bool) == Some(true) {
        lines.push("reload: required to activate this plugin".to_string());
    }
    lines
}
