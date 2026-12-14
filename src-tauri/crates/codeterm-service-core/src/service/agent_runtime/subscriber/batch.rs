use super::super::engine::{self, Session};
use super::super::process::Process;
use super::bookkeeping::{self, Step};
use super::reduce::{requests, Host, Outcome};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Bounds isolating a bad frame when every attempt runs into the hook deadline.
const ISOLATION_BUDGET: Duration = Duration::from_secs(15);

pub enum Poll<T> {
    Frame(T),
    Empty,
    Lagged,
    Closed,
}

pub enum Drained<T> {
    Ready { frames: Vec<T>, lagged: bool },
    Closed { frames: Vec<T> },
}

pub fn drain_ready<T>(first: Poll<T>, mut poll: impl FnMut() -> Poll<T>, cap: usize) -> Drained<T> {
    let mut frames = Vec::new();
    let mut lagged = false;
    let mut closed = false;
    let mut item = first;
    loop {
        match item {
            Poll::Frame(frame) => frames.push(frame),
            Poll::Empty => break,
            Poll::Lagged => {
                lagged = true;
                break;
            }
            Poll::Closed => {
                closed = true;
                break;
            }
        }
        if frames.len() >= cap {
            break;
        }
        item = poll();
    }
    if closed {
        Drained::Closed { frames }
    } else {
        Drained::Ready { frames, lagged }
    }
}

pub(super) async fn handle_stamped(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    epoch: u64,
    frames: Vec<super::super::rpc::Ingress>,
    lagged: bool,
) -> Step {
    let through = frames.last().map_or(0, |frame| frame.sequence);
    let lagged = lagged || frames.iter().any(|frame| frame.frame.is_none());
    let mut suggestion_outcomes = Vec::new();
    let (frames, sequences) = frames
        .into_iter()
        .filter_map(|entry| entry.frame.map(|frame| (frame, entry.sequence)))
        .filter_map(|(frame, sequence)| match frame {
            RuntimeFrame::Notification { method, params }
                if method == "prompt/suggestionDiagnostic" && params["stage"] == "sdk_tail" =>
            {
                suggestion_outcomes.push(params);
                None
            }
            frame => Some((frame, sequence)),
        })
        .unzip();
    let result = handle(svc, session, process, epoch, frames, sequences, lagged).await;
    if !suggestion_outcomes.is_empty() && engine::validate_binding(svc, session).is_ok() {
        for params in suggestion_outcomes {
            crate::service::prompt_suggestions::settle_native_sdk_tail(
                svc, session, epoch, &params,
            );
        }
    }
    if session.context.lock().epoch == epoch {
        let previous = *session.stream_progress.borrow();
        session.stream_progress.send_replace(previous.max(through));
    }
    crate::service::provider_accounts::runtime_boundary(svc, session);
    result
}

pub(super) async fn handle(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    epoch: u64,
    frames: Vec<RuntimeFrame>,
    sequences: Vec<u64>,
    lagged: bool,
) -> Step {
    if session.context.lock().epoch != epoch || engine::validate_binding(svc, session).is_err() {
        return Step::Break;
    }
    process.client.trace_binding(&session.context.lock());
    let newest = session.cache.lock().newest_seq();
    let adapter = session.adapter.lock().clone();
    let Some(capability) = adapter.as_ref().and_then(|adapter| adapter.agent_runtime()) else {
        for (id, _, _) in requests(&frames) {
            let sent = super::reply_unhandled(&process.client, id, -32601).await;
            log::debug!(
                "[agent-runtime] request without a provider answered={}",
                sent.is_ok()
            );
        }
        return Step::Break;
    };
    let host = Host {
        svc,
        session,
        process,
        epoch,
        capability: &capability,
    };
    let (frames, sequences) = admit(&host, frames, sequences).await;
    let mut failed = lagged.then_some(bookkeeping::Reason::Lag);
    let mut turn_ended = false;
    let mut unsurfaced = Vec::new();
    let mut isolate_until: Option<Instant> = None;
    let mut work = Vec::new();
    if !frames.is_empty() {
        work.push(0..frames.len());
    }
    // A rejected batch is halved in order, so one bad frame costs only itself.
    while let Some(range) = work.pop() {
        let group = &frames[range.clone()];
        let spent = isolate_until.is_some_and(|until| Instant::now() >= until);
        let outcome = if spent {
            Outcome::rejected(bookkeeping::Reason::Hook)
        } else {
            host.reduce(group, &sequences[range.clone()]).await
        };
        match outcome {
            Outcome::Superseded => return Step::Continue,
            Outcome::Published {
                turn_ended: ended,
                failed: incomplete,
                unsurfaced: open,
            } => {
                turn_ended |= ended;
                unsurfaced.extend(open);
                if incomplete {
                    failed = Some(bookkeeping::Reason::Publish);
                }
            }
            Outcome::Split => {
                let middle = range.start + group.len() / 2;
                work.push(middle..range.end);
                work.push(range.start..middle);
            }
            Outcome::Rejected { .. } if group.len() > 1 && !spent => {
                isolate_until.get_or_insert_with(|| Instant::now() + ISOLATION_BUDGET);
                let middle = range.start + group.len() / 2;
                work.push(middle..range.end);
                work.push(range.start..middle);
            }
            Outcome::Rejected {
                reason,
                forged_native_prompt,
            } => {
                failed = Some(reason);
                for (id, method, params) in requests(group) {
                    if forged_native_prompt {
                        let error = RpcFailure {
                            code: -32602,
                            message: "Native client request was claimed by the provider".into(),
                            data: None,
                        };
                        host.refuse(id, error).await;
                    } else if host.is_native(method) {
                        host.serve_native(id, method, params).await;
                    } else {
                        unsurfaced.push(id.clone());
                    }
                }
            }
        }
    }
    if lagged {
        process.background_changed.notify_one();
    }
    recover_interactive(svc, session, epoch, &unsurfaced).await;
    if session
        .prompts_cancelled
        .load(std::sync::atomic::Ordering::Acquire)
    {
        host.note_unsent(super::super::prompt_answers::cancel_pending(svc, session, process).await);
    }
    bookkeeping::settle(svc, session, process, epoch, failed, turn_ended, newest).await;
    Step::Continue
}

/// Keeps the frames the reducer may see and records every request as pending before it runs.
async fn admit(
    host: &Host<'_>,
    frames: Vec<RuntimeFrame>,
    sequences: Vec<u64>,
) -> (Vec<RuntimeFrame>, Vec<u64>) {
    let session = host.session;
    let mut admitted = Vec::new();
    let mut admitted_sequences = Vec::new();
    for (frame, sequence) in frames.into_iter().zip(sequences) {
        match &frame {
            RuntimeFrame::Notification { method, params } => {
                #[cfg(debug_assertions)]
                if method == "prompt/suggestionDiagnostic" {
                    let diag_tab_id = session.context.lock().tab_id.clone();
                    crate::service::prompt_suggestions::record_native_sdk_diagnostic(
                        host.svc,
                        &diag_tab_id,
                        params,
                    );
                    continue;
                }
                if method == "host/debug" {
                    log::debug!(
                        "[agent-runtime] {}: {}",
                        session.provider,
                        params["message"]
                    );
                    continue;
                }
                if !host
                    .capability
                    .notification_methods
                    .iter()
                    .any(|declared| declared == method)
                {
                    continue;
                }
            }
            RuntimeFrame::Request {
                request_id,
                method,
                params,
            } => {
                if !hold_request(session, request_id, method, params) {
                    if host.keeps_requests() {
                        log::debug!("[runtime-prompt] request={request_id:?} left pending at host admission limit");
                    } else {
                        let sent =
                            super::reply_unhandled(&host.process.client, request_id, -32601).await;
                        host.note_unsent(sent);
                    }
                    continue;
                }
            }
        }
        admitted.push(frame);
        admitted_sequences.push(sequence);
    }
    (admitted, admitted_sequences)
}

fn hold_request(
    session: &Session,
    request_id: &RpcId,
    method: &str,
    params: &serde_json::Value,
) -> bool {
    let mut pending = session.prompts.lock();
    if super::outstanding_bound_exceeded(pending.len()) || pending.contains_key(request_id) {
        return false;
    }
    pending.insert(
        request_id.clone(),
        engine::OutstandingRequest {
            request: PendingRuntimeRequest {
                request_id: request_id.clone(),
                method: method.to_string(),
                params: params.clone(),
            },
            prompt: None,
            permission: None,
        },
    );
    true
}

async fn recover_interactive(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    ids: &[RpcId],
) {
    if ids.is_empty() {
        return;
    }
    let context = session.context.lock().clone();
    if context.epoch != epoch || engine::validate_binding(svc, session).is_err() {
        return;
    }
    let Some(adapter) = session.adapter.lock().clone() else {
        return;
    };
    let state = session.hook_state.lock().clone();
    let frames = {
        let pending = session.prompts.lock();
        ids.iter()
            .filter_map(|id| {
                let request = &pending.get(id)?.request;
                Some(RuntimeFrame::Request {
                    request_id: request.request_id.clone(),
                    method: request.method.clone(),
                    params: request.params.clone(),
                })
            })
            .collect::<Vec<_>>()
    };
    if frames.is_empty() {
        return;
    }
    let invocation = session.invocation.lock().clone();
    let reduction = codeterm_plugin::provider_account::scope(
        invocation,
        tokio::time::timeout(
            RUNTIME_HOOK_DEADLINE,
            adapter.runtime_reduce(&context, &state, &frames),
        ),
    )
    .await;
    if let Ok(Ok(reduced)) = reduction {
        let events: Vec<_> = reduced
            .events
            .into_iter()
            .filter(|event| {
                matches!(event,
                    AgentRuntimeEvent::Prompt { request_id, .. } if ids.contains(request_id)
                )
            })
            .collect();
        let all_surfaced = ids
            .iter()
            .all(|id| super::unmapped_request_error(&context, id, &events).is_none());
        let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
        if !events.is_empty()
            && super::super::model::validated_state_bytes(&reduced.state).is_ok()
            && super::apply::publish_live_events(svc, session, epoch, events, at)
                .await
                .is_ok()
        {
            if session.context.lock().epoch == epoch {
                *session.hook_state.lock() = reduced.state;
            }
            if all_surfaced {
                return;
            }
        }
    }
    log::debug!(
        "[runtime-prompt] tab={} epoch={epoch} interactive requests left pending after recovery",
        context.tab_id
    );
    if session.context.lock().epoch == epoch && engine::validate_binding(svc, session).is_ok() {
        bookkeeping::tell_in_turn(
            svc,
            session,
            "The agent asked something that Domios could not show, so it may keep waiting. Stop it, then tell it how to go on.",
        );
    }
}
