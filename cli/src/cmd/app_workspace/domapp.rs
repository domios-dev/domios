use std::path::Path;

use serde_json::{json, Value};

use crate::args::app::{AppAction, AppScopeArg};
use crate::cmd::print::CliError;
use crate::local_api::LocalApiClient;

use super::requests::{build_scope_json, resolve_dir_path};
use super::{dispatch, format_http_error, format_scope, str_field, AppRequest, Outcome};

pub(super) fn build_export_request(
    slug: &str,
    out: Option<&str>,
    workspace: Option<&str>,
    cwd: &Path,
) -> Result<AppRequest, CliError> {
    let default_name = format!("{}.domapp", slug.trim());
    let resolved_out = match out.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => resolve_dir_path(raw, cwd),
        None => resolve_dir_path(&default_name, cwd),
    };
    let mut body = json!({
        "slug": slug,
        "out": resolved_out,
    });
    if let Some(ws) = workspace.map(str::trim).filter(|s| !s.is_empty()) {
        body["workspace_id"] = json!(ws);
    }
    Ok(AppRequest {
        method: "POST",
        path: "/api/apps/export".to_string(),
        body: Some(body),
    })
}

pub(super) fn build_import_preview_request(
    file: &str,
    new_slug: Option<&str>,
    scope: Option<AppScopeArg>,
    team: Option<&str>,
    tab: Option<&str>,
    workspace: Option<&str>,
    cwd: &Path,
) -> Result<AppRequest, CliError> {
    let scope_json = build_scope_json(scope, team, tab)?;
    let resolved_file = resolve_dir_path(file, cwd);
    let mut body = json!({
        "path": resolved_file,
        "slug": new_slug,
        "workspace_id": workspace,
    });
    if let Some(scope_val) = scope_json {
        body["scope"] = scope_val;
    }
    Ok(AppRequest {
        method: "POST",
        path: "/api/apps/import/preview".to_string(),
        body: Some(body),
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_import_confirm_request(
    file: &str,
    new_slug: Option<&str>,
    scope: Option<AppScopeArg>,
    team: Option<&str>,
    tab: Option<&str>,
    workspace: Option<&str>,
    launch: bool,
    decision_id: Option<&str>,
    cwd: &Path,
) -> Result<AppRequest, CliError> {
    let scope_json = build_scope_json(scope, team, tab)?;
    let resolved_file = resolve_dir_path(file, cwd);
    let mut body = json!({
        "path": resolved_file,
        "slug": new_slug,
        "workspace_id": workspace,
        "launch": launch,
    });
    if let Some(scope_val) = scope_json {
        body["scope"] = scope_val;
    }
    if let Some(id) = decision_id.map(str::trim).filter(|s| !s.is_empty()) {
        body["decision_id"] = json!(id);
    }
    Ok(AppRequest {
        method: "POST",
        path: "/api/apps/import".to_string(),
        body: Some(body),
    })
}

pub(super) fn handle_import_yes(
    http: &LocalApiClient,
    action: &AppAction,
    cwd: &Path,
    json_output: bool,
) {
    let AppAction::Import {
        file,
        new_slug,
        scope,
        team,
        tab,
        workspace,
        launch,
        yes: true,
    } = action
    else {
        unreachable!("handle_import_yes called for non-import --yes action");
    };

    let preview_req = match build_import_preview_request(
        file,
        new_slug.as_deref(),
        *scope,
        team.as_deref(),
        tab.as_deref(),
        workspace.as_deref(),
        cwd,
    ) {
        Ok(req) => req,
        Err(error) => crate::cmd::print::fail_with(2, &error),
    };

    let decision_id = match dispatch(http, &preview_req) {
        Outcome::Ok(preview) => preview
            .get("consent")
            .and_then(|c| c.get("decision_id"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        Outcome::Refused { status, body } => {
            let error = format_http_error(action, status, &body);
            crate::cmd::print::fail_with(1, &error);
        }
        Outcome::Failed(message) => crate::cmd::print::fail(1, message),
    };

    let confirm_req = match build_import_confirm_request(
        file,
        new_slug.as_deref(),
        *scope,
        team.as_deref(),
        tab.as_deref(),
        workspace.as_deref(),
        *launch,
        decision_id.as_deref(),
        cwd,
    ) {
        Ok(req) => req,
        Err(error) => crate::cmd::print::fail_with(2, &error),
    };

    match dispatch(http, &confirm_req) {
        Outcome::Ok(value) if json_output => crate::cmd::print::print_json(&value),
        Outcome::Ok(value) => {
            for line in import_result_lines(&value) {
                println!("{line}");
            }
        }
        Outcome::Refused { status, body } => {
            let error = format_http_error(action, status, &body);
            crate::cmd::print::fail_with(1, &error);
        }
        Outcome::Failed(message) => crate::cmd::print::fail(1, message),
    }
}

pub(super) fn format_domapp_http_error(status: u16, mut data: Value) -> Option<CliError> {
    let code = data.get("error").and_then(Value::as_str)?;
    match (status, code) {
        (403, "consent_required") => {
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    "Confirmation (new_grants) is required before running app host commands"
                        .to_string()
                });
            data["http_status"] = json!(status);
            Some(CliError {
                message,
                code: None,
                data: Some(data),
            })
        }
        (422, "invalid_package") | (413, "payload_too_large") => {
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| "Invalid .domapp package".to_string());
            data["http_status"] = json!(status);
            Some(CliError {
                message,
                code: None,
                data: Some(data),
            })
        }
        _ => None,
    }
}

pub(super) fn export_summary_lines(value: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(path) = str_field(value, "path") {
        lines.push(format!("exported: {path}"));
    }
    lines.push(format!("slug: {}", str_field(value, "slug").unwrap_or("-")));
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
    if let Some(forked) = value.get("forked_from").filter(|v| v.is_object()) {
        if let Some(orig) = str_field(forked, "slug") {
            let rev = forked.get("revision").and_then(Value::as_u64).unwrap_or(1);
            lines.push(format!("forked_from: {orig}@r{rev}"));
        }
    }
    if let Some(stripped) = value.get("secrets_stripped").and_then(Value::as_array) {
        let names: Vec<&str> = stripped.iter().filter_map(Value::as_str).collect();
        if !names.is_empty() {
            lines.push(format!("secrets_stripped: {}", names.join(", ")));
        }
    }
    lines
}

pub(super) fn import_preview_lines(value: &Value) -> Vec<String> {
    let title = str_field(value, "title").unwrap_or("-");
    let slug = str_field(value, "slug").unwrap_or("-");
    let resolved = str_field(value, "resolved_slug").unwrap_or(slug);
    let collision = value
        .get("slug_collision")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut lines = vec![if collision {
        format!("preview: {title} ({resolved}; collides with '{slug}')")
    } else {
        format!("preview: {title} ({resolved})")
    }];
    if let Some(desc) = str_field(value, "description") {
        lines.push(format!("description: {desc}"));
    }
    if let Some(icon) = str_field(value, "icon") {
        lines.push(format!("icon: {icon}"));
    }
    if let Some(entry) = str_field(value, "entry") {
        lines.push(format!("entry: {entry}"));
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
    if let Some(ver) = str_field(value, "exported_by") {
        lines.push(format!("exported_by: {ver}"));
    }
    if let Some(forked) = value.get("forked_from").filter(|v| v.is_object()) {
        if let Some(orig) = str_field(forked, "slug") {
            let rev = forked.get("revision").and_then(Value::as_u64).unwrap_or(1);
            lines.push(format!("forked_from: {orig}@r{rev}"));
        }
    }
    if value.get("has_skill_md").and_then(Value::as_bool) == Some(true) {
        lines.push("skill_doc: SKILL.md".to_string());
        if let Some(preview) = str_field(value, "skill_md_preview") {
            for line in preview.lines() {
                lines.push(format!("  {line}"));
            }
        }
    }
    if let Some(cmd) = str_field(value, "setup_command") {
        lines.push(format!("setup: {cmd}"));
    }
    if let Some(cmd) = str_field(value, "backend_command") {
        lines.push(format!("backend: {cmd}"));
    }
    if let Some(secrets) = value.get("secrets").and_then(Value::as_array) {
        let names: Vec<&str> = secrets
            .iter()
            .filter_map(|s| s.get("name").and_then(Value::as_str))
            .collect();
        if !names.is_empty() {
            lines.push(format!("secrets: {}", names.join(", ")));
        }
    }
    if let Some(consent) = value.get("consent").filter(|v| v.is_object()) {
        let required = consent
            .get("required")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let accepted = consent
            .get("accepted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_decision = consent.get("decision_id").and_then(Value::as_str).is_some();
        if required && !accepted {
            lines.push("consent: confirmation required (new_grants)".to_string());
            if has_decision {
                lines.push("hint: run again with --yes to approve and install".to_string());
            } else {
                lines.push(
                    "hint: import unavailable for this caller (confined launch profile or insufficient access)"
                        .to_string(),
                );
            }
            return lines;
        }
    }
    lines.push("hint: run again with --yes to install".to_string());
    lines
}

pub(super) fn import_result_lines(value: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(saved) = value.get("saved_app").filter(|v| v.is_object()) {
        lines.push(format!("slug: {}", str_field(saved, "slug").unwrap_or("-")));
        lines.push(format!(
            "title: {}",
            str_field(saved, "title").unwrap_or("-")
        ));
        lines.push(format!("scope: {}", format_scope(saved.get("scope"))));
        if let Some(forked) = saved.get("forked_from").filter(|v| v.is_object()) {
            if let Some(orig) = str_field(forked, "slug") {
                let rev = forked.get("revision").and_then(Value::as_u64).unwrap_or(1);
                lines.push(format!("forked_from: {orig}@r{rev}"));
            }
        }
        if let Some(imported) = saved.get("imported_from").filter(|v| v.is_object()) {
            let ver = str_field(imported, "exported_by").unwrap_or("-");
            let hash = str_field(imported, "file_hash").unwrap_or("-");
            lines.push(format!("imported_from: {ver} ({hash})"));
        }
    }
    if let Some(dir) = str_field(value, "dir") {
        lines.push(format!("dir: {dir}"));
    }
    if let Some(secrets) = value.get("secrets").and_then(Value::as_array) {
        let names: Vec<&str> = secrets
            .iter()
            .filter_map(|s| s.get("name").and_then(Value::as_str))
            .collect();
        if !names.is_empty() {
            lines.push(format!("secrets: {}", names.join(", ")));
        }
    }
    if let Some(inst) = value.get("instance").filter(|v| v.is_object()) {
        if let Some(app_id) = str_field(inst, "app_id") {
            lines.push(format!("app_id: {app_id}"));
        }
        if let Some(url) = str_field(inst, "serve_url") {
            lines.push(format!("serve_url: {url}"));
        }
    }
    lines
}
