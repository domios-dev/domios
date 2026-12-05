use codeterm_browser::BrowserStatus;
use codeterm_plugin::surfaces::{SurfaceDecl, SurfaceRenderer, SurfaceRestore};

use super::{
    build_surface_catalog, build_surface_state_value, decide_surface_open, parse_surface_app_id,
    resolve_surface_slug, surface_app_id, unsupported_surface_verb_error, OpenSurfaceTab,
    SurfaceCatalogInput, SurfaceOpenDecision,
};
use crate::service::surface::SurfaceState;
use crate::service::workspace_apps::types::{AppScope, WorkspaceAppError, WorkspaceAppSource};

fn browser_decl() -> SurfaceDecl {
    SurfaceDecl {
        id: "browser".to_string(),
        title: "Browser".to_string(),
        renderer: SurfaceRenderer::Stream,
        agent_bound: true,
        restore: SurfaceRestore::Relaunch,
        runtime: Some("browser".to_string()),
        chrome: None,
        icon: Some("globe".to_string()),
        agent_verbs: Vec::new(),
        state_invalidation: false,
    }
}

#[test]
fn surface_app_id_round_trips_and_rejects_plain_ids() {
    assert_eq!(surface_app_id("tab-123"), "surface:tab-123");
    assert_eq!(parse_surface_app_id("surface:tab-123"), Some("tab-123"));
    assert_eq!(parse_surface_app_id("surface:"), None);
    assert_eq!(parse_surface_app_id("app_12345678"), None);
}

#[test]
fn catalog_projects_browser_surface_into_general_scope() {
    let entries = build_surface_catalog(
        &[SurfaceCatalogInput {
            plugin_id: "browser".to_string(),
            plugin_display_name: "Browser".to_string(),
            plugin_description: Some("Live Chromium surface".to_string()),
            plugin_keywords: vec!["browser".to_string(), "web page".to_string()],
            decl: browser_decl(),
        }],
        "ws-general",
    );
    assert_eq!(entries.len(), 1);
    let saved = &entries[0].saved;
    assert_eq!(saved.id, "surface:browser:browser");
    assert_eq!(saved.slug, "browser");
    assert_eq!(saved.title, "Browser");
    assert_eq!(saved.icon, "globe");
    assert_eq!(saved.scope, AppScope::General);
    assert_eq!(saved.installed_scopes, vec![AppScope::General]);
    assert_eq!(saved.bundled_by_plugin.as_deref(), Some("browser"));
    assert_eq!(
        saved.source,
        WorkspaceAppSource::Surface {
            plugin_id: "browser".to_string(),
            surface_id: "browser".to_string(),
            tab_id: None,
        }
    );
    assert_eq!(
        saved.cli.as_ref().map(|c| c.command.as_str()),
        Some("domios plugin browser")
    );
    assert_eq!(saved.when, vec!["browser", "web page"]);
}

#[test]
fn duplicate_surface_ids_across_plugins_disambiguate_slugs() {
    assert_eq!(
        resolve_surface_slug("browser", "browser", 1).as_deref(),
        Some("browser")
    );
    assert_eq!(
        resolve_surface_slug("alpha", "viewer", 2).as_deref(),
        Some("alpha-viewer")
    );
    assert_eq!(
        resolve_surface_slug("beta", "viewer", 2).as_deref(),
        Some("beta-viewer")
    );
}

fn open_browser_tab(
    tab_id: &str,
    workspace_id: &str,
    owner_tab_id: Option<&str>,
    last_active_at_ms: u64,
) -> OpenSurfaceTab {
    OpenSurfaceTab {
        tab_id: tab_id.to_string(),
        workspace_id: workspace_id.to_string(),
        plugin_id: "browser".to_string(),
        surface_id: "browser".to_string(),
        owner_tab_id: owner_tab_id.map(str::to_string),
        last_active_at_ms,
        closed: false,
    }
}

#[test]
fn decide_surface_open_reuses_agent_owned_tab_only_for_that_agent() {
    let open = vec![
        open_browser_tab("surf-owner", "ws-1", None, 100),
        open_browser_tab("surf-agent-a", "ws-1", Some("agent-a"), 200),
    ];

    assert_eq!(
        decide_surface_open(&open, "browser", "browser", Some("agent-a"), "ws-1"),
        SurfaceOpenDecision::Reuse {
            tab_id: "surf-agent-a".to_string(),
        }
    );
    assert_eq!(
        decide_surface_open(&open, "browser", "browser", Some("agent-b"), "ws-1"),
        SurfaceOpenDecision::OpenNew
    );
}

#[test]
fn decide_surface_open_reuses_unowned_tab_per_workspace_for_owner() {
    assert_eq!(
        decide_surface_open(&[], "browser", "browser", None, "ws-1"),
        SurfaceOpenDecision::OpenNew
    );

    let unowned = vec![open_browser_tab("surf-ws1", "ws-1", None, 100)];
    assert_eq!(
        decide_surface_open(&unowned, "browser", "browser", None, "ws-1"),
        SurfaceOpenDecision::Reuse {
            tab_id: "surf-ws1".to_string(),
        }
    );
    assert_eq!(
        decide_surface_open(&unowned, "browser", "browser", None, "ws-2"),
        SurfaceOpenDecision::OpenNew
    );
}

#[test]
fn decide_surface_open_owner_focuses_agent_owned_most_recent_and_ignores_closed() {
    let agent_only = vec![open_browser_tab("surf-agent", "ws-1", Some("agent-a"), 250)];
    assert_eq!(
        decide_surface_open(&agent_only, "browser", "browser", None, "ws-1"),
        SurfaceOpenDecision::Reuse {
            tab_id: "surf-agent".to_string(),
        }
    );

    let several = vec![
        open_browser_tab("surf-old", "ws-1", None, 100),
        open_browser_tab("surf-newest-agent", "ws-1", Some("agent-a"), 500),
        open_browser_tab("surf-mid-agent", "ws-1", Some("agent-b"), 300),
    ];
    assert_eq!(
        decide_surface_open(&several, "browser", "browser", None, "ws-1"),
        SurfaceOpenDecision::Reuse {
            tab_id: "surf-newest-agent".to_string(),
        }
    );

    let mut closed = open_browser_tab("surf-closed", "ws-1", None, 999);
    closed.closed = true;
    assert_eq!(
        decide_surface_open(&[closed.clone()], "browser", "browser", None, "ws-1"),
        SurfaceOpenDecision::OpenNew
    );
    assert_eq!(
        decide_surface_open(
            &[closed, open_browser_tab("surf-live", "ws-1", None, 100)],
            "browser",
            "browser",
            None,
            "ws-1",
        ),
        SurfaceOpenDecision::Reuse {
            tab_id: "surf-live".to_string(),
        }
    );
}

#[test]
fn decide_surface_open_ignores_different_plugin_or_surface_id() {
    let open = vec![OpenSurfaceTab {
        tab_id: "surf-other".to_string(),
        workspace_id: "ws-1".to_string(),
        plugin_id: "other".to_string(),
        surface_id: "browser".to_string(),
        owner_tab_id: None,
        last_active_at_ms: 100,
        closed: false,
    }];
    assert_eq!(
        decide_surface_open(&open, "browser", "browser", None, "ws-1"),
        SurfaceOpenDecision::OpenNew
    );
}

#[test]
fn surface_state_payload_projects_live_runtime_and_closed_defaults() {
    let closed = build_surface_state_value(
        "browser",
        "browser",
        "tab-1",
        "ws-1",
        Some("agent-1"),
        BrowserStatus::Closed,
        None,
    );
    assert_eq!(closed["kind"], "surface");
    assert_eq!(closed["status"], "closed");
    assert_eq!(closed["tab_id"], "tab-1");
    assert_eq!(closed["owner_tab_id"], "agent-1");
    assert_eq!(closed["url"], "");

    let live_state = SurfaceState {
        viewport_owner: Some("viewer-1".to_string()),
        owner: "Portolan".to_string(),
        title: "Example Domain".to_string(),
        url: "https://example.com/".to_string(),
        target_id: "t-1".to_string(),
        activity: "idle".to_string(),
        actor: String::new(),
        needs_human: "none".to_string(),
        profile: "clean".to_string(),
        profiles: vec!["work".to_string()],
        needs_browser: None,
    };
    let running = build_surface_state_value(
        "browser",
        "browser",
        "tab-1",
        "ws-1",
        Some("agent-1"),
        BrowserStatus::Running,
        Some(&live_state),
    );
    assert_eq!(running["status"], "running");
    assert_eq!(running["url"], "https://example.com/");
    assert_eq!(running["title"], "Example Domain");
    assert_eq!(running["profile"], "clean");
    assert_eq!(running["viewport_owner"], "viewer-1");
}

#[test]
fn unsupported_surface_verb_error_points_to_plugin_cli() {
    let err = unsupported_surface_verb_error("browser", "browser");
    assert!(matches!(
        err,
        WorkspaceAppError::BadRequest(ref msg) if msg.contains("domios plugin browser")
    ));
}
