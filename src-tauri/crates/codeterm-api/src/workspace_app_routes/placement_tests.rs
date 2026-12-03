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
