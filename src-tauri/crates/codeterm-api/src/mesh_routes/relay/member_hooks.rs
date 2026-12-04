use crate::routes::AppState;
use codeterm_service_core::mesh::types::{RelayCommand, RelayResponse};
use serde_json::Value;

/// A relayed spawn ghosts in the sidebar under its report target before any report arrives.
pub(super) async fn register_spawn(
    state: &AppState,
    peer_name: &str,
    command: &RelayCommand,
    response: &RelayResponse,
) {
    let Some((report_to, remote_tab, title, model)) = super::spawn_registration_from_relay(
        &command.method,
        &command.path,
        &command.body,
        response,
    ) else {
        return;
    };
    let Ok(orchestrator) = crate::routes::resolve_tab_async(state, &report_to).await else {
        return;
    };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let workers = state.svc.remote_workers.clone();
    let orchestrator_tab = orchestrator.clone();
    let peer_label = peer_name.to_string();
    let _ = tokio::task::spawn_blocking(move || {
        workers.record_spawn(
            &orchestrator_tab,
            &peer_label,
            &remote_tab,
            &title,
            model,
            now_ms,
        );
    })
    .await;
    state.svc.emit_remote_workers_changed(&orchestrator);
}

/// An accepted relayed close or describe updates the origin Team at once.
pub(super) async fn note(
    state: &AppState,
    peer_id: &str,
    method: &str,
    path: &str,
    body: &Value,
    response: &RelayResponse,
) {
    if !response.ok {
        return;
    }
    if let Err(error) = state
        .svc
        .note_relayed_member_command(peer_id, method, path, body)
        .await
    {
        log::warn!("remote Team member not updated after relayed command: {error}");
    }
}
