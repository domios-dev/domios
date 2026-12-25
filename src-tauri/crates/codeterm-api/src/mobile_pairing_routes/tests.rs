use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
};
use codeterm_neighbors_service::service::account_mesh::tailnet::TailnetListener;
use codeterm_service_core::{
    mesh::account_mesh::AccountPresence, multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
};
use std::net::SocketAddr;
use tower::ServiceExt;

use crate::routes::{create_router, AppState};

fn setup_state() -> (ServiceFixture, AppState, String) {
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let state = crate::test_support::app_state(&fixture);
    let owner_token = "owner-secret-token".to_string();
    {
        let mut cfg = state.config.lock();
        cfg.api.token = Some(owner_token.clone());
        cfg.mesh.enabled = true;
    }
    {
        let mut mesh = state.mesh.lock();
        mesh.tailscale_ip = Some("100.64.0.10".into());
        let mut account = mesh.account_state().clone();
        account.presence = AccountPresence::NeverSignedIn;
        mesh.apply_account_state(account);
    }
    (fixture, state, owner_token)
}

async fn response_json(response: axum::response::Response) -> serde_json::Value {
    let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn with_peer(mut req: Request<Body>, addr: &str, tailnet: bool) -> Request<Body> {
    req.extensions_mut()
        .insert(ConnectInfo(addr.parse::<SocketAddr>().unwrap()));
    if tailnet {
        req.extensions_mut().insert(TailnetListener);
    }
    req
}

#[tokio::test]
async fn create_exchange_use_and_revoke_phone_token() {
    let (_fixture, state, owner_token) = setup_state();
    let app = create_router(state.clone());

    let create_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/codes")
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
        "127.0.0.1:41000",
        false,
    );
    let create_res = app.clone().oneshot(create_req).await.unwrap();
    assert_eq!(create_res.status(), StatusCode::OK);
    let created = response_json(create_res).await;
    let code = created["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 22);

    let exchange_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({ "code": code, "device_name": "Samsung A53" }).to_string(),
            ))
            .unwrap(),
        "100.64.0.42:51234",
        true,
    );
    let exchange_res = app.clone().oneshot(exchange_req).await.unwrap();
    assert_eq!(exchange_res.status(), StatusCode::OK);
    let exchanged = response_json(exchange_res).await;
    let phone_token = exchanged["token"].as_str().unwrap().to_string();
    let phone_id = exchanged["phone_id"].as_str().unwrap().to_string();
    assert!(phone_token.starts_with("dph_"));

    let second_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({ "code": code, "device_name": "Samsung A53" }).to_string(),
            ))
            .unwrap(),
        "100.64.0.42:51235",
        true,
    );
    let second_res = app.clone().oneshot(second_req).await.unwrap();
    assert_eq!(second_res.status(), StatusCode::GONE);
    assert_eq!(response_json(second_res).await["code"], "pair_code_used");

    let api_req = with_peer(
        Request::builder()
            .method("GET")
            .uri("/api/mux/state")
            .header("authorization", format!("Bearer {phone_token}"))
            .body(Body::empty())
            .unwrap(),
        "100.64.0.42:51236",
        true,
    );
    assert_eq!(
        app.clone().oneshot(api_req).await.unwrap().status(),
        StatusCode::OK
    );

    let identify_req = with_peer(
        Request::builder()
            .method("GET")
            .uri("/api/identify")
            .header("authorization", format!("Bearer {phone_token}"))
            .body(Body::empty())
            .unwrap(),
        "100.64.0.42:51236",
        true,
    );
    assert_eq!(
        app.clone().oneshot(identify_req).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    let phone_mint_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/codes")
            .header("authorization", format!("Bearer {phone_token}"))
            .body(Body::empty())
            .unwrap(),
        "100.64.0.42:51237",
        true,
    );
    assert_eq!(
        app.clone().oneshot(phone_mint_req).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    let phone_web_token_req = with_peer(
        Request::builder()
            .method("GET")
            .uri("/api/network/web-token")
            .header("authorization", format!("Bearer {phone_token}"))
            .body(Body::empty())
            .unwrap(),
        "100.64.0.42:51238",
        true,
    );
    assert_eq!(
        app.clone()
            .oneshot(phone_web_token_req)
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    let list_req = with_peer(
        Request::builder()
            .method("GET")
            .uri("/api/mobile/phones")
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
        "127.0.0.1:41001",
        false,
    );
    let list_res = app.clone().oneshot(list_req).await.unwrap();
    assert_eq!(list_res.status(), StatusCode::OK);
    let listed = response_json(list_res).await;
    assert_eq!(listed["phones"].as_array().unwrap().len(), 1);
    assert_eq!(listed["phones"][0]["name"], "Samsung A53");

    let revoke_req = with_peer(
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/mobile/phones/{phone_id}"))
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
        "127.0.0.1:41002",
        false,
    );
    assert_eq!(
        app.clone().oneshot(revoke_req).await.unwrap().status(),
        StatusCode::OK
    );

    let after_revoke_req = with_peer(
        Request::builder()
            .method("GET")
            .uri("/api/mux/state")
            .header("authorization", format!("Bearer {phone_token}"))
            .body(Body::empty())
            .unwrap(),
        "100.64.0.42:51239",
        true,
    );
    assert_eq!(
        app.clone()
            .oneshot(after_revoke_req)
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn exchange_rejects_wrong_origin_plain_lan_and_plain_loopback_but_allows_https_proxy() {
    let (_fixture, state, owner_token) = setup_state();
    let app = create_router(state.clone());

    let create_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/codes")
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
        "127.0.0.1:41010",
        false,
    );
    let created = response_json(app.clone().oneshot(create_req).await.unwrap()).await;
    let code = created["code"].as_str().unwrap().to_string();

    let lan_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .header("x-forwarded-proto", "https")
            .header("x-forwarded-for", "100.64.0.50")
            .body(Body::from(serde_json::json!({ "code": code }).to_string()))
            .unwrap(),
        "192.168.1.20:51240",
        false,
    );
    let lan_res = app.clone().oneshot(lan_req).await.unwrap();
    assert_eq!(lan_res.status(), StatusCode::FORBIDDEN);
    assert_eq!(response_json(lan_res).await["code"], "pair_origin_refused");

    let plain_loopback_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .body(Body::from(serde_json::json!({ "code": code }).to_string()))
            .unwrap(),
        "127.0.0.1:51241",
        false,
    );
    let plain_res = app.clone().oneshot(plain_loopback_req).await.unwrap();
    assert_eq!(plain_res.status(), StatusCode::FORBIDDEN);

    let bad_origin_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .header("origin", "https://evil.example")
            .header("x-forwarded-proto", "https")
            .body(Body::from(serde_json::json!({ "code": code }).to_string()))
            .unwrap(),
        "127.0.0.1:51242",
        false,
    );
    let bad_origin_res = app.clone().oneshot(bad_origin_req).await.unwrap();
    assert_eq!(bad_origin_res.status(), StatusCode::FORBIDDEN);

    let https_proxy_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .header("x-forwarded-proto", "https")
            .header("x-forwarded-for", "100.64.0.55")
            .body(Body::from(
                serde_json::json!({ "code": code, "device_name": "iPhone 16" }).to_string(),
            ))
            .unwrap(),
        "127.0.0.1:51243",
        false,
    );
    let https_res = app.clone().oneshot(https_proxy_req).await.unwrap();
    assert_eq!(https_res.status(), StatusCode::OK);
}

#[tokio::test]
async fn cancel_code_ends_pairing_and_mesh_off_refuses_exchange() {
    let (_fixture, state, owner_token) = setup_state();
    let app = create_router(state.clone());

    let create_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/codes")
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
        "127.0.0.1:41020",
        false,
    );
    let created = response_json(app.clone().oneshot(create_req).await.unwrap()).await;
    let code_id = created["code_id"].as_str().unwrap().to_string();
    let code = created["code"].as_str().unwrap().to_string();

    let cancel_req = with_peer(
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/mobile/pair/codes/{code_id}"))
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
        "127.0.0.1:41021",
        false,
    );
    assert_eq!(
        app.clone().oneshot(cancel_req).await.unwrap().status(),
        StatusCode::OK
    );

    let exchange_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .body(Body::from(serde_json::json!({ "code": code }).to_string()))
            .unwrap(),
        "100.64.0.42:51250",
        true,
    );
    let exchange_res = app.clone().oneshot(exchange_req).await.unwrap();
    assert_eq!(exchange_res.status(), StatusCode::GONE);
    assert_eq!(
        response_json(exchange_res).await["code"],
        "pair_code_expired"
    );

    state.config.lock().mesh.enabled = false;
    let mesh_off_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .body(Body::from(serde_json::json!({ "code": code }).to_string()))
            .unwrap(),
        "100.64.0.42:51251",
        true,
    );
    let mesh_off_res = app.clone().oneshot(mesh_off_req).await.unwrap();
    assert_eq!(mesh_off_res.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response_json(mesh_off_res).await["code"], "mesh_disabled");
}

#[tokio::test]
async fn revocation_immediately_closes_open_phone_event_stream() {
    use futures_util::StreamExt;
    use std::time::Duration;

    let (_fixture, state, owner_token) = setup_state();
    let app = create_router(state.clone());

    let created = state.svc.phone_pairing.create_code();
    let exchanged = state
        .svc
        .phone_pairing
        .exchange_code(
            "100.64.0.42".parse().unwrap(),
            &created.code,
            Some("Samsung A53"),
        )
        .unwrap();

    let sse_req = with_peer(
        Request::builder()
            .method("GET")
            .uri("/api/events/stream")
            .header("authorization", format!("Bearer {}", exchanged.token))
            .body(Body::empty())
            .unwrap(),
        "100.64.0.42:51300",
        true,
    );
    let sse_res = app.clone().oneshot(sse_req).await.unwrap();
    assert_eq!(sse_res.status(), StatusCode::OK);
    let mut stream = sse_res.into_body().into_data_stream();

    // Publish one event so the phone stream is confirmed live before revocation.
    state
        .events
        .publish_generic("tabs-updated", serde_json::json!({ "ok": true }));
    let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .expect("initial SSE frame deadline")
        .expect("initial SSE frame present")
        .expect("initial SSE frame ok");
    assert!(!first.is_empty());

    let revoke_req = with_peer(
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/mobile/phones/{}", exchanged.phone_id))
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
        "127.0.0.1:41030",
        false,
    );
    assert_eq!(
        app.clone().oneshot(revoke_req).await.unwrap().status(),
        StatusCode::OK
    );

    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(chunk) = stream.next().await {
            assert!(chunk.is_ok());
        }
    })
    .await;
    assert!(
        closed.is_ok(),
        "revoking a phone must close its open SSE stream immediately"
    );
}

#[tokio::test]
async fn phone_pairing_events_are_not_delivered_to_other_paired_phones() {
    use futures_util::StreamExt;
    use std::time::Duration;

    let (_fixture, state, _owner_token) = setup_state();
    let app = create_router(state.clone());

    let code_a = state.svc.phone_pairing.create_code();
    let phone_a = state
        .svc
        .phone_pairing
        .exchange_code(
            "100.64.0.42".parse().unwrap(),
            &code_a.code,
            Some("Phone A"),
        )
        .unwrap();

    let sse_req = with_peer(
        Request::builder()
            .method("GET")
            .uri("/api/events/stream")
            .header("authorization", format!("Bearer {}", phone_a.token))
            .body(Body::empty())
            .unwrap(),
        "100.64.0.42:51301",
        true,
    );
    let sse_res = app.clone().oneshot(sse_req).await.unwrap();
    assert_eq!(sse_res.status(), StatusCode::OK);
    let mut stream = sse_res.into_body().into_data_stream();

    // Pair Phone B, emitting mobile-phone-paired + mobile-phones-changed on the event bus.
    let code_b = state.svc.phone_pairing.create_code();
    let exchange_b = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({ "code": code_b.code, "device_name": "Phone B" }).to_string(),
            ))
            .unwrap(),
        "100.64.0.43:51302",
        true,
    );
    assert_eq!(
        app.clone().oneshot(exchange_b).await.unwrap().status(),
        StatusCode::OK
    );

    // Emit both pairing events directly on the broadcaster too, followed by a marker event.
    state.events.publish_generic(
        codeterm_service_core::service::phone_pairing::PHONE_PAIRED_EVENT,
        serde_json::json!({ "phone_id": "b", "device_name": "Phone B" }),
    );
    state.events.publish_generic(
        codeterm_service_core::service::phone_pairing::PAIRED_PHONES_CHANGED_EVENT,
        serde_json::Value::Null,
    );
    state
        .events
        .publish_generic("phone-filter-marker", serde_json::json!({ "seen": true }));

    let mut received = String::new();
    let marker = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.unwrap();
            received.push_str(&String::from_utf8_lossy(&bytes));
            if received.contains("phone-filter-marker") {
                return true;
            }
        }
        false
    })
    .await
    .expect("marker event deadline");

    assert!(marker, "phone stream must receive non-pairing events");
    assert!(
        !received.contains(codeterm_service_core::service::phone_pairing::PHONE_PAIRED_EVENT),
        "other phones must not receive mobile-phone-paired: {received}"
    );
    assert!(
        !received
            .contains(codeterm_service_core::service::phone_pairing::PAIRED_PHONES_CHANGED_EVENT),
        "other phones must not receive mobile-phones-changed: {received}"
    );
}

#[tokio::test]
async fn x_forwarded_for_ignored_from_tailscale_peer_and_honored_from_loopback_https() {
    let (_fixture, state, _owner_token) = setup_state();
    let app = create_router(state.clone());

    let valid = state.svc.phone_pairing.create_code();

    // Non-loopback Tailscale peer spoofing a fresh X-Forwarded-For on every wrong attempt
    // must still trip the per-peer rate limit (X-Forwarded-For is ignored).
    for attempt in 0..10u8 {
        let req = with_peer(
            Request::builder()
                .method("POST")
                .uri("/api/mobile/pair/exchange")
                .header("content-type", "application/json")
                .header("x-forwarded-for", format!("100.64.10.{attempt}"))
                .body(Body::from(
                    serde_json::json!({ "code": format!("wrong-code-{attempt}") }).to_string(),
                ))
                .unwrap(),
            "100.64.0.77:51400",
            true,
        );
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    let throttled_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .header("x-forwarded-for", "100.64.10.99")
            .body(Body::from(
                serde_json::json!({ "code": "still-wrong" }).to_string(),
            ))
            .unwrap(),
        "100.64.0.77:51401",
        true,
    );
    let throttled_res = app.clone().oneshot(throttled_req).await.unwrap();
    assert_eq!(throttled_res.status(), StatusCode::TOO_MANY_REQUESTS);

    // Even while wrong attempts from 100.64.0.77 are rate-limited, a valid single-use code succeeds.
    let valid_req = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({ "code": valid.code, "device_name": "Pixel 9" }).to_string(),
            ))
            .unwrap(),
        "100.64.0.77:51402",
        true,
    );
    assert_eq!(
        app.clone().oneshot(valid_req).await.unwrap().status(),
        StatusCode::OK
    );

    // Loopback HTTPS proxy (Tailscale Serve): X-Forwarded-For separates per-client failure budgets.
    for attempt in 0..10u8 {
        let req = with_peer(
            Request::builder()
                .method("POST")
                .uri("/api/mobile/pair/exchange")
                .header("content-type", "application/json")
                .header("x-forwarded-proto", "https")
                .header("x-forwarded-for", "100.64.20.1")
                .body(Body::from(
                    serde_json::json!({ "code": format!("loop-wrong-{attempt}") }).to_string(),
                ))
                .unwrap(),
            "127.0.0.1:51410",
            false,
        );
        assert_eq!(
            app.clone().oneshot(req).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let blocked_same_xff = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .header("x-forwarded-proto", "https")
            .header("x-forwarded-for", "100.64.20.1")
            .body(Body::from(
                serde_json::json!({ "code": "loop-wrong-9" }).to_string(),
            ))
            .unwrap(),
        "127.0.0.1:51411",
        false,
    );
    assert_eq!(
        app.clone()
            .oneshot(blocked_same_xff)
            .await
            .unwrap()
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    let other_xff = with_peer(
        Request::builder()
            .method("POST")
            .uri("/api/mobile/pair/exchange")
            .header("content-type", "application/json")
            .header("x-forwarded-proto", "https")
            .header("x-forwarded-for", "100.64.20.2")
            .body(Body::from(
                serde_json::json!({ "code": "loop-other-wrong" }).to_string(),
            ))
            .unwrap(),
        "127.0.0.1:51412",
        false,
    );
    assert_eq!(
        app.clone().oneshot(other_xff).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}
