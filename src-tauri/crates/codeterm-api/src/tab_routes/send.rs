use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use codeterm_neighbors_service::prelude::*;
use serde::Deserialize;

use codeterm_service_core::service::delivery_error::{DeliveryError, PayloadTooLarge, SendOrigin};
use codeterm_service_core::service::input_transport::{should_prepend_source, TabInputTransport};
use codeterm_service_core::service::messenger::{HumanInput, WorkOrigin};

use super::AppState;

mod dismissal;
pub use dismissal::{chat_send_delete, chat_send_dismissals};
mod admissions;
mod authority;
mod neighbor;
mod preparation;
pub use admissions::chat_send_admissions;
mod queue;
pub use queue::{chat_send_queue, chat_send_queue_change};
mod limited_peer;
use limited_peer::{limited_peer_access, send_preflight_failed};

fn chat_admission_rejection(tab_id: &str, detail: String) -> SendRejection {
    if detail.starts_with("admission_unknown:") {
        SendRejection {
            status: StatusCode::SERVICE_UNAVAILABLE,
            body: serde_json::json!({
                "ok": false, "admission": "unknown", "safe_to_resend": false,
                "error": { "code": "admission_unknown", "tab": tab_id, "message": detail },
            }),
        }
    } else {
        SendRejection::from(DeliveryError::TabBusyRefused {
            tab: tab_id.to_string(),
            detail,
        })
    }
}

fn validate_user_client_token(tab: &str, token: Option<&str>) -> Result<(), SendRejection> {
    if token.is_some_and(|token| token.starts_with("runtime-envelope:")) {
        return Err(SendRejection {
            status: StatusCode::BAD_REQUEST,
            body: serde_json::json!({
                "ok": false,
                "error": {
                    "code": "reserved_client_token", "tab": tab,
                    "message": "Client token prefix is reserved for host-created routed deliveries",
                    "bytes_written": false, "delivery_state": "refused",
                },
            }),
        });
    }
    Ok(())
}

pub async fn chat_send_text(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    origin: authority::SenderOrigin,
    Path(id): Path<String>,
    Json(body): Json<SendTextBody>,
) -> Result<Json<codeterm_service_core::service::agent_pad::ChatSendResult>, SendRejection> {
    validate_user_client_token(&id, body.client_token.as_deref())?;
    if !body.pad_attachments.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Pad attachments require a tab-to-tab send",
        )
            .into());
    }
    if body.startup_override_nonce.is_some() {
        return Err(SendRejection::from((
            StatusCode::FORBIDDEN,
            "Chat messages wait for agent readiness",
        )));
    }
    if crate::auth::remote_agent(&state, &headers)
        .map_err(|(status, message)| SendRejection {
            status,
            body: serde_json::json!({"ok":false,"error":{"code":"forbidden","message":message}}),
        })?
        .is_some()
    {
        return Err(SendRejection::from((
            StatusCode::FORBIDDEN,
            "Remote agents must use programmatic message delivery",
        )));
    }
    let tab_id = crate::routes::resolve_tab_async(&state, &id)
        .await
        .map_err(SendRejection::from)?;
    let typed_here =
        body.source_tab.is_none() && body.source_peer.is_none() && body.system_context.is_none();
    let origin = match origin.0 {
        WorkOrigin::DirectOwner => WorkOrigin::owner(typed_here),
        origin => origin,
    };
    let owner = state.clone();
    let target = tab_id.clone();
    let client_token = body.client_token.clone();
    let replay_only = body.replay_only;
    let expected = body.expected_recipient;
    let check_text = body.text.clone();
    let (admitted, admitted_tab) = (state.clone(), tab_id.clone());
    let has_agent_identity = tokio::task::spawn_blocking(move || {
        let (state, tab_id) = (admitted, admitted_tab);
        chat_send_allowed(&state, &tab_id)?;
        let has_agent_identity = state.svc.tab_has_chat_send_target(&tab_id);
        if let Some(error) = chat_send_target_refusal(
            &tab_id,
            has_agent_identity,
            state.svc.tab_chat_backing(&tab_id).is_some(),
        ) {
            return Err(error.into());
        }
        codeterm_service_core::service::agent_runtime::login::preflight_chat_send_auth_authority(
            &state.svc, &tab_id,
        )
        .map_err(|detail| chat_admission_rejection(&tab_id, detail))?;
        Ok::<_, SendRejection>(has_agent_identity)
    })
    .await
    .map_err(|_| send_preflight_failed())??;
    limited_peer_access(&state, &headers, &tab_id).await?;
    let (run_stages, reservation) = tokio::task::spawn_blocking(move || {
        let state = owner;
        let tab_id = target;
        if check_text.as_deref().is_some_and(|text| {
            codeterm_service_core::service::agent_runtime::compact::matches_command(
                &state.svc, &tab_id, text,
            )
        }) {
            return Err(DeliveryError::TabBusyRefused {
                tab: tab_id,
                detail: "Context compaction must use the runtime compact control action".into(),
            }
            .into());
        }
        let run_stages = codeterm_service_core::chatpipeline::is_user_turn_send(
            false,
            false,
            has_agent_identity,
        );
        let reservation = if expected.is_some() || state.svc.tab_chat_backing(&tab_id).is_none() {
            Some(
                state
                    .svc
                    .reserve_chat_send_for_recipient(
                        &tab_id,
                        client_token.clone(),
                        replay_only,
                        expected.as_ref(),
                    )
                    .map_err(|detail| chat_admission_rejection(&tab_id, detail))?,
            )
        } else {
            if replay_only {
                return Err(chat_admission_rejection(
                    &tab_id,
                    "admission_unknown: replay admission is unavailable for this backing".into(),
                ));
            }
            state
                .svc
                .require_closed_chat_input_ready(&tab_id)
                .map_err(|detail| DeliveryError::from_opaque(&tab_id, detail))?;
            None
        };
        #[cfg(debug_assertions)]
        log::debug!(
            "[sub-origin] stage=chat_send_route origin={origin:?} reserved={}",
            reservation.is_some()
        );
        Ok::<_, SendRejection>((run_stages, reservation))
    })
    .await
    .map_err(|_| send_preflight_failed())??;
    state.svc.clear_prompt_suggestion(&tab_id);
    let svc = state.svc.clone();
    let send_tab = tab_id.clone();
    let result = tokio::task::spawn_blocking(move || {
        let human_input = |text: String| HumanInput::with_origin(text, origin);
        if let Some(reservation) = reservation {
            svc.prepare_and_admit_user_send(
                reservation,
                human_input(body.text.unwrap_or_default()),
                run_stages,
            )
        } else {
            let (text, pad_file) =
                svc.prepare_chat_send_text(&send_tab, body.text.unwrap_or_default(), run_stages)?;
            svc.check_message_limit(
                &send_tab,
                text.len(),
                codeterm_service_core::service::message_limit::MessageLimitAdvice::AttachAsFile,
            )?;
            let status =
                svc.start_human_chat_send(&send_tab, human_input(text), None, body.client_token)?;
            Ok(codeterm_service_core::service::agent_pad::chat_send_result(
                status, pad_file,
            ))
        }
    })
    .await
    .map_err(|_| SendRejection::from((StatusCode::INTERNAL_SERVER_ERROR, "chat send task failed")))?
    .map_err(|detail| chat_admission_rejection(&tab_id, detail))?;
    Ok(Json(result))
}

fn chat_send_allowed(state: &AppState, tab_id: &str) -> Result<(), DeliveryError> {
    surface_send_refusal(state, tab_id)?;
    state
        .svc
        .require_managed_send_allowed(tab_id, None)
        .map_err(|detail| DeliveryError::TabBusyRefused {
            tab: tab_id.to_string(),
            detail,
        })
}

fn surface_send_refusal(state: &AppState, tab_id: &str) -> Result<(), DeliveryError> {
    if state.svc.cloud_machines().local_drain_gate().is_draining() {
        return Err(DeliveryError::MachineSleeping {
            tab: tab_id.to_string(),
            detail: "cloud peer entered drain for sleep".into(),
        });
    }
    state.svc.tab_write_lock_delivery(tab_id)?;
    match state.svc.tab_surface_input_refusal(tab_id) {
        Some(detail) => Err(DeliveryError::TabBusyRefused {
            tab: tab_id.to_string(),
            detail,
        }),
        None => Ok(()),
    }
}

fn chat_send_target_refusal(
    tab_id: &str,
    has_agent_identity: bool,
    has_chat_backend: bool,
) -> Option<DeliveryError> {
    if has_agent_identity || has_chat_backend {
        return None;
    }
    Some(DeliveryError::TabBusyRefused {
        tab: tab_id.to_string(),
        detail: "tab has no agent identity; refusing to send prose to a shell".into(),
    })
}

pub async fn chat_send_status(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<
    Json<Vec<codeterm_service_core::service::chat_send_transaction::ChatSendStatus>>,
    SendRejection,
> {
    let tab_id = crate::routes::resolve_tab_async(&state, &id)
        .await
        .map_err(SendRejection::from)?;
    let svc = state.svc.clone();
    // Ledger read doubles as the closed-chat reconciliation point: scan each
    // unconfirmed send's own session append window before reporting state.
    let statuses = tokio::task::spawn_blocking(move || svc.reconcile_user_send_statuses(&tab_id))
        .await
        .map_err(|_| {
            SendRejection::from((StatusCode::INTERNAL_SERVER_ERROR, "chat status task failed"))
        })?;
    let statuses = statuses.map_err(|error| {
        SendRejection {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            body: serde_json::json!({ "ok": false, "error": { "code": "status_unavailable", "message": error } }),
        }
    })?;
    Ok(Json(statuses))
}

/// Classify a failed PTY delivery for the caller (local or mesh relay). The tab
/// resolved before any write was attempted, so a failure here is never "missing".
fn classify_delivery_failure(tab: &str, err: &str) -> DeliveryError {
    DeliveryError::from_opaque(tab, err)
}

async fn run_programmatic_delivery<T: Send + 'static>(
    tab: &str,
    delivery: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, SendRejection> {
    log::debug!("[api/send] tab={tab} branch=blocking_programmatic_delivery");
    tokio::task::spawn_blocking(delivery)
        .await
        .map_err(|error| DeliveryError::SubmitUnconfirmed {
            tab: tab.to_string(),
            detail: format!("programmatic delivery task failed; replay refused: {error}"),
        })?
        .map_err(|error| classify_delivery_failure(tab, &error).into())
}

#[cfg(test)]
mod lock_tests;
#[cfg(test)]
mod mesh_rpc_delivery_tests;
#[cfg(test)]
mod startup_override_tests;
#[cfg(test)]
mod subscription_origin_tests;

/// Error surface for `/send`. Delivery failures serialize the structured
/// taxonomy so the mesh relay can forward `code` + `bytes_written` verbatim
/// instead of collapsing them into a bare status line.
pub struct SendRejection {
    status: StatusCode,
    body: serde_json::Value,
}

impl IntoResponse for SendRejection {
    fn into_response(self) -> Response {
        log::warn!(
            "[api/send] status={} code={} tab={} bytes_written={}",
            self.status,
            self.body["error"]["code"],
            self.body["error"]["tab"],
            self.body["error"]["bytes_written"]
        );
        (self.status, Json(self.body)).into_response()
    }
}

impl From<(StatusCode, &'static str)> for SendRejection {
    fn from((status, message): (StatusCode, &'static str)) -> Self {
        Self {
            status,
            body: serde_json::json!({
                "ok": false,
                "error": {"code": "bad_request", "message": message},
            }),
        }
    }
}

impl From<DeliveryError> for SendRejection {
    fn from(err: DeliveryError) -> Self {
        Self {
            status: err.status(),
            body: err.to_json(),
        }
    }
}

impl From<PayloadTooLarge> for SendRejection {
    fn from(err: PayloadTooLarge) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            body: err.to_json(),
        }
    }
}

/// Route-level origin from the existing request markers: a service push token,
/// a sender tab, or a mesh peer classifies the send as programmatic.
fn route_send_origin(
    is_service_push: bool,
    has_source_tab: bool,
    has_source_peer: bool,
) -> SendOrigin {
    if is_service_push || has_source_tab || has_source_peer {
        SendOrigin::Programmatic
    } else {
        SendOrigin::User
    }
}

/// Byte length of everything this send would write: plain/raw text plus batch
/// bodies. Length only — the content is never inspected.
fn route_payload_bytes(text: Option<&str>, batch: Option<&[BatchCommand]>) -> usize {
    text.map_or(0, str::len)
        + batch.map_or(0, |items| items.iter().map(|c| c.text.len()).sum::<usize>())
}

pub(super) use self::await_pty_link as wait_for_pty_link;

pub(crate) fn utility_shell_purpose(
    tab: &codeterm_service_core::multiplexer::types::Tab,
) -> Option<String> {
    (tab.is_utility_shell()
        && !tab.agent_booting
        && tab.purpose != codeterm_service_core::multiplexer::types::ShellPurpose::Shell)
        .then(|| tab.purpose.as_str().to_string())
}

/// A return address describes a message, and a keystroke-only send carries no
/// message. Wrapping its empty body produced a marker with nothing to introduce,
/// which the target then received as the payload of the keystroke itself.
pub(crate) fn prefixes_return_address(body: &str, prefix_source: bool) -> bool {
    prefix_source && !body.is_empty()
}

#[derive(Deserialize)]
pub struct SendTextBody {
    pub(crate) text: Option<String>,
    #[serde(flatten)]
    pad_attachments: codeterm_service_core::service::local_preview::PadAttachments,
    /// Terminal key/action sequence. Enter submits optional text through the
    /// acknowledged transaction; navigation keys and delays remain ordered.
    /// A plain text send always submits — use `actions` (no Enter) or `raw` to
    /// type without submitting.
    pub(crate) actions: Option<Vec<SendAction>>,
    /// Batch: send multiple commands sequentially with optional delays
    pub(crate) batch: Option<Vec<BatchCommand>>,
    /// Raw mode: bypass bracket paste, send bytes directly to PTY.
    /// Use for keystrokes that need to be interpreted by TUI (e.g. vim j/k navigation).
    #[serde(default)]
    pub(crate) raw: bool,
    #[serde(default)]
    require_agent: bool,
    /// Sender's tab id when CLI is invoked from inside CodeTerm. The daemon
    /// keeps it in the marker and adds a reply hint based on sender identity.
    /// Mesh hops and hierarchy reports use the same marker family.
    #[serde(default)]
    pub(crate) source_tab: Option<String>,
    #[serde(default)]
    pub(crate) system_context: Option<String>,
    /// Originating peer name, injected by the mesh relay (authenticated from
    /// the signed token — peers cannot spoof it). Present ⇒ this delivery
    /// crossed the mesh; the label is peer-qualified `label@peer`.
    #[serde(default)]
    pub(crate) source_peer: Option<String>,
    /// Source agent label + model, threaded from the originating peer (the
    /// source tab is foreign and cannot be resolved against the local mux).
    #[serde(default)]
    pub(crate) source_label: Option<String>,
    #[serde(default)]
    pub(crate) source_model: Option<String>,
    #[serde(default)]
    pub(crate) source_is_agent: Option<bool>,
    /// Delivery framing for a mesh-relayed message. `"report"` renders as
    /// `[Report from <label>@<peer>]` (a remote worker's `agent report`); any
    /// other / absent value is a plain tab message. Only honoured alongside
    /// `source_peer` so a local send can't forge report framing.
    #[serde(default)]
    pub(crate) kind: Option<String>,
    /// Same-tab admission token, echoed as `correlationId` on the send status.
    #[serde(default)]
    pub(crate) client_token: Option<String>,
    #[serde(default, alias = "replayOnly")]
    pub(crate) replay_only: bool,
    #[serde(default)]
    pub(crate) startup_override_nonce: Option<String>,
    #[serde(default)]
    pub(crate) expected_recipient:
        Option<codeterm_service_core::service::chat_send_transaction::ExpectedChatRecipient>,
}

#[derive(Deserialize)]
pub(crate) struct BatchCommand {
    pub(crate) text: String,
    pub(crate) delay_ms: Option<u64>,
}

#[derive(Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum SendAction {
    Key { key: String },
    Delay { ms: u64 },
}

/// Keys aimed at a provider dialog are written as-is, so Enter is a plain carriage return.
fn owner_dialog_keys(
    ordered: &[codeterm_service_core::service::ordered_actions::OrderedPtyAction],
) -> Vec<codeterm_service_core::service::ordered_actions::OrderedPtyAction> {
    ordered
        .iter()
        .map(|action| match action {
            codeterm_service_core::service::ordered_actions::OrderedPtyAction::Submit => {
                codeterm_service_core::service::ordered_actions::OrderedPtyAction::Raw(
                    b"\r".to_vec(),
                )
            }
            other => other.clone(),
        })
        .collect()
}

fn action_preview(actions: &[SendAction]) -> String {
    actions
        .iter()
        .map(|a| match a {
            SendAction::Key { key } => key.clone(),
            SendAction::Delay { ms } => format!("delay:{ms}ms"),
        })
        .collect::<Vec<_>>()
        .join(",")
}

pub(super) async fn await_pty_link(state: &AppState, tab_id: &str) -> bool {
    let svc = state.svc.clone();
    let tab = tab_id.to_string();
    tokio::task::spawn_blocking(move || {
        if svc.tab_chat_backing(&tab).is_some() {
            return true;
        }
        svc.await_pty_link_blocking(&tab, std::time::Duration::from_secs(15))
            .is_ok()
    })
    .await
    .unwrap_or(false)
}

pub async fn await_public_send_readiness(
    svc: &codeterm_service_core::service::ServiceContext,
    tab_id: &str,
) -> Result<(), SendRejection> {
    let svc = svc.clone();
    let tab = tab_id.to_string();
    tokio::task::spawn_blocking(move || {
        svc.await_public_send_readiness(&tab, std::time::Duration::from_secs(30))
    })
    .await
    .map_err(|_| {
        SendRejection::from((
            StatusCode::INTERNAL_SERVER_ERROR,
            "public send readiness wait failed",
        ))
    })?
    .map_err(|detail| public_send_readiness_refusal(tab_id, detail))
}

fn public_send_readiness_refusal(tab_id: &str, detail: String) -> SendRejection {
    DeliveryError::TabBusyRefused {
        tab: tab_id.to_string(),
        detail,
    }
    .into()
}

fn record_push_activity(state: &AppState, svc_id: &Option<String>, tab_id: &str, text: &str) {
    let Some(svc_id) = svc_id else { return };
    let writer = codeterm_service_core::service::activity::ActivityWriter::new(
        state.svc.services_store.conn(),
    );
    let preview = text.chars().take(200).collect::<String>();
    let _ = writer.record(codeterm_service_core::service::activity::push(
        svc_id, tab_id, &preview,
    ));
    state.svc.ui.emit(
        "service-pushed",
        serde_json::json!({"source_id": svc_id, "target": tab_id}),
    );
}

pub async fn send_text(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(raw_tab_id): Path<String>,
    Json(mut body): Json<SendTextBody>,
) -> Result<Json<serde_json::Value>, SendRejection> {
    validate_user_client_token(&raw_tab_id, body.client_token.as_deref())?;
    if body.require_agent && (body.raw || body.actions.is_some() || body.batch.is_some()) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Agent-only mesh sends require plain text",
        )
            .into());
    }
    let svc_token_match = headers
        .get("Authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            codeterm_service_core::service::push::validate_push(
                v,
                &state.svc.tokens,
                &state.svc.services_store,
            )
            .ok()
            .flatten()
        });

    neighbor::authorize_message(
        &state,
        &headers,
        &raw_tab_id,
        &body,
        svc_token_match.is_some(),
    )
    .await?;
    // Reachability is the FIRST fallible step and the only one allowed to report
    // a missing tab — everything past it has resolved a real target.
    let tab_id = crate::routes::resolve_tab_async(&state, &raw_tab_id)
        .await
        .map_err(|_| DeliveryError::TabNotReachableOnPeer {
            tab: raw_tab_id.clone(),
        })?;
    authority::bind_source(&state, &headers, &mut body, svc_token_match.is_some())?;
    use crate::auth::{AuthenticatedOrigin, CallerIdentity};
    let caller = crate::auth::authenticated_request(&state, &headers);
    let limited_peer = caller
        .as_ref()
        .is_ok_and(|(identity, _)| crate::auth::is_limited_caller(identity));
    let local_tab = matches!(
        caller,
        Ok((CallerIdentity::Tab(_), AuthenticatedOrigin::Agent))
            | Ok((CallerIdentity::Local, AuthenticatedOrigin::Owner))
    ) && body.source_peer.is_none()
        && body.system_context.is_none()
        && body.actions.is_none()
        && body.batch.is_none()
        && !body.raw;
    if !local_tab && !body.pad_attachments.is_empty() {
        return Err((
            StatusCode::FORBIDDEN,
            "Pad attachments require a local tab message",
        )
            .into());
    }
    let owner = state.clone();
    let target = tab_id.clone();
    let source_tab = body.source_tab.clone();
    let source_peer = body.source_peer.clone();
    let payload_bytes = route_payload_bytes(body.text.as_deref(), body.batch.as_deref());
    let has_service_token = svc_token_match.is_some();
    let system_context = body
        .system_context
        .clone()
        .filter(|_| !body.raw && body.actions.is_none() && body.batch.is_none());
    let (admitted, admitted_tab, admitted_source) =
        (state.clone(), tab_id.clone(), source_tab.clone());
    tokio::task::spawn_blocking(move || {
        let (state, tab_id, source_tab) = (admitted, admitted_tab, admitted_source);
        surface_send_refusal(&state, &tab_id)?;

        let admission = match system_context.as_deref() {
            Some(context) => state.svc.require_system_notice_send_allowed(
                &tab_id,
                source_tab.as_deref(),
                context,
            ),
            None => state
                .svc
                .require_managed_send_allowed(&tab_id, source_tab.as_deref()),
        };
        admission.map_err(|detail| DeliveryError::TabBusyRefused {
            tab: tab_id.clone(),
            detail,
        })?;
        Ok::<_, SendRejection>(())
    })
    .await
    .map_err(|_| send_preflight_failed())??;
    limited_peer_access(&state, &headers, &tab_id).await?;
    let (_origin, transport, target_has_agent) = tokio::task::spawn_blocking(move || {
        let state = owner;
        let tab_id = target;

        // Refuse over-bound programmatic payloads (16MB bound) before any delivery
        // machinery runs; user-origin sends keep today's behavior.
        let origin = route_send_origin(
            has_service_token,
            source_tab.is_some(),
            source_peer.as_deref().is_some_and(|p| !p.is_empty()),
        );
        codeterm_service_core::service::delivery_error::preflight_payload_size(
            &tab_id,
            origin,
            payload_bytes,
        )?;
        state
            .svc
            .require_closed_chat_input_ready(&tab_id)
            .map_err(|detail| DeliveryError::from_opaque(&tab_id, detail))?;

        let transport = if state.svc.tab_chat_backing(&tab_id).is_some() {
            TabInputTransport::ChatBackend
        } else {
            TabInputTransport::Pty
        };
        // The return-address marker is meaningful only to an AGENT reading its input.
        // A bare shell PTY must run the injected bytes verbatim — never prefix it.
        let target_has_agent = state.svc.tab_has_agent(&tab_id);
        Ok::<_, SendRejection>((origin, transport, target_has_agent))
    })
    .await
    .map_err(|_| send_preflight_failed())??;

    if !body.raw && body.actions.is_none() {
        state.svc.clear_prompt_suggestion(&tab_id);
    }
    if transport == TabInputTransport::Pty
        && target_has_agent
        && state.svc.has_public_send_launch_gate(&tab_id)
    {
        await_public_send_readiness(&state.svc, &tab_id).await?;
    }

    if body.kind.as_deref() == Some("report") {
        if let (Some(peer), Some(src)) = (
            body.source_peer.as_deref().filter(|s| !s.is_empty()),
            body.source_tab.as_deref().filter(|s| !s.is_empty()),
        ) {
            let label = body
                .source_label
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(peer);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            state.svc.remote_workers.record_report(
                &tab_id,
                peer,
                src,
                label,
                body.source_model.clone(),
                body.text.as_deref().unwrap_or(""),
                now_ms,
            );
            state.svc.emit_remote_workers_changed(&tab_id);
        }
    }

    let requires_immediate_pty = body.raw || body.actions.is_some() || body.batch.is_some();
    if transport == TabInputTransport::Pty && requires_immediate_pty {
        let owner = state.svc.clone();
        let target = tab_id.clone();
        tokio::task::spawn_blocking(move || owner.ensure_tab_pty_for_send(&target))
            .await
            .map_err(|_| {
                SendRejection::from((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "PTY preparation task failed",
                ))
            })?
            .map_err(|e| DeliveryError::PtyUnavailable {
                tab: tab_id.clone(),
                detail: e.to_string(),
            })?;

        if !await_pty_link(&state, &tab_id).await {
            return Err(DeliveryError::PtyUnavailable {
                tab: tab_id.clone(),
                detail: "PTY did not link within 15s".into(),
            }
            .into());
        }
    }

    log::debug!(
        "[api/send] tab={tab_id} source_peer={:?} has_source={} agent={target_has_agent} chat_backend={}",
        body.source_peer,
        body.source_tab.is_some(),
        transport == TabInputTransport::ChatBackend
    );
    let envelope_state = state.clone();
    let source_tab = body.source_tab.clone();
    let source_peer = body.source_peer.clone();
    let source_label = body.source_label.clone();
    let kind = body.kind.clone();
    let system_context = body.system_context.clone();
    let source_model = body.source_model.clone();
    let source_is_agent = body.source_is_agent;
    let source_envelope = tokio::task::spawn_blocking(move || {
        let state = envelope_state;
        let source_envelope: Option<codeterm_service_core::service::messenger::MessageEnvelope> =
            source_tab.as_deref().and_then(|src| {
                match source_peer.as_deref().filter(|p| !p.is_empty()) {
                    // the body (resolved on the originating peer), peer-qualified here.
                    Some(peer) => {
                        let label = source_label
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or(peer);
                        let envelope = if kind.as_deref() == Some("report") {
                            codeterm_service_core::service::messenger::MessageEnvelope::report(
                                label, src,
                            )
                        } else {
                            codeterm_service_core::service::messenger::MessageEnvelope::tab(
                                label, src,
                            )
                        };
                        Some(
                            envelope
                                .model(source_model.clone())
                                .from_agent(source_is_agent)
                                .peer(Some(peer.to_string()))
                                .mesh(Some(peer.to_string())),
                        )
                    }
                    // Local delivery: resolve the label/model from the local mux.
                    None => {
                        let mux = state.svc.mux.read();
                        let resolved = mux.resolve_tab_id(src)?;
                        let from_label = mux.display_label_for_tab(&resolved);
                        let source_tab = mux.get_tab(&resolved);
                        let from_agent = source_tab
                            .is_some_and(|tab| tab.agent_type.is_some() || tab.agent_booting);
                        let from_transcript_router =
                            source_tab.is_some_and(|tab| tab.is_transcript_router());
                        let model = source_tab.and_then(|tab| tab.agent_session_model_label());
                        let purpose = source_tab.and_then(utility_shell_purpose);
                        Some(
                            codeterm_service_core::service::messenger::MessageEnvelope::tab(
                                from_label, resolved,
                            )
                            .model(model)
                            .purpose(purpose)
                            .from_agent(Some(from_agent))
                            .from_transcript_router(from_transcript_router),
                        )
                    }
                }
            });

        let envelope = system_context
            .map(codeterm_service_core::service::messenger::MessageEnvelope::codeterm_reminder)
            .or(source_envelope)
            .or_else(|| {
                Some(codeterm_service_core::service::messenger::MessageEnvelope::default())
            });
        envelope.map(|envelope| state.svc.stamp_neighbor_message(envelope))
    })
    .await
    .map_err(|_| {
        SendRejection::from((StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed"))
    })?;
    let prefix_source =
        should_prepend_source(source_envelope.is_some(), target_has_agent, transport);
    let prepend = |s: &str| -> String {
        match &source_envelope {
            Some(envelope) if prefixes_return_address(s, prefix_source) => {
                codeterm_service_core::service::messenger::Messenger::from(envelope.clone()).wrap(s)
            }
            _ => s.to_string(),
        }
    };

    // send_text is also used by system senders and stays transport-clean.
    let run_stages = codeterm_service_core::chatpipeline::is_user_turn_send(
        svc_token_match.is_some(),
        body.source_tab.is_some(),
        target_has_agent,
    );

    if let Some(actions) = body.actions {
        if actions.is_empty() {
            return Err((StatusCode::BAD_REQUEST, "actions cannot be empty").into());
        }
        let mut ordered = Vec::with_capacity(actions.len());
        for action in &actions {
            match action {
                SendAction::Delay { ms } => ordered.push(
                    codeterm_service_core::service::ordered_actions::OrderedPtyAction::Delay(
                        std::time::Duration::from_millis(*ms),
                    ),
                ),
                SendAction::Key { key } => {
                    let Some(bytes) = state.svc.encode_pty_action_key(&tab_id, key) else {
                        return Err((StatusCode::BAD_REQUEST, "unknown action key").into());
                    };
                    if matches!(
                        key.replace('_', "-").to_ascii_lowercase().as_str(),
                        "enter" | "return"
                    ) {
                        ordered.push(codeterm_service_core::service::ordered_actions::OrderedPtyAction::Submit);
                    } else {
                        ordered.push(
                            codeterm_service_core::service::ordered_actions::OrderedPtyAction::Raw(
                                bytes,
                            ),
                        );
                    }
                }
            }
        }

        let raw_text = body.text.clone().unwrap_or_default();
        let raw_text = preparation::stage(&state.svc, &tab_id, raw_text, run_stages).await?;
        let text = prepend(&raw_text);
        let (raw_text, pad_file) =
            preparation::substitute(&state.svc, &tab_id, raw_text, text.len()).await?;
        let text = prepend(&raw_text);
        let typed_input = match source_envelope.as_ref() {
            Some(envelope) if target_has_agent || transport == TabInputTransport::ChatBackend => {
                codeterm_service_core::service::messenger::AgentInput::Framed(
                    codeterm_service_core::service::messenger::Messenger::from(envelope.clone())
                        .framed_delivery(&raw_text),
                )
            }
            _ => state.svc.programmatic_input(&tab_id, &raw_text),
        };
        if transport == TabInputTransport::ChatBackend {
            if !raw_text.is_empty() {
                state
                    .svc
                    .stage_text_when_ready(&tab_id, &typed_input)
                    .await
                    .map_err(|e| classify_delivery_failure(&tab_id, &e))?;
            }
        } else {
            let svc = state.svc.clone();
            let action_tab = tab_id.clone();
            let bytes_written = std::cell::Cell::new(false);
            let keys_only = raw_text.is_empty();
            let action_result = tokio::task::spawn_blocking(move || {
                if keys_only {
                    // Keys alone answer whatever the screen shows, so they are written as-is.
                    return codeterm_service_core::service::ordered_actions::execute_ordered_actions(
                        "",
                        &owner_dialog_keys(&ordered),
                        |_, _| Ok(()),
                        |bytes| {
                            svc.write_human_keys(&action_tab, &codeterm_service_core::service::messenger::HumanKeys::new(bytes))
                                .map_err(|error| DeliveryError::from_opaque(&action_tab, error))
                        },
                        codeterm_service_core::service::ordered_actions::await_action_deadline,
                    );
                }
                codeterm_service_core::service::ordered_actions::execute_ordered_actions(
                    &text,
                    &ordered,
                    |body, enter| match svc.send_text_input_delivery(&action_tab, &typed_input, enter, None)
                    {
                        Ok(()) => {
                            bytes_written.set(bytes_written.get() || !body.is_empty() || enter);
                            Ok(())
                        }
                        Err(error) if enter && !error.bytes_written() => {
                            if bytes_written.get() {
                                Err(DeliveryError::SubmitUnconfirmed {
                                    tab: action_tab.clone(),
                                    detail: error.to_string(),
                                })
                            } else {
                                Err(error)
                            }
                        }
                        Err(error) if bytes_written.get() && !error.bytes_written() => {
                            Err(DeliveryError::SubmitUnconfirmed {
                                tab: action_tab.clone(),
                                detail: error.to_string(),
                            })
                        }
                        Err(error) => Err(error),
                    },
                    |bytes| {
                        svc.write_human_keys(&action_tab, &codeterm_service_core::service::messenger::HumanKeys::new(bytes))
                            .map_err(|error| {
                                if bytes_written.get() {
                                    DeliveryError::SubmitUnconfirmed {
                                        tab: action_tab.clone(),
                                        detail: error,
                                    }
                                } else {
                                    DeliveryError::from_opaque(&action_tab, error)
                                }
                            })
                            .map(|()| bytes_written.set(bytes_written.get() || !bytes.is_empty()))
                    },
                    codeterm_service_core::service::ordered_actions::await_action_deadline,
                )
            })
            .await
            .map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "action delivery task failed",
                )
            })?;
            action_result?;
        }

        let preview = if raw_text.is_empty() {
            format!("<actions:{}>", action_preview(&actions))
        } else {
            format!("{} <actions:{}>", raw_text, action_preview(&actions))
        };
        record_push_activity(&state, &svc_token_match, &tab_id, &preview);
        return Ok(Json(serde_json::json!({
            "ok": true,
            "actions": true,
            "delivery": "sent",
            "pad_file": pad_file.map(|path| path.display().to_string())
        })));
    }

    if let Some(batch) = body.batch {
        let preview = batch
            .iter()
            .map(|c| c.text.as_str())
            .collect::<Vec<_>>()
            .join(" ; ");
        let mut pad_files = Vec::new();
        let mut items = Vec::with_capacity(batch.len());
        for chunk in batch {
            let staged = preparation::stage(&state.svc, &tab_id, chunk.text, run_stages).await?;
            let wrapped = prepend(&staged);
            let (text, pad_file) =
                preparation::substitute(&state.svc, &tab_id, staged, wrapped.len()).await?;
            if let Some(path) = pad_file {
                pad_files.push(path.display().to_string());
            }
            let input = match source_envelope.as_ref() {
                Some(envelope)
                    if target_has_agent || transport == TabInputTransport::ChatBackend =>
                {
                    codeterm_service_core::service::messenger::AgentInput::Framed(
                        codeterm_service_core::service::messenger::Messenger::from(
                            envelope.clone(),
                        )
                        .framed_delivery(&text),
                    )
                }
                _ => state.svc.programmatic_input(&tab_id, &text),
            };
            items.push((input, chunk.delay_ms));
        }
        let svc = state.svc.clone();
        let batch_tab = tab_id.clone();
        tokio::task::spawn_blocking(move || svc.send_classified_batch(&batch_tab, items))
            .await
            .map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "batch delivery task failed",
                )
            })?
            .map_err(|e| classify_delivery_failure(&tab_id, &e))?;
        record_push_activity(&state, &svc_token_match, &tab_id, &preview);
        return Ok(Json(serde_json::json!({
            "ok": true,
            "batch": true,
            "delivery": "sent",
            "pad_files": pad_files
        })));
    }

    if body.raw {
        // Byte-for-byte to the PTY (bracket paste + sender prefix skipped, for
        // TUI keystrokes like vim j/k). The caller includes \r to submit.
        let raw_text = body.text.clone().unwrap_or_default();
        let owner = state.svc.clone();
        let target = tab_id.clone();
        let payload = raw_text.clone();
        tokio::task::spawn_blocking(move || {
            owner.write_human_keys(
                &target,
                &codeterm_service_core::service::messenger::HumanKeys::new(payload.as_bytes()),
            )
        })
        .await
        .map_err(|_| {
            SendRejection::from((StatusCode::INTERNAL_SERVER_ERROR, "raw write task failed"))
        })?
        .map_err(|e| DeliveryError::PtyUnavailable {
            tab: tab_id.clone(),
            detail: e.to_string(),
        })?;
        record_push_activity(&state, &svc_token_match, &tab_id, &raw_text);
        return Ok(Json(serde_json::json!({
            "ok": true,
            "delivery": "sent"
        })));
    }

    let raw_text = body.text.unwrap_or_default();
    if transport == TabInputTransport::ChatBackend
        && body.source_peer.is_none()
        && body.system_context.is_none()
        && body.pad_attachments.is_empty()
        && codeterm_service_core::service::agent_runtime::compact::matches_command(
            &state.svc, &tab_id, &raw_text,
        )
    {
        let result =
            codeterm_service_core::service::agent_runtime::compact::operate_current_runtime_typed(
                &state.svc,
                &tab_id,
                body.source_tab.as_deref(),
                true,
            )
            .await
            .map_err(|refusal| {
                let mut rejection = SendRejection::from(DeliveryError::TabBusyRefused {
                    tab: tab_id.clone(),
                    detail: refusal.message,
                });
                if let Some(code) = refusal.code {
                    rejection.body["error"]["reason"] = serde_json::json!(code);
                }
                rejection
            })?;
        record_push_activity(&state, &svc_token_match, &tab_id, &raw_text);
        return Ok(Json(serde_json::json!({
            "ok": true,
            "delivery": "sent",
            "action": "compact",
            "status": result.get("status").cloned().unwrap_or_else(|| serde_json::json!("requested")),
        })));
    }
    let mut envelope = source_envelope.unwrap_or_default();
    envelope.require_agent = body.require_agent;
    envelope.from_limited_peer = limited_peer;
    let router_tab = envelope
        .from_transcript_router
        .then(|| envelope.from_tab.clone());
    let raw_text = preparation::stage(&state.svc, &tab_id, raw_text, run_stages).await?;
    let svc = state.svc.clone();
    let target = tab_id.clone();
    let payload = raw_text.clone();
    let attachments = body.pad_attachments;
    let (delivery, pad_file, restored_send) = run_programmatic_delivery(&tab_id, move || {
        let class =
            if envelope.kind == codeterm_service_core::service::messenger::MessageKind::System {
                codeterm_service_core::service::message_gateway::DeliveryClass::SystemNotice
            } else {
                codeterm_service_core::service::message_gateway::DeliveryClass::AgentTraffic
            };
        let restored_send = svc.public_send_restores_agent(&target);
        svc.gateway_deliver_explicit_send(
            &target,
            envelope,
            &payload,
            class,
            local_tab.then_some(&attachments),
        )
        .map(|(delivery, pad)| (delivery, pad, restored_send))
    })
    .await?;
    record_push_activity(&state, &svc_token_match, &tab_id, &raw_text);
    let delivery = if restored_send {
        state
            .svc
            .await_restored_send_receipt(&tab_id, delivery, std::time::Duration::from_secs(30))
            .await
    } else {
        state.svc.public_delivery_receipt(&tab_id, delivery)
    };
    use codeterm_service_core::service::messenger::Delivery;
    if let Some(router) = router_tab.filter(|_| {
        matches!(
            delivery,
            Delivery::ChatBackend { .. } | Delivery::Pty { .. }
        )
    }) {
        let svc = state.svc.clone();
        let target = tab_id.clone();
        if let Err(error) = tokio::task::spawn_blocking(move || {
            svc.record_live_transcript_forward(&router, &target, &raw_text);
        })
        .await
        {
            log::warn!("[api/send] transcript forward receipt worker failed: {error}");
        }
    }
    let (delivery_state, send_id, bytes_written) = match delivery {
        Delivery::Pending { delivery_id } => ("pending", Some(delivery_id), false),
        Delivery::Unconfirmed { delivery_id } => ("pending", Some(delivery_id), true),
        Delivery::ChatBackend { message_id } => ("sent", Some(message_id), true),
        Delivery::Pty { .. } => ("sent", None, true),
    };
    let mut response = serde_json::json!({
        "ok": true,
        "delivery": delivery_state,
        "send_id": send_id,
        "bytes_written": bytes_written,
        "pad_file": pad_file.map(|path| path.display().to_string())
    });
    if transport == TabInputTransport::Pty
        && body
            .source_peer
            .as_deref()
            .is_some_and(|peer| !peer.is_empty())
    {
        response["mesh"] = serde_json::json!(true);
        response["delivery"] = serde_json::json!("sent");
    }
    Ok(Json(response))
}

#[cfg(test)]
mod delivery_classification_tests;

#[cfg(test)]
mod action_delivery_tests;

#[cfg(test)]
mod purpose_tests;

#[cfg(test)]
mod payload_preflight_tests;

#[cfg(test)]
mod admission_tests;
