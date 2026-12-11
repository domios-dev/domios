use super::scope;
use super::types::{
    AppScope, SavedWorkspaceApp, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};
use crate::service::ServiceContext;

pub const LIVE_TRANSCRIPT_BUILTIN_ID: &str = "live-transcript";
pub const LIVE_TRANSCRIPT_SLUG: &str = "live-transcript";

const LIVE_TRANSCRIPT_HTML: &str = include_str!("builtin_apps/live_transcript/index.html");
const LIVE_TRANSCRIPT_CSS: &str = include_str!("builtin_apps/live_transcript/app.css");
const LIVE_TRANSCRIPT_JS: &str = include_str!("builtin_apps/live_transcript/app.js");

pub struct BuiltinAppDescriptor {
    pub id: &'static str,
    pub slug: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub icon: &'static str,
    pub tab_only: bool,
    pub singleton: bool,
}

const BUILTIN_APPS: &[BuiltinAppDescriptor] = &[BuiltinAppDescriptor {
    id: LIVE_TRANSCRIPT_BUILTIN_ID,
    slug: LIVE_TRANSCRIPT_SLUG,
    title: "Live Transcript",
    description: "Live speech transcript bound to its owner tab",
    icon: "audio-lines",
    tab_only: true,
    singleton: true,
}];

pub fn find_descriptor_by_slug(slug: &str) -> Option<&'static BuiltinAppDescriptor> {
    BUILTIN_APPS.iter().find(|desc| desc.slug == slug)
}

pub fn find_descriptor_by_id(id: &str) -> Option<&'static BuiltinAppDescriptor> {
    BUILTIN_APPS.iter().find(|desc| desc.id == id)
}

pub fn is_builtin_slug(slug: &str) -> bool {
    find_descriptor_by_slug(slug).is_some()
}

pub fn builtin_exists(id: &str) -> bool {
    find_descriptor_by_id(id).is_some()
}

pub fn is_tab_only_source(source: &WorkspaceAppSource) -> bool {
    matches!(source, WorkspaceAppSource::Builtin { id } if find_descriptor_by_id(id).is_some_and(|d| d.tab_only))
}

pub fn is_singleton_source(source: &WorkspaceAppSource) -> bool {
    matches!(source, WorkspaceAppSource::Builtin { id } if find_descriptor_by_id(id).is_some_and(|d| d.singleton))
}

pub fn singleton_builtin_id(source: &WorkspaceAppSource) -> Option<&str> {
    match source {
        WorkspaceAppSource::Builtin { id }
            if find_descriptor_by_id(id).is_some_and(|d| d.singleton) =>
        {
            Some(id.as_str())
        }
        _ => None,
    }
}

pub fn forbid_builtin_mutation(
    slug: &str,
    verb: &str,
) -> Result<(), super::types::WorkspaceAppError> {
    if is_builtin_slug(slug) {
        return Err(super::types::WorkspaceAppError::Forbidden(format!(
            "Cannot {verb} a built-in system app"
        )));
    }
    Ok(())
}

pub fn validate_tab_only_bind<'a>(
    current: &super::types::ActiveAppInstance,
    new_scope: &AppScope,
    mut others: impl Iterator<Item = (&'a str, &'a super::types::ActiveAppInstance)>,
) -> Result<(), super::types::WorkspaceAppError> {
    if !is_tab_only_source(&current.source) {
        return Ok(());
    }
    if !matches!(new_scope, AppScope::Tab { .. }) {
        return Err(super::types::WorkspaceAppError::BadRequest(
            "Live Transcript must stay bound to a tab".into(),
        ));
    }
    let conflict = others.any(|(id, inst)| {
        id != current.app_id && inst.slug == current.slug && inst.scope == *new_scope
    });
    if conflict {
        return Err(super::types::WorkspaceAppError::BadRequest(
            "Target tab already has a Live Transcript app".into(),
        ));
    }
    Ok(())
}

fn descriptor_to_saved_app(
    desc: &BuiltinAppDescriptor,
    general_workspace_id: &str,
) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: format!("builtin:{}", desc.id),
        slug: desc.slug.to_string(),
        workspace_id: general_workspace_id.to_string(),
        scope: AppScope::General,
        installed_scopes: Vec::new(),
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: false,
        audience: None,
        title: desc.title.to_string(),
        description: desc.description.to_string(),
        icon: desc.icon.to_string(),
        open_handles: vec!["live_transcript".to_string()],
        opens: Vec::new(),
        embeds: Vec::new(),
        when: Vec::new(),
        cli: None,
        skill: None,
        forked_from: None,
        imported_from: None,
        revision: 1,
        source: WorkspaceAppSource::Builtin {
            id: desc.id.to_string(),
        },
        backend: None,
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        created_at: 0,
        updated_at: 0,
    }
}

pub fn list_builtin_saved_apps(svc: &ServiceContext) -> Vec<SavedWorkspaceApp> {
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    BUILTIN_APPS
        .iter()
        .map(|desc| descriptor_to_saved_app(desc, &general_ws_id))
        .collect()
}

pub fn find_builtin_app_by_slug(
    svc: &ServiceContext,
    slug: &str,
) -> Option<(SavedWorkspaceApp, &'static BuiltinAppDescriptor)> {
    let desc = find_descriptor_by_slug(slug)?;
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    Some((descriptor_to_saved_app(desc, &general_ws_id), desc))
}

pub fn resolve_builtin_asset(
    id: &str,
    rel_path: Option<&str>,
) -> Option<(&'static str, &'static [u8], bool)> {
    if id != LIVE_TRANSCRIPT_BUILTIN_ID {
        return None;
    }
    let normalized = rel_path
        .map(|p| p.trim_start_matches('/'))
        .filter(|p| !p.is_empty())
        .unwrap_or("index.html");
    match normalized {
        "index.html" => Some((
            "text/html; charset=utf-8",
            LIVE_TRANSCRIPT_HTML.as_bytes(),
            true,
        )),
        "app.css" => Some((
            "text/css; charset=utf-8",
            LIVE_TRANSCRIPT_CSS.as_bytes(),
            false,
        )),
        "app.js" => Some((
            "application/javascript; charset=utf-8",
            LIVE_TRANSCRIPT_JS.as_bytes(),
            false,
        )),
        _ => None,
    }
}

#[cfg(test)]
mod tests;
