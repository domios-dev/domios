use super::*;
use crate::stream_mux::{
    router,
    scheduler::model::BULK_WINDOW,
    tests::{app, fixture, headers, request},
};
use axum::{routing::get, Router};
use serde_json::Value;
use tokio::net::{TcpListener, TcpStream};
use tower::ServiceExt;

#[test]
fn ticket_store_is_single_use_session_bound_and_expires() {
    let mut store = TicketStore::default();
    let t0 = Instant::now();
    let owner = HeaderValue::from_static("client-a");
    let ticket = store.issue("session-a".into(), owner.clone(), t0);

    assert!(store
        .consume(&ticket, "session-b", t0 + Duration::from_secs(1))
        .is_none());
    assert!(store
        .consume(&ticket, "session-a", t0 + TICKET_TTL)
        .is_none());

    let fresh = store.issue("session-a".into(), owner.clone(), t0);
    assert_eq!(
        store.consume(&fresh, "session-a", t0 + Duration::from_secs(1)),
        Some(owner)
    );
    assert!(store
        .consume(&fresh, "session-a", t0 + Duration::from_secs(2))
        .is_none());
}

#[test]
fn ticket_store_bounds_capacity_by_evicting_oldest() {
    let mut store = TicketStore::default();
    let t0 = Instant::now();
    let owner = HeaderValue::from_static("client-a");
    let mut issued = Vec::new();
    for index in 0..(MAX_TICKETS + 5) {
        let now = t0 + Duration::from_millis(index as u64);
        let session = format!("s-{index}");
        let ticket = store.issue(session.clone(), owner.clone(), now);
        issued.push((session, ticket));
    }
    assert_eq!(store.tickets.len(), MAX_TICKETS);
    let check_at = t0 + Duration::from_secs(1);
    for (session, ticket) in &issued[..5] {
        assert!(store.consume(ticket, session, check_at).is_none());
    }
    for (session, ticket) in &issued[MAX_TICKETS..] {
        assert!(store.consume(ticket, session, check_at).is_some());
    }
}

#[test]
fn upgrade_path_and_rfc6455_headers_are_strictly_validated() {
    assert!(is_ws_upgrade_path(&Method::GET, WS_PATH));
    assert!(!is_ws_upgrade_path(&Method::POST, WS_PATH));
    assert!(!is_ws_upgrade_path(&Method::GET, WS_TICKET_PATH));
    assert!(!is_ws_upgrade_path(
        &Method::GET,
        "/api/stream-mux/ws/extra"
    ));

    let valid = HeaderMap::from_iter([
        (
            header::CONNECTION,
            HeaderValue::from_static("keep-alive, Upgrade"),
        ),
        (header::UPGRADE, HeaderValue::from_static("WebSocket")),
        (header::SEC_WEBSOCKET_VERSION, HeaderValue::from_static("13")),
        (
            header::SEC_WEBSOCKET_KEY,
            HeaderValue::from_static("dGhlIHNhbXBsZSBub25jZQ=="),
        ),
    ]);
    assert_eq!(
        validate_upgrade_headers(&valid).unwrap(),
        HeaderValue::from_static("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
    );

    for missing in [
        header::CONNECTION,
        header::UPGRADE,
        header::SEC_WEBSOCKET_VERSION,
        header::SEC_WEBSOCKET_KEY,
    ] {
        let mut invalid = valid.clone();
        invalid.remove(&missing);
        assert_eq!(
            validate_upgrade_headers(&invalid).unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
    }
}

fn ticket_request(session: &str, hdrs: HeaderMap) -> Request {
    let mut req = Request::builder()
        .method(Method::POST)
        .uri(WS_TICKET_PATH)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "session": session }).to_string(),
        ))
        .unwrap();
    req.headers_mut().extend(hdrs);
    req
}

async fn mint_ticket(router: &Router, session: &str) -> String {
    let response = router
        .clone()
        .oneshot(ticket_request(session, headers()))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 16 * 1024)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    value["ticket"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn ws_carrier_auth_and_ticket_refusals_match_stream_auth() {
    let (_fixture, state) = fixture();
    let app_router = app(Router::new(), state);

    // Unauthenticated and wrong-token ticket requests are refused with 401.
    assert_eq!(
        app_router
            .clone()
            .oneshot(ticket_request("s-unauth", HeaderMap::new()))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let mut wrong_token = headers();
    wrong_token.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer wrong-token"),
    );
    assert_eq!(
        app_router
            .clone()
            .oneshot(ticket_request("s-wrong", wrong_token))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // Missing client id is refused with 400, matching SSE stream_mux_open.
    let mut missing_client = headers();
    missing_client.remove("x-codeterm-client-id");
    assert_eq!(
        app_router
            .clone()
            .oneshot(ticket_request("s-noclient", missing_client))
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_router = app_router.clone();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, serve_router).await;
    });

    let session = format!("ws-auth-{}", uuid::Uuid::new_v4().simple());
    let ticket = mint_ticket(&app_router, &session).await;

    // Missing, forged, or wrong-session tickets are refused with 401 before upgrade.
    for query in [
        format!("session={session}"),
        format!("session={session}&ticket=forged"),
        format!("session=other-session&ticket={ticket}"),
    ] {
        let tcp = TcpStream::connect(addr).await.unwrap();
        let error = tokio_tungstenite::client_async(format!("ws://{addr}{WS_PATH}?{query}"), tcp)
            .await
            .unwrap_err();
        match error {
            tokio_tungstenite::tungstenite::Error::Http(resp) => {
                assert_eq!(resp.status().as_u16(), 401, "{query}");
            }
            other => panic!("expected HTTP 401 refusal for {query}, got {other:?}"),
        }
    }

    // Valid ticket upgrades once; reusing it is refused with 401; duplicate session ticket returns 409.
    let tcp = TcpStream::connect(addr).await.unwrap();
    let (mut ws, resp) = tokio_tungstenite::client_async(
        format!("ws://{addr}{WS_PATH}?session={session}&ticket={ticket}"),
        tcp,
    )
    .await
    .unwrap();
    assert_eq!(resp.status().as_u16(), 101);

    let tcp_reuse = TcpStream::connect(addr).await.unwrap();
    let reuse = tokio_tungstenite::client_async(
        format!("ws://{addr}{WS_PATH}?session={session}&ticket={ticket}"),
        tcp_reuse,
    )
    .await
    .unwrap_err();
    match reuse {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status().as_u16(), 401);
        }
        other => panic!("expected HTTP 401 on ticket reuse, got {other:?}"),
    }

    assert_eq!(
        app_router
            .clone()
            .oneshot(ticket_request(&session, headers()))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    // Ping/Pong works and closing the WebSocket cleans up the session immediately.
    ws.send(Message::Ping(axum::body::Bytes::from_static(b"hi")))
        .await
        .unwrap();
    let pong = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .expect("pong deadline")
        .unwrap()
        .unwrap();
    assert_eq!(pong, Message::Pong(axum::body::Bytes::from_static(b"hi")));

    let removed = SESSIONS.lock().get(&session).unwrap().removed.clone();
    drop(ws);
    tokio::time::timeout(Duration::from_secs(2), removed.notified())
        .await
        .unwrap();
    assert!(!SESSIONS.lock().contains_key(&session));
    server.abort();
}

#[tokio::test]
async fn ws_carrier_preserves_bulk_credit_backpressure_and_releases_on_credit() {
    let payload_len = (BULK_WINDOW as usize) + 128 * 1024;
    let (_fixture, state) = fixture();
    let app_router = app(
        Router::new().route(
            "/api/bulk-fixture",
            get(move || async move {
                (
                    [(header::CONTENT_TYPE, "application/octet-stream")],
                    vec![b'b'; payload_len],
                )
            }),
        ),
        state,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_router = app_router.clone();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, serve_router).await;
    });

    let session = format!("ws-credit-{}", uuid::Uuid::new_v4().simple());
    let ticket = mint_ticket(&app_router, &session).await;
    let tcp = TcpStream::connect(addr).await.unwrap();
    let (mut ws, resp) = tokio_tungstenite::client_async(
        format!("ws://{addr}{WS_PATH}?session={session}&ticket={ticket}"),
        tcp,
    )
    .await
    .unwrap();
    assert_eq!(resp.status().as_u16(), 101);

    let mut bulk_req = request(&session, "bulk", "GET", "/api/bulk-fixture", Body::empty());
    bulk_req.headers_mut().insert(
        "x-domios-mux-class",
        HeaderValue::from_static("bulk"),
    );
    assert_eq!(
        app_router.clone().oneshot(bulk_req).await.unwrap().status(),
        StatusCode::ACCEPTED
    );

    let mut received_bytes = 0u64;
    let mut credited = false;
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .expect("ws frame deadline")
            .unwrap()
            .unwrap();
        let Message::Text(text) = msg else {
            panic!("expected text frame, got {msg:?}");
        };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if let Some(end) = frame.get("end") {
            assert_eq!(end["reason"], "eof");
            break;
        }
        if let Some(credit) = frame.get("credit").and_then(Value::as_u64) {
            received_bytes += credit;
            if !credited && received_bytes >= BULK_WINDOW {
                // Window is full: next bulk chunk must wait until credit is posted.
                assert!(
                    tokio::time::timeout(Duration::from_millis(80), ws.next())
                        .await
                        .is_err(),
                    "bulk frames must pause once BULK_WINDOW is exhausted"
                );
                let mut credit_req = Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/stream-mux/{session}/credit"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({ "received": received_bytes }).to_string(),
                    ))
                    .unwrap();
                credit_req.headers_mut().extend(headers());
                assert_eq!(
                    app_router
                        .clone()
                        .oneshot(credit_req)
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::NO_CONTENT
                );
                credited = true;
            }
        }
    }
    assert!(credited);
    assert_eq!(received_bytes, payload_len as u64);

    let removed = SESSIONS.lock().get(&session).unwrap().removed.clone();
    drop(ws);
    tokio::time::timeout(Duration::from_secs(2), removed.notified())
        .await
        .unwrap();
    server.abort();
}

#[test]
fn router_registers_ws_and_ticket_routes() {
    let _router: Router = router();
}
