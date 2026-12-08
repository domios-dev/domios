//! Catalog search and the "where the user finds it" lines agents repeat to the user.

use serde_json::{json, Value};

use crate::args::app::AppAction;

use super::str_field;

const MAX_MATCHES: usize = 5;
const STORE_PATH: &str = "Store > Apps (titlebar gear menu > Apps)";
const BUILD_HINT: &str =
    "No saved app matches. Build one: `domios docs APP-AUTHORING` (quick path).";
const FILLER_WORDS: [&str; 12] = [
    "a", "an", "the", "app", "apps", "for", "to", "of", "my", "is", "there", "with",
];

/// Adds what the daemon payload cannot say: search ranking and the owner's UI location.
pub(super) fn annotate(action: &AppAction, mut value: Value) -> Value {
    match action {
        AppAction::Search { query } => search(&value, &query.join(" ")),
        AppAction::Open { .. } | AppAction::Launch { .. } | AppAction::Save { .. } => {
            let lines = location(&value);
            if let (Some(object), Some((place, next))) = (value.as_object_mut(), lines) {
                object.insert("user_location".to_string(), json!(place));
                if let Some(next) = next {
                    object.insert("next".to_string(), json!(next));
                }
            }
            value
        }
        _ => value,
    }
}

fn location(instance: &Value) -> Option<(String, Option<String>)> {
    let app_id = str_field(instance, "app_id")?;
    // Native surfaces are plugin tabs with their own chrome.
    if app_id.starts_with("surface:") {
        return None;
    }
    let scope = instance.get("scope")?;
    let running = match str_field(scope, "kind")? {
        "general" => "sidebar > General > Apps".to_string(),
        "team" => "sidebar, in the Team's apps section".to_string(),
        "tab" => match str_field(instance, "controller_tab_title") {
            Some(title) => format!("sidebar, under the tab \"{title}\""),
            None => "sidebar, under its tab".to_string(),
        },
        _ => return None,
    };
    let title = str_field(instance, "title").unwrap_or("App");
    let saved = instance.get("saved").and_then(Value::as_bool) == Some(true);
    if saved {
        Some((
            format!("\"{title}\": {running}; saved, so also in {STORE_PATH}. Tell the user this."),
            None,
        ))
    } else {
        Some((
            format!(
                "\"{title}\": {running}; not saved, so it is gone once closed. Tell the user this."
            ),
            Some(format!(
                "after writing the files, keep it: `domios app save {app_id} --slug <name>`"
            )),
        ))
    }
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty() && !FILLER_WORDS.contains(word))
        .map(|word| match word.strip_suffix('s') {
            Some(stem) if stem.len() > 2 => stem.to_string(),
            _ => word.to_string(),
        })
        .collect()
}

fn joined(app: &Value, key: &str) -> String {
    app.get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default()
}

fn score(app: &Value, query: &[String]) -> usize {
    let field = |key: &str| str_field(app, key).unwrap_or("").to_string();
    let weighted = [
        (4, words(&format!("{} {}", field("slug"), field("title")))),
        (
            3,
            words(&format!("{} {}", joined(app, "when"), joined(app, "opens"))),
        ),
        (2, words(&field("description"))),
    ];
    query
        .iter()
        .map(|term| {
            weighted
                .iter()
                .filter(|(_, text)| text.iter().any(|word| word.starts_with(term.as_str())))
                .map(|(weight, _)| *weight)
                .max()
                .unwrap_or(0)
        })
        .sum()
}

fn search(catalog: &Value, query: &str) -> Value {
    let terms = words(query);
    let mut ranked: Vec<(usize, bool, &Value)> = Vec::new();
    for app in catalog
        .get("saved")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let pts = score(app, &terms);
        if pts > 0 {
            ranked.push((pts, true, app));
        }
    }
    for app in catalog
        .get("available")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let pts = score(app, &terms);
        if pts > 0 {
            ranked.push((pts, false, app));
        }
    }
    ranked.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| str_field(a.2, "slug").cmp(&str_field(b.2, "slug")))
    });
    let mut has_uninstalled = false;
    let matches: Vec<Value> = ranked
        .into_iter()
        .take(MAX_MATCHES)
        .map(|(_, installed, app)| {
            let slug = str_field(app, "slug").unwrap_or("-");
            let title = str_field(app, "title").unwrap_or(slug);
            let description = str_field(app, "description").unwrap_or("");
            if installed {
                json!({
                    "slug": slug,
                    "title": title,
                    "description": description,
                    "installed": true,
                    "open": format!("domios app open {slug}"),
                    "user_location": STORE_PATH,
                })
            } else {
                has_uninstalled = true;
                let has_backend = app
                    .get("has_backend")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let sensitive_permissions: Vec<String> = app
                    .get("sensitive_permissions")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let requires_consent = has_backend || !sensitive_permissions.is_empty();
                let default_install = if requires_consent {
                    format!("domios app install {slug} --yes")
                } else {
                    format!("domios app install {slug}")
                };
                let install = str_field(app, "install").unwrap_or(&default_install);
                let compatible = app
                    .get("compatible")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let mut entry = json!({
                    "slug": slug,
                    "title": title,
                    "description": description,
                    "installed": false,
                    "channel": str_field(app, "channel").unwrap_or("codeterm-plugins"),
                    "plugin_id": str_field(app, "plugin_id").unwrap_or(slug),
                    "has_backend": has_backend,
                    "compatible": compatible,
                    "install": install,
                    "user_location": STORE_PATH,
                });
                if !sensitive_permissions.is_empty() {
                    entry["sensitive_permissions"] = json!(sensitive_permissions);
                }
                if let Some(reason) = str_field(app, "blocked_reason") {
                    entry["blocked_reason"] = json!(reason);
                }
                entry
            }
        })
        .collect();
    let channel_status = catalog
        .get("channel_status")
        .filter(|status| status.is_object() && str_field(status, "state") != Some("ready"))
        .cloned();
    let hint = if matches.is_empty() {
        BUILD_HINT.to_string()
    } else if has_uninstalled {
        format!(
            "Offer an existing or official app before building. Uninstalled official apps install in one step from the CLI or {STORE_PATH}."
        )
    } else {
        format!("Offer an existing app before building. The user finds saved apps in {STORE_PATH}.")
    };
    let mut result = json!({ "query": query, "matches": matches, "hint": hint });
    if let Some(status) = channel_status {
        result["channel_status"] = status;
    }
    result
}

pub(super) fn search_lines(value: &Value) -> Vec<String> {
    let mut lines: Vec<String> = value
        .get("matches")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|app| {
            let slug = str_field(app, "slug").unwrap_or("-");
            let title = str_field(app, "title").unwrap_or("-");
            let description = str_field(app, "description").unwrap_or("");
            if app.get("installed").and_then(Value::as_bool) == Some(false) {
                let compatible = app
                    .get("compatible")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if !compatible {
                    let reason = str_field(app, "blocked_reason").unwrap_or("incompatible");
                    format!("{slug}  {title} — {description}  [not installed; {reason}]")
                } else {
                    let has_backend = app
                        .get("has_backend")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let has_sensitive_permissions = app
                        .get("sensitive_permissions")
                        .and_then(Value::as_array)
                        .is_some_and(|items| !items.is_empty());
                    let consent = if has_backend {
                        ", backend requires owner consent"
                    } else if has_sensitive_permissions {
                        ", requires owner consent"
                    } else {
                        ""
                    };
                    let install = str_field(app, "install").unwrap_or("-");
                    format!(
                        "{slug}  {title} — {description}  [not installed{consent}; install: `{install}`]"
                    )
                }
            } else {
                format!(
                    "{slug}  {title} — {description}  [open: `{}`]",
                    str_field(app, "open").unwrap_or("-"),
                )
            }
        })
        .collect();
    if let Some(status) = value.get("channel_status").filter(|v| v.is_object()) {
        if let Some(message) = str_field(status, "message") {
            lines.push(format!("channel: {message}"));
        }
    }
    lines.extend(str_field(value, "hint").map(str::to_string));
    lines
}

#[cfg(test)]
mod tests;
