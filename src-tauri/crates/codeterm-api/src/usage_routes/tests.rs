use super::*;

#[test]
fn history_query_preserves_account_and_default_limit() {
    let query = Query::<UsageHistoryQuery>::try_from_uri(
        &"/api/usage/history?provider=fixture&since=1000&account_id=account-a"
            .parse()
            .unwrap(),
    )
    .unwrap()
    .0;
    assert_eq!(query.provider, "fixture");
    assert_eq!(query.since, 1000);
    assert_eq!(query.limit, 200);
    assert_eq!(query.account_id.as_deref(), Some("account-a"));
    assert!(Query::<UsageHistoryQuery>::try_from_uri(
        &"/api/usage/history?since=1000".parse().unwrap()
    )
    .is_err());
}

#[test]
fn persisted_usage_row_keeps_the_api_wire_contract() {
    let data_dir = tempfile::tempdir().unwrap();
    let store = codeterm_service_core::usage::UsageStore::open(data_dir.path()).unwrap();
    let sample = codeterm_usage::UsageSample {
        usage_details: Some(serde_json::json!({
            "limits": [{"label":"Weekly · Fable","percent":47}],
            "dollar_credits": [{"remaining_dollars":250,"resets_at":1793836800000_i64}],
            "extra_usage": {"enabled":false}
        })),
        provider: "fixture".into(),
        billing_mode: codeterm_usage::contract::BillingMode::Subscription,
        limits_reported: false,
        account_id: Some("account-a".into()),
        captured_at_ms: 1000,
        session_pct: Some(12.5),
        session_resets_at_ms: Some(2000),
        weekly_pct: None,
        weekly_resets_at_ms: None,
        spend_cents: None,
        spend_limit_cents: None,
        spend_remaining_cents: None,
        spend_resets_at_ms: None,
        raw_text: "fixture".into(),
    };
    store.insert_snapshot(&sample).unwrap();
    assert_eq!(
        store
            .get_latest("fixture", Some("account-a"))
            .unwrap()
            .unwrap()
            .session_resets_at,
        Some(2000)
    );
    drop(store);
    let store = codeterm_service_core::usage::UsageStore::open(data_dir.path()).unwrap();
    let query = Query::<UsageQuery>::try_from_uri(
        &"/api/usage/latest?provider=fixture&account_id=account-a"
            .parse()
            .unwrap(),
    )
    .unwrap()
    .0;
    let row: Option<codeterm_usage::contract::UsageSnapshotRow> = store
        .get_latest_with_stale_reason(&query.provider, query.account_id.as_deref())
        .unwrap();
    let value = serde_json::to_value(row).unwrap();
    assert_eq!(value["provider"], "fixture");
    assert_eq!(value["account_id"], "account-a");
    assert_eq!(value["captured_at"], 1000);
    assert_eq!(value["parsed_ok"], true);
    assert_eq!(value["session_pct"], 0.0);
    assert!(value["session_resets_at"].is_null());
    assert_eq!(value["billing_mode"], "subscription");
    assert_eq!(value["limits_reported"], false);
    assert_eq!(value["usage_details"], sample.usage_details.unwrap());
    assert!(value["weekly_pct"].is_null());
    assert!(value["spend_cents"].is_null());
    assert!(store
        .get_latest_with_stale_reason("fixture", Some("account-b"))
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn clean_history_route_admits_only_local_owner_without_tab_id() {
    use axum::{body::Body, http::Request, Extension};
    use codeterm_service_core::mesh::types::AccessLevel;
    use codeterm_service_core::service::tab_credentials::TabCaller;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tower::ServiceExt;

    let cases = [
        (Some(CallerIdentity::Local), None, StatusCode::OK),
        (Some(CallerIdentity::Local), Some("   "), StatusCode::OK),
        (
            Some(CallerIdentity::Local),
            Some("tab-agent"),
            StatusCode::FORBIDDEN,
        ),
        (
            Some(CallerIdentity::Tab(TabCaller {
                tab_id: "tab-agent".into(),
                binding_nonce: "nonce".into(),
            })),
            None,
            StatusCode::FORBIDDEN,
        ),
        (
            Some(CallerIdentity::Tab(TabCaller {
                tab_id: "tab-agent".into(),
                binding_nonce: "nonce".into(),
            })),
            Some("tab-agent"),
            StatusCode::FORBIDDEN,
        ),
        (
            Some(CallerIdentity::Peer {
                instance_id: "peer-a".into(),
                access_level: AccessLevel::Full,
                relay_protocol_version: 0,
            }),
            None,
            StatusCode::FORBIDDEN,
        ),
        (Some(CallerIdentity::Relayed), None, StatusCode::FORBIDDEN),
        (
            Some(CallerIdentity::ServicePush {
                service_id: "svc".into(),
            }),
            None,
            StatusCode::FORBIDDEN,
        ),
        (None, None, StatusCode::FORBIDDEN),
    ];

    for (caller, tab_id, expected) in cases {
        let reached = Arc::new(AtomicBool::new(false));
        let seen = reached.clone();
        let mut router: Router = Router::new().route(
            "/api/usage/ledger/clean-history",
            post(move || async move {
                seen.store(true, Ordering::SeqCst);
                StatusCode::OK
            })
            .route_layer(middleware::from_fn(require_local_owner_without_tab)),
        );
        let label = format!("caller={caller:?} tab_id={tab_id:?}");
        if let Some(caller) = caller {
            router = router.layer(Extension(caller));
        }
        let mut req = Request::post("/api/usage/ledger/clean-history");
        if let Some(tab_id) = tab_id {
            req = req.header("x-codeterm-tab-id", tab_id);
        }
        let response = router
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{label}");
        assert_eq!(
            reached.load(Ordering::SeqCst),
            expected == StatusCode::OK,
            "{label}"
        );
    }
}
