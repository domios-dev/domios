use axum::extract::State as AxumState;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;

use crate::routes::AppState;
use codeterm_service_core::service::general_agent::FreshGeneralSessionRequest;
use codeterm_service_core::service::provider_accounts::refusal::AccountRefusal;
use codeterm_service_core::service::transport::AtomicSpawn;

pub async fn spawn(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Json(request): Json<FreshGeneralSessionRequest>,
) -> Result<Json<AtomicSpawn<serde_json::Value>>, (StatusCode, String)> {
    tokio::task::spawn_blocking(move || {
        let from_mesh = matches!(
            crate::auth::authenticated_origin(&state, &headers),
            Ok(crate::auth::AuthenticatedOrigin::Mesh)
        );
        state
            .svc
            .spawn_fresh_general_session_for_origin(&state.config, request, !from_mesh)
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    .map(Json)
    .map_err(refused)
}

fn refused(error: String) -> (StatusCode, String) {
    match AccountRefusal::from_error_message(&error) {
        Some((refusal, text)) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            serde_json::json!({"ok": false, "error": refusal.data(&text)}).to_string(),
        ),
        None => (refusal_status(&error), error),
    }
}

/// One General per machine: a second General tab is a conflict, not a malformed request.
fn refusal_status(error: &str) -> StatusCode {
    if error.starts_with(codeterm_service_core::service::general_agent::SECOND_GENERAL_REFUSED) {
        StatusCode::CONFLICT
    } else {
        StatusCode::BAD_REQUEST
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_general_is_a_conflict_and_other_refusals_stay_bad_requests() {
        let refusal = codeterm_service_core::service::general_agent::second_general_refusal(
            "Domios", "tab-main",
        );
        assert_eq!(refusal_status(&refusal), StatusCode::CONFLICT);
        assert_eq!(
            refusal_status("Fresh General sessions belong to the General workspace"),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn account_refusals_share_one_typed_body_with_the_agent_spawn_route() {
        use codeterm_service_core::service::provider_accounts::refusal::RefusalReason;
        for (reason, code) in [
            (RefusalReason::SignedOut, "provider_signed_out"),
            (
                RefusalReason::AtLimit { resets_at_ms: None },
                "provider_at_limit",
            ),
            (RefusalReason::Removing, "provider_account_removing"),
        ] {
            let message = AccountRefusal {
                reason,
                provider: "fixture".into(),
                provider_name: "Fixture".into(),
                account_id: "default".into(),
            }
            .error_message();
            let spawn = crate::agent_routes::SpawnRejection::from(message.clone());
            let (status, body) = refused(message);
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
            assert_eq!(spawn.status, status);
            assert_eq!(spawn.body["error"]["code"], code);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&body).unwrap(),
                spawn.body
            );
        }
    }
}
