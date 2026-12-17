use tower_http::cors::{AllowOrigin, CorsLayer};

pub(super) const FRONTEND_REQUEST_HEADERS: [&str; 15] = [
    "authorization",
    "if-none-match",
    "content-type",
    "accept",
    "x-codeterm-tab-id",
    "x-codeterm-client-id",
    "x-codeterm-session-id",
    "x-codeterm-binding-nonce",
    "x-codeterm-session-binding-nonce",
    "x-codeterm-plan-confirmation",
    "x-codeterm-blueprint-confirmation",
    "x-domios-mux-method",
    "x-domios-mux-path",
    "x-domios-mux-class",
    "x-domios-mux-cancellable",
];

pub(super) fn configured_origin(origin: &str) -> Option<axum::http::HeaderValue> {
    if !codeterm_service_core::config::exact_cors_origin(origin) {
        return None;
    }
    origin.parse().ok()
}

pub fn cors_layer(frontend_origins: &[String], configured_origins: &[String]) -> CorsLayer {
    let mut origins = frontend_origins
        .iter()
        .filter_map(|origin| origin.parse::<axum::http::HeaderValue>().ok())
        .collect::<Vec<_>>();
    for (index, origin) in configured_origins.iter().enumerate() {
        if let Some(value) = configured_origin(origin) {
            if !origins.contains(&value) {
                origins.push(value);
            }
        } else {
            log::warn!(
                "[rest-cors] refused api.cors_allow_origins entry={index}: expected an exact HTTP(S) origin"
            );
        }
    }
    CorsLayer::new()
        .max_age(std::time::Duration::from_secs(3600))
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::POST,
            axum::http::Method::PUT,
            axum::http::Method::PATCH,
            axum::http::Method::DELETE,
            axum::http::Method::OPTIONS,
        ])
        .allow_headers(FRONTEND_REQUEST_HEADERS.map(axum::http::HeaderName::from_static))
        .expose_headers([
            axum::http::header::CONTENT_SECURITY_POLICY,
            axum::http::HeaderName::from_static("x-domios-plugin-media-frame"),
            axum::http::HeaderName::from_static("x-domios-plugin-view-frame"),
            axum::http::HeaderName::from_static("x-domios-plugin-view-document"),
            axum::http::HeaderName::from_static("x-domios-plugin-view-registration"),
            axum::http::header::ETAG,
        ])
}

/// Applies the strict frontend CORS policy to every route except `/app-frames/...`, which owns
/// its own ticket-gated `Origin: null` CORS policy for sandboxed workspace app iframes.
pub(super) fn app_scoped_cors_layer(
    frontend_origins: &[String],
    configured_origins: &[String],
) -> ScopedCorsLayer {
    ScopedCorsLayer {
        cors: cors_layer(frontend_origins, configured_origins),
    }
}

#[derive(Clone)]
pub(super) struct ScopedCorsLayer {
    cors: CorsLayer,
}

impl<S: Clone> tower::Layer<S> for ScopedCorsLayer {
    type Service = ScopedCorsService<S, <CorsLayer as tower::Layer<S>>::Service>;

    fn layer(&self, inner: S) -> Self::Service {
        ScopedCorsService {
            raw: inner.clone(),
            cors: self.cors.layer(inner),
        }
    }
}

#[derive(Clone)]
pub(super) struct ScopedCorsService<S, C> {
    raw: S,
    cors: C,
}

impl<S, C, ReqBody, ResBody> tower::Service<axum::http::Request<ReqBody>>
    for ScopedCorsService<S, C>
where
    S: tower::Service<axum::http::Request<ReqBody>, Response = axum::http::Response<ResBody>>,
    S::Future: Send + 'static,
    C: tower::Service<
        axum::http::Request<ReqBody>,
        Response = axum::http::Response<ResBody>,
        Error = S::Error,
    >,
    C::Future: Send + 'static,
{
    type Response = axum::http::Response<ResBody>;
    type Error = S::Error;
    type Future = std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<Self::Response, Self::Error>> + Send>,
    >;

    fn poll_ready(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        match self.raw.poll_ready(cx) {
            std::task::Poll::Pending => return std::task::Poll::Pending,
            std::task::Poll::Ready(Err(err)) => return std::task::Poll::Ready(Err(err)),
            std::task::Poll::Ready(Ok(())) => {}
        }
        self.cors.poll_ready(cx)
    }

    fn call(&mut self, req: axum::http::Request<ReqBody>) -> Self::Future {
        if crate::remote_app_frame_routes::is_app_frame_path(req.uri().path()) {
            Box::pin(self.raw.call(req))
        } else {
            Box::pin(self.cors.call(req))
        }
    }
}
