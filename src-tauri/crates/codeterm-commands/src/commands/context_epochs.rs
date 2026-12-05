use codeterm_service_core::{
    agent::chat_types::ChatMsg,
    multiplexer::types::ContextEpochArchive,
    service::{tab_chat::session_segments, ServiceState},
};

pub(crate) fn materialize_archived_context_epochs(
    svc: &ServiceState,
    tab_id: &str,
    archives: &[ContextEpochArchive],
    current_session_id: &str,
) -> Vec<ChatMsg> {
    session_segments::archived_provider_sessions(svc, tab_id, archives, current_session_id)
}
