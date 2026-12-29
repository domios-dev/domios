use super::{publish_with_origin, AgentRuntimeEvent, RuntimeFailure, ServiceContext, Session};
use crate::service::agent_runtime::events::{RuntimeEvent, RuntimeMaps};
use crate::service::agent_runtime::turn_requests::PendingTurn;
use codeterm_plugin::agent_runtime::{ClaimedSend, RuntimeContext};
use std::sync::Arc;

#[derive(Clone, Copy)]
pub(super) enum PublishOrigin<'a> {
    RuntimeReply,
    GuardedReply(&'a crate::service::agent_runtime::rpc::PrewriteGuard),
    TurnReply {
        request: &'a PendingTurn,
        settles: bool,
    },
    RuntimeNotification,
    HostRows,
}

impl<'a> PublishOrigin<'a> {
    pub(super) fn check_event(
        self,
        session: &Session,
        event: &RuntimeEvent,
    ) -> Result<(), RuntimeFailure> {
        self.check()?;
        if !matches!(self, Self::GuardedReply(_)) {
            crate::service::agent_runtime::capacity_retry::invalidate_auth_check(session, event);
        }
        Ok(())
    }

    pub(super) fn check(self) -> Result<(), RuntimeFailure> {
        match self {
            Self::GuardedReply(guard) => guard(),
            _ => Ok(()),
        }
    }

    pub(super) fn reply_claim<'context>(
        self,
        context: &'context RuntimeContext,
        provider: &str,
    ) -> Option<&'context ClaimedSend> {
        let Self::TurnReply { request, .. } = self else {
            return None;
        };
        let send_id = request.send_id();
        if super::bootstrap_origin::defer_response_projection(context, provider, send_id) {
            return None;
        }
        context.claimed_sends.iter().find(|claim| {
            claim.send_id == send_id && Some(&claim.thread_id) == context.thread_id.as_ref()
        })
    }

    pub(super) fn settling_request(self) -> Option<&'a PendingTurn> {
        match self {
            Self::TurnReply {
                request,
                settles: true,
            } => Some(request),
            _ => None,
        }
    }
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
    request: &PendingTurn,
    settles: bool,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
) -> Result<(), RuntimeFailure> {
    Box::pin(publish_with_origin(
        svc,
        session,
        epoch,
        events,
        at,
        PublishOrigin::TurnReply { request, settles },
    ))
    .await
}

pub(in crate::service::agent_runtime) async fn publish_events(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
) -> Result<(), RuntimeFailure> {
    publish_guarded_events(svc, session, epoch, events, at, None).await
}

pub(in crate::service::agent_runtime) async fn publish_guarded_events(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
    guard: Option<&crate::service::agent_runtime::rpc::PrewriteGuard>,
) -> Result<(), RuntimeFailure> {
    Box::pin(publish_with_origin(
        svc,
        session,
        epoch,
        events,
        at,
        guard.map_or(PublishOrigin::RuntimeReply, PublishOrigin::GuardedReply),
    ))
    .await
}

pub(in crate::service::agent_runtime) async fn publish_live_events(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
) -> Result<(), RuntimeFailure> {
    Box::pin(publish_with_origin(
        svc,
        session,
        epoch,
        events,
        at,
        PublishOrigin::RuntimeNotification,
    ))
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
    Box::pin(publish_with_origin(
        svc,
        session,
        epoch,
        events,
        at,
        PublishOrigin::HostRows,
    ))
    .await
}
