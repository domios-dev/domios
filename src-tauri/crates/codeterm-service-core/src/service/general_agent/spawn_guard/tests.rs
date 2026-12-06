use super::*;
use crate::agent::test_provider::{test_shell_binary, MockProvider};
use crate::cron::spawn_spec::{build_cron_spawn_spec, CronSpawnInputs};
use crate::multiplexer::types::NeighborAuthority;
use crate::service::general_agent::{
    ensure_general_workspace, general_workspace_id, GENERAL_ALIAS,
};
use crate::service::spawn_capability::test_backend::registry_with_spawnable;
use crate::service::test_fixture::ServiceFixture;

struct GeneralAndProjectFixture {
    fixture: ServiceFixture,
    general_ws_id: String,
    main_tab_id: String,
    project_ws_id: String,
    existing_cwd: String,
}

fn setup_general_and_project() -> GeneralAndProjectFixture {
    let mut mux = MultiplexerState::empty();
    ensure_general_workspace(&mut mux, false);
    let main_tab_id = mux
        .resolve_tab_id(GENERAL_ALIAS)
        .expect("General Main tab alias");
    let general_ws_id = general_workspace_id(&mux).expect("General workspace");
    let existing_cwd = std::env::temp_dir().to_string_lossy().to_string();
    let project_ws = mux.create_workspace("ProjectAlpha".into(), Some(existing_cwd.clone()));
    let project_ws_id = project_ws.id.clone();

    if let Some(ws) = mux.get_workspace_mut(&general_ws_id) {
        ws.cwd = Some(existing_cwd.clone());
    }
    if let Some(tab) = mux.get_tab_mut(&main_tab_id) {
        tab.cwd = Some(existing_cwd.clone());
    }

    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new("opaque-provider").with_launch_binary(test_shell_binary()),
    ));

    GeneralAndProjectFixture {
        fixture,
        general_ws_id,
        main_tab_id,
        project_ws_id,
        existing_cwd,
    }
}

fn assert_general_workspace_refusal(error: &str) {
    assert!(
        error.starts_with(GENERAL_WORKSPACE_AGENT_REFUSED),
        "expected typed refusal {GENERAL_WORKSPACE_AGENT_REFUSED}, got: {error}"
    );
    assert!(
        error.contains("--workspace"),
        "refusal must include a clear fix hint naming --workspace: {error}"
    );
}

#[tokio::test]
async fn agent_spawn_from_main_without_workspace_is_refused_with_fix_hint() {
    let env = setup_general_and_project();
    // Even if a project workspace is active in the UI, Main's caller inheritance
    // targets the protected General workspace and must be refused explicitly.
    env.fixture
        .service
        .mux
        .write()
        .set_active_workspace(&env.project_ws_id)
        .unwrap();
    let tabs_before = env.fixture.service.mux.read().snapshot().tabs.len();

    let params = SpawnAgentParams {
        agent: Some("opaque-provider".into()),
        spawned_by_tab_id: Some(env.main_tab_id.clone()),
        title: Some("Extra".into()),
        ..Default::default()
    };

    let sync_err = env
        .fixture
        .service
        .spawn_agent_sync(params.clone())
        .expect_err("sync agent spawn from Main without --workspace must refuse");
    assert_general_workspace_refusal(&sync_err);

    let async_err = env
        .fixture
        .service
        .spawn_agent(params, None)
        .await
        .expect_err("async agent spawn from Main without --workspace must refuse");
    assert_general_workspace_refusal(&async_err);

    let chat_backend_err = env
        .fixture
        .service
        .spawn_tab(SpawnTabSpec {
            creator_tab_id: Some(env.main_tab_id.clone()),
            visibility: TabVisibility::Visible,
            command: TabCommand::ChatBackend {
                plugin_id: "opaque-shell".into(),
                config: serde_json::json!({}),
                role: None,
                role_profile: None,
                can_spawn: None,
                watcher: None,
            },
            ..Default::default()
        })
        .expect_err("visible chatBackend tab from Main without --workspace must refuse");
    assert_general_workspace_refusal(&chat_backend_err);

    assert_eq!(
        env.fixture.service.mux.read().snapshot().tabs.len(),
        tabs_before,
        "refused spawns must leave zero tabs behind"
    );
}

#[tokio::test]
async fn explicit_general_workspace_is_refused_for_ordinary_and_roled_agents() {
    let env = setup_general_and_project();
    let tabs_before = env.fixture.service.mux.read().snapshot().tabs.len();

    let cases = [
        // Roleless / ordinary agent targeting General explicitly
        SpawnAgentParams {
            agent: Some("opaque-provider".into()),
            workspace_id: Some(env.general_ws_id.clone()),
            cwd: Some(env.existing_cwd.clone()),
            ..Default::default()
        },
        // Orchestrator targeting General explicitly
        SpawnAgentParams {
            agent: Some("opaque-provider".into()),
            workspace_id: Some(env.general_ws_id.clone()),
            cwd: Some(env.existing_cwd.clone()),
            role: Some("Orchestrator".into()),
            role_profile: Some("orchestrator".into()),
            ..Default::default()
        },
        // Worker targeting General explicitly
        SpawnAgentParams {
            agent: Some("opaque-provider".into()),
            workspace_id: Some(env.general_ws_id.clone()),
            cwd: Some(env.existing_cwd.clone()),
            role: Some("Worker".into()),
            ..Default::default()
        },
        // Unscoped fallback (e.g. mesh spawn without --workspace) when General is active/first
        SpawnAgentParams {
            agent: Some("opaque-provider".into()),
            cwd: Some(env.existing_cwd.clone()),
            ..Default::default()
        },
    ];

    env.fixture
        .service
        .mux
        .write()
        .set_active_workspace(&env.general_ws_id)
        .unwrap();

    for params in cases {
        let sync_err = env
            .fixture
            .service
            .spawn_agent_sync(params.clone())
            .expect_err("sync spawn into protected General workspace must refuse");
        assert_general_workspace_refusal(&sync_err);

        let async_err = env
            .fixture
            .service
            .spawn_agent(params, None)
            .await
            .expect_err("async spawn into protected General workspace must refuse");
        assert_general_workspace_refusal(&async_err);
    }

    assert_eq!(
        env.fixture.service.mux.read().snapshot().tabs.len(),
        tabs_before
    );
}

#[test]
fn sync_agent_spawn_from_main_with_valid_project_workspace_succeeds() {
    let env = setup_general_and_project();
    let spawned = env
        .fixture
        .service
        .spawn_agent_sync(SpawnAgentParams {
            agent: Some("opaque-provider".into()),
            spawned_by_tab_id: Some(env.main_tab_id.clone()),
            workspace_id: Some(env.project_ws_id.clone()),
            cwd: Some(env.existing_cwd.clone()),
            title: Some("Helper".into()),
            ..Default::default()
        })
        .expect("sync spawn with explicit project workspace should succeed");
    assert_eq!(
        env.fixture
            .service
            .mux
            .read()
            .find_workspace_for_tab(&spawned.tab_id)
            .as_deref(),
        Some(env.project_ws_id.as_str())
    );
    env.fixture.service.close_tab(&spawned.tab_id).unwrap();
}

#[tokio::test]
async fn async_agent_spawn_from_main_with_valid_project_workspace_succeeds() {
    let env = setup_general_and_project();
    let spawned = env
        .fixture
        .service
        .spawn_agent(
            SpawnAgentParams {
                agent: Some("opaque-provider".into()),
                spawned_by_tab_id: Some(env.main_tab_id.clone()),
                workspace_id: Some(env.project_ws_id.clone()),
                cwd: Some(env.existing_cwd.clone()),
                title: Some("Helper".into()),
                ..Default::default()
            },
            None,
        )
        .await
        .expect("async spawn with explicit project workspace should succeed");
    assert_eq!(
        env.fixture
            .service
            .mux
            .read()
            .find_workspace_for_tab(&spawned.tab_id)
            .as_deref(),
        Some(env.project_ws_id.as_str())
    );
    env.fixture
        .service
        .close_tab_async(&spawned.tab_id)
        .await
        .unwrap();
}

#[tokio::test]
async fn legitimate_general_occupants_remain_admitted_and_intact() {
    let env = setup_general_and_project();

    // 1. General utility shell (`tab new`) continues to work in protected General workspace.
    let svc = env.fixture.service.clone();
    let shell_spec = SpawnTabSpec {
        workspace_id: Some(env.general_ws_id.clone()),
        creator_tab_id: Some(env.main_tab_id.clone()),
        cwd: Some(env.existing_cwd.clone()),
        title: Some("Shell".into()),
        visibility: TabVisibility::Visible,
        command: TabCommand::Shell,
        ..Default::default()
    };
    let shell = tokio::task::spawn_blocking(move || svc.spawn_tab(shell_spec))
        .await
        .unwrap()
        .expect("General utility shell must succeed");
    assert_eq!(shell.workspace_id, env.general_ws_id);
    env.fixture
        .service
        .close_tab_async(&shell.tab_id)
        .await
        .unwrap();

    // 2. Root Neighbors concierge is admitted into protected General workspace,
    //    whereas a concierge's child worker (root_tab_id: Some) is refused.
    let root_concierge = SpawnAgentParams {
        agent: Some("opaque-provider".into()),
        workspace_id: Some(env.general_ws_id.clone()),
        cwd: Some(env.existing_cwd.clone()),
        neighbor_authority: Some(NeighborAuthority {
            uid: "owner-uid".into(),
            friendship_id: "f".repeat(64),
            root_tab_id: None,
        }),
        title: Some("Concierge".into()),
        ..Default::default()
    };
    assert_eq!(
        general_workspace_admission_for_params(&root_concierge, false),
        GeneralWorkspaceAgentAdmission::NeighborConcierge
    );
    let concierge_tab = env
        .fixture
        .service
        .spawn_agent_with_state_change(root_concierge, None, false)
        .await
        .expect("root Neighbors concierge must succeed in General workspace");
    assert_eq!(
        env.fixture
            .service
            .mux
            .read()
            .find_workspace_for_tab(&concierge_tab.tab_id)
            .as_deref(),
        Some(env.general_ws_id.as_str())
    );

    let concierge_child = SpawnAgentParams {
        agent: Some("opaque-provider".into()),
        workspace_id: Some(env.general_ws_id.clone()),
        cwd: Some(env.existing_cwd.clone()),
        neighbor_authority: Some(NeighborAuthority {
            uid: "owner-uid".into(),
            friendship_id: "f".repeat(64),
            root_tab_id: Some(concierge_tab.tab_id.clone()),
        }),
        ..Default::default()
    };
    assert_eq!(
        general_workspace_admission_for_params(&concierge_child, false),
        GeneralWorkspaceAgentAdmission::Forbidden
    );
    let child_err = env
        .fixture
        .service
        .validate_agent_spawn_workspace(&concierge_child)
        .expect_err("concierge child worker must not land in General workspace");
    assert_general_workspace_refusal(&child_err);
    env.fixture
        .service
        .close_tab_async(&concierge_tab.tab_id)
        .await
        .unwrap();

    // 3. General Cron runs (both hidden Cron and visible Curator Cron) remain admitted.
    let chatbackends = registry_with_spawnable("opaque-shell");
    for role in [None, Some("curator".to_string())] {
        let cron_spec = build_cron_spawn_spec(
            &chatbackends,
            CronSpawnInputs {
                job_id: "job-general".into(),
                run_id: "run-general".into(),
                job_name: "General maintenance".into(),
                agent: "opaque-provider".into(),
                launch_profile: None,
                model: None,
                reasoning_effort: None,
                task_text: "run maintenance".into(),
                role,
                cwd: Some(env.existing_cwd.clone()),
                workspace_id: Some(env.general_ws_id.clone()),
                team_id: None,
                creator_tab_id: Some(env.main_tab_id.clone()),
                report_target_tab_id: Some(env.main_tab_id.clone()),
            },
        );
        assert!(
            matches!(
                general_workspace_admission_for_spec(&cron_spec),
                GeneralWorkspaceAgentAdmission::CronRun
                    | GeneralWorkspaceAgentAdmission::HiddenAutomation
            ),
            "General cron spec must be admitted"
        );
        assert!(env
            .fixture
            .service
            .validate_spawn_tab_workspace(&cron_spec)
            .is_ok());
    }

    // 4. Settings AI helper (host-marked LaunchPurpose::AiHelper) remains admitted.
    let mut helper_spec = SpawnTabSpec::from_agent_params(SpawnAgentParams {
        agent: Some("opaque-provider".into()),
        workspace_id: Some(env.general_ws_id.clone()),
        cwd: Some(env.existing_cwd.clone()),
        title: Some("Setup".into()),
        ..Default::default()
    });
    if let Some(agent) = helper_spec.agent_launch_mut() {
        agent.launch_purpose = LaunchPurpose::AiHelper;
    }
    assert_eq!(
        general_workspace_admission_for_spec(&helper_spec),
        GeneralWorkspaceAgentAdmission::AiHelper
    );
    assert!(env
        .fixture
        .service
        .validate_spawn_tab_workspace(&helper_spec)
        .is_ok());

    // 5. Main singleton restore keeps Main intact inside the protected General workspace.
    {
        let mut mux = env.fixture.service.mux.write();
        ensure_general_workspace(&mut mux, false);
        assert_eq!(
            mux.resolve_tab_id(GENERAL_ALIAS).as_deref(),
            Some(env.main_tab_id.as_str())
        );
        assert!(mux
            .get_workspace(&env.general_ws_id)
            .is_some_and(|ws| ws.protected));
    }
}
