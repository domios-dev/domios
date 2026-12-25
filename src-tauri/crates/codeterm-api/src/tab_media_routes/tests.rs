use super::*;
use axum::{body::to_bytes, http::Request};
use codeterm_service_core::{
    api_support::access_policy::{check_access, is_local_only_path, peer_access_allowed},
    mesh::types::{AccessLevel, Permission},
    multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
};
use tower::ServiceExt;

fn png_bytes() -> Vec<u8> {
    use base64::Engine;
    base64::prelude::BASE64_STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC")
        .unwrap()
}

struct MediaFixture {
    app: Router,
    owner: String,
    sibling: String,
    root: std::path::PathBuf,
    rows: Arc<Mutex<HashMap<String, Vec<codeterm_service_core::agent::chat_types::ChatMsg>>>>,
    state: AppState,
    // Dropped last, in this order: the router and state above hold files open under pad_data.
    _service: ServiceFixture,
    pad_data: tempfile::TempDir,
}

struct StaticProvider(
    Arc<Mutex<HashMap<String, Vec<codeterm_service_core::agent::chat_types::ChatMsg>>>>,
);

impl codeterm_service_core::agent::provider::AgentProvider for StaticProvider {
    fn id(&self) -> &str {
        "media-lease-fixture"
    }
    fn display_name(&self) -> &str {
        "Media Lease Fixture"
    }
    fn build_launch_command(
        &self,
        _: &codeterm_service_core::agent::provider::AgentLaunchParams,
    ) -> String {
        String::new()
    }
    fn readiness_strategy(&self) -> codeterm_service_core::agent::provider::ReadinessStrategy {
        codeterm_service_core::agent::provider::ReadinessStrategy::FixedDelay {
            duration: Duration::ZERO,
        }
    }
    fn task_delivery(&self) -> codeterm_service_core::agent::provider::TaskDelivery {
        codeterm_service_core::agent::provider::TaskDelivery::PtyInput
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<std::path::PathBuf> {
        None
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        None
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn uses_structured_chat(&self) -> bool {
        true
    }
    fn read_structured_chat(
        &self,
        _: &str,
        session: &str,
        _: Option<&str>,
    ) -> codeterm_service_core::agent::chat_types::StructuredChat {
        codeterm_service_core::agent::chat_types::StructuredChat {
            messages: self.0.lock().get(session).cloned().unwrap_or_default(),
            ..Default::default()
        }
    }
}

impl MediaFixture {
    fn new() -> Self {
        let (mut mux, owner) = MultiplexerState::new();
        let workspace = mux.find_workspace_for_tab(&owner).unwrap();
        let sibling = mux.create_tab(&workspace).unwrap();
        for id in [&owner, &sibling] {
            let tab = mux.get_tab_mut(id).unwrap();
            tab.agent_type = Some("media-lease-fixture".into());
            tab.agent_session_id = Some(id.clone());
        }
        let pad_data = tempfile::tempdir().unwrap();
        let data = pad_data.path().join(".domios");
        std::fs::create_dir_all(&data).unwrap();
        let service = ServiceFixture::new_at(mux, &data.canonicalize().unwrap());
        let rows = Arc::new(Mutex::new(HashMap::new()));
        service
            .service
            .agent_registry
            .register_provider(Box::new(StaticProvider(rows.clone())));
        let root = codeterm_service_core::service::local_preview::html_preview::preview_test_root(
            service.temp.path(),
        );
        let state = crate::test_support::app_state(&service);
        state.config.lock().api.token = Some("media-test-token".into());
        let app = crate::routes::create_router(state.clone());
        Self {
            _service: service,
            pad_data,
            app,
            owner,
            sibling,
            root,
            rows,
            state,
        }
    }

    fn pad(&self, tab: &str) -> std::path::PathBuf {
        self.pad_data
            .path()
            .join(".domios")
            .join("runtime/agent-pads")
            .join(tab)
    }

    fn reference_tag(&self, tab: &str, tag: String) {
        self.rows.lock().entry(tab.into()).or_default().push(
            codeterm_service_core::agent::chat_types::ChatMsg {
                kind: "assistant".into(),
                content: tag,
                ..Default::default()
            },
        );
    }

    async fn request_lease(
        &self,
        tab: &str,
        path: &std::path::Path,
        auth: Option<&str>,
    ) -> Response {
        let mut req = Request::builder()
            .method("POST")
            .uri(format!("/api/tabs/{tab}/media/lease"))
            .header("content-type", "application/json");
        if let Some(auth) = auth {
            req = req.header("authorization", auth);
        }
        self.app
            .clone()
            .oneshot(
                req.body(axum::body::Body::from(
                    serde_json::json!({"path": path}).to_string(),
                ))
                .unwrap(),
            )
            .await
            .unwrap()
    }
}

#[test]
fn tab_media_bearer_exemption_and_peer_access_policy_stay_strictly_scoped() {
    let lease = "a".repeat(64);
    let media_path = format!("/api/tabs/tab-1/media/{lease}");
    let lease_path = "/api/tabs/tab-1/media/lease";

    for method in [Method::GET, Method::HEAD] {
        assert!(crate::auth::is_custom_auth(&method, &media_path));
        assert!(check_access(&AccessLevel::ReadOnly, &method, &media_path));
        assert!(peer_access_allowed(
            &AccessLevel::AgentIsolated,
            "peer-a",
            &method,
            &media_path,
            |_| Some("peer-a".into())
        ));
        assert!(!peer_access_allowed(
            &AccessLevel::AgentIsolated,
            "peer-a",
            &method,
            &media_path,
            |_| Some("peer-b".into())
        ));
    }
    for method in [Method::POST, Method::DELETE, Method::PUT] {
        assert!(!crate::auth::is_custom_auth(&method, &media_path));
    }
    assert!(!crate::auth::is_custom_auth(&Method::POST, lease_path));
    assert!(check_access(
        &AccessLevel::ReadOnly,
        &Method::POST,
        lease_path
    ));
    assert!(check_access(
        &AccessLevel::Custom(vec![Permission::ReadOutput]),
        &Method::POST,
        lease_path
    ));
    assert!(!check_access(
        &AccessLevel::Custom(vec![Permission::WriteTabs]),
        &Method::POST,
        lease_path
    ));
    assert!(peer_access_allowed(
        &AccessLevel::AgentIsolated,
        "peer-a",
        &Method::POST,
        lease_path,
        |_| Some("peer-a".into())
    ));
    assert!(!peer_access_allowed(
        &AccessLevel::AgentIsolated,
        "peer-a",
        &Method::POST,
        lease_path,
        |_| Some("peer-b".into())
    ));
    assert!(is_local_only_path(&format!(
        "/api/mesh/relay-media/peer-1/tab-1/{lease}"
    )));
    for bad in [
        "/api/tabs/tab-1/media/short",
        &format!("/api/tabs/tab-1/media/{lease}/extra"),
        &format!("/api/tabs/../media/{lease}"),
    ] {
        assert!(!crate::auth::is_custom_auth(&Method::GET, bad), "{bad}");
    }
}

#[tokio::test]
async fn tab_media_lease_refuses_active_html_svg_and_streams_passive_media_with_ranges() {
    let fixture = MediaFixture::new();
    let video = fixture.root.join("promo/demo.mp4");
    let html = fixture.root.join("promo/page.html");
    let svg = fixture.root.join("promo/icon.svg");
    let cross_pad_glb = fixture.pad(&fixture.sibling).join("scene/model.glb");
    let unreferenced = fixture.root.join("promo/other.mp3");
    let secret = fixture.root.join(".env.png");

    let payload: Vec<u8> = (0..1024).map(|i| (i % 251) as u8).collect();
    for (path, bytes) in [
        (&video, payload.as_slice()),
        (&html, b"<h1>active</h1>".as_slice()),
        (
            &svg,
            b"<svg xmlns='http://www.w3.org/2000/svg'/>".as_slice(),
        ),
        (&cross_pad_glb, b"glTF\x02\x00\x00\x00".as_slice()),
        (&unreferenced, b"ID3audio".as_slice()),
        (&secret, &png_bytes()),
    ] {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fixture.reference_tag(
        &fixture.owner,
        format!(
            "<ds-video src=\"{}\" />\n<ds-page src=\"{}\" />\n<ds-image src=\"{}\" />\n<ds-model3d src=\"{}\" />\n<ds-image src=\"{}\" />",
            video.display(),
            html.display(),
            svg.display(),
            cross_pad_glb.display(),
            secret.display(),
        ),
    );

    // Unauthenticated lease creation is rejected.
    let unauth = fixture.request_lease(&fixture.owner, &video, None).await;
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Active HTML and SVG are explicitly refused even when referenced.
    for active in [&html, &svg] {
        let resp = fixture
            .request_lease(&fixture.owner, active, Some("Bearer media-test-token"))
            .await;
        assert_eq!(
            resp.status(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "{}",
            active.display()
        );
    }

    // Unreferenced and secret-named passive files are refused.
    for denied_path in [&unreferenced, &secret] {
        let resp = fixture
            .request_lease(&fixture.owner, denied_path, Some("Bearer media-test-token"))
            .await;
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "{}",
            denied_path.display()
        );
    }

    // Cross-tab AgentPad passive .glb is allowed when referenced.
    let glb_lease = fixture
        .request_lease(
            &fixture.owner,
            &cross_pad_glb,
            Some("Bearer media-test-token"),
        )
        .await;
    assert_eq!(glb_lease.status(), StatusCode::OK);
    let glb_body: serde_json::Value =
        serde_json::from_slice(&to_bytes(glb_lease.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(glb_body["mime"], "model/gltf-binary");
    assert_eq!(glb_body["bytes"], 8);

    // Host directory video leases cleanly and streams 200/206/416/HEAD without Bearer auth.
    let leased = fixture
        .request_lease(&fixture.owner, &video, Some("Bearer media-test-token"))
        .await;
    assert_eq!(leased.status(), StatusCode::OK);
    let leased_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(leased.into_body(), 4096).await.unwrap()).unwrap();
    let lease_token = leased_json["lease"].as_str().unwrap().to_owned();
    let lease_url = leased_json["url"].as_str().unwrap().to_owned();
    assert!(valid_lease_token(&lease_token));
    assert_eq!(
        lease_url,
        format!("/api/tabs/{}/media/{lease_token}", fixture.owner)
    );
    assert_eq!(leased_json["mime"], "video/mp4");
    assert_eq!(leased_json["bytes"], 1024);

    // Full GET without Bearer token.
    let full = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(&lease_url)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(full.status(), StatusCode::OK);
    assert_eq!(full.headers()["content-type"], "video/mp4");
    assert_eq!(full.headers()["content-length"], "1024");
    assert_eq!(full.headers()["accept-ranges"], "bytes");
    assert_eq!(full.headers()["cache-control"], "no-store");
    assert_eq!(full.headers()["x-content-type-options"], "nosniff");
    let full_bytes = to_bytes(full.into_body(), 4096).await.unwrap();
    assert_eq!(&full_bytes[..], &payload[..]);

    // Partial 206 GET.
    let partial = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(&lease_url)
                .header("range", "bytes=100-149")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.headers()["content-range"], "bytes 100-149/1024");
    assert_eq!(partial.headers()["content-length"], "50");
    let partial_bytes = to_bytes(partial.into_body(), 4096).await.unwrap();
    assert_eq!(&partial_bytes[..], &payload[100..=149]);

    // HEAD returns exact Content-Length with empty body.
    let head = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("HEAD")
                .uri(&lease_url)
                .header("range", "bytes=0-19")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(head.headers()["content-length"], "20");
    assert!(to_bytes(head.into_body(), 64).await.unwrap().is_empty());

    // Out-of-bounds Range returns 416.
    let oob = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(&lease_url)
                .header("range", "bytes=5000-")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(oob.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(oob.headers()["content-range"], "bytes */1024");
    assert_eq!(oob.headers()["cache-control"], "no-store");
    assert_eq!(oob.headers()["x-content-type-options"], "nosniff");

    // Wrong tab cannot redeem another tab's lease.
    let wrong_tab = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/tabs/{}/media/{lease_token}", fixture.sibling))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_tab.status(), StatusCode::NOT_FOUND);

    // Closing the tab invalidates its leases.
    fixture
        .state
        .svc
        .mux
        .write()
        .close_tab(&fixture.owner)
        .unwrap();
    let closed = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(&lease_url)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(closed.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn tab_media_streams_release_file_handles() {
    let fixture = MediaFixture::new();
    let directory = fixture.root.join("clip");
    let video = directory.join("preview.mp4");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(&video, vec![7u8; 3 * 65536]).unwrap();
    fixture.reference_tag(
        &fixture.owner,
        format!("<ds-video src=\"{}\" />", video.display()),
    );
    let leased = fixture
        .request_lease(&fixture.owner, &video, Some("Bearer media-test-token"))
        .await;
    assert_eq!(leased.status(), StatusCode::OK);
    let leased: serde_json::Value =
        serde_json::from_slice(&to_bytes(leased.into_body(), 4096).await.unwrap()).unwrap();
    let ranged = |range: &str| {
        fixture.app.clone().oneshot(
            Request::builder()
                .uri(leased["url"].as_str().unwrap())
                .header("range", range)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
    };

    let complete = ranged("bytes=0-99").await.unwrap();
    assert_eq!(
        to_bytes(complete.into_body(), 4096).await.unwrap().len(),
        100
    );
    // A paused player keeps a partly read response alive.
    let mut stalled = ranged("bytes=0-")
        .await
        .unwrap()
        .into_body()
        .into_data_stream();
    use futures_util::StreamExt;
    assert_eq!(stalled.next().await.unwrap().unwrap().len(), 65536);

    std::fs::remove_file(&video).unwrap();
    std::fs::remove_dir(&directory).unwrap();
    assert!(stalled.next().await.unwrap().is_err());
}

#[tokio::test]
async fn several_large_own_pad_pairs_lease_together_before_the_chat_names_them() {
    let fixture = MediaFixture::new();
    let write = |path: std::path::PathBuf, bytes: u64| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, png_bytes()).unwrap();
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(bytes).unwrap();
        path
    };
    std::fs::create_dir_all(fixture.pad(&fixture.owner)).unwrap();
    let pad = codeterm_service_core::service::local_preview::html_preview::preview_test_root(
        &fixture.pad(&fixture.owner),
    );
    let images: Vec<_> = (0..8u64)
        .map(|n| {
            write(
                pad.join(format!("shots/{n}.png")),
                (2 + 5 * n) * 1024 * 1024,
            )
        })
        .collect();
    let auth = Some("Bearer media-test-token");
    let responses = futures_util::future::join_all(
        images
            .iter()
            .map(|path| fixture.request_lease(&fixture.owner, path, auth)),
    )
    .await;
    for (response, path) in responses.into_iter().zip(&images) {
        assert_eq!(response.status(), StatusCode::OK, "{}", path.display());
    }

    // The owning chat also refuses another agent's pad and secret names, with a reason.
    for (path, code) in [
        (
            write(fixture.pad(&fixture.sibling).join("shots/a.png"), 1024),
            "preview_unshared",
        ),
        (write(pad.join(".git/shot.png"), 1024), "preview_unshared"),
        (pad.join("shots/gone.png"), "preview_missing"),
    ] {
        let response = fixture.request_lease(&fixture.owner, &path, auth).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["error"]["code"], code, "{}", path.display());
    }
}

#[tokio::test]
async fn a_hundred_and_twenty_pictures_lease_at_once_and_every_address_stays_valid() {
    let fixture = MediaFixture::new();
    std::fs::create_dir_all(fixture.pad(&fixture.owner)).unwrap();
    let pad = codeterm_service_core::service::local_preview::html_preview::preview_test_root(
        &fixture.pad(&fixture.owner),
    );
    let images: Vec<_> = (0..120).map(|n| pad.join(format!("{n}.png"))).collect();
    for path in &images {
        std::fs::write(path, png_bytes()).unwrap();
    }
    let auth = Some("Bearer media-test-token");
    let leases = futures_util::future::join_all(
        images
            .iter()
            .map(|path| fixture.request_lease(&fixture.owner, path, auth)),
    )
    .await;
    let mut urls = Vec::new();
    for lease in leases {
        assert_eq!(lease.status(), StatusCode::OK);
        let lease: serde_json::Value =
            serde_json::from_slice(&to_bytes(lease.into_body(), 4096).await.unwrap()).unwrap();
        urls.push(lease["url"].as_str().unwrap().to_owned());
    }
    for url in urls {
        let request = Request::builder()
            .uri(url)
            .body(axum::body::Body::empty())
            .unwrap();
        let picture = fixture.app.clone().oneshot(request).await.unwrap();
        assert_eq!(picture.status(), StatusCode::OK);
    }
}

#[tokio::test]
async fn leases_still_have_a_request_limit() {
    let admission = Admission::default().with_limit(2);
    for _ in 0..2 {
        drop(admission.enter().await.unwrap());
    }
    assert!(admission.enter().await.unwrap_err() > Duration::from_secs(1));
}

#[tokio::test]
async fn phone_media_lease_is_invalidated_immediately_when_phone_is_revoked() {
    let fixture = MediaFixture::new();
    fixture.state.config.lock().mesh.enabled = true;
    {
        let mut mesh = fixture.state.mesh.lock();
        let mut account = mesh.account_state().clone();
        account.presence =
            codeterm_service_core::mesh::account_mesh::AccountPresence::NeverSignedIn;
        mesh.apply_account_state(account);
    }
    let photo = fixture.root.join("chat/photo.png");
    std::fs::create_dir_all(photo.parent().unwrap()).unwrap();
    std::fs::write(&photo, png_bytes()).unwrap();
    fixture.reference_tag(
        &fixture.owner,
        format!("<ds-image src=\"{}\" />", photo.display()),
    );

    let created = fixture.state.svc.phone_pairing.create_code();
    let exchanged = fixture
        .state
        .svc
        .phone_pairing
        .exchange_code(
            "100.64.0.42".parse().unwrap(),
            &created.code,
            Some("iPhone 16"),
        )
        .unwrap();

    let mut lease_req = Request::builder()
        .method("POST")
        .uri(format!("/api/tabs/{}/media/lease", fixture.owner))
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {}", exchanged.token))
        .body(axum::body::Body::from(
            serde_json::json!({ "path": photo }).to_string(),
        ))
        .unwrap();
    lease_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(
            "100.64.0.42:55555".parse::<std::net::SocketAddr>().unwrap(),
        ));
    lease_req
        .extensions_mut()
        .insert(codeterm_neighbors_service::service::account_mesh::tailnet::TailnetListener);
    let leased = fixture.app.clone().oneshot(lease_req).await.unwrap();
    assert_eq!(leased.status(), StatusCode::OK);
    let leased_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(leased.into_body(), 4096).await.unwrap()).unwrap();
    let lease_url = leased_json["url"].as_str().unwrap().to_owned();

    // Valid before revocation (both capability URL and Bearer-authenticated).
    let ok = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(&lease_url)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::OK);

    // Revoking the phone immediately invalidates the lease even without Bearer auth.
    assert!(fixture
        .state
        .svc
        .phone_pairing
        .revoke_phone(&exchanged.phone_id)
        .unwrap());
    let revoked = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(&lease_url)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoked.status(), StatusCode::NOT_FOUND);
}
