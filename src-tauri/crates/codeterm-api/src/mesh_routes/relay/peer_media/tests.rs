use super::*;
use axum::{body::to_bytes, http::Request, routing::get, Router};
use codeterm_service_core::{
    mesh::types::{AccessLevel, PairedPeer, PeerAddress, RELAY_PROTOCOL_VERSION},
    multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
};
use std::sync::Arc;
use tokio::{net::TcpListener, sync::oneshot};
use tower::ServiceExt;

#[test]
fn relay_media_bearer_exemption_matches_only_exact_get_head_lease_urls() {
    let lease = "b".repeat(64);
    let path = format!("/api/mesh/relay-media/peer-1/tab-1/{lease}");
    for method in [Method::GET, Method::HEAD] {
        assert!(crate::auth::is_custom_auth(&method, &path));
    }
    for method in [Method::POST, Method::DELETE, Method::PUT] {
        assert!(!crate::auth::is_custom_auth(&method, &path));
    }
    for bad in [
        "/api/mesh/relay-media/peer-1/tab-1/short".to_string(),
        format!("{path}/extra"),
        format!("/api/mesh/relay-media/../tab-1/{lease}"),
        format!("/api/mesh/relay-media/peer-1/../{lease}"),
    ] {
        assert!(!crate::auth::is_custom_auth(&Method::GET, &bad), "{bad}");
    }
}

#[tokio::test]
async fn mesh_relay_media_forwards_range_headers_streams_200_206_416_head_and_blocks_active_types()
{
    let payload: Arc<Vec<u8>> = Arc::new((0..100).map(|i| i as u8).collect());
    let observed = Arc::new(parking_lot::Mutex::new(
        Vec::<(String, Option<String>)>::new(),
    ));
    let active_lease = "c".repeat(64);
    let media_lease = "d".repeat(64);

    let upstream_payload = payload.clone();
    let upstream_observed = observed.clone();
    let upstream_active = active_lease.clone();
    let upstream_router = Router::new().route(
        "/api/tabs/{tab}/media/{lease}",
        get(
            move |AxumPath((_tab, lease)): AxumPath<(String, String)>,
                  method: Method,
                  headers: HeaderMap| {
                let payload = upstream_payload.clone();
                let observed = upstream_observed.clone();
                let active_lease = upstream_active.clone();
                async move {
                    let range = headers
                        .get(header::RANGE)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    observed.lock().push((method.to_string(), range.clone()));
                    if lease == active_lease {
                        let mut resp = Response::new(Body::from("<svg/>"));
                        resp.headers_mut().insert(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("image/svg+xml"),
                        );
                        return resp;
                    }
                    match range.as_deref() {
                        None => {
                            let body = if method == Method::HEAD {
                                Body::empty()
                            } else {
                                Body::from(payload.as_ref().clone())
                            };
                            let mut resp = Response::new(body);
                            let h = resp.headers_mut();
                            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/mpeg"));
                            h.insert(header::CONTENT_LENGTH, HeaderValue::from_static("100"));
                            h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                            resp
                        }
                        Some("bytes=10-29") => {
                            let body = if method == Method::HEAD {
                                Body::empty()
                            } else {
                                Body::from(payload[10..=29].to_vec())
                            };
                            let mut resp = Response::new(body);
                            *resp.status_mut() = StatusCode::PARTIAL_CONTENT;
                            let h = resp.headers_mut();
                            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/mpeg"));
                            h.insert(header::CONTENT_LENGTH, HeaderValue::from_static("20"));
                            h.insert(
                                header::CONTENT_RANGE,
                                HeaderValue::from_static("bytes 10-29/100"),
                            );
                            h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                            resp
                        }
                        _ => {
                            let mut resp = Response::new(Body::empty());
                            *resp.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
                            resp.headers_mut().insert(
                                header::CONTENT_RANGE,
                                HeaderValue::from_static("bytes */100"),
                            );
                            resp
                        }
                    }
                }
            },
        ),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (shutdown, stop) = oneshot::channel();
    let server = tokio::spawn(async move {
        axum::serve(listener, upstream_router)
            .with_graceful_shutdown(async {
                let _ = stop.await;
            })
            .await
            .unwrap();
    });

    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().mesh.enabled = true;
    {
        let (_private, public) = codeterm_service_core::mesh::crown::generate_peer_keypair();
        state.mesh.lock().insert_account_peer_for_test(PairedPeer {
            instance_id: "peer-media".into(),
            instance_name: "Peer Media".into(),
            addresses: vec![PeerAddress {
                ip: "127.0.0.1".into(),
                is_tailscale: false,
            }],
            api_port: addr.port(),
            public_key: public,
            paired_at: "now".into(),
            last_seen: None,
            online: true,
            is_primary: false,
            access_level: AccessLevel::Full,
            domios_version: None,
            domios_build: None,
            web_ui: None,
            relay_protocol_version: RELAY_PROTOCOL_VERSION,
            consecutive_misses: 0,
            last_active_ms: None,
        });
    }
    let app = crate::routes::create_router(state);

    // Full 200 GET without Bearer token.
    let full = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/mesh/relay-media/peer-media/tab-1/{media_lease}"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(full.status(), StatusCode::OK);
    assert_eq!(full.headers()[header::CONTENT_TYPE], "audio/mpeg");
    assert_eq!(full.headers()[header::CONTENT_LENGTH], "100");
    assert_eq!(full.headers()[header::ACCEPT_RANGES], "bytes");
    assert_eq!(full.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(full.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(
        &to_bytes(full.into_body(), 1024).await.unwrap()[..],
        &payload[..]
    );

    // Partial 206 GET forwarding Range header.
    let partial = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/mesh/relay-media/peer-media/tab-1/{media_lease}"
                ))
                .header(header::RANGE, "bytes=10-29")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.headers()[header::CONTENT_TYPE], "audio/mpeg");
    assert_eq!(partial.headers()[header::CONTENT_LENGTH], "20");
    assert_eq!(partial.headers()[header::CONTENT_RANGE], "bytes 10-29/100");
    assert_eq!(partial.headers()[header::ACCEPT_RANGES], "bytes");
    assert_eq!(partial.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(partial.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(
        &to_bytes(partial.into_body(), 1024).await.unwrap()[..],
        &payload[10..=29]
    );

    // HEAD forwarding Range header with empty body.
    let head = app
        .clone()
        .oneshot(
            Request::builder()
                .method("HEAD")
                .uri(format!(
                    "/api/mesh/relay-media/peer-media/tab-1/{media_lease}"
                ))
                .header(header::RANGE, "bytes=10-29")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(head.headers()[header::CONTENT_LENGTH], "20");
    assert_eq!(head.headers()[header::CONTENT_RANGE], "bytes 10-29/100");
    assert!(to_bytes(head.into_body(), 64).await.unwrap().is_empty());

    // 416 Range Not Satisfiable forwarding Content-Range.
    let oob = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/mesh/relay-media/peer-media/tab-1/{media_lease}"
                ))
                .header(header::RANGE, "bytes=9999-")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(oob.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(oob.headers()[header::CONTENT_RANGE], "bytes */100");
    assert_eq!(oob.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(oob.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");

    // Upstream attempting to smuggle active image/svg+xml is blocked with 502.
    let smuggled = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/mesh/relay-media/peer-media/tab-1/{active_lease}"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(smuggled.status(), StatusCode::BAD_GATEWAY);

    assert_eq!(
        observed.lock().as_slice(),
        &[
            ("GET".into(), None),
            ("GET".into(), Some("bytes=10-29".into())),
            ("HEAD".into(), Some("bytes=10-29".into())),
            ("GET".into(), Some("bytes=9999-".into())),
            ("GET".into(), None),
        ]
    );

    let _ = shutdown.send(());
    server.await.unwrap();
}
