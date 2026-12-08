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
        assert_eq!(resp["action"], "dock");
        assert_eq!(resp["zone"], zone);
        assert_eq!(resp["actor"], "agent");
        assert_eq!(resp["caller_tab_id"], h.tab_a);
        assert_eq!(resp["reopen_collapsed"], true);
    }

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
