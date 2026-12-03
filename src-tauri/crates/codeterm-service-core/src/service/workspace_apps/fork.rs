use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use super::builtin_apps;
use super::capabilities::{is_scope_visible, CallerScopeVisibility};
use super::core_apps;
use super::plugin_apps;
use super::registry::{
    clean_display_path, emit_apps_changed, new_app_id, now_epoch_ms, WorkspaceAppsRegistry,
};
use super::scope;
use super::store;
use super::surface_apps;
use super::types::{
    AppBackendSpec, AppForkProvenance, AppScope, ForkWorkspaceAppRequest, ForkWorkspaceAppResponse,
    LaunchWorkspaceAppRequest, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource,
    WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{is_path_within, normalize_title, validate_entry, validate_slug};
use crate::service::team_exchange::scrub::detect_app_secret;
use crate::service::team_template_payload::domios_apps::is_safe_portable_env_key;
use crate::service::ServiceContext;

const MAX_SLUG_LEN: usize = 64;
const MAX_TITLE_LEN: usize = 160;
const FORK_TITLE_SUFFIX: &str = " (fork)";

struct CreatedDirGuard {
    path: PathBuf,
    created: bool,
    armed: bool,
}

impl CreatedDirGuard {
    fn new(path: PathBuf, created: bool) -> Self {
        Self {
            path,
            created,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for CreatedDirGuard {
    fn drop(&mut self) {
        if self.armed && self.created {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn slug_exists(svc: &ServiceContext, slug: &str) -> bool {
    let apps_paths = super::paths::AppsPaths::from_service(svc);
    builtin_apps::is_builtin_slug(slug)
        || core_apps::is_core_slug(slug)
        || plugin_apps::find_plugin_app_by_slug(svc, slug).is_some()
        || surface_apps::find_surface_app_by_slug(svc, slug).is_some()
        || store::load_saved_app_by_slug(apps_paths.root(), slug, None).is_ok()
}

fn make_fork_slug(base: &str, suffix_num: Option<u32>) -> String {
    let tail = match suffix_num {
        Some(n) => format!("-fork-{n}"),
        None => "-fork".to_string(),
    };
    let max_prefix = MAX_SLUG_LEN.saturating_sub(tail.len());
    let mut prefix: String = base.chars().take(max_prefix).collect();
    while prefix.ends_with('-') {
        prefix.pop();
    }
    if prefix.is_empty() {
        format!("app{tail}")
    } else {
        format!("{prefix}{tail}")
    }
}

fn resolve_fork_slug(
    svc: &ServiceContext,
    source_slug: &str,
    requested: Option<&str>,
) -> Result<String, WorkspaceAppError> {
    if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        validate_slug(raw)?;
        if slug_exists(svc, raw) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Cannot fork into slug '{raw}': an app with that slug already exists"
            )));
        }
        return Ok(raw.to_string());
    }
    let first = make_fork_slug(source_slug, None);
    if !slug_exists(svc, &first) {
        validate_slug(&first)?;
        return Ok(first);
    }
    for n in 2..=99 {
        let candidate = make_fork_slug(source_slug, Some(n));
        if !slug_exists(svc, &candidate) {
            validate_slug(&candidate)?;
            return Ok(candidate);
        }
    }
    Err(WorkspaceAppError::BadRequest(format!(
        "Could not allocate an unused fork slug for '{source_slug}'; pass --slug <NEW_SLUG>"
    )))
}

fn resolve_fork_title(
    source_title: &str,
    override_title: Option<String>,
) -> Result<String, WorkspaceAppError> {
    if let Some(title) = override_title {
        return normalize_title(Some(title));
    }
    let max_base = MAX_TITLE_LEN.saturating_sub(FORK_TITLE_SUFFIX.len());
    let base: String = source_title.trim().chars().take(max_base).collect();
    normalize_title(Some(format!("{base}{FORK_TITLE_SUFFIX}")))
}

fn caller_visibility(svc: &ServiceContext, caller_tab_id: Option<&str>) -> CallerScopeVisibility {
    match caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) {
        None => CallerScopeVisibility::Owner,
        Some(tab_id) => {
            let team_id = svc
                .mux
                .read()
                .get_tab(tab_id)
                .and_then(|tab| tab.team_id.clone());
            CallerScopeVisibility::Agent {
                tab_id: tab_id.to_string(),
                team_id,
            }
        }
    }
}

fn source_is_visible(saved: &SavedWorkspaceApp, visibility: &CallerScopeVisibility) -> bool {
    std::iter::once(&saved.scope)
        .chain(saved.installed_scopes.iter())
        .any(|s| is_scope_visible(s, visibility))
}

fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cur = path;
    loop {
        if cur.exists() {
            return cur.canonicalize().ok();
        }
        cur = cur.parent()?;
    }
}

fn authorize_agent_fork_dest(
    svc: &ServiceContext,
    tab_id: &str,
    target: &scope::ResolvedTarget,
    dest: &Path,
) -> Result<(), WorkspaceAppError> {
    let Some(anchor) = existing_ancestor(dest) else {
        return Err(WorkspaceAppError::Forbidden(
            "Fork destination must be inside the caller's workspace or AgentPad".into(),
        ));
    };
    let in_workspace = target
        .workspace_cwd
        .as_deref()
        .is_some_and(|root| is_path_within(&anchor, Path::new(root)));
    let in_tab_cwd = target
        .caller_tab_cwd
        .as_deref()
        .is_some_and(|root| is_path_within(&anchor, Path::new(root)));
    let in_agent_pad = crate::service::agent_pad::AgentPad::open(&svc.agent_pad_data_dir, tab_id)
        .ok()
        .is_some_and(|pad| is_path_within(&anchor, pad.path()));
    if !in_workspace && !in_tab_cwd && !in_agent_pad {
        return Err(WorkspaceAppError::Forbidden(
            "Fork destination must be inside the caller's workspace or AgentPad".into(),
        ));
    }
    Ok(())
}

fn resolve_fork_dest(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    target: &scope::ResolvedTarget,
    requested_dir: Option<&str>,
    new_slug: &str,
) -> Result<PathBuf, WorkspaceAppError> {
    let dest = match requested_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if raw.len() > 1024 || raw.contains('\0') || raw.chars().any(char::is_control) {
                return Err(WorkspaceAppError::BadRequest(
                    "Fork destination path is invalid".into(),
                ));
            }
            let candidate = Path::new(raw);
            if candidate
                .components()
                .any(|c| matches!(c, Component::ParentDir))
            {
                return Err(WorkspaceAppError::BadRequest(
                    "Fork destination must not contain '..' path traversal".into(),
                ));
            }
            if candidate.is_absolute() {
                candidate.to_path_buf()
            } else {
                let base = target
                    .caller_tab_cwd
                    .as_deref()
                    .or(target.workspace_cwd.as_deref())
                    .ok_or_else(|| {
                        WorkspaceAppError::BadRequest(
                            "Relative fork destination requires a workspace or tab directory"
                                .into(),
                        )
                    })?;
                Path::new(base).join(candidate)
            }
        }
        None => {
            let base = target
                .workspace_cwd
                .as_deref()
                .or(target.caller_tab_cwd.as_deref())
                .ok_or_else(|| {
                    WorkspaceAppError::BadRequest(
                        "Specify --dir <DEST> because this scope has no workspace directory".into(),
                    )
                })?;
            Path::new(base).join("apps").join(new_slug)
        }
    };

    if let Some(tab_id) = caller_tab_id {
        authorize_agent_fork_dest(svc, tab_id, target, &dest)?;
    }

    if dest.exists() {
        if !dest.is_dir() {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Fork destination '{}' already exists and is not a directory",
                dest.display()
            )));
        }
        let has_entries = fs::read_dir(&dest)
            .map_err(|e| {
                WorkspaceAppError::BadRequest(format!("Fork destination unreadable: {e}"))
            })?
            .next()
            .is_some();
        if has_entries {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Fork destination '{}' already exists and is not empty",
                dest.display()
            )));
        }
    }

    Ok(dest)
}

#[derive(Default)]
struct ForkCopyStats {
    files: usize,
    bytes: u64,
}

fn copy_portable_tree(
    source_root: &Path,
    src_dir: &Path,
    dst_dir: &Path,
    stats: &mut ForkCopyStats,
) -> Result<(), WorkspaceAppError> {
    fs::create_dir_all(dst_dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("create fork directory: {e}")))?;
    let entries = fs::read_dir(src_dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("read source app directory: {e}")))?;
    for entry in entries {
        let entry = entry
            .map_err(|e| WorkspaceAppError::Internal(format!("read source app entry: {e}")))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path)
            .map_err(|e| WorkspaceAppError::Internal(format!("inspect source app entry: {e}")))?;
        if codeterm_util::safe_tree::is_link(&meta) {
            continue;
        }
        if meta.is_dir() {
            if store::is_portable_stripped_dir(&name_str) {
                continue;
            }
            copy_portable_tree(source_root, &src_path, &dst_dir.join(&name), stats)?;
        } else if meta.is_file() {
            if (src_dir == source_root && name_str == store::MANIFEST_FILE)
                || store::is_portable_stripped_file(&name_str)
            {
                continue;
            }
            stats.files = stats.files.saturating_add(1);
            if stats.files > store::MAX_SAVE_FILES {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Forked app exceeds the {}-file limit",
                    store::MAX_SAVE_FILES
                )));
            }
            stats.bytes = stats.bytes.saturating_add(meta.len());
            if stats.bytes > store::MAX_SAVE_BYTES {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Forked app exceeds the {} MiB size limit",
                    store::MAX_SAVE_BYTES / (1024 * 1024)
                )));
            }
            fs::copy(&src_path, dst_dir.join(&name)).map_err(|e| {
                WorkspaceAppError::Internal(format!("copy app file {}: {e}", src_path.display()))
            })?;
        }
    }
    Ok(())
}

fn sanitize_fork_backend(
    backend: Option<&AppBackendSpec>,
    canonical_source: &Path,
) -> Option<AppBackendSpec> {
    backend.map(|orig| {
        let mut spec = orig.clone();
        if let Some(raw_cwd) = spec.cwd.as_deref() {
            let cwd_path = Path::new(raw_cwd);
            if cwd_path.is_absolute() {
                if let Ok(canon_cwd) = cwd_path.canonicalize() {
                    if canon_cwd == canonical_source {
                        spec.cwd = Some(".".to_string());
                    } else if let Ok(rel) = canon_cwd.strip_prefix(canonical_source) {
                        spec.cwd = Some(rel.to_string_lossy().replace('\\', "/"));
                    }
                }
            }
        }
        let mut safe_env = BTreeMap::new();
        for (key, value) in &spec.env {
            if is_safe_portable_env_key(key) && detect_app_secret(value).is_none() {
                safe_env.insert(key.clone(), value.clone());
            }
        }
        spec.env = safe_env;
        spec
    })
}

impl WorkspaceAppsRegistry {
    pub fn fork(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: ForkWorkspaceAppRequest,
        api_port: u16,
    ) -> Result<ForkWorkspaceAppResponse, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        if builtin_apps::is_builtin_slug(&req.slug) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Built-in app '{}' cannot be forked",
                req.slug
            )));
        }
        if let Some(entry) = surface_apps::find_surface_app_by_slug(svc, &req.slug) {
            return Err(surface_apps::unsupported_surface_verb_error(
                &entry.plugin_id,
                &entry.saved.slug,
            ));
        }

        let apps_paths = super::paths::AppsPaths::from_service(svc);
        let source_saved = match core_apps::find_core_app_by_slug(svc, &req.slug) {
            Some(saved) => saved,
            None => match plugin_apps::find_plugin_app_by_slug(svc, &req.slug) {
                Some((_, saved, _)) => saved,
                None => {
                    store::load_saved_app_with_dir(
                        apps_paths.root(),
                        &req.slug,
                        req.workspace_id.as_deref(),
                    )?
                    .1
                }
            },
        };

        let visibility = caller_visibility(svc, caller_tab_id);
        if !source_is_visible(&source_saved, &visibility) {
            return Err(WorkspaceAppError::Forbidden(format!(
                "App '{}' is not visible to this caller's scope",
                req.slug
            )));
        }

        enum ForkOrigin {
            Dir {
                canonical_source: PathBuf,
                entry: String,
            },
            Core {
                slug: String,
                entry: String,
            },
        }

        let origin = match &source_saved.source {
            WorkspaceAppSource::Core { slug, entry } => ForkOrigin::Core {
                slug: slug.clone(),
                entry: validate_entry(entry)?,
            },
            WorkspaceAppSource::Dir { path, entry } => {
                let entry = validate_entry(entry)?;
                let source_path = PathBuf::from(path);
                if !source_path.is_dir() {
                    return Err(WorkspaceAppError::NotFound(format!(
                        "Source directory for app '{}' is missing on disk",
                        req.slug
                    )));
                }
                let canonical_source = source_path.canonicalize().map_err(|e| {
                    WorkspaceAppError::Internal(format!("canonicalize source app directory: {e}"))
                })?;
                codeterm_util::safe_tree::refuse_linked_ancestors(&canonical_source)
                    .map_err(WorkspaceAppError::Forbidden)?;
                ForkOrigin::Dir {
                    canonical_source,
                    entry,
                }
            }
            _ => {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "App '{}' cannot be forked because it is not directory-backed",
                    req.slug
                )));
            }
        };

        let effective_scope = match req.scope {
            Some(scope) => Some(scope),
            None if caller_tab_id.is_none() => Some(AppScope::General),
            None => None,
        };
        let target = scope::resolve_open_target(
            svc,
            caller_tab_id,
            effective_scope,
            req.workspace_id.as_deref(),
        )?;

        let new_slug = resolve_fork_slug(svc, &source_saved.slug, req.new_slug.as_deref())?;
        let title = resolve_fork_title(&source_saved.title, req.title)?;
        let requested_dir = req.dir.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let dest_dir = match (&origin, requested_dir) {
            (ForkOrigin::Core { .. }, None) => {
                let dir = store::global_saved_app_dir(apps_paths.root(), &new_slug)?;
                if dir.exists() {
                    if !dir.is_dir() {
                        return Err(WorkspaceAppError::BadRequest(format!(
                            "Fork destination '{}' already exists and is not a directory",
                            dir.display()
                        )));
                    }
                    let has_entries = fs::read_dir(&dir)
                        .map_err(|e| {
                            WorkspaceAppError::BadRequest(format!(
                                "Fork destination unreadable: {e}"
                            ))
                        })?
                        .next()
                        .is_some();
                    if has_entries {
                        return Err(WorkspaceAppError::BadRequest(format!(
                            "Fork destination '{}' already exists and is not empty",
                            dir.display()
                        )));
                    }
                }
                dir
            }
            _ => resolve_fork_dest(svc, caller_tab_id, &target, requested_dir, &new_slug)?,
        };
        let dest_created = !dest_dir.exists();
        if dest_created {
            fs::create_dir_all(&dest_dir).map_err(|e| {
                WorkspaceAppError::Internal(format!("create fork destination directory: {e}"))
            })?;
        }
        let mut guard = CreatedDirGuard::new(dest_dir.clone(), dest_created);
        let canonical_dest = dest_dir.canonicalize().map_err(|e| {
            WorkspaceAppError::Internal(format!("canonicalize fork destination directory: {e}"))
        })?;

        let (entry, backend) = match origin {
            ForkOrigin::Core { slug, entry } => {
                core_apps::extract_core_app_files(&slug, &canonical_dest)?;
                (entry, None)
            }
            ForkOrigin::Dir {
                canonical_source,
                entry,
            } => {
                if canonical_dest == canonical_source
                    || canonical_dest.starts_with(&canonical_source)
                    || canonical_source.starts_with(&canonical_dest)
                {
                    return Err(WorkspaceAppError::BadRequest(
                        "Fork destination must not overlap the source app directory".into(),
                    ));
                }
                let mut stats = ForkCopyStats::default();
                copy_portable_tree(
                    &canonical_source,
                    &canonical_source,
                    &canonical_dest,
                    &mut stats,
                )?;
                let backend =
                    sanitize_fork_backend(source_saved.backend.as_ref(), &canonical_source);
                (entry, backend)
            }
        };

        let now = now_epoch_ms();
        let display_dest = clean_display_path(&canonical_dest);
        let fork_manifest = SavedWorkspaceApp {
            id: new_app_id(),
            slug: new_slug.clone(),
            workspace_id: target.workspace_id.clone(),
            scope: target.scope.clone(),
            installed_scopes: vec![target.scope.clone()],
            bundled_by_team: None,
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            core: false,
            audience: None,
            title,
            description: source_saved.description.clone(),
            icon: source_saved.icon.clone(),
            open_handles: source_saved.open_handles.clone(),
            opens: source_saved.opens.clone(),
            embeds: source_saved.embeds.clone(),
            when: source_saved.when.clone(),
            cli: source_saved.cli.clone(),
            skill: source_saved.skill.clone(),
            forked_from: Some(AppForkProvenance {
                slug: source_saved.slug.clone(),
                revision: source_saved.revision.max(1),
            }),
            imported_from: None,
            revision: 1,
            source: WorkspaceAppSource::Dir {
                path: display_dest.clone(),
                entry,
            },
            backend,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: now,
            updated_at: now,
        };

        let saved_app = store::save_url_app(apps_paths.root(), fork_manifest)?;
        guard.disarm();
        emit_apps_changed(svc, &target.workspace_id);
        super::mem_index::refresh(svc);

        let instance = if req.launch {
            Some(self.launch(
                svc,
                caller_tab_id,
                LaunchWorkspaceAppRequest {
                    workspace_id:
                        (!target.workspace_id.is_empty()).then_some(target.workspace_id.clone()),
                    scope: Some(target.scope),
                    slug: new_slug,
                    url: None,
                },
                api_port,
            )?)
        } else {
            None
        };

        Ok(ForkWorkspaceAppResponse {
            saved_app,
            dir: display_dest,
            instance,
        })
    }
}

#[cfg(test)]
mod tests;
