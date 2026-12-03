use std::fs;
use std::path::{Component, Path, PathBuf};

use super::{PackageError, PackageKind, PACKAGE_MAX_ARCHIVE_BYTES};
use crate::service::workspace_apps::registry::clean_display_path;
use crate::service::workspace_apps::validation::is_path_within;
use crate::service::ServiceContext;

fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cur = path;
    loop {
        if cur.exists() {
            return cur.canonicalize().ok();
        }
        cur = cur.parent()?;
    }
}

pub fn authorize_agent_fs_path(
    svc: &ServiceContext,
    tab_id: &str,
    path: &Path,
    label: &str,
) -> Result<(), PackageError> {
    let Some(anchor) = existing_ancestor(path) else {
        return Err(PackageError::Forbidden(format!(
            "{label} must be inside the caller's workspace or AgentPad"
        )));
    };
    let (workspace_cwd, tab_cwd) = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id);
        let tab_cwd = tab.and_then(|t| t.cwd.clone());
        let ws_cwd = mux
            .find_workspace_for_tab(tab_id)
            .and_then(|ws_id| mux.get_workspace(&ws_id))
            .and_then(|ws| ws.cwd.clone());
        (ws_cwd, tab_cwd)
    };
    let in_workspace = workspace_cwd
        .as_deref()
        .is_some_and(|root| is_path_within(&anchor, Path::new(root)));
    let in_tab_cwd = tab_cwd
        .as_deref()
        .is_some_and(|root| is_path_within(&anchor, Path::new(root)));
    let in_agent_pad = crate::service::agent_pad::AgentPad::open(&svc.agent_pad_data_dir, tab_id)
        .ok()
        .is_some_and(|pad| is_path_within(&anchor, pad.path()));
    if !in_workspace && !in_tab_cwd && !in_agent_pad {
        return Err(PackageError::Forbidden(format!(
            "{label} must be inside the caller's workspace or AgentPad"
        )));
    }
    Ok(())
}

pub fn validate_raw_fs_path(raw: &str, label: &str) -> Result<PathBuf, PackageError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
    {
        return Err(PackageError::BadRequest(format!("{label} path is invalid")));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(PackageError::BadRequest(format!(
            "{label} must be an absolute path"
        )));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(PackageError::BadRequest(format!(
            "{label} must not contain '..' path traversal"
        )));
    }
    Ok(path)
}

pub fn read_archive_from_path(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    raw_path: &str,
    kind: PackageKind,
) -> Result<Vec<u8>, PackageError> {
    let path = validate_raw_fs_path(raw_path, "Import path")?;
    if let Some(tab_id) = caller_tab_id {
        authorize_agent_fs_path(svc, tab_id, &path, "Import path")?;
    }
    let meta = fs::metadata(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            PackageError::NotFound(format!("Package file '{}' not found", path.display()))
        } else {
            PackageError::BadRequest(format!("Package file is unreadable: {error}"))
        }
    })?;
    if !meta.is_file() {
        return Err(PackageError::BadRequest(format!(
            "Import path '{}' is not a file",
            path.display()
        )));
    }
    if meta.len() > PACKAGE_MAX_ARCHIVE_BYTES as u64 {
        return Err(PackageError::PayloadTooLarge(format!(
            "The {} package exceeds the {} MiB limit",
            kind.extension(),
            PACKAGE_MAX_ARCHIVE_BYTES / (1024 * 1024)
        )));
    }
    fs::read(&path).map_err(|error| PackageError::BadRequest(format!("Read package file: {error}")))
}

pub fn write_exported_archive(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    out: Option<&str>,
    inline_base64: bool,
    default_subdir: &str,
    filename: &str,
    kind: PackageKind,
    bytes: &[u8],
) -> Result<Option<String>, PackageError> {
    if let Some(raw_out) = out.map(str::trim).filter(|s| !s.is_empty()) {
        let target = validate_raw_fs_path(raw_out, "Export output")?;
        if let Some(tab_id) = caller_tab_id {
            authorize_agent_fs_path(svc, tab_id, &target, "Export destination")?;
        }
        if target.exists() && target.is_dir() {
            return Err(PackageError::BadRequest(format!(
                "Export destination '{}' is a directory",
                target.display()
            )));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                PackageError::Internal(format!("create export output directory: {error}"))
            })?;
            codeterm_util::safe_tree::refuse_linked_ancestors(parent)
                .map_err(PackageError::Forbidden)?;
        }
        codeterm_util::atomic_write::write_atomic(&target, bytes).map_err(|error| {
            PackageError::Internal(format!("write {} package: {error}", kind.extension()))
        })?;
        return Ok(Some(clean_display_path(&target)));
    }
    if inline_base64 {
        return Ok(None);
    }
    if caller_tab_id.is_some() {
        return Err(PackageError::BadRequest(format!(
            "Specify --out <FILE{}> inside your workspace or AgentPad",
            kind.extension()
        )));
    }
    let exports_dir = svc.agent_pad_data_dir.join(default_subdir);
    fs::create_dir_all(&exports_dir).map_err(|error| {
        PackageError::Internal(format!("create {default_subdir} directory: {error}"))
    })?;
    let target = exports_dir.join(filename);
    codeterm_util::atomic_write::write_atomic(&target, bytes).map_err(|error| {
        PackageError::Internal(format!("write {} package: {error}", kind.extension()))
    })?;
    Ok(Some(clean_display_path(&target)))
}
