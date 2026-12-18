use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use codeterm_plugin::bundled_apps::{BundledAppRegistryHandle, PluginBundledAppDescriptor};
use include_dir::{Dir, DirEntry, File};
use serde_json::Value;

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::ports::daemon_question::{DaemonQuestionHandler, DaemonQuestions};
use crate::service::team_template_payload::TeamBundledAppSpec;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::paths::AppsPaths;
use crate::service::workspace_apps::types::{ListAppsFilter, SaveWorkspaceAppRequest};
use codeterm_types::team::Team;

static BOARD_ENTRIES: &[DirEntry<'static>] = &[
    DirEntry::File(File::new(
        "board/domios-app.json",
        br#"{
            "title": "Board",
            "description": "Shared board",
            "icon": "layout",
            "when": ["draw a board"],
            "cli": { "command": "domios board" },
            "version": "1.0.0",
            "revision": 2
        }"#,
    )),
    DirEntry::File(File::new("board/index.html", b"<h1>Bundled Board</h1>")),
    DirEntry::File(File::new("board/SKILL.md", b"# Bundled board skill\n")),
];

static CORE_ROOT: Dir<'static> = Dir::new("", &[DirEntry::Dir(Dir::new("board", BOARD_ENTRIES))]);
static CORE_HASHES: &[(&str, &str)] = &[("board", "hash-v2")];
static NEXT_BOARD_ENTRIES: &[DirEntry<'static>] = &[
    DirEntry::File(File::new("board/domios-app.json", br#"{
        "title":"Board", "description":"Newer board", "icon":"layout", "version":"1.2.0", "revision":1
    }"#)),
    DirEntry::File(File::new("board/index.html", b"<h1>Newer Board</h1>")),
];
static NEXT_CORE_ROOT: Dir<'static> =
    Dir::new("", &[DirEntry::Dir(Dir::new("board", NEXT_BOARD_ENTRIES))]);
static NEXT_CORE_HASHES: &[(&str, &str)] = &[("board", "hash-v3")];

struct NoOtherQuestions;
impl DaemonQuestionHandler for NoOtherQuestions {
    fn answer(&self, _: &str, _: &str) -> Option<Result<Value, String>> {
        None
    }
}

/// General workspace plus one Team agent tab, with owner questions answerable.
fn fixture() -> (ServiceFixture, String, String) {
    let mut mux = MultiplexerState::empty();
    let general = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general.id, true);
    let project = mux.create_workspace("Project".into(), None);
    let agent_tab = mux.create_tab(&project.id).expect("agent tab");
    let team = Team::new(&project.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    mux.get_tab_mut(&agent_tab).unwrap().team_id = Some(team_id.clone());
    let fixture = ServiceFixture::new(mux);
    assert!(fixture
        .service
        .register_host_extension(Arc::new(DaemonQuestions::new(Arc::new(NoOtherQuestions))))
        .is_ok());
    (fixture, agent_tab, team_id)
}

fn catalog_entry(svc: &ServiceContext, slug: &str) -> SavedWorkspaceApp {
    let matching: Vec<SavedWorkspaceApp> = core_apps::collect_all_saved_apps(svc)
        .into_iter()
        .filter(|app| app.slug == slug)
        .collect();
    assert_eq!(matching.len(), 1, "exactly one catalog entry for {slug}");
    matching.into_iter().next().unwrap()
}

/// The open owner question whose request binds exactly this slug and agent tab.
fn owner_question(svc: &ServiceContext, slug: &str, tab_id: &str) -> String {
    let request = format!("{}{slug}:{tab_id}", model::APP_FORK_REQUEST);
    let store = svc.notif.lock();
    store
        .list(false)
        .into_iter()
        .find(|record| {
            store
                .answer_slot(&record.id)
                .is_some_and(|slot| slot.daemon_request.as_deref() == Some(request.as_str()))
        })
        .map(|record| record.id.clone())
        .expect("owner question bound to slug and caller")
}

fn owner_fork(svc: &ServiceContext, slug: &str) -> ForkWorkspaceAppResponse {
    svc.workspace_apps()
        .fork(
            svc,
            None,
            ForkWorkspaceAppRequest {
                slug: slug.into(),
                launch: false,
            },
            0,
        )
        .expect("owner fork")
}

#[test]
fn staged_fork_refuses_team_removed_before_promotion_and_keeps_data() {
    let _guard = core_apps::install_for_test(CORE_HASHES, &CORE_ROOT);
    let (fixture, _, team_id) = fixture();
    let svc = &fixture.service;
    let paths = AppsPaths::from_service(svc);
    let team_scope = AppScope::Team {
        team_id: team_id.clone(),
    };
    super::super::scope_visibility::add_scope_for_slug(paths.root(), "board", team_scope).unwrap();
    let data = paths.apps_data_root().join("board");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("keep.txt"), "preserve").unwrap();
    let bundled = find_bundled(svc, "board").unwrap();
    let result = create_shadow_fork_with_hook(svc, bundled, || {
        svc.with_app_root_read(|| {
            svc.with_team_lifecycle_admission(&[&team_id], || {
                assert!(svc.mux.write().remove_team(&team_id).is_some());
            })
            .unwrap();
        })
        .unwrap();
    });
    assert!(matches!(result, Err(WorkspaceAppError::NotFound(_))));
    assert!(!paths.saved_app_dir("board").unwrap().exists());
    assert_eq!(
        fs::read_to_string(data.join("keep.txt")).unwrap(),
        "preserve"
    );
    assert!(fs::read_dir(paths.saved_apps_dir()).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".tmp-fork-")
    }));
}

#[test]
fn owner_fork_shadows_core_slug_everywhere_and_unfork_falls_back_keeping_data() {
    let _guard = core_apps::install_for_test(CORE_HASHES, &CORE_ROOT);
    let (fixture, agent_tab, _team) = fixture();
    let svc = &fixture.service;
    let apps = svc.workspace_apps();
    let data_dir = AppsPaths::from_service(svc).apps_data_root().join("board");
    fs::create_dir_all(&data_dir).unwrap();
    fs::write(data_dir.join("board.json"), "{}").unwrap();

    let forked = owner_fork(svc, "board");
    let fork_dir = PathBuf::from(&forked.dir);
    assert_eq!(forked.saved_app.slug, "board");
    assert!(!forked.saved_app.core);
    let recorded = forked.saved_app.forked_from.clone().unwrap();
    assert_eq!(
        (
            recorded.slug.as_str(),
            recorded.revision,
            recorded.version.as_deref()
        ),
        ("board", 2, Some("hash-v2"))
    );
    assert!(!recorded.upstream_updated);
    fs::write(fork_dir.join("SKILL.md"), "# Forked board skill\n").unwrap();

    // List, docs, capabilities, deep-link lookup and launch all resolve to the fork.
    let listed = catalog_entry(svc, "board");
    assert!(matches!(listed.source, WorkspaceAppSource::Dir { .. }));
    let snapshot = apps.list(svc, &ListAppsFilter::default()).unwrap();
    assert_eq!(
        snapshot
            .saved
            .iter()
            .filter(|app| app.slug == "board")
            .count(),
        1
    );
    let doc = apps.read_app_docs(svc, None, "board").unwrap();
    assert!(doc["content"]
        .as_str()
        .unwrap()
        .contains("Forked board skill"));
    let caps = apps.capabilities_projection(svc, Some(&agent_tab));
    let cap = caps.iter().find(|entry| entry.slug == "board").unwrap();
    assert!(cap.editable && cap.fork_hint.is_none() && cap.forked_from.is_some());
    let (resolved_dir, resolved) = find_bundled_or_fork(svc, "board").unwrap();
    assert_eq!(
        resolved_dir.canonicalize().unwrap(),
        fork_dir.canonicalize().unwrap()
    );
    assert!(!resolved.core);
    let instance = apps
        .launch(
            svc,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "board".into(),
                url: None,
            },
            0,
        )
        .expect("launch the fork");
    assert!(matches!(instance.source, WorkspaceAppSource::Dir { .. }));
    apps.close(svc, None, &instance.app_id).unwrap();

    // Forking twice is refused, and only the owner unforks.
    assert!(matches!(
        apps.fork(
            svc,
            None,
            ForkWorkspaceAppRequest {
                slug: "board".into(),
                launch: false
            },
            0
        ),
        Err(WorkspaceAppError::BadRequest(_))
    ));
    assert!(matches!(
        apps.unfork(
            svc,
            Some(&agent_tab),
            UnforkWorkspaceAppRequest {
                slug: "board".into()
            }
        ),
        Err(WorkspaceAppError::OwnerOnly(_))
    ));

    let restored = apps
        .unfork(
            svc,
            None,
            UnforkWorkspaceAppRequest {
                slug: "board".into(),
            },
        )
        .expect("owner unforks");
    assert!(restored.core);
    assert!(catalog_entry(svc, "board").core);
    assert!(!fork_dir.exists());
    assert!(
        data_dir.join("board.json").is_file(),
        "unfork keeps the slug's data"
    );
    assert!(matches!(
        apps.unfork(
            svc,
            None,
            UnforkWorkspaceAppRequest {
                slug: "board".into()
            }
        ),
        Err(WorkspaceAppError::NotFound(_))
    ));
}

#[test]
fn agent_fork_without_owner_approval_is_refused_and_the_owner_tap_creates_it() {
    let _guard = core_apps::install_for_test(CORE_HASHES, &CORE_ROOT);
    let (fixture, agent_tab, _team) = fixture();
    let svc = &fixture.service;
    let apps = svc.workspace_apps();
    let agent_request = || {
        apps.fork(
            svc,
            Some(&agent_tab),
            ForkWorkspaceAppRequest {
                slug: "board".into(),
                launch: true,
            },
            0,
        )
    };

    let Err(WorkspaceAppError::ConsentRequired { reasons, message }) = agent_request() else {
        panic!("an agent fork without approval must be refused");
    };
    assert_eq!(reasons, vec!["owner_approval".to_string()]);
    assert!(find_shadow_fork(svc, "board").is_none());
    assert!(catalog_entry(svc, "board").core);

    let question = owner_question(svc, "board", &agent_tab);
    assert!(message.contains(&question));
    let Err(WorkspaceAppError::ConsentRequired { message: again, .. }) = agent_request() else {
        panic!("a repeated request is still refused");
    };
    assert!(again.contains(&question), "the open question is reused");

    // The agent cannot approve its own fork; only the owner's tap counts.
    assert!(svc
        .answer_notification(&question, model::APPROVE_FORK_CHOICE)
        .is_err());
    assert!(find_shadow_fork(svc, "board").is_none());
    let answered = svc
        .answer_notification_as_owner(&question, model::APPROVE_FORK_CHOICE)
        .expect("owner approves");
    assert_eq!(answered["state"], "forked");
    let (_, fork) = find_shadow_fork(svc, "board").expect("approved fork exists");
    assert_eq!(fork.forked_from.unwrap().slug, "board");
    let listed = catalog_entry(svc, "board");
    assert!(!listed.core);
    assert_eq!(listed.forked_from.as_ref().unwrap().slug, listed.slug);
    let persisted =
        store::load_saved_app_by_slug(AppsPaths::from_service(svc).root(), "board", None).unwrap();
    assert!(model::is_shadow_fork(&persisted));
}

#[test]
fn owner_denial_leaves_the_bundled_app_in_place() {
    let _guard = core_apps::install_for_test(CORE_HASHES, &CORE_ROOT);
    let (fixture, agent_tab, _team) = fixture();
    let svc = &fixture.service;
    let Err(WorkspaceAppError::ConsentRequired { .. }) = svc.workspace_apps().fork(
        svc,
        Some(&agent_tab),
        ForkWorkspaceAppRequest {
            slug: "board".into(),
            launch: false,
        },
        0,
    ) else {
        panic!("agent fork must ask the owner");
    };
    let id = owner_question(svc, "board", &agent_tab);
    let denied = svc
        .answer_notification_as_owner(&id, model::DENY_FORK_CHOICE)
        .unwrap();
    assert_eq!(denied["state"], "denied");
    assert!(find_shadow_fork(svc, "board").is_none());
    assert!(catalog_entry(svc, "board").core);
    let Err(WorkspaceAppError::ConsentRequired { message, .. }) = svc.workspace_apps().fork(
        svc,
        Some(&agent_tab),
        ForkWorkspaceAppRequest {
            slug: "board".into(),
            launch: false,
        },
        0,
    ) else {
        panic!("a new request must ask again")
    };
    let store = svc.notif.lock();
    let next = store
        .list(false)
        .into_iter()
        .find(|record| {
            !record.resolved
                && store.answer_slot(&record.id).is_some_and(|slot| {
                    slot.answered.is_none()
                        && slot.daemon_request.as_deref()
                            == Some(
                                format!("{}board:{}", model::APP_FORK_REQUEST, agent_tab).as_str(),
                            )
                })
        })
        .expect("new open question");
    assert_ne!(next.id, id);
    assert!(message.contains(&next.id));
}

#[test]
fn plugin_fork_reports_upstream_updated_when_the_plugin_version_moves() {
    let (fixture, _agent_tab, _team) = fixture();
    let svc = &fixture.service;
    let plugin_dir = tempfile::tempdir().unwrap();
    fs::write(plugin_dir.path().join("index.html"), "<h1>Plugin UI</h1>").unwrap();
    fs::create_dir_all(plugin_dir.path().join("node_modules/dep")).unwrap();
    fs::write(plugin_dir.path().join("node_modules/dep/x.js"), "dep").unwrap();
    let register = |version: &str| {
        svc.ext::<BundledAppRegistryHandle>().register(
            "demo-plugin",
            Arc::new(vec![PluginBundledAppDescriptor {
                plugin_id: "demo-plugin".into(),
                plugin_display_name: "Demo Plugin".into(),
                plugin_version: version.into(),
                slug: "demo-viewer".into(),
                title: "Demo Viewer".into(),
                description: "Bundled plugin viewer".into(),
                icon: "sparkles".into(),
                dir: plugin_dir.path().canonicalize().unwrap(),
                entry: "index.html".into(),
                open_handles: vec![],
                opens: vec![],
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
    };
    register("1.0.0");

    let forked = owner_fork(svc, "demo-viewer");
    let fork_dir = PathBuf::from(&forked.dir);
    assert!(fork_dir.join("index.html").is_file());
    assert!(!fork_dir.join("node_modules").exists());
    let listed = catalog_entry(svc, "demo-viewer");
    assert!(listed.bundled_by_plugin.is_none());
    assert!(!listed.forked_from.unwrap().upstream_updated);

    // The owner's agents may now edit the fork in place; the bundled files stay untouched.
    core_apps::forbid_protected_mutation(svc, "demo-viewer", "overwrite")
        .expect("the fork is editable");

    register("1.1.0");
    assert!(
        catalog_entry(svc, "demo-viewer")
            .forked_from
            .unwrap()
            .upstream_updated
    );
    assert_eq!(
        fs::read_to_string(plugin_dir.path().join("index.html")).unwrap(),
        "<h1>Plugin UI</h1>"
    );
}

#[test]
fn only_bundled_apps_fork_and_bundled_slugs_stay_protected_without_a_fork() {
    let _guard = core_apps::install_for_test(CORE_HASHES, &CORE_ROOT);
    let (fixture, agent_tab, team_id) = fixture();
    let svc = &fixture.service;
    let apps = svc.workspace_apps();
    let spec = TeamBundledAppSpec {
        slug: "sprint-board".into(),
        title: "Sprint Board".into(),
        description: "Team sprint dashboard".into(),
        icon: "layout".into(),
        dir: "apps/sprint-board".into(),
        entry: "index.html".into(),
        auto_open: false,
        open_handles: vec![],
        opens: Vec::new(),
        when: vec![],
        cli: None,
        skill: None,
        backend: None,
        setup: None,
    };
    apps.register_team_bundled_app(
        svc,
        &team_id,
        &spec,
        &[("index.html".into(), b"<h1>Sprint</h1>".to_vec())],
    )
    .unwrap();
    assert!(matches!(
        apps.fork(
            svc,
            None,
            ForkWorkspaceAppRequest {
                slug: "sprint-board".into(),
                launch: false
            },
            0
        ),
        Err(WorkspaceAppError::BadRequest(_))
    ));
    assert!(matches!(
        apps.fork(
            svc,
            None,
            ForkWorkspaceAppRequest {
                slug: "missing".into(),
                launch: false
            },
            0
        ),
        Err(WorkspaceAppError::NotFound(_))
    ));

    // Without a fork an agent still cannot write the bundled slug.
    let eph = apps
        .open(
            svc,
            Some(&agent_tab),
            crate::service::workspace_apps::types::OpenWorkspaceAppRequest {
                title: Some("Temp".into()),
                icon: Some("box".into()),
                description: Some("Temp".into()),
                html: Some("<h1>t</h1>".into()),
                ..Default::default()
            },
            0,
        )
        .unwrap();
    assert!(matches!(
        apps.save(
            svc,
            Some(&agent_tab),
            &eph.app_id,
            SaveWorkspaceAppRequest {
                slug: "board".into(),
                ..Default::default()
            },
        ),
        Err(WorkspaceAppError::AppIsCore { .. })
    ));
    assert!(core_apps::forbid_protected_mutation(svc, "board", "delete").is_err());
}

#[test]
fn existing_core_slug_is_marked_and_keeps_saved_team_visibility() {
    let _guard = core_apps::install_for_test(CORE_HASHES, &CORE_ROOT);
    let (fixture, _, team_id) = fixture();
    let svc = &fixture.service;
    let paths = AppsPaths::from_service(svc);
    let mut existing = core_apps::find_core_app_by_slug(svc, "board").unwrap();
    existing.core = false;
    existing.id = "local-board".into();
    existing.workspace_id = "existing-workspace".into();
    existing.scope = AppScope::Team { team_id };
    existing.installed_scopes = vec![existing.scope.clone()];
    existing.source = WorkspaceAppSource::Dir {
        path: "original-path".into(),
        entry: "index.html".into(),
    };
    store::save_url_app(paths.root(), existing.clone()).unwrap();

    let manifest = paths
        .saved_app_dir("board")
        .unwrap()
        .join(store::MANIFEST_FILE);
    let before = fs::read(&manifest).unwrap();
    let data = paths.apps_data_root().join("board");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("state.json"), "keep").unwrap();
    let listed = catalog_entry(svc, "board");
    assert_eq!(listed.id, existing.id);
    assert_eq!(listed.workspace_id, existing.workspace_id);
    assert_eq!(listed.scope, existing.scope);
    assert_eq!(listed.installed_scopes, existing.installed_scopes);
    assert_eq!(listed.source, existing.source);
    let persisted = store::load_saved_app_by_slug(paths.root(), "board", None).unwrap();
    assert!(persisted.forked_from.is_none());
    assert_eq!(fs::read(&manifest).unwrap(), before);
    assert_eq!(listed.forked_from.as_ref().unwrap().revision, 0);
    assert_eq!(
        find_bundled_or_fork(svc, "board").unwrap().1.scope,
        existing.scope
    );
    svc.workspace_apps()
        .unfork(
            svc,
            None,
            UnforkWorkspaceAppRequest {
                slug: "board".into(),
            },
        )
        .unwrap();
    assert!(!manifest.exists());
    assert_eq!(fs::read_to_string(data.join("state.json")).unwrap(), "keep");

    store::save_url_app(paths.root(), existing).unwrap();
    svc.workspace_apps()
        .delete_saved(svc, None, None, "board")
        .unwrap();
    assert!(!manifest.exists());
    assert_eq!(fs::read_to_string(data.join("state.json")).unwrap(), "keep");
}
#[test]
fn official_newer_channel_shadows_core_and_falls_back_without_losing_instance() {
    let guard = core_apps::install_for_test(CORE_HASHES, &CORE_ROOT);
    let (fixture, _agent, _team) = fixture();
    let svc = &fixture.service;
    let registry = svc.workspace_apps();
    let app = registry
        .launch(
            svc,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "board".into(),
                url: None,
            },
            0,
        )
        .unwrap();
    let data = AppsPaths::from_service(svc).apps_data_root().join("board");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("state.json"), "keep").unwrap();
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("index.html"), "channel").unwrap();
    let mut desc = PluginBundledAppDescriptor {
        plugin_id: "board-channel".into(),
        plugin_display_name: "Board channel".into(),
        plugin_version: "1.1.0".into(),
        slug: "board".into(),
        title: "Updated board".into(),
        description: "Updated board".into(),
        icon: "layout".into(),
        dir: dir.path().to_path_buf(),
        entry: "index.html".into(),
        open_handles: vec![],
        opens: vec![],
        backend: None,
        when: vec![],
        cli: None,
        skill: None,
        embeds: vec![],
        audience: None,
        revision: 3,
        content_revision: 10,
        official_channel: false,
    };
    let plugins = svc.ext::<BundledAppRegistryHandle>();
    plugins.register("board-channel", Arc::new(vec![desc.clone()]));
    assert!(matches!(
        catalog_entry(svc, "board").source,
        WorkspaceAppSource::Core { .. }
    ));
    desc.official_channel = true;
    desc.plugin_version = "1.0.0".into();
    plugins.register("board-channel", Arc::new(vec![desc.clone()]));
    assert!(matches!(
        catalog_entry(svc, "board").source,
        WorkspaceAppSource::Core { .. }
    ));
    desc.plugin_version = "1.1.0".into();
    plugins.register("board-channel", Arc::new(vec![desc.clone()]));
    registry.reconcile_plugin_bundled_apps(svc, "board-channel", false);
    let selected = catalog_entry(svc, "board");
    assert_eq!(selected.id, "core:board");
    assert_eq!(selected.channel_version.as_deref(), Some("1.1.0"));
    assert!(matches!(selected.source, WorkspaceAppSource::Dir { .. }));
    let active = registry
        .list(svc, &ListAppsFilter::default())
        .unwrap()
        .active;
    let switched = active
        .iter()
        .find(|instance| instance.app_id == app.app_id)
        .unwrap();
    assert_eq!(switched.scope, app.scope);
    assert_eq!(switched.bundled_by_plugin.as_deref(), Some("board-channel"));
    drop(guard);
    let _next_guard = core_apps::install_for_test(NEXT_CORE_HASHES, &NEXT_CORE_ROOT);
    registry.reconcile_plugin_bundled_apps(svc, "board-channel", false);
    assert!(matches!(
        catalog_entry(svc, "board").source,
        WorkspaceAppSource::Core { .. }
    ));
    let after_upgrade = registry
        .list(svc, &ListAppsFilter::default())
        .unwrap()
        .active;
    let after_upgrade = after_upgrade
        .iter()
        .find(|instance| instance.app_id == app.app_id)
        .unwrap();
    assert_eq!(after_upgrade.scope, app.scope);
    assert!(matches!(
        after_upgrade.source,
        WorkspaceAppSource::Core { .. }
    ));
    assert_eq!(fs::read_to_string(data.join("state.json")).unwrap(), "keep");
    plugins.unregister("board-channel");
    registry.reconcile_plugin_bundled_apps(svc, "board-channel", true);
    assert!(matches!(
        catalog_entry(svc, "board").source,
        WorkspaceAppSource::Core { .. }
    ));
    let active = registry
        .list(svc, &ListAppsFilter::default())
        .unwrap()
        .active;
    let restored = active
        .iter()
        .find(|instance| instance.app_id == app.app_id)
        .unwrap();
    assert_eq!(restored.scope, app.scope);
    assert!(matches!(restored.source, WorkspaceAppSource::Core { .. }));
    assert_eq!(fs::read_to_string(data.join("state.json")).unwrap(), "keep");
    desc.plugin_version = "1.3.0".into();
    plugins.register("board-channel", Arc::new(vec![desc]));
    let fork = owner_fork(svc, "board");
    assert!(matches!(
        catalog_entry(svc, "board").source,
        WorkspaceAppSource::Dir { .. }
    ));
    assert_eq!(catalog_entry(svc, "board").id, fork.saved_app.id);
}
