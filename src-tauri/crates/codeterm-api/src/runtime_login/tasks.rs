use crate::auth::remote::RemoteFence;
use axum::http::StatusCode;
use codeterm_service_core::service::ServiceContext;
use futures_util::FutureExt;
use std::{future::Future, sync::Arc};
use tokio::sync::Semaphore;

pub struct RuntimeTaskFence(Option<RemoteFence>);

impl axum::extract::FromRequestParts<crate::routes::AppState> for RuntimeTaskFence {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &crate::routes::AppState,
    ) -> Result<Self, Self::Rejection> {
        Ok(Self(parts.extensions.get::<RemoteFence>().cloned()))
    }
}

struct Slots {
    starts: Arc<Semaphore>,
    controls: Arc<Semaphore>,
}

#[cfg(test)]
pub(super) async fn wait_idle(svc: &ServiceContext) {
    let slots = svc.ext::<Slots>();
    let _starts = slots.starts.acquire_many(128).await.unwrap();
    let _controls = slots.controls.acquire_many(128).await.unwrap();
}

fn failed() -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, serde_json::json!({"error":{"code":"runtime_operation_failed","message":"Runtime operation failed. Read its current state before trying again."}}).to_string())
}

pub(crate) async fn run<T: Send + 'static>(
    svc: &ServiceContext,
    control: bool,
    fence: RuntimeTaskFence,
    work: impl Future<Output = Result<T, String>> + Send + 'static,
) -> Result<T, (StatusCode, String)> {
    let slots = svc.ext_or_init(|| Slots {
        starts: Arc::new(Semaphore::new(128)),
        controls: Arc::new(Semaphore::new(128)),
    });
    // Cancel, replacement and code entry remain available while start slots are occupied.
    let permit = if control {
        &slots.controls
    } else {
        &slots.starts
    }
    .clone()
    .try_acquire_owned()
    .map_err(|_| {
        (
            StatusCode::CONFLICT,
            "Sign-in could not start. Start again.".to_owned(),
        )
    })?;
    if codeterm_service_core::crash::shutdown::is_shutting_down() {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "Server is shutting down".into(),
        ));
    }
    tokio::spawn(async move {
        let _permit = permit;
        let revoked = async {
            match fence.0 {
                Some(fence) => fence.closed().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            _ = codeterm_service_core::crash::shutdown::wait_for_shutdown() => Err((StatusCode::SERVICE_UNAVAILABLE, "Server is shutting down".into())),
            _ = revoked => Err((StatusCode::SERVICE_UNAVAILABLE, "Remote access is closed while signed out".into())),
            result = tokio::time::timeout(std::time::Duration::from_secs(15 * 60), std::panic::AssertUnwindSafe(work).catch_unwind()) => {
                match result {
                    Ok(Ok(result)) => result.map_err(|reason| (StatusCode::CONFLICT, reason)),
                    Ok(Err(_)) => Err(failed()),
                    Err(_) => Err((StatusCode::CONFLICT, "Sign-in could not start. Start again.".into())),
                }
            },
        }
    })
    .await
    .map_err(|_| failed())?
}
