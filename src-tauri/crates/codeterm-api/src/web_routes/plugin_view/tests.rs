use super::*;

#[test]
fn view_call_body_cannot_supply_host_context_or_omit_the_private_lease() {
    let valid = serde_json::json!({"pluginId":"studio","viewFrame":"host-lease","method":"read","args":{"owner":"not-authority"}});
    assert!(serde_json::from_value::<ViewCallReq>(valid.clone()).is_ok());
    let mut forged = valid.clone();
    forged["context"] = serde_json::json!({"owner":"other-owner","actor":"agent"});
    assert!(serde_json::from_value::<ViewCallReq>(forged).is_err());
    let mut missing = valid;
    missing.as_object_mut().unwrap().remove("viewFrame");
    assert!(serde_json::from_value::<ViewCallReq>(missing).is_err());
}

#[tokio::test]
async fn actual_view_call_route_refuses_non_owner_and_invalid_registration() {
    use axum::{body::Body, http::Request, Extension, Router};
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };
    use tower::ServiceExt;
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let router = Router::new()
        .route(
            "/api/plugins/view-call",
            crate::plugin_host_action_routes::owner_post(plugin_view_call),
        )
        .with_state(state);
    for caller in [
        None,
        Some(crate::auth::CallerIdentity::Tab(
            codeterm_service_core::service::tab_credentials::TabCaller {
                tab_id: "agent".into(),
                binding_nonce: "nonce".into(),
            },
        )),
        Some(crate::auth::CallerIdentity::ServicePush {
            service_id: "other".into(),
        }),
    ] {
        let mut app = router.clone();
        if let Some(caller) = caller {
            app = app.layer(Extension(caller));
        }
        let response = app
            .oneshot(
                Request::post("/api/plugins/view-call")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
    let app = router.layer(Extension(crate::auth::CallerIdentity::Local));
    let response = app
        .oneshot(
            Request::post("/api/plugins/view-call")
                .header("authorization", "Bearer owner-token")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({"pluginId":"studio","viewFrame":"forged","method":"read"})
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn narrow_host_ports_are_also_local_owner_only_before_body_or_callback() {
    use axum::{body::Body, http::Request, Extension, Router};
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };
    use tower::ServiceExt;
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let state = crate::test_support::app_state(&fixture);
    let router = Router::new()
        .route(
            "/api/plugins/remote-task-call",
            crate::plugin_host_action_routes::owner_post(remote_task_call),
        )
        .route(
            "/api/plugins/recording-suggestion",
            crate::plugin_host_action_routes::owner_post(recording_suggestion),
        )
        .route(
            "/api/plugins/recording-setup",
            crate::plugin_host_action_routes::owner_post(recording_setup),
        )
        .with_state(state);
    for path in [
        "/api/plugins/remote-task-call",
        "/api/plugins/recording-suggestion",
        "/api/plugins/recording-setup",
    ] {
        let response = router
            .clone()
            .layer(Extension(crate::auth::CallerIdentity::Tab(
                codeterm_service_core::service::tab_credentials::TabCaller {
                    tab_id: "agent".into(),
                    binding_nonce: "nonce".into(),
                },
            )))
            .oneshot(Request::post(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
    assert!(serde_json::from_value::<RemoteTaskReq>(
        serde_json::json!({"tabId":"tab","method":"read"})
    )
    .is_err());
    assert!(serde_json::from_value::<RecordingReq>(
        serde_json::json!({"pluginId":"studio","method":"submit","args":{}})
    )
    .is_err());
}

#[tokio::test]
async fn recording_permission_action_refuses_agent_and_relayed_callers() {
    use axum::{body::Body, http::Request, routing::post, Extension, Router};
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };
    use tower::ServiceExt;
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let router = Router::new()
        .route(
            "/api/plugins/action",
            post(crate::web_routes::plugin_action),
        )
        .with_state(crate::test_support::app_state(&fixture));
    for caller in [
        crate::auth::CallerIdentity::Tab(
            codeterm_service_core::service::tab_credentials::TabCaller {
                tab_id: "agent".into(),
                binding_nonce: "nonce".into(),
            },
        ),
        crate::auth::CallerIdentity::Relayed,
    ] {
        let request = Request::post("/api/plugins/action")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"kind":"permission","pluginId":"fixture","permission":"local_recording","allowed":true}"#))
            .unwrap();
        let response = router
            .clone()
            .layer(Extension(caller))
            .oneshot(request)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn private_view_disposal_uses_a_fixed_owner_only_bounded_body_route() {
    use axum::{body::Body, http::Request, Extension, Router};
    use tower::ServiceExt;
    let path = "/api/plugins/view-frame/revoke";
    let router: Router = Router::new().route(
        path,
        crate::plugin_host_action_routes::owner_post(crate::plugin_media_routes::revoke_view)
            .layer(axum::extract::DefaultBodyLimit::max(1024)),
    );
    let body = serde_json::json!({"pluginId":"studio", "registration":"a".repeat(64)}).to_string();
    let response = router
        .clone()
        .oneshot(
            Request::post(path)
                .header("content-type", "application/json")
                .body(Body::from(body.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let owner = router.layer(Extension(crate::auth::CallerIdentity::Local));
    for (body, expected) in [
        (body, StatusCode::NO_CONTENT),
        (
            serde_json::json!({"pluginId":"studio","registration":"a".repeat(64),"owner":"forged"})
                .to_string(),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        ("x".repeat(1025), StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let response = owner
            .clone()
            .oneshot(
                Request::post(path)
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }
    assert!(!path.contains(&"a".repeat(64)));
    assert!(!include_str!("../../routes.rs").contains("/api/plugins/{id}/view-frame/{frame}"));
}

struct RegistrationView(String);
#[async_trait::async_trait]
impl codeterm_plugin::view_host::ViewProvider for RegistrationView {
    fn id(&self) -> &str {
        &self.0
    }
    async fn call(
        &self,
        _: &str,
        _: serde_json::Value,
        _: &codeterm_plugin::view_host::ViewCallContext,
    ) -> Result<serde_json::Value, codeterm_plugin::view_host::ViewError> {
        Ok(serde_json::Value::Null)
    }
}

#[tokio::test]
async fn native_load_reregistration_requires_owner_original_scope_and_provider_registration() {
    use axum::{body::Body, http::Request, Extension, Router};
    use codeterm_plugin::{
        media_delivery as frames,
        view_host::{ViewCallContext, ViewProvider, ViewRegistryHandle},
    };
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };
    use std::sync::Arc;
    use tower::ServiceExt;
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let state = crate::test_support::app_state(&fixture);
    let id = format!("reregister-{}", uuid::Uuid::new_v4().simple());
    let provider: Arc<dyn ViewProvider> = Arc::new(RegistrationView(id.clone()));
    let registry = fixture.service.ext::<ViewRegistryHandle>();
    registry.register(&id, provider.clone());
    let initial = frames::create_frame(&provider, registry, ViewCallContext::panel(&id)).unwrap();
    let scope = serde_json::json!({"surface":null,"instance":null,"tab":null,"owner":null,"workspace":null,"team":null,"providerRegistration":registry.registration_id(&id).unwrap()});
    let body = serde_json::json!({"pluginId":id,"registration":initial.media_frame,"scope":scope});
    let path = "/api/plugins/view-frame/register";
    let router = Router::new()
        .route(
            path,
            crate::plugin_host_action_routes::owner_post(
                crate::plugin_media_routes::reregister_view,
            )
            .layer(axum::extract::DefaultBodyLimit::max(16384)),
        )
        .with_state(state);
    let request = |body: &serde_json::Value| {
        Request::post(path)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    assert_eq!(
        router
            .clone()
            .oneshot(request(&body))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let owner = router.layer(Extension(crate::auth::CallerIdentity::Local));
    // A live namespace cannot be overwritten by re-registration.
    assert_eq!(
        owner
            .clone()
            .oneshot(request(&body))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    frames::revoke_frame(&id, &initial.media_frame);
    assert!(frames::context_is_live(&initial.context).is_err());
    for field in ["owner", "workspace", "team", "surface", "instance", "tab"] {
        let mut foreign = body.clone();
        foreign["scope"][field] = serde_json::json!("foreign");
        assert_eq!(
            owner
                .clone()
                .oneshot(request(&foreign))
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    let response = owner.clone().oneshot(request(&body)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    let result: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let fresh = result["viewLease"].as_str().unwrap();
    assert_ne!(fresh, initial.view_lease);
    assert!(frames::view_frame(&id, &initial.view_lease).is_err());
    assert!(frames::context_is_live(&initial.context).is_err());
    frames::view_frame(&id, fresh).unwrap();
    frames::revoke_frame(&id, &initial.media_frame);
    registry.register(&id, Arc::new(RegistrationView(id.clone())));
    assert_eq!(
        owner.oneshot(request(&body)).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert!(frames::frame_context(&id, &initial.media_frame).is_err());
}

#[test]
fn plugin_action_caller_classifier_allows_owner_and_local_agent_and_refuses_non_full_peers() {
    use crate::auth::{AuthenticatedOrigin, CallerIdentity};
    use axum::http::HeaderValue;
    use codeterm_service_core::mesh::types::AccessLevel;
    use codeterm_service_core::service::tab_credentials::TabCaller;

    let empty = HeaderMap::new();
    let mut tab_headers = HeaderMap::new();
    tab_headers.insert("x-codeterm-tab-id", HeaderValue::from_static("tab-1"));
    let tab_caller = CallerIdentity::Tab(TabCaller {
        tab_id: "tab-1".into(),
        binding_nonce: "nonce".into(),
    });
    let peer_full = CallerIdentity::Peer {
        instance_id: "peer-1".into(),
        access_level: AccessLevel::Full,
        relay_protocol_version: 2,
    };
    let peer_readonly = CallerIdentity::Peer {
        instance_id: "peer-ro".into(),
        access_level: AccessLevel::ReadOnly,
        relay_protocol_version: 2,
    };
    let peer_isolated = CallerIdentity::Peer {
        instance_id: "peer-iso".into(),
        access_level: AccessLevel::AgentIsolated,
        relay_protocol_version: 2,
    };
    let service = CallerIdentity::ServicePush {
        service_id: "svc-1".into(),
    };

    assert_eq!(
        classify_plugin_action_caller(
            Some(&CallerIdentity::Local),
            Some(&AuthenticatedOrigin::Owner),
            &empty,
        ),
        PluginActionAccess::Owner
    );
    assert_eq!(
        classify_plugin_action_caller(Some(&peer_full), Some(&AuthenticatedOrigin::Owner), &empty,),
        PluginActionAccess::Owner
    );
    assert_eq!(
        classify_plugin_action_caller(Some(&tab_caller), Some(&AuthenticatedOrigin::Agent), &empty,),
        PluginActionAccess::LocalAgent {
            tab_id: "tab-1".into(),
        }
    );
    assert_eq!(
        classify_plugin_action_caller(
            Some(&CallerIdentity::Local),
            Some(&AuthenticatedOrigin::Owner),
            &tab_headers,
        ),
        PluginActionAccess::LocalAgent {
            tab_id: "tab-1".into(),
        }
    );

    for peer in [&peer_readonly, &peer_isolated] {
        match classify_plugin_action_caller(Some(peer), Some(&AuthenticatedOrigin::Owner), &empty) {
            PluginActionAccess::Refused(msg) => assert!(msg.contains("Full access"), "{msg}"),
            other => panic!("expected Refused for non-Full peer {peer:?}, got {other:?}"),
        }
    }

    for (caller, origin, headers) in [
        (
            Some(&peer_full),
            Some(&AuthenticatedOrigin::Owner),
            &tab_headers,
        ),
        (Some(&peer_full), Some(&AuthenticatedOrigin::Agent), &empty),
        (
            Some(&CallerIdentity::Relayed),
            Some(&AuthenticatedOrigin::Agent),
            &empty,
        ),
        (
            Some(&CallerIdentity::Relayed),
            Some(&AuthenticatedOrigin::Owner),
            &empty,
        ),
        (Some(&service), Some(&AuthenticatedOrigin::Service), &empty),
        (Some(&CallerIdentity::Local), None, &empty),
        (None, None, &empty),
    ] {
        assert!(
            matches!(
                classify_plugin_action_caller(caller, origin, headers),
                PluginActionAccess::Refused(_)
            ),
            "expected Refused for caller={caller:?} origin={origin:?} headers={headers:?}"
        );
    }
}

#[tokio::test]
async fn plugin_action_route_allows_unconfined_local_agent_sources_and_refuses_confined_non_full_and_reserved(
) {
    use crate::auth::{AuthenticatedOrigin, CallerIdentity};
    use axum::{
        body::{to_bytes, Body},
        http::Request,
        routing::post,
        Extension, Router,
    };
    use codeterm_service_core::{
        mesh::types::AccessLevel,
        multiplexer::{state::MultiplexerState, types::NeighborAuthority},
        service::{
            tab_credentials::TabCaller,
            team_template_start::{ConsentActor, ConsentLedger},
            test_fixture::ServiceFixture,
            workspace_apps::channel_apps::plugin_install_consent_identity,
        },
    };
    use codeterm_types::plan::{ExecutionIntent, ExecutionSandboxPolicy};
    use std::fs;
    use tower::ServiceExt;

    codeterm_build_info::install_version("1.24.0");
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Work".into(), None);
    let unconfined_tab = mux.create_tab(&ws.id).unwrap();
    let confined_tab = mux.create_tab(&ws.id).unwrap();
    let neighbor_tab = mux.create_tab(&ws.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    let data_root = fixture.service.data_dir().to_path_buf();
    {
        let mut live_mux = fixture.service.mux.write();
        if let Some(tab) = live_mux.get_tab_mut(&confined_tab) {
            tab.restorable_launch.execution_sandbox = Some(ExecutionSandboxPolicy {
                intent: ExecutionIntent::ReadOnly,
                cwd: data_root.display().to_string(),
                launch_args: Vec::new(),
                runtime_mode: None,
                writable_roots: Vec::new(),
                environment: Default::default(),
            });
        }
        if let Some(tab) = live_mux.get_tab_mut(&neighbor_tab) {
            tab.neighbor_authority = Some(NeighborAuthority {
                uid: "neighbor-uid".into(),
                friendship_id: "friend-1".into(),
                root_tab_id: None,
            });
        }
    }
    let router = Router::new()
        .route(
            "/api/plugins/action",
            post(crate::web_routes::plugin_action),
        )
        .with_state(crate::test_support::app_state(&fixture));

    let write_backend_plugin = |dir: &std::path::Path, id: &str, version: &str| {
        fs::create_dir_all(dir.join("app")).unwrap();
        fs::write(dir.join("app/index.html"), "<html>backend</html>").unwrap();
        fs::write(dir.join("app/server.mjs"), "// backend\n").unwrap();
        fs::write(dir.join("plugin.js"), "module.exports = {};\n").unwrap();
        fs::write(
            dir.join("plugin.json"),
            serde_json::json!({
                "id": id,
                "version": version,
                "hostApi": 2,
                "displayName": id,
                "entry": "plugin.js",
                "permissions": {
                    "secrets": true,
                    "subprocess": { "allow": ["git"] }
                },
                "apps": [{
                    "slug": id,
                    "title": id,
                    "description": "Backend app",
                    "icon": "layout",
                    "dir": "app",
                    "entry": "index.html",
                    "backend": { "command": "node", "args": ["app/server.mjs"], "mount": "/api" }
                }]
            })
            .to_string(),
        )
        .unwrap();
    };
    let write_static_plugin = |dir: &std::path::Path, id: &str, version: &str| {
        fs::create_dir_all(dir.join("app")).unwrap();
        fs::write(dir.join("app/index.html"), "<html>static</html>").unwrap();
        fs::write(dir.join("plugin.js"), "module.exports = {};\n").unwrap();
        fs::write(
            dir.join("plugin.json"),
            serde_json::json!({
                "id": id,
                "version": version,
                "hostApi": 2,
                "displayName": id,
                "entry": "plugin.js",
                "apps": [{
                    "slug": id,
                    "title": id,
                    "description": "Static app",
                    "icon": "layout",
                    "dir": "app",
                    "entry": "index.html"
                }]
            })
            .to_string(),
        )
        .unwrap();
    };

    let local_backend = data_root.join("local-backend-src");
    write_backend_plugin(&local_backend, "local-backend", "1.0.0");

    let comm_src = data_root.join("community-channel-src");
    write_backend_plugin(&comm_src.join("comm-backend"), "comm-backend", "1.0.0");
    write_backend_plugin(
        &comm_src.join("comm-channelless"),
        "comm-channelless",
        "1.0.0",
    );
    write_static_plugin(&comm_src.join("comm-upgrade"), "comm-upgrade", "1.0.0");
    write_backend_plugin(&comm_src.join("browser"), "browser", "9.9.9");
    fs::write(
        comm_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "community",
            "plugins": [
                { "id": "comm-backend", "path": "comm-backend", "version": "1.0.0" },
                { "id": "comm-channelless", "path": "comm-channelless", "version": "1.0.0" },
                { "id": "comm-upgrade", "path": "comm-upgrade", "version": "1.0.0" },
                { "id": "browser", "path": "browser", "version": "9.9.9" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let ctx = codeterm_plugins::PluginCtx {
        data_root: data_root.clone(),
        version: Some("1.24.0".into()),
    };
    codeterm_plugins::run(
        ctx.clone(),
        codeterm_plugins::PluginAction::Channel(codeterm_plugins::PluginChannelAction::Add {
            url: comm_src.display().to_string(),
            name: Some("community".into()),
        }),
    )
    .unwrap();
    codeterm_plugins::run(
        ctx,
        codeterm_plugins::PluginAction::Install {
            id: Some("comm-upgrade".into()),
            from_dir: None,
            id_override: None,
            channel: Some("community".into()),
        },
    )
    .unwrap();
    write_backend_plugin(&comm_src.join("comm-upgrade"), "comm-upgrade", "1.1.0");
    fs::write(
        comm_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "community",
            "plugins": [
                { "id": "comm-backend", "path": "comm-backend", "version": "1.0.0" },
                { "id": "comm-channelless", "path": "comm-channelless", "version": "1.0.0" },
                { "id": "comm-upgrade", "path": "comm-upgrade", "version": "1.1.0" },
                { "id": "browser", "path": "browser", "version": "9.9.9" }
            ]
        })
        .to_string(),
    )
    .unwrap();

    let send = |caller: CallerIdentity, origin: AuthenticatedOrigin, payload: serde_json::Value| {
        let app = router.clone();
        async move {
            let req = Request::post("/api/plugins/action")
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap();
            let resp = app
                .layer(Extension(origin))
                .layer(Extension(caller))
                .oneshot(req)
                .await
                .unwrap();
            let status = resp.status();
            let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
            (status, String::from_utf8_lossy(&bytes).into_owned())
        }
    };

    let tab_agent = |id: &str| {
        CallerIdentity::Tab(TabCaller {
            tab_id: id.into(),
            binding_nonce: "nonce".into(),
        })
    };
    let peer_readonly = || CallerIdentity::Peer {
        instance_id: "peer-ro".into(),
        access_level: AccessLevel::ReadOnly,
        relay_protocol_version: 2,
    };
    let peer_isolated = || CallerIdentity::Peer {
        instance_id: "peer-iso".into(),
        access_level: AccessLevel::AgentIsolated,
        relay_protocol_version: 2,
    };

    // 1. Flag smuggling (`pluginId: "--from-dir"`) is rejected before execution.
    let (status, body) = send(
        tab_agent(&unconfined_tab),
        AuthenticatedOrigin::Agent,
        serde_json::json!({
            "kind": "install",
            "pluginId": "--from-dir",
            "channel": "codeterm-plugins"
        }),
    )
    .await;
    assert_ne!(
        status,
        StatusCode::OK,
        "flag smuggling must not succeed: {body}"
    );
    assert!(body.contains("must not start with '-'"), "{body}");

    // 2. Confined/restricted tabs, non-Full peers, and Relayed callers are refused 403.
    for (caller, origin, expected) in [
        (
            tab_agent(&confined_tab),
            AuthenticatedOrigin::Agent,
            "confined",
        ),
        (
            tab_agent(&neighbor_tab),
            AuthenticatedOrigin::Agent,
            "neighbor",
        ),
        (peer_readonly(), AuthenticatedOrigin::Owner, "Full access"),
        (peer_isolated(), AuthenticatedOrigin::Owner, "Full access"),
        (
            CallerIdentity::Relayed,
            AuthenticatedOrigin::Agent,
            "Full-access",
        ),
    ] {
        let (status, body) = send(
            caller,
            origin,
            serde_json::json!({
                "kind": "install",
                "fromDir": local_backend.display().to_string()
            }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(
            body.contains(expected),
            "expected '{expected}' in refusal body: {body}"
        );
        assert!(!data_root.join("plugins/local-backend").exists());
    }

    // 3. Reserved system plugin ids (including embedded codeterm-core chat-preprocessor) and
    //    codeterm-core channel shadowing remain refused 403.
    let chat_preproc_src = data_root.join("chat-preprocessor-spoof");
    write_backend_plugin(&chat_preproc_src, "chat-preprocessor", "9.9.9");
    for payload in [
        serde_json::json!({
            "kind": "install",
            "fromDir": local_backend.display().to_string(),
            "idOverride": "browser"
        }),
        serde_json::json!({
            "kind": "install",
            "fromDir": chat_preproc_src.display().to_string()
        }),
        serde_json::json!({
            "kind": "install",
            "fromDir": local_backend.display().to_string(),
            "idOverride": "chat-preprocessor"
        }),
        serde_json::json!({
            "kind": "install",
            "pluginId": "browser",
            "channel": "community"
        }),
        serde_json::json!({
            "kind": "add-channel",
            "name": "codeterm-core",
            "url": comm_src.display().to_string()
        }),
    ] {
        let (status, body) = send(
            tab_agent(&unconfined_tab),
            AuthenticatedOrigin::Agent,
            payload,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(body.contains("reserved"), "{body}");
    }
    assert!(!data_root.join("plugins/browser").exists());
    assert!(!data_root.join("plugins/chat-preprocessor").exists());

    // 4. Local unconfined agent `--from-dir` install of a subprocess + secrets + backend plugin
    //    succeeds without 403 and records the agent tab in the consent ledger.
    let (status, body) = send(
        tab_agent(&unconfined_tab),
        AuthenticatedOrigin::Agent,
        serde_json::json!({
            "kind": "install",
            "fromDir": local_backend.display().to_string()
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(data_root
        .join("plugins/local-backend/plugin.json")
        .is_file());
    let local_digest =
        codeterm_plugins::compute_plugin_bundle_digest(&data_root.join("plugins/local-backend"))
            .unwrap();
    let local_ledger = ConsentLedger::persistent(data_root.join("team-template-consent"));
    assert_eq!(
        local_ledger.accepted_actor(&plugin_install_consent_identity(
            "local-backend",
            "1.0.0",
            &local_digest,
        )),
        Some(ConsentActor::AgentTab {
            tab_id: unconfined_tab.clone(),
        })
    );

    // 5. Explicit user-added channel install and channel-less user-channel install succeed.
    for (plugin_id, payload) in [
        (
            "comm-backend",
            serde_json::json!({
                "kind": "install",
                "pluginId": "comm-backend",
                "channel": "community"
            }),
        ),
        (
            "comm-channelless",
            serde_json::json!({
                "kind": "install",
                "pluginId": "comm-channelless"
            }),
        ),
    ] {
        let (status, body) = send(
            tab_agent(&unconfined_tab),
            AuthenticatedOrigin::Agent,
            payload,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(data_root
            .join("plugins")
            .join(plugin_id)
            .join("plugin.json")
            .is_file());
    }

    // 6. Update from a user-added channel that adds a backend + secrets succeeds for local agent.
    let (status, body) = send(
        tab_agent(&unconfined_tab),
        AuthenticatedOrigin::Agent,
        serde_json::json!({
            "kind": "update",
            "pluginId": "comm-upgrade"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let installed_manifest: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(data_root.join("plugins/comm-upgrade/plugin.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(installed_manifest["version"], "1.1.0");
}

static OFFICIAL_CHANNEL_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct EnvRestoreGuard(Vec<(&'static str, Option<String>)>);

impl EnvRestoreGuard {
    fn set(pairs: &[(&'static str, String)]) -> Self {
        let mut previous = Vec::with_capacity(pairs.len());
        for (key, value) in pairs {
            previous.push((*key, std::env::var(key).ok()));
            std::env::set_var(key, value);
        }
        Self(previous)
    }
}

impl Drop for EnvRestoreGuard {
    fn drop(&mut self) {
        for (key, value) in self.0.drain(..) {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
    }
}

#[tokio::test]
async fn agent_official_channel_install_through_plugin_action_route_succeeds() {
    use crate::auth::{AuthenticatedOrigin, CallerIdentity};
    use axum::{
        body::{to_bytes, Body},
        http::Request,
        routing::post,
        Extension, Router,
    };
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::tab_credentials::TabCaller,
        service::test_fixture::ServiceFixture,
    };
    use std::fs;
    use tower::ServiceExt;

    let _env_lock = OFFICIAL_CHANNEL_ENV_LOCK.lock().await;
    codeterm_build_info::install_version("1.24.0");
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Work".into(), None);
    let agent_tab = mux.create_tab(&ws.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    let data_root = fixture.service.data_dir().to_path_buf();

    let write_official_backend_plugin = |dir: &std::path::Path, id: &str| {
        fs::create_dir_all(dir.join("app")).unwrap();
        fs::write(dir.join("app/index.html"), "<html>official</html>").unwrap();
        fs::write(dir.join("app/server.mjs"), "// backend\n").unwrap();
        fs::write(dir.join("plugin.js"), "module.exports = {};\n").unwrap();
        fs::write(
            dir.join("plugin.json"),
            serde_json::json!({
                "id": id,
                "version": "1.0.0",
                "hostApi": 2,
                "displayName": id,
                "entry": "plugin.js",
                "permissions": { "secrets": true },
                "apps": [{
                    "slug": id,
                    "title": id,
                    "description": "Official backend app",
                    "icon": "layout",
                    "dir": "app",
                    "entry": "index.html",
                    "backend": { "command": "node", "args": ["app/server.mjs"], "mount": "/api" }
                }]
            })
            .to_string(),
        )
        .unwrap();
    };

    let official_plugins_src = data_root.join("official-plugins-src");
    write_official_backend_plugin(
        &official_plugins_src.join("official-backend"),
        "official-backend",
    );
    fs::write(
        official_plugins_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "codeterm-plugins",
            "plugins": [{
                "id": "official-backend",
                "path": "official-backend",
                "version": "1.0.0"
            }]
        })
        .to_string(),
    )
    .unwrap();

    let official_core_src = data_root.join("official-core-src");
    write_official_backend_plugin(
        &official_core_src.join("official-core-backend"),
        "official-core-backend",
    );
    fs::write(
        official_core_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "codeterm-core",
            "plugins": [{
                "id": "official-core-backend",
                "path": "official-core-backend",
                "version": "1.0.0"
            }]
        })
        .to_string(),
    )
    .unwrap();

    let _env_guard = EnvRestoreGuard::set(&[
        (
            "CODETERM_PLUGIN_CHANNEL_URL",
            official_plugins_src.display().to_string(),
        ),
        (
            "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
            format!("file://{}", official_core_src.display()),
        ),
    ]);

    let ctx = codeterm_plugins::PluginCtx {
        data_root: data_root.clone(),
        version: Some("1.24.0".into()),
    };
    codeterm_plugins::run(
        ctx,
        codeterm_plugins::PluginAction::Channel(
            codeterm_plugins::PluginChannelAction::EnsureDefault,
        ),
    )
    .unwrap();

    let router = Router::new()
        .route(
            "/api/plugins/action",
            post(crate::web_routes::plugin_action),
        )
        .with_state(crate::test_support::app_state(&fixture));

    let send_agent = |payload: serde_json::Value| {
        let app = router.clone();
        let tab_id = agent_tab.clone();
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

    // Agent install of an official codeterm-plugins backend + sensitive-permission plugin succeeds.
    let (status, body) = send_agent(serde_json::json!({
        "kind": "install",
        "pluginId": "official-backend",
        "channel": "codeterm-plugins"
    }))
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let snapshot: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(snapshot["lastOutput"]["ok"], true);
    assert_eq!(snapshot["lastOutput"]["id"], "official-backend");
    assert!(data_root
        .join("plugins/official-backend/plugin.json")
        .is_file());
    let install_record: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(data_root.join("plugins/official-backend/.codeterm-install.json"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(install_record["source"]["kind"], "channel");
    assert_eq!(install_record["source"]["channel"], "codeterm-plugins");

    // Agent install of an official codeterm-core backend plugin also succeeds without 403.
    let (status, body) = send_agent(serde_json::json!({
        "kind": "install",
        "pluginId": "official-core-backend",
        "channel": "codeterm-core"
    }))
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(data_root
        .join("plugins/official-core-backend/plugin.json")
        .is_file());
    let core_record: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(data_root.join("plugins/official-core-backend/.codeterm-install.json"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(core_record["source"]["kind"], "system_channel");
    assert_eq!(core_record["source"]["channel"], "codeterm-core");
}
