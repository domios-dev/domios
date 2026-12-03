use std::path::{Component, Path, PathBuf};

use super::types::WorkspaceAppError;
use super::validation::{validate_path_segment, validate_slug};
use crate::service::ServiceContext;

pub const SAVED_APPS_DIR_NAME: &str = "apps";
pub const APPS_DATA_DIR_NAME: &str = "apps-data";
pub const RUNTIME_DIR_NAME: &str = "runtime";
pub const CANVAS_APP_SLUG: &str = "canvas";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppsPaths {
    root: PathBuf,
    default_root: PathBuf,
    is_custom: bool,
}

impl AppsPaths {
    pub fn at(root: &Path) -> Self {
        let normalized = normalize_lexical(root);
        Self {
            root: normalized.clone(),
            default_root: normalized,
            is_custom: false,
        }
    }

    pub fn resolve(default_root: &Path, configured_root: Option<&str>) -> Self {
        Self::resolve_with_home(default_root, configured_root, dirs::home_dir().as_deref())
    }

    pub fn resolve_with_home(
        default_root: &Path,
        configured_root: Option<&str>,
        home_dir: Option<&Path>,
    ) -> Self {
        let clean_default = normalize_lexical(default_root);
        let Some(raw) = configured_root.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self {
                root: clean_default.clone(),
                default_root: clean_default,
                is_custom: false,
            };
        };
        let expanded = expand_tilde(raw, home_dir);
        let candidate = if expanded.is_absolute() {
            normalize_lexical(&expanded)
        } else {
            normalize_lexical(&clean_default.join(expanded))
        };
        if paths_equal(&candidate, &clean_default) {
            return Self {
                root: clean_default.clone(),
                default_root: clean_default,
                is_custom: false,
            };
        }
        Self {
            root: candidate,
            default_root: clean_default,
            is_custom: true,
        }
    }

    pub fn from_service(svc: &ServiceContext) -> Self {
        let configured = svc
            .try_ext::<crate::config::ConfigState>()
            .and_then(|cfg| cfg.lock().apps.configured_root().map(str::to_owned));
        Self::resolve(&svc.agent_pad_data_dir, configured.as_deref())
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn default_root(&self) -> &Path {
        &self.default_root
    }

    pub fn is_custom(&self) -> bool {
        self.is_custom
    }

    pub fn saved_apps_dir(&self) -> PathBuf {
        self.root.join(SAVED_APPS_DIR_NAME)
    }

    pub fn saved_app_dir(&self, slug: &str) -> Result<PathBuf, WorkspaceAppError> {
        validate_slug(slug)?;
        Ok(self.saved_apps_dir().join(slug))
    }

    pub fn apps_data_root(&self) -> PathBuf {
        self.root.join(APPS_DATA_DIR_NAME)
    }

    pub fn app_data_dirs_for(&self, app_id: &str, slug: Option<&str>) -> Vec<PathBuf> {
        let base = self.apps_data_root();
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

    pub fn primary_app_data_dir(&self, app_id: &str, slug: Option<&str>) -> Option<PathBuf> {
        self.app_data_dirs_for(app_id, slug).into_iter().next()
    }

    pub fn canvas_data_root(&self) -> PathBuf {
        self.apps_data_root().join(CANVAS_APP_SLUG)
    }

    pub fn ephemeral_apps_root(&self) -> PathBuf {
        self.root.join(RUNTIME_DIR_NAME).join(SAVED_APPS_DIR_NAME)
    }

    pub fn ephemeral_app_dir(&self, app_id: &str) -> Result<PathBuf, WorkspaceAppError> {
        validate_path_segment(app_id, "app_id")?;
        Ok(self.ephemeral_apps_root().join(app_id))
    }

    pub fn managed_subdirs(&self) -> [(&'static str, PathBuf); 3] {
        [
            (SAVED_APPS_DIR_NAME, self.saved_apps_dir()),
            (APPS_DATA_DIR_NAME, self.apps_data_root()),
            ("runtime/apps", self.ephemeral_apps_root()),
        ]
    }
}

pub fn expand_tilde(raw: &str, home_dir: Option<&Path>) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(home) = home_dir {
        if trimmed == "~" {
            return home.to_path_buf();
        }
        if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

pub fn clean_display_path(path: &Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

pub fn normalize_lexical(path: &Path) -> PathBuf {
    let cleaned = clean_display_path(path);
    let mut out = PathBuf::new();
    for component in Path::new(&cleaned).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(cleaned)
    } else {
        out
    }
}

fn component_eq(left: Component<'_>, right: Component<'_>, case_insensitive: bool) -> bool {
    if case_insensitive {
        left.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
    } else {
        left == right
    }
}

pub fn paths_equal(left: &Path, right: &Path) -> bool {
    paths_equal_with_case(left, right, cfg!(windows))
}

pub fn paths_equal_with_case(left: &Path, right: &Path, case_insensitive: bool) -> bool {
    let left_norm = normalize_lexical(left);
    let right_norm = normalize_lexical(right);
    let left_comps: Vec<Component<'_>> = left_norm.components().collect();
    let right_comps: Vec<Component<'_>> = right_norm.components().collect();
    left_comps.len() == right_comps.len()
        && left_comps
            .into_iter()
            .zip(right_comps)
            .all(|(a, b)| component_eq(a, b, case_insensitive))
}

pub fn is_strictly_inside(candidate: &Path, parent: &Path) -> bool {
    is_strictly_inside_with_case(candidate, parent, cfg!(windows))
}

pub fn is_strictly_inside_with_case(
    candidate: &Path,
    parent: &Path,
    case_insensitive: bool,
) -> bool {
    let cand_norm = normalize_lexical(candidate);
    let parent_norm = normalize_lexical(parent);
    let cand_comps: Vec<Component<'_>> = cand_norm.components().collect();
    let parent_comps: Vec<Component<'_>> = parent_norm.components().collect();
    if cand_comps.len() <= parent_comps.len() || parent_comps.is_empty() {
        return false;
    }
    parent_comps
        .into_iter()
        .zip(cand_comps)
        .all(|(p, c)| component_eq(p, c, case_insensitive))
}

pub fn rebase_path(path: &Path, old_root: &Path, new_root: &Path) -> Option<PathBuf> {
    rebase_path_with_case(path, old_root, new_root, cfg!(windows))
}

pub fn rebase_path_with_case(
    path: &Path,
    old_root: &Path,
    new_root: &Path,
    case_insensitive: bool,
) -> Option<PathBuf> {
    let path_norm = normalize_lexical(path);
    let old_norm = normalize_lexical(old_root);
    let new_norm = normalize_lexical(new_root);
    let path_comps: Vec<Component<'_>> = path_norm.components().collect();
    let old_comps: Vec<Component<'_>> = old_norm.components().collect();
    if path_comps.len() < old_comps.len() || old_comps.is_empty() {
        return None;
    }
    let matches_prefix = old_comps
        .iter()
        .zip(path_comps.iter())
        .all(|(o, p)| component_eq(*o, *p, case_insensitive));
    if !matches_prefix {
        return None;
    }
    let mut rebased = new_norm;
    for comp in &path_comps[old_comps.len()..] {
        rebased.push(comp.as_os_str());
    }
    Some(rebased)
}

#[cfg(test)]
mod tests;
