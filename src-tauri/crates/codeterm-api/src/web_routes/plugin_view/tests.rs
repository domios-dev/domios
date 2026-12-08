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
fn plugin_action_guard_gates_every_non_owner_origin() {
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
    let service = CallerIdentity::ServicePush {
        service_id: "svc-1".into(),
    };

    // Only authenticated Local+Owner or Peer(Full)+Owner without a tab header skips the guard.
    assert!(!plugin_action_requires_agent_guard(
        Some(&CallerIdentity::Local),
        Some(&AuthenticatedOrigin::Owner),
        &empty,
    ));
    assert!(!plugin_action_requires_agent_guard(
        Some(&peer_full),
        Some(&AuthenticatedOrigin::Owner),
        &empty,
    ));

    // Every agent, relayed, limited-peer, tab-header, service, or missing-origin caller is guarded.
    for (caller, origin, headers) in [
        (
            Some(&CallerIdentity::Local),
            Some(&AuthenticatedOrigin::Owner),
            &tab_headers,
        ),
        (
            Some(&peer_full),
            Some(&AuthenticatedOrigin::Owner),
            &tab_headers,
        ),
        (Some(&tab_caller), Some(&AuthenticatedOrigin::Agent), &empty),
        (Some(&peer_full), Some(&AuthenticatedOrigin::Agent), &empty),
        (
            Some(&peer_readonly),
            Some(&AuthenticatedOrigin::Owner),
            &empty,
        ),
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
            plugin_action_requires_agent_guard(caller, origin, headers),
            "expected agent guard for caller={caller:?} origin={origin:?} headers={headers:?}"
        );
    }
}

#[tokio::test]
async fn plugin_action_route_blocks_smuggling_from_dir_user_channel_channel_less_update_and_peer_relayed_origins(
) {
    use crate::auth::{AuthenticatedOrigin, CallerIdentity};
    use axum::{
        body::{to_bytes, Body},
        http::Request,
        routing::post,
        Extension, Router,
    };
    use codeterm_service_core::{
        mesh::types::AccessLevel, multiplexer::state::MultiplexerState,
        service::tab_credentials::TabCaller, service::test_fixture::ServiceFixture,
    };
    use std::fs;
    use tower::ServiceExt;

    codeterm_build_info::install_version("1.24.0");
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let data_root = fixture.service.data_dir().to_path_buf();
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
    write_static_plugin(&comm_src.join("comm-upgrade"), "comm-upgrade", "1.0.0");
    fs::write(
        comm_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "community",
            "plugins": [
                { "id": "comm-backend", "path": "comm-backend", "version": "1.0.0" },
                { "id": "comm-upgrade", "path": "comm-upgrade", "version": "1.0.0" }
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
    // Upgrade comm-upgrade in community channel to v1.1 with a backend command.
    write_backend_plugin(&comm_src.join("comm-upgrade"), "comm-upgrade", "1.1.0");
    fs::write(
        comm_src.join("channel.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "name": "community",
            "plugins": [
                { "id": "comm-backend", "path": "comm-backend", "version": "1.0.0" },
                { "id": "comm-upgrade", "path": "comm-upgrade", "version": "1.1.0" }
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

    let tab_agent = || {
        CallerIdentity::Tab(TabCaller {
            tab_id: "agent-tab".into(),
            binding_nonce: "nonce".into(),
        })
    };
    let peer_agent = || CallerIdentity::Peer {
        instance_id: "peer-1".into(),
        access_level: AccessLevel::Full,
        relay_protocol_version: 2,
    };

    // 1. Flag smuggling (`pluginId: "--from-dir"`) is rejected before execution.
    let (status, body) = send(
        tab_agent(),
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

    // 2. `--from-dir` (even paired with official channel) returns 403 consent_required across
    //    Tab+Agent, Peer(Full)+Agent, and Relayed+Agent origins.
    for caller in [tab_agent(), peer_agent(), CallerIdentity::Relayed] {
        let (status, body) = send(
            caller,
            AuthenticatedOrigin::Agent,
            serde_json::json!({
                "kind": "install",
                "fromDir": local_backend.display().to_string(),
                "channel": "codeterm-plugins"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(body.contains("consent_required"), "{body}");
        assert!(!data_root.join("plugins/local-backend").exists());
    }

    // 3. Explicit user-channel install and channel-less user-channel install return 403 consent_required.
    for payload in [
        serde_json::json!({
            "kind": "install",
            "pluginId": "comm-backend",
            "channel": "community"
        }),
        serde_json::json!({
            "kind": "install",
            "pluginId": "comm-backend"
        }),
    ] {
        let (status, body) = send(tab_agent(), AuthenticatedOrigin::Agent, payload).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(body.contains("consent_required"), "{body}");
        assert!(!data_root.join("plugins/comm-backend").exists());
    }

    // 4. Update from a user-added channel that adds a backend returns 403 consent_required and keeps v1.
    let (status, body) = send(
        tab_agent(),
        AuthenticatedOrigin::Agent,
        serde_json::json!({
            "kind": "update",
            "pluginId": "comm-upgrade"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.contains("consent_required"), "{body}");
    let installed_manifest: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(data_root.join("plugins/comm-upgrade/plugin.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(installed_manifest["version"], "1.0.0");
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
    let fixture = ServiceFixture::new(MultiplexerState::empty());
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
        async move {
            let req = Request::post("/api/plugins/action")
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap();
            let resp = app
                .layer(Extension(AuthenticatedOrigin::Agent))
                .layer(Extension(CallerIdentity::Tab(TabCaller {
                    tab_id: "agent-tab".into(),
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
