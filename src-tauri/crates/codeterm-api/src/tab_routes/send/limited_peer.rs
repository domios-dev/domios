use super::{AppState, DeliveryError, HeaderMap, SendRejection, StatusCode};
use codeterm_service_core::service::agent_runtime::login::refuse_unconfirmed_paid_access;

/// A peer without full access never spends on the owner's paid access before the owner confirmed it.
pub(super) async fn limited_peer_access(
    state: &AppState,
    headers: &HeaderMap,
    tab_id: &str,
) -> Result<(), DeliveryError> {
    if !crate::auth::is_limited_peer(state, headers) {
        return Ok(());
    }
    refuse_unconfirmed_paid_access(&state.svc, tab_id)
        .await
        .map_err(|detail| DeliveryError::TabBusyRefused {
            tab: tab_id.to_string(),
            detail,
        })
}

pub(super) fn send_preflight_failed() -> SendRejection {
    SendRejection::from((
        StatusCode::INTERNAL_SERVER_ERROR,
        "send preflight task failed",
    ))
}
