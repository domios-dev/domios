use super::super::engine::{self, Session};
use super::super::model::RuntimeFailure;
use super::super::process::Process;
use super::bookkeeping::Reason;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use std::sync::Arc;

/// What one reducer call did with its frames. A rejected call changed no state and no row.
pub(super) enum Outcome {
    Published {
        turn_ended: bool,
        failed: bool,
        unsurfaced: Vec<RpcId>,
    },
    Rejected {
        reason: Reason,
        forged_native_prompt: bool,
    },
    /// The thread changes inside this group, so the frames around it need their own reduction.
    Split,
    Superseded,
}

impl Outcome {
    pub fn rejected(reason: Reason) -> Self {
        Self::Rejected {
            reason,
            forged_native_prompt: false,
        }
    }
}

pub(super) struct Host<'a> {
    pub svc: &'a ServiceContext,
    pub session: &'a Arc<Session>,
    pub process: &'a Arc<Process>,
    pub epoch: u64,
    pub capability: &'a AgentRuntimeCapability,
}

impl Host<'_> {
    pub fn is_native(&self, method: &str) -> bool {
        self.capability.client_bridges.is_some()
            && super::super::client_bridge::method_supported(method)
    }

    /// Requests of an HTTP runtime may stay open; a stdio peer waits for every reply.
    pub fn keeps_requests(&self) -> bool {
        self.capability.http_sse.is_some()
    }

    pub async fn reduce(&self, frames: &[RuntimeFrame], sequences: &[u64]) -> Outcome {
        let Self {
            svc,
            session,
            process,
            epoch,
            capability,
        } = *self;
        let Some(adapter) = session.adapter.lock().clone() else {
            return Outcome::Superseded;
        };
        let mut context = session.context.lock().clone();
        super::super::limit_message::attach(&mut context, capability);
        if !capability.turn_scoped_requests.is_empty() {
            context.stream_window =
                Some(super::super::turn_requests::stream_window(session, sequences.to_vec()).await);
        }
        let trace = super::super::model::responsiveness::context(&context);
        if let Some(trace) = trace {
            trace.mark("reducer_prepare_begin", None, serde_json::json!({}));
        }
        let state = session.hook_state.lock().clone();
        if let Some(trace) = trace {
            trace.batch(frames, &state);
        }
        let invocation = session.invocation.lock().clone();
        let result = codeterm_plugin::provider_account::scope(
            invocation,
            tokio::time::timeout(
                RUNTIME_HOOK_DEADLINE,
                adapter.runtime_reduce(&context, &state, frames),
            ),
        )
        .await;
        if let Some(trace) = trace {
            trace.mark(
                "reducer_return",
                None,
                serde_json::json!({"ok": matches!(&result, Ok(Ok(_)))}),
            );
        }
        let failure = match result {
            Ok(Ok(reduced)) => Ok(reduced),
            Ok(Err(reason)) => Err(reason.to_string()),
            Err(deadline) => Err(deadline.to_string()),
        };
        let reduced = match failure {
            Ok(reduced) => reduced,
            Err(reason) => {
                log::warn!(
                    "[agent-runtime] tab={} epoch={epoch} frames={} reducer failed: {reason}",
                    context.tab_id,
                    frames.len()
                );
                return Outcome::rejected(Reason::Hook);
            }
        };
        if session.context.lock().epoch != epoch {
            return Outcome::Superseded;
        }
        let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let stamped = reduced
            .events
            .iter()
            .cloned()
            .map(|event| HostAgentRuntimeEvent { at, event })
            .collect::<Vec<_>>();
        let state_bytes = super::super::model::validated_state_bytes(&reduced.state);
        if let Some(trace) = trace {
            trace.mark("reducer_validated", None, serde_json::json!({"state_bytes":state_bytes.as_ref().ok(),"events":reduced.events.len()}));
        }
        if self.forges_native_prompt(frames, &reduced.events) {
            return Outcome::Rejected {
                reason: Reason::Limit,
                forged_native_prompt: true,
            };
        }
        if state_bytes.is_err()
            || reduced.events.len() > MAX_RUNTIME_BATCH
            || validate_host_runtime_events(&context, &stamped).is_err()
        {
            return Outcome::rejected(Reason::Limit);
        }
        let replaces_thread =
            |event: &AgentRuntimeEvent| matches!(event, AgentRuntimeEvent::ThreadReplaced { .. });
        if frames.len() > 1 && reduced.events.iter().any(replaces_thread) {
            return Outcome::Split;
        }
        let unsurfaced = self
            .refuse_unmapped(&context, frames, &reduced.events)
            .await;
        let turn_ended = reduced.events.iter().any(|event| {
            matches!(event, AgentRuntimeEvent::TurnState { thread_id, state: RuntimeTurnState::Idle, .. }
                if Some(thread_id) == context.thread_id.as_ref())
        });
        let background_changed = reduced
            .events
            .iter()
            .any(super::super::background::changed_by);
        *session.hook_state.lock() = reduced.state;
        let published =
            super::apply::publish_live_events(svc, session, epoch, reduced.events, at).await;
        if session.context.lock().epoch != epoch || engine::validate_binding(svc, session).is_err()
        {
            return Outcome::Superseded;
        }
        if let Err(reason) = &published {
            log::warn!(
                "[agent-runtime] tab={} epoch={epoch} publication incomplete: {reason}",
                context.tab_id
            );
        }
        for (id, method, params) in requests(frames) {
            if self.is_native(method) {
                self.serve_native(id, method, params).await;
            }
        }
        if background_changed {
            process.background_changed.notify_one();
        }
        Outcome::Published {
            turn_ended,
            failed: published.is_err(),
            unsurfaced,
        }
    }

    fn forges_native_prompt(&self, frames: &[RuntimeFrame], events: &[AgentRuntimeEvent]) -> bool {
        events.iter().any(|event| match event {
            AgentRuntimeEvent::Prompt { request_id, .. }
            | AgentRuntimeEvent::PromptResolved { request_id, .. } => {
                requests(frames).any(|(id, method, _)| id == request_id && self.is_native(method))
            }
            _ => false,
        })
    }

    async fn refuse_unmapped(
        &self,
        context: &RuntimeContext,
        frames: &[RuntimeFrame],
        events: &[AgentRuntimeEvent],
    ) -> Vec<RpcId> {
        let mut unsurfaced = Vec::new();
        for (id, method, _) in requests(frames) {
            if self.is_native(method) {
                continue;
            }
            let Some(error) = super::unmapped_request_error(context, id, events) else {
                continue;
            };
            if self.keeps_requests() {
                unsurfaced.push(id.clone());
            } else {
                self.refuse(id, error).await;
            }
        }
        unsurfaced
    }

    pub async fn refuse(&self, id: &RpcId, error: RpcFailure) {
        self.session.prompts.lock().remove(id);
        let sent = self.process.client.reply(id, Err(error)).await;
        self.note_unsent(sent);
    }

    /// The host answers these itself, so a reducer failure must not refuse them.
    pub async fn serve_native(&self, id: &RpcId, method: &str, params: &serde_json::Value) {
        let active = {
            let context = self.session.context.lock();
            context.epoch == self.epoch && context.active_turn_id.is_some()
        };
        if !active {
            let error = RpcFailure {
                code: -32602,
                message: "Native client request requires a published active turn".into(),
                data: None,
            };
            return self.refuse(id, error).await;
        }
        self.session.prompts.lock().remove(id);
        let handled = super::super::client_bridge::handle(
            self.svc,
            self.session,
            self.process,
            id,
            method,
            params,
        )
        .await;
        self.note_unsent(handled.map(|_| ()));
    }

    /// A lost reply is shown; only the transport itself decides that the runtime ended.
    pub fn note_unsent(&self, sent: Result<(), RuntimeFailure>) {
        let Err(reason) = sent else {
            return;
        };
        if self.process.client.ended().borrow().is_some() {
            return;
        }
        log::warn!(
            "[agent-runtime] epoch={} a provider request was not answered: {reason}",
            self.epoch
        );
        super::bookkeeping::tell_in_turn(
            self.svc,
            self.session,
            "Domios could not answer a request from the agent. If the agent does not go on, stop it and send your message again.",
        );
    }
}

pub(super) fn requests(
    frames: &[RuntimeFrame],
) -> impl Iterator<Item = (&RpcId, &str, &serde_json::Value)> {
    frames.iter().filter_map(|frame| match frame {
        RuntimeFrame::Request {
            request_id,
            method,
            params,
        } => Some((request_id, method.as_str(), params)),
        RuntimeFrame::Notification { .. } => None,
    })
}
