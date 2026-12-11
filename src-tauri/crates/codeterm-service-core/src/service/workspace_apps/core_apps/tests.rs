use std::fs;

use include_dir::{Dir, DirEntry, File};

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::{
    InstallWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter, OpenWorkspaceAppRequest,
    SaveWorkspaceAppRequest, UninstallWorkspaceAppRequest,
};
use codeterm_types::team::Team;

static CANVAS_ENTRIES: &[DirEntry<'static>] = &[
    DirEntry::File(File::new(
        "canvas/domios-app.json",
        br#"{
            "slug": "canvas",
            "title": "Canvas",
            "description": "Collaborative multi-agent visual board",
            "icon": "layout",
            "entry": "index.html",
            "open_handles": ["board"],
            "when": ["draw diagram", "collaborative whiteboard"],
            "cli": { "command": "domios canvas", "help": "domios canvas --help" },
            "skill": "canvas",
            "revision": 2
        }"#,
    )),
    DirEntry::File(File::new(
        "canvas/index.html",
        b"<!doctype html><html><body><h1>Canvas Core</h1></body></html>",
    )),
    DirEntry::Dir(Dir::new(
        "canvas/assets",
        &[DirEntry::File(File::new(
            "canvas/assets/board.js",
            b"console.log('canvas');",
        ))],
    )),
    DirEntry::Dir(Dir::new(
        "canvas/node_modules",
        &[DirEntry::Dir(Dir::new(
            "canvas/node_modules/runtime",
            &[DirEntry::File(File::new(
                "canvas/node_modules/runtime/index.js",
                b"dependency",
            ))],
        ))],
    )),
    DirEntry::File(File::new(
        "canvas/SKILL.md",
        b"# Canvas Skill\nUse board.\n",
    )),
];

static SCRATCH_ALL_ENTRIES: &[DirEntry<'static>] = &[
    DirEntry::File(File::new(
        "scratchpad/domios-app.json",
        br#"{
            "title": "Scratchpad",
            "description": "Shared quick notes for every agent",
            "icon": "sparkles",
            "audience": "all"
        }"#,
    )),
    DirEntry::File(File::new(
        "scratchpad/index.html",
        b"<html><body>Scratchpad</body></html>",
    )),
];

static CORE_BUNDLE_ROOT: Dir<'static> = Dir::new(
    "",
    &[
        DirEntry::Dir(Dir::new("canvas", CANVAS_ENTRIES)),
        DirEntry::Dir(Dir::new("scratchpad", SCRATCH_ALL_ENTRIES)),
    ],
);

static CORE_HASHES: &[(&str, &str)] = &[
    (
        "canvas",
        "1111111111111111111111111111111111111111111111111111111111111111",
    ),
    (
        "scratchpad",
        "2222222222222222222222222222222222222222222222222222222222222222",
    ),
];

fn setup_fixture_with_team() -> (ServiceFixture, String, String, String) {
    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let general_tab = mux.create_tab(&general_ws.id).expect("general tab");
    let project_ws = mux.create_workspace("Project".into(), None);
    let team_tab = mux.create_tab(&project_ws.id).expect("team tab");
    let team = Team::new(&project_ws.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    if let Some(tab) = mux.get_tab_mut(&team_tab) {
        tab.team_id = Some(team_id.clone());
    }
    let fixture = ServiceFixture::new(mux);
    (fixture, general_tab, team_tab, team_id)
}

#[test]
fn core_apps_parse_defaults_metadata_and_serve_embedded_assets() {
    let _guard = install_for_test(CORE_HASHES, &CORE_BUNDLE_ROOT);

    let descs = list_descriptors();
    assert_eq!(descs.len(), 2);
    assert_eq!(descs[0].slug, "canvas");
    assert_eq!(descs[0].audience, CoreAppAudience::Managers);
    assert_eq!(
        descs[0].when,
        vec!["draw diagram", "collaborative whiteboard"]
    );
    assert_eq!(
        descs[0].cli,
        Some(AppCliSpec {
            command: "domios canvas".into(),
            entry: None,
            runtime: None,
            help: Some("domios canvas --help".into()),
        })
    );
    assert_eq!(descs[0].skill.as_deref(), Some("canvas"));
    assert_eq!(descs[0].revision, 2);

    assert_eq!(descs[1].slug, "scratchpad");
    assert_eq!(descs[1].audience, CoreAppAudience::All);

    assert_eq!(
        skill_markdown("canvas"),
        Some("# Canvas Skill\nUse board.\n")
    );
    assert_eq!(skill_markdown("scratchpad"), None);

    let (ct, html, is_html) = resolve_core_asset("canvas", "index.html", None).expect("entry");
    assert_eq!(ct, "text/html; charset=utf-8");
    assert!(is_html);
    assert!(std::str::from_utf8(html).unwrap().contains("Canvas Core"));

    let (js_ct, js, js_is_html) =
        resolve_core_asset("canvas", "index.html", Some("assets/board.js")).expect("nested js");
    assert_eq!(js_ct, "application/javascript; charset=utf-8");
    assert!(!js_is_html);
    assert_eq!(js, b"console.log('canvas');");

    assert!(resolve_core_asset("canvas", "index.html", Some("../secret")).is_none());
    assert!(resolve_core_asset("canvas", "index.html", Some("assets/../index.html")).is_none());
}

#[test]
fn canvas_core_backend_routes_for_directory_override_and_channel() {
    let _guard = install_for_test(CORE_HASHES, &CORE_BUNDLE_ROOT);
    let (fixture, _, _, _) = setup_fixture_with_team();
    let svc = &fixture.service;
    let registry = svc.workspace_apps();
    let app = registry
        .launch(
            svc,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "canvas".into(),
                url: None,
            },
            0,
        )
        .unwrap();
    for channel in [false, true] {
        {
            let mut active = registry.inner.lock();
            let instance = &mut active.active.get_mut(&app.app_id).unwrap().instance;
            instance.source = WorkspaceAppSource::Dir {
                path: "payload".into(),
                entry: "index.html".into(),
            };
            instance.bundled_by_plugin = channel.then(|| "canvas-channel".into());
            instance.forked_from = None;
            assert_eq!(instance_core_backend(instance).as_deref(), Some("canvas"));
        }
        let (source, _, upstream) = registry.resolve_content_target(&app.app_id).unwrap();
        assert_eq!(
            core_backend_slug(&source, upstream.as_deref()),
            Some("canvas")
        );
    }
}

#[test]
fn core_descriptor_validates_managed_backend_metadata() {
    static ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new("studio/index.html", b"studio")),
        DirEntry::File(File::new(
            "studio/domios-app.json",
            br#"{
            "title": "Studio", "description": "Studio", "icon": "music",
            "backend": {"cmd": "node", "args": ["dist/server/index.mjs"],
                "mount": "/api", "health": "/api/health"}
        }"#,
        )),
    ];
    let desc = parse_descriptor("studio", &Dir::new("studio", ENTRIES), "hash").unwrap();
    let saved = descriptor_to_saved_app(&desc, "general", vec![AppScope::General]);
    assert_eq!(saved.backend, desc.backend);
    let backend = desc.backend.unwrap();
    assert_eq!(backend.command, "node");
    assert_eq!(backend.args, vec!["dist/server/index.mjs"]);
    assert_eq!(backend.health_path.as_deref(), Some("/api/health"));

    static INVALID: &[DirEntry<'static>] = &[
        DirEntry::File(File::new("studio/index.html", b"studio")),
        DirEntry::File(File::new(
            "studio/domios-app.json",
            br#"{
            "title": "Studio", "description": "Studio", "icon": "music",
            "backend": {"cmd": "", "mount": "/api"}
        }"#,
        )),
    ];
    assert!(parse_descriptor("studio", &Dir::new("studio", INVALID), "hash").is_none());
}

#[test]
fn core_apps_catalog_launch_all_scopes_and_live_transcript_preserved() {
    let _guard = install_for_test(CORE_HASHES, &CORE_BUNDLE_ROOT);
    let (fixture, general_tab, team_tab, team_id) = setup_fixture_with_team();
    let registry = fixture.service.workspace_apps();

    let snap = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list apps");
    let canvas_saved = snap
        .saved
        .iter()
        .find(|app| app.slug == "canvas")
        .expect("canvas in saved catalog");
    assert!(canvas_saved.core);
    assert_eq!(canvas_saved.audience, Some(CoreAppAudience::Managers));
    assert_eq!(
        canvas_saved.when,
        vec!["draw diagram", "collaborative whiteboard"]
    );
    assert_eq!(canvas_saved.skill.as_deref(), Some("canvas"));

    let caps = registry.capabilities_projection(&fixture.service, Some(&team_tab));
    let canvas_cap = caps
        .iter()
        .find(|entry| entry.slug == "canvas")
        .expect("canvas in capabilities");
    assert!(canvas_cap.core);
    assert!(!canvas_cap.editable);
    assert_eq!(
        canvas_cap.fork_hint.as_deref(),
        Some("domios app fork canvas")
    );

    let tab_inst = registry
        .launch(
            &fixture.service,
            Some(&team_tab),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::Tab {
                    tab_id: team_tab.clone(),
                }),
                slug: "canvas".into(),
                url: None,
            },
            0,
        )
        .expect("launch in tab scope");
    assert!(tab_inst.core);
    assert_eq!(
        tab_inst.scope,
        AppScope::Tab {
            tab_id: team_tab.clone()
        }
    );

    let team_inst = registry
        .launch(
            &fixture.service,
            Some(&team_tab),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::Team {
                    team_id: team_id.clone(),
                }),
                slug: "canvas".into(),
                url: None,
            },
            0,
        )
        .expect("launch in team scope");
    assert!(team_inst.core);
    assert_eq!(team_inst.scope, AppScope::Team { team_id });

    let tab_again = registry
        .launch(
            &fixture.service,
            Some(&team_tab),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::Tab {
                    tab_id: team_tab.clone(),
                }),
                slug: "canvas".into(),
                url: None,
            },
            0,
        )
        .expect("relaunch in tab scope");
    assert_eq!(tab_again.app_id, tab_inst.app_id);
    assert_ne!(team_inst.app_id, tab_inst.app_id);

    let general_inst = registry
        .launch(
            &fixture.service,
            Some(&general_tab),
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "canvas".into(),
                url: None,
            },
            0,
        )
        .expect("launch in general scope");
    assert!(general_inst.core);
    assert_eq!(general_inst.scope, AppScope::General);

    // live-transcript keeps its tab-only singleton behavior and is never marked core.
    let lt_saved = snap
        .saved
        .iter()
        .find(|app| app.slug == LIVE_TRANSCRIPT_SLUG)
        .expect("live-transcript present");
    assert!(!lt_saved.core);
    let lt_err = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: LIVE_TRANSCRIPT_SLUG.into(),
                url: None,
            },
            0,
        )
        .unwrap_err();
    assert!(matches!(lt_err, WorkspaceAppError::BadRequest(_)));
}

#[test]
fn core_apps_refuse_in_place_mutations_and_serve_their_skill_doc() {
    let _guard = install_for_test(CORE_HASHES, &CORE_BUNDLE_ROOT);
    let (fixture, general_tab, team_tab, _team_id) = setup_fixture_with_team();
    let registry = fixture.service.workspace_apps();

    let open_err = registry
        .open(
            &fixture.service,
            Some(&team_tab),
            OpenWorkspaceAppRequest {
                title: Some("Overwrite".into()),
                description: Some("Attempt overwrite".into()),
                icon: Some("box".into()),
                html: Some("<h1>hack</h1>".into()),
                save: true,
                slug: Some("canvas".into()),
                ..Default::default()
            },
            0,
        )
        .unwrap_err();
    match open_err {
        WorkspaceAppError::AppIsCore { slug, message } => {
            assert_eq!(slug, "canvas");
            assert!(message.contains("domios app fork canvas"), "{message}");
        }
        other => panic!("expected AppIsCore on open --save, got {other:?}"),
    }

    let ephemeral = registry
        .open(
            &fixture.service,
            Some(&team_tab),
            OpenWorkspaceAppRequest {
                title: Some("Temp".into()),
                description: Some("Temporary app".into()),
                icon: Some("box".into()),
                html: Some("<h1>tmp</h1>".into()),
                ..Default::default()
            },
            0,
        )
        .expect("open temp");
    let save_err = registry
        .save(
            &fixture.service,
            Some(&team_tab),
            &ephemeral.app_id,
            SaveWorkspaceAppRequest {
                slug: "canvas".into(),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert!(matches!(save_err, WorkspaceAppError::AppIsCore { .. }));

    let del_err = registry
        .delete_saved(&fixture.service, None, None, "canvas")
        .unwrap_err();
    assert!(matches!(del_err, WorkspaceAppError::AppIsCore { .. }));

    let agent_uninst_err = registry
        .uninstall(
            &fixture.service,
            Some(&general_tab),
            UninstallWorkspaceAppRequest {
                slug: "canvas".into(),
                scope: AppScope::General,
            },
        )
        .unwrap_err();
    assert!(matches!(
        agent_uninst_err,
        WorkspaceAppError::AppIsCore { .. }
    ));

    // Owner scope removal hides Canvas from General without deleting it; install brings it back.
    let hidden = registry
        .uninstall(
            &fixture.service,
            None,
            UninstallWorkspaceAppRequest {
                slug: "canvas".into(),
                scope: AppScope::General,
            },
        )
        .expect("owner removes canvas from general");
    assert!(hidden.installed_scopes.is_empty());
    let restored = registry
        .install(
            &fixture.service,
            None,
            InstallWorkspaceAppRequest {
                slug: "canvas".into(),
                scope: Some(AppScope::General),
                accept_consent: false,
            },
        )
        .expect("owner re-adds canvas to general");
    assert_eq!(restored.installed_scopes, vec![AppScope::General]);

    // Both read paths serve the embedded SKILL.md without launching the app.
    let core_doc = registry
        .read_app_docs(&fixture.service, None, "canvas")
        .expect("read core app SKILL.md");
    assert_eq!(core_doc["slug"], "canvas");
    assert!(core_doc["content"]
        .as_str()
        .unwrap()
        .contains("# Canvas Skill"));
}

#[test]
fn reconcile_disk_catalog_removes_stale_core_copies_and_keeps_user_apps() {
    let tmp = tempfile::tempdir().unwrap();
    let apps_root = store::global_saved_apps_root(tmp.path());
    let stale_core = apps_root.join("old-core");
    let user_app = apps_root.join("my-custom");
    fs::create_dir_all(&stale_core).unwrap();
    fs::create_dir_all(&user_app).unwrap();
    fs::write(
        stale_core.join(store::MANIFEST_FILE),
        r#"{"slug":"old-core","core":true}"#,
    )
    .unwrap();
    fs::write(
        user_app.join(store::MANIFEST_FILE),
        r#"{"slug":"my-custom","core":false}"#,
    )
    .unwrap();

    let removed = reconcile_disk_catalog(tmp.path());
    assert_eq!(removed, 1);
    assert!(!stale_core.exists());
    assert!(user_app.exists());
}

#[test]
fn core_runtime_materialization_keeps_dependencies_and_reuses_version() {
    let _bundle = install_for_test(CORE_HASHES, &CORE_BUNDLE_ROOT);
    let root = tempfile::tempdir().unwrap();
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let target = materialize_core_runtime(&fixture.service, "canvas", root.path()).unwrap();
    assert_eq!(
        fs::read(target.join("node_modules/runtime/index.js")).unwrap(),
        b"dependency"
    );
    assert!(target.join("domios-app.json").is_file());
    assert!(target.join("index.html").is_file());
    assert!(target.join("assets/board.js").is_file());
    assert!(!target.join("canvas").exists());
    fs::write(target.join("sentinel"), b"kept").unwrap();
    assert_eq!(
        materialize_core_runtime(&fixture.service, "canvas", root.path()).unwrap(),
        target
    );
    assert_eq!(fs::read(target.join("sentinel")).unwrap(), b"kept");
    assert!(materialize_core_runtime(&fixture.service, "missing", root.path()).is_err());
}

#[test]
fn core_runtime_publication_refuses_a_stale_app_root() {
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let temp = tempfile::tempdir().unwrap();
    let staging = temp.path().join("staging");
    let target = temp.path().join("target");
    fs::create_dir(&staging).unwrap();
    fs::write(staging.join("payload"), "keep").unwrap();
    let stale_root = temp.path().join("different-root");
    assert!(matches!(
        publish_core_runtime(&fixture.service, &stale_root, &staging, &target),
        Err(WorkspaceAppError::Forbidden(_))
    ));
    assert!(staging.join("payload").is_file());
    assert!(!target.exists());
}
