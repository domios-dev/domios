use std::collections::HashSet;
use std::fs;
use std::path::Path;

use codeterm_plugins::{ChannelAppEntry, OFFICIAL_PLUGIN_CHANNEL_NAME};

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::AgentRole;
use crate::service::team_template_start::ConsentLedger;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::{InstallWorkspaceAppRequest, ListAppsFilter};

fn make_candidate(
    slug: &str,
    plugin_id: &str,
    audience: Option<&str>,
    has_backend: bool,
    backend_command: Option<&str>,
) -> ChannelAppCandidate {
    ChannelAppCandidate {
        channel: OFFICIAL_PLUGIN_CHANNEL_NAME.to_string(),
        plugin_id: plugin_id.to_string(),
        plugin_version: Some("1.0.0".to_string()),
        compatible: true,
        blocked_reason: None,
        entry: ChannelAppEntry {
            slug: slug.to_string(),
            title: format!("App {slug}"),
            description: format!("Description for {slug}"),
            icon: Some("layout".to_string()),
            when: vec![format!("use {slug}")],
            opens: vec![],
            audience: audience.map(str::to_string),
            has_backend,
        },
        backend_command: backend_command.map(str::to_string),
    }
}

#[test]
fn channel_status_classifies_ready_stale_offline_and_missing_calmly() {
    let now = 10 * CHANNEL_CACHE_STALE_AFTER_MS;

    let ready = classify_channel_status("codeterm-plugins", true, false, Some(now - 1000), false, now);
    assert_eq!(ready.state, AppChannelCatalogState::Ready);
    assert!(ready.message.is_none());

    let stale = classify_channel_status(
        "codeterm-plugins",
        true,
        false,
        Some(now - CHANNEL_CACHE_STALE_AFTER_MS - 1),
        false,
        now,
    );
    assert_eq!(stale.state, AppChannelCatalogState::Stale);
    assert!(stale.message.as_deref().unwrap_or("").contains("cached"));

    let offline_cached =
        classify_channel_status("codeterm-plugins", true, false, Some(now - 1000), true, now);
    assert_eq!(offline_cached.state, AppChannelCatalogState::Offline);
    assert!(offline_cached
        .message
        .as_deref()
        .unwrap_or("")
        .contains("Offline"));

    let offline_empty = classify_channel_status("codeterm-plugins", false, false, None, true, now);
    assert_eq!(offline_empty.state, AppChannelCatalogState::Offline);
    assert!(offline_empty
        .message
        .as_deref()
        .unwrap_or("")
        .contains("not cached"));

    let missing = classify_channel_status("codeterm-plugins", false, false, None, false, now);
    assert_eq!(missing.state, AppChannelCatalogState::Missing);
    assert!(missing
        .message
        .as_deref()
        .unwrap_or("")
        .contains("not cached"));

    let unreadable = classify_channel_status("codeterm-plugins", true, true, Some(now), false, now);
    assert_eq!(unreadable.state, AppChannelCatalogState::Offline);
    assert!(unreadable.message.is_some());
}

#[test]
fn available_projection_excludes_installed_and_audience_filters_workers() {
    let candidates = vec![
        make_candidate("alpha-tool", "alpha-plugin", Some("managers"), false, None),
        make_candidate("beta-helper", "beta-plugin", Some("all"), false, None),
        make_candidate(
            "gamma-studio",
            "gamma-plugin",
            None,
            true,
            Some("node app/server.mjs"),
        ),
        make_candidate("already-here", "installed-plugin", Some("all"), false, None),
    ];
    let installed_slugs: HashSet<String> = ["already-here".to_string()].into_iter().collect();
    let installed_plugins: HashSet<String> = HashSet::new();

    let available =
        project_available_channel_apps(&candidates, &installed_slugs, &installed_plugins);
    let slugs: Vec<&str> = available.iter().map(|app| app.slug.as_str()).collect();
    assert_eq!(slugs, vec!["alpha-tool", "beta-helper", "gamma-studio"]);
    assert_eq!(available[0].install, "domios app install alpha-tool");
    assert_eq!(available[2].install, "domios app install gamma-studio --yes");
    assert!(available[2].has_backend);

    let manager_view = filter_for_capabilities_audience(&available, false);
    assert_eq!(manager_view.len(), 3);

    let worker_view = filter_for_capabilities_audience(&available, true);
    let worker_slugs: Vec<&str> = worker_view.iter().map(|app| app.slug.as_str()).collect();
    assert_eq!(worker_slugs, vec!["beta-helper"]);
}

#[test]
fn consent_decision_model_allows_static_and_blocks_agent_backend_bypass() {
    let static_profile = ChannelInstallConsentProfile {
        slug: "static-board".into(),
        plugin_id: "static-board".into(),
        backend_commands: vec![],
        sensitive_permissions: vec![],
    };
    assert_eq!(
        decide_channel_app_install(ChannelInstallCaller::Agent, &static_profile, false, false),
        ChannelInstallDecision::Allow {
            record_consent: false
        }
    );
    assert_eq!(
        decide_channel_app_install(ChannelInstallCaller::Owner, &static_profile, false, false),
        ChannelInstallDecision::Allow {
            record_consent: false
        }
    );

    let backend_profile = ChannelInstallConsentProfile {
        slug: "studio-app".into(),
        plugin_id: "studio-app".into(),
        backend_commands: vec!["node app/server.mjs".into()],
        sensitive_permissions: vec![],
    };
    // Agents cannot install backend apps, even if they attempt to pass confirm or reuse prior acceptance.
    for (confirmed, accepted) in [(false, false), (true, false), (true, true)] {
        match decide_channel_app_install(
            ChannelInstallCaller::Agent,
            &backend_profile,
            confirmed,
            accepted,
        ) {
            ChannelInstallDecision::RequireOwnerConsent { reasons, message } => {
                assert_eq!(reasons, vec!["new_grants".to_string()]);
                assert!(message.contains("node app/server.mjs"), "{message}");
                assert!(message.contains("agents cannot"), "{message}");
            }
            other => panic!("agent must be refused for backend app, got {other:?}"),
        }
    }
    // Owner without confirmation is prompted with the backend command and --yes command.
    match decide_channel_app_install(ChannelInstallCaller::Owner, &backend_profile, false, false) {
        ChannelInstallDecision::RequireOwnerConsent { reasons, message } => {
            assert_eq!(reasons, vec!["new_grants".to_string()]);
            assert!(message.contains("node app/server.mjs"), "{message}");
            assert!(message.contains("domios app install studio-app --yes"), "{message}");
        }
        other => panic!("owner without confirmation should require consent, got {other:?}"),
    }
    // Owner with explicit confirmation is allowed and records consent.
    assert_eq!(
        decide_channel_app_install(ChannelInstallCaller::Owner, &backend_profile, true, false),
        ChannelInstallDecision::Allow {
            record_consent: true
        }
    );
}

fn write_fixture_channel(data_root: &Path) {
    let channel_dir = data_root.join("channels").join(OFFICIAL_PLUGIN_CHANNEL_NAME);
    let static_dir = channel_dir.join("static-notes");
    let backend_dir = channel_dir.join("studio-tool");
    fs::create_dir_all(static_dir.join("app")).unwrap();
    fs::create_dir_all(backend_dir.join("app")).unwrap();

    fs::write(static_dir.join("app/index.html"), "<!doctype html><html><body>static</body></html>").unwrap();
    fs::write(static_dir.join("plugin.js"), "module.exports.default = {};\n").unwrap();
    fs::write(
        static_dir.join("plugin.json"),
        serde_json::json!({
            "id": "static-notes",
            "version": "1.0.0",
            "minCodeterm": "1.0.0",
            "hostApi": 2,
            "displayName": "Static Notes",
            "description": "Lightweight scratchpad",
            "entry": "plugin.js",
            "apps": [{
                "slug": "static-notes",
                "title": "Static Notes",
                "description": "Lightweight scratchpad",
                "icon": "layout",
                "dir": "app",
                "entry": "index.html",
                "when": ["jot down quick notes"],
                "audience": "all"
            }]
        })
        .to_string(),
    )
    .unwrap();

    fs::write(backend_dir.join("app/index.html"), "<!doctype html><html><body>studio</body></html>").unwrap();
    fs::write(backend_dir.join("app/server.mjs"), "// backend\n").unwrap();
    fs::write(backend_dir.join("plugin.js"), "module.exports.default = {};\n").unwrap();
    fs::write(
        backend_dir.join("plugin.json"),
        serde_json::json!({
            "id": "studio-tool",
            "version": "1.0.0",
            "minCodeterm": "1.0.0",
            "hostApi": 2,
            "displayName": "Studio Tool",
            "description": "Backend media tool",
            "entry": "plugin.js",
            "apps": [{
                "slug": "studio-tool",
                "title": "Studio Tool",
                "description": "Backend media tool",
                "icon": "film",
                "dir": "app",
                "entry": "index.html",
                "when": ["edit media tracks"],
                "audience": "managers",
                "backend": {
                    "command": "node",
                    "args": ["app/server.mjs"],
                    "mount": "/api"
                }
            }]
        })
        .to_string(),
    )
    .unwrap();

    fs::write(
        channel_dir.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": OFFICIAL_PLUGIN_CHANNEL_NAME,
            "displayName": "Domios plugins",
            "plugins": [
                {
                    "id": "static-notes",
                    "path": "static-notes",
                    "version": "1.0.0",
                    "minCodeterm": "1.0.0",
                    "apps": [{
                        "slug": "static-notes",
                        "title": "Static Notes",
                        "description": "Lightweight scratchpad",
                        "icon": "layout",
                        "when": ["jot down quick notes"],
                        "audience": "all",
                        "hasBackend": false
                    }]
                },
                {
                    "id": "studio-tool",
                    "path": "studio-tool",
                    "version": "1.0.0",
                    "minCodeterm": "1.0.0",
                    "apps": [{
                        "slug": "studio-tool",
                        "title": "Studio Tool",
                        "description": "Backend media tool",
                        "icon": "film",
                        "when": ["edit media tracks"],
                        "audience": "managers",
                        "hasBackend": true
                    }]
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
}

#[test]
fn fixture_channel_discovery_audience_and_one_step_install_enforce_consent() {
    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let work_ws = mux.create_workspace("Work".into(), None);
    let manager_tab = mux.create_tab(&work_ws.id).expect("manager tab");
    if let Some(tab) = mux.get_tab_mut(&manager_tab) {
        tab.title = "Manager".into();
        tab.role = Some(AgentRole::Manager);
    }
    let worker_tab = mux.create_tab(&work_ws.id).expect("worker tab");
    if let Some(tab) = mux.get_tab_mut(&worker_tab) {
        tab.title = "Worker".into();
        tab.role = Some(AgentRole::Worker);
    }

    let fixture = ServiceFixture::new(mux);
    write_fixture_channel(&fixture.service.agent_pad_data_dir);

    let registry = fixture.service.workspace_apps();
    let snapshot = registry
        .list_for_caller(&fixture.service, None, &ListAppsFilter::default())
        .expect("list apps");
    assert_eq!(snapshot.available.len(), 2);
    assert_eq!(
        snapshot.channel_status.as_ref().map(|s| s.state),
        Some(AppChannelCatalogState::Ready)
    );

    let mgr_caps = registry.capabilities_projection(&fixture.service, Some(&manager_tab));
    assert!(mgr_caps.iter().any(|app| app.slug == "static-notes" && !app.installed));
    assert!(mgr_caps.iter().any(|app| app.slug == "studio-tool" && !app.installed));

    let wrk_caps = registry.capabilities_projection(&fixture.service, Some(&worker_tab));
    assert!(wrk_caps.iter().any(|app| app.slug == "static-notes" && !app.installed));
    assert!(!wrk_caps.iter().any(|app| app.slug == "studio-tool"));

    // Static official app installs in one step for an agent.
    let installed_static = registry
        .install(
            &fixture.service,
            Some(&manager_tab),
            InstallWorkspaceAppRequest {
                slug: "static-notes".into(),
                scope: None,
                accept_consent: false,
            },
        )
        .expect("agent installs static official app");
    assert_eq!(installed_static.slug, "static-notes");
    assert_eq!(
        installed_static.bundled_by_plugin.as_deref(),
        Some("static-notes")
    );

    // Backend official app refuses agent install even with accept_consent = true.
    let ledger = ConsentLedger::default();
    let agent_err = try_install_official_channel_app_with_ledger(
        &fixture.service,
        Some(&manager_tab),
        "studio-tool",
        None,
        true,
        &ledger,
    )
    .unwrap_err();
    assert!(matches!(agent_err, WorkspaceAppError::ConsentRequired { .. }));

    // Plugin-action guard also flags backend plugin for agent callers.
    assert!(plugin_install_requires_owner_consent(
        &fixture.service.agent_pad_data_dir,
        Some("studio-tool"),
        None,
        None,
    )
    .is_some());
    assert!(plugin_install_requires_owner_consent(
        &fixture.service.agent_pad_data_dir,
        Some("static-notes"),
        None,
        None,
    )
    .is_none());

    // Owner without accept_consent is refused; with accept_consent = true succeeds in one step.
    let owner_unconfirmed = try_install_official_channel_app_with_ledger(
        &fixture.service,
        None,
        "studio-tool",
        None,
        false,
        &ledger,
    )
    .unwrap_err();
    assert!(matches!(
        owner_unconfirmed,
        WorkspaceAppError::ConsentRequired { .. }
    ));

    let installed_studio = try_install_official_channel_app_with_ledger(
        &fixture.service,
        None,
        "studio-tool",
        None,
        true,
        &ledger,
    )
    .expect("owner approves and installs backend official app")
    .expect("studio-tool installed");
    assert_eq!(installed_studio.slug, "studio-tool");

    // Once both plugins are installed, neither appears in available anymore.
    let after = registry
        .list_for_caller(&fixture.service, None, &ListAppsFilter::default())
        .expect("list apps after install");
    assert!(after.available.is_empty());
}
