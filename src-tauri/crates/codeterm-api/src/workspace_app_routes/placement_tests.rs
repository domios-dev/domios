use super::*;

#[tokio::test]
async fn app_placement_authority_accepts_controller_and_owner_and_refuses_foreign_and_worker() {
    let h = setup();
    // Mark tab_b as a Worker to prove Workers receive no new placement access.
    if let Some(tab) = h.fixture.service.mux.write().get_tab_mut(&h.tab_b) {
        tab.role = Some(codeterm_service_core::multiplexer::types::AgentRole::Worker);
    }

    // Tab A opens its own tab-scoped app.
    let (status, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "title": "Dockable Tool",
            "icon": "layout",
            "description": "Placement test app",
            "html": "<h1>dockable</h1>"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open failed: {opened}");
    let app_id = opened["app_id"].as_str().expect("app_id").to_string();

    // Without a connected placement host, dock fails immediately with a named error.
    let (st, no_host) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/dock"),
        Some(&h.tab_a_token),
        Some(json!({ "zone": "top" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::SERVICE_UNAVAILABLE,
        "expected 503: {no_host}"
    );
    assert_eq!(no_host["ok"], false);
    assert_eq!(no_host["error"], "placement_owner_unavailable");

    // Agent tabs cannot register as a placement host or submit forged placement acks; owner UI can.
    let (st, _) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/placement-host",
        Some(&h.tab_a_token),
        Some(json!({ "host_id": "agent_fake", "action": "upsert" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, forged_ack) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/placement-result"),
        Some(&h.tab_a_token),
        Some(json!({
            "request_id": "plc_forged",
            "host_id": "owner_desktop_1",
            "ok": true,
            "zone": "top"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "forged agent ack must be 403: {forged_ack}"
    );
    assert_eq!(forged_ack["error"], "owner_only");

    let (st, _) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/placement-host",
        Some(OWNER_TOKEN),
        Some(json!({ "host_id": "owner_desktop_1", "action": "upsert" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Unmatched host_id or request_id from owner is ignored cleanly (delivered: false).
    let (st, unmatched_ack) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/placement-result"),
        Some(OWNER_TOKEN),
        Some(json!({
            "request_id": "plc_unknown",
            "host_id": "other_host",
            "ok": true,
            "zone": "top"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "unmatched owner ack failed: {unmatched_ack}"
    );
    assert_eq!(unmatched_ack["delivered"], false);

    // Deterministic placement owner acks events synchronously via the registry relay.
    let reject_next_zone = std::sync::Arc::new(parking_lot::Mutex::new(Option::<String>::None));
    let reject_zone_clone = reject_next_zone.clone();
    let svc_for_ack = h.fixture.service.clone();
    let _placement_sub = h
        .fixture
        .ui
        .listen("workspace-app-placement", move |payload| {
            let req_id = payload["request_id"]
                .as_str()
                .expect("request_id")
                .to_string();
            let target_host = payload["target_host_id"]
                .as_str()
                .expect("target_host_id")
                .to_string();
            assert_eq!(target_host, "owner_desktop_1");
            let target_app = payload["app_id"].as_str().expect("app_id").to_string();
            let action = payload["action"].as_str().expect("action");
            let zone = payload.get("zone").and_then(|v| v.as_str());
            let target = payload.get("target").and_then(|v| v.as_str());
            let refused_zone = reject_zone_clone.lock().clone();
            let reply = if action == "dock" && refused_zone.as_deref() == zone && zone.is_some() {
                codeterm_service_core::service::workspace_apps::SubmitPlacementResultRequest {
                    request_id: req_id,
                    host_id: target_host,
                    ok: false,
                    zone: None,
                    target: None,
                    mode: None,
                    reopened_collapsed: false,
                    error: Some("zone_full".into()),
                    message: Some(format!("Dock zone '{}' is full", zone.unwrap())),
                }
            } else {
                let parsed_zone = match zone {
                    Some("top") => {
                        Some(codeterm_service_core::service::workspace_apps::AppDockZone::Top)
                    }
                    Some("bottom") => {
                        Some(codeterm_service_core::service::workspace_apps::AppDockZone::Bottom)
                    }
                    Some("bottom-right") => Some(
                        codeterm_service_core::service::workspace_apps::AppDockZone::BottomRight,
                    ),
                    Some("right") => {
                        Some(codeterm_service_core::service::workspace_apps::AppDockZone::Right)
                    }
                    _ => None,
                };
                let parsed_target = match target {
                    Some("floating") => Some(
                        codeterm_service_core::service::workspace_apps::AppUndockTarget::Floating,
                    ),
                    Some("tab") => {
                        Some(codeterm_service_core::service::workspace_apps::AppUndockTarget::Tab)
                    }
                    _ => None,
                };
                let mode = match action {
                    "dock" => Some("docked".to_string()),
                    "undock" => Some(
                        if target == Some("floating") {
                            "floating"
                        } else {
                            "full"
                        }
                        .to_string(),
                    ),
                    _ => Some("docked".to_string()),
                };
                codeterm_service_core::service::workspace_apps::SubmitPlacementResultRequest {
                    request_id: req_id,
                    host_id: target_host,
                    ok: true,
                    zone: parsed_zone,
                    target: parsed_target,
                    mode,
                    reopened_collapsed: action != "undock",
                    error: None,
                    message: None,
                }
            };
            let delivered = svc_for_ack
                .workspace_apps()
                .submit_placement_result(
                    &target_app,
                    codeterm_service_core::service::workspace_apps::PlacementHostKind::Local,
                    reply,
                )
                .expect("submit placement result");
            assert!(delivered);
        });

    // Controller tab A can dock into all four zones, focus, and undock to floating/tab.
    for zone in ["top", "bottom", "bottom-right", "right"] {
        let (st, resp) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/dock"),
            Some(&h.tab_a_token),
            Some(json!({ "zone": zone })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "dock {zone} failed: {resp}");
        assert_eq!(resp["ok"], true);
        assert_eq!(resp["applied"], true);
        assert_eq!(resp["action"], "dock");
        assert_eq!(resp["zone"], zone);
        assert_eq!(resp["mode"], "docked");
        assert_eq!(resp["actor"], "agent");
        assert_eq!(resp["caller_tab_id"], h.tab_a);
        assert_eq!(resp["reopen_collapsed"], true);
    }

    // Placement owner refusing a full zone returns 409 zone_full.
    *reject_next_zone.lock() = Some("top".into());
    let (st, full_resp) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/dock"),
        Some(&h.tab_a_token),
        Some(json!({ "zone": "top" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "expected 409 zone_full: {full_resp}"
    );
    assert_eq!(full_resp["ok"], false);
    assert_eq!(full_resp["error"], "zone_full");
    *reject_next_zone.lock() = None;

    // Unknown app returns 404 not_found.
    let (st, missing_resp) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/app_missing/dock",
        Some(&h.tab_a_token),
        Some(json!({ "zone": "top" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "expected 404: {missing_resp}");
    assert_eq!(missing_resp["error"], "not_found");

    let (st, resp) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/focus"),
        Some(&h.tab_a_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "focus failed: {resp}");
    assert_eq!(resp["action"], "focus");
    assert_eq!(resp["reopen_collapsed"], true);

    let (st, resp) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/undock"),
        Some(&h.tab_a_token),
        Some(json!({ "target": "floating" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "undock failed: {resp}");
    assert_eq!(resp["action"], "undock");
    assert_eq!(resp["target"], "floating");

    // Verify placement events were emitted to the UI rail.
    let events = h.fixture.ui.0.lock().clone();
    assert!(events.iter().any(|(ev, p)| ev == "workspace-app-placement"
        && p["app_id"] == app_id
        && p["action"] == "dock"
        && p["zone"] == "bottom-right"
        && p["reopen_collapsed"] == true));

    // Foreign Worker tab (tab B) and foreign-workspace tab are refused on dock, undock, and focus.
    for (label, tok) in [
        ("same-ws worker", h.tab_b_token.as_str()),
        ("foreign-ws tab", h.tab_foreign_token.as_str()),
    ] {
        for (path, payload) in [
            (
                format!("/api/apps/{app_id}/dock"),
                Some(json!({ "zone": "top" })),
            ),
            (
                format!("/api/apps/{app_id}/undock"),
                Some(json!({ "target": "tab" })),
            ),
            (format!("/api/apps/{app_id}/focus"), None),
        ] {
            let (st, body) = send_json(&h.state, Method::POST, &path, Some(tok), payload).await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "{label} should be refused on {path}: {body}"
            );
            assert_eq!(body["error"], "app_controlled_by_another_tab");
        }
    }

    // Caller-supplied tab_id in body is rejected (deny_unknown_fields), never trusted.
    let (st, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/dock"),
        Some(&h.tab_b_token),
        Some(json!({ "zone": "top", "tab_id": h.tab_a })),
    )
    .await;
    assert!(st == StatusCode::UNPROCESSABLE_ENTITY || st == StatusCode::BAD_REQUEST);

    // Owner UI is unrestricted on any app.
    let (st, owner_resp) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/dock"),
        Some(OWNER_TOKEN),
        Some(json!({ "zone": "bottom-right" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner dock failed: {owner_resp}");
    assert_eq!(owner_resp["actor"], "owner");
    assert!(owner_resp.get("caller_tab_id").is_none() || owner_resp["caller_tab_id"].is_null());
}

#[tokio::test]
async fn open_launch_and_open_link_emit_focus_flag_from_caller_identity() {
    let h = setup();

    let take_open_link_focus = |fixture: &ServiceFixture| -> Vec<Option<bool>> {
        std::mem::take(&mut *fixture.ui.0.lock())
            .into_iter()
            .filter(|(ev, _)| ev == "workspace-app-open-link")
            .map(|(_, payload)| payload["focus"].as_bool())
            .collect()
    };

    // Owner open (no tab header) sets focus: true and saves a General app for launch/open-link checks.
    let (st, owner_open) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        Some(json!({
            "title": "Focus Probe",
            "icon": "box",
            "description": "Tests open-link focus flag",
            "scope": { "kind": "general" },
            "html": "<h1>probe</h1>",
            "save": true,
            "slug": "focus-probe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner open failed: {owner_open}");
    assert_eq!(take_open_link_focus(&h.fixture), vec![Some(true)]);

    // Agent tab open sets focus: false.
    let (st, agent_open) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "title": "Agent Tool",
            "icon": "wrench",
            "description": "Agent-opened ephemeral tool",
            "html": "<h1>agent</h1>"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "agent open failed: {agent_open}");
    assert_eq!(take_open_link_focus(&h.fixture), vec![Some(false)]);

    // Local caller carrying x-codeterm-tab-id sets focus: false.
    let (st, _, bytes) = send_raw(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        &[("x-codeterm-tab-id", h.tab_a.as_str())],
        Some(json!({
            "title": "Header Tool",
            "icon": "wrench",
            "description": "Tab-header open",
            "html": "<h1>header</h1>"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "tab-header open failed: {}",
        String::from_utf8_lossy(&bytes)
    );
    assert_eq!(take_open_link_focus(&h.fixture), vec![Some(false)]);

    // Agent tab launch with reveal: true (like `domios app open <slug>`) sets focus: false.
    let (st, agent_launch) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(&h.tab_a_token),
        Some(json!({ "slug": "focus-probe", "reveal": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "agent launch failed: {agent_launch}");
    assert_eq!(take_open_link_focus(&h.fixture), vec![Some(false)]);

    // Owner launch with reveal: true sets focus: true.
    let (st, owner_launch) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "focus-probe", "reveal": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner launch failed: {owner_launch}");
    assert_eq!(take_open_link_focus(&h.fixture), vec![Some(true)]);

    // Launch without reveal emits no open-link event.
    let (st, quiet_launch) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(&h.tab_a_token),
        Some(json!({ "slug": "focus-probe" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "quiet launch failed: {quiet_launch}");
    assert!(take_open_link_focus(&h.fixture).is_empty());

    // Agent open-link sets focus: false; owner open-link sets focus: true.
    let (st, agent_link) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open-link",
        Some(&h.tab_a_token),
        Some(json!({ "slug": "focus-probe", "object": "obj-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "agent open-link failed: {agent_link}");
    assert_eq!(take_open_link_focus(&h.fixture), vec![Some(false)]);

    let (st, owner_link) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open-link",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "focus-probe", "object": "obj-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner open-link failed: {owner_link}");
    assert_eq!(take_open_link_focus(&h.fixture), vec![Some(true)]);
}

#[tokio::test]
async fn resolve_cli_route_enforces_scope_authority_and_returns_env_plan() {
    let h = setup();
    let workspace_dir = tempfile::tempdir().unwrap();
    if let Some(ws) = h.fixture.service.mux.write().get_workspace_mut(&h.ws_id) {
        ws.cwd = Some(workspace_dir.path().to_string_lossy().into_owned());
    }
    let app_dir = workspace_dir.path().join("stroika");
    std::fs::create_dir_all(app_dir.join("cli")).unwrap();
    std::fs::write(app_dir.join("index.html"), "<h1>Stroika</h1>").unwrap();
    std::fs::write(app_dir.join("cli/stroika.mjs"), "console.log('ok');\n").unwrap();

    let (st, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "title": "Stroika",
            "icon": "home",
            "description": "Town game",
            "dir": app_dir.to_string_lossy(),
            "save": true,
            "slug": "stroika",
            "cli": {
                "command": "stroika",
                "entry": "cli/stroika.mjs",
                "help": "stroika --help"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "open stroika failed: {opened}");
    let app_id = opened["app_id"].as_str().expect("app_id").to_string();

    let (st, plan) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/resolve-cli",
        Some(&h.tab_a_token),
        Some(json!({ "slug": "stroika" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "resolve-cli failed: {plan}");
    assert_eq!(plan["app_id"], app_id);
    assert_eq!(plan["slug"], "stroika");
    assert_eq!(plan["env"]["DOMIOS_CALLER_TAB_ID"], h.tab_a);
    assert_eq!(plan["env"]["DOMIOS_CALLER_AGENT"], "Builder");
    assert!(plan["env"]["DOMIOS_APP_URL"]
        .as_str()
        .is_some_and(|u| !u.is_empty()));
    assert!(plan["env"]["DOMIOS_APP_DATA_DIR"]
        .as_str()
        .is_some_and(|p| p.ends_with("stroika")));

    // Foreign tab B cannot resolve tab A's tab-scoped app.
    let (st, err) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/resolve-cli",
        Some(&h.tab_b_token),
        Some(json!({ "slug": "stroika" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "foreign tab should be forbidden: {err}"
    );
}

#[tokio::test]
async fn invalid_saved_manifest_returns_structured_422_on_resolve_cli_and_save() {
    let h = setup();
    let apps_paths =
        codeterm_service_core::service::workspace_apps::AppsPaths::from_service(&h.fixture.service);
    let stroika_dir = apps_paths.saved_app_dir("stroika").unwrap();
    std::fs::create_dir_all(&stroika_dir).unwrap();
    std::fs::write(stroika_dir.join("index.html"), "<h1>Stroika</h1>").unwrap();
    let manifest_path =
        stroika_dir.join(codeterm_service_core::service::workspace_apps::store::MANIFEST_FILE);
    // Deliberately omit required `id` field.
    std::fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&json!({
            "slug": "stroika",
            "title": "Stroika",
            "description": "Town game",
            "icon": "home",
            "scope": { "kind": "general" },
            "source": {
                "kind": "dir",
                "path": stroika_dir.to_string_lossy(),
                "entry": "index.html"
            },
            "protocol_version": 1,
            "created_at": 1,
            "updated_at": 1
        }))
        .unwrap(),
    )
    .unwrap();

    // `domios app run stroika` (/api/apps/resolve-cli) must report 422 invalid_manifest, not 404.
    let (st, run_err) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/resolve-cli",
        Some(&h.tab_a_token),
        Some(json!({ "slug": "stroika" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422 on resolve-cli: {run_err}"
    );
    assert_eq!(run_err["ok"], false);
    assert_eq!(run_err["error"], "invalid_manifest");
    assert_eq!(run_err["field"], "id");
    assert!(run_err["path"]
        .as_str()
        .is_some_and(|p| p.ends_with("domios-app.json")));
    assert!(run_err["message"]
        .as_str()
        .is_some_and(|m| m.contains("domios-app.json") && m.contains("'id'")));

    // Open an ephemeral app, then try `app save` under slug "stroika" — must report 422, never 500.
    let (st, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "title": "Stroika",
            "icon": "home",
            "description": "Town game",
            "html": "<h1>Stroika</h1>"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "open failed: {opened}");
    let app_id = opened["app_id"].as_str().expect("app_id").to_string();

    let (st, save_err) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/save"),
        Some(&h.tab_a_token),
        Some(json!({ "slug": "stroika" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422 on save: {save_err}"
    );
    assert_eq!(save_err["ok"], false);
    assert_eq!(save_err["error"], "invalid_manifest");
    assert_eq!(save_err["field"], "id");
    assert!(save_err["path"]
        .as_str()
        .is_some_and(|p| p.ends_with("domios-app.json")));
    assert!(save_err["message"]
        .as_str()
        .is_some_and(|m| m.contains("domios-app.json") && m.contains("'id'")));

    // `POST /api/apps/open` with `save: true` against the invalid saved manifest also returns 422.
    let (st, open_save_err) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "title": "Stroika",
            "icon": "home",
            "description": "Town game",
            "html": "<h1>Stroika</h1>",
            "save": true,
            "slug": "stroika"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422 on open --save: {open_save_err}"
    );
    assert_eq!(open_save_err["error"], "invalid_manifest");
    assert_eq!(open_save_err["field"], "id");
}
