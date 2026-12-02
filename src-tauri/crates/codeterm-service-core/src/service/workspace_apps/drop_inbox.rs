use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::registry::WorkspaceAppsRegistry;
use super::reveal::app_data_dirs_for;
use super::types::{WorkspaceAppError, WorkspaceAppSource};
use super::validation::is_windows_reserved_name;
use crate::service::ServiceContext;

pub const APP_INBOX_DIR_NAME: &str = ".domios-inbox";
pub const DEFAULT_MAX_DROP_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const MAX_CONFIGURABLE_DROP_BYTES: u64 = 16 * 1024 * 1024 * 1024;
pub const MAX_DROP_FILES: usize = 100;
const COPY_CHUNK_BYTES: usize = 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);
const PROGRESS_EMIT_MIN_BYTES: u64 = 4 * 1024 * 1024;
const MAX_STEM_CHARS: usize = 80;
const MAX_EXT_CHARS: usize = 24;
const MAX_NUMERIC_SUFFIX: u32 = 999;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DropPolicy {
    pub max_drop_bytes: u64,
    pub max_files: usize,
}

impl Default for DropPolicy {
    fn default() -> Self {
        Self {
            max_drop_bytes: DEFAULT_MAX_DROP_BYTES,
            max_files: MAX_DROP_FILES,
        }
    }
}

impl DropPolicy {
    pub fn from_env() -> Self {
        let mut policy = Self::default();
        if let Ok(raw) = std::env::var("DOMIOS_APP_DROP_MAX_BYTES") {
            if let Ok(parsed) = raw.trim().parse::<u64>() {
                if parsed > 0 {
                    policy.max_drop_bytes = parsed.min(MAX_CONFIGURABLE_DROP_BYTES);
                }
            }
        }
        policy
    }

    pub fn with_override(mut self, max_bytes_override: Option<u64>) -> Self {
        if let Some(requested) = max_bytes_override.filter(|v| *v > 0) {
            self.max_drop_bytes = self.max_drop_bytes.min(requested);
        }
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DroppedFileEntry {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DropProgressEvent {
    pub drop_id: String,
    pub phase: String,
    pub file_index: usize,
    pub file_count: usize,
    pub file_name: String,
    pub bytes_copied: u64,
    pub total_bytes: u64,
    pub file_bytes_copied: u64,
    pub file_total_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DropError {
    AppNotFound(String),
    EmptyDrop,
    TooManyFiles { count: usize, max: usize },
    DirectoryNotAllowed { name: String },
    InvalidSource { message: String },
    SizeCapExceeded { total_bytes: u64, max_bytes: u64 },
    Io(String),
}

impl DropError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::AppNotFound(_) => "not_found",
            Self::EmptyDrop => "empty_drop",
            Self::TooManyFiles { .. } => "too_many_files",
            Self::DirectoryNotAllowed { .. } => "directory_not_allowed",
            Self::InvalidSource { .. } => "invalid_source",
            Self::SizeCapExceeded { .. } => "drop_size_cap_exceeded",
            Self::Io(_) => "copy_failed",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::AppNotFound(msg) => msg.clone(),
            Self::EmptyDrop => "No files were dropped".into(),
            Self::TooManyFiles { count, max } => {
                format!("Drop contains {count} files, exceeding the limit of {max}")
            }
            Self::DirectoryNotAllowed { name } => format!(
                "Folders cannot be dropped directly ('{name}'); drop individual files instead"
            ),
            Self::InvalidSource { message } => message.clone(),
            Self::SizeCapExceeded {
                total_bytes,
                max_bytes,
            } => format!(
                "Dropped files ({total_bytes} bytes) exceed the per-drop limit of {max_bytes} bytes"
            ),
            Self::Io(msg) => msg.clone(),
        }
    }
}

pub fn extract_original_basename(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let tail = raw
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or("file");
    tail.to_string()
}

pub fn sanitize_inbox_basename(raw_name: &str) -> (String, Option<String>) {
    let tail = raw_name
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or("file");
    let cleaned: String = tail
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');

    let (raw_stem, raw_ext) = match trimmed.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, Some(ext)),
        _ => (trimmed, None),
    };

    let ext = raw_ext.and_then(|value| {
        let filtered: String = value
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || matches!(*ch, '_' | '-'))
            .take(MAX_EXT_CHARS)
            .collect();
        (!filtered.is_empty()).then(|| filtered.to_ascii_lowercase())
    });

    let mut stem: String = raw_stem
        .trim()
        .trim_end_matches([' ', '.'])
        .chars()
        .take(MAX_STEM_CHARS)
        .collect();
    if stem.is_empty()
        || stem == "."
        || stem == ".."
        || is_windows_reserved_name(stem.trim_end_matches([' ', '.']))
    {
        stem = "file".to_string();
    }

    (stem, ext)
}

fn format_candidate_name(stem: &str, ext: Option<&str>, suffix: Option<&str>) -> String {
    match (suffix, ext) {
        (None, None) => stem.to_string(),
        (None, Some(ext)) => format!("{stem}.{ext}"),
        (Some(suf), None) => format!("{stem}-{suf}"),
        (Some(suf), Some(ext)) => format!("{stem}-{suf}.{ext}"),
    }
}

pub fn allocate_unique_inbox_file(
    inbox_dir: &Path,
    raw_basename: &str,
) -> Result<(String, PathBuf, File), DropError> {
    let (stem, ext) = sanitize_inbox_basename(raw_basename);
    for attempt in 0..=MAX_NUMERIC_SUFFIX {
        let suffix = if attempt == 0 {
            None
        } else {
            Some((attempt + 1).to_string())
        };
        let filename = format_candidate_name(&stem, ext.as_deref(), suffix.as_deref());
        let dest = inbox_dir.join(&filename);
        match OpenOptions::new().write(true).create_new(true).open(&dest) {
            Ok(file) => return Ok((filename, dest, file)),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(DropError::Io(format!(
                    "Create inbox file '{filename}': {err}"
                )));
            }
        }
    }

    let unique = uuid::Uuid::new_v4().simple().to_string();
    let filename = format_candidate_name(&stem, ext.as_deref(), Some(&unique[..8]));
    let dest = inbox_dir.join(&filename);
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest)
        .map_err(|err| DropError::Io(format!("Create inbox file '{filename}': {err}")))?;
    Ok((filename, dest, file))
}

pub fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("avif") => "image/avif",
        Some("tif" | "tiff") => "image/tiff",
        Some("wav") => "audio/wav",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("aac") => "audio/aac",
        Some("m4a") => "audio/mp4",
        Some("flac") => "audio/flac",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("txt" | "md") => "text/plain",
        Some("csv") => "text/csv",
        Some("html" | "htm") => "text/html",
        Some("css") => "text/css",
        Some("js" | "mjs") => "application/javascript",
        Some("glb") => "model/gltf-binary",
        Some("gltf") => "model/gltf+json",
        Some("zip") => "application/zip",
        _ => "application/octet-stream",
    }
}

struct PlannedSource {
    path: PathBuf,
    original_name: String,
    size: u64,
    mime: &'static str,
}

fn preflight_sources(
    sources: &[PathBuf],
    policy: &DropPolicy,
) -> Result<(Vec<PlannedSource>, u64), DropError> {
    if sources.is_empty() {
        return Err(DropError::EmptyDrop);
    }
    if sources.len() > policy.max_files {
        return Err(DropError::TooManyFiles {
            count: sources.len(),
            max: policy.max_files,
        });
    }

    let mut planned = Vec::with_capacity(sources.len());
    let mut total_bytes: u64 = 0;

    for src in sources {
        let original_name = extract_original_basename(src);
        let meta = fs::metadata(src).map_err(|err| DropError::InvalidSource {
            message: format!("Dropped path '{original_name}' is unreadable: {err}"),
        })?;
        if meta.is_dir() {
            return Err(DropError::DirectoryNotAllowed {
                name: original_name,
            });
        }
        if !meta.is_file() {
            return Err(DropError::InvalidSource {
                message: format!("Dropped path '{original_name}' is not a regular file"),
            });
        }
        let size = meta.len();
        total_bytes = total_bytes.saturating_add(size);
        planned.push(PlannedSource {
            path: src.clone(),
            original_name,
            size,
            mime: mime_for_path(src),
        });
    }

    if total_bytes > policy.max_drop_bytes {
        return Err(DropError::SizeCapExceeded {
            total_bytes,
            max_bytes: policy.max_drop_bytes,
        });
    }

    Ok((planned, total_bytes))
}

fn cleanup_written_files(written: &[PathBuf]) {
    for path in written {
        let _ = fs::remove_file(path);
    }
}

/// Copies dropped OS files (never moving or linking) into `inbox_dir` with unique
/// names, enforcing `policy` atomically before any bytes are written, and invokes
/// `on_progress` as chunks are copied.
pub fn copy_dropped_files_to_inbox(
    inbox_dir: &Path,
    rel_prefix: &str,
    sources: &[PathBuf],
    policy: &DropPolicy,
    drop_id: &str,
    mut on_progress: impl FnMut(DropProgressEvent),
) -> Result<Vec<DroppedFileEntry>, DropError> {
    let (planned, total_bytes) = preflight_sources(sources, policy)?;
    fs::create_dir_all(inbox_dir)
        .map_err(|err| DropError::Io(format!("Create app import inbox: {err}")))?;

    let file_count = planned.len();
    let rel_prefix = rel_prefix.trim_matches('/');
    let mut entries = Vec::with_capacity(file_count);
    let mut written_paths: Vec<PathBuf> = Vec::with_capacity(file_count);
    let mut copied_total: u64 = 0;
    let mut buffer = vec![0u8; COPY_CHUNK_BYTES];

    for (index, item) in planned.iter().enumerate() {
        let (unique_name, dest_path, mut dest_file) =
            match allocate_unique_inbox_file(inbox_dir, &item.original_name) {
                Ok(allocated) => allocated,
                Err(err) => {
                    cleanup_written_files(&written_paths);
                    return Err(err);
                }
            };
        written_paths.push(dest_path);

        let mut src_file = match File::open(&item.path) {
            Ok(file) => file,
            Err(err) => {
                drop(dest_file);
                cleanup_written_files(&written_paths);
                return Err(DropError::Io(format!(
                    "Open dropped file '{}': {err}",
                    item.original_name
                )));
            }
        };

        on_progress(DropProgressEvent {
            drop_id: drop_id.to_string(),
            phase: "copying".to_string(),
            file_index: index,
            file_count,
            file_name: item.original_name.clone(),
            bytes_copied: copied_total,
            total_bytes,
            file_bytes_copied: 0,
            file_total_bytes: item.size,
        });

        let mut file_copied: u64 = 0;
        let mut last_emit_at = Instant::now();
        let mut bytes_since_emit: u64 = 0;

        loop {
            let read_len = match src_file.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => n,
                Err(err) => {
                    drop(dest_file);
                    cleanup_written_files(&written_paths);
                    return Err(DropError::Io(format!(
                        "Read dropped file '{}': {err}",
                        item.original_name
                    )));
                }
            };

            let next_total = copied_total.saturating_add(read_len as u64);
            if next_total > policy.max_drop_bytes {
                drop(dest_file);
                cleanup_written_files(&written_paths);
                return Err(DropError::SizeCapExceeded {
                    total_bytes: next_total,
                    max_bytes: policy.max_drop_bytes,
                });
            }

            if let Err(err) = dest_file.write_all(&buffer[..read_len]) {
                drop(dest_file);
                cleanup_written_files(&written_paths);
                return Err(DropError::Io(format!(
                    "Write inbox file '{}': {err}",
                    item.original_name
                )));
            }

            file_copied = file_copied.saturating_add(read_len as u64);
            copied_total = next_total;
            bytes_since_emit = bytes_since_emit.saturating_add(read_len as u64);

            if bytes_since_emit >= PROGRESS_EMIT_MIN_BYTES
                || last_emit_at.elapsed() >= PROGRESS_EMIT_INTERVAL
            {
                last_emit_at = Instant::now();
                bytes_since_emit = 0;
                on_progress(DropProgressEvent {
                    drop_id: drop_id.to_string(),
                    phase: "copying".to_string(),
                    file_index: index,
                    file_count,
                    file_name: item.original_name.clone(),
                    bytes_copied: copied_total,
                    total_bytes,
                    file_bytes_copied: file_copied,
                    file_total_bytes: item.size,
                });
            }
        }

        if let Err(err) = dest_file.flush() {
            drop(dest_file);
            cleanup_written_files(&written_paths);
            return Err(DropError::Io(format!(
                "Flush inbox file '{}': {err}",
                item.original_name
            )));
        }

        let rel_path = if rel_prefix.is_empty() {
            unique_name
        } else {
            format!("{rel_prefix}/{unique_name}")
        };

        entries.push(DroppedFileEntry {
            path: rel_path,
            name: item.original_name.clone(),
            size: file_copied,
            mime: item.mime.to_string(),
        });
    }

    on_progress(DropProgressEvent {
        drop_id: drop_id.to_string(),
        phase: "done".to_string(),
        file_index: file_count.saturating_sub(1),
        file_count,
        file_name: entries
            .last()
            .map(|entry| entry.name.clone())
            .unwrap_or_default(),
        bytes_copied: copied_total,
        total_bytes: total_bytes.max(copied_total),
        file_bytes_copied: entries.last().map(|entry| entry.size).unwrap_or(0),
        file_total_bytes: entries.last().map(|entry| entry.size).unwrap_or(0),
    });

    Ok(entries)
}

impl WorkspaceAppsRegistry {
    pub fn app_inbox_dir(
        &self,
        svc: &ServiceContext,
        app_id: &str,
    ) -> Result<(PathBuf, String), WorkspaceAppError> {
        let guard = self.inner.lock();
        let entry = guard
            .active
            .get(app_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;

        let primary_root = match &entry.instance.source {
            WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
            WorkspaceAppSource::Backend => entry.backend_base_dir.clone(),
            WorkspaceAppSource::Url {
                watch_path: Some(path),
                ..
            } => Some(PathBuf::from(path)),
            WorkspaceAppSource::Url {
                watch_path: None, ..
            }
            | WorkspaceAppSource::Builtin { .. }
            | WorkspaceAppSource::Core { .. } => None,
        }
        .or_else(|| entry.ephemeral_dir.clone());

        if let Some(root) = primary_root {
            return Ok((
                root.join(APP_INBOX_DIR_NAME),
                APP_INBOX_DIR_NAME.to_string(),
            ));
        }

        let data_dirs = app_data_dirs_for(
            &svc.agent_pad_data_dir,
            &entry.instance.app_id,
            entry.instance.slug.as_deref(),
        );
        let data_root = data_dirs.into_iter().next().ok_or_else(|| {
            WorkspaceAppError::Internal("Could not resolve app data directory for inbox".into())
        })?;
        Ok((data_root.join("inbox"), "inbox".to_string()))
    }

    pub fn import_dropped_files(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        sources: &[PathBuf],
        drop_id: &str,
        max_bytes_override: Option<u64>,
    ) -> Result<Vec<DroppedFileEntry>, DropError> {
        let (inbox_dir, rel_prefix) = self
            .app_inbox_dir(svc, app_id)
            .map_err(|err| DropError::AppNotFound(err.to_string()))?;
        let policy = DropPolicy::from_env().with_override(max_bytes_override);
        let ui = &svc.ui;
        let app_id_owned = app_id.to_string();

        copy_dropped_files_to_inbox(
            &inbox_dir,
            &rel_prefix,
            sources,
            &policy,
            drop_id,
            |progress| {
                ui.emit(
                    "workspace-app-drop-progress",
                    json!({
                        "app_id": app_id_owned,
                        "drop_id": progress.drop_id,
                        "phase": progress.phase,
                        "file_index": progress.file_index,
                        "file_count": progress.file_count,
                        "file_name": progress.file_name,
                        "bytes_copied": progress.bytes_copied,
                        "total_bytes": progress.total_bytes,
                        "file_bytes_copied": progress.file_bytes_copied,
                        "file_total_bytes": progress.file_total_bytes,
                    }),
                );
            },
        )
    }
}

#[cfg(test)]
mod tests;
