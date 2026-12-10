use std::fs;
use std::path::Path;

use serde_json::{json, Value};

use super::channel_apps;
use super::core_apps;
use super::registry::WorkspaceAppsRegistry;
use super::surface_apps;
use super::types::{
    AppChannelCatalogState, AppChannelCatalogStatus, AppScope, AvailableChannelApp,
    CapabilityAppEntry, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource,
};
use super::validation::{is_path_within, validate_slug};
use crate::multiplexer::types::AgentRole;
use crate::service::ServiceContext;

pub const MAX_CAPABILITY_APPS: usize = 64;
const MAX_CAPABILITY_SCOPES: usize = 16;
const MAX_CAPABILITY_RUNNING: usize = 16;
const MAX_SKILL_DOC_BYTES: u64 = 256 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallerScopeVisibility {
    Owner,
    General,
    Agent {
        tab_id: String,
        team_id: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveAppRef {
    pub app_id: String,
    pub slug: String,
    pub scope: AppScope,
}

pub fn format_scope_label(scope: &AppScope) -> String {
    match scope {
        AppScope::General => "general".to_string(),
        AppScope::Team { team_id } => format!("team:{team_id}"),
        AppScope::Tab { tab_id } => format!("tab:{tab_id}"),
    }
}

pub fn is_scope_visible(scope: &AppScope, visibility: &CallerScopeVisibility) -> bool {
    match visibility {
        CallerScopeVisibility::Owner => true,
        CallerScopeVisibility::General => matches!(scope, AppScope::General),
        CallerScopeVisibility::Agent { tab_id, team_id } => match scope {
            AppScope::General => true,
            AppScope::Team { team_id: app_team } => team_id.as_deref() == Some(app_team.as_str()),
            AppScope::Tab { tab_id: app_tab } => app_tab == tab_id,
        },
    }
}

pub(crate) fn effective_visible_scopes(
    saved: &SavedWorkspaceApp,
    visibility: &CallerScopeVisibility,
) -> Vec<String> {
    let mut scopes = Vec::new();
    for scope in super::scope::effective_installed_scopes(saved) {
        if !is_scope_visible(scope, visibility) {
            continue;
        }
        let label = format_scope_label(scope);
        if !scopes.contains(&label) {
            if scopes.len() >= MAX_CAPABILITY_SCOPES {
                break;
            }
            scopes.push(label);
        }
    }
    scopes
}

pub fn project_capability_apps(
    saved: &[SavedWorkspaceApp],
    active: &[ActiveAppRef],
    visibility: &CallerScopeVisibility,
) -> Vec<CapabilityAppEntry> {
    let mut entries = Vec::new();
    for app in saved {
        let installed_scopes = effective_visible_scopes(app, visibility);
        if installed_scopes.is_empty() {
            continue;
        }
        let mut running = Vec::new();
        for inst in active {
            if inst.slug != app.slug || !is_scope_visible(&inst.scope, visibility) {
                continue;
            }
            if !running.contains(&inst.app_id) {
                if running.len() >= MAX_CAPABILITY_RUNNING {
                    break;
                }
                running.push(inst.app_id.clone());
            }
        }
        let is_bundled = app.bundled_by_team.is_some() || app.bundled_by_plugin.is_some();
        let is_builtin = matches!(app.source, WorkspaceAppSource::Builtin { .. });
        let is_core = app.core || matches!(app.source, WorkspaceAppSource::Core { .. });
        let is_surface = matches!(app.source, WorkspaceAppSource::Surface { .. });
        let editable = !is_bundled && !is_builtin && !is_core && !is_surface;
        let fork_hint = ((app.bundled_by_plugin.is_some() || is_core) && !is_surface)
            .then(|| format!("domios app fork {}", app.slug));
        let launch = if is_surface {
            format!("domios app open {} [--url <url>]", app.slug)
        } else {
            format!("domios app launch {} --scope team|general|tab", app.slug)
        };
        let run = app
            .cli
            .as_ref()
            .and_then(|cli| cli.entry.as_deref())
            .map(|_| format!("domios app run {} --help", app.slug));
        entries.push(CapabilityAppEntry {
            slug: app.slug.clone(),
            title: app.title.clone(),
            description: app.description.clone(),
            installed: true,
            core: is_core,
            audience: app.audience,
            channel: None,
            plugin_id: app.bundled_by_plugin.clone(),
            has_backend: app.backend.is_some(),
            sensitive_permissions: Vec::new(),
            when: app.when.clone(),
            opens: app.opens.clone(),
            embeds: app.embeds.iter().map(|embed| embed.id.clone()).collect(),
            installed_scopes,
            running,
            cli: app.cli.clone(),
            run,
            skill: app.skill.clone(),
            editable,
            fork_hint,
            forked_from: app.forked_from.clone(),
            install: None,
            launch,
        });
    }
    entries.sort_by(|a, b| a.slug.cmp(&b.slug));
    entries.truncate(MAX_CAPABILITY_APPS);
    entries
}

pub fn project_available_capability_apps(
    available: &[AvailableChannelApp],
    caller_is_worker: bool,
) -> Vec<CapabilityAppEntry> {
    let mut entries: Vec<CapabilityAppEntry> =
        channel_apps::filter_for_capabilities_audience(available, caller_is_worker)
            .into_iter()
            .filter(|app| app.compatible)
            .map(|app| CapabilityAppEntry {
                slug: app.slug.clone(),
                title: app.title.clone(),
                description: app.description.clone(),
                installed: false,
                core: false,
                audience: app.audience,
                channel: Some(app.channel.clone()),
                plugin_id: Some(app.plugin_id.clone()),
                has_backend: app.has_backend,
                sensitive_permissions: app.sensitive_permissions.clone(),
                when: app.when.clone(),
                opens: app.opens.clone(),
                embeds: Vec::new(),
                installed_scopes: Vec::new(),
                running: Vec::new(),
                cli: None,
                run: None,
                skill: None,
                editable: false,
                fork_hint: None,
                forked_from: None,
                install: Some(channel_apps::install_command_for_channel_app(
                    &app.slug, false,
                )),
                launch: String::new(),
            })
            .collect();
    entries.sort_by(|a, b| a.slug.cmp(&b.slug));
    entries
}

impl WorkspaceAppsRegistry {
    pub fn capabilities_projection(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
    ) -> Vec<CapabilityAppEntry> {
        self.capabilities_projection_with_channel_status(svc, caller_tab_id)
            .0
    }

    pub fn capabilities_projection_with_channel_status(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
    ) -> (Vec<CapabilityAppEntry>, Option<AppChannelCatalogStatus>) {
        let (visibility, caller_is_worker) =
            match caller_tab_id.map(str::trim).filter(|id| !id.is_empty()) {
                None => (CallerScopeVisibility::Owner, false),
                Some(tab_id) => {
                    let mux = svc.mux.read();
                    let resolved = mux
                        .resolve_tab_id(tab_id)
                        .unwrap_or_else(|| tab_id.to_string());
                    let tab = mux.get_tab(&resolved);
                    let team_id = tab.and_then(|t| t.team_id.clone());
                    let worker = tab.is_some_and(|t| t.role == Some(AgentRole::Worker));
                    (
                        CallerScopeVisibility::Agent {
                            tab_id: resolved,
                            team_id,
                        },
                        worker,
                    )
                }
            };

        self.capabilities_projection_for_visibility(svc, &visibility, true, caller_is_worker)
    }

    pub fn mesh_capabilities_projection(&self, svc: &ServiceContext) -> Vec<CapabilityAppEntry> {
        self.capabilities_projection_for_visibility(
            svc,
            &CallerScopeVisibility::General,
            false,
            false,
        )
        .0
    }

    fn capabilities_projection_for_visibility(
        &self,
        svc: &ServiceContext,
        visibility: &CallerScopeVisibility,
        include_channel_available: bool,
        caller_is_worker: bool,
    ) -> (Vec<CapabilityAppEntry>, Option<AppChannelCatalogStatus>) {
        let mut active_refs: Vec<ActiveAppRef> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .filter_map(|entry| {
                    let slug = entry.instance.slug.as_ref()?;
                    Some(ActiveAppRef {
                        app_id: entry.instance.app_id.clone(),
                        slug: slug.clone(),
                        scope: entry.instance.scope.clone(),
                    })
                })
                .collect()
        };
        for inst in surface_apps::list_active_surface_apps(svc) {
            if let Some(slug) = inst.slug {
                active_refs.push(ActiveAppRef {
                    app_id: inst.app_id,
                    slug,
                    scope: inst.scope,
                });
            }
        }

        let combined_saved = core_apps::collect_all_saved_apps(svc);

        let mut entries = project_capability_apps(&combined_saved, &active_refs, visibility);
        let mut channel_status = None;
        if include_channel_available {
            let listing = channel_apps::list_official_channel_apps(svc, &combined_saved);
            let available_entries =
                project_available_capability_apps(&listing.available, caller_is_worker);
            let remaining = MAX_CAPABILITY_APPS.saturating_sub(entries.len());
            entries.extend(available_entries.into_iter().take(remaining));
            if !caller_is_worker && listing.status.state != AppChannelCatalogState::Ready {
                channel_status = Some(listing.status);
            }
        }
        (entries, channel_status)
    }

    pub fn read_app_docs(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        raw_slug: &str,
    ) -> Result<Value, WorkspaceAppError> {
        let slug = raw_slug.trim().to_ascii_lowercase();
        validate_slug(&slug)?;
        let visibility = match caller_tab_id.map(str::trim).filter(|id| !id.is_empty()) {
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
        };

        let saved = core_apps::collect_all_saved_apps(svc);
        let app = saved
            .iter()
            .find(|candidate| candidate.slug == slug)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{slug}' not found.")))?;
        if effective_visible_scopes(app, &visibility).is_empty() {
            return Err(WorkspaceAppError::Forbidden(format!(
                "App '{slug}' is not visible in your scope."
            )));
        }

        let content = read_skill_doc_for_app(svc, app)?.ok_or_else(|| {
            WorkspaceAppError::NotFound(format!(
                "App '{slug}' does not bundle a SKILL.md document."
            ))
        })?;
        let mut response = json!({
            "slug": app.slug,
            "title": app.title,
            "content": content,
        });
        if let Some(cli) = &app.cli {
            if cli.entry.is_some() {
                response["cli"] = json!(cli);
                response["run"] = json!(format!("domios app run {} --help", app.slug));
            }
        }
        Ok(response)
    }

    pub fn read_app_embeds(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        raw_slug: &str,
    ) -> Result<Value, WorkspaceAppError> {
        let slug = raw_slug.trim().to_ascii_lowercase();
        validate_slug(&slug)?;
        let visibility = match caller_tab_id.map(str::trim).filter(|id| !id.is_empty()) {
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
        };

        let saved = core_apps::collect_all_saved_apps(svc);
        let app = saved
            .iter()
            .find(|candidate| candidate.slug == slug)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{slug}' not found.")))?;
        if effective_visible_scopes(app, &visibility).is_empty() {
            return Err(WorkspaceAppError::Forbidden(format!(
                "App '{slug}' is not visible in your scope."
            )));
        }

        Ok(json!({
            "slug": app.slug,
            "title": app.title,
            "embeds": app.embeds,
        }))
    }
}

fn read_contained_skill_file(root: &Path) -> Result<Option<String>, WorkspaceAppError> {
    let candidate = root.join("SKILL.md");
    if !candidate.exists() {
        return Ok(None);
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|_| WorkspaceAppError::NotFound("App directory is not accessible.".to_string()))?;
    let canon_file = fs::canonicalize(&candidate)
        .map_err(|_| WorkspaceAppError::NotFound("App SKILL.md is not accessible.".to_string()))?;
    if !is_path_within(&canon_file, &canon_root) || !canon_file.is_file() {
        return Err(WorkspaceAppError::Forbidden(
            "App SKILL.md escapes its bundle directory.".to_string(),
        ));
    }
    let meta = fs::metadata(&canon_file)
        .map_err(|err| WorkspaceAppError::Internal(format!("stat SKILL.md: {err}")))?;
    if meta.len() > MAX_SKILL_DOC_BYTES {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App SKILL.md exceeds the {} KiB limit.",
            MAX_SKILL_DOC_BYTES / 1024
        )));
    }
    let text = fs::read_to_string(&canon_file)
        .map_err(|err| WorkspaceAppError::Internal(format!("read SKILL.md: {err}")))?;
    Ok(Some(text))
}

const SKILL_PREVIEW_MAX_LINES: usize = 6;
const SKILL_PREVIEW_MAX_CHARS: usize = 600;

/// Extracts the opening lines of a bundled `SKILL.md` for package import previews,
/// honoring the same size ceiling as `read_app_docs`.
pub(crate) fn skill_doc_preview_from_bytes(bytes: &[u8]) -> Option<String> {
    if bytes.len() as u64 > MAX_SKILL_DOC_BYTES {
        return None;
    }
    let raw = std::str::from_utf8(bytes).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    let mut lines = Vec::new();
    let mut total_chars = 0usize;
    let mut truncated = false;
    for line in trimmed.lines() {
        let clean = line.trim_end();
        if clean.trim().is_empty() {
            continue;
        }
        if lines.len() >= SKILL_PREVIEW_MAX_LINES {
            truncated = true;
            break;
        }
        let extra = usize::from(!lines.is_empty());
        let remaining = SKILL_PREVIEW_MAX_CHARS.saturating_sub(total_chars + extra);
        if remaining == 0 {
            truncated = true;
            break;
        }
        let line_chars = clean.chars().count();
        if line_chars > remaining {
            let cut: String = clean.chars().take(remaining.saturating_sub(1)).collect();
            lines.push(format!("{}…", cut.trim_end()));
            truncated = false;
            break;
        }
        total_chars += extra + line_chars;
        lines.push(clean.to_string());
    }
    if lines.is_empty() {
        return None;
    }
    if truncated {
        if let Some(last) = lines.last_mut() {
            if !last.ends_with('…') {
                last.push('…');
            }
        }
    }
    Some(lines.join("\n"))
}

fn read_skill_doc_for_app(
    svc: &ServiceContext,
    app: &SavedWorkspaceApp,
) -> Result<Option<String>, WorkspaceAppError> {
    if matches!(app.source, WorkspaceAppSource::Core { .. }) {
        return Ok(core_apps::skill_markdown(&app.slug).map(str::to_owned));
    }
    if let WorkspaceAppSource::Dir { path, .. } = &app.source {
        if let Some(text) = read_contained_skill_file(Path::new(path))? {
            return Ok(Some(text));
        }
    }
    let catalog_dir = super::paths::AppsPaths::from_service(svc).saved_app_dir(&app.slug)?;
    read_contained_skill_file(&catalog_dir)
}

#[cfg(test)]
mod tests;
