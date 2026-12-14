use super::*;
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::multiplexer::types::ShellActivity;
use codeterm_service_core::service::test_fixture::ServiceFixture;
use std::sync::Arc;

fn app_state(fixture: &ServiceFixture) -> AppState {
    let config = fixture
        .service
        .ext::<codeterm_service_core::config::ConfigState>()
        .clone();
    config.lock().utility_tabs.max_per_team.build = Some(1);
    config.lock().api.token = Some("utility-fixture-token".into());
    let mut mesh = codeterm_service_core::mesh::MeshManager::new("utility-tabs-test".into(), 0);
    mesh.disk_persist = false;
    AppState {
        frontend_dev_url: None,
        svc: Arc::new(fixture.service.clone()),
        cron: Arc::new(parking_lot::Mutex::new(
            codeterm_service_core::cron::store::CronStore::new_with_path(
                fixture.temp.path().join("crons.json"),
            ),
        )),
        cron_wake: Default::default(),
        api_port: 0,
        update_state: Arc::new(parking_lot::Mutex::new(codeterm_update::UpdateState {
            install_method: codeterm_update::InstallMethod::Unknown,
            last_check: None,
            last_check_time: None,
            channel: codeterm_update::Channel::default(),
            phase: codeterm_update::UpdatePhase::Idle,
            last_error: None,
            phase_changed_at: None,
            downloaded_bytes: 0,
            download_total_bytes: None,
        })),
        config,
        mesh: Arc::new(parking_lot::Mutex::new(mesh)),
        keepawake: Arc::new(parking_lot::Mutex::new(None)),
        resize_owner: Arc::new(parking_lot::Mutex::new(Default::default())),
        rest_api: Arc::new(codeterm_service_core::startup::RestApiControl::new()),
        test_clock: None,
        events: fixture.service.events.clone(),
        web_dist: None,
    }
}

#[tokio::test]
async fn utility_team_membership_refusal_is_typed_and_does_not_create_a_tab() {
    let (mux, caller) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = app_state(&fixture);
    let before = state.svc.mux.read().snapshot().tabs.len();
    let response = create_shell_tab_response(
        AxumState(state.clone()),
        local_headers(),
        Json(CreateShellTabBody {
            creator_tab_id: Some(caller),
            team_id: Some("foreign-team".into()),
            ..Default::default()
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(response.headers()["content-type"], "application/json");
    let body = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    let refusal: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(refusal["code"], "utility_team_refused");
    assert_eq!(state.svc.mux.read().snapshot().tabs.len(), before);
}

#[tokio::test]
async fn utility_tabs_api_description_icon_reuse_and_busy_refusal() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.set_orchestrator_role(&owner).unwrap();
    let team = mux.resolve_or_mint_team_for_parent(&owner).unwrap().team_id;
    let workspace = mux.find_workspace_for_tab(&owner).unwrap();
    let fixture = ServiceFixture::new(mux);
    let state = app_state(&fixture);
    let body = |description: &str, icon: &str| {
        serde_json::from_value::<CreateShellTabBody>(serde_json::json!({
            "workspace_id": workspace, "creator_tab_id": owner, "team_id": team,
            "purpose": "build", "title": "Builder", "description": description, "icon": icon
        }))
        .unwrap()
    };
    let before = state.svc.mux.read().snapshot().tabs.len();
    let invalid = create_shell_tab(
        AxumState(state.clone()),
        local_headers(),
        Json(body("Invalid", "missing-icon")),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid.0, StatusCode::BAD_REQUEST);
    assert_eq!(state.svc.mux.read().snapshot().tabs.len(), before);
    let first = create_shell_tab(
        AxumState(state.clone()),
        local_headers(),
        Json(body("First build", "hammer")),
    )
    .await
    .unwrap()
    .0;
    let id = first["tab_id"].as_str().unwrap().to_string();
    assert_eq!(first["description"], "First build");
    {
        let mux = state.svc.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert_eq!(tab.description.as_deref(), Some("First build"));
        assert_eq!(tab.icon.as_deref(), Some("hammer"));
        assert_eq!(tab.team_id.as_deref(), Some(team.as_str()));
    }
    for activity in [ShellActivity::Unknown, ShellActivity::Running] {
        state
            .svc
            .mux
            .write()
            .get_tab_mut(&id)
            .unwrap()
            .shell_command_state
            .activity = activity;
        let refused = create_shell_tab(
            AxumState(state.clone()),
            local_headers(),
            Json(body("Busy", "hammer")),
        )
        .await
        .unwrap_err();
        assert_eq!(refused.0, StatusCode::CONFLICT);
        assert_eq!(state.svc.mux.read().snapshot().tabs.len(), before + 1);
    }
    state
        .svc
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .shell_command_state
        .activity = ShellActivity::Idle;
    let reused = create_shell_tab(
        AxumState(state.clone()),
        local_headers(),
        Json(body("Second build", "flask-conical")),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(reused["tab_id"], id);
    assert!(reused["pty_id"].is_string());
    let snapshot = state.svc.mux.read().snapshot();
    assert_eq!(snapshot.tabs.len(), before + 1);
    let tab = snapshot.tabs.get(&id).unwrap();
    assert_eq!(tab.description.as_deref(), Some("Second build"));
    assert_eq!(tab.icon.as_deref(), Some("flask-conical"));
    assert_eq!(tab.title, "Builder");
}

#[tokio::test]
async fn authenticated_tab_header_owns_a_team_utility_shell() {
    let (mut mux, orchestrator) = MultiplexerState::new();
    mux.set_orchestrator_role(&orchestrator).unwrap();
    let team = mux
        .resolve_or_mint_team_for_parent(&orchestrator)
        .unwrap()
        .team_id;
    let workspace = mux.find_workspace_for_tab(&orchestrator).unwrap();
    let worker = mux.create_tab(&workspace).unwrap();
    mux.set_tab_role(
        &worker,
        codeterm_service_core::multiplexer::types::AgentRole::Worker,
        Some(&orchestrator),
    )
    .unwrap();
    let fixture = ServiceFixture::new(mux);
    let state = app_state(&fixture);
    let mut headers = HeaderMap::new();
    let token = state
        .svc
        .frontend_pty_env(Some(&worker))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    headers.insert("x-codeterm-tab-id", worker.parse().unwrap());
    let body = serde_json::from_value::<CreateShellTabBody>(serde_json::json!({
        "workspace_id": workspace,
        "creator_tab_id": worker,
        "team_id": team,
        "purpose": "qa"
    }))
    .unwrap();

    let created = create_shell_tab(AxumState(state.clone()), headers, Json(body))
        .await
        .unwrap()
        .0;
    let id = created["tab_id"].as_str().unwrap();
    let mux = state.svc.mux.read();
    let tab = mux.get_tab(id).unwrap();
    assert_eq!(tab.parent_tab_id.as_deref(), Some(worker.as_str()));
    assert_eq!(tab.spawned_by_tab_id.as_deref(), Some(worker.as_str()));
    assert_eq!(tab.team_id.as_deref(), Some(team.as_str()));
    assert_eq!(tab.role, None);
}

#[tokio::test]
async fn resume_lost_command_api_rejects_missing_cmd_or_chat_backend() {
    let (mux, caller) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = app_state(&fixture);
    let before = state.svc.mux.read().snapshot().tabs.len();

    let missing_cmd = create_shell_tab(
        AxumState(state.clone()),
        local_headers(),
        Json(
            serde_json::from_value::<CreateShellTabBody>(serde_json::json!({
                "creator_tab_id": caller,
                "purpose": "build",
                "resume_lost_command": true
            }))
            .unwrap(),
        ),
    )
    .await
    .unwrap_err();
    assert_eq!(missing_cmd.0, StatusCode::BAD_REQUEST);
    assert!(missing_cmd.1.contains("requires cmd"));

    let chat_backend = create_shell_tab(
        AxumState(state.clone()),
        local_headers(),
        Json(
            serde_json::from_value::<CreateShellTabBody>(serde_json::json!({
                "purpose": "shell",
                "cmd": "echo ok",
                "chat_backend": "local",
                "resume_lost_command": true
            }))
            .unwrap(),
        ),
    )
    .await
    .unwrap_err();
    assert_eq!(chat_backend.0, StatusCode::BAD_REQUEST);
    assert!(chat_backend.1.contains("PTY shell backing"));
    assert_eq!(state.svc.mux.read().snapshot().tabs.len(), before);

    let parsed: CreateShellTabBody = serde_json::from_value(serde_json::json!({
        "purpose": "build",
        "cmd": "bash build.sh release-train",
        "resume_lost_command": true
    }))
    .unwrap();
    assert!(parsed.resume_lost_command);
    assert_eq!(parsed.cmd.as_deref(), Some("bash build.sh release-train"));
}

fn local_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        "Bearer utility-fixture-token".parse().unwrap(),
    );
    headers
}
