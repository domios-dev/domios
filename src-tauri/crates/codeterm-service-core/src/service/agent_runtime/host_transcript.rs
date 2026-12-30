use super::engine::{self, Session};
use crate::{ports::host::UiEvents, service::ServiceContext};
use codeterm_types::host_transcript::HostTranscriptChange;
use serde::Serialize;
use std::sync::Arc;

#[derive(Default)]
pub(in crate::service::agent_runtime) struct Publisher {
    epoch: String,
    revision: u64,
    owner: Option<Owner>,
    pub(super) prefix: Option<Arc<super::host_prefix::Prefix>>,
}

struct Owner {
    ui: Arc<dyn UiEvents>,
    tab: String,
    thread: Option<String>,
    nonce: String,
}

#[derive(Serialize)]
struct ChangeEvent<'a> {
    tab_id: &'a str,
    transcript_change: &'a HostTranscriptChange,
    #[serde(skip_serializing_if = "Option::is_none")]
    diagnostic_live: Option<&'a codeterm_types::api_contracts::LiveRuntimeOrigin>,
}

pub(in crate::service::agent_runtime) fn bind(svc: &ServiceContext, session: &Session) {
    let context = session.context.lock().clone();
    if svc.require_public_transcript_tab(&context.tab_id).is_err() {
        return;
    }
    let mut publisher = session.host_publisher.lock();
    publisher.owner = Some(Owner {
        ui: svc.ui.clone(),
        tab: context.tab_id.clone(),
        thread: context.thread_id.clone(),
        nonce: context.binding_nonce.clone(),
    });
}

pub(crate) fn publish_to(
    ui: &dyn UiEvents,
    session: &Session,
    origin: Option<&codeterm_types::api_contracts::LiveRuntimeOrigin>,
) {
    let context = session.context.lock().clone();
    if !engine::for_tab(&context.tab_id)
        .is_some_and(|current| std::ptr::eq(current.as_ref(), session))
    {
        return;
    }
    session
        .host_publisher
        .lock()
        .flush(ui, session, &context, origin);
}

pub(in crate::service::agent_runtime) fn publish_retained(session: &Session) {
    let context = session.context.lock().clone();
    if !engine::for_tab(&context.tab_id)
        .is_some_and(|current| std::ptr::eq(current.as_ref(), session))
    {
        return;
    }
    let mut publisher = session.host_publisher.lock();
    let ui = publisher
        .owner
        .as_ref()
        .filter(|owner| {
            owner.tab == context.tab_id
                && owner.thread == context.thread_id
                && owner.nonce == context.binding_nonce
        })
        .map(|owner| owner.ui.clone());
    if let Some(ui) = ui {
        publisher.flush(ui.as_ref(), session, &context, None);
    }
}

impl Publisher {
    fn flush(
        &mut self,
        ui: &dyn UiEvents,
        session: &Session,
        context: &codeterm_plugin::agent_runtime::RuntimeContext,
        origin: Option<&codeterm_types::api_contracts::LiveRuntimeOrigin>,
    ) {
        let (epoch, revision, changes) = {
            let mut cache = session.cache.lock();
            let epoch = cache.counting_epoch().to_owned();
            let mut revision = cache.revision();
            if self.epoch == epoch && self.revision == revision {
                return;
            }
            let after = if self.epoch == epoch {
                self.revision
            } else {
                0
            };
            let changes = cache.transcript_changes(&epoch, after).unwrap_or_else(|| {
                let gap = cache.publication_gap();
                revision = gap.revision;
                vec![Arc::new(gap)]
            });
            (epoch, revision, changes)
        };
        for change in changes {
            if let Ok(payload) = serde_json::to_value(ChangeEvent {
                tab_id: &context.tab_id,
                transcript_change: &change,
                diagnostic_live: (change.revision == revision).then_some(origin).flatten(),
            }) {
                ui.emit(&format!("tab-chat-msg-{}", context.tab_id), payload);
            }
        }
        self.epoch = epoch;
        self.revision = revision;
    }
}

#[cfg(test)]
mod tests;
