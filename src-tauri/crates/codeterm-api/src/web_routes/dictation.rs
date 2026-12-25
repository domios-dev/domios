use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use codeterm_service_core::service::dictation::{DictationFrameResult, DictationSessions};
use codeterm_types::dictation::{DictationStart, DictationStartResult, MAX_PCM_BYTES};

use super::live_transcript_capture::secure_capture_origin;
use crate::auth::{AuthenticatedOrigin, CallerIdentity};
use crate::routes::AppState;

type Refusal = (StatusCode, String);

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/dictation/start",
            post(start).layer(DefaultBodyLimit::max(1024)),
        )
        .route(
            "/api/dictation/{session}/frame/{sequence}",
            post(frame).layer(DefaultBodyLimit::max(MAX_PCM_BYTES)),
        )
        .route("/api/dictation/{session}/finish/{sequence}", post(finish))
        .route("/api/dictation/{session}/cancel", post(cancel))
        .route_layer(middleware::from_fn(require_direct_secure_dictation))
}

async fn require_direct_secure_dictation(request: Request, next: Next) -> Response {
    let owner = matches!(
        request.extensions().get::<CallerIdentity>(),
        Some(CallerIdentity::Local | CallerIdentity::Phone { .. })
    ) && matches!(
        request.extensions().get::<AuthenticatedOrigin>(),
        Some(AuthenticatedOrigin::Owner)
    );
    if !owner || !secure_capture_origin(&request) {
        return (
            StatusCode::FORBIDDEN,
            "Live audio needs a direct secure (HTTPS) owner session.",
        )
            .into_response();
    }
    next.run(request).await
}

fn client(
    headers: &HeaderMap,
    caller: Option<&CallerIdentity>,
    session: &str,
) -> Result<String, Refusal> {
    let valid = |input: &str| {
        uuid::Uuid::parse_str(input).is_ok_and(|id| id.hyphenated().to_string() == input)
    };
    let raw = match headers
        .get("x-codeterm-client-id")
        .and_then(|value| value.to_str().ok())
    {
        Some(client) if valid(client) && valid(session) => client,
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Invalid dictation session or frontend identity.".into(),
            ))
        }
    };
    match caller {
        Some(CallerIdentity::Phone { phone_id }) => Ok(format!("phone:{phone_id}:{raw}")),
        _ => Ok(raw.into()),
    }
}

async fn start(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    headers: HeaderMap,
    Json(request): Json<DictationStart>,
) -> Result<Json<DictationStartResult>, Refusal> {
    let caller = caller.map(|ext| ext.0);
    let revoked_rx = if let Some(CallerIdentity::Phone { ref phone_id }) = caller {
        let Some(rx) = state.svc.phone_pairing.subscribe_revocation(phone_id) else {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        };
        if *rx.borrow() {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        }
        Some(rx)
    } else {
        None
    };
    let client = client(&headers, caller.as_ref(), &request.session)?;
    let session = request.session.clone();
    let result = state.svc.start_dictation(&client, request).await;
    if matches!(result, DictationStartResult::Ready) {
        if let Some(mut rx) = revoked_rx {
            let svc = state.svc.clone();
            tokio::spawn(async move {
                if !*rx.borrow() {
                    let _ = rx.changed().await;
                }
                if *rx.borrow() {
                    svc.ext::<DictationSessions>().cancel(&client, &session);
                }
            });
        }
    }
    Ok(Json(result))
}

async fn frame(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Path((session, sequence)): Path<(String, u32)>,
    headers: HeaderMap,
    audio: Bytes,
) -> Result<Json<DictationFrameResult>, Refusal> {
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        != Some("application/octet-stream")
    {
        return Err((
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Expected little-endian 16-bit PCM.".into(),
        ));
    }
    submit(
        &state,
        caller.as_deref(),
        &headers,
        &session,
        sequence,
        audio.to_vec(),
        false,
    )
    .await
}

async fn finish(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Path((session, sequence)): Path<(String, u32)>,
    headers: HeaderMap,
) -> Result<Json<DictationFrameResult>, Refusal> {
    submit(
        &state,
        caller.as_deref(),
        &headers,
        &session,
        sequence,
        Vec::new(),
        true,
    )
    .await
}

async fn submit(
    state: &AppState,
    caller: Option<&CallerIdentity>,
    headers: &HeaderMap,
    session: &str,
    sequence: u32,
    pcm: Vec<u8>,
    finish: bool,
) -> Result<Json<DictationFrameResult>, Refusal> {
    let client = client(headers, caller, session)?;
    state
        .svc
        .ext::<DictationSessions>()
        .frame(&client, session, sequence, pcm, finish)
        .await
        .map(Json)
        .map_err(|reason| (StatusCode::CONFLICT, reason))
}

async fn cancel(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, Refusal> {
    let client = client(&headers, caller.as_deref(), &session)?;
    state
        .svc
        .ext::<DictationSessions>()
        .cancel(&client, &session);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests;
