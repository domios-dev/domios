use std::net::SocketAddr;
use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode},
    routing::get,
    Router,
};
use parking_lot::Mutex;
use tower::ServiceExt;

use super::*;

const TOOLING_HOST: &str = "127.0.0.1:4100";

fn tooling_gate() -> Arc<origin::SiteGate> {
    Arc::new(origin::SiteGate {
        binding: origin::ListenerBinding::Shared,
        port: 4100,
    })
}

#[tokio::test]
async fn proxy_managed_backend_strips_credentials_service_worker_scope_and_cors_grants() {
    let upstream_router = Router::new().route(
        "/api/ping",
        get(|| async {
            let mut headers = HeaderMap::new();
            headers.append(
                header::SET_COOKIE,
                HeaderValue::from_static("sid=secret; Path=/"),
            );
            headers.insert(
                HeaderName::from_static("service-worker-allowed"),
                HeaderValue::from_static("/"),
            );
            headers.insert(
                HeaderName::from_static("x-app-custom"),
                HeaderValue::from_static("kept"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                HeaderValue::from_static("*"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
                HeaderValue::from_static("true"),
            );
            (StatusCode::OK, headers, "ok")
        }),
    );

    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind upstream");
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, upstream_router)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });

    let response = proxy_managed_backend(
        port,
        Some("api/ping"),
        None,
        Method::GET,
        HeaderMap::new(),
        Body::empty(),
        false,
    )
    .await;
    let _ = tx.send(());

    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response.headers().get(header::SET_COOKIE).is_none(),
        "Set-Cookie must be stripped from backend proxy responses"
    );
    assert!(
        response.headers().get("service-worker-allowed").is_none(),
        "Service-Worker-Allowed must be stripped from backend proxy responses"
    );
    for cors in [
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
    ] {
        assert!(
            response.headers().get(&cors).is_none(),
            "{cors} would let another site read this app's backend"
        );
    }
    assert_eq!(
        response
            .headers()
            .get("x-app-custom")
            .and_then(|v| v.to_str().ok()),
        Some("kept")
    );
}

#[tokio::test]
async fn crashed_backend_returns_502_on_mount_and_backend_mode_with_error_detail() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("index.html"), "<h1>Static UI</h1>").unwrap();
    let root = tmp.path().to_path_buf();

    let lookup: AppTargetLookup = Arc::new(move |app_id: &str| match app_id {
        "dir-app" => Some(AppServerTarget::Dir {
            root: root.clone(),
            entry: "index.html".into(),
            core_backend: None,
            scope: AppScope::General,
            backend: Some(BackendProxyTarget::Unavailable {
                mount: "/api".into(),
                error: Some("Fatal: database exploded".into()),
            }),
        }),
        "backend-app" => Some(AppServerTarget::Backend {
            backend: BackendProxyTarget::Unavailable {
                mount: "/api".into(),
                error: Some("Fatal: backend crashed".into()),
            },
        }),
        _ => None,
    });

    let app = build_router(AppServerState {
        lookup,
        mesh: Arc::new(Mutex::new(None)),
        svc: std::sync::Weak::new(),
        gate: tooling_gate(),
    });

    // Dir app: mount route returns 502 with stderr detail instead of 404.
    let api_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .header(header::HOST, TOOLING_HOST)
                .uri("/apps/dir-app/api/ping")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(api_resp.status(), StatusCode::BAD_GATEWAY);
    let api_body = to_bytes(api_resp.into_body(), 64 * 1024).await.unwrap();
    let api_text = String::from_utf8_lossy(&api_body);
    assert!(
        api_text.contains("Fatal: database exploded"),
        "expected stderr detail in 502 body, got: {api_text}"
    );

    // Dir app: static assets outside mount continue serving cleanly.
    let static_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .header(header::HOST, TOOLING_HOST)
                .uri("/apps/dir-app/index.html")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(static_resp.status(), StatusCode::OK);
    // Only Domios (and the app itself) may frame an app; no instance origins without a service.
    assert_eq!(
        static_resp.headers()[header::CONTENT_SECURITY_POLICY],
        "frame-ancestors 'self'"
    );

    // Pure Backend mode: entry and subpaths return 502 with stderr detail instead of 404.
    let entry_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .header(header::HOST, TOOLING_HOST)
                .uri("/apps/backend-app/")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(entry_resp.status(), StatusCode::BAD_GATEWAY);
    let entry_body = to_bytes(entry_resp.into_body(), 64 * 1024).await.unwrap();
    assert!(String::from_utf8_lossy(&entry_body).contains("Fatal: backend crashed"));

    let sub_resp = app
        .oneshot(
            Request::builder()
                .header(header::HOST, TOOLING_HOST)
                .uri("/apps/backend-app/dashboard")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sub_resp.status(), StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn core_backend_mount_reports_unavailable_without_hiding_static_routes() {
    let lookup: AppTargetLookup = Arc::new(|_| {
        Some(AppServerTarget::Core {
            slug: "uninstalled-fixture".into(),
            entry: "index.html".into(),
            scope: AppScope::General,
            backend: Some(BackendProxyTarget::Unavailable {
                mount: "/api".into(),
                error: Some("not started".into()),
            }),
        })
    });
    let app = build_router(AppServerState {
        lookup,
        mesh: Arc::new(Mutex::new(None)),
        svc: std::sync::Weak::new(),
        gate: tooling_gate(),
    });
    let api = app
        .clone()
        .oneshot(
            Request::builder()
                .header(header::HOST, TOOLING_HOST)
                .uri("/apps/test/api/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(api.status(), StatusCode::BAD_GATEWAY);
    let asset = app
        .oneshot(
            Request::builder()
                .header(header::HOST, TOOLING_HOST)
                .uri("/apps/test/assets/main.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn proxy_managed_backend_streams_uploads_above_16_mib_with_content_length() {
    use futures_util::StreamExt;

    const CHUNK_SIZE: usize = 64 * 1024;
    const CHUNK_COUNT: usize = 320; // 20 MiB (> 16 MiB)
    const TOTAL_BYTES: u64 = (CHUNK_SIZE * CHUNK_COUNT) as u64;

    let mock = Router::new()
        .route(
            "/api/upload",
            axum::routing::post(|headers: HeaderMap, body: Body| async move {
                let forwarded_len = headers
                    .get(header::CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let mut stream = body.into_data_stream();
                let mut total: u64 = 0;
                while let Some(chunk) = stream.next().await {
                    let bytes = chunk.expect("streamed upload chunk");
                    total += bytes.len() as u64;
                }
                axum::Json(serde_json::json!({
                    "total": total,
                    "content_length": forwarded_len,
                }))
            }),
        )
        .layer(axum::extract::DefaultBodyLimit::disable());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, mock).await;
    });

    let stream = async_stream::stream! {
        let chunk = Bytes::from(vec![b'U'; CHUNK_SIZE]);
        for _ in 0..CHUNK_COUNT {
            yield Ok::<Bytes, std::io::Error>(chunk.clone());
        }
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&TOTAL_BYTES.to_string()).unwrap(),
    );
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );

    let resp = proxy_managed_backend(
        port,
        Some("api/upload"),
        None,
        Method::POST,
        headers,
        Body::from_stream(stream),
        false,
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["total"].as_u64(), Some(TOTAL_BYTES));
    assert_eq!(
        json["content_length"].as_str(),
        Some(TOTAL_BYTES.to_string().as_str())
    );

    server.abort();
}
