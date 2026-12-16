use super::super::engine::{self, Session};
use super::super::model::RuntimeFailure;
use super::super::process::Process;
use super::bookkeeping::{self, Step};
use super::reduce::{requests, Host, Outcome};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Bounds isolating a bad frame when every attempt runs into the hook deadline.
const ISOLATION_BUDGET: Duration = Duration::from_secs(15);
/// Coalescing window for active streaming text/output deltas after the first visible delta.
pub(super) const DELTA_COALESCE_WINDOW: Duration = Duration::from_millis(24);
/// Quiet gap after which the next streaming delta flushes immediately with zero added latency.
pub(super) const DELTA_QUIET_RESET: Duration = Duration::from_millis(48);

pub(super) fn is_coalescable_delta_frame(frame: &RuntimeFrame) -> bool {
    let RuntimeFrame::Notification { method, params } = frame else {
        return false;
    };
    if method.ends_with("/delta") || method.ends_with("Delta") {
        return true;
    }
    if matches!(
        params
            .pointer("/update/sessionUpdate")
            .and_then(serde_json::Value::as_str),
        Some("agent_message_chunk" | "agent_thought_chunk")
    ) {
        return true;
    }
    params.get("type").and_then(serde_json::Value::as_str) == Some("message.part.delta")
}

pub(super) fn is_coalescable_delta(entry: &super::super::rpc::Ingress) -> bool {
    entry.frame.as_ref().is_some_and(is_coalescable_delta_frame)
}

#[derive(Default)]
pub(super) struct DeltaCoalescer {
    last_delta_flush: Option<tokio::time::Instant>,
}

impl DeltaCoalescer {
    pub(super) fn should_hold(
        &self,
        frames: &[super::super::rpc::Ingress],
        cap: usize,
        now: tokio::time::Instant,
    ) -> bool {
        if frames.is_empty() || frames.len() >= cap || !frames.iter().all(is_coalescable_delta) {
            return false;
        }
        self.last_delta_flush
            .is_some_and(|last| now.saturating_duration_since(last) < DELTA_QUIET_RESET)
    }

    pub(super) fn note_flushed(&mut self, deltas_only: bool, now: tokio::time::Instant) {
        self.last_delta_flush = deltas_only.then_some(now);
    }
}

pub(super) async fn collect_delta_window(
    mut frames: Vec<super::super::rpc::Ingress>,
    events: &mut tokio::sync::broadcast::Receiver<super::super::rpc::Ingress>,
    ended: &mut tokio::sync::watch::Receiver<Option<RuntimeFailure>>,
    exited: &mut tokio::sync::watch::Receiver<Option<RuntimeFailure>>,
    cap: usize,
    window: Duration,
) -> Drained<super::super::rpc::Ingress> {
    let deadline = tokio::time::Instant::now() + window;
    let mut lagged = false;
    while frames.len() < cap {
        if ended.borrow().is_some() || exited.borrow().is_some() {
            break;
        }
        let sleep = tokio::time::sleep_until(deadline);
        tokio::pin!(sleep);
        let next = tokio::select! {
            biased;
            event = events.recv() => event,
            _ = ended.changed() => break,
            _ = exited.changed() => break,
            _ = &mut sleep => break,
        };
        match next {
            Ok(entry) => {
                let mut hit_boundary = !is_coalescable_delta(&entry);
                frames.push(entry);
                while frames.len() < cap {
                    match events.try_recv() {
                        Ok(more) => {
                            hit_boundary |= !is_coalescable_delta(&more);
                            frames.push(more);
                        }
                        Err(tokio::sync::broadcast::error::TryRecvError::Empty) => break,
                        Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {
                            lagged = true;
                            return Drained::Ready { frames, lagged };
                        }
                        Err(tokio::sync::broadcast::error::TryRecvError::Closed) => {
                            return Drained::Closed { frames };
                        }
                    }
                }
                if hit_boundary {
                    break;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                lagged = true;
                break;
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                return Drained::Closed { frames };
            }
        }
    }
    Drained::Ready { frames, lagged }
}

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
            outlives_turn: false,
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

#[cfg(test)]
mod delta_tests {
    use super::*;
    use crate::service::agent_runtime::rpc::Ingress;

    fn delta(seq: u64, text: &str) -> Ingress {
        Ingress {
            sequence: seq,
            frame: Some(RuntimeFrame::Notification {
                method: "item/agentMessage/delta".into(),
                params: serde_json::json!({ "delta": text }),
            }),
        }
    }

    fn notification(seq: u64, method: &str, params: serde_json::Value) -> Ingress {
        Ingress {
            sequence: seq,
            frame: Some(RuntimeFrame::Notification {
                method: method.into(),
                params,
            }),
        }
    }

    fn request(seq: u64, method: &str) -> Ingress {
        Ingress {
            sequence: seq,
            frame: Some(RuntimeFrame::Request {
                request_id: RpcId::String(format!("req-{seq}")),
                method: method.into(),
                params: serde_json::json!({}),
            }),
        }
    }

    #[test]
    fn delta_classifier_coalesces_only_streaming_deltas_and_flushes_all_boundaries() {
        assert!(is_coalescable_delta(&delta(1, "a")));
        assert!(is_coalescable_delta(&notification(
            2,
            "item/delta",
            serde_json::json!({"text": "b"})
        )));
        assert!(is_coalescable_delta(&notification(
            3,
            "item/commandExecution/outputDelta",
            serde_json::json!({"delta": "c"})
        )));
        assert!(is_coalescable_delta(&notification(
            4,
            "session/update",
            serde_json::json!({"update": {"sessionUpdate": "agent_message_chunk"}})
        )));
        assert!(is_coalescable_delta(&notification(
            5,
            "session/update",
            serde_json::json!({"update": {"sessionUpdate": "agent_thought_chunk"}})
        )));
        assert!(is_coalescable_delta(&notification(
            6,
            "http/event",
            serde_json::json!({"type": "message.part.delta"})
        )));

        // Boundaries must never be held.
        assert!(!is_coalescable_delta(&notification(
            7,
            "turn/completed",
            serde_json::json!({})
        )));
        assert!(!is_coalescable_delta(&notification(
            8,
            "item/started",
            serde_json::json!({})
        )));
        assert!(!is_coalescable_delta(&notification(
            9,
            "item/completed",
            serde_json::json!({})
        )));
        assert!(!is_coalescable_delta(&notification(
            10,
            "session/update",
            serde_json::json!({"update": {"sessionUpdate": "tool_call"}})
        )));
        assert!(!is_coalescable_delta(&notification(
            11,
            "session/update",
            serde_json::json!({"update": {"sessionUpdate": "user_message_chunk"}})
        )));
        assert!(!is_coalescable_delta(&notification(
            12,
            "http/event",
            serde_json::json!({"type": "message.part.updated"})
        )));
        assert!(!is_coalescable_delta(&request(13, "item/requestApproval")));
        assert!(!is_coalescable_delta(&Ingress {
            sequence: 14,
            frame: None,
        }));
    }

    #[tokio::test(start_paused = true)]
    async fn streaming_deltas_flush_first_char_at_once_batch_burst_and_flush_boundaries_in_order() {
        let (tx, mut rx) = tokio::sync::broadcast::channel::<Ingress>(128);
        let (_ended_tx, mut ended_rx) = tokio::sync::watch::channel::<Option<RuntimeFailure>>(None);
        let (_exited_tx, mut exited_rx) =
            tokio::sync::watch::channel::<Option<RuntimeFailure>>(None);
        let start = tokio::time::Instant::now();

        let producer = tokio::spawn(async move {
            // 30 deltas spaced 2ms apart (t = 0..58ms), then turn/completed at t = 60ms.
            for seq in 1..=30u64 {
                let _ = tx.send(delta(seq, &format!("{seq},")));
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let _ = tx.send(notification(31, "turn/completed", serde_json::json!({})));

            // Quiet period (> DELTA_QUIET_RESET = 48ms), then a new delta + approval request 4ms later.
            tokio::time::sleep(Duration::from_millis(60)).await;
            let _ = tx.send(delta(32, "after-quiet,"));
            tokio::time::sleep(Duration::from_millis(2)).await;
            let _ = tx.send(delta(33, "before-prompt,"));
            tokio::time::sleep(Duration::from_millis(2)).await;
            let _ = tx.send(request(34, "item/requestApproval"));
            drop(tx);
        });

        let mut coalescer = DeltaCoalescer::default();
        let mut batches: Vec<(Duration, Vec<u64>)> = Vec::new();
        let mut text = String::new();

        loop {
            let first = match rx.try_recv() {
                Ok(frame) => Poll::Frame(frame),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => match rx.recv().await {
                    Ok(frame) => Poll::Frame(frame),
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => Poll::Lagged,
                },
                Err(tokio::sync::broadcast::error::TryRecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => Poll::Lagged,
            };
            let drained = drain_ready(
                first,
                || match rx.try_recv() {
                    Ok(frame) => Poll::Frame(frame),
                    Err(tokio::sync::broadcast::error::TryRecvError::Empty) => Poll::Empty,
                    Err(tokio::sync::broadcast::error::TryRecvError::Closed) => Poll::Closed,
                    Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => Poll::Lagged,
                },
                MAX_RUNTIME_BATCH,
            );
            let drained = match drained {
                Drained::Ready {
                    frames,
                    lagged: false,
                } if coalescer.should_hold(
                    &frames,
                    MAX_RUNTIME_BATCH,
                    tokio::time::Instant::now(),
                ) =>
                {
                    collect_delta_window(
                        frames,
                        &mut rx,
                        &mut ended_rx,
                        &mut exited_rx,
                        MAX_RUNTIME_BATCH,
                        DELTA_COALESCE_WINDOW,
                    )
                    .await
                }
                other => other,
            };
            let (frames, closed) = match drained {
                Drained::Ready { frames, .. } => (frames, false),
                Drained::Closed { frames } => (frames, true),
            };
            let deltas_only = !frames.is_empty() && frames.iter().all(is_coalescable_delta);
            let elapsed = tokio::time::Instant::now().saturating_duration_since(start);
            let seqs: Vec<u64> = frames.iter().map(|entry| entry.sequence).collect();
            for entry in &frames {
                if let Some(RuntimeFrame::Notification { params, .. }) = &entry.frame {
                    if let Some(chunk) = params.get("delta").and_then(serde_json::Value::as_str) {
                        text.push_str(chunk);
                    }
                }
            }
            batches.push((elapsed, seqs));
            coalescer.note_flushed(deltas_only, tokio::time::Instant::now());
            if closed {
                break;
            }
        }
        producer.await.unwrap();

        // 1. Exact order, zero loss, zero duplication across all 34 frames.
        let flattened: Vec<u64> = batches
            .iter()
            .flat_map(|(_, seqs)| seqs.iter().copied())
            .collect();
        assert_eq!(flattened, (1..=34).collect::<Vec<_>>());
        let mut expected_text: String = (1..=30).map(|n| format!("{n},")).collect();
        expected_text.push_str("after-quiet,before-prompt,");
        assert_eq!(text, expected_text);

        // 2. First delta of turn flushes immediately at t = 0ms (zero added latency).
        assert_eq!(batches[0].0, Duration::ZERO);
        assert_eq!(batches[0].1, vec![1]);

        // 3. Burst of 30 deltas + turn/completed collapses into <= 5 batches (vs 31 without batching),
        //    and turn/completed (seq 31) flushes immediately at its 60ms arrival time.
        let turn_done = batches
            .iter()
            .find(|(_, seqs)| seqs.contains(&31))
            .expect("turn/completed flushed");
        assert_eq!(turn_done.0, Duration::from_millis(60));
        let first_turn_batches = batches
            .iter()
            .take_while(|(_, seqs)| !seqs.contains(&32))
            .count();
        assert!(
            first_turn_batches <= 5,
            "expected <= 5 batched flushes for 31 frames, got {first_turn_batches}: {batches:?}"
        );

        // 4. First delta after quiet period flushes immediately (at 120ms), and the approval request
        //    at 124ms breaks the coalescing window at once without waiting 24ms.
        let after_quiet = batches
            .iter()
            .find(|(_, seqs)| seqs.contains(&32))
            .expect("post-quiet delta flushed");
        assert_eq!(after_quiet.0, Duration::from_millis(120));
        assert_eq!(after_quiet.1, vec![32]);
        let prompt_batch = batches
            .iter()
            .find(|(_, seqs)| seqs.contains(&34))
            .expect("approval request flushed");
        assert_eq!(prompt_batch.0, Duration::from_millis(124));
        assert_eq!(prompt_batch.1, vec![33, 34]);
    }
}
