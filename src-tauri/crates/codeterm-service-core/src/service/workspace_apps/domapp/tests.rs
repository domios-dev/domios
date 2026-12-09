use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use codeterm_plugin::bundled_apps::{BundledAppRegistryHandle, PluginBundledAppDescriptor};
use codeterm_types::team::Team;
use include_dir::{Dir, DirEntry, File};

use super::format::{pack_domapp, read_domapp};
use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::team_template_payload::{AppSetupSpec, TeamBundledAppSpec};
use crate::service::team_template_start::{ConsentActor, ConsentLedger};
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::core_apps;
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{
    AppBackendSpec, AppCliSpec, AppForkProvenance, AppScope, CoreAppAudience,
    OpenWorkspaceAppRequest, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource,
    WORKSPACE_APP_PROTOCOL_VERSION,
};
use codeterm_types::plan::{ExecutionIntent, ExecutionSandboxPolicy};

fn setup_fixture() -> (
    tempfile::TempDir,
    ServiceFixture,
    String,
    String,
    String,
    String,
    String,
) {
    let ws_dir = tempfile::tempdir().unwrap();
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace(
        "Studio".into(),
        Some(ws_dir.path().to_string_lossy().into_owned()),
    );
    let team_a = Team::new(&ws.id, 1);
    let team_b = Team::new(&ws.id, 2);
    mux.upsert_team(team_a.clone());
    mux.upsert_team(team_b.clone());
    let tab_a = mux.create_tab(&ws.id).unwrap();
    let tab_b = mux.create_tab(&ws.id).unwrap();
    mux.get_tab_mut(&tab_a).unwrap().team_id = Some(team_a.id.clone());
    mux.get_tab_mut(&tab_b).unwrap().team_id = Some(team_b.id.clone());
    let fixture = ServiceFixture::new(mux);
    (ws_dir, fixture, ws.id, team_a.id, team_b.id, tab_a, tab_b)
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

/// Minimal deterministic Stored-ZIP builder for crafting hostile archive fixtures (zip-slip,
/// symlinks, absolute paths, tampered entries) without adding an extra crate dependency.
fn build_raw_zip(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for &(name, data, unix_mode) in entries {
        let name_bytes = name.as_bytes();
        let offset = out.len() as u32;
        let checksum = crc32(data);
        let len = data.len() as u32;

        // Local file header
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // method: Stored
        out.extend_from_slice(&0u16.to_le_bytes()); // time
        out.extend_from_slice(&0u16.to_le_bytes()); // date
        out.extend_from_slice(&checksum.to_le_bytes());
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        // Central directory header
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&((3u16 << 8) | 20u16).to_le_bytes()); // version made by: Unix
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0u16.to_le_bytes()); // flags
        central.extend_from_slice(&0u16.to_le_bytes()); // method: Stored
        central.extend_from_slice(&0u16.to_le_bytes()); // time
        central.extend_from_slice(&0u16.to_le_bytes()); // date
        central.extend_from_slice(&checksum.to_le_bytes());
        central.extend_from_slice(&len.to_le_bytes());
        central.extend_from_slice(&len.to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra len
        central.extend_from_slice(&0u16.to_le_bytes()); // comment len
        central.extend_from_slice(&0u16.to_le_bytes()); // disk number
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        central.extend_from_slice(&(unix_mode << 16).to_le_bytes()); // external attrs
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }

    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);

    // End of central directory
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn sample_manifest(slug: &str) -> DomappManifest {
    DomappManifest {
        format: DOMAPP_FORMAT_VERSION.to_string(),
        slug: slug.to_string(),
        title: "Sample App".to_string(),
        icon: "box".to_string(),
        description: "Portable sample app".to_string(),
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        entry: "index.html".to_string(),
        open_handles: vec!["ping".to_string()],
        opens: Vec::new(),
        embeds: Vec::new(),
        backend: None,
        setup: None,
        secrets: Vec::new(),
        when: vec!["inspect sample".to_string()],
        cli: Some(AppCliSpec {
            command: "sample-cli".to_string(),
            entry: None,
            runtime: None,
            help: Some("sample-cli --help".to_string()),
        }),
        skill: Some("sample-skill".to_string()),
        audience: Some(CoreAppAudience::All),
        forked_from: None,
        content_hash: String::new(),
        exported_by: "1.24.0".to_string(),
    }
}

fn collect_relative_files(root: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let path = entry.path();
            if path.is_dir() {
                stack.push((path, rel));
            } else if name != store::MANIFEST_FILE {
                out.insert(rel, fs::read(path).unwrap());
            }
        }
    }
    out
}

#[test]
fn round_trip_export_and_import_preserves_files_byte_equal_with_provenance_and_strip_rules() {
    let (_ws_dir, fixture, ws_id, team_a, team_b, _tab_a, _tab_b) = setup_fixture();
    let apps = fixture.service.workspace_apps();
    let ledger = ConsentLedger::default();

    let src = tempfile::tempdir().unwrap();
    fs::write(
        src.path().join("index.html"),
        b"<!doctype html><h1>Hello</h1>",
    )
    .unwrap();
    fs::create_dir_all(src.path().join("assets")).unwrap();
    let binary_blob = vec![0u8, 1, 2, 255, 137, 80, 78, 71];
    fs::write(src.path().join("assets/logo.bin"), &binary_blob).unwrap();
    fs::write(
        src.path().join("package.json"),
        br#"{"name":"demo","dependencies":{"tiny":"1.0.0"}}"#,
    )
    .unwrap();
    fs::write(
        src.path().join("package-lock.json"),
        b"{\"lockfileVersion\":3}",
    )
    .unwrap();
    fs::write(src.path().join("SKILL.md"), b"# Demo Skill\nUse demo.\n").unwrap();

    // Stripped artifacts that must NOT travel in .domapp:
    fs::create_dir_all(src.path().join("node_modules/tiny")).unwrap();
    fs::write(
        src.path().join("node_modules/tiny/index.js"),
        b"module.exports=1;",
    )
    .unwrap();
    fs::create_dir_all(src.path().join(".venv/bin")).unwrap();
    fs::write(src.path().join(".venv/bin/python"), b"fake").unwrap();
    fs::create_dir_all(src.path().join(".git")).unwrap();
    fs::write(src.path().join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
    fs::write(src.path().join(".env"), b"SECRET=123").unwrap();
    fs::write(src.path().join(".env.local"), b"TOKEN=abc").unwrap();
    fs::write(src.path().join("state.db"), b"sqlite").unwrap();
    fs::write(src.path().join("private.key"), b"key").unwrap();
    fs::write(src.path().join("debug.log"), b"log").unwrap();

    let team_scope = AppScope::Team {
        team_id: team_a.clone(),
    };
    let (saved_path, _) = store::save_dir_app(
        &fixture.service.agent_pad_data_dir,
        src.path(),
        "index.html",
        SavedWorkspaceApp {
            id: "app_demo0001".into(),
            slug: "demo-tool".into(),
            workspace_id: ws_id.clone(),
            scope: team_scope.clone(),
            installed_scopes: vec![team_scope],
            bundled_by_team: None,
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title: "Demo Tool".into(),
            description: "Interactive demo".into(),
            icon: "sparkles".into(),
            open_handles: vec!["checkin".into()],
            opens: Vec::new(),
            embeds: Vec::new(),
            when: vec!["run demo tool".into()],
            cli: Some(AppCliSpec {
                command: "demo".into(),
                entry: None,
                runtime: None,
                help: Some("demo --help".into()),
            }),
            skill: Some("demo-tool".into()),
            forked_from: None,
            imported_from: None,
            revision: 1,
            source: WorkspaceAppSource::Dir {
                path: String::new(),
                entry: "index.html".into(),
            },
            backend: Some(AppBackendSpec {
                command: "node".into(),
                args: vec!["server.mjs".into()],
                cwd: Some(".".into()),
                env: BTreeMap::from([
                    ("NODE_ENV".into(), "production".into()),
                    ("OPENAI_API_KEY".into(), "sk-proj-secret1234567890".into()),
                ]),
                mount: "/api".into(),
                health_path: Some("/api/health".into()),
                startup_timeout_ms: None,
            }),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: 100,
            updated_at: 100,
        },
    )
    .expect("save app");
    // Place stripped artifacts directly in the saved directory too so export stripping is directly exercised.
    fs::create_dir_all(saved_path.join("node_modules/tiny")).unwrap();
    fs::write(
        saved_path.join("node_modules/tiny/index.js"),
        b"module.exports=1;",
    )
    .unwrap();
    fs::create_dir_all(saved_path.join(".venv/bin")).unwrap();
    fs::write(saved_path.join(".venv/bin/python"), b"fake").unwrap();
    fs::create_dir_all(saved_path.join(".git")).unwrap();
    fs::write(saved_path.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
    fs::write(saved_path.join(".env"), b"SECRET=123").unwrap();
    fs::write(saved_path.join(".env.local"), b"TOKEN=abc").unwrap();
    fs::write(saved_path.join("state.db"), b"sqlite").unwrap();
    fs::write(saved_path.join("private.key"), b"key").unwrap();
    fs::write(saved_path.join("debug.log"), b"log").unwrap();

    let exported = apps
        .export_domapp_bytes(&fixture.service, None, "demo-tool", Some(&ws_id))
        .expect("export domapp");
    assert_eq!(exported.secrets_stripped, vec!["OPENAI_API_KEY"]);
    assert_eq!(
        exported.manifest.setup,
        Some(AppSetupSpec {
            command: "npm".into(),
            args: vec!["ci".into(), "--omit=dev".into(), "--ignore-scripts".into()],
        })
    );
    let backend = exported.manifest.backend.as_ref().expect("backend kept");
    assert_eq!(
        backend.env.get("NODE_ENV").map(String::as_str),
        Some("production")
    );
    assert!(!backend.env.contains_key("OPENAI_API_KEY"));
    assert_eq!(exported.manifest.secrets.len(), 1);
    assert_eq!(exported.manifest.secrets[0].name, "OPENAI_API_KEY");

    let parsed = read_domapp(&exported.bytes).expect("strict read succeeds");
    assert!(parsed.skill_md.is_some());
    let packed_paths: Vec<&str> = parsed.files.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(
        packed_paths,
        vec![
            "assets/logo.bin",
            "index.html",
            "package-lock.json",
            "package.json"
        ]
    );

    // Strip setup before testing offline import into another scope (no network npm in unit tests).
    let mut offline_manifest = parsed.manifest.clone();
    offline_manifest.setup = None;
    let (_, offline_bytes) = pack_domapp(
        offline_manifest,
        parsed.files.clone(),
        parsed.skill_md.clone(),
    )
    .unwrap();

    // Owner preview gets consent decision_id (because backend is present) and sees slug collision.
    let preview = apps
        .preview_domapp_import_with_ledger(
            &fixture.service,
            None,
            &offline_bytes,
            &DomappImportRequest {
                scope: Some(AppScope::Team {
                    team_id: team_b.clone(),
                }),
                ..Default::default()
            },
            &ledger,
        )
        .expect("preview");
    assert!(preview.slug_collision);
    assert_eq!(preview.resolved_slug, "demo-tool-2");
    assert!(preview.consent.required);
    assert_eq!(preview.consent.reasons, vec!["new_grants"]);
    let decision_id = preview
        .consent
        .decision_id
        .clone()
        .expect("owner decision_id");

    // Import into Team B with owner consent.
    let imported = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &offline_bytes,
            DomappImportRequest {
                scope: Some(AppScope::Team {
                    team_id: team_b.clone(),
                }),
                decision_id: Some(decision_id),
                ..Default::default()
            },
            0,
            &ledger,
        )
        .expect("import with owner consent");
    assert_eq!(imported.slug, "demo-tool-2");
    assert!(imported.slug_disambiguated);
    assert_eq!(
        imported.saved_app.scope,
        AppScope::Team {
            team_id: team_b.clone()
        }
    );
    assert!(!imported.saved_app.core);
    assert!(imported.saved_app.bundled_by_team.is_none());
    assert!(imported.saved_app.bundled_by_plugin.is_none());
    let prov = imported
        .saved_app
        .imported_from
        .as_ref()
        .expect("imported_from provenance");
    assert_eq!(prov.file_hash, preview.file_hash);
    assert_eq!(prov.exported_by, preview.exported_by);

    // Verify all files on disk are byte-equal to the stripped source files + SKILL.md.
    let imported_files = collect_relative_files(Path::new(&imported.dir));
    assert_eq!(
        imported_files.get("index.html").unwrap(),
        b"<!doctype html><h1>Hello</h1>"
    );
    assert_eq!(imported_files.get("assets/logo.bin").unwrap(), &binary_blob);
    assert_eq!(
        imported_files.get("SKILL.md").unwrap(),
        b"# Demo Skill\nUse demo.\n"
    );
    assert!(!imported_files.contains_key(".env"));
    assert!(!imported_files.contains_key("state.db"));
    assert!(!imported_files.contains_key("private.key"));
    assert!(!imported_files.contains_key("debug.log"));
}

#[test]
fn hostile_packages_are_refused_for_zip_slip_symlink_absolute_oversize_version_and_tampering() {
    // 1. Zip-slip (../)
    let zip_slip = build_raw_zip(&[
        ("../evil.txt", b"pwn", 0o100644),
        ("manifest.json", b"{}", 0o100644),
    ]);
    assert!(matches!(
        read_domapp(&zip_slip),
        Err(WorkspaceAppError::InvalidPackage(_))
    ));

    // 2. Absolute path
    let abs_zip = build_raw_zip(&[
        ("/etc/passwd", b"root:x", 0o100644),
        ("manifest.json", b"{}", 0o100644),
    ]);
    assert!(matches!(
        read_domapp(&abs_zip),
        Err(WorkspaceAppError::InvalidPackage(_))
    ));

    // 3. Symlink entry (Unix S_IFLNK = 0o120777)
    let symlink_zip = build_raw_zip(&[
        ("files/index.html", b"/etc/passwd", 0o120777),
        ("manifest.json", b"{}", 0o100644),
    ]);
    let err = read_domapp(&symlink_zip).unwrap_err();
    assert!(
        matches!(err, WorkspaceAppError::InvalidPackage(ref m) if m.contains("link")),
        "expected symlink refusal, got {err:?}"
    );

    // 4. Oversize raw archive
    let huge = vec![0u8; DOMAPP_MAX_ARCHIVE_BYTES + 1];
    assert!(matches!(
        read_domapp(&huge),
        Err(WorkspaceAppError::PayloadTooLarge(_))
    ));

    // 5. Wrong format version -> one-sentence refusal
    let wrong_ver_manifest = br#"{"format":"domios.package/99","kind":"app","content_hash":"sha256:00","exported_by":"2.0.0","meta":{"slug":"x","title":"X","icon":"box","description":"d","protocol_version":1,"entry":"index.html"}}"#;
    let wrong_ver = build_raw_zip(&[
        ("manifest.json", wrong_ver_manifest, 0o100644),
        ("files/index.html", b"<h1>hi</h1>", 0o100644),
    ]);
    let err = read_domapp(&wrong_ver).unwrap_err();
    match err {
        WorkspaceAppError::InvalidPackage(msg) => {
            assert!(msg.contains("domios.package/99"), "unexpected msg: {msg}");
            assert!(msg.contains(DOMAPP_FORMAT_VERSION), "unexpected msg: {msg}");
            assert!(
                !msg.contains('\n'),
                "version mismatch must be one sentence: {msg}"
            );
        }
        other => panic!("expected InvalidPackage, got {other:?}"),
    }

    // 6. Tampered content (hash mismatch)
    let (_pkg, valid_bytes) = pack_domapp(
        sample_manifest("tamper-test"),
        vec![("index.html".into(), b"<h1>Original</h1>".to_vec())],
        None,
    )
    .expect("pack valid");
    let valid_entries = codeterm_team_package::read_zip_entries(
        &valid_bytes,
        &crate::service::package_container::format::package_limits(),
    )
    .expect("read valid zip");
    let manifest_json = valid_entries
        .iter()
        .find(|(name, _)| name == "manifest.json")
        .map(|(_, bytes)| bytes.clone())
        .expect("manifest.json");
    let tampered = build_raw_zip(&[
        ("manifest.json", &manifest_json, 0o100644),
        ("files/index.html", b"<h1>TAMPERED</h1>", 0o100644),
    ]);
    let err = read_domapp(&tampered).unwrap_err();
    assert!(
        matches!(err, WorkspaceAppError::InvalidPackage(ref m) if m.contains("content_hash")),
        "expected hash mismatch refusal, got {err:?}"
    );
}

#[test]
fn agent_and_owner_confirm_host_commands_while_confined_tab_is_refused() {
    let (_ws_dir, fixture, ws_id, _team_a, _team_b, tab_a, tab_b) = setup_fixture();
    let apps = fixture.service.workspace_apps();
    let ledger = ConsentLedger::default();

    let mut manifest = sample_manifest("with-setup");
    #[cfg(windows)]
    {
        manifest.setup = Some(AppSetupSpec {
            command: "cmd".into(),
            args: vec![
                "/C".into(),
                "if defined CODETERM_API_TOKEN (exit /b 9) else (echo ok>setup-ran.txt)".into(),
            ],
        });
    }
    #[cfg(not(windows))]
    {
        manifest.setup = Some(AppSetupSpec {
            command: "sh".into(),
            args: vec![
                "-c".into(),
                "if [ -n \"$CODETERM_API_TOKEN\" ]; then exit 9; fi; echo ok > setup-ran.txt"
                    .into(),
            ],
        });
    }

    let (pkg, bytes) = pack_domapp(
        manifest,
        vec![("index.html".into(), b"<h1>Setup App</h1>".to_vec())],
        None,
    )
    .expect("pack");
    let domapp_consent_id = format!("domapp:{}", pkg.manifest.content_hash);

    // Unconfined local agent preview DOES issue a decision_id.
    let agent_preview = apps
        .preview_domapp_import_with_ledger(
            &fixture.service,
            Some(&tab_a),
            &bytes,
            &DomappImportRequest::default(),
            &ledger,
        )
        .expect("agent preview");
    assert!(agent_preview.consent.required);
    assert!(!agent_preview.consent.accepted);
    let agent_decision = agent_preview
        .consent
        .decision_id
        .clone()
        .expect("unconfined agent decision_id");

    // Agent without decision_id is refused ConsentRequired.
    let agent_no_consent = apps
        .import_domapp_with_ledger(
            &fixture.service,
            Some(&tab_a),
            &bytes,
            DomappImportRequest {
                workspace_id: Some(ws_id.clone()),
                ..Default::default()
            },
            0,
            &ledger,
        )
        .unwrap_err();
    assert!(
        matches!(agent_no_consent, WorkspaceAppError::ConsentRequired { .. }),
        "agent without confirmation must be refused ConsentRequired, got {agent_no_consent:?}"
    );

    // Agent WITH decision_id succeeds, runs setup with CODETERM_* stripped, and records actor = agent tab.
    let agent_imported = apps
        .import_domapp_with_ledger(
            &fixture.service,
            Some(&tab_a),
            &bytes,
            DomappImportRequest {
                slug: Some("with-setup-agent".into()),
                workspace_id: Some(ws_id.clone()),
                decision_id: Some(agent_decision.clone()),
                ..Default::default()
            },
            0,
            &ledger,
        )
        .expect("unconfined agent import with decision_id succeeds");
    assert!(Path::new(&agent_imported.dir)
        .join("setup-ran.txt")
        .is_file());
    assert_eq!(
        ledger.accepted_actor(&domapp_consent_id),
        Some(ConsentActor::AgentTab {
            tab_id: tab_a.clone(),
        })
    );

    // Confined agent tab gets no decision_id and is refused Forbidden.
    if let Some(tab) = fixture.service.mux.write().get_tab_mut(&tab_b) {
        tab.restorable_launch.execution_sandbox = Some(ExecutionSandboxPolicy {
            intent: ExecutionIntent::ReadOnly,
            cwd: fixture.service.agent_pad_data_dir.display().to_string(),
            launch_args: Vec::new(),
            runtime_mode: None,
            writable_roots: Vec::new(),
            environment: Default::default(),
        });
    }
    let confined_preview = apps
        .preview_domapp_import_with_ledger(
            &fixture.service,
            Some(&tab_b),
            &bytes,
            &DomappImportRequest::default(),
            &ledger,
        )
        .expect("confined preview");
    assert!(confined_preview.consent.decision_id.is_none());
    let confined_err = apps
        .import_domapp_with_ledger(
            &fixture.service,
            Some(&tab_b),
            &bytes,
            DomappImportRequest {
                slug: Some("with-setup-confined".into()),
                workspace_id: Some(ws_id),
                decision_id: Some(agent_decision),
                ..Default::default()
            },
            0,
            &ledger,
        )
        .unwrap_err();
    assert!(
        matches!(confined_err, WorkspaceAppError::Forbidden(ref msg) if msg.contains("confined")),
        "expected confined refusal, got {confined_err:?}"
    );

    // Owner preview still issues decision_id and owner without decision_id is still refused.
    let owner_preview = apps
        .preview_domapp_import_with_ledger(
            &fixture.service,
            None,
            &bytes,
            &DomappImportRequest::default(),
            &ledger,
        )
        .expect("owner preview");
    let owner_decision = owner_preview
        .consent
        .decision_id
        .clone()
        .expect("owner decision_id");

    let owner_no_consent = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &bytes,
            DomappImportRequest::default(),
            0,
            &ledger,
        )
        .unwrap_err();
    assert!(matches!(
        owner_no_consent,
        WorkspaceAppError::ConsentRequired { .. }
    ));

    // Owner WITH decision_id succeeds and records Owner actor.
    let imported = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &bytes,
            DomappImportRequest {
                decision_id: Some(owner_decision),
                ..Default::default()
            },
            0,
            &ledger,
        )
        .expect("owner import succeeds");
    assert!(Path::new(&imported.dir).join("setup-ran.txt").is_file());
    assert_eq!(
        ledger.accepted_actor(&domapp_consent_id),
        Some(ConsentActor::Owner)
    );
}

static TEST_CORE_ENTRIES: &[DirEntry<'static>] = &[
    DirEntry::File(File::new(
        "board/domios-app.json",
        br#"{
            "slug": "board",
            "title": "Core Board",
            "description": "Core visual board",
            "icon": "layout",
            "entry": "index.html",
            "revision": 3
        }"#,
    )),
    DirEntry::File(File::new("board/index.html", b"<h1>Core Board</h1>")),
    DirEntry::File(File::new("board/SKILL.md", b"# Core Board Skill")),
];
static TEST_CORE_ROOT: Dir<'static> =
    Dir::new("", &[DirEntry::Dir(Dir::new("board", TEST_CORE_ENTRIES))]);
static TEST_CORE_HASHES: &[(&str, &str)] = &[("board", "0000")];

#[test]
fn core_and_bundled_export_produces_editable_copy_with_forked_from_provenance() {
    let _core_guard = core_apps::install_for_test(TEST_CORE_HASHES, &TEST_CORE_ROOT);
    let (_ws_dir, fixture, _ws_id, team_a, _team_b, _tab_a, _tab_b) = setup_fixture();
    let apps = fixture.service.workspace_apps();
    let ledger = ConsentLedger::default();

    // 1. Export Core app -> import -> editable copy with forked_from & disambiguated slug.
    let core_exported = apps
        .export_domapp_bytes(&fixture.service, None, "board", None)
        .expect("export core app");
    assert_eq!(
        core_exported.manifest.forked_from,
        Some(AppForkProvenance {
            slug: "board".into(),
            revision: 3,
            version: None,
            upstream_updated: false,
        })
    );
    let core_imported = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &core_exported.bytes,
            DomappImportRequest::default(),
            0,
            &ledger,
        )
        .expect("import exported core app");
    assert_eq!(core_imported.slug, "board-2");
    assert!(core_imported.slug_disambiguated);
    assert!(!core_imported.saved_app.core);
    assert_eq!(
        core_imported.saved_app.forked_from,
        Some(AppForkProvenance {
            slug: "board".into(),
            revision: 3,
            version: None,
            upstream_updated: false,
        })
    );
    assert!(core_imported.saved_app.imported_from.is_some());

    // 2. Export Team-bundled app -> import -> editable copy with forked_from provenance.
    let team_spec = TeamBundledAppSpec {
        slug: "team-widget".into(),
        title: "Team Widget".into(),
        description: "Bundled with team".into(),
        icon: "users".into(),
        dir: "apps/team-widget".into(),
        entry: "index.html".into(),
        auto_open: false,
        open_handles: Vec::new(),
        opens: Vec::new(),
        when: Vec::new(),
        cli: None,
        skill: None,
        backend: None,
        setup: None,
    };
    apps.register_team_bundled_app(
        &fixture.service,
        &team_a,
        &team_spec,
        &[("index.html".into(), b"<h1>Team Widget</h1>".to_vec())],
    )
    .expect("register team bundled app");

    let team_exported = apps
        .export_domapp_bytes(&fixture.service, None, "team-widget", None)
        .expect("export team bundled app");
    assert_eq!(
        team_exported.manifest.forked_from,
        Some(AppForkProvenance {
            slug: "team-widget".into(),
            revision: 1,
            version: None,
            upstream_updated: false,
        })
    );
    let team_imported = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &team_exported.bytes,
            DomappImportRequest::default(),
            0,
            &ledger,
        )
        .expect("import team bundled export");
    assert_eq!(team_imported.slug, "team-widget-2");
    assert!(team_imported.saved_app.bundled_by_team.is_none());
    assert!(team_imported.saved_app.forked_from.is_some());

    // 3. Export Plugin-bundled app -> import -> editable copy with forked_from provenance.
    let plugin_dir = tempfile::tempdir().unwrap();
    fs::write(plugin_dir.path().join("index.html"), b"<h1>Plugin App</h1>").unwrap();
    fixture.service.ext::<BundledAppRegistryHandle>().register(
        "demo-plugin",
        Arc::new(vec![PluginBundledAppDescriptor {
            plugin_id: "demo-plugin".into(),
            plugin_display_name: "Demo Plugin".into(),
            plugin_version: "1.0.0".into(),
            slug: "plugin-widget".into(),
            title: "Plugin Widget".into(),
            description: "Bundled with plugin".into(),
            icon: "sparkles".into(),
            dir: plugin_dir.path().to_path_buf(),
            entry: "index.html".into(),
            open_handles: Vec::new(),
            opens: Vec::new(),
            backend: None,
            when: vec![],
            cli: None,
            skill: None,
            embeds: vec![],
            audience: None,
            revision: 1,
            content_revision: 1,
            official_channel: false,
        }]),
    );

    let plugin_exported = apps
        .export_domapp_bytes(&fixture.service, None, "plugin-widget", None)
        .expect("export plugin bundled app");
    assert_eq!(
        plugin_exported.manifest.forked_from,
        Some(AppForkProvenance {
            slug: "plugin-widget".into(),
            revision: 1,
            version: None,
            upstream_updated: false,
        })
    );
    let plugin_imported = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &plugin_exported.bytes,
            DomappImportRequest::default(),
            0,
            &ledger,
        )
        .expect("import plugin bundled export");
    assert_eq!(plugin_imported.slug, "plugin-widget-2");
    assert!(plugin_imported.saved_app.bundled_by_plugin.is_none());
    assert!(plugin_imported.saved_app.forked_from.is_some());

    // 4. Explicit --slug collision is refused rather than overwriting.
    let collision_err = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &plugin_exported.bytes,
            DomappImportRequest {
                slug: Some("plugin-widget-2".into()),
                ..Default::default()
            },
            0,
            &ledger,
        )
        .unwrap_err();
    assert!(matches!(collision_err, WorkspaceAppError::BadRequest(_)));
}

#[test]
fn leaked_secret_and_excessive_file_count_are_refused() {
    let secret_err = pack_domapp(
        sample_manifest("leaky"),
        vec![
            ("index.html".into(), b"<h1>Leaky</h1>".to_vec()),
            (
                "app.js".into(),
                b"const k = 'sk-proj-abc1234567890secretkey';".to_vec(),
            ),
        ],
        None,
    )
    .unwrap_err();
    assert!(
        matches!(secret_err, WorkspaceAppError::InvalidPackage(ref m) if m.contains("secret")),
        "expected secret refusal, got {secret_err:?}"
    );

    let too_many: Vec<(String, Vec<u8>)> = (0..=store::MAX_SAVE_FILES)
        .map(|i| {
            if i == 0 {
                ("index.html".to_string(), b"<h1>x</h1>".to_vec())
            } else {
                (format!("f{i}.txt"), b"x".to_vec())
            }
        })
        .collect();
    let count_err = pack_domapp(sample_manifest("too-many"), too_many, None).unwrap_err();
    assert!(matches!(count_err, WorkspaceAppError::PayloadTooLarge(_)));
}

#[test]
fn read_app_docs_and_import_preview_expose_bundled_skill_md() {
    let _core_guard = core_apps::install_for_test(TEST_CORE_HASHES, &TEST_CORE_ROOT);
    let (ws_dir, fixture, ws_id, _team_a, _team_b, tab_a, tab_b) = setup_fixture();
    let apps = fixture.service.workspace_apps();
    let ledger = ConsentLedger::default();

    // 1. Core app exposes its embedded SKILL.md via COD-3377's read_app_docs.
    let core_docs = apps
        .read_app_docs(&fixture.service, Some(&tab_a), "board")
        .expect("core app docs");
    assert_eq!(core_docs["slug"], "board");
    assert_eq!(core_docs["content"], "# Core Board Skill");

    // 2. Export core app -> preview includes SKILL.md first lines -> import preserves SKILL.md for docs.
    let core_exported = apps
        .export_domapp_bytes(&fixture.service, None, "board", None)
        .expect("export core app");
    let preview = apps
        .preview_domapp_import_with_ledger(
            &fixture.service,
            None,
            &core_exported.bytes,
            &DomappImportRequest::default(),
            &ledger,
        )
        .expect("preview");
    assert!(preview.has_skill_md);
    assert_eq!(
        preview.skill_md_preview.as_deref(),
        Some("# Core Board Skill")
    );

    let imported = apps
        .import_domapp_with_ledger(
            &fixture.service,
            None,
            &core_exported.bytes,
            DomappImportRequest::default(),
            0,
            &ledger,
        )
        .expect("import");
    let imported_docs = apps
        .read_app_docs(&fixture.service, None, &imported.slug)
        .expect("imported app docs");
    assert_eq!(imported_docs["content"], "# Core Board Skill");

    // 3. Multi-line SKILL.md truncates preview to the first 6 non-empty lines.
    let long_skill = (1..=10)
        .map(|i| format!("Line {i}: details for section {i}"))
        .collect::<Vec<_>>()
        .join("\n\n");
    let (_, long_bytes) = pack_domapp(
        sample_manifest("long-docs"),
        vec![("index.html".into(), b"<h1>Long</h1>".to_vec())],
        Some(long_skill.into_bytes()),
    )
    .expect("pack long docs");
    let long_preview = apps
        .preview_domapp_import_with_ledger(
            &fixture.service,
            None,
            &long_bytes,
            &DomappImportRequest::default(),
            &ledger,
        )
        .expect("preview long");
    let preview_text = long_preview
        .skill_md_preview
        .as_deref()
        .expect("skill preview");
    assert!(preview_text.contains("Line 1:"));
    assert!(preview_text.contains("Line 6:"));
    assert!(!preview_text.contains("Line 7:"));
    assert!(preview_text.ends_with('…'));

    // 4. App without SKILL.md returns one-sentence NotFound, and foreign tab gets Forbidden.
    let no_docs_dir = ws_dir.path().join("no-docs-app");
    fs::create_dir_all(&no_docs_dir).unwrap();
    fs::write(no_docs_dir.join("index.html"), "<h1>Plain</h1>").unwrap();
    apps.open(
        &fixture.service,
        Some(&tab_a),
        OpenWorkspaceAppRequest {
            workspace_id: Some(ws_id),
            scope: Some(AppScope::Tab {
                tab_id: tab_a.clone(),
            }),
            title: Some("No Docs".into()),
            description: Some("App without skill doc".into()),
            icon: Some("box".into()),
            dir: Some(no_docs_dir.to_string_lossy().into_owned()),
            slug: Some("no-docs".into()),
            save: true,
            ..Default::default()
        },
        0,
    )
    .expect("open no-docs app");

    let missing = apps
        .read_app_docs(&fixture.service, Some(&tab_a), "no-docs")
        .unwrap_err();
    assert!(
        matches!(missing, WorkspaceAppError::NotFound(ref msg) if msg.contains("no-docs") && msg.contains("SKILL.md")),
        "expected NotFound mentioning SKILL.md, got {missing:?}"
    );

    let forbidden = apps
        .read_app_docs(&fixture.service, Some(&tab_b), "no-docs")
        .unwrap_err();
    assert!(matches!(forbidden, WorkspaceAppError::Forbidden(_)));
}
