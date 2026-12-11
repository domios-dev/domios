use std::collections::HashMap;
use std::sync::Arc;

use codeterm_browser::BrowserStatus;
use codeterm_plugin::surfaces::{SurfaceDecl, SurfaceRegistryHandle};
use serde_json::{json, Value};

use super::registry::emit_apps_changed;
use super::scope;
use super::types::{
    ActiveAppInstance, AppCliSpec, AppScope, LaunchWorkspaceAppRequest, SavedWorkspaceApp,
    WorkspaceAppError, WorkspaceAppSource, WorkspaceAppStateResponse,
    WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::validate_slug;
use crate::agent_commands::AgentCommandRegistryHandle;
use crate::multiplexer::types::Tab;
use crate::service::surface::{
    block_on_runtime, surface_renderable, tab_has_owner_identity, SurfaceError, SurfaceOpenRequest,
    SurfaceRuntimeRegistry, SurfaceState,
};
use crate::service::ServiceContext;
use crate::view_host::ViewRegistryHandle;

pub const SURFACE_APP_ID_PREFIX: &str = "surface:";
const MAX_DESCRIPTION_CHARS: usize = 240;
const MAX_WHEN_PHRASES: usize = 16;
const MAX_WHEN_CHARS: usize = 120;

pub fn surface_app_id(tab_id: &str) -> String {
    format!("{SURFACE_APP_ID_PREFIX}{tab_id}")
}

pub fn parse_surface_app_id(app_id: &str) -> Option<&str> {
    app_id
        .strip_prefix(SURFACE_APP_ID_PREFIX)
        .filter(|tab_id| !tab_id.is_empty())
}

pub fn unsupported_surface_verb_error(plugin_id: &str, slug: &str) -> WorkspaceAppError {
    WorkspaceAppError::BadRequest(format!(
        "Native surface app '{slug}' is managed by its plugin; use `domios plugin {plugin_id}`."
    ))
}

pub fn reject_if_surface_app(svc: &ServiceContext, app_id: &str) -> Result<(), WorkspaceAppError> {
    if parse_surface_app_id(app_id).is_some() {
        let (plugin_id, slug) = lookup_surface_plugin_and_slug(svc, app_id)?;
        return Err(unsupported_surface_verb_error(&plugin_id, &slug));
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SurfaceCatalogInput {
    pub plugin_id: String,
    pub plugin_display_name: String,
    pub plugin_description: Option<String>,
    pub plugin_keywords: Vec<String>,
    pub decl: SurfaceDecl,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SurfaceCatalogEntry {
    pub saved: SavedWorkspaceApp,
    pub decl: SurfaceDecl,
    pub plugin_id: String,
    pub plugin_display_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenSurfaceTab {
    pub tab_id: String,
    pub workspace_id: String,
    pub plugin_id: String,
    pub surface_id: String,
    pub owner_tab_id: Option<String>,
    pub last_active_at_ms: u64,
    pub closed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SurfaceOpenDecision {
    Reuse { tab_id: String },
    OpenNew,
}

fn tab_activity_ms(tab: &Tab) -> u64 {
    tab.last_active_at_ms
        .unwrap_or(0)
        .max(tab.last_opened_at_ms.unwrap_or(0))
        .max(tab.created_at_ms)
}

/// Agent callers reuse only their own surface tab; owner callers focus the most recently active
/// running surface tab in the target workspace (including agent-owned tabs).
pub fn decide_surface_open(
    open_tabs: &[OpenSurfaceTab],
    plugin_id: &str,
    surface_id: &str,
    caller_tab_id: Option<&str>,
    target_workspace_id: &str,
) -> SurfaceOpenDecision {
    let matching = open_tabs
        .iter()
        .filter(|tab| !tab.closed && tab.plugin_id == plugin_id && tab.surface_id == surface_id);
    let pick_most_recent = |a: &&OpenSurfaceTab, b: &&OpenSurfaceTab| {
        a.last_active_at_ms
            .cmp(&b.last_active_at_ms)
            .then_with(|| a.tab_id.cmp(&b.tab_id))
    };
    let existing = match caller_tab_id {
        Some(caller) => matching
            .filter(|tab| tab.owner_tab_id.as_deref() == Some(caller))
            .max_by(pick_most_recent)
            .map(|tab| tab.tab_id.clone()),
        None => matching
            .filter(|tab| target_workspace_id.is_empty() || tab.workspace_id == target_workspace_id)
            .max_by(pick_most_recent)
            .map(|tab| tab.tab_id.clone()),
    };
    match existing {
        Some(tab_id) => SurfaceOpenDecision::Reuse { tab_id },
        None => SurfaceOpenDecision::OpenNew,
    }
}

pub fn resolve_surface_slug(
    plugin_id: &str,
    surface_id: &str,
    count_for_surface_id: usize,
) -> Option<String> {
    if count_for_surface_id == 1 && validate_slug(surface_id).is_ok() {
        return Some(surface_id.to_string());
    }
    let qualified = format!("{plugin_id}-{surface_id}");
    if validate_slug(&qualified).is_ok() {
        return Some(qualified);
    }
    None
}

fn bounded_description(raw: Option<&str>, fallback_title: &str) -> String {
    let cleaned = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect::<String>()
        })
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("Native {fallback_title} surface"));
    if cleaned.chars().count() <= MAX_DESCRIPTION_CHARS {
        return cleaned;
    }
    let mut out: String = cleaned.chars().take(MAX_DESCRIPTION_CHARS - 1).collect();
    while out.ends_with(char::is_whitespace) {
        out.pop();
    }
    out.push('\u{2026}');
    out
}

fn bounded_when_phrases(keywords: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in keywords {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.chars().any(char::is_control)
            || trimmed.chars().count() > MAX_WHEN_CHARS
        {
            continue;
        }
        if !out.iter().any(|existing: &String| existing == trimmed) {
            out.push(trimmed.to_string());
            if out.len() >= MAX_WHEN_PHRASES {
                break;
            }
        }
    }
    out
}

pub fn build_surface_catalog(
    inputs: &[SurfaceCatalogInput],
    general_workspace_id: &str,
) -> Vec<SurfaceCatalogEntry> {
    let mut surface_id_counts: HashMap<&str, usize> = HashMap::new();
    for input in inputs {
        *surface_id_counts.entry(input.decl.id.as_str()).or_insert(0) += 1;
    }
    let mut entries = Vec::new();
    for input in inputs {
        let count = surface_id_counts
            .get(input.decl.id.as_str())
            .copied()
            .unwrap_or(1);
        let Some(slug) = resolve_surface_slug(&input.plugin_id, &input.decl.id, count) else {
            continue;
        };
        let description =
            bounded_description(input.plugin_description.as_deref(), &input.decl.title);
        let icon = input
            .decl
            .icon
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("globe")
            .to_ascii_lowercase();
        let saved = SavedWorkspaceApp {
            id: format!("surface:{}:{}", input.plugin_id, input.decl.id),
            slug,
            workspace_id: general_workspace_id.to_string(),
            scope: AppScope::General,
            installed_scopes: vec![AppScope::General],
            bundled_by_team: None,
            bundled_by_plugin: Some(input.plugin_id.clone()),
            bundled_by_plugin_name: Some(input.plugin_display_name.clone()),
            channel_version: None,
            core: false,
            audience: None,
            title: input.decl.title.clone(),
            description,
            icon,
            open_handles: Vec::new(),
            opens: Vec::new(),
            embeds: Vec::new(),
            when: bounded_when_phrases(&input.plugin_keywords),
            cli: Some(AppCliSpec {
                command: format!("domios plugin {}", input.plugin_id),
                entry: None,
                runtime: None,
                help: Some(format!("domios plugin {} help", input.plugin_id)),
            }),
            skill: None,
            forked_from: None,
            imported_from: None,
            revision: 1,
            source: WorkspaceAppSource::Surface {
                plugin_id: input.plugin_id.clone(),
                surface_id: input.decl.id.clone(),
                tab_id: None,
            },
            backend: None,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 0,
            updated_at: 0,
        };
        entries.push(SurfaceCatalogEntry {
            saved,
            decl: input.decl.clone(),
            plugin_id: input.plugin_id.clone(),
            plugin_display_name: input.plugin_display_name.clone(),
        });
    }
    entries.sort_by(|a, b| a.saved.slug.cmp(&b.saved.slug));
    entries
}

pub fn build_surface_state_value(
    plugin_id: &str,
    surface_id: &str,
    tab_id: &str,
    workspace_id: &str,
    owner_tab_id: Option<&str>,
    browser_status: BrowserStatus,
    runtime_state: Option<&SurfaceState>,
) -> Value {
    let (status_label, status_error) = match browser_status {
        BrowserStatus::Closed => ("closed", None),
        BrowserStatus::Running => ("running", None),
        BrowserStatus::NeedsBrowser => ("needs_browser", None),
        BrowserStatus::Error(reason) => ("error", Some(reason)),
    };
    let mut payload = json!({
        "kind": "surface",
        "plugin_id": plugin_id,
        "surface_id": surface_id,
        "tab_id": tab_id,
        "workspace_id": workspace_id,
        "owner_tab_id": owner_tab_id,
        "status": status_label,
        "url": runtime_state.map(|s| s.url.as_str()).unwrap_or(""),
        "title": runtime_state.map(|s| s.title.as_str()).unwrap_or(""),
        "profile": runtime_state.map(|s| s.profile.as_str()).unwrap_or(""),
        "profiles": runtime_state.map(|s| s.profiles.clone()).unwrap_or_default(),
        "activity": runtime_state.map(|s| s.activity.as_str()).unwrap_or(""),
        "actor": runtime_state.map(|s| s.actor.as_str()).unwrap_or(""),
        "needs_human": runtime_state.map(|s| s.needs_human.as_str()).unwrap_or("none"),
        "viewport_owner": runtime_state.and_then(|s| s.viewport_owner.as_deref()),
    });
    if let Some(error) = status_error {
        payload["error"] = json!(error);
    }
    payload
}

fn collect_surface_catalog_entries(svc: &ServiceContext) -> Vec<SurfaceCatalogEntry> {
    let Some(surface_registry) = svc.try_ext::<SurfaceRegistryHandle>() else {
        return Vec::new();
    };
    let runtimes = svc
        .try_ext::<Arc<SurfaceRuntimeRegistry>>()
        .map(|reg| reg.runtime_names())
        .unwrap_or_default();
    let view_registry = svc.try_ext::<ViewRegistryHandle>();
    let agent_commands = svc.try_ext::<AgentCommandRegistryHandle>();

    let mut inputs = Vec::new();
    let mut plugin_ids = surface_registry.ids();
    plugin_ids.sort();
    for plugin_id in plugin_ids {
        let Some(surfaces) = surface_registry.get(&plugin_id) else {
            continue;
        };
        let view_registered = view_registry.is_some_and(|reg| reg.get(&plugin_id).is_some());
        let catalog = agent_commands
            .and_then(|reg| reg.get(&plugin_id))
            .and_then(|handler| handler.catalog());
        let plugin_display_name = catalog
            .as_ref()
            .map(|c| c.display_name.clone())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| plugin_id.clone());
        let plugin_description = catalog.as_ref().and_then(|c| c.description.clone());
        let plugin_keywords = catalog
            .as_ref()
            .map(|c| c.keywords.clone())
            .unwrap_or_default();
        for decl in surfaces.iter() {
            if !surface_renderable(decl, view_registered, &runtimes) {
                continue;
            }
            inputs.push(SurfaceCatalogInput {
                plugin_id: plugin_id.clone(),
                plugin_display_name: plugin_display_name.clone(),
                plugin_description: plugin_description.clone(),
                plugin_keywords: plugin_keywords.clone(),
                decl: decl.clone(),
            });
        }
    }
    if inputs.is_empty() {
        return Vec::new();
    }
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    let mut entries = build_surface_catalog(&inputs, &general_ws_id);
    let overrides = super::scope_visibility::load_service_overrides(svc);
    for entry in &mut entries {
        entry.saved.installed_scopes =
            super::scope_visibility::resolve_scopes_for_slug(&overrides, &entry.saved.slug);
    }
    entries
}

pub fn list_surface_saved_apps(svc: &ServiceContext) -> Vec<SavedWorkspaceApp> {
    collect_surface_catalog_entries(svc)
        .into_iter()
        .map(|entry| entry.saved)
        .collect()
}

pub fn find_surface_app_by_slug(svc: &ServiceContext, slug: &str) -> Option<SurfaceCatalogEntry> {
    collect_surface_catalog_entries(svc)
        .into_iter()
        .find(|entry| entry.saved.slug == slug)
}

fn scope_for_surface_tab(tab: &Tab) -> AppScope {
    if let Some(owner_id) = tab.parent_tab_id.as_ref() {
        return AppScope::Tab {
            tab_id: owner_id.clone(),
        };
    }
    if let Some(team_id) = tab.team_id.as_ref().filter(|id| !id.trim().is_empty()) {
        return AppScope::Team {
            team_id: team_id.clone(),
        };
    }
    AppScope::General
}

fn build_active_instance_for_tab(
    svc: &ServiceContext,
    tab: &Tab,
    workspace_id: String,
    owner_title: Option<String>,
    catalog: &SurfaceCatalogEntry,
) -> ActiveAppInstance {
    let runtimes = svc.try_ext::<Arc<SurfaceRuntimeRegistry>>();
    let browser_status = runtimes
        .map(|reg| reg.browser_status(&tab.id))
        .unwrap_or(BrowserStatus::Closed);
    let runtime_state = runtimes.and_then(|reg| reg.surface_state(&tab.id));
    let state = build_surface_state_value(
        &catalog.plugin_id,
        &catalog.decl.id,
        &tab.id,
        &workspace_id,
        tab.parent_tab_id.as_deref(),
        browser_status,
        runtime_state.as_ref(),
    );
    ActiveAppInstance {
        app_id: surface_app_id(&tab.id),
        slug: Some(catalog.saved.slug.clone()),
        workspace_id,
        scope: scope_for_surface_tab(tab),
        bundled_by_team: None,
        bundled_by_plugin: catalog.saved.bundled_by_plugin.clone(),
        bundled_by_plugin_name: catalog.saved.bundled_by_plugin_name.clone(),
        core: false,
        audience: None,
        title: tab.title.clone(),
        description: catalog.saved.description.clone(),
        icon: catalog.saved.icon.clone(),
        open_handles: Vec::new(),
        opens: Vec::new(),
        embeds: Vec::new(),
        when: catalog.saved.when.clone(),
        cli: catalog.saved.cli.clone(),
        skill: None,
        forked_from: None,
        saved: true,
        source: WorkspaceAppSource::Surface {
            plugin_id: catalog.plugin_id.clone(),
            surface_id: catalog.decl.id.clone(),
            tab_id: Some(tab.id.clone()),
        },
        backend: None,
        backend_runtime: None,
        serve_url: String::new(),
        frame_url: String::new(),
        controller_tab_id: tab.parent_tab_id.clone(),
        controller_tab_title: owner_title,
        revision: 1,
        state: Some(state),
        created_at: tab_activity_ms(tab),
    }
}

pub fn list_active_surface_apps(svc: &ServiceContext) -> Vec<ActiveAppInstance> {
    let catalog = collect_surface_catalog_entries(svc);
    if catalog.is_empty() {
        return Vec::new();
    }
    let catalog_by_key: HashMap<(&str, &str), &SurfaceCatalogEntry> = catalog
        .iter()
        .map(|entry| ((entry.plugin_id.as_str(), entry.decl.id.as_str()), entry))
        .collect();

    let live_tabs: Vec<(Tab, String, Option<String>)> = {
        let mux = svc.mux.read();
        mux.all_tabs()
            .filter_map(|tab| {
                let backing = tab.surface()?;
                if !catalog_by_key
                    .contains_key(&(backing.plugin_id.as_str(), backing.surface_id.as_str()))
                {
                    return None;
                }
                let workspace_id = mux.find_workspace_for_tab(&tab.id).unwrap_or_default();
                let owner_title = tab
                    .parent_tab_id
                    .as_deref()
                    .and_then(|id| mux.get_tab(id))
                    .map(|owner| owner.title.clone());
                Some((tab.clone(), workspace_id, owner_title))
            })
            .collect()
    };

    let mut instances = Vec::with_capacity(live_tabs.len());
    for (tab, workspace_id, owner_title) in live_tabs {
        let Some(backing) = tab.surface() else {
            continue;
        };
        let Some(entry) =
            catalog_by_key.get(&(backing.plugin_id.as_str(), backing.surface_id.as_str()))
        else {
            continue;
        };
        instances.push(build_active_instance_for_tab(
            svc,
            &tab,
            workspace_id,
            owner_title,
            entry,
        ));
    }
    instances.sort_by(|a, b| a.app_id.cmp(&b.app_id));
    instances
}

pub fn find_active_surface_app(svc: &ServiceContext, app_id: &str) -> Option<ActiveAppInstance> {
    let raw_tab_id = parse_surface_app_id(app_id)?;
    let (tab, workspace_id, owner_title) = {
        let mux = svc.mux.read();
        let resolved = mux.resolve_tab_id(raw_tab_id)?;
        let tab = mux.get_tab(&resolved)?.clone();
        tab.surface()?;
        let workspace_id = mux.find_workspace_for_tab(&resolved).unwrap_or_default();
        let owner_title = tab
            .parent_tab_id
            .as_deref()
            .and_then(|id| mux.get_tab(id))
            .map(|owner| owner.title.clone());
        (tab, workspace_id, owner_title)
    };
    let backing = tab.surface()?;
    let entry = collect_surface_catalog_entries(svc)
        .into_iter()
        .find(|entry| {
            entry.plugin_id == backing.plugin_id && entry.decl.id == backing.surface_id
        })?;
    Some(build_active_instance_for_tab(
        svc,
        &tab,
        workspace_id,
        owner_title,
        &entry,
    ))
}

fn map_surface_error(err: SurfaceError) -> WorkspaceAppError {
    match err {
        SurfaceError::PluginUnavailable(_)
        | SurfaceError::SurfaceNotDeclared { .. }
        | SurfaceError::OwnerNotFound(_)
        | SurfaceError::TabNotFound(_) => WorkspaceAppError::NotFound(err.message()),
        SurfaceError::TerminationFailed(_) => WorkspaceAppError::Internal(err.message()),
        SurfaceError::InvalidTarget(_)
        | SurfaceError::OwnerIsSurface(_)
        | SurfaceError::WorkspaceMismatch { .. }
        | SurfaceError::NotASurface(_)
        | SurfaceError::ViewUnavailable(_)
        | SurfaceError::Placement(_)
        | SurfaceError::Blocked(_)
        | SurfaceError::NotAStreamSurface(_)
        | SurfaceError::RuntimeUnavailable(_) => WorkspaceAppError::BadRequest(err.message()),
    }
}

pub fn lookup_surface_plugin_and_slug(
    svc: &ServiceContext,
    app_id: &str,
) -> Result<(String, String), WorkspaceAppError> {
    let raw_tab_id = parse_surface_app_id(app_id)
        .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
    let (plugin_id, surface_id) = {
        let mux = svc.mux.read();
        let resolved = mux
            .resolve_tab_id(raw_tab_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        let tab = mux
            .get_tab(&resolved)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        let backing = tab
            .surface()
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        (backing.plugin_id.clone(), backing.surface_id.clone())
    };
    let slug = collect_surface_catalog_entries(svc)
        .into_iter()
        .find(|entry| entry.plugin_id == plugin_id && entry.decl.id == surface_id)
        .map(|entry| entry.saved.slug)
        .unwrap_or(surface_id);
    Ok((plugin_id, slug))
}

pub fn launch_surface_app(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    req: LaunchWorkspaceAppRequest,
    entry: SurfaceCatalogEntry,
) -> Result<ActiveAppInstance, WorkspaceAppError> {
    let normalized_url = match req.url {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(WorkspaceAppError::BadRequest(
                    "url must not be blank".into(),
                ));
            }
            if entry.decl.stream_runtime().is_none() {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Surface app '{}' does not accept a URL",
                    entry.saved.slug
                )));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };

    let (resolved_caller, effective_owner, target_workspace_id, open_tabs) = {
        let mux = svc.mux.read();
        let resolved_caller = match caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(mux.resolve_tab_id(raw).ok_or_else(|| {
                WorkspaceAppError::Forbidden("Caller tab is no longer active".into())
            })?),
            None => None,
        };
        if let Some(caller_id) = resolved_caller.as_deref() {
            let caller_team = mux.get_tab(caller_id).and_then(|t| t.team_id.clone());
            let caller_scope = match req.scope.clone() {
                Some(explicit) => {
                    scope::validate_and_resolve_scope(&mux, Some(caller_id), explicit, true)?
                }
                None if scope::is_general_tab(&mux, caller_id) => AppScope::General,
                None => match caller_team.as_deref() {
                    Some(team_id) => AppScope::Team {
                        team_id: team_id.to_string(),
                    },
                    None => AppScope::Tab {
                        tab_id: caller_id.to_string(),
                    },
                },
            };
            super::scope_visibility::check_catalog_launch_visibility(
                &entry.saved,
                &caller_scope,
                caller_team.as_deref(),
            )?;
        }
        let effective_owner = resolved_caller
            .as_deref()
            .and_then(|id| mux.get_tab(id))
            .filter(|tab| tab_has_owner_identity(tab))
            .map(|tab| tab.id.clone());
        let requested_ws = req
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let scope_ws = match &req.scope {
            Some(AppScope::Team { team_id }) if !team_id.trim().is_empty() => {
                mux.team_workspace(team_id)
            }
            Some(AppScope::General) => {
                let id = scope::resolve_general_workspace_id(&mux);
                (!id.is_empty()).then_some(id)
            }
            Some(AppScope::Tab { tab_id }) if !tab_id.trim().is_empty() => mux
                .resolve_tab_id(tab_id)
                .and_then(|id| mux.find_workspace_for_tab(&id)),
            _ => None,
        };
        let caller_ws = resolved_caller
            .as_deref()
            .and_then(|id| mux.find_workspace_for_tab(id));
        if let (Some(req_ws), Some(owner_ws)) = (requested_ws.as_deref(), caller_ws.as_deref()) {
            if effective_owner.is_some() && req_ws != owner_ws {
                return Err(WorkspaceAppError::Forbidden(
                    "Agent tabs cannot access apps in another workspace".into(),
                ));
            }
        }
        let target_workspace_id = requested_ws
            .or(caller_ws)
            .or(scope_ws)
            .or_else(|| mux.get_active_workspace().map(|ws| ws.id.clone()))
            .or_else(|| mux.list_workspaces().first().map(|ws| ws.id.clone()))
            .unwrap_or_default();

        let open_tabs: Vec<OpenSurfaceTab> = mux
            .all_tabs()
            .filter_map(|tab| {
                let backing = tab.surface()?;
                Some(OpenSurfaceTab {
                    tab_id: tab.id.clone(),
                    workspace_id: mux.find_workspace_for_tab(&tab.id).unwrap_or_default(),
                    plugin_id: backing.plugin_id.clone(),
                    surface_id: backing.surface_id.clone(),
                    owner_tab_id: tab.parent_tab_id.clone(),
                    last_active_at_ms: tab_activity_ms(tab),
                    closed: false,
                })
            })
            .collect();
        (
            resolved_caller,
            effective_owner,
            target_workspace_id,
            open_tabs,
        )
    };

    let decision = decide_surface_open(
        &open_tabs,
        &entry.plugin_id,
        &entry.decl.id,
        effective_owner.as_deref(),
        &target_workspace_id,
    );

    let tab_id = match decision {
        SurfaceOpenDecision::Reuse { tab_id } => tab_id,
        SurfaceOpenDecision::OpenNew => {
            let opened = svc
                .open_surface(SurfaceOpenRequest {
                    target: format!("{}:{}", entry.plugin_id, entry.decl.id),
                    owner_tab_id: None,
                    caller_tab_id: resolved_caller.clone(),
                    workspace_id: (!target_workspace_id.is_empty())
                        .then(|| target_workspace_id.clone()),
                    ..Default::default()
                })
                .map_err(map_surface_error)?;
            opened.tab_id
        }
    };

    if entry.decl.stream_runtime().is_some()
        && (normalized_url.is_some() || effective_owner.is_some())
    {
        let (runtime, binding) = svc.surface_runtime(&tab_id).map_err(map_surface_error)?;
        let mut ctx = svc.surface_call_ctx(&binding);
        ctx.caller_tab_id = resolved_caller.clone();
        let args: Vec<String> = normalized_url.into_iter().collect();
        block_on_runtime(async move { runtime.agent_verb(&ctx, "open", &args).await })
            .map_err(WorkspaceAppError::BadRequest)?;
    }

    let (tab, workspace_id, owner_title) = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&tab_id).cloned().ok_or_else(|| {
            WorkspaceAppError::NotFound(format!("Surface tab '{tab_id}' vanished"))
        })?;
        let workspace_id = mux.find_workspace_for_tab(&tab_id).unwrap_or_default();
        let owner_title = tab
            .parent_tab_id
            .as_deref()
            .and_then(|id| mux.get_tab(id))
            .map(|owner| owner.title.clone());
        (tab, workspace_id, owner_title)
    };
    let instance = build_active_instance_for_tab(svc, &tab, workspace_id, owner_title, &entry);
    emit_apps_changed(svc, &instance.workspace_id);
    Ok(instance)
}

pub fn get_surface_app_state(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    app_id: &str,
) -> Result<WorkspaceAppStateResponse, WorkspaceAppError> {
    let raw_tab_id = parse_surface_app_id(app_id)
        .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
    let (tab_id, plugin_id, surface_id, workspace_id, owner_tab_id) = {
        let mux = svc.mux.read();
        let resolved = mux
            .resolve_tab_id(raw_tab_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        let tab = mux
            .get_tab(&resolved)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        let backing = tab
            .surface()
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        let workspace_id = mux.find_workspace_for_tab(&resolved).unwrap_or_default();
        if let Some(caller) = caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) {
            let caller_ws = mux
                .resolve_tab_id(caller)
                .and_then(|id| mux.find_workspace_for_tab(&id));
            if workspace_id.is_empty() || caller_ws.as_deref() != Some(workspace_id.as_str()) {
                return Err(WorkspaceAppError::Forbidden(
                    "Agent tabs cannot inspect apps in another workspace".into(),
                ));
            }
        }
        (
            resolved,
            backing.plugin_id.clone(),
            backing.surface_id.clone(),
            workspace_id,
            tab.parent_tab_id.clone(),
        )
    };
    let runtimes = svc.try_ext::<Arc<SurfaceRuntimeRegistry>>();
    let browser_status = runtimes
        .map(|reg| reg.browser_status(&tab_id))
        .unwrap_or(BrowserStatus::Closed);
    let runtime_state = runtimes.and_then(|reg| reg.surface_state(&tab_id));
    let state = build_surface_state_value(
        &plugin_id,
        &surface_id,
        &tab_id,
        &workspace_id,
        owner_tab_id.as_deref(),
        browser_status,
        runtime_state.as_ref(),
    );
    Ok(WorkspaceAppStateResponse {
        app_id: surface_app_id(&tab_id),
        revision: 1,
        state: Some(state),
    })
}

pub fn close_surface_app(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    app_id: &str,
) -> Result<String, WorkspaceAppError> {
    let raw_tab_id = parse_surface_app_id(app_id)
        .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
    let (tab_id, workspace_id) = {
        let mux = svc.mux.read();
        let resolved = mux
            .resolve_tab_id(raw_tab_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        let tab = mux
            .get_tab(&resolved)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        if tab.surface().is_none() {
            return Err(WorkspaceAppError::NotFound(format!(
                "App '{app_id}' not found"
            )));
        }
        if let Some(caller) = caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) {
            let resolved_caller = mux.resolve_tab_id(caller);
            let caller_is_agent = resolved_caller
                .as_deref()
                .and_then(|id| mux.get_tab(id))
                .is_some_and(tab_has_owner_identity);
            if caller_is_agent && tab.parent_tab_id.as_deref() != resolved_caller.as_deref() {
                let owner_title = tab
                    .parent_tab_id
                    .as_deref()
                    .and_then(|id| mux.get_tab(id))
                    .map(|owner| owner.title.clone());
                return Err(WorkspaceAppError::ControlledByAnotherTab {
                    controller_tab_id: tab.parent_tab_id.clone(),
                    controller_tab_title: owner_title,
                });
            }
        }
        let workspace_id = mux.find_workspace_for_tab(&resolved).unwrap_or_default();
        (resolved, workspace_id)
    };
    svc.close_surface(caller_tab_id, &tab_id)
        .map_err(map_surface_error)?;
    emit_apps_changed(svc, &workspace_id);
    Ok(surface_app_id(&tab_id))
}

#[cfg(test)]
#[path = "surface_apps/tests.rs"]
mod tests;
