use super::absolute;
use serde_json::{Map, Value};
use std::collections::HashSet;

pub const BODY_LIMIT: usize = 200_000;
pub const ITEM_LIMIT: usize = 64;
pub const FILE_LIMIT: usize = 32;
pub const REGION_LIMIT: usize = 32;
pub const VIEW_LIMIT: usize = 16;
const POSITION_LIMIT: f64 = 1_000_000.0;
const SIZE_LIMIT: f64 = 100_000.0;
const VIEW_NAME_BYTES: usize = 80;
const REGION_NAME_BYTES: usize = 80;
const AUTHOR_LABEL_BYTES: usize = 128;
const COLOR_BYTES: usize = 64;
const FRAME_FIELDS: &[&str] = &[
    "id", "kind", "x", "y", "w", "h", "title", "region", "author",
];
const MEDIA_OPTIONAL_FIELDS: &[&str] = &["label", "meta", "clip", "pick", "caption"];

pub const DS_CANVAS_ITEM_KINDS: &[&str] = &[
    "image", "html", "page", "document", "note", "audio", "video", "model3d", "compare",
];

/// The header that opens every v2 canvas file. Legacy v1 files are refused with no compat shim.
pub const CANVAS_FILE_FORMAT: &str = "domios.canvas/2";

/// Calm user-facing refusal text for legacy v1, unknown-version, or malformed boards.
pub const CANVAS_OLD_FORMAT_MESSAGE: &str = "This board uses an old format and cannot be shown.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanvasFormatError {
    OldFormat,
    Malformed(String),
    Invalid(String),
}

fn content_field(kind: &str) -> Option<&'static str> {
    match kind {
        "image" | "page" | "document" => Some("src"),
        "html" => Some("html"),
        "note" => Some("markdown"),
        _ => None,
    }
}

fn valid_media_metadata(record: &Map<String, Value>) -> bool {
    ["label", "meta", "clip", "caption"]
        .iter()
        .all(|field| record.get(*field).is_none_or(Value::is_string))
        && record
            .get("pick")
            .is_none_or(|value| value.is_string() || value.is_boolean())
}

fn only(record: &Map<String, Value>, allowed: &[&str]) -> bool {
    record.keys().all(|key| allowed.contains(&key.as_str()))
}

fn number(value: Option<&Value>, valid: impl Fn(f64) -> bool) -> bool {
    value.is_some_and(|value| value.as_f64().is_some_and(|n| n.is_finite() && valid(n)))
}

fn position(value: Option<&Value>) -> bool {
    number(value, |n| n.abs() <= POSITION_LIMIT)
}

fn extent(value: Option<&Value>) -> bool {
    number(value, |n| n > 0.0 && n <= SIZE_LIMIT)
}

fn valid_identifier(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn item_id(value: Option<&Value>, index: usize) -> Option<String> {
    match value {
        None => Some(format!("item-{}", index + 1)),
        Some(Value::String(id)) if valid_identifier(id) => Some(id.clone()),
        Some(_) => None,
    }
}

fn valid_author(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    if !only(record, &["tab_id", "label"]) {
        return false;
    }
    let Some(label) = record.get("label").and_then(Value::as_str) else {
        return false;
    };
    if label.trim().is_empty() || label.len() > AUTHOR_LABEL_BYTES {
        return false;
    }
    record.get("tab_id").is_none_or(|tab_id| {
        tab_id
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.len() <= AUTHOR_LABEL_BYTES)
    })
}

fn exact(value: f64) -> bool {
    value.is_finite() && (value * 1024.0).fract() == 0.0
}

fn valid_layout(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    if !only(
        record,
        &[
            "sources",
            "frame",
            "default_gap",
            "distribute_equal",
            "overridden",
        ],
    ) {
        return false;
    }
    let Some(sources) = record.get("sources").and_then(Value::as_array) else {
        return false;
    };
    if sources.is_empty()
        || sources.len() > 64
        || !sources.iter().all(|source| {
            let Some(source) = source.as_object() else {
                return false;
            };
            only(source, &["label", "line", "text"])
                && source
                    .get("label")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty() && s.len() <= 1024)
                && source
                    .get("line")
                    .and_then(Value::as_u64)
                    .is_some_and(|n| n > 0 && n <= 9_007_199_254_740_991)
                && source
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.len() <= 8192)
        })
    {
        return false;
    }
    let gap = record
        .get("default_gap")
        .and_then(Value::as_f64)
        .is_some_and(|g| exact(g) && (0.0..=100_000.0).contains(&g));
    let frame = record.get("frame").is_none_or(|frame| {
        frame.as_object().is_some_and(|f| {
            only(f, &["x", "y", "w", "h"])
                && position(f.get("x"))
                && position(f.get("y"))
                && extent(f.get("w"))
                && extent(f.get("h"))
                && ["x", "y", "w", "h"]
                    .iter()
                    .all(|key| f.get(*key).and_then(Value::as_f64).is_some_and(exact))
        })
    });
    gap && frame
        && record
            .get("distribute_equal")
            .is_some_and(Value::is_boolean)
        && record.get("overridden").is_some_and(Value::is_boolean)
}

fn valid_region(value: &Value, ids: &mut HashSet<String>) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    if !only(
        record,
        &[
            "id",
            "name",
            "owner_tab_id",
            "owner_label",
            "x",
            "y",
            "w",
            "h",
            "color",
            "layout",
        ],
    ) {
        return false;
    }
    let Some(id) = record.get("id").and_then(Value::as_str) else {
        return false;
    };
    if !valid_identifier(id) || !ids.insert(id.to_string()) {
        return false;
    }
    let Some(name) = record.get("name").and_then(Value::as_str) else {
        return false;
    };
    if name.trim().is_empty() || name.len() > REGION_NAME_BYTES {
        return false;
    }
    if !position(record.get("x"))
        || !position(record.get("y"))
        || !extent(record.get("w"))
        || !extent(record.get("h"))
    {
        return false;
    }
    let optional_text = |key: &str, max: usize| {
        record.get(key).is_none_or(|v| {
            v.as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= max)
        })
    };
    record.get("layout").is_none_or(valid_layout)
        && optional_text("owner_tab_id", AUTHOR_LABEL_BYTES)
        && optional_text("owner_label", AUTHOR_LABEL_BYTES)
        && optional_text("color", COLOR_BYTES)
}

fn item_paths(value: &Value, index: usize, ids: &mut HashSet<String>) -> Option<Vec<String>> {
    let record = value.as_object()?;
    let kind = record.get("kind")?.as_str()?;
    let id = item_id(record.get("id"), index)?;
    if !ids.insert(id) {
        return None;
    }
    let frame_valid = ["x", "y"]
        .iter()
        .all(|field| record.get(*field).is_none_or(|value| position(Some(value))))
        && ["w", "h"]
            .iter()
            .all(|field| record.get(*field).is_none_or(|value| extent(Some(value))))
        && record.get("title").is_none_or(Value::is_string)
        && record
            .get("region")
            .is_none_or(|value| value.as_str().is_some_and(valid_identifier))
        && record.get("author").is_none_or(valid_author);
    if !frame_valid {
        return None;
    }
    if matches!(kind, "audio" | "video" | "model3d") {
        if !record.keys().all(|key| {
            let k = key.as_str();
            FRAME_FIELDS.contains(&k)
                || MEDIA_OPTIONAL_FIELDS.contains(&k)
                || matches!(k, "src" | "poster")
        }) || !valid_media_metadata(record)
        {
            return None;
        }
        let src = record.get("src")?.as_str()?;
        if !absolute(src) {
            return None;
        }
        let mut paths = vec![src.to_string()];
        if let Some(poster_val) = record.get("poster") {
            let poster = poster_val.as_str()?;
            if !absolute(poster) {
                return None;
            }
            paths.push(poster.to_string());
        }
        return Some(paths);
    }
    if kind == "compare" {
        if !record.keys().all(|key| {
            let k = key.as_str();
            FRAME_FIELDS.contains(&k)
                || MEDIA_OPTIONAL_FIELDS.contains(&k)
                || matches!(k, "before" | "after")
        }) || !valid_media_metadata(record)
        {
            return None;
        }
        let before = record.get("before")?.as_str()?;
        let after = record.get("after")?.as_str()?;
        if !absolute(before) || !absolute(after) {
            return None;
        }
        return Some(vec![before.to_string(), after.to_string()]);
    }
    let content = content_field(kind)?;
    if let Some(baseline) = record.get("baseline") {
        let valid = matches!(kind, "note" | "html")
            && baseline
                .as_f64()
                .map(|b| {
                    (
                        b,
                        record
                            .get("h")
                            .and_then(Value::as_f64)
                            .unwrap_or(if kind == "note" { 180.0 } else { 360.0 }),
                    )
                })
                .is_some_and(|(b, h)| {
                    b.is_finite() && b >= 0.0 && b <= h && (b * 1024.0).fract() == 0.0
                });
        if !valid {
            return None;
        }
    }
    if !record
        .keys()
        .all(|key| FRAME_FIELDS.contains(&key.as_str()) || key == content || key == "baseline")
    {
        return None;
    }
    let body = record.get(content)?.as_str()?;
    if content != "src" {
        return Some(Vec::new());
    }
    absolute(body).then(|| vec![body.to_string()])
}

fn valid_view(value: &Value, names: &mut HashSet<String>) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    let Some(name) = record.get("name").and_then(Value::as_str) else {
        return false;
    };
    only(record, &["name", "x", "y", "w", "h"])
        && valid_view_name(name)
        && names.insert(name.to_string())
        && position(record.get("x"))
        && position(record.get("y"))
        && extent(record.get("w"))
        && extent(record.get("h"))
}

/// A `view` name in a canvas file or in a `<ds-canvas src view>` tag.
pub fn valid_view_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= VIEW_NAME_BYTES
}

fn format_first(text: &str) -> bool {
    let space = |c: char| matches!(c, ' ' | '\t' | '\n' | '\r');
    text.trim_start_matches(space)
        .strip_prefix('{')
        .is_some_and(|rest| rest.trim_start_matches(space).starts_with("\"format\""))
}

pub fn supported_format(format: &str) -> bool {
    let Some(version) = format.strip_prefix("domios.canvas/") else {
        return false;
    };
    let (major, minor) = version.split_once('.').unwrap_or((version, "0"));
    major == "2" && !minor.is_empty() && minor.bytes().all(|b| b.is_ascii_digit())
}

/// Validates a `domios.canvas/2` JSON file and returns all file paths referenced by its items.
pub fn validate_canvas_v2_file(text: &str) -> Result<Vec<String>, CanvasFormatError> {
    if text.len() > BODY_LIMIT {
        return Err(CanvasFormatError::Malformed(format!(
            "The canvas is larger than {BODY_LIMIT} bytes."
        )));
    }
    let mut document: Value = serde_json::from_str(text)
        .map_err(|error| CanvasFormatError::Malformed(format!("Invalid JSON: {error}")))?;
    if !format_first(text) {
        return Err(CanvasFormatError::OldFormat);
    }
    let Some(obj) = document.as_object_mut() else {
        return Err(CanvasFormatError::OldFormat);
    };
    let Some(format) = obj
        .remove("format")
        .and_then(|v| v.as_str().map(str::to_owned))
    else {
        return Err(CanvasFormatError::OldFormat);
    };
    if !supported_format(&format) {
        return Err(CanvasFormatError::OldFormat);
    }
    canvas_value_paths(&document).ok_or_else(|| {
        CanvasFormatError::Invalid("The canvas description contains invalid fields.".into())
    })
}

/// Mirrors `parseDsCanvasFile` in chat-core: a `.canvas.json` opens with `"format"` as its first
/// field, names major version 2, and otherwise holds the board fields.
pub fn canvas_file_paths(text: &str) -> Option<Vec<String>> {
    validate_canvas_v2_file(text).ok()
}

fn canvas_value_paths(document: &Value) -> Option<Vec<String>> {
    let record = document.as_object()?;
    if !only(
        record,
        &["title", "revision", "regions", "items", "views", "layout"],
    ) || !record.get("layout").is_none_or(valid_layout)
        || !record.get("title").is_none_or(Value::is_string)
        || !record.get("revision").is_none_or(|v| v.as_u64().is_some())
    {
        return None;
    }
    let regions = match record.get("regions") {
        None => [].as_slice(),
        Some(Value::Array(regions)) if regions.len() <= REGION_LIMIT => regions.as_slice(),
        Some(_) => return None,
    };
    let mut region_ids = HashSet::new();
    if !regions
        .iter()
        .all(|region| valid_region(region, &mut region_ids))
    {
        return None;
    }
    let items = record.get("items")?.as_array()?;
    if items.len() > ITEM_LIMIT {
        return None;
    }
    let views = match record.get("views") {
        None => [].as_slice(),
        Some(Value::Array(views)) if views.len() <= VIEW_LIMIT => views.as_slice(),
        Some(_) => return None,
    };
    let mut ids = HashSet::new();
    let mut files = Vec::new();
    for (index, item) in items.iter().enumerate() {
        files.extend(item_paths(item, index, &mut ids)?);
    }
    let mut names = HashSet::new();
    (files.len() <= FILE_LIMIT && views.iter().all(|view| valid_view(view, &mut names)))
        .then_some(files)
}
