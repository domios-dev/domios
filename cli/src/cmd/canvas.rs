use std::fs;
use std::path::Path;

use serde_json::{json, Map, Value};

use crate::args::app::AppScopeArg;
use crate::args::canvas::{CanvasAction, CanvasItemKindArg};
use crate::client::SocketClient;
use crate::cmd::error_contract::ErrorCode;
use crate::cmd::print::CliError;
use crate::local_api::LocalApiClient;

#[derive(Debug, Clone)]
pub(crate) struct CanvasHttpResponse {
    pub status: u16,
    pub body: String,
}

pub(crate) trait CanvasApiTransport {
    fn send(
        &self,
        method: &'static str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<CanvasHttpResponse, String>;
}

impl CanvasApiTransport for LocalApiClient {
    fn send(
        &self,
        method: &'static str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<CanvasHttpResponse, String> {
        let mut req = match method {
            "GET" => self.get(path),
            "POST" => self.post(path),
            "DELETE" => self.delete(path),
            other => return Err(format!("Unsupported HTTP method '{other}'.")),
        };
        if let Some(payload) = body {
            req = req.json(payload);
        }
        let response = req.send().map_err(|err| err.to_string())?;
        Ok(CanvasHttpResponse {
            status: response.status().as_u16(),
            body: response.text().unwrap_or_default(),
        })
    }
}

pub fn handle(mut client: SocketClient, json: bool, action: CanvasAction) {
    if matches!(
        action,
        CanvasAction::Focus { .. } | CanvasAction::Filter { .. }
    ) {
        crate::cmd::task::handle_canvas(&mut client, json, action);
        return;
    }
    let api = LocalApiClient::from_rpc(client);
    match execute_board_action(&api, &action) {
        Ok(value) if json => crate::cmd::print::print_json(&value),
        Ok(value) => {
            for line in render_human(&action, &value) {
                println!("{line}");
            }
        }
        Err(error) => {
            let exit_code = if error.code_is_invalid_argument() {
                2
            } else {
                1
            };
            crate::cmd::print::fail_with(exit_code, &error);
        }
    }
}

trait CliErrorExt {
    fn code_is_invalid_argument(&self) -> bool;
}

impl CliErrorExt for CliError {
    fn code_is_invalid_argument(&self) -> bool {
        self.data
            .as_ref()
            .and_then(|d| d.get("code"))
            .and_then(Value::as_str)
            == Some(ErrorCode::InvalidArgument.as_str())
    }
}

fn invalid_arg(message: impl Into<String>) -> CliError {
    CliError::typed(ErrorCode::InvalidArgument, one_sentence(&message.into()))
}

fn transport_err(message: impl Into<String>) -> CliError {
    CliError::new(one_sentence(&message.into()))
}

pub(crate) fn one_sentence(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return "Canvas request failed.".to_string();
    }
    if trimmed.ends_with(['.', '!', '?']) {
        trimmed.to_string()
    } else {
        format!("{trimmed}.")
    }
}

fn is_absolute_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    !path.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
        && (path.starts_with('/')
            || path.starts_with("\\\\")
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && matches!(bytes[2], b'/' | b'\\')))
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let base = stem.split('.').next().unwrap_or(stem);
    matches!(
        base.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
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
                return Err(invalid_arg("--team cannot be used with --scope tab."));
            }
            let tab_id = trimmed_tab
                .map(str::to_owned)
                .or_else(|| crate::nonempty_env("CODETERM_TAB_ID"))
                .unwrap_or_default();
            Ok(Some(json!({ "kind": "tab", "tab_id": tab_id })))
        }
        AppScopeArg::Team => {
            if trimmed_tab.is_some() {
                return Err(invalid_arg("--tab cannot be used with --scope team."));
            }
            let team_id = trimmed_team.unwrap_or_default();
            Ok(Some(json!({ "kind": "team", "team_id": team_id })))
        }
        AppScopeArg::General => {
            if trimmed_team.is_some() || trimmed_tab.is_some() {
                return Err(invalid_arg(
                    "--team and --tab cannot be used with --scope general.",
                ));
            }
            Ok(Some(json!({ "kind": "general" })))
        }
    }
}

fn build_boards_query(
    scope: Option<AppScopeArg>,
    team: Option<&str>,
    tab: Option<&str>,
) -> Result<String, CliError> {
    let trimmed_team = team.map(str::trim).filter(|s| !s.is_empty());
    let trimmed_tab = tab.map(str::trim).filter(|s| !s.is_empty());
    if matches!(scope, Some(AppScopeArg::General))
        && (trimmed_team.is_some() || trimmed_tab.is_some())
    {
        return Err(invalid_arg(
            "--team and --tab cannot be used with --scope general.",
        ));
    }
    if matches!(scope, Some(AppScopeArg::Tab)) && trimmed_team.is_some() {
        return Err(invalid_arg("--team cannot be used with --scope tab."));
    }
    if matches!(scope, Some(AppScopeArg::Team)) && trimmed_tab.is_some() {
        return Err(invalid_arg("--tab cannot be used with --scope team."));
    }
    let mut params = Vec::new();
    if let Some(s) = scope {
        params.push(format!("scope={}", s.as_str()));
    }
    if let Some(id) = trimmed_team {
        params.push(format!("team_id={}", urlencoding::encode(id)));
    }
    if let Some(id) = trimmed_tab {
        params.push(format!("tab_id={}", urlencoding::encode(id)));
    }
    if params.is_empty() {
        Ok("/api/canvas/boards".to_string())
    } else {
        Ok(format!("/api/canvas/boards?{}", params.join("&")))
    }
}

pub(crate) fn format_canvas_http_error(
    status: u16,
    body: &str,
    board_id: Option<&str>,
    expected_revision: Option<u64>,
) -> CliError {
    let trimmed = body.trim();
    let parsed = serde_json::from_str::<Value>(trimmed)
        .ok()
        .filter(Value::is_object);
    let mut data = parsed.clone().unwrap_or_else(|| {
        if trimmed.is_empty() {
            json!({})
        } else {
            json!({ "body": trimmed })
        }
    });
    data["http_status"] = json!(status);

    let code = parsed
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(Value::as_str);
    let daemon_msg = parsed
        .as_ref()
        .and_then(|v| v.get("message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let message = match status {
        409 if code == Some("revision_conflict") => {
            let current = parsed
                .as_ref()
                .and_then(|v| v.get("current_revision"))
                .and_then(Value::as_u64);
            let board_label = board_id
                .map(|id| format!("Board '{id}'"))
                .unwrap_or_else(|| "Board".to_string());
            if let Some(rev) = current {
                if let Some(id) = board_id {
                    data["hint"] = json!(format!(
                        "run `domios canvas list {id}` and retry with `--revision {rev}`"
                    ));
                }
                match expected_revision {
                    Some(expected) => format!(
                        "{board_label} is at revision {rev}, not {expected}; re-read and retry against revision {rev}."
                    ),
                    None => format!(
                        "{board_label} changed during update (current revision is {rev}); re-read and retry."
                    ),
                }
            } else {
                one_sentence(daemon_msg.unwrap_or("Board revision conflict; re-read and retry."))
            }
        }
        409 => one_sentence(daemon_msg.unwrap_or("Canvas conflict: the resource already exists.")),
        403 if code == Some("region_owned_by_another_tab") => {
            if let Some(msg) = daemon_msg {
                one_sentence(msg)
            } else {
                let owner = parsed
                    .as_ref()
                    .and_then(|v| v.get("owner_label"))
                    .and_then(Value::as_str)
                    .unwrap_or("another tab");
                format!("Cannot modify a canvas region or item owned by {owner}.")
            }
        }
        403 => one_sentence(daemon_msg.unwrap_or("Access denied for this canvas board or scope.")),
        404 => {
            let fallback = match board_id {
                Some(id) => format!("Canvas board '{id}' not found."),
                None => "Canvas resource not found.".to_string(),
            };
            one_sentence(daemon_msg.unwrap_or(&fallback))
        }
        400 | 422 => {
            one_sentence(daemon_msg.unwrap_or("Invalid canvas request; check arguments and retry."))
        }
        _ => one_sentence(
            daemon_msg.unwrap_or(&format!("Canvas request failed with HTTP {status}.")),
        ),
    };

    CliError {
        message,
        code: None,
        data: Some(data),
    }
}

fn parse_json_response(
    resp: CanvasHttpResponse,
    board_id: Option<&str>,
    expected_revision: Option<u64>,
) -> Result<Value, CliError> {
    if !(200..300).contains(&resp.status) {
        return Err(format_canvas_http_error(
            resp.status,
            &resp.body,
            board_id,
            expected_revision,
        ));
    }
    if resp.body.trim().is_empty() {
        return Ok(json!({ "ok": true }));
    }
    serde_json::from_str::<Value>(&resp.body)
        .map_err(|err| CliError::new(one_sentence(&format!("Invalid JSON response: {err}"))))
}

fn fetch_board(api: &dyn CanvasApiTransport, board_id: &str) -> Result<Value, CliError> {
    let path = format!("/api/canvas/boards/{}", urlencoding::encode(board_id));
    let resp = api.send("GET", &path, None).map_err(transport_err)?;
    parse_json_response(resp, Some(board_id), None)
}

fn resolve_expected_revision(
    api: &dyn CanvasApiTransport,
    board_id: &str,
    explicit: Option<u64>,
) -> Result<u64, CliError> {
    if let Some(rev) = explicit {
        return Ok(rev);
    }
    let env = fetch_board(api, board_id)?;
    env.get("revision")
        .and_then(Value::as_u64)
        .ok_or_else(|| CliError::new("Board response is missing its current revision."))
}

fn launch_and_focus_canvas(
    api: &dyn CanvasApiTransport,
    board_id: Option<&str>,
    scope: Option<Value>,
    board_revision: Option<u64>,
) -> Result<Value, CliError> {
    let mut launch_body = json!({ "slug": "canvas" });
    if let Some(sc) = scope.as_ref() {
        launch_body["scope"] = sc.clone();
    }
    let launch_resp = api
        .send("POST", "/api/apps/launch", Some(&launch_body))
        .map_err(transport_err)?;

    let (app_id, final_scope, serve_url, reused) = if (200..300).contains(&launch_resp.status) {
        let parsed = parse_json_response(launch_resp, board_id, None)?;
        let app_id = str_field(&parsed, "app_id")
            .ok_or_else(|| CliError::new("Canvas launch response did not include an app_id."))?
            .to_string();
        let resolved_scope = parsed.get("scope").cloned().or(scope);
        let serve_url = str_field(&parsed, "serve_url").map(str::to_owned);
        (app_id, resolved_scope, serve_url, false)
    } else if launch_resp.status == 409 {
        let parsed = serde_json::from_str::<Value>(launch_resp.body.trim()).ok();
        let already_running = parsed
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(Value::as_str)
            == Some("app_already_running");
        let existing_app_id = parsed
            .as_ref()
            .and_then(|v| str_field(v, "app_id"))
            .map(str::to_owned);
        if already_running {
            if let Some(app_id) = existing_app_id {
                (app_id, scope, None, true)
            } else {
                return Err(format_canvas_http_error(
                    launch_resp.status,
                    &launch_resp.body,
                    board_id,
                    None,
                ));
            }
        } else {
            return Err(format_canvas_http_error(
                launch_resp.status,
                &launch_resp.body,
                board_id,
                None,
            ));
        }
    } else {
        return Err(format_canvas_http_error(
            launch_resp.status,
            &launch_resp.body,
            board_id,
            None,
        ));
    };

    if let Some(id) = board_id {
        let post_path = format!("/api/apps/{}/post", urlencoding::encode(&app_id));
        let post_body = json!({
            "handle": "board",
            "payload": { "board_id": id }
        });
        let post_resp = api
            .send("POST", &post_path, Some(&post_body))
            .map_err(transport_err)?;
        parse_json_response(post_resp, Some(id), None)?;
    }

    let mut out = json!({
        "app_id": app_id,
        "reused": reused,
    });
    if let Some(id) = board_id {
        out["board_id"] = json!(id);
    }
    if let Some(sc) = final_scope {
        out["scope"] = sc;
    }
    if let Some(rev) = board_revision {
        out["revision"] = json!(rev);
    }
    if let Some(url) = serve_url {
        out["serve_url"] = json!(url);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn build_add_item_payload(
    kind: CanvasItemKindArg,
    id: Option<&str>,
    title: Option<&str>,
    src: Option<&str>,
    html: Option<&str>,
    markdown: Option<&str>,
    before: Option<&str>,
    after: Option<&str>,
    poster: Option<&str>,
    clip: Option<&str>,
    label: Option<&str>,
    meta: Option<&str>,
    x: Option<f64>,
    y: Option<f64>,
    w: Option<f64>,
    h: Option<f64>,
) -> Result<Value, CliError> {
    if x.is_some() != y.is_some() {
        return Err(invalid_arg("--x and --y must be provided together."));
    }
    let mut item = Map::new();
    item.insert("kind".into(), json!(kind.as_str()));
    if let Some(raw_id) = id {
        let trimmed = raw_id.trim();
        if trimmed.is_empty() {
            return Err(invalid_arg("--id must not be blank."));
        }
        item.insert("id".into(), json!(trimmed));
    }
    if let Some(t) = title {
        item.insert("title".into(), json!(t));
    }

    let is_media = matches!(
        kind,
        CanvasItemKindArg::Audio | CanvasItemKindArg::Video | CanvasItemKindArg::Model3d
    );
    let is_compare = matches!(kind, CanvasItemKindArg::Compare);

    if poster.is_some() && !is_media {
        return Err(invalid_arg(
            "--poster is only supported for audio, video, or model3d items.",
        ));
    }
    if clip.is_some() && !is_media {
        return Err(invalid_arg(
            "--clip is only supported for audio, video, or model3d items.",
        ));
    }
    if (label.is_some() || meta.is_some()) && !is_media && !is_compare {
        return Err(invalid_arg(
            "--label and --meta are only supported for audio, video, model3d, or compare items.",
        ));
    }

    match kind {
        CanvasItemKindArg::Note => {
            let body = markdown
                .ok_or_else(|| invalid_arg("--markdown is required when adding a note item."))?;
            item.insert("markdown".into(), json!(body));
        }
        CanvasItemKindArg::Html => {
            let body =
                html.ok_or_else(|| invalid_arg("--html is required when adding an html item."))?;
            item.insert("html".into(), json!(body));
        }
        CanvasItemKindArg::Image
        | CanvasItemKindArg::Page
        | CanvasItemKindArg::Document
        | CanvasItemKindArg::Audio
        | CanvasItemKindArg::Video
        | CanvasItemKindArg::Model3d => {
            let path = src.ok_or_else(|| {
                invalid_arg(format!(
                    "--src is required when adding a {} item.",
                    kind.as_str()
                ))
            })?;
            if !is_absolute_path(path) {
                return Err(invalid_arg("--src must be an absolute file path."));
            }
            item.insert("src".into(), json!(path));
        }
        CanvasItemKindArg::Compare => {
            let before_path = before.ok_or_else(|| {
                invalid_arg("--before and --after are required when adding a compare item.")
            })?;
            let after_path = after.ok_or_else(|| {
                invalid_arg("--before and --after are required when adding a compare item.")
            })?;
            if !is_absolute_path(before_path) || !is_absolute_path(after_path) {
                return Err(invalid_arg(
                    "--before and --after must be absolute file paths.",
                ));
            }
            item.insert("before".into(), json!(before_path));
            item.insert("after".into(), json!(after_path));
        }
    }

    if let Some(p) = poster {
        if !is_absolute_path(p) {
            return Err(invalid_arg("--poster must be an absolute file path."));
        }
        item.insert("poster".into(), json!(p));
    }
    if let Some(c) = clip {
        item.insert("clip".into(), json!(c));
    }
    if let Some(l) = label {
        item.insert("label".into(), json!(l));
    }
    if let Some(m) = meta {
        item.insert("meta".into(), json!(m));
    }
    if let (Some(xv), Some(yv)) = (x, y) {
        item.insert("x".into(), json!(xv));
        item.insert("y".into(), json!(yv));
    }
    if let Some(wv) = w {
        item.insert("w".into(), json!(wv));
    }
    if let Some(hv) = h {
        item.insert("h".into(), json!(hv));
    }

    Ok(Value::Object(item))
}

fn validate_export_out(raw: &str) -> Result<&str, CliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_arg("Output path --out must not be blank."));
    }
    if !is_absolute_path(trimmed) {
        return Err(invalid_arg(
            "Output path --out must be an absolute path ending in '.canvas.json'.",
        ));
    }
    if !trimmed.ends_with(".canvas.json") {
        return Err(invalid_arg(
            "Output path --out must end with '.canvas.json'.",
        ));
    }
    let file_name = Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let stem = file_name.strip_suffix(".canvas.json").unwrap_or("");
    if stem.is_empty() || is_windows_reserved_stem(stem) {
        return Err(invalid_arg(
            "Output path --out must use a valid non-reserved filename before '.canvas.json'.",
        ));
    }
    Ok(trimmed)
}

fn apply_single_board_op(
    api: &dyn CanvasApiTransport,
    board_id: &str,
    explicit_revision: Option<u64>,
    op: Value,
) -> Result<Value, CliError> {
    let expected = resolve_expected_revision(api, board_id, explicit_revision)?;
    let path = format!("/api/canvas/boards/{}/ops", urlencoding::encode(board_id));
    let body = json!({
        "expected_revision": expected,
        "ops": [op],
    });
    let resp = api
        .send("POST", &path, Some(&body))
        .map_err(transport_err)?;
    parse_json_response(resp, Some(board_id), explicit_revision)
}

pub(crate) fn execute_board_action(
    api: &dyn CanvasApiTransport,
    action: &CanvasAction,
) -> Result<Value, CliError> {
    match action {
        CanvasAction::Focus { .. } | CanvasAction::Filter { .. } => {
            unreachable!("focus/filter are handled by cmd::task")
        }
        CanvasAction::Create {
            title,
            scope,
            team,
            tab,
            open,
        } => {
            let scope_json = build_scope_json(*scope, team.as_deref(), tab.as_deref())?;
            let mut body = json!({});
            if let Some(t) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["title"] = json!(t);
            }
            if let Some(sc) = scope_json {
                body["scope"] = sc;
            }
            let resp = api
                .send("POST", "/api/canvas/boards", Some(&body))
                .map_err(transport_err)?;
            let mut created = parse_json_response(resp, None, None)?;
            if *open {
                let board_id = str_field(&created, "id")
                    .ok_or_else(|| CliError::new("Created board response did not include an id."))?
                    .to_string();
                let created_scope = created.get("scope").cloned();
                let rev = created.get("revision").and_then(Value::as_u64);
                let launched = launch_and_focus_canvas(api, Some(&board_id), created_scope, rev)?;
                if let Some(app_id) = str_field(&launched, "app_id") {
                    created["app_id"] = json!(app_id);
                }
                created["opened"] = json!(true);
            }
            Ok(created)
        }
        CanvasAction::Open {
            board_id,
            scope,
            team,
            tab,
        } => {
            let scope_override = build_scope_json(*scope, team.as_deref(), tab.as_deref())?;
            let (target_scope, rev) = if let Some(id) = board_id.as_deref() {
                let env = fetch_board(api, id)?;
                let board_scope = env.get("scope").cloned();
                let rev = env.get("revision").and_then(Value::as_u64);
                (scope_override.or(board_scope), rev)
            } else {
                (scope_override, None)
            };
            launch_and_focus_canvas(api, board_id.as_deref(), target_scope, rev)
        }
        CanvasAction::Boards { scope, team, tab } => {
            let path = build_boards_query(*scope, team.as_deref(), tab.as_deref())?;
            let resp = api.send("GET", &path, None).map_err(transport_err)?;
            parse_json_response(resp, None, None)
        }
        CanvasAction::Region {
            board_id,
            name,
            x,
            y,
            w,
            h,
            revision,
        } => {
            if x.is_some() != y.is_some() {
                return Err(invalid_arg("--x and --y must be provided together."));
            }
            let mut body = Map::new();
            if let Some(n) = name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body.insert("name".into(), json!(n));
            }
            if let (Some(xv), Some(yv)) = (x, y) {
                body.insert("x".into(), json!(xv));
                body.insert("y".into(), json!(yv));
            }
            if let Some(wv) = w {
                body.insert("w".into(), json!(wv));
            }
            if let Some(hv) = h {
                body.insert("h".into(), json!(hv));
            }
            if let Some(rev) = revision {
                body.insert("expected_revision".into(), json!(rev));
            }
            let path = format!(
                "/api/canvas/boards/{}/regions/claim",
                urlencoding::encode(board_id)
            );
            let payload = Value::Object(body);
            let resp = api
                .send("POST", &path, Some(&payload))
                .map_err(transport_err)?;
            parse_json_response(resp, Some(board_id), *revision)
        }
        CanvasAction::Add {
            board_id,
            kind,
            id,
            title,
            region,
            src,
            html,
            markdown,
            before,
            after,
            poster,
            clip,
            label,
            meta,
            x,
            y,
            w,
            h,
            revision,
        } => {
            let item = build_add_item_payload(
                *kind,
                id.as_deref(),
                title.as_deref(),
                src.as_deref(),
                html.as_deref(),
                markdown.as_deref(),
                before.as_deref(),
                after.as_deref(),
                poster.as_deref(),
                clip.as_deref(),
                label.as_deref(),
                meta.as_deref(),
                *x,
                *y,
                *w,
                *h,
            )?;
            let mut op = json!({
                "op": "add_item",
                "item": item,
            });
            if let Some(reg) = region.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                op["region"] = json!(reg);
            }
            apply_single_board_op(api, board_id, *revision, op)
        }
        CanvasAction::Move {
            board_id,
            item_id,
            x,
            y,
            w,
            h,
            revision,
        } => {
            let mut op = json!({
                "op": "move_item",
                "id": item_id,
                "x": x,
                "y": y,
            });
            if let Some(wv) = w {
                op["w"] = json!(wv);
            }
            if let Some(hv) = h {
                op["h"] = json!(hv);
            }
            apply_single_board_op(api, board_id, *revision, op)
        }
        CanvasAction::Update {
            board_id,
            item_id,
            title,
            markdown,
            html,
            src,
            revision,
        } => {
            if title.is_none() && markdown.is_none() && html.is_none() && src.is_none() {
                return Err(invalid_arg(
                    "Specify at least one of --title, --markdown, --html, or --src.",
                ));
            }
            if let Some(path) = src.as_deref() {
                if !is_absolute_path(path) {
                    return Err(invalid_arg("--src must be an absolute file path."));
                }
            }
            let mut op = json!({
                "op": "update_item",
                "id": item_id,
            });
            if let Some(t) = title {
                op["title"] = json!(t);
            }
            if let Some(md) = markdown {
                op["markdown"] = json!(md);
            }
            if let Some(markup) = html {
                op["html"] = json!(markup);
            }
            if let Some(path) = src {
                op["src"] = json!(path);
            }
            apply_single_board_op(api, board_id, *revision, op)
        }
        CanvasAction::Remove {
            board_id,
            item_id,
            revision,
        } => {
            let op = json!({
                "op": "remove_item",
                "id": item_id,
            });
            apply_single_board_op(api, board_id, *revision, op)
        }
        CanvasAction::List { board_id, region } => {
            let mut env = fetch_board(api, board_id)?;
            if let Some(reg) = region.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if let Some(items) = env
                    .get_mut("board")
                    .and_then(|b| b.get_mut("items"))
                    .and_then(Value::as_array_mut)
                {
                    items.retain(|item| str_field(item, "region") == Some(reg));
                }
                env["region_filter"] = json!(reg);
            }
            Ok(env)
        }
        CanvasAction::Export { board_id, out } => {
            let dest = validate_export_out(out)?;
            let path = format!(
                "/api/canvas/boards/{}/export",
                urlencoding::encode(board_id)
            );
            let resp = api.send("GET", &path, None).map_err(transport_err)?;
            if !(200..300).contains(&resp.status) {
                return Err(format_canvas_http_error(
                    resp.status,
                    &resp.body,
                    Some(board_id),
                    None,
                ));
            }
            let dest_path = Path::new(dest);
            if let Some(parent) = dest_path.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent).map_err(|err| {
                        CliError::new(one_sentence(&format!(
                            "Could not create export directory '{}': {err}",
                            parent.display()
                        )))
                    })?;
                }
            }
            fs::write(dest_path, resp.body.as_bytes()).map_err(|err| {
                CliError::new(one_sentence(&format!(
                    "Could not write exported board to '{dest}': {err}"
                )))
            })?;
            let revision = serde_json::from_str::<Value>(&resp.body)
                .ok()
                .and_then(|v| v.get("revision").and_then(Value::as_u64));
            let mut result = json!({
                "board_id": board_id,
                "out": dest,
                "bytes": resp.body.len(),
            });
            if let Some(rev) = revision {
                result["revision"] = json!(rev);
            }
            Ok(result)
        }
    }
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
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

fn item_author(item: &Value) -> &str {
    item.get("author")
        .and_then(|a| str_field(a, "label").or_else(|| str_field(a, "tab_id")))
        .unwrap_or("-")
}

fn find_item<'a>(envelope: &'a Value, item_id: Option<&str>) -> Option<&'a Value> {
    let items = envelope
        .get("board")
        .and_then(|b| b.get("items"))
        .and_then(Value::as_array)?;
    match item_id {
        Some(target) => items
            .iter()
            .find(|item| str_field(item, "id") == Some(target)),
        None => items.last(),
    }
}

fn format_item_mutation_summary(
    verb: &str,
    envelope: &Value,
    target_id: Option<&str>,
) -> Vec<String> {
    let board_id = str_field(envelope, "id").unwrap_or("-");
    let revision = envelope
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if let Some(item) = find_item(envelope, target_id) {
        let item_id = str_field(item, "id").or(target_id).unwrap_or("-");
        let kind = str_field(item, "kind").unwrap_or("-");
        let region = str_field(item, "region").unwrap_or("-");
        let author = item_author(item);
        vec![format!(
            "{verb}  board_id: {board_id}  revision: {revision}  item_id: {item_id}  kind: {kind}  region: {region}  author: {author}"
        )]
    } else {
        let item_id = target_id.unwrap_or("-");
        vec![format!(
            "{verb}  board_id: {board_id}  revision: {revision}  item_id: {item_id}"
        )]
    }
}

pub(crate) fn render_human(action: &CanvasAction, value: &Value) -> Vec<String> {
    match action {
        CanvasAction::Focus { .. } | CanvasAction::Filter { .. } => Vec::new(),
        CanvasAction::Create { .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let scope = format_scope(value.get("scope"));
            let title = value
                .get("board")
                .and_then(|b| str_field(b, "title"))
                .unwrap_or("(untitled)");
            let mut lines = vec![format!(
                "board_id: {board_id}  revision: {revision}  scope: {scope}  title: {title}"
            )];
            if let Some(app_id) = str_field(value, "app_id") {
                lines.push(format!("app_id: {app_id} (opened)"));
            }
            lines
        }
        CanvasAction::Open { .. } => {
            let app_id = str_field(value, "app_id").unwrap_or("-");
            let scope = format_scope(value.get("scope"));
            let mut parts = vec![format!("app_id: {app_id}"), format!("scope: {scope}")];
            if let Some(board_id) = str_field(value, "board_id") {
                parts.push(format!("board_id: {board_id}"));
            }
            if let Some(rev) = value.get("revision").and_then(Value::as_u64) {
                parts.push(format!("revision: {rev}"));
            }
            if value.get("reused").and_then(Value::as_bool) == Some(true) {
                parts.push("status: focused existing app".to_string());
            }
            vec![parts.join("  ")]
        }
        CanvasAction::Boards { .. } => {
            let Some(boards) = value.get("boards").and_then(Value::as_array) else {
                return vec!["(no canvas boards)".to_string()];
            };
            if boards.is_empty() {
                return vec!["(no canvas boards)".to_string()];
            }
            let mut lines = vec!["BOARD_ID\tSCOPE\tREV\tITEMS\tREGIONS\tTITLE".to_string()];
            for board in boards {
                let id = str_field(board, "id").unwrap_or("-");
                let scope = format_scope(board.get("scope"));
                let rev = board.get("revision").and_then(Value::as_u64).unwrap_or(0);
                let items = board.get("item_count").and_then(Value::as_u64).unwrap_or(0);
                let regions = board
                    .get("region_count")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let title = str_field(board, "title").unwrap_or(id);
                lines.push(format!(
                    "{id}\t{scope}\tr{rev}\t{items}\t{regions}\t{title}"
                ));
            }
            lines
        }
        CanvasAction::Region { .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let region = value.get("region");
            let region_id = region.and_then(|r| str_field(r, "id")).unwrap_or("-");
            let name = region.and_then(|r| str_field(r, "name")).unwrap_or("-");
            let author = region
                .and_then(|r| str_field(r, "owner_label").or_else(|| str_field(r, "owner_tab_id")))
                .unwrap_or("-");
            let x = region
                .and_then(|r| r.get("x"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let y = region
                .and_then(|r| r.get("y"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let w = region
                .and_then(|r| r.get("w"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let h = region
                .and_then(|r| r.get("h"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            vec![format!(
                "board_id: {board_id}  revision: {revision}  region: {region_id} ({name})  bounds: {x:.0},{y:.0} {w:.0}x{h:.0}  author: {author}"
            )]
        }
        CanvasAction::Add { id, .. } => format_item_mutation_summary("added", value, id.as_deref()),
        CanvasAction::Move { item_id, .. } => {
            format_item_mutation_summary("moved", value, Some(item_id.as_str()))
        }
        CanvasAction::Update { item_id, .. } => {
            format_item_mutation_summary("updated", value, Some(item_id.as_str()))
        }
        CanvasAction::Remove { item_id, .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            vec![format!(
                "removed  board_id: {board_id}  revision: {revision}  item_id: {item_id}"
            )]
        }
        CanvasAction::List { .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let scope = format_scope(value.get("scope"));
            let board = value.get("board");
            let title = board
                .and_then(|b| str_field(b, "title"))
                .unwrap_or("(untitled)");
            let mut header = format!(
                "board_id: {board_id}  revision: {revision}  scope: {scope}  title: {title}"
            );
            if let Some(filter) = str_field(value, "region_filter") {
                header.push_str(&format!("  region: {filter}"));
            }
            let mut lines = vec![header];
            if let Some(regions) = board
                .and_then(|b| b.get("regions"))
                .and_then(Value::as_array)
                .filter(|r| !r.is_empty())
            {
                let rendered = regions
                    .iter()
                    .map(|reg| {
                        let rid = str_field(reg, "id").unwrap_or("-");
                        let rname = str_field(reg, "name").unwrap_or(rid);
                        let owner = str_field(reg, "owner_label")
                            .or_else(|| str_field(reg, "owner_tab_id"))
                            .unwrap_or("Owner");
                        format!("{rid} ({rname}, {owner})")
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                lines.push(format!("regions: {rendered}"));
            }
            let items = board
                .and_then(|b| b.get("items"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if items.is_empty() {
                lines.push("(no items)".to_string());
                return lines;
            }
            lines.push("ITEM_ID\tKIND\tREGION\tAUTHOR\tTITLE".to_string());
            for item in &items {
                let item_id = str_field(item, "id").unwrap_or("-");
                let kind = str_field(item, "kind").unwrap_or("-");
                let region = str_field(item, "region").unwrap_or("-");
                let author = item_author(item);
                let label = str_field(item, "title")
                    .or_else(|| str_field(item, "label"))
                    .or_else(|| str_field(item, "src"))
                    .or_else(|| str_field(item, "markdown"))
                    .unwrap_or("-");
                let short_label: String = label
                    .lines()
                    .next()
                    .unwrap_or("-")
                    .chars()
                    .take(60)
                    .collect();
                lines.push(format!(
                    "{item_id}\t{kind}\t{region}\t{author}\t{short_label}"
                ));
            }
            lines
        }
        CanvasAction::Export { .. } => {
            let board_id = str_field(value, "board_id").unwrap_or("-");
            let out = str_field(value, "out").unwrap_or("-");
            let bytes = value.get("bytes").and_then(Value::as_u64).unwrap_or(0);
            match value.get("revision").and_then(Value::as_u64) {
                Some(rev) => vec![format!(
                    "exported  board_id: {board_id}  revision: {rev}  out: {out}  bytes: {bytes}"
                )],
                None => vec![format!(
                    "exported  board_id: {board_id}  out: {out}  bytes: {bytes}"
                )],
            }
        }
    }
}

#[cfg(test)]
mod tests;
