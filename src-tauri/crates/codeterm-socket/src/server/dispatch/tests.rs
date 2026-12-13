use super::{dispatch_mesh_rpc, dispatch_service_rpc};
use codeterm_service_core::cron::store::{CronCreateParams, CronRunInfo, CronRunStatus, CronStore};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::service::test_fixture::ServiceFixture;
use std::sync::Arc;

#[test]
fn cron_settle_service_rpc_closes_completed_tab() {
    let (mut mux, initial_tab) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&initial_tab).unwrap();
    let tab_id = mux.create_tab(&workspace).unwrap();
    let fixture = ServiceFixture::new(mux);
    let mut store = CronStore::new_with_path(fixture.temp.path().join("crons.json"));
    let job_id = store
        .create(CronCreateParams {
            name: "rpc completion".into(),
            workspace_id: "workspace".into(),
            team_id: None,
            detach_from_team: false,
            schedule: "0 * * * *".into(),
            task: "complete run".into(),
            description: None,
            agent: None,
            model: None,
            reasoning_effort: None,
            cwd: None,
            role: None,
            skill: None,
            creator_tab_id: None,
            report_target_tab_id: None,
            enabled: Some(false),
            max_history: None,
            oneshot: Some(false),
            jitter_max_ms: Some(0),
            tz: None,
            timeout_seconds: None,
            check: None,
        })
        .unwrap()
        .id;
    store
        .record_run(
            &job_id,
            CronRunInfo {
                scheduled_occurrence_at: None,
                fired_at: None,
                late_by_ms: None,
                provider: None,
                owner_instance_id: None,
                cancel_reason: None,
                run_id: "service-rpc-complete-run".into(),
                started_at: 1,
                finished_at: None,
                status: CronRunStatus::Running,
                tab_id: Some(tab_id.clone()),
                session_id: None,
                cwd: None,
                summary: None,
                report_delivery: None,
            },
        )
        .unwrap();
    let cron: codeterm_service_core::CronState = Arc::new(parking_lot::Mutex::new(store));
    assert!(fixture.service.set_ext(cron).is_ok());
    assert!(fixture
        .service
        .set_ext(codeterm_service_core::CronWake::default())
        .is_ok());
    fixture
        .service
        .prepare_runtime_cron_owner_for_test(&tab_id, &job_id, "service-rpc-complete-run")
        .unwrap();

    let response = dispatch_service_rpc(
        "cron.complete",
        Some(serde_json::json!({
            "run_id": "service-rpc-complete-run",
            "summary": "service-rpc-summary",
            "human_confirmed": true
        })),
        &Arc::new(fixture.service.clone()),
    )
    .unwrap();

    assert_eq!(response["ok"], true);
    assert!(fixture.service.mux.read().get_tab(&tab_id).is_none());
}

#[test]
fn system_capabilities_projects_scope_filtered_workspace_apps() {
    use codeterm_service_core::service::workspace_apps::{
        AppCliSpec, AppScope, OpenWorkspaceAppRequest,
    };
    use codeterm_types::team::Team;

    let (mut mux, _initial_tab) = MultiplexerState::new();
    let ws = mux.create_workspace("Studio".into(), None);
    let team_a = Team::new(&ws.id, 1);
    let team_b = Team::new(&ws.id, 2);
    mux.upsert_team(team_a.clone());
    mux.upsert_team(team_b.clone());
    let tab_a = mux.create_tab(&ws.id).unwrap();
    let tab_b = mux.create_tab(&ws.id).unwrap();
    mux.get_tab_mut(&tab_a).unwrap().team_id = Some(team_a.id.clone());
    mux.get_tab_mut(&tab_b).unwrap().team_id = Some(team_b.id.clone());

    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    let apps = svc.workspace_apps();

    let team_app = apps
        .open(
            &svc,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Video Studio".into()),
                icon: Some("film".into()),
                description: Some("Multi-track video editor".into()),
                scope: Some(AppScope::Team {
                    team_id: team_a.id.clone(),
                }),
                url: Some("http://127.0.0.1:4810".into()),
                save: true,
                slug: Some("video-studio".into()),
                when: Some(vec!["make a short video".into()]),
                cli: Some(AppCliSpec {
                    command: "vs".into(),
                    entry: None,
                    runtime: None,
                    help: Some("vs --help".into()),
                }),
                skill: Some("video-studio".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open team app");

    apps.open(
        &svc,
        None,
        OpenWorkspaceAppRequest {
            title: Some("General Tool".into()),
            icon: Some("wrench".into()),
            description: Some("Shared general tool".into()),
            scope: Some(AppScope::General),
            url: Some("http://127.0.0.1:4811".into()),
            save: true,
            slug: Some("general-tool".into()),
            ..Default::default()
        },
        7686,
    )
    .expect("open general app");

    // Team A sees both `video-studio` and `general-tool`.
    let resp_a = dispatch_service_rpc(
        "system.capabilities",
        Some(serde_json::json!({ "caller_tab_id": tab_a })),
        &svc,
    )
    .unwrap();
    let apps_a = resp_a["apps"].as_array().unwrap();
    let vs = apps_a
        .iter()
        .find(|entry| entry["slug"] == "video-studio")
        .expect("team A sees video-studio");
    assert_eq!(vs["when"], serde_json::json!(["make a short video"]));
    assert_eq!(
        vs["cli"],
        serde_json::json!({ "command": "vs", "help": "vs --help" })
    );
    assert_eq!(vs["skill"], "video-studio");
    assert_eq!(vs["running"], serde_json::json!([team_app.app_id]));
    assert_eq!(
        vs["launch"],
        "domios app launch video-studio --scope team|general|tab"
    );
    assert!(apps_a.iter().any(|entry| entry["slug"] == "general-tool"));

    // Team B sees `general-tool` but NOT Team A's `video-studio`.
    let resp_b = dispatch_service_rpc(
        "system.capabilities",
        Some(serde_json::json!({ "caller_tab_id": tab_b })),
        &svc,
    )
    .unwrap();
    let apps_b = resp_b["apps"].as_array().unwrap();
    assert!(apps_b.iter().any(|entry| entry["slug"] == "general-tool"));
    assert!(apps_b.iter().all(|entry| entry["slug"] != "video-studio"));

    // Owner (no caller_tab_id) sees everything.
    let resp_owner = dispatch_service_rpc("system.capabilities", None, &svc).unwrap();
    let remote = dispatch_mesh_rpc(
        "system.capabilities",
        Some(serde_json::json!({"caller_tab_id": tab_a})),
        &svc,
        "remote-peer",
    )
    .unwrap();
    let remote_apps = remote["apps"].as_array().unwrap();
    assert!(remote_apps
        .iter()
        .any(|entry| entry["slug"] == "general-tool"));
    assert!(remote_apps
        .iter()
        .all(|entry| entry["slug"] != "video-studio"));
    assert_eq!(
        remote["methods"],
        serde_json::json!(["system.capabilities"])
    );
    assert_eq!(remote["plugins"], resp_owner["plugins"]);
    let apps_owner = resp_owner["apps"].as_array().unwrap();
    assert!(apps_owner
        .iter()
        .any(|entry| entry["slug"] == "video-studio"));
    assert!(apps_owner
        .iter()
        .any(|entry| entry["slug"] == "general-tool"));
}
