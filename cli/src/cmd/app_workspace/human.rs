use serde_json::Value;

use crate::args::app::{AppAction, AppRootAction};

use super::{domapp, format_controller, format_scope, guide, str_field};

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

fn forked_from_line(value: &Value) -> Option<String> {
    let forked = value.get("forked_from").filter(|v| v.is_object())?;
    let orig_slug = str_field(forked, "slug")?;
    let rev = forked.get("revision").and_then(Value::as_u64).unwrap_or(1);
    let moved = forked.get("upstream_updated").and_then(Value::as_bool) == Some(true);
    let note = if moved { " (upstream updated)" } else { "" };
    Some(format!("forked_from: {orig_slug}@r{rev}{note}"))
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

pub(super) fn instance_summary_lines(value: &Value) -> Vec<String> {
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
            let slug = str_field(value, "slug");
            if let (Some(_), Some(slug)) = (str_field(cli, "entry"), slug) {
                lines.push(format!(
                    "cli: domios app run {slug} (help: domios app run {slug} --help)"
                ));
            } else {
                match str_field(cli, "help") {
                    Some(help) => lines.push(format!("cli: {cmd} (help: {help})")),
                    None => lines.push(format!("cli: {cmd}")),
                }
            }
        }
    }
    if let Some(skill) = str_field(value, "skill") {
        lines.push(format!("skill: {skill}"));
    }
    lines.extend(forked_from_line(value));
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
    if let Some(place) = str_field(value, "user_location") {
        lines.push(format!("user_location: {place}"));
    }
    if let Some(next) = str_field(value, "next") {
        lines.push(format!("next: {next}"));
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
    if let Some(plugin) = str_field(value, "bundled_by_plugin") {
        lines.push(format!("bundled_by_plugin: {plugin}"));
        if let Some(slug) = str_field(value, "slug") {
            lines.push(format!("launch: domios app open {slug}"));
        }
    }
    lines
}

pub(super) fn list_lines(value: &Value) -> Vec<String> {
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

pub(super) fn human_lines(action: &AppAction, value: &Value) -> Vec<String> {
    match action {
        AppAction::Quit { .. } => unreachable!("app quit is handled pre-socket"),
        AppAction::List { .. } => list_lines(value),
        AppAction::Search { .. } => guide::search_lines(value),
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
                if let Some(opens) = inst.get("opens").and_then(Value::as_array) {
                    let opens: Vec<&str> = opens.iter().filter_map(Value::as_str).collect();
                    if !opens.is_empty() {
                        lines.push(format!("opens: {}", opens.join(", ")));
                    }
                }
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
                lines.extend(forked_from_line(saved));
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
            let line = if let Some(zone) = str_field(value, "zone") {
                format!("Focused {id} (docked in {zone})")
            } else if let Some(mode) = str_field(value, "mode") {
                format!("Focused {id} ({mode})")
            } else {
                format!("Focused {id}")
            };
            vec![line]
        }
        AppAction::Run { .. } => Vec::new(),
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
            Some(content) => {
                let mut lines = Vec::new();
                if let Some(run) = str_field(value, "run") {
                    lines.push(format!("CLI: `{run}`"));
                    lines.push(String::new());
                }
                lines.push(content.trim_end().to_string());
                lines
            }
            None => vec!["(no SKILL.md bundled)".to_string()],
        },
        AppAction::Embeds { slug } => {
            let resolved_slug = str_field(value, "slug").unwrap_or(slug);
            let title = str_field(value, "title").unwrap_or(resolved_slug);
            let Some(embeds) = value.get("embeds").and_then(Value::as_array) else {
                return vec![format!("App '{resolved_slug}' declares no chat embeds.")];
            };
            if embeds.is_empty() {
                return vec![format!("App '{resolved_slug}' declares no chat embeds.")];
            }
            let mut lines = vec![format!(
                "{title} ({resolved_slug}) — {} embed view(s):",
                embeds.len()
            )];
            for view in embeds {
                let id = str_field(view, "id").unwrap_or("?");
                let view_title = str_field(view, "title").unwrap_or(id);
                let route = str_field(view, "route").unwrap_or("/");
                let live = view.get("live").and_then(Value::as_bool).unwrap_or(false);
                let live_tag = if live { " [live]" } else { "" };
                let height_part = view
                    .get("height")
                    .and_then(Value::as_object)
                    .map(|h| {
                        let min = h.get("min").and_then(Value::as_u64).unwrap_or(80);
                        let max = h.get("max").and_then(Value::as_u64).unwrap_or(640);
                        let def = h.get("default").and_then(Value::as_u64);
                        match def {
                            Some(d) => format!(" height={d}px ({min}..={max})"),
                            None => format!(" height={min}..={max}px"),
                        }
                    })
                    .unwrap_or_default();
                lines.push(format!(
                    "  - {id} ({view_title}){live_tag}  route={route}{height_part}"
                ));
                if let Some(desc) = str_field(view, "description").filter(|s| !s.is_empty()) {
                    lines.push(format!("    {desc}"));
                }
                if let Some(params) = view.get("params").filter(|p| p.is_object()) {
                    lines.push(format!("    params schema: {params}"));
                }
                let required: serde_json::Map<String, Value> = view
                    .pointer("/params/required")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(|key| (key.to_string(), Value::String("…".into())))
                    .collect();
                lines.push(format!(
                    "    tag: <ds-app app=\"{resolved_slug}\" view=\"{id}\" params='{}' />",
                    Value::Object(required)
                ));
            }
            lines.push(
                "To show a view in chat, fill the params and put the tag alone in your reply."
                    .to_string(),
            );
            lines
        }
        AppAction::Delete { slug, .. } => vec![format!("Deleted {slug}")],
        AppAction::Source { .. } => {
            let origin = value
                .get("origin")
                .and_then(Value::as_str)
                .unwrap_or("released");
            let version = value
                .get("version")
                .and_then(Value::as_str)
                .map(|v| format!(" {v}"))
                .unwrap_or_default();
            vec![format!(
                "{origin}{version}: {}",
                value.get("source").unwrap_or(&Value::Null)
            )]
        }
        AppAction::Unfork { slug } => vec![format!("Unforked {slug}; the bundled app is back")],
        AppAction::Close { app_id } => {
            let id = str_field(value, "app_id").unwrap_or(app_id);
            vec![format!("Closed {id}")]
        }
        AppAction::Root { action } => match action {
            AppRootAction::Show => {
                let root = str_field(value, "root").unwrap_or("-");
                let is_default = value
                    .get("is_default")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let tag = if is_default { "default" } else { "custom" };
                let mut lines = vec![format!("root: {root} ({tag})")];
                if let Some(saved) = str_field(value, "saved_dir") {
                    lines.push(format!("saved_dir: {saved}"));
                }
                if let Some(data) = str_field(value, "data_dir") {
                    lines.push(format!("data_dir: {data}"));
                }
                if let Some(runtime) = str_field(value, "runtime_dir") {
                    lines.push(format!("runtime_dir: {runtime}"));
                }
                if let Some(prev) = str_field(value, "previous_root") {
                    lines.push(format!(
                        "previous_root: {prev} (kept until deleted in Settings)"
                    ));
                }
                lines.extend(origin_port_lines(value.get("origin_port")));
                lines
            }
            AppRootAction::Set { .. } => {
                let root = str_field(value, "root").unwrap_or("-");
                let changed = value
                    .get("changed")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if !changed {
                    return vec![format!("Apps folder is already {root}")];
                }
                let files = value
                    .get("files_copied")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let bytes = value
                    .get("bytes_copied")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let restarted = value
                    .get("backends_restarted")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let mut lines = vec![
                    format!("Moved apps folder to {root}"),
                    format!("files_copied: {files} ({bytes} bytes, verified)"),
                ];
                if restarted > 0 {
                    lines.push(format!("backends_restarted: {restarted}"));
                }
                if let Some(failed) = value.get("backends_failed").and_then(Value::as_array) {
                    if !failed.is_empty() {
                        lines.push(format!("backends_failed: {}", failed.len()));
                    }
                }
                if let Some(prev) = str_field(value, "previous_root") {
                    lines.push(format!(
                        "old_folder_kept: {prev} (delete in Settings when ready)"
                    ));
                }
                lines
            }
        },
    }
}

/// `apps.origin_port` diagnostics: the port app origins use, and why it fell back if it did.
fn origin_port_lines(status: Option<&Value>) -> Vec<String> {
    let Some(status) = status else {
        return Vec::new();
    };
    let port = |key: &str| status.get(key).and_then(Value::as_u64);
    let preferred = port("preferred").map_or("ephemeral".to_string(), |p| p.to_string());
    let mut line = format!("origin_port: {preferred}");
    if let Some(active) = port("shared_port") {
        line.push_str(&format!(" (listening on {active})"));
    }
    let mut lines = vec![line];
    if let Some(strategy) = status.get("strategy").and_then(Value::as_str) {
        let stable = status
            .get("stable_across_restarts")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let note = if stable {
            "app origins and storage survive restarts"
        } else {
            "app origins and storage change on restart"
        };
        lines.push(format!("origin_strategy: {strategy} ({note})"));
    }
    if let Some(fallback) = status.get("fallback") {
        let wanted = fallback
            .get("preferred")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let reason = fallback
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("unavailable");
        lines.push(format!(
            "origin_port_warning: {wanted} unavailable ({reason}); apps run on an ephemeral port this run, so their storage starts fresh. Free the port or set apps.origin_port."
        ));
    }
    lines
}
