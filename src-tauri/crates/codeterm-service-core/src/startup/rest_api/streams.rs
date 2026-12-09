use axum::{
    body::Body,
    extract::Request,
    middleware::Next,
    response::{IntoResponse, Response},
    Router,
};
use futures_util::StreamExt;
use tokio::sync::watch;

mod diagnostics;

/// Watch handle signalling that the owning REST listener generation has closed.
#[derive(Clone)]
pub struct GenerationClosed(watch::Receiver<bool>);

impl GenerationClosed {
    pub fn new(closed: watch::Receiver<bool>) -> Self {
        Self(closed)
    }

    pub fn is_closed(&self) -> bool {
        *self.0.borrow()
    }

    pub async fn closed(mut self) {
        loop {
            if *self.0.borrow_and_update() {
                return;
            }
            if self.0.changed().await.is_err() {
                return;
            }
        }
    }
}

#[derive(Clone)]
pub(super) struct GenerationStreams(watch::Sender<bool>);

impl GenerationStreams {
    pub(super) fn new() -> Self {
        Self(watch::channel(false).0)
    }

    pub(super) fn close(&self) {
        self.0.send_replace(true);
    }

    pub(super) fn router(&self, router: Router) -> Router {
        let closed = self.0.subscribe();
        let diagnostics = diagnostics::RequestStreams::default();
        router.layer(axum::middleware::from_fn(
            move |mut request: Request, next: Next| {
                let closed = closed.clone();
                let diagnostics = diagnostics.clone();
                async move {
                    if *closed.borrow() {
                        return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    request
                        .extensions_mut()
                        .insert(GenerationClosed::new(closed.clone()));
                    #[cfg(debug_assertions)]
                    let _timing = crate::startup::runtime_diagnostics::RequestTiming::start(
                        request.method().as_str(),
                        request
                            .extensions()
                            .get::<axum::extract::MatchedPath>()
                            .map_or(request.uri().path(), |path| path.as_str()),
                    );
                    let context = diagnostics.accept(&request);
                    #[cfg(debug_assertions)]
                    let response = {
                        let method = request.method().to_string();
                        let route = request.uri().path().to_owned();
                        crate::startup::runtime_diagnostics::observe_polls(
                            &method,
                            &route,
                            next.run(request),
                        )
                        .await
                    };
                    #[cfg(not(debug_assertions))]
                    let response = next.run(request).await;
                    if response
                        .headers()
                        .get(axum::http::header::CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .is_some_and(|value| value.split(';').next() == Some("text/event-stream"))
                    {
                        let guard = diagnostics.open(context);
                        let (parts, body) = response.into_parts();
                        Response::from_parts(
                            parts,
                            Body::from_stream(diagnostics::track(
                                until_closed(body.into_data_stream(), closed),
                                guard,
                            )),
                        )
                    } else {
                        response
                    }
                }
            },
        ))
    }
}

fn until_closed<S: futures_core::Stream>(
    stream: S,
    mut closed: watch::Receiver<bool>,
) -> impl futures_core::Stream<Item = S::Item> {
    async_stream::stream! {
        tokio::pin!(stream);
        loop {
            if *closed.borrow_and_update() { return; }
            tokio::select! {
                biased;
                change = closed.changed() => { if change.is_err() { return; } },
                item = stream.next() => match item { Some(item) => yield item, None => return },
            }
        }
    }
}

#[cfg(test)]
mod tests;
