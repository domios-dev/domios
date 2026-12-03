use std::path::Path;

use serde_json::{json, Value};

use crate::args::app::{AppAction, AppScopeArg};
use crate::client::SocketClient;
use crate::cmd::error_contract::ErrorCode;
use crate::cmd::print::CliError;
use crate::local_api::{LocalApiClient, LocalApiError, LocalApiResponse};

mod domapp;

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

fn build_scope_json(
    scope: Option<AppScopeArg>,
    team: Option<&str>,
    tab: Option<&str>,
) -> Result<Option<Value>, CliError> {
    let trimmed_team = team.map(str::trim).filter(|s| !s.is_empty());
    let trimmed_tab = tab.map(str::trim).filter(|s| !s.is_empty());

    let effective = match scope {
        Some(s) => s,
        None if trimmed_team.is_some() => AppScopeArg::Team,
        None if trimmed_tab.is_some() => AppScopeArg::Tab,
        None => return Ok(None),
    };

    match effective {
        AppScopeArg::Tab => {
            if trimmed_team.is_some() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--team cannot be used with --scope tab",
                ));
            }
            let tab_id = trimmed_tab
                .map(str::to_owned)
                .or_else(|| crate::nonempty_env("CODETERM_TAB_ID"))
                .unwrap_or_default();
            Ok(Some(json!({ "kind": "tab", "tab_id": tab_id })))
        }
        AppScopeArg::Team => {
            if trimmed_tab.is_some() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--tab cannot be used with --scope team",
                ));
            }
            let team_id = trimmed_team.unwrap_or_default();
            Ok(Some(json!({ "kind": "team", "team_id": team_id })))
        }
        AppScopeArg::General => {
            if trimmed_team.is_some() || trimmed_tab.is_some() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--team and --tab cannot be used with --scope general",
                ));
            }
            Ok(Some(json!({ "kind": "general" })))
        }
    }
}

fn attach_discovery_fields(
    body: &mut Value,
    opens: &[String],
    when: &[String],
    cli: Option<&str>,
    cli_help: Option<&str>,
    skill: Option<&str>,
) -> Result<(), CliError> {
    if !opens.is_empty() {
        let mut cleaned = Vec::with_capacity(opens.len());
        for kind in opens {
            let trimmed = kind.trim();
            if trimmed.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--opens object kinds must not be blank",
                ));
            }
            cleaned.push(trimmed.to_string());
        }
        body["opens"] = json!(cleaned);
    }
    if !when.is_empty() {
        let mut cleaned = Vec::with_capacity(when.len());
        for phrase in when {
            let trimmed = phrase.trim();
            if trimmed.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--when trigger phrases must not be blank",
                ));
            }
            cleaned.push(trimmed.to_string());
        }
        body["when"] = json!(cleaned);
    }
    if let Some(cmd_raw) = cli {
        let cmd = cmd_raw.trim();
        if cmd.is_empty() {
            return Err(CliError::typed(
                ErrorCode::InvalidArgument,
                "--cli must not be blank",
            ));
        }
        let mut cli_obj = json!({ "command": cmd });
        if let Some(help_raw) = cli_help {
            let help = help_raw.trim();
            if help.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--cli-help must not be blank",
                ));
            }
            cli_obj["help"] = json!(help);
        }
        body["cli"] = cli_obj;
    }
    if let Some(skill_raw) = skill {
        let trimmed = skill_raw.trim();
        if trimmed.is_empty() {
            return Err(CliError::typed(
                ErrorCode::InvalidArgument,
                "--skill must not be blank",
            ));
        }
        body["skill"] = json!(trimmed);
    }
    Ok(())
}

fn build_launch_request(
    slug: &str,
    url: Option<&str>,
    scope: Option<AppScopeArg>,
    team: Option<&str>,
    tab: Option<&str>,
    workspace: Option<&str>,
) -> Result<AppRequest, CliError> {
    let trimmed_slug = slug.trim();
    if trimmed_slug.is_empty() {
        return Err(CliError::typed(
            ErrorCode::InvalidArgument,
            "app slug must not be blank",
        ));
    }
    let scope_json = build_scope_json(scope, team, tab)?;
    let mut body = json!({
        "workspace_id": workspace,
        "slug": trimmed_slug,
    });
    if let Some(raw_url) = url {
        let trimmed_url = raw_url.trim();
        if trimmed_url.is_empty() {
            return Err(CliError::typed(
                ErrorCode::InvalidArgument,
                "--url must not be blank",
            ));
        }
        body["url"] = json!(trimmed_url);
    }
    if let Some(scope_val) = scope_json {
        body["scope"] = scope_val;
    }
    Ok(AppRequest {
        method: "POST",
        path: "/api/apps/launch".to_string(),
        body: Some(body),
    })
}

fn build_request(action: &AppAction, cwd: &Path) -> Result<AppRequest, CliError> {
    match action {
        AppAction::Quit { .. } => unreachable!("app quit is handled pre-socket"),
        AppAction::List {
            workspace,
            scope,
            team,
            tab,
            all,
        } => {
            let path = if *all {
                "/api/apps".to_string()
            } else {
                let mut params: Vec<String> = Vec::new();
                if let Some(id) = workspace
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                {
                    params.push(format!("workspace_id={}", urlencoding::encode(id)));
                }
                if let Some(s) = scope {
                    params.push(format!("scope={}", s.as_str()));
                }
                if let Some(id) = team.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                    params.push(format!("team_id={}", urlencoding::encode(id)));
                }
                if let Some(id) = tab.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                    params.push(format!("tab_id={}", urlencoding::encode(id)));
                }
                if params.is_empty() {
                    "/api/apps".to_string()
                } else {
                    format!("/api/apps?{}", params.join("&"))
                }
            };
            Ok(AppRequest {
                method: "GET",
                path,
                body: None,
            })
        }
        AppAction::Open {
            app,
            title,
            dir,
            url,
            watch_path,
            entry,
            description,
            icon,
            scope,
            team,
            tab,
            bundled_by_team,
            save,
            slug,
            workspace,
            open_handles,
            opens,
            when,
            cli,
            cli_help,
            skill,
            backend_cmd,
            backend_args,
            backend_mount,
            backend_health,
        } => {
            if let Some(app_slug) = app.as_deref() {
                return build_launch_request(
                    app_slug,
                    url.as_deref(),
                    *scope,
                    team.as_deref(),
                    tab.as_deref(),
                    workspace.as_deref(),
                );
            }
            let title = title.as_deref().ok_or_else(|| {
                CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--title is required when opening a new custom app",
                )
            })?;
            let trimmed_icon = icon.as_deref().unwrap_or("").trim();
            if trimmed_icon.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--icon must not be blank (e.g. box, gamepad, monitor, sparkles)",
                ));
            }
            let trimmed_desc = description.as_deref().unwrap_or("").trim();
            if trimmed_desc.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--description must not be blank (1..=240 characters)",
                ));
            }
            let scope_json = build_scope_json(*scope, team.as_deref(), tab.as_deref())?;
            let resolved_dir = dir.as_deref().map(|raw| resolve_dir_path(raw, cwd));
            let resolved_watch_path = watch_path
                .as_deref()
                .map(str::trim)
                .filter(|raw| !raw.is_empty())
                .map(|raw| resolve_dir_path(raw, cwd));
            let pure_backend = backend_cmd.is_some() && dir.is_none() && url.is_none();
            let effective_entry = if url.is_some() || pure_backend {
                None
            } else {
                Some(entry.as_deref().unwrap_or("index.html"))
            };
            let mut body = json!({
                "workspace_id": workspace,
                "title": title,
                "description": trimmed_desc,
                "icon": trimmed_icon,
                "dir": resolved_dir,
                "url": url,
                "entry": effective_entry,
                "save": save,
                "slug": slug,
            });
            if let Some(path) = resolved_watch_path {
                body["watch_path"] = json!(path);
            }
            if pure_backend {
                body["source"] = json!({ "kind": "backend" });
            }
            if let Some(cmd_raw) = backend_cmd.as_deref() {
                let cmd = cmd_raw.trim();
                if cmd.is_empty() {
                    return Err(CliError::typed(
                        ErrorCode::InvalidArgument,
                        "--backend-cmd must not be blank",
                    ));
                }
                let mut backend = json!({
                    "command": cmd,
                    "args": backend_args,
                    "mount": backend_mount.as_deref().unwrap_or("/api"),
                });
                if let Some(health) = backend_health
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    backend["health_path"] = json!(health);
                }
                body["backend"] = backend;
            }
            if let Some(scope_val) = scope_json {
                body["scope"] = scope_val;
            }
            if let Some(team_ref) = bundled_by_team
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                body["bundled_by_team"] = json!(team_ref);
            }
            if !open_handles.is_empty() {
                body["open_handles"] = json!(open_handles);
            }
            attach_discovery_fields(
                &mut body,
                opens,
                when,
                cli.as_deref(),
                cli_help.as_deref(),
                skill.as_deref(),
            )?;
            Ok(AppRequest {
                method: "POST",
                path: "/api/apps/open".to_string(),
                body: Some(body),
            })
        }
        AppAction::Launch {
            slug,
            url,
            scope,
            team,
            tab,
            workspace,
        } => build_launch_request(
            slug,
            url.as_deref(),
            *scope,
            team.as_deref(),
            tab.as_deref(),
            workspace.as_deref(),
        ),
        AppAction::OpenLink {
            slug,
            object,
            payload,
            handle,
            scope,
            team,
            tab,
            workspace,
        } => {
            let trimmed_object = object.trim();
            if trimmed_object.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--object must not be blank",
                ));
            }
            let scope_json = build_scope_json(*scope, team.as_deref(), tab.as_deref())?;
            let mut body = json!({
                "slug": slug,
                "object": trimmed_object,
                "workspace_id": workspace,
            });
            if let Some(raw_payload) = payload.as_deref() {
                body["payload"] = parse_post_payload(raw_payload)?;
            }
            if let Some(handle_name) = handle.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["handle"] = json!(handle_name);
            }
            if let Some(scope_val) = scope_json {
                body["scope"] = scope_val;
            }
            Ok(AppRequest {
                method: "POST",
                path: "/api/apps/open-link".to_string(),
                body: Some(body),
            })
        }
        AppAction::Fork {
            slug,
            new_slug,
            dir,
            title,
            scope,
            team,
            tab,
            workspace,
            launch,
        } => {
            let scope_json = build_scope_json(*scope, team.as_deref(), tab.as_deref())?;
            let resolved_dir = dir
                .as_deref()
                .map(str::trim)
                .filter(|raw| !raw.is_empty())
                .map(|raw| resolve_dir_path(raw, cwd));
            let mut body = json!({
                "slug": slug,
                "new_slug": new_slug,
                "dir": resolved_dir,
                "title": title,
                "workspace_id": workspace,
                "launch": launch,
            });
            if let Some(scope_val) = scope_json {
                body["scope"] = scope_val;
            }
            Ok(AppRequest {
                method: "POST",
                path: "/api/apps/fork".to_string(),
                body: Some(body),
            })
        }
        AppAction::Export {
            slug,
            out,
            workspace,
        } => domapp::build_export_request(slug, out.as_deref(), workspace.as_deref(), cwd),
        AppAction::Import {
            file,
            new_slug,
            scope,
            team,
            tab,
            workspace,
            launch,
            yes,
        } => {
            if *yes {
                domapp::build_import_confirm_request(
                    file,
                    new_slug.as_deref(),
                    *scope,
                    team.as_deref(),
                    tab.as_deref(),
                    workspace.as_deref(),
                    *launch,
                    None,
                    cwd,
                )
            } else {
                domapp::build_import_preview_request(
                    file,
                    new_slug.as_deref(),
                    *scope,
                    team.as_deref(),
                    tab.as_deref(),
                    workspace.as_deref(),
                    cwd,
                )
            }
        }
        AppAction::Install {
            slug,
            scope,
            team,
            tab,
        } => {
            let scope_json = build_scope_json(Some(*scope), team.as_deref(), tab.as_deref())?
                .expect("explicit scope always resolves");
            Ok(AppRequest {
                method: "POST",
                path: "/api/apps/install".to_string(),
                body: Some(json!({
                    "slug": slug,
                    "scope": scope_json,
                })),
            })
        }
        AppAction::Save {
            app_id,
            slug,
            title,
            description,
            icon,
            open_handles,
            opens,
            when,
            cli,
            cli_help,
            skill,
        } => {
            let mut body = json!({
                "slug": slug,
                "title": title,
                "description": description,
            });
            if let Some(icon_val) = icon.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["icon"] = json!(icon_val);
            }
            if !open_handles.is_empty() {
                body["open_handles"] = json!(open_handles);
            }
            attach_discovery_fields(
                &mut body,
                opens,
                when,
                cli.as_deref(),
                cli_help.as_deref(),
                skill.as_deref(),
            )?;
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
        AppAction::Inspect {
            app,
            within,
            depth,
            max_lines,
        } => {
            let trimmed_app = app.trim();
            if trimmed_app.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "app ID or slug must not be blank",
                ));
            }
            let mut params: Vec<String> = Vec::new();
            if let Some(sel) = within.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                params.push(format!("within={}", urlencoding::encode(sel)));
            }
            if let Some(d) = depth {
                if *d == 0 || *d > 20 {
                    return Err(CliError::typed(
                        ErrorCode::InvalidArgument,
                        "--depth must be between 1 and 20",
                    ));
                }
                params.push(format!("depth={d}"));
            }
            if let Some(m) = max_lines {
                if *m == 0 || *m > 500 {
                    return Err(CliError::typed(
                        ErrorCode::InvalidArgument,
                        "--max-lines must be between 1 and 500",
                    ));
                }
                params.push(format!("max_lines={m}"));
            }
            let base = format!("/api/apps/{}/inspect", urlencoding::encode(trimmed_app));
            let path = if params.is_empty() {
                base
            } else {
                format!("{base}?{}", params.join("&"))
            };
            Ok(AppRequest {
                method: "GET",
                path,
                body: None,
            })
        }
        AppAction::Reload { app_id } => Ok(AppRequest {
            method: "POST",
            path: format!("/api/apps/{}/reload", urlencoding::encode(app_id)),
            body: None,
        }),
        AppAction::Dock { app_id, zone } => Ok(AppRequest {
            method: "POST",
            path: format!("/api/apps/{}/dock", urlencoding::encode(app_id)),
            body: Some(json!({ "zone": zone.as_str() })),
        }),
        AppAction::Undock { app_id, target } => Ok(AppRequest {
            method: "POST",
            path: format!("/api/apps/{}/undock", urlencoding::encode(app_id)),
            body: Some(json!({ "target": target.as_str() })),
        }),
        AppAction::Focus { app_id } => Ok(AppRequest {
            method: "POST",
            path: format!("/api/apps/{}/focus", urlencoding::encode(app_id)),
            body: None,
        }),
        AppAction::Logs { app_id, tail } => Ok(AppRequest {
            method: "GET",
            path: format!(
                "/api/apps/{}/backend-logs?tail={}",
                urlencoding::encode(app_id),
                (*tail).clamp(1, 200)
            ),
            body: None,
        }),
        AppAction::Docs { slug } => Ok(AppRequest {
            method: "GET",
            path: format!("/api/apps/saved/{}/docs", urlencoding::encode(slug)),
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
                .filter(|s| !s.is_empty());
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| match install_hint {
                    Some(hint) => {
                        format!("App '{slug}' is not installed or visible in this scope ({hint})")
                    }
                    None => format!("App '{slug}' is not installed or visible in this scope"),
                });
            if let Some(hint) = install_hint {
                data["hint"] = json!(hint);
            }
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

fn watch_path_from_instance(value: &Value) -> Option<&str> {
    value
        .get("source")
        .filter(|source| str_field(source, "kind") == Some("url"))
        .and_then(|source| str_field(source, "watch_path"))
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
        format!("scope: {}", format_scope(value.get("scope"))),
        format!("icon: {}", str_field(value, "icon").unwrap_or("-")),
        format!(
            "description: {}",
            str_field(value, "description").unwrap_or("-")
        ),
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
    if let Some(team) = str_field(value, "bundled_by_team") {
        lines.push(format!("bundled_by_team: {team}"));
    }
    let handles = open_handles_from(value);
    if !handles.is_empty() {
        lines.push(format!("open_handles: {}", handles.join(", ")));
    }
    if let Some(opens_items) = value.get("opens").and_then(Value::as_array) {
        let kinds: Vec<&str> = opens_items
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect();
        if !kinds.is_empty() {
            lines.push(format!("opens: {}", kinds.join(", ")));
        }
    }
    if let Some(when_items) = value.get("when").and_then(Value::as_array) {
        let triggers: Vec<&str> = when_items
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect();
        if !triggers.is_empty() {
            lines.push(format!("when: {}", triggers.join(" | ")));
        }
    }
    if let Some(cli) = value.get("cli").filter(|v| v.is_object()) {
        if let Some(cmd) = str_field(cli, "command") {
            match str_field(cli, "help") {
                Some(help) => lines.push(format!("cli: {cmd} (help: {help})")),
                None => lines.push(format!("cli: {cmd}")),
            }
        }
    }
    if let Some(skill) = str_field(value, "skill") {
        lines.push(format!("skill: {skill}"));
    }
    if let Some(forked) = value.get("forked_from").filter(|v| v.is_object()) {
        if let Some(orig_slug) = str_field(forked, "slug") {
            let rev = forked.get("revision").and_then(Value::as_u64).unwrap_or(1);
            lines.push(format!("forked_from: {orig_slug}@r{rev}"));
        }
    }
    if let Some(dir) = dir_from_instance(value) {
        lines.push(format!("dir: {dir}"));
    } else if let Some(url) = url_from_instance(value) {
        lines.push(format!("url: {url}"));
        if let Some(watch_path) = watch_path_from_instance(value) {
            lines.push(format!("watch_path: {watch_path}"));
        }
    } else if let Some(source) = value
        .get("source")
        .filter(|source| str_field(source, "kind") == Some("surface"))
    {
        if let (Some(plugin_id), Some(surface_id)) = (
            str_field(source, "plugin_id"),
            str_field(source, "surface_id"),
        ) {
            lines.push(format!("surface: {plugin_id}:{surface_id}"));
        }
        if let Some(tab_id) = str_field(source, "tab_id") {
            lines.push(format!("tab_id: {tab_id}"));
        }
        if let Some(page_url) = value.get("state").and_then(|state| str_field(state, "url")) {
            lines.push(format!("url: {page_url}"));
        }
    }
    if let Some(runtime) = value.get("backend_runtime").filter(|v| v.is_object()) {
        let status = str_field(runtime, "status").unwrap_or("unknown");
        let detail = match runtime.get("port").and_then(Value::as_u64) {
            Some(port) => format!("{status} (port {port})"),
            None => match str_field(runtime, "error") {
                Some(err) => format!("{status} ({err})"),
                None => status.to_string(),
            },
        };
        lines.push(format!("backend: {detail}"));
    }
    lines
}

fn install_summary_lines(value: &Value) -> Vec<String> {
    let installed = value
        .get("installed_scopes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|s| format_scope(Some(s)))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_else(|| "-".to_string());
    let mut lines = vec![
        format!("slug: {}", str_field(value, "slug").unwrap_or("-")),
        format!("title: {}", str_field(value, "title").unwrap_or("-")),
        format!("icon: {}", str_field(value, "icon").unwrap_or("-")),
        format!(
            "description: {}",
            str_field(value, "description").unwrap_or("-")
        ),
        format!("scope: {}", format_scope(value.get("scope"))),
        format!("installed_scopes: {installed}"),
    ];
    if let Some(team) = str_field(value, "bundled_by_team") {
        lines.push(format!("bundled_by_team: {team}"));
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
        let icon = str_field(row, "icon").unwrap_or("box");
        let scope = format_scope(row.get("scope"));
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
        let origin_suffix = if row.get("core").and_then(Value::as_bool) == Some(true) {
            "  [core]".to_string()
        } else if row
            .get("source")
            .and_then(|source| str_field(source, "kind"))
            == Some("surface")
        {
            "  [surface]".to_string()
        } else {
            match str_field(row, "bundled_by_team") {
                Some(team) => format!("  bundled_by_team:{team}"),
                None => String::new(),
            }
        };
        let handles = open_handles_from(row);
        let handles_suffix = if handles.is_empty() {
            String::new()
        } else {
            format!("  open_handles:[{}]", handles.join(", "))
        };
        let desc_suffix = match str_field(row, "description") {
            Some(desc) => format!("  — {desc}"),
            None => String::new(),
        };
        lines.push(format!(
            "  {app_id}  [{icon}]  {title}  scope:{scope}  [{lifecycle}]  {controller}{origin_suffix}{handles_suffix}  {serve_url}{desc_suffix}"
        ));
    }

    lines.push(format!("Saved workspace apps ({})", saved.len()));
    for row in saved {
        let slug = str_field(row, "slug").unwrap_or("-");
        let title = str_field(row, "title").unwrap_or("-");
        let icon = str_field(row, "icon").unwrap_or("box");
        let scope = format_scope(row.get("scope"));
        let running = active
            .iter()
            .find(|instance| str_field(instance, "slug") == Some(slug));
        let status = match running.and_then(|instance| str_field(instance, "app_id")) {
            Some(app_id) => format!("running ({app_id})"),
            None => "stopped".to_string(),
        };
        let origin_suffix = if row.get("core").and_then(Value::as_bool) == Some(true) {
            "  [core]".to_string()
        } else if row
            .get("source")
            .and_then(|source| str_field(source, "kind"))
            == Some("surface")
        {
            "  [surface]".to_string()
        } else {
            match str_field(row, "bundled_by_team") {
                Some(team) => format!("  bundled_by_team:{team}"),
                None => String::new(),
            }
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
                    "  {slug}  [{icon}]  {title}  scope:{scope}  [{status}]{origin_suffix}{handles_suffix}  — {desc}"
                ));
            }
            None => lines.push(format!(
                "  {slug}  [{icon}]  {title}  scope:{scope}  [{status}]{origin_suffix}{handles_suffix}"
            )),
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
        AppAction::OpenLink { .. } => {
            let mut lines = vec![
                format!("app_id: {}", str_field(value, "app_id").unwrap_or("-")),
                format!("slug: {}", str_field(value, "slug").unwrap_or("-")),
                format!(
                    "reused: {}",
                    value
                        .get("reused")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                ),
                format!("handle: {}", str_field(value, "handle").unwrap_or("open")),
                format!("object: {}", str_field(value, "object").unwrap_or("-")),
            ];
            if let Some(inst) = value.get("instance").filter(|v| v.is_object()) {
                lines.push(format!("scope: {}", format_scope(inst.get("scope"))));
            }
            lines
        }
        AppAction::Fork { .. } => {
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
            }
            if let Some(dir) = str_field(value, "dir") {
                lines.push(format!("dir: {dir}"));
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
        AppAction::Export { .. } => domapp::export_summary_lines(value),
        AppAction::Import { yes: false, .. } => domapp::import_preview_lines(value),
        AppAction::Import { yes: true, .. } => domapp::import_result_lines(value),
        AppAction::Install { .. } => install_summary_lines(value),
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
        AppAction::Inspect { app, .. } => {
            if value.get("live").and_then(Value::as_bool) != Some(true) {
                let message = str_field(value, "message")
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("No live frame is currently open for '{app}'."));
                return vec![message];
            }
            let outline: Vec<String> = value
                .get("outline")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            if outline.is_empty() {
                vec!["(empty accessibility tree)".to_string()]
            } else {
                outline
            }
        }
        AppAction::Reload { app_id } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            let title = str_field(value, "title").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            vec![format!("Reloaded {id} ({title}) revision={revision}")]
        }
        AppAction::Dock { app_id, zone } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            let resolved_zone = str_field(value, "zone").unwrap_or(zone.as_str());
            vec![format!("Docked {id} in {resolved_zone}")]
        }
        AppAction::Undock { app_id, target } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            let resolved_target = str_field(value, "target").unwrap_or(target.as_str());
            vec![format!("Undocked {id} to {resolved_target}")]
        }
        AppAction::Focus { app_id } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            vec![format!("Focused {id}")]
        }
        AppAction::Logs { .. } => {
            let lines: Vec<String> = value
                .get("lines")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            if lines.is_empty() {
                vec!["(no backend logs)".to_string()]
            } else {
                lines
            }
        }
        AppAction::Docs { .. } => match value.get("content").and_then(Value::as_str) {
            Some(content) => vec![content.trim_end().to_string()],
            None => vec!["(no SKILL.md bundled)".to_string()],
        },
        AppAction::Close { app_id } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            vec![format!("Closed {id}")]
        }
    }
}

#[cfg(test)]
mod domapp_tests;
#[cfg(test)]
mod open_link_tests;
#[cfg(test)]
mod placement_tests;
#[cfg(test)]
mod surface_tests;
#[cfg(test)]
mod tests;
