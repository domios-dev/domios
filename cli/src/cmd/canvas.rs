mod human;
mod layout;
pub(crate) mod view;
pub(crate) mod view_grid;
pub(crate) mod view_model;
mod view_render;

use std::fs;
use std::path::Path;

use serde_json::{json, Map, Value};

use crate::args::app::AppScopeArg;
use crate::args::canvas::{CanvasAction, CanvasItemKindArg};
use crate::client::SocketClient;
use crate::cmd::error_contract::ErrorCode;
use crate::cmd::print::CliError;
use crate::local_api::LocalApiClient;

pub(crate) use human::render_human;
use human::str_field;
pub(crate) use view::ViewRendered;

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

pub(crate) fn validate_view_action(action: &CanvasAction) -> Result<(), CliError> {
    view::options_from_action(action, None).map(|_| ())
}

pub(crate) fn render_view_envelope(
    action: &CanvasAction,
    envelope: &Value,
    viewer_tab_id: Option<String>,
) -> Result<ViewRendered, CliError> {
    let opts = view::options_from_action(action, viewer_tab_id)?;
    view::render_board_view(envelope, &opts)
}

pub(crate) fn execute_view_action(
    api: &dyn CanvasApiTransport,
    action: &CanvasAction,
    viewer_tab_id: Option<String>,
) -> Result<ViewRendered, CliError> {
    let opts = view::options_from_action(action, viewer_tab_id)?;
    let CanvasAction::View { board_id, .. } = action else {
        return Err(invalid_arg("Expected canvas view action."));
    };
    let env = fetch_board(api, board_id)?;
    view::render_board_view(&env, &opts)
}

pub fn handle(mut client: SocketClient, json: bool, action: CanvasAction, args: &[String]) {
    if matches!(
        action,
        CanvasAction::Focus { .. } | CanvasAction::Filter { .. }
    ) {
        crate::cmd::task::handle_canvas(&mut client, json, action);
        return;
    }
    let api = LocalApiClient::from_rpc(client);
    if matches!(action, CanvasAction::View { .. }) {
        let viewer_tab_id = crate::nonempty_env("CODETERM_TAB_ID");
        match execute_view_action(&api, &action, viewer_tab_id) {
            Ok(rendered) if json => crate::cmd::print::print_json(&rendered.json),
            Ok(rendered) => {
                for line in rendered.lines {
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
        return;
    }
    let result = if matches!(action, CanvasAction::Layout { .. }) {
        layout::execute_layout(&api, &action, args)
    } else {
        execute_board_action(&api, &action)
    };
    match result {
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
            let error = prepare_canvas_error(json, error);
            crate::cmd::print::fail_with(exit_code, &error);
        }
    }
}

fn prepare_canvas_error(json: bool, mut error: CliError) -> CliError {
    if !json {
        let ids = error
            .data
            .as_ref()
            .and_then(|data| data.get("item_ids"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|id| !id.is_empty())
            .collect::<Vec<_>>();
        if !ids.is_empty() {
            error
                .message
                .push_str(&format!(" (items: {})", ids.join(", ")));
        }
    }
    error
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

    let message = if let Some(positions) = parsed
        .as_ref()
        .and_then(|v| v.get("positions"))
        .and_then(Value::as_array)
        .filter(|p| !p.is_empty())
    {
        let locations = positions
            .iter()
            .map(|p| {
                format!(
                    "{}:{}:{}",
                    p["source"].as_str().unwrap_or("?"),
                    p["line"].as_u64().unwrap_or(0),
                    p["column"].as_u64().unwrap_or(0)
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        format!("{message} ({locations})")
    } else {
        message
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
    // The daemon reuses the Canvas instance running in this scope; open-link also navigates it.
    let mut body = json!({ "slug": "canvas" });
    if let Some(sc) = scope.as_ref() {
        body["scope"] = sc.clone();
    }
    let path = match board_id {
        Some(id) => {
            body["object"] = json!(id);
            "/api/apps/open-link"
        }
        None => "/api/apps/launch",
    };
    let resp = api.send("POST", path, Some(&body)).map_err(transport_err)?;
    let parsed = parse_json_response(resp, board_id, None)?;
    let instance = parsed.get("instance").unwrap_or(&parsed);
    let app_id = str_field(&parsed, "app_id")
        .ok_or_else(|| CliError::new("Canvas open response did not include an app_id."))?;
    let final_scope = instance.get("scope").cloned().or(scope);
    let serve_url = str_field(instance, "serve_url");

    let mut out = json!({ "app_id": app_id });
    if let Some(reused) = parsed.get("reused").and_then(Value::as_bool) {
        out["reused"] = json!(reused);
    }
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

fn set_baseline(target: &mut Value, baseline: Option<f64>, clear: bool) -> Result<(), CliError> {
    if let Some(value) = baseline {
        if !value.is_finite() {
            return Err(invalid_arg("--baseline must be a finite number."));
        }
        target["baseline"] = json!(value);
    } else if clear {
        target["baseline"] = Value::Null;
    }
    Ok(())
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
        CanvasAction::Layout { .. } => Err(invalid_arg(
            "Layout requires its original command-line arguments.",
        )),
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
        CanvasAction::Delete { board_id } => {
            let path = format!("/api/canvas/boards/{}", urlencoding::encode(board_id));
            let resp = api.send("DELETE", &path, None).map_err(transport_err)?;
            parse_json_response(resp, Some(board_id), None)
        }
        CanvasAction::Region {
            board_id,
            name,
            create,
            place: _,
            line: _,
            id,
            x,
            y,
            w,
            h,
            revision,
        } => {
            if create.is_some() {
                return layout::create_region(api, action);
            }
            if x.is_some() != y.is_some() {
                return Err(invalid_arg("--x and --y must be provided together."));
            }
            let mut body = Map::new();
            if let Some(region_id) = id {
                body.insert("id".into(), json!(region_id));
            }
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
            baseline,
            revision,
        } => {
            let mut item = build_add_item_payload(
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
            set_baseline(&mut item, *baseline, false)?;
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
            baseline,
            clear_baseline,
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
            set_baseline(&mut op, *baseline, *clear_baseline)?;
            apply_single_board_op(api, board_id, *revision, op)
        }
        CanvasAction::Update {
            board_id,
            item_id,
            title,
            markdown,
            html,
            src,
            baseline,
            clear_baseline,
            revision,
        } => {
            if title.is_none()
                && markdown.is_none()
                && html.is_none()
                && src.is_none()
                && baseline.is_none()
                && !*clear_baseline
            {
                return Err(invalid_arg(
                    "Specify at least one of --title, --markdown, --html, --src, --baseline, or --clear-baseline.",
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
            set_baseline(&mut op, *baseline, *clear_baseline)?;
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
        CanvasAction::View { .. } => {
            let rendered = execute_view_action(api, action, None)?;
            Ok(rendered.json)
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

#[cfg(test)]
mod tests;

#[cfg(test)]
mod view_tests;
