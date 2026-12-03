use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::registry::WorkspaceAppsRegistry;
use super::types::{WorkspaceAppError, WorkspaceAppSource};
use super::validation::is_windows_reserved_name;
use crate::service::ServiceContext;

pub const APPS_DATA_DIR_NAME: &str = "apps-data";
const MAX_REVEAL_PATH_LEN: usize = 4096;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AppRevealRoots {
    pub workspace_roots: Vec<PathBuf>,
    pub app_data_dirs: Vec<PathBuf>,
    pub library_roots: Vec<PathBuf>,
}

impl AppRevealRoots {
    pub fn all_roots(&self) -> impl Iterator<Item = &Path> {
        self.workspace_roots
            .iter()
            .chain(self.app_data_dirs.iter())
            .chain(self.library_roots.iter())
            .map(PathBuf::as_path)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RevealPathError {
    InvalidPath(String),
    OutsideRoots(String),
    NotFound(String),
}

impl RevealPathError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidPath(_) => "invalid_path",
            Self::OutsideRoots(_) => "path_outside_roots",
            Self::NotFound(_) => "not_found",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::InvalidPath(msg) | Self::OutsideRoots(msg) | Self::NotFound(msg) => msg,
        }
    }
}

fn is_drive_prefix(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_unc_or_device_prefix(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() >= 2
        && matches!(
            (bytes[0], bytes[1]),
            (b'\\', b'\\') | (b'/', b'/') | (b'\\', b'/') | (b'/', b'\\')
        )
    {
        return true;
    }
    let normalized = raw.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();
    lower == "/dev" || lower.starts_with("/dev/")
}

fn validate_raw_reveal_path(raw: &str) -> Result<bool, RevealPathError> {
    if raw.is_empty()
        || raw.trim().is_empty()
        || raw.len() > MAX_REVEAL_PATH_LEN
        || raw.contains('\0')
        || raw.chars().any(char::is_control)
    {
        return Err(RevealPathError::InvalidPath(
            "Reveal path must be a non-empty valid path without control characters".into(),
        ));
    }

    if is_unc_or_device_prefix(raw) {
        return Err(RevealPathError::InvalidPath(
            "UNC and device paths are not permitted".into(),
        ));
    }

    let drive_prefixed = is_drive_prefix(raw);
    if drive_prefixed {
        let third = raw.as_bytes().get(2).copied();
        if !matches!(third, Some(b'\\' | b'/')) {
            return Err(RevealPathError::InvalidPath(
                "Drive-relative paths are not permitted".into(),
            ));
        }
    }

    let is_absolute = drive_prefixed || raw.starts_with('/') || raw.starts_with('\\');
    let body = if drive_prefixed {
        &raw[3..]
    } else if is_absolute {
        raw.trim_start_matches(['/', '\\'])
    } else {
        raw
    };

    let mut saw_segment = false;
    for segment in body.split(['/', '\\']) {
        if segment.is_empty() {
            continue;
        }
        saw_segment = true;
        if segment == ".." || segment == "." {
            return Err(RevealPathError::InvalidPath(
                "Path traversal segments are not permitted".into(),
            ));
        }
        if segment.contains(':') {
            return Err(RevealPathError::InvalidPath(
                "Path segments must not contain ':'".into(),
            ));
        }
        let trimmed_device = segment.trim_end_matches([' ', '.']);
        if trimmed_device.is_empty() || is_windows_reserved_name(trimmed_device) {
            return Err(RevealPathError::InvalidPath(
                "Reserved device names are not permitted".into(),
            ));
        }
    }

    if !saw_segment {
        return Err(RevealPathError::InvalidPath(
            "Reveal path must reference a file".into(),
        ));
    }

    Ok(is_absolute)
}

fn canonicalize_roots(roots: &AppRevealRoots) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for root in roots.all_roots() {
        let Ok(canonical) = root.canonicalize() else {
            continue;
        };
        if canonical.is_dir() && !out.contains(&canonical) {
            out.push(canonical);
        }
    }
    out
}

fn is_strictly_inside_any(canonical: &Path, canonical_roots: &[PathBuf]) -> bool {
    canonical_roots
        .iter()
        .any(|root| canonical.starts_with(root) && canonical != root)
}

fn nearest_existing_ancestor_within(candidate: &Path, canonical_roots: &[PathBuf]) -> bool {
    for ancestor in candidate.ancestors().skip(1) {
        if let Ok(canonical) = ancestor.canonicalize() {
            return canonical_roots
                .iter()
                .any(|root| canonical.starts_with(root));
        }
    }
    false
}

fn clean_display_path(path: &Path) -> PathBuf {
    PathBuf::from(codeterm_paths::strip_verbatim_prefix(
        &path.to_string_lossy(),
    ))
}

fn validate_admitted_file(canonical: PathBuf) -> Result<PathBuf, RevealPathError> {
    let metadata =
        fs::metadata(&canonical).map_err(|_| RevealPathError::NotFound("File not found".into()))?;
    if !metadata.is_file() {
        return Err(RevealPathError::InvalidPath(
            "Only regular files can be revealed".into(),
        ));
    }
    Ok(clean_display_path(&canonical))
}

/// Validates and canonicalizes a path requested for `window.domios.revealPath`.
///
/// The path must not be a UNC/device path, must not traverse with `..` or use
/// reserved Windows device names, and after canonicalization (resolving all
/// symlinks) must be a regular file strictly inside one of the app's roots.
pub fn admit_reveal_path(
    raw_path: &str,
    roots: &AppRevealRoots,
) -> Result<PathBuf, RevealPathError> {
    let is_absolute = validate_raw_reveal_path(raw_path)?;
    let canonical_roots = canonicalize_roots(roots);
    if canonical_roots.is_empty() {
        return Err(RevealPathError::OutsideRoots(
            "App instance has no revealable file roots".into(),
        ));
    }

    if !is_absolute {
        let mut rel = PathBuf::new();
        for segment in raw_path.split(['/', '\\']) {
            if !segment.is_empty() {
                rel.push(segment);
            }
        }
        let mut saw_outside = false;
        for root in &canonical_roots {
            let candidate = root.join(&rel);
            match candidate.canonicalize() {
                Ok(canonical) => {
                    if is_strictly_inside_any(&canonical, &canonical_roots) {
                        return validate_admitted_file(canonical);
                    }
                    saw_outside = true;
                }
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(_) => saw_outside = true,
            }
        }
        if saw_outside {
            return Err(RevealPathError::OutsideRoots(
                "Path resolves outside the app's allowed roots".into(),
            ));
        }
        return Err(RevealPathError::NotFound(
            "File not found inside the app's allowed roots".into(),
        ));
    }

    let candidate = Path::new(raw_path);
    match candidate.canonicalize() {
        Ok(canonical) => {
            if !is_strictly_inside_any(&canonical, &canonical_roots) {
                return Err(RevealPathError::OutsideRoots(
                    "Path resolves outside the app's allowed roots".into(),
                ));
            }
            validate_admitted_file(canonical)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if nearest_existing_ancestor_within(candidate, &canonical_roots) {
                Err(RevealPathError::NotFound("File not found".into()))
            } else {
                Err(RevealPathError::OutsideRoots(
                    "Path is outside the app's allowed roots".into(),
                ))
            }
        }
        Err(_) => Err(RevealPathError::OutsideRoots(
            "Path is outside the app's allowed roots".into(),
        )),
    }
}

pub fn app_data_dirs_for(data_dir: &Path, app_id: &str, slug: Option<&str>) -> Vec<PathBuf> {
    let base = data_dir.join(APPS_DATA_DIR_NAME);
    let mut dirs = Vec::new();
    if let Some(s) = slug.filter(|s| !s.is_empty()) {
        dirs.push(base.join(s));
    }
    if !app_id.is_empty() {
        let by_id = base.join(app_id);
        if !dirs.contains(&by_id) {
            dirs.push(by_id);
        }
    }
    dirs
}

impl WorkspaceAppsRegistry {
    pub fn app_reveal_roots(
        &self,
        svc: &ServiceContext,
        app_id: &str,
    ) -> Result<AppRevealRoots, WorkspaceAppError> {
        let guard = self.inner.lock();
        let entry = guard
            .active
            .get(app_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;

        let mut workspace_roots = Vec::new();
        let mut push_unique = |path: PathBuf| {
            if !workspace_roots.contains(&path) {
                workspace_roots.push(path);
            }
        };

        match &entry.instance.source {
            WorkspaceAppSource::Dir { path, .. } => push_unique(PathBuf::from(path)),
            WorkspaceAppSource::Url {
                watch_path: Some(path),
                ..
            } => push_unique(PathBuf::from(path)),
            WorkspaceAppSource::Url {
                watch_path: None, ..
            }
            | WorkspaceAppSource::Backend
            | WorkspaceAppSource::Builtin { .. }
            | WorkspaceAppSource::Core { .. }
            | WorkspaceAppSource::Surface { .. } => {}
        }
        if let Some(dir) = &entry.ephemeral_dir {
            push_unique(dir.clone());
        }
        if let Some(dir) = &entry.backend_base_dir {
            push_unique(dir.clone());
        }

        let app_data_dirs = app_data_dirs_for(
            &svc.agent_pad_data_dir,
            &entry.instance.app_id,
            entry.instance.slug.as_deref(),
        );
        let library_roots = entry.granted_library_roots.clone();

        Ok(AppRevealRoots {
            workspace_roots,
            app_data_dirs,
            library_roots,
        })
    }

    pub fn grant_library_root(&self, app_id: &str, root: PathBuf) -> Result<(), WorkspaceAppError> {
        let canonical = root.canonicalize().map_err(|e| {
            WorkspaceAppError::BadRequest(format!("Library root is unreadable: {e}"))
        })?;
        if !canonical.is_dir() {
            return Err(WorkspaceAppError::BadRequest(
                "Library root must be an existing directory".into(),
            ));
        }
        let mut guard = self.inner.lock();
        let entry = guard
            .active
            .get_mut(app_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        if !entry.granted_library_roots.contains(&canonical) {
            entry.granted_library_roots.push(canonical);
        }
        Ok(())
    }

    pub fn resolve_reveal_path(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        raw_path: &str,
    ) -> Result<PathBuf, RevealPathError> {
        let roots = self
            .app_reveal_roots(svc, app_id)
            .map_err(|err| RevealPathError::NotFound(err.to_string()))?;
        admit_reveal_path(raw_path, &roots)
    }
}

#[cfg(test)]
mod tests;
