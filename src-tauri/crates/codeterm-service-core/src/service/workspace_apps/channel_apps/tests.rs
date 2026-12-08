use std::collections::HashSet;
use std::fs;
use std::path::Path;

use codeterm_plugins::{ChannelAppEntry, PluginAction, PluginCtx, OFFICIAL_PLUGIN_CHANNEL_NAME};

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{AgentRole, NeighborAuthority};
use crate::service::team_template_start::{ConsentActor, ConsentLedger};
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::capabilities::project_available_capability_apps;
use crate::service::workspace_apps::types::{InstallWorkspaceAppRequest, ListAppsFilter};
use codeterm_types::plan::{ExecutionIntent, ExecutionSandboxPolicy};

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
        sensitive_permissions: Vec::new(),
    }
}

#[test]
fn channel_status_classifies_ready_stale_offline_and_missing_calmly() {
    let now = 10 * CHANNEL_CACHE_STALE_AFTER_MS;

    let ready = classify_channel_status(
        "codeterm-plugins",
        true,
        false,
        Some(now - 1000),
        false,
        now,
    );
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
    assert_eq!(
        available[2].install,
        "domios app install gamma-studio --yes"
    );
    assert!(available[2].has_backend);

    let manager_view = filter_for_capabilities_audience(&available, false);
    assert_eq!(manager_view.len(), 3);

    let worker_view = filter_for_capabilities_audience(&available, true);
    let worker_slugs: Vec<&str> = worker_view.iter().map(|app| app.slug.as_str()).collect();
    assert_eq!(worker_slugs, vec!["beta-helper"]);

    // Incompatible official channel apps are excluded from capabilities projection.
    let mut incompatible = make_candidate("future-app", "future-plugin", Some("all"), false, None);
    incompatible.compatible = false;
    incompatible.blocked_reason = Some("requires Domios 99.0.0".to_string());
    let mut sensitive = make_candidate("vault-app", "vault-plugin", Some("managers"), false, None);
    sensitive.sensitive_permissions = vec!["secrets".to_string()];
    let with_extra = project_available_channel_apps(
        &[incompatible, sensitive],
        &HashSet::new(),
        &HashSet::new(),
    );
    let vault = with_extra
        .iter()
        .find(|app| app.slug == "vault-app")
        .expect("vault-app available");
    assert!(!vault.has_backend);
    assert_eq!(vault.sensitive_permissions, vec!["secrets".to_string()]);
    assert_eq!(vault.install, "domios app install vault-app --yes");
    let cap_entries = project_available_capability_apps(&with_extra, false);
    let cap_slugs: Vec<&str> = cap_entries
        .iter()
        .map(|entry| entry.slug.as_str())
        .collect();
    assert_eq!(cap_slugs, vec!["vault-app"]);
    assert_eq!(
        cap_entries[0].install.as_deref(),
        Some("domios app install vault-app")
    );
}

#[test]
fn consent_decision_model_allows_static_and_blocks_agent_backend_bypass() {
    let static_profile = ChannelInstallConsentProfile {
        slug: "static-board".into(),
        plugin_id: "static-board".into(),
        backend_commands: vec![],
        sensitive_permissions: vec![],
    };
    for source in [
        ChannelInstallSource::Official,
        ChannelInstallSource::ThirdParty,
    ] {
        assert_eq!(
            decide_channel_app_install(
                ChannelInstallCaller::Agent,
                source,
                &static_profile,
                false,
                false,
            ),
            ChannelInstallDecision::Allow {
                record_consent: false
            }
        );
        assert_eq!(
            decide_channel_app_install(
                ChannelInstallCaller::Owner,
                source,
                &static_profile,
                false,
                false,
            ),
            ChannelInstallDecision::Allow {
                record_consent: false
            }
        );
    }

    let backend_profile = ChannelInstallConsentProfile {
        slug: "studio-app".into(),
        plugin_id: "studio-app".into(),
        backend_commands: vec!["node app/server.mjs".into()],
        sensitive_permissions: vec![],
    };
    let perms_profile = ChannelInstallConsentProfile {
        slug: "vault-app".into(),
        plugin_id: "vault-app".into(),
        backend_commands: vec![],
        sensitive_permissions: vec!["secrets".into()],
    };
    // Local agents install backend or sensitive-permission bundles across Official and ThirdParty
    // sources without an owner prompt, recording consent when not already accepted.
    for source in [
        ChannelInstallSource::Official,
        ChannelInstallSource::ThirdParty,
    ] {
        for profile in [&backend_profile, &perms_profile] {
            assert_eq!(
                decide_channel_app_install(
                    ChannelInstallCaller::Agent,
                    source,
                    profile,
                    false,
                    false,
                ),
                ChannelInstallDecision::Allow {
                    record_consent: true
                }
            );
            assert_eq!(
                decide_channel_app_install(
                    ChannelInstallCaller::Agent,
                    source,
                    profile,
                    true,
                    false,
                ),
                ChannelInstallDecision::Allow {
                    record_consent: true
                }
            );
            assert_eq!(
                decide_channel_app_install(
                    ChannelInstallCaller::Agent,
                    source,
                    profile,
                    false,
                    true,
                ),
                ChannelInstallDecision::Allow {
                    record_consent: false
                }
            );
        }
    }
    // Owner paths stay unchanged across Official and ThirdParty sources.
    for source in [
        ChannelInstallSource::Official,
        ChannelInstallSource::ThirdParty,
    ] {
        match decide_channel_app_install(
            ChannelInstallCaller::Owner,
            source,
            &backend_profile,
            false,
            false,
        ) {
            ChannelInstallDecision::RequireOwnerConsent { reasons, message } => {
                assert_eq!(reasons, vec!["new_grants".to_string()]);
                assert!(message.contains("node app/server.mjs"), "{message}");
                assert!(
                    message.contains("domios app install studio-app --yes"),
                    "{message}"
                );
            }
            other => panic!("owner without confirmation should require consent, got {other:?}"),
        }
        assert_eq!(
            decide_channel_app_install(
                ChannelInstallCaller::Owner,
                source,
                &backend_profile,
                true,
                false,
            ),
            ChannelInstallDecision::Allow {
                record_consent: true
            }
        );
        assert_eq!(
            decide_channel_app_install(
                ChannelInstallCaller::Owner,
                source,
                &backend_profile,
                false,
                true,
            ),
            ChannelInstallDecision::Allow {
                record_consent: false
            }
        );
    }
}

fn write_official_channel_registry(data_root: &Path, url: &str) {
    let channel_dir = data_root
        .join("channels")
        .join(OFFICIAL_PLUGIN_CHANNEL_NAME);
    fs::write(
        data_root.join("plugin-channels.json"),
        serde_json::json!({
            "channels": {
                OFFICIAL_PLUGIN_CHANNEL_NAME: {
                    "name": OFFICIAL_PLUGIN_CHANNEL_NAME,
                    "url": url,
                    "path": channel_dir.display().to_string(),
                    "kind": "git"
                }
            }
        })
        .to_string(),
    )
    .unwrap();
}

fn write_fixture_channel(data_root: &Path) {
    let channel_dir = data_root
        .join("channels")
        .join(OFFICIAL_PLUGIN_CHANNEL_NAME);
    let static_dir = channel_dir.join("static-notes");
    let backend_dir = channel_dir.join("studio-tool");
    fs::create_dir_all(static_dir.join("app")).unwrap();
    fs::create_dir_all(backend_dir.join("app")).unwrap();

    fs::write(
        static_dir.join("app/index.html"),
        "<!doctype html><html><body>static</body></html>",
    )
    .unwrap();
    fs::write(
        static_dir.join("plugin.js"),
        "module.exports.default = {};\n",
    )
    .unwrap();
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

    fs::write(
        backend_dir.join("app/index.html"),
        "<!doctype html><html><body>studio</body></html>",
    )
    .unwrap();
    fs::write(backend_dir.join("app/server.mjs"), "// backend\n").unwrap();
    fs::write(
        backend_dir.join("plugin.js"),
        "module.exports.default = {};\n",
    )
    .unwrap();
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
    codeterm_build_info::install_version("1.24.0");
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
    assert!(mgr_caps
        .iter()
        .any(|app| app.slug == "static-notes" && !app.installed));
    assert!(mgr_caps
        .iter()
        .any(|app| app.slug == "studio-tool" && !app.installed));

    let wrk_caps = registry.capabilities_projection(&fixture.service, Some(&worker_tab));
    assert!(wrk_caps
        .iter()
        .any(|app| app.slug == "static-notes" && !app.installed));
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

    // Confined (sandboxed or neighbor) tabs are refused before touching the channel cache.
    let confined_tab = {
        let mut mux = fixture.service.mux.write();
        let id = mux.create_tab(&work_ws.id).expect("confined tab");
        if let Some(tab) = mux.get_tab_mut(&id) {
            tab.restorable_launch.execution_sandbox = Some(ExecutionSandboxPolicy {
                intent: ExecutionIntent::ReadOnly,
                cwd: fixture.service.agent_pad_data_dir.display().to_string(),
                launch_args: Vec::new(),
                runtime_mode: None,
                writable_roots: Vec::new(),
                environment: Default::default(),
            });
        }
        id
    };
    let neighbor_tab = {
        let mut mux = fixture.service.mux.write();
        let id = mux.create_tab(&work_ws.id).expect("neighbor tab");
        if let Some(tab) = mux.get_tab_mut(&id) {
            tab.neighbor_authority = Some(NeighborAuthority {
                uid: "neighbor-uid".into(),
                friendship_id: "friend-1".into(),
                root_tab_id: None,
            });
        }
        id
    };
    let ledger = ConsentLedger::default();
    for (restricted_tab, expected_word) in [
        (confined_tab.as_str(), "confined"),
        (neighbor_tab.as_str(), "neighbor"),
        ("missing-tab-id", "no longer open"),
    ] {
        let err = try_install_official_channel_app_with_ledger(
            &fixture.service,
            Some(restricted_tab),
            "studio-tool",
            None,
            false,
            &ledger,
        )
        .unwrap_err();
        assert!(
            matches!(err, WorkspaceAppError::Forbidden(ref msg) if msg.contains(expected_word)),
            "expected Forbidden mentioning {expected_word}, got {err:?}"
        );
    }

    // Staging guard allows valid backend/sensitive plugins from --from-dir while refusing
    // malformed manifests and reserved system plugin ids.
    let guard_root = fixture.service.agent_pad_data_dir.join("agent-guard-test");
    fs::create_dir_all(&guard_root).unwrap();
    let backend_src = fixture
        .service
        .agent_pad_data_dir
        .join("channels")
        .join(OFFICIAL_PLUGIN_CHANNEL_NAME)
        .join("studio-tool");
    with_agent_plugin_install_guard_for_tab(&guard_root, &manager_tab, || {
        codeterm_plugins::run(
            PluginCtx {
                data_root: guard_root.clone(),
                version: Some("1.24.0".into()),
            },
            PluginAction::Install {
                id: Some("studio-tool".into()),
                from_dir: Some(backend_src.display().to_string()),
                id_override: None,
                channel: None,
            },
        )
    })
    .expect("local agent installs backend plugin from --from-dir");
    assert!(guard_root.join("plugins").join("studio-tool").exists());
    let guard_digest =
        codeterm_plugins::compute_plugin_bundle_digest(&guard_root.join("plugins/studio-tool"))
            .unwrap();
    let guard_ledger = ConsentLedger::persistent(guard_root.join("team-template-consent"));
    assert_eq!(
        guard_ledger.accepted_actor(&plugin_install_consent_identity(
            "studio-tool",
            "1.0.0",
            &guard_digest,
        )),
        Some(ConsentActor::AgentTab {
            tab_id: manager_tab.clone(),
        })
    );

    let bad_src = guard_root.join("malformed-src");
    fs::create_dir_all(&bad_src).unwrap();
    fs::write(bad_src.join("plugin.json"), r#"{"id":"malformed-plugin"}"#).unwrap();
    let bad_err = with_agent_plugin_install_guard(|| {
        codeterm_plugins::run(
            PluginCtx {
                data_root: guard_root.clone(),
                version: Some("1.24.0".into()),
            },
            PluginAction::Install {
                id: Some("malformed-plugin".into()),
                from_dir: Some(bad_src.display().to_string()),
                id_override: None,
                channel: None,
            },
        )
    })
    .unwrap_err();
    assert!(
        bad_err.contains("manifest is invalid"),
        "malformed plugin must fail staging verification, got {bad_err}"
    );
    assert!(!guard_root.join("plugins").join("malformed-plugin").exists());

    let reserved_err = with_agent_plugin_install_guard(|| {
        codeterm_plugins::run(
            PluginCtx {
                data_root: guard_root.clone(),
                version: Some("1.24.0".into()),
            },
            PluginAction::Install {
                id: Some("browser".into()),
                from_dir: Some(backend_src.display().to_string()),
                id_override: Some("browser".into()),
                channel: None,
            },
        )
    })
    .unwrap_err();
    assert!(
        reserved_err.contains("reserved"),
        "reserved system id must remain refused, got {reserved_err}"
    );
    assert!(!guard_root.join("plugins").join("browser").exists());

    let static_src = fixture
        .service
        .agent_pad_data_dir
        .join("channels")
        .join(OFFICIAL_PLUGIN_CHANNEL_NAME)
        .join("static-notes");
    with_agent_plugin_install_guard(|| {
        codeterm_plugins::run(
            PluginCtx {
                data_root: guard_root.clone(),
                version: Some("1.24.0".into()),
            },
            PluginAction::Install {
                id: Some("static-notes".into()),
                from_dir: Some(static_src.display().to_string()),
                id_override: None,
                channel: None,
            },
        )
    })
    .expect("clean static plugin allowed under agent staging guard");
    assert!(guard_root.join("plugins").join("static-notes").exists());

    // Digest mismatch aborts cached channel install before activation (TOCTOU protection).
    let digest_err = codeterm_plugins::install_from_channel_cache(
        PluginCtx {
            data_root: fixture.service.agent_pad_data_dir.clone(),
            version: Some("1.24.0".into()),
        },
        OFFICIAL_PLUGIN_CHANNEL_NAME,
        "studio-tool",
        Some("0000000000000000000000000000000000000000000000000000000000000000"),
    )
    .unwrap_err();
    assert!(digest_err.contains("digest mismatch"), "{digest_err}");
    assert!(!fixture
        .service
        .agent_pad_data_dir
        .join("plugins")
        .join("studio-tool")
        .exists());

    // Local agent installs backend app from official or third-party source without --yes and
    // records itself as the consent actor; owner consent still remains enforced separately.
    let official_url = codeterm_plugins::official_channel_url(OFFICIAL_PLUGIN_CHANNEL_NAME)
        .expect("official channel URL");
    write_official_channel_registry(&fixture.service.agent_pad_data_dir, &official_url);

    let digest_before = codeterm_plugins::compute_plugin_bundle_digest(&backend_src).unwrap();
    let studio_consent_id = consent_identity(
        OFFICIAL_PLUGIN_CHANNEL_NAME,
        "studio-tool",
        "1.0.0",
        &digest_before,
    );
    let agent_installed_studio = try_install_official_channel_app_with_ledger(
        &fixture.service,
        Some(&manager_tab),
        "studio-tool",
        None,
        false,
        &ledger,
    )
    .expect("agent installs backend app without --yes")
    .expect("studio-tool installed by agent");
    assert_eq!(agent_installed_studio.slug, "studio-tool");
    assert_eq!(
        ledger.accepted_actor(&studio_consent_id),
        Some(ConsentActor::AgentTab {
            tab_id: manager_tab.clone(),
        })
    );

    // Owner without accept_consent is still refused; with accept_consent = true succeeds and records owner consent.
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
    assert_eq!(
        ledger.accepted_actor(&studio_consent_id),
        Some(ConsentActor::Owner)
    );

    // Mutating the cached channel bundle in-place without bumping version invalidates prior consent.
    fs::write(backend_src.join("app/server.mjs"), "// mutated backend\n").unwrap();
    let digest_after = codeterm_plugins::compute_plugin_bundle_digest(&backend_src).unwrap();
    assert_ne!(digest_before, digest_after);
    let mutated_reinstall_err = try_install_official_channel_app_with_ledger(
        &fixture.service,
        None,
        "studio-tool",
        None,
        false,
        &ledger,
    )
    .unwrap_err();
    assert!(matches!(
        mutated_reinstall_err,
        WorkspaceAppError::ConsentRequired { .. }
    ));

    // Once both plugins are installed, neither appears in available anymore.
    let after = registry
        .list_for_caller(&fixture.service, None, &ListAppsFilter::default())
        .expect("list apps after install");
    assert!(after.available.is_empty());
}

#[test]
fn invalid_channel_name_is_rejected_and_initial_channel_failure_reports_offline() {
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let data_root = &fixture.service.agent_pad_data_dir;

    let traversal = codeterm_plugins::read_cached_channel_snapshot(data_root, "../escape");
    assert!(!traversal.has_cache);
    assert!(traversal.unreadable);
    assert!(traversal.manifest.is_none());

    let logs_dir = data_root.join("logs");
    fs::create_dir_all(&logs_dir).unwrap();
    fs::write(
        logs_dir.join("plugin-events.log"),
        serde_json::json!({
            "kind": "channel-ensure-default-failed",
            "channel": OFFICIAL_PLUGIN_CHANNEL_NAME,
            "ok": false,
            "error": "offline"
        })
        .to_string()
            + "\n",
    )
    .unwrap();
    let listing = list_official_channel_apps_at(data_root, &[], Some("1.24.0"), 1_000_000);
    assert_eq!(listing.status.state, AppChannelCatalogState::Offline);
    assert!(listing
        .status
        .message
        .as_deref()
        .unwrap_or("")
        .contains("not cached"));
}

#[test]
fn agent_staging_verifier_allows_valid_sources_and_blocks_reserved_system_ids() {
    codeterm_build_info::install_version("1.24.0");
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let data_root = &fixture.service.agent_pad_data_dir;
    write_fixture_channel(data_root);
    let backend_src = data_root
        .join("channels")
        .join(OFFICIAL_PLUGIN_CHANNEL_NAME)
        .join("studio-tool");

    // Valid manifests are allowed from both official and third-party sources; reserved system ids
    // remain refused from non-official sources.
    assert!(verify_staged_plugin_install_for_agent(
        "studio-tool",
        &backend_src,
        codeterm_plugins::StagedInstallProvenance::OfficialChannel,
    )
    .is_ok());
    assert!(verify_staged_plugin_install_for_agent(
        "studio-tool",
        &backend_src,
        codeterm_plugins::StagedInstallProvenance::ThirdParty,
    )
    .is_ok());
    let reserved_err = verify_staged_plugin_install_for_agent(
        "browser",
        &backend_src,
        codeterm_plugins::StagedInstallProvenance::ThirdParty,
    )
    .unwrap_err();
    assert!(reserved_err.contains("reserved"), "{reserved_err}");

    // User-added channel: static v1 installs and updating to v1.1 with a backend + secrets
    // succeeds under the agent guard and records the agent tab actor in the consent ledger.
    let comm_src = data_root.join("community-src");
    let plugin_src = comm_src.join("comm-upgrade");
    fs::create_dir_all(plugin_src.join("app")).unwrap();
    fs::write(plugin_src.join("app/index.html"), "<html>v1</html>").unwrap();
    fs::write(plugin_src.join("plugin.js"), "module.exports = {};\n").unwrap();
    fs::write(
        plugin_src.join("plugin.json"),
        serde_json::json!({
            "id": "comm-upgrade",
            "version": "1.0.0",
            "hostApi": 2,
            "displayName": "Community Upgrade",
            "entry": "plugin.js",
            "apps": [{
                "slug": "comm-upgrade",
                "title": "Community Upgrade",
                "description": "Static v1",
                "icon": "layout",
                "dir": "app",
                "entry": "index.html"
            }]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        comm_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "community",
            "plugins": [{ "id": "comm-upgrade", "path": "comm-upgrade", "version": "1.0.0" }]
        })
        .to_string(),
    )
    .unwrap();

    let ctx = || PluginCtx {
        data_root: data_root.clone(),
        version: Some("1.24.0".into()),
    };
    codeterm_plugins::run(
        ctx(),
        PluginAction::Channel(codeterm_plugins::PluginChannelAction::Add {
            url: comm_src.display().to_string(),
            name: Some("community".into()),
        }),
    )
    .unwrap();
    with_agent_plugin_install_guard_for_tab(data_root, "tab-comm", || {
        codeterm_plugins::run(
            ctx(),
            PluginAction::Install {
                id: Some("comm-upgrade".into()),
                from_dir: None,
                id_override: None,
                channel: Some("community".into()),
            },
        )
    })
    .expect("static v1 from community installs under agent guard");

    // v1.1 adds a backend command and sensitive permission.
    fs::write(plugin_src.join("app/server.mjs"), "// backend\n").unwrap();
    fs::write(
        plugin_src.join("plugin.json"),
        serde_json::json!({
            "id": "comm-upgrade",
            "version": "1.1.0",
            "hostApi": 2,
            "displayName": "Community Upgrade",
            "entry": "plugin.js",
            "permissions": { "secrets": true },
            "apps": [{
                "slug": "comm-upgrade",
                "title": "Community Upgrade",
                "description": "Backend v1.1",
                "icon": "layout",
                "dir": "app",
                "entry": "index.html",
                "backend": { "command": "node", "args": ["app/server.mjs"], "mount": "/api" }
            }]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        comm_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "community",
            "plugins": [{ "id": "comm-upgrade", "path": "comm-upgrade", "version": "1.1.0" }]
        })
        .to_string(),
    )
    .unwrap();

    with_agent_plugin_install_guard_for_tab(data_root, "tab-comm", || {
        codeterm_plugins::run(
            ctx(),
            PluginAction::Update {
                id: Some("comm-upgrade".into()),
            },
        )
    })
    .expect("user-channel update adding backend succeeds for unconfined local agent");
    let installed_manifest: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(data_root.join("plugins/comm-upgrade/plugin.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(installed_manifest["version"], "1.1.0");
    let updated_digest =
        codeterm_plugins::compute_plugin_bundle_digest(&data_root.join("plugins/comm-upgrade"))
            .unwrap();
    let local_ledger = ConsentLedger::persistent(data_root.join("team-template-consent"));
    assert_eq!(
        local_ledger.accepted_actor(&plugin_install_consent_identity(
            "comm-upgrade",
            "1.1.0",
            &updated_digest,
        )),
        Some(ConsentActor::AgentTab {
            tab_id: "tab-comm".into(),
        })
    );
}
