use std::path::Path;

use serde_json::{json, Value};

use crate::args::app::{AppAction, AppRootAction, AppScopeArg};
use crate::cmd::error_contract::ErrorCode;
use crate::cmd::print::CliError;

use super::{domapp, AppRequest};

pub(super) fn build_scope_json(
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

struct DiscoveryFields<'a> {
    opens: &'a [String],
    when: &'a [String],
    cli: Option<&'a str>,
    cli_entry: Option<&'a str>,
    cli_runtime: Option<&'a str>,
    cli_help: Option<&'a str>,
    skill: Option<&'a str>,
}

fn attach_discovery_fields(body: &mut Value, fields: DiscoveryFields<'_>) -> Result<(), CliError> {
    let DiscoveryFields {
        opens,
        when,
        cli,
        cli_entry,
        cli_runtime,
        cli_help,
        skill,
    } = fields;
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
        if let Some(entry_raw) = cli_entry {
            let entry = entry_raw.trim();
            if entry.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--cli-entry must not be blank",
                ));
            }
            cli_obj["entry"] = json!(entry);
        }
        if let Some(runtime_raw) = cli_runtime {
            let runtime = runtime_raw.trim();
            if runtime.is_empty() {
                return Err(CliError::typed(
                    ErrorCode::InvalidArgument,
                    "--cli-runtime must not be blank",
                ));
            }
            cli_obj["runtime"] = json!(runtime);
        }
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

const FILE_URL_REFUSAL: &str = concat!(
    "file:// URLs are not served. Show a local page as an app: ",
    "`domios app open --title T --icon box --description D --dir <FOLDER> --entry <FILE>`",
);

fn refuse_file_url(url: Option<&str>) -> Result<(), CliError> {
    let is_file = url.is_some_and(|raw| raw.trim().to_ascii_lowercase().starts_with("file:"));
    if is_file {
        return Err(CliError::typed(
            ErrorCode::InvalidArgument,
            FILE_URL_REFUSAL,
        ));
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
    reveal: bool,
) -> Result<AppRequest, CliError> {
    refuse_file_url(url)?;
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
    if reveal {
        body["reveal"] = json!(true);
    }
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

pub(super) fn build_request(action: &AppAction, cwd: &Path) -> Result<AppRequest, CliError> {
    match action {
        AppAction::Quit { .. } => unreachable!("app quit is handled pre-socket"),
        AppAction::Search { .. } => Ok(AppRequest {
            method: "GET",
            path: "/api/apps".to_string(),
            body: None,
        }),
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
            cli_entry,
            cli_runtime,
            cli_help,
            skill,
            backend_cmd,
            backend_args,
            backend_mount,
            backend_health,
        } => {
            refuse_file_url(url.as_deref())?;
            if let Some(app_slug) = app.as_deref() {
                return build_launch_request(
                    app_slug,
                    url.as_deref(),
                    *scope,
                    team.as_deref(),
                    tab.as_deref(),
                    workspace.as_deref(),
                    true,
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
                DiscoveryFields {
                    opens,
                    when,
                    cli: cli.as_deref(),
                    cli_entry: cli_entry.as_deref(),
                    cli_runtime: cli_runtime.as_deref(),
                    cli_help: cli_help.as_deref(),
                    skill: skill.as_deref(),
                },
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
            false,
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
        AppAction::Source {
            slug,
            dir,
            released,
        } => Ok(AppRequest {
            method: "POST",
            path: "/api/apps/source".to_string(),
            body: Some(
                json!({ "slug": slug, "dir": dir.as_deref().map(|raw| resolve_dir_path(raw, cwd)), "released": released }),
            ),
        }),
        AppAction::Fork { slug, launch } => Ok(AppRequest {
            method: "POST",
            path: "/api/apps/fork".to_string(),
            body: Some(json!({ "slug": slug, "launch": launch })),
        }),
        AppAction::Unfork { slug } => Ok(AppRequest {
            method: "POST",
            path: "/api/apps/unfork".to_string(),
            body: Some(json!({ "slug": slug })),
        }),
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
            yes,
        } => {
            let scope_json = build_scope_json(*scope, team.as_deref(), tab.as_deref())?;
            let mut body = json!({
                "slug": slug,
            });
            if let Some(scope_val) = scope_json {
                body["scope"] = scope_val;
            }
            if *yes {
                body["accept_consent"] = json!(true);
            }
            Ok(AppRequest {
                method: "POST",
                path: "/api/apps/install".to_string(),
                body: Some(body),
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
            cli_entry,
            cli_runtime,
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
                DiscoveryFields {
                    opens,
                    when,
                    cli: cli.as_deref(),
                    cli_entry: cli_entry.as_deref(),
                    cli_runtime: cli_runtime.as_deref(),
                    cli_help: cli_help.as_deref(),
                    skill: skill.as_deref(),
                },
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
        AppAction::Run { slug, instance, .. } => {
            super::run::build_resolve_request(slug, instance.as_deref())
        }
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
        AppAction::Embeds { slug } => Ok(AppRequest {
            method: "GET",
            path: format!("/api/apps/saved/{}/embeds", urlencoding::encode(slug)),
            body: None,
        }),
        AppAction::Delete { slug, .. } => Ok(AppRequest {
            method: "DELETE",
            path: format!("/api/apps/saved/{}", urlencoding::encode(slug)),
            body: None,
        }),
        AppAction::Close { app_id } => Ok(AppRequest {
            method: "DELETE",
            path: format!("/api/apps/{}", urlencoding::encode(app_id)),
            body: None,
        }),
        AppAction::Root { action } => match action {
            AppRootAction::Show => Ok(AppRequest {
                method: "GET",
                path: "/api/apps/root".to_string(),
                body: None,
            }),
            AppRootAction::Set { path, default } => {
                if *default {
                    return Ok(AppRequest {
                        method: "POST",
                        path: "/api/apps/root".to_string(),
                        body: Some(json!({ "path": Value::Null })),
                    });
                }
                let raw = path.as_deref().map(str::trim).unwrap_or("");
                if raw.is_empty() {
                    return Err(CliError::typed(
                        ErrorCode::InvalidArgument,
                        "apps root path must not be blank (pass a folder path or --default)",
                    ));
                }
                let resolved = if raw == "~" || raw.starts_with("~/") || raw.starts_with("~\\") {
                    raw.to_string()
                } else {
                    resolve_dir_path(raw, cwd)
                };
                Ok(AppRequest {
                    method: "POST",
                    path: "/api/apps/root".to_string(),
                    body: Some(json!({ "path": resolved })),
                })
            }
        },
    }
}

pub(super) fn resolve_dir_path(raw: &str, cwd: &Path) -> String {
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
