use std::fs;
use std::path::Path;

use crate::multiplexer::state::MultiplexerState;
use crate::service::package_container::{PACKAGE_FORMAT_VERSION, PACKAGE_MANIFEST_FILE};
use crate::service::team_template_start::{ConsentActor, ConsentLedger};
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::{ListAppsFilter, WorkspaceAppError};
use codeterm_types::plan::{ExecutionIntent, ExecutionSandboxPolicy};

use super::format::{pack_dompl, read_dompl};
use super::ops::{export_dompl_bytes, import_dompl_with_ledger, preview_dompl_import_with_ledger};
use super::{PluginPackageError, PluginPackageImportRequest, PluginPackageMeta};

fn setup_fixture() -> (tempfile::TempDir, ServiceFixture, String) {
    let ws_dir = tempfile::tempdir().unwrap();
    let mut mux = MultiplexerState::empty();
    let general = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general.id, true);
    let ws = mux.create_workspace(
        "Studio".into(),
        Some(ws_dir.path().to_string_lossy().into_owned()),
    );
    let tab_id = mux.create_tab(&ws.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    (ws_dir, fixture, tab_id)
}

fn sample_plugin_manifest_json(id: &str, extra: &str) -> String {
    format!(
        r#"{{
  "id": "{id}",
  "version": "0.1.0",
  "displayName": "{id} Plugin",
  "description": "Portable test plugin",
  "hostApi": 2,
  "hostIoJobs": true,
  "capabilities": {{ "agentProvider": false }},
  "permissions": {{
    "agent_commands": true,
    "secrets": true,
    "network": {{ "allow": ["api.example.com"] }},
    "subprocess": {{ "allow": ["git"] }}
  }},
  "agentVerbs": ["ping"],
  "entry": "plugin.js"{extra}
}}"#
    )
}

fn sample_plugin_js(id: &str) -> String {
    format!(
        r#"module.exports.default = {{
  onAgentCommand(verb) {{
    if (verb === "ping") return {{ result: "pong:{id}" }};
    return {{ error: "unknown verb" }};
  }}
}};"#
    )
}

fn write_installed_plugin(root: &Path, id: &str, manifest_json: &str, js: &str) {
    let dir = root.join("plugins").join(id);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("plugin.json"), manifest_json).unwrap();
    fs::write(dir.join("plugin.js"), js).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        format!("# {id} Skill\nRun `domios plugin {id} ping`.\n"),
    )
    .unwrap();
    // Host-local files that export must strip:
    fs::write(
        dir.join("grants.yaml"),
        "permissions:\n  spawn_agents: true\n",
    )
    .unwrap();
    fs::write(dir.join("config.yaml"), "token: local\n").unwrap();
    fs::write(dir.join(".codeterm-install.json"), "{}").unwrap();
}

#[test]
fn export_preview_consent_refusal_and_import_round_trip() {
    let (_ws_dir, fixture, tab_id) = setup_fixture();
    let ledger = ConsentLedger::default();

    write_installed_plugin(
        &fixture.service.agent_pad_data_dir,
        "greeter-ext",
        &sample_plugin_manifest_json("greeter-ext", ""),
        &sample_plugin_js("greeter-ext"),
    );

    let exported = export_dompl_bytes(&fixture.service, "greeter-ext").expect("export .dompl");
    assert_eq!(exported.filename, "greeter-ext.dompl");
    let parsed = read_dompl(&exported.bytes).expect("strict read .dompl");
    assert_eq!(parsed.format, PACKAGE_FORMAT_VERSION);
    assert!(parsed.skill_md.is_some());
    assert!(!parsed.files.iter().any(|(p, _)| p == "grants.yaml"));
    assert!(!parsed.files.iter().any(|(p, _)| p == "config.yaml"));
    assert!(!parsed
        .files
        .iter()
        .any(|(p, _)| p == ".codeterm-install.json"));

    // Remove the source install before testing import into a clean plugins dir.
    fs::remove_dir_all(
        fixture
            .service
            .agent_pad_data_dir
            .join("plugins")
            .join("greeter-ext"),
    )
    .unwrap();

    // Local unconfined agent preview sees sensitive permissions, doc head, and receives a decision_id.
    let agent_preview =
        preview_dompl_import_with_ledger(&fixture.service, Some(&tab_id), &exported.bytes, &ledger)
            .expect("agent preview");
    assert_eq!(agent_preview.id, "greeter-ext");
    assert!(agent_preview.compatible);
    assert!(agent_preview.unsigned);
    assert!(agent_preview.consent.required);
    assert!(!agent_preview.consent.accepted);
    let agent_decision_id = agent_preview
        .consent
        .decision_id
        .clone()
        .expect("unconfined agent decision_id");
    assert_eq!(agent_preview.doc_source.as_deref(), Some("SKILL.md"));
    assert!(agent_preview
        .doc_preview
        .as_deref()
        .unwrap_or("")
        .contains("greeter-ext Skill"));
    assert!(agent_preview
        .sensitive_permissions
        .iter()
        .any(|p| p.category == "network" && p.details.contains(&"api.example.com".to_string())));
    assert!(agent_preview
        .sensitive_permissions
        .iter()
        .any(|p| p.category == "secrets" && p.key == "secrets"));
    assert!(agent_preview
        .sensitive_permissions
        .iter()
        .any(|p| p.category == "host_io" && p.key == "subprocess"));

    // Agent without decision_id is refused with ConsentRequired; with decision_id succeeds and
    // records the agent tab as the consent actor.
    let agent_no_consent = import_dompl_with_ledger(
        &fixture.service,
        Some(&tab_id),
        &exported.bytes,
        PluginPackageImportRequest::default(),
        &ledger,
    )
    .unwrap_err();
    assert!(matches!(
        agent_no_consent,
        PluginPackageError::ConsentRequired { .. }
    ));

    let agent_imported = import_dompl_with_ledger(
        &fixture.service,
        Some(&tab_id),
        &exported.bytes,
        PluginPackageImportRequest {
            decision_id: Some(agent_decision_id.clone()),
            ..Default::default()
        },
        &ledger,
    )
    .expect("unconfined agent import with decision_id succeeds");
    assert_eq!(agent_imported.id, "greeter-ext");
    let dompl_consent_id = format!("dompl:{}", exported.content_hash);
    assert_eq!(
        ledger.accepted_actor(&dompl_consent_id),
        Some(ConsentActor::AgentTab {
            tab_id: tab_id.clone(),
        })
    );
    fs::remove_dir_all(Path::new(&agent_imported.path)).unwrap();

    // Confined agent tab gets no decision_id and is refused Forbidden even with a decision_id.
    let confined_tab = {
        let mut mux = fixture.service.mux.write();
        let ws_id = mux.find_workspace_for_tab(&tab_id).unwrap();
        let id = mux.create_tab(&ws_id).unwrap();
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
    let confined_preview = preview_dompl_import_with_ledger(
        &fixture.service,
        Some(&confined_tab),
        &exported.bytes,
        &ledger,
    )
    .expect("confined preview");
    assert!(confined_preview.consent.decision_id.is_none());
    let confined_err = import_dompl_with_ledger(
        &fixture.service,
        Some(&confined_tab),
        &exported.bytes,
        PluginPackageImportRequest {
            decision_id: Some(agent_decision_id),
            ..Default::default()
        },
        &ledger,
    )
    .unwrap_err();
    assert!(
        matches!(confined_err, PluginPackageError::Forbidden(ref msg) if msg.contains("confined")),
        "expected confined refusal, got {confined_err:?}"
    );

    // Owner preview still receives decision_id and owner confirmation remains enforced unchanged.
    let owner_preview =
        preview_dompl_import_with_ledger(&fixture.service, None, &exported.bytes, &ledger)
            .expect("owner preview");
    let decision_id = owner_preview
        .consent
        .decision_id
        .clone()
        .expect("owner decision_id");

    // Owner without decision_id is refused once.
    let owner_no_consent = import_dompl_with_ledger(
        &fixture.service,
        None,
        &exported.bytes,
        PluginPackageImportRequest::default(),
        &ledger,
    )
    .unwrap_err();
    assert!(matches!(
        owner_no_consent,
        PluginPackageError::ConsentRequired { .. }
    ));
    assert!(!fixture
        .service
        .agent_pad_data_dir
        .join("plugins")
        .join("greeter-ext")
        .exists());

    // Owner WITH decision_id installs cleanly as unsigned third-party local plugin.
    let imported = import_dompl_with_ledger(
        &fixture.service,
        None,
        &exported.bytes,
        PluginPackageImportRequest {
            decision_id: Some(decision_id),
            ..Default::default()
        },
        &ledger,
    )
    .expect("owner import succeeds");
    assert_eq!(imported.id, "greeter-ext");
    assert_eq!(imported.agent_verbs, vec!["ping"]);
    assert_eq!(
        ledger.accepted_actor(&dompl_consent_id),
        Some(ConsentActor::Owner)
    );
    assert!(Path::new(&imported.path).join("plugin.json").is_file());
    assert!(Path::new(&imported.path).join("plugin.js").is_file());
    assert!(Path::new(&imported.path).join("SKILL.md").is_file());
    assert!(!Path::new(&imported.path).join("grants.yaml").exists());
}

#[test]
fn validation_failure_installs_nothing() {
    let (_ws_dir, fixture, _tab_id) = setup_fixture();
    let ledger = ConsentLedger::default();

    // 1. Throwing plugin.js fails real QuickJS load before anything touches plugins/.
    let (_, bad_js_bytes) = pack_dompl(
        PluginPackageMeta {
            id: "broken-js".into(),
            version: "0.1.0".into(),
            display_name: "Broken JS".into(),
            description: None,
            entry: "plugin.js".into(),
            min_codeterm: None,
            host_api: Some(2),
            license: None,
            homepage: None,
            capabilities: Vec::new(),
            bundled_apps: Vec::new(),
        },
        "1.24.0",
        vec![
            (
                "plugin.json".into(),
                sample_plugin_manifest_json("broken-js", "").into_bytes(),
            ),
            (
                "plugin.js".into(),
                b"throw new Error('boom-at-load');".to_vec(),
            ),
        ],
        None,
    )
    .expect("pack valid zip with broken js");

    let err = preview_dompl_import_with_ledger(&fixture.service, None, &bad_js_bytes, &ledger)
        .unwrap_err();
    assert!(
        matches!(err, PluginPackageError::InvalidPackage(ref msg) if msg.contains("boom-at-load")),
        "expected QuickJS load refusal, got {err:?}"
    );
    assert!(!fixture
        .service
        .agent_pad_data_dir
        .join("plugins")
        .join("broken-js")
        .exists());

    // 2. Typo'd manifest key fails strict manifest parse before anything is installed.
    let (_, bad_manifest_bytes) = pack_dompl(
        PluginPackageMeta {
            id: "typo-plugin".into(),
            version: "0.1.0".into(),
            display_name: "Typo".into(),
            description: None,
            entry: "plugin.js".into(),
            min_codeterm: None,
            host_api: Some(2),
            license: None,
            homepage: None,
            capabilities: Vec::new(),
            bundled_apps: Vec::new(),
        },
        "1.24.0",
        vec![
            (
                "plugin.json".into(),
                br#"{"id":"typo-plugin","version":"0.1.0","displayName":"Typo","hostApi":2,"hostIoJobs":true,"unknownKey":1,"entry":"plugin.js"}"#.to_vec(),
            ),
            ("plugin.js".into(), b"module.exports.default = {};".to_vec()),
        ],
        None,
    )
    .expect("pack valid zip with typo manifest");

    let err = import_dompl_with_ledger(
        &fixture.service,
        None,
        &bad_manifest_bytes,
        PluginPackageImportRequest::default(),
        &ledger,
    )
    .unwrap_err();
    assert!(
        matches!(err, PluginPackageError::InvalidPackage(ref msg) if msg.contains("unknownKey")),
        "expected manifest refusal naming unknownKey, got {err:?}"
    );
    assert!(!fixture
        .service
        .agent_pad_data_dir
        .join("plugins")
        .join("typo-plugin")
        .exists());
}

#[test]
fn reserved_system_and_official_channel_ids_are_refused() {
    let (_ws_dir, fixture, tab_id) = setup_fixture();
    let ledger = ConsentLedger::default();

    // 1. Reserved system ids ("browser" and embedded codeterm-core "chat-preprocessor") are refused.
    for reserved_id in ["browser", "chat-preprocessor"] {
        let (_, system_bytes) = pack_dompl(
            PluginPackageMeta {
                id: reserved_id.into(),
                version: "9.9.9".into(),
                display_name: format!("Spoofed {reserved_id}"),
                description: None,
                entry: "plugin.js".into(),
                min_codeterm: None,
                host_api: Some(2),
                license: None,
                homepage: None,
                capabilities: Vec::new(),
                bundled_apps: Vec::new(),
            },
            "1.24.0",
            vec![
                (
                    "plugin.json".into(),
                    sample_plugin_manifest_json(reserved_id, "").into_bytes(),
                ),
                (
                    "plugin.js".into(),
                    sample_plugin_js(reserved_id).into_bytes(),
                ),
            ],
            None,
        )
        .expect("pack spoofed reserved plugin");

        let err = preview_dompl_import_with_ledger(
            &fixture.service,
            Some(&tab_id),
            &system_bytes,
            &ledger,
        )
        .unwrap_err();
        assert!(
            matches!(err, PluginPackageError::Forbidden(ref msg) if msg.contains("reserved")),
            "expected reserved system id refusal for agent on {reserved_id}, got {err:?}"
        );
        let err = preview_dompl_import_with_ledger(&fixture.service, None, &system_bytes, &ledger)
            .unwrap_err();
        assert!(
            matches!(err, PluginPackageError::Forbidden(ref msg) if msg.contains("reserved")),
            "expected reserved system id refusal for owner on {reserved_id}, got {err:?}"
        );
    }

    // 2. Official-channel plugin id (listed in cached codeterm-plugins channel) is refused.
    let channel_dir = fixture
        .service
        .agent_pad_data_dir
        .join("channels")
        .join("codeterm-plugins");
    fs::create_dir_all(&channel_dir).unwrap();
    fs::write(
        channel_dir.join("channel.json"),
        r#"{"name":"codeterm-plugins","plugins":[{"id":"telegram","path":"telegram","version":"1.0.0"}]}"#,
    )
    .unwrap();

    let (_, official_bytes) = pack_dompl(
        PluginPackageMeta {
            id: "telegram".into(),
            version: "9.9.9".into(),
            display_name: "Spoofed Telegram".into(),
            description: None,
            entry: "plugin.js".into(),
            min_codeterm: None,
            host_api: Some(2),
            license: None,
            homepage: None,
            capabilities: Vec::new(),
            bundled_apps: Vec::new(),
        },
        "1.24.0",
        vec![
            (
                "plugin.json".into(),
                sample_plugin_manifest_json("telegram", "").into_bytes(),
            ),
            (
                "plugin.js".into(),
                sample_plugin_js("telegram").into_bytes(),
            ),
        ],
        None,
    )
    .expect("pack spoofed official");

    let err = preview_dompl_import_with_ledger(&fixture.service, None, &official_bytes, &ledger)
        .unwrap_err();
    assert!(
        matches!(err, PluginPackageError::Forbidden(ref msg) if msg.contains("official")),
        "expected official-channel id refusal, got {err:?}"
    );
}

#[test]
fn plugin_with_bundled_apps_registers_them_as_read_only_plugin_bundled_apps() {
    let (_ws_dir, fixture, _tab_id) = setup_fixture();
    let ledger = ConsentLedger::default();

    let extra = r#",
  "apps": [{
    "slug": "companion-view",
    "title": "Companion View",
    "description": "Bundled companion workspace app",
    "icon": "sparkles",
    "dir": "apps/companion-view",
    "entry": "index.html"
  }]"#;
    let (_, bytes) = pack_dompl(
        PluginPackageMeta {
            id: "companion-ext".into(),
            version: "0.1.0".into(),
            display_name: "Companion Ext".into(),
            description: Some("Carries a bundled app".into()),
            entry: "plugin.js".into(),
            min_codeterm: None,
            host_api: Some(2),
            license: None,
            homepage: None,
            capabilities: vec!["bundledApps".into()],
            bundled_apps: vec!["companion-view".into()],
        },
        "1.24.0",
        vec![
            (
                "plugin.json".into(),
                sample_plugin_manifest_json("companion-ext", extra).into_bytes(),
            ),
            (
                "plugin.js".into(),
                sample_plugin_js("companion-ext").into_bytes(),
            ),
            (
                "apps/companion-view/index.html".into(),
                b"<!doctype html><h1>Companion</h1>".to_vec(),
            ),
        ],
        None,
    )
    .expect("pack plugin with bundled app");

    let preview =
        preview_dompl_import_with_ledger(&fixture.service, None, &bytes, &ledger).expect("preview");
    assert_eq!(preview.bundled_apps.len(), 1);
    assert_eq!(preview.bundled_apps[0].slug, "companion-view");
    let decision_id = preview.consent.decision_id.expect("owner decision_id");

    let imported = import_dompl_with_ledger(
        &fixture.service,
        None,
        &bytes,
        PluginPackageImportRequest {
            decision_id: Some(decision_id),
            ..Default::default()
        },
        &ledger,
    )
    .expect("import with bundled app");
    assert_eq!(imported.bundled_apps, vec!["companion-view"]);

    let listed = fixture
        .service
        .workspace_apps()
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list apps");
    let app = listed
        .saved
        .iter()
        .find(|a| a.slug == "companion-view")
        .expect("bundled app registered in catalog");
    assert_eq!(app.bundled_by_plugin.as_deref(), Some("companion-ext"));

    // Read-only: deleting separately must fail with AppBundledWithPlugin.
    let del_err = fixture
        .service
        .workspace_apps()
        .delete_saved(&fixture.service, None, None, "companion-view")
        .unwrap_err();
    assert!(matches!(
        del_err,
        WorkspaceAppError::AppBundledWithPlugin { .. }
    ));
}

#[test]
fn host_local_grants_and_incompatible_min_codeterm_are_refused() {
    codeterm_build_info::install_version("1.24.0");
    let (_ws_dir, fixture, _tab_id) = setup_fixture();
    let ledger = ConsentLedger::default();

    // 1. Archive attempting to smuggle grants.yaml is refused by shared container rules.
    let smuggled = crate::service::package_container::tests::build_raw_zip(&[
        (PACKAGE_MANIFEST_FILE, b"{}", 0o100644),
        (
            "files/grants.yaml",
            b"permissions:\n  spawn_agents: true\n",
            0o100644,
        ),
    ]);
    assert!(matches!(
        read_dompl(&smuggled),
        Err(PluginPackageError::InvalidPackage(_))
    ));

    // 2. Incompatible minCodeterm surfaces in preview and refuses import.
    let (_, future_bytes) = pack_dompl(
        PluginPackageMeta {
            id: "future-ext".into(),
            version: "0.1.0".into(),
            display_name: "Future Ext".into(),
            description: None,
            entry: "plugin.js".into(),
            min_codeterm: Some("99.0.0".into()),
            host_api: Some(2),
            license: None,
            homepage: None,
            capabilities: Vec::new(),
            bundled_apps: Vec::new(),
        },
        "1.24.0",
        vec![
            (
                "plugin.json".into(),
                sample_plugin_manifest_json("future-ext", r#", "minCodeterm": "99.0.0""#)
                    .into_bytes(),
            ),
            (
                "plugin.js".into(),
                sample_plugin_js("future-ext").into_bytes(),
            ),
        ],
        None,
    )
    .expect("pack future plugin");

    let preview = preview_dompl_import_with_ledger(&fixture.service, None, &future_bytes, &ledger)
        .expect("preview incompatible plugin");
    assert!(!preview.compatible);
    assert!(preview
        .compatibility_error
        .as_deref()
        .unwrap_or("")
        .contains("99.0.0"));
    assert!(preview.consent.decision_id.is_none());

    let import_err = import_dompl_with_ledger(
        &fixture.service,
        None,
        &future_bytes,
        PluginPackageImportRequest::default(),
        &ledger,
    )
    .unwrap_err();
    assert!(matches!(import_err, PluginPackageError::InvalidPackage(_)));
}
