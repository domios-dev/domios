use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    routing::post,
    Extension, Router,
};
use codeterm_service_core::{
    mesh::types::{AccessLevel, PairedPeer, Permission},
    multiplexer::state::MultiplexerState,
    service::{
        inherit_remote_origin_agent_spawn, tab_credentials::TabCaller,
        test_fixture::ServiceFixture, SpawnAgentParams,
    },
};
use codeterm_types::pty::RemoteOwnership;
use std::fs;
use tower::ServiceExt;

use crate::auth::{AuthenticatedOrigin, CallerIdentity};

#[tokio::test]
async fn remote_origin_refused_before_and_after_release_ownership_and_in_children_while_local_tab_allowed(
) {
    codeterm_build_info::install_version("1.24.0");
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Work".into(), None);
    let local_tab = mux.create_tab(&ws.id).unwrap();
    let isolated_tab = mux.create_tab(&ws.id).unwrap();
    let custom_tab = mux.create_tab(&ws.id).unwrap();
    let child_tab = mux.create_tab(&ws.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    fixture.install_seeded_storage_desk();
    let data_root = fixture.service.data_dir().to_path_buf();
    let state = crate::test_support::app_state(&fixture);

    for (peer_id, access_level) in [
        ("peer-isolated", AccessLevel::AgentIsolated),
        (
            "peer-custom",
            AccessLevel::Custom(vec![Permission::SpawnAgents]),
        ),
    ] {
        let (_, public_key) = codeterm_service_core::mesh::crown::generate_peer_keypair();
        state.mesh.lock().insert_account_peer_for_test(PairedPeer {
            instance_id: peer_id.into(),
            instance_name: peer_id.into(),
            addresses: vec![],
            api_port: 7685,
            public_key,
            paired_at: "now".into(),
            last_seen: None,
            online: true,
            is_primary: false,
            access_level,
            domios_version: None,
            domios_build: None,
            web_ui: None,
            relay_protocol_version: codeterm_service_core::mesh::types::RELAY_PROTOCOL_VERSION,
            consecutive_misses: 0,
            last_active_ms: None,
        });
    }
    {
        let mut live = fixture.service.mux.write();
        for (tab_id, peer_id) in [
            (&isolated_tab, "peer-isolated"),
            (&custom_tab, "peer-custom"),
        ] {
            let tab = live.get_tab_mut(tab_id).unwrap();
            tab.ownership = Some(RemoteOwnership {
                controller_title: "Remote".into(),
                controller_tab_id: Some("remote-ctrl".into()),
                peer_id: peer_id.into(),
                peer_name: peer_id.into(),
                team: None,
            });
            tab.remote_origin_peer_id = Some(peer_id.into());
        }
    }

    let plugin_src = data_root.join("origin-check-plugin");
    fs::create_dir_all(&plugin_src).unwrap();
    fs::write(plugin_src.join("plugin.js"), "module.exports = {};\n").unwrap();
    fs::write(
        plugin_src.join("plugin.json"),
        serde_json::json!({
            "id": "origin-check",
            "version": "1.0.0",
            "hostApi": 2,
            "displayName": "Origin Check",
            "entry": "plugin.js"
        })
        .to_string(),
    )
    .unwrap();

    let router = Router::new()
        .route(
            "/api/plugins/action",
            post(crate::web_routes::plugin_action),
        )
        .with_state(state);
    let send_tab = |tab_id: &str| {
        let app = router.clone();
        let tab_id = tab_id.to_string();
        let payload = serde_json::json!({
            "kind": "install",
            "fromDir": plugin_src.display().to_string()
        });
        async move {
            let req = Request::post("/api/plugins/action")
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap();
            let resp = app
                .layer(Extension(AuthenticatedOrigin::Agent))
                .layer(Extension(CallerIdentity::Tab(TabCaller {
                    tab_id,
                    binding_nonce: "nonce".into(),
                })))
                .oneshot(req)
                .await
                .unwrap();
            let status = resp.status();
            let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
            (status, String::from_utf8_lossy(&bytes).into_owned())
        }
    };

    // Refused before release-ownership.
    for tab_id in [&isolated_tab, &custom_tab] {
        let (status, body) = send_tab(tab_id).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(body.contains("Full access"), "{body}");
    }

    // Self-release clears live ownership; both tabs remain refused via immutable remote_origin_peer_id.
    for tab_id in [&isolated_tab, &custom_tab] {
        fixture
            .service
            .release_remote_ownership(tab_id, Some(tab_id))
            .expect("self-release");
        assert!(fixture
            .service
            .mux
            .read()
            .get_tab(tab_id)
            .unwrap()
            .ownership
            .is_none());
        let (status, body) = send_tab(tab_id).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(body.contains("Full access"), "{body}");
    }

    // Child spawned by the remote-origin tab inherits remote_origin_peer_id and is refused even unowned.
    let mut child_params = SpawnAgentParams {
        spawned_by_tab_id: Some(isolated_tab.clone()),
        ..Default::default()
    };
    inherit_remote_origin_agent_spawn(&fixture.service, &mut child_params, None);
    assert_eq!(
        child_params.remote_origin_peer_id.as_deref(),
        Some("peer-isolated")
    );
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&child_tab)
        .unwrap()
        .remote_origin_peer_id = child_params.remote_origin_peer_id;
    let (status, body) = send_tab(&child_tab).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.contains("Full access"), "{body}");

    // Missing tab fails closed.
    let (status, body) = send_tab("closed-tab-id").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(!data_root.join("plugins/origin-check").exists());

    // Local unconfined agent tab still succeeds.
    let (status, body) = send_tab(&local_tab).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(data_root.join("plugins/origin-check/plugin.json").is_file());
}
