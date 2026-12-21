use super::{publish_with_origin, AgentRuntimeEvent, RuntimeFailure, ServiceContext, Session};
use crate::service::agent_runtime::events::{RuntimeEvent, RuntimeMaps};
use codeterm_plugin::agent_runtime::ClaimedSend;
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PublishOrigin<'a> {
    RuntimeReply,
    TurnReply(&'a str),
    RuntimeNotification,
    HostRows,
}

pub(super) fn project_reply_item(
    maps: &RuntimeMaps,
    claim: &ClaimedSend,
    raw: &AgentRuntimeEvent,
    display: &RuntimeEvent,
) -> Option<RuntimeEvent> {
    let (
        AgentRuntimeEvent::ChatItem { thread_id, item },
        RuntimeEvent::ItemUpdated { item: display, .. },
    ) = (raw, display)
    else {
        return None;
    };
    if thread_id != &claim.thread_id
        || item.kind != "user"
        || item.content != claim.input.text
        || item.attachments.as_deref().unwrap_or_default() != claim.input.attachments.as_slice()
    {
        return None;
    }
    let mut display = display.clone();
    maps.project_routed_response_item(&claim.send_id, thread_id, &mut display);
    Some(RuntimeEvent::ItemUpdated {
        thread_id: thread_id.clone(),
        item: display,
    })
}

pub(in crate::service::agent_runtime) async fn publish_turn_reply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    send_id: &str,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
) -> Result<(), RuntimeFailure> {
    publish_with_origin(
        svc,
        session,
        epoch,
        events,
        at,
        PublishOrigin::TurnReply(send_id),
    )
    .await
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
