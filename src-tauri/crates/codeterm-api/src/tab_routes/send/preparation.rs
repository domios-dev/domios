use axum::http::StatusCode;
use codeterm_service_core::service::{
    messenger::{AgentInput, MessageEnvelope, Messenger},
    ServiceState,
};
use std::path::PathBuf;

use super::{DeliveryError, SendRejection};

pub(super) fn pad_write_refusal(tab: &str, detail: String) -> SendRejection {
    DeliveryError::TabBusyRefused {
        tab: tab.to_string(),
        detail: format!(
            "long message was not sent because recipient AgentPad write failed: {detail}"
        ),
    }
    .into()
}

pub(super) async fn stage(
    svc: &ServiceState,
    tab_id: &str,
    text: String,
    enabled: bool,
) -> Result<String, SendRejection> {
    if !enabled {
        return Ok(text);
    }
    let svc = svc.clone();
    let tab_id = tab_id.to_owned();
    tokio::task::spawn_blocking(move || svc.run_outbound_stages(&tab_id, text))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "send preparation task failed",
            )
                .into()
        })
}

/// The input a send types: framed under `sender` when there is one, whose pictures are then
/// recorded for the owner before the message can appear.
pub(super) async fn typed_input(
    svc: &ServiceState,
    tab_id: &str,
    sender: Option<&MessageEnvelope>,
    text: &str,
) -> Result<AgentInput, SendRejection> {
    let Some(sender) = sender else {
        return Ok(svc.programmatic_input(tab_id, text));
    };
    let svc = svc.clone();
    let target = tab_id.to_owned();
    let sender = sender.clone();
    let text = text.to_owned();
    tokio::task::spawn_blocking(move || {
        svc.record_image_grants(&target, &sender, &text);
        AgentInput::Framed(Messenger::from(sender).framed_delivery(&text))
    })
    .await
    .map_err(|_| {
        SendRejection::from((
            StatusCode::INTERNAL_SERVER_ERROR,
            "send preparation task failed",
        ))
    })
}

pub(super) async fn substitute(
    svc: &ServiceState,
    tab_id: &str,
    text: String,
    delivered_bytes: usize,
) -> Result<(String, Option<PathBuf>), SendRejection> {
    let svc = svc.clone();
    let target = tab_id.to_owned();
    tokio::task::spawn_blocking(move || {
        svc.substitute_paste_limited_body(&target, text, delivered_bytes)
    })
    .await
    .map_err(|_| {
        SendRejection::from((
            StatusCode::INTERNAL_SERVER_ERROR,
            "send preparation task failed",
        ))
    })?
    .map_err(|detail| pad_write_refusal(tab_id, detail))
}
