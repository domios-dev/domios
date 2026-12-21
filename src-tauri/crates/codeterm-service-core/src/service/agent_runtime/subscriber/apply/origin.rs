use super::{publish_with_origin, AgentRuntimeEvent, RuntimeFailure, ServiceContext, Session};
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PublishOrigin {
    RuntimeReply,
    RuntimeNotification,
    HostRows,
}

pub(in crate::service::agent_runtime) async fn publish_events(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
) -> Result<(), RuntimeFailure> {
    publish_with_origin(svc, session, epoch, events, at, PublishOrigin::RuntimeReply).await
}

pub(in crate::service::agent_runtime) async fn publish_live_events(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
) -> Result<(), RuntimeFailure> {
    publish_with_origin(
        svc,
        session,
        epoch,
        events,
        at,
        PublishOrigin::RuntimeNotification,
    )
    .await
}

pub(in crate::service::agent_runtime) async fn publish_host_rows(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    thread: &str,
    rows: Vec<codeterm_types::agent::chat_types::ChatMsg>,
    at: u64,
) -> Result<(), RuntimeFailure> {
    let events = rows
        .into_iter()
        .map(|item| AgentRuntimeEvent::ChatItem {
            thread_id: thread.into(),
            item,
        })
        .collect();
    publish_with_origin(svc, session, epoch, events, at, PublishOrigin::HostRows).await
}
