use axum::{
    extract::{ConnectInfo, Request, State},
    response::Response,
    routing::any,
    Router,
};
use std::net::SocketAddr;
use tower::ServiceExt;

pub(super) fn outer_router(inner: Router, remote: bool) -> Router {
    let address: SocketAddr = if remote {
        "192.0.2.2:39000"
    } else {
        "127.0.0.1:39000"
    }
    .parse()
    .unwrap();
    Router::new()
        .fallback(any(forward))
        .with_state((inner, address))
        .layer(crate::routes::cors_layer(&[], &[]))
}

async fn forward(
    State((inner, address)): State<(Router, SocketAddr)>,
    mut request: Request,
) -> Response {
    request.extensions_mut().insert(ConnectInfo(address));
    inner.oneshot(request).await.unwrap()
}

pub(super) struct AbortRequest(pub tokio::task::AbortHandle);

impl Drop for AbortRequest {
    fn drop(&mut self) {
        self.0.abort();
    }
}
