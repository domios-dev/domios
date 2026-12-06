use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::routes::AppState;
use codeterm_service_core::service::plugin_tray::TitlebarTrayServiceError;

type Refusal = (StatusCode, Json<Value>);
type RouteResult = Result<Json<Value>, Refusal>;

fn refusal(status: StatusCode, code: &str, message: &str) -> Refusal {
    (
        status,
        Json(json!({ "ok": false, "error": { "code": code, "message": message } })),
    )
}

fn service_refusal(error: TitlebarTrayServiceError) -> Refusal {
    let status = match error {
        TitlebarTrayServiceError::NotFound => StatusCode::NOT_FOUND,
        TitlebarTrayServiceError::InvalidRequest(_)
        | TitlebarTrayServiceError::ActionUnsupported => StatusCode::BAD_REQUEST,
        TitlebarTrayServiceError::TimedOut => StatusCode::GATEWAY_TIMEOUT,
        TitlebarTrayServiceError::Malformed(_) | TitlebarTrayServiceError::Execution(_) => {
            StatusCode::BAD_GATEWAY
        }
    };
    refusal(status, error.code(), &error.message())
}

pub async fn list(AxumState(state): AxumState<AppState>, _headers: HeaderMap) -> RouteResult {
    let plugins = state.svc.list_titlebar_tray().await;
    Ok(Json(json!({ "plugins": plugins })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TrayActionRequest {
    action_id: String,
    #[serde(default)]
    item_id: Option<String>,
}

pub async fn action(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(plugin_id): Path<String>,
    Json(request): Json<TrayActionRequest>,
) -> RouteResult {
    let refreshed = state
        .svc
        .run_titlebar_tray_action(&plugin_id, &request.action_id, request.item_id.as_deref())
        .await
        .map_err(service_refusal)?;
    serde_json::to_value(refreshed).map(Json).map_err(|_| {
        refusal(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "Failed to encode tray state",
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_refusals_map_error_variants_to_http_statuses() {
        for (error, expected) in [
            (TitlebarTrayServiceError::NotFound, StatusCode::NOT_FOUND),
            (
                TitlebarTrayServiceError::InvalidRequest("bad".into()),
                StatusCode::BAD_REQUEST,
            ),
            (
                TitlebarTrayServiceError::ActionUnsupported,
                StatusCode::BAD_REQUEST,
            ),
            (
                TitlebarTrayServiceError::TimedOut,
                StatusCode::GATEWAY_TIMEOUT,
            ),
            (
                TitlebarTrayServiceError::Malformed("bad".into()),
                StatusCode::BAD_GATEWAY,
            ),
            (
                TitlebarTrayServiceError::Execution("boom".into()),
                StatusCode::BAD_GATEWAY,
            ),
        ] {
            let expected_code = error.code();
            let (status, Json(body)) = service_refusal(error);
            assert_eq!(status, expected);
            assert_eq!(body["ok"], false);
            assert_eq!(body["error"]["code"], expected_code);
        }
    }

    #[tokio::test]
    async fn tray_action_route_refuses_non_local_owner() {
        use axum::{body::Body, http::Request, Extension, Router};
        use codeterm_service_core::{
            multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
        };
        use tower::ServiceExt;

        let fixture = ServiceFixture::new(MultiplexerState::empty());
        let state = crate::test_support::app_state(&fixture);
        let router = Router::new()
            .route(
                "/api/plugins/{id}/tray/action",
                crate::plugin_host_action_routes::owner_post(action),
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
                    Request::post("/api/plugins/demo/tray/action")
                        .header("content-type", "application/json")
                        .body(Body::from(r#"{"actionId":"stop"}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }

        let app = router.layer(Extension(crate::auth::CallerIdentity::Local));
        let response = app
            .oneshot(
                Request::post("/api/plugins/demo/tray/action")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"actionId":"stop"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}
