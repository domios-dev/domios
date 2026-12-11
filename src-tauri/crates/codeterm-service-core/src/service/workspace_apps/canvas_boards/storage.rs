use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use codeterm_local_preview::artifact_directive::{
    validate_canvas_v2_file, CanvasFormatError, CANVAS_FILE_FORMAT, CANVAS_OLD_FORMAT_MESSAGE,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::paths::{AppsPaths, APPS_DATA_DIR_NAME, CANVAS_APP_SLUG as PATHS_CANVAS_SLUG};
use super::super::types::AppScope;
use super::super::validation::{is_windows_reserved_name, validate_path_segment};

pub const CANVAS_DATA_DIR_NAME: &str = APPS_DATA_DIR_NAME;
pub const CANVAS_APP_SLUG: &str = PATHS_CANVAS_SLUG;
pub const MAX_BOARD_ITEMS: usize = 64;
pub const MAX_BOARD_REGIONS: usize = 32;
pub const MAX_BOARD_VIEWS: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanvasAuthor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CanvasLayoutSource {
    pub label: String,
    pub line: usize,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CanvasLayoutFrame {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CanvasLayoutState {
    pub sources: Vec<CanvasLayoutSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<CanvasLayoutFrame>,
    pub default_gap: f64,
    pub distribute_equal: bool,
    pub overridden: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CanvasRegion {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_label: Option<String>,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<CanvasLayoutState>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CanvasView {
    pub name: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CanvasBoardDocument {
    pub format: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub regions: Vec<CanvasRegion>,
    #[serde(default)]
    pub items: Vec<Value>,
    #[serde(default)]
    pub views: Vec<CanvasView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<CanvasLayoutState>,
}

impl CanvasBoardDocument {
    pub fn empty(title: Option<String>) -> Self {
        Self {
            format: CANVAS_FILE_FORMAT.to_string(),
            title,
            revision: 0,
            regions: Vec::new(),
            items: Vec::new(),
            views: Vec::new(),
            layout: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CanvasBoardSummary {
    pub id: String,
    pub title: String,
    pub scope: AppScope,
    pub revision: u64,
    pub item_count: usize,
    pub region_count: usize,
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unreadable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CanvasBoardEnvelope {
    pub id: String,
    pub scope: AppScope,
    pub revision: u64,
    pub board: CanvasBoardDocument,
}

#[derive(Clone, Debug)]
pub enum CanvasBoardError {
    BadRequest(String),
    Layout(super::layout::LayoutError),
    NotFound(String),
    Forbidden(String),
    RegionOwnedByAnotherTab {
        owner_tab_id: Option<String>,
        owner_label: String,
        message: String,
    },
    RevisionConflict {
        current_revision: u64,
        board: CanvasBoardDocument,
        message: String,
    },
    AlreadyExists(String),
    OldFormat(String),
    Internal(String),
}

impl CanvasBoardError {
    pub fn old_format() -> Self {
        Self::OldFormat(CANVAS_OLD_FORMAT_MESSAGE.to_string())
    }
}

pub fn validate_board_id(id: &str) -> Result<String, CanvasBoardError> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        || is_windows_reserved_name(trimmed)
    {
        return Err(CanvasBoardError::BadRequest(
            "Board id must be 1 to 64 letters, digits, '_' or '-'".into(),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn new_board_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("brd_{}", &hex[..8])
}

pub fn canvas_data_root(apps_root: &Path) -> PathBuf {
    AppsPaths::at(apps_root).canvas_data_root()
}

pub fn scope_storage_key(scope: &AppScope) -> String {
    match scope {
        AppScope::General => "general".to_string(),
        AppScope::Team { team_id } => format!("teams/{team_id}"),
        AppScope::Tab { tab_id } => format!("tabs/{tab_id}"),
    }
}

pub fn scope_storage_dir(data_dir: &Path, scope: &AppScope) -> Result<PathBuf, CanvasBoardError> {
    let root = canvas_data_root(data_dir);
    match scope {
        AppScope::General => Ok(root.join("general")),
        AppScope::Team { team_id } => {
            validate_path_segment(team_id, "team_id")
                .map_err(|e| CanvasBoardError::BadRequest(e.to_string()))?;
            Ok(root.join("teams").join(team_id))
        }
        AppScope::Tab { tab_id } => {
            validate_path_segment(tab_id, "tab_id")
                .map_err(|e| CanvasBoardError::BadRequest(e.to_string()))?;
            Ok(root.join("tabs").join(tab_id))
        }
    }
}

pub fn board_file_path(
    data_dir: &Path,
    scope: &AppScope,
    board_id: &str,
) -> Result<PathBuf, CanvasBoardError> {
    let id = validate_board_id(board_id)?;
    Ok(scope_storage_dir(data_dir, scope)?.join(format!("{id}.canvas.json")))
}

pub fn serialize_board_v2(doc: &CanvasBoardDocument) -> Result<String, CanvasBoardError> {
    if doc.format != CANVAS_FILE_FORMAT {
        return Err(CanvasBoardError::Internal(
            "Board format must be domios.canvas/2".into(),
        ));
    }
    let json = serde_json::to_string_pretty(doc)
        .map_err(|e| CanvasBoardError::Internal(format!("Serialize board: {e}")))?;
    match validate_canvas_v2_file(&json) {
        Ok(_) => Ok(json),
        Err(CanvasFormatError::OldFormat) => Err(CanvasBoardError::old_format()),
        Err(CanvasFormatError::Malformed(msg) | CanvasFormatError::Invalid(msg)) => {
            Err(CanvasBoardError::BadRequest(msg))
        }
    }
}

pub fn parse_board_v2(raw: &str) -> Result<CanvasBoardDocument, CanvasBoardError> {
    match validate_canvas_v2_file(raw) {
        Ok(_) => {}
        Err(CanvasFormatError::OldFormat | CanvasFormatError::Malformed(_)) => {
            return Err(CanvasBoardError::old_format());
        }
        Err(CanvasFormatError::Invalid(_)) => {
            return Err(CanvasBoardError::old_format());
        }
    }
    serde_json::from_str::<CanvasBoardDocument>(raw).map_err(|_| CanvasBoardError::old_format())
}

pub fn read_board_file(path: &Path) -> Result<(CanvasBoardDocument, String), CanvasBoardError> {
    let raw = fs::read_to_string(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CanvasBoardError::NotFound("Canvas board not found".into())
        } else {
            CanvasBoardError::Internal(format!("Read board file: {e}"))
        }
    })?;
    let doc = parse_board_v2(&raw)?;
    Ok((doc, raw))
}

pub fn write_board_atomic(
    path: &Path,
    doc: &CanvasBoardDocument,
) -> Result<String, CanvasBoardError> {
    let json = serialize_board_v2(doc)?;
    let parent = path
        .parent()
        .ok_or_else(|| CanvasBoardError::Internal("Board path has no parent directory".into()))?;
    fs::create_dir_all(parent)
        .map_err(|e| CanvasBoardError::Internal(format!("Create canvas storage dir: {e}")))?;
    let tmp_name = format!(".canvas-tmp-{}.json", uuid::Uuid::new_v4().simple());
    let tmp_path = parent.join(tmp_name);
    fs::write(&tmp_path, json.as_bytes())
        .map_err(|e| CanvasBoardError::Internal(format!("Write temporary board file: {e}")))?;
    if let Err(error) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(CanvasBoardError::Internal(format!(
            "Persist board file atomically: {error}"
        )));
    }
    Ok(json)
}

fn file_updated_at(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn list_boards_in_scope(
    data_dir: &Path,
    scope: &AppScope,
) -> Result<Vec<CanvasBoardSummary>, CanvasBoardError> {
    let dir = scope_storage_dir(data_dir, scope)?;
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut summaries = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let Some(board_id) = name.strip_suffix(".canvas.json") else {
            continue;
        };
        if validate_board_id(board_id).is_err() {
            continue;
        }
        let updated_at = file_updated_at(&path);
        match read_board_file(&path) {
            Ok((doc, _)) => summaries.push(CanvasBoardSummary {
                id: board_id.to_string(),
                title: doc
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(board_id)
                    .to_string(),
                scope: scope.clone(),
                revision: doc.revision,
                item_count: doc.items.len(),
                region_count: doc.regions.len(),
                updated_at,
                unreadable: false,
            }),
            Err(_) => summaries.push(CanvasBoardSummary {
                id: board_id.to_string(),
                title: board_id.to_string(),
                scope: scope.clone(),
                revision: 0,
                item_count: 0,
                region_count: 0,
                updated_at,
                unreadable: true,
            }),
        }
    }
    summaries.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(summaries)
}

/// Scans `<data_dir>/apps-data/canvas/{general,teams/*,tabs/*}` for a board id so cross-scope
/// lookups can return `403 Forbidden` rather than leaking or collapsing into `404`.
pub fn find_board_in_any_scope(data_dir: &Path, board_id: &str) -> Option<(AppScope, PathBuf)> {
    let id = validate_board_id(board_id).ok()?;
    let file_name = format!("{id}.canvas.json");
    let root = canvas_data_root(data_dir);

    let general_path = root.join("general").join(&file_name);
    if general_path.is_file() {
        return Some((AppScope::General, general_path));
    }

    for (container, make_scope) in [
        (
            "teams",
            (|seg: String| AppScope::Team { team_id: seg }) as fn(String) -> AppScope,
        ),
        ("tabs", |seg: String| AppScope::Tab { tab_id: seg }),
    ] {
        let dir = root.join(container);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let sub = entry.path();
            if !sub.is_dir() {
                continue;
            }
            let Some(seg) = sub.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if seg.starts_with('.') {
                continue;
            }
            let candidate = sub.join(&file_name);
            if candidate.is_file() {
                return Some((make_scope(seg.to_string()), candidate));
            }
        }
    }
    None
}

pub fn list_all_scopes_on_disk(data_dir: &Path) -> Vec<AppScope> {
    let root = canvas_data_root(data_dir);
    let mut scopes = Vec::new();
    if root.join("general").is_dir() {
        scopes.push(AppScope::General);
    }
    for (container, make_scope) in [
        (
            "teams",
            (|seg: String| AppScope::Team { team_id: seg }) as fn(String) -> AppScope,
        ),
        ("tabs", |seg: String| AppScope::Tab { tab_id: seg }),
    ] {
        let Ok(entries) = fs::read_dir(root.join(container)) else {
            continue;
        };
        for entry in entries.flatten() {
            let sub = entry.path();
            if !sub.is_dir() {
                continue;
            }
            if let Some(seg) = sub
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.starts_with('.'))
            {
                scopes.push(make_scope(seg.to_string()));
            }
        }
    }
    scopes
}
