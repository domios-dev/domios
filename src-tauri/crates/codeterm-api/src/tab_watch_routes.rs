//! A window says which tab it really shows by holding this stream open.

use super::auth::CallerIdentity;
use super::routes::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::sse::{Event, KeepAlive, Sse},
    routing::get,
    Extension, Router,
};
use codeterm_service_core::service::agent_runtime::tab_watch;
use futures_core::Stream;
use std::convert::Infallible;

pub(super) fn router() -> Router<AppState> {
    Router::new().route("/api/tabs/{id}/watch", get(watch))
}

async fn watch(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Path(id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, (StatusCode, &'static str)> {
    if !matches!(caller, CallerIdentity::Local | CallerIdentity::Peer { .. }) {
        return Err((
            StatusCode::FORBIDDEN,
            "Only a window a person uses can watch a tab",
        ));
    }
    if state.svc.mux.read().get_tab(&id).is_none() {
        return Err((StatusCode::NOT_FOUND, "Tab not found"));
    }
    let held = tab_watch::watch(&state.svc, &id);
    let stream = async_stream::stream! {
        let _held = held;
        yield Ok(Event::default().event("watching").data("{}"));
        std::future::pending::<()>().await;
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}
