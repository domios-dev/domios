use super::model::RuntimeFailure;
use codeterm_plugin::agent_runtime::{
    AgentRuntimeEnvelope, RpcCall, RpcFailure, RpcId, RuntimeFrame,
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{broadcast, mpsc, oneshot, watch},
};
pub(super) mod admission;
mod frame;
pub(super) mod http;
use admission::{admit, Admission, AdmissionInput};
use frame::{read_frame, Inbound, Origin, INBOUND_FRAME_LIMIT};

pub(super) const REPLY_LIMIT: Duration = Duration::from_secs(30);

pub type Reply = Result<Value, RpcFailure>;
struct Pending {
    reply: oneshot::Sender<Result<TurnReply, RuntimeFailure>>,
    witness: Option<Arc<WriteWitness>>,
}
type PendingResponse = oneshot::Receiver<Result<TurnReply, RuntimeFailure>>;
type WriteReceipt = oneshot::Receiver<Result<(), RuntimeFailure>>;

#[derive(Clone)]
pub(super) struct TurnReply {
    pub result: Reply,
    pub through: u64,
    pub received: u64,
}

pub(super) struct WriteWitness {
    boundary: AtomicU64,
    replied: AtomicU64,
    reply_fence: Mutex<Option<oneshot::Receiver<()>>>,
    admission: watch::Sender<Admission>,
}
impl Default for WriteWitness {
    fn default() -> Self {
        Self {
            boundary: AtomicU64::new(0),
            replied: AtomicU64::new(0),
            reply_fence: Mutex::new(None),
            admission: watch::channel(Admission::Pending).0,
        }
    }
}
impl WriteWitness {
    pub(super) fn after_sequence(&self) -> Option<u64> {
        self.boundary.load(Ordering::Acquire).checked_sub(1)
    }
    pub(super) fn reply_order(&self) -> Option<u64> {
        let order = self.replied.load(Ordering::Acquire);
        (order > 0).then_some(order)
    }
    fn record_reply(&self, order: u64) {
        self.replied.store(order, Ordering::Release);
    }
    #[cfg(test)]
    pub(super) fn record_reply_for_test(&self, order: u64) {
        self.record_reply(order);
    }
    pub(super) fn written(&self) -> bool {
        matches!(&*self.admission.borrow(), Admission::Written)
    }
    /// The request left the host and awaits its first proof of admission.
    pub(super) fn handed_off(&self) -> bool {
        matches!(&*self.admission.borrow(), Admission::HandedOff)
    }
    pub(super) fn admission(&self) -> watch::Receiver<Admission> {
        self.admission.subscribe()
    }
    fn begin(&self, sequence: u64) {
        self.boundary.store(sequence + 1, Ordering::Release);
    }
    #[cfg(test)]
    pub(super) fn hand_off_for_test(&self, sequence: u64) {
        self.begin(sequence);
        self.hand_off();
    }
    fn apply(&self, input: AdmissionInput) {
        self.admission
            .send_if_modified(|current| match admit(current, input) {
                Some(next) => {
                    *current = next;
                    true
                }
                None => false,
            });
    }
    fn hand_off(&self) {
        self.apply(AdmissionInput::HandOff);
    }
    /// Exact own-session echo of this request's prompt: admission proof independent of the reply.
    pub(super) fn own_echo(&self) {
        self.apply(AdmissionInput::OwnEcho);
    }
    /// The request's own reply already proved its write.
    pub(super) fn prove_written(&self) {
        self.begin(0);
        self.finish(Ok(()));
    }
    fn finish(&self, result: Result<(), RuntimeFailure>) {
        self.apply(match result {
            Ok(()) => AdmissionInput::Receipt,
            Err(reason) => AdmissionInput::Failed(reason),
        });
    }
    /// Waits until the request left the pending state: handed off, written or failed.
    pub(super) async fn wait_departed(&self) {
        let mut admission = self.admission.subscribe();
        while matches!(*admission.borrow_and_update(), Admission::Pending) {
            if admission.changed().await.is_err() {
                return;
            }
        }
    }
    pub(super) async fn wait(&self) -> Result<(), RuntimeFailure> {
        let mut admission = self.admission.subscribe();
        loop {
            match admission.borrow_and_update().clone() {
                Admission::Written => return Ok(()),
                Admission::Failed(reason) => return Err(reason),
                Admission::Pending | Admission::HandedOff => {}
            }
            admission
                .changed()
                .await
                .map_err(|_| RuntimeFailure::PipeEof)?;
        }
    }
}

struct WriteAttempt(Option<Arc<WriteWitness>>);
impl Drop for WriteAttempt {
    fn drop(&mut self) {
        if let Some(witness) = &self.0 {
            witness.finish(Err(RuntimeFailure::PipeEof));
        }
    }
}

pub(crate) type PrewriteGuard = Arc<dyn Fn() -> Result<(), RuntimeFailure> + Send + Sync>;

struct Write {
    text: String,
    guard: Option<PrewriteGuard>,
    written: oneshot::Sender<Result<(), RuntimeFailure>>,
    turn_write: Option<Arc<WriteWitness>>,
}

impl Write {
    fn begin(&self, client: &Client) -> Result<(), RuntimeFailure> {
        if let Some(reason) = self.guard.as_ref().and_then(|guard| guard().err()) {
            if matches!(
                reason,
                RuntimeFailure::WrittenAwaitingEvidence | RuntimeFailure::PrewriteRefused(_)
            ) {
                return Err(reason);
            }
            return Err(RuntimeFailure::PrewriteRefused(reason.to_string()));
        }
        if let Some(witness) = &self.turn_write {
            witness.begin(client.0.event_sequence.load(Ordering::Acquire));
        }
        Ok(())
    }

    fn hand_off(&self) {
        if let Some(witness) = &self.turn_write {
            witness.hand_off();
        }
    }

    fn finish(self, result: Result<(), RuntimeFailure>) {
        if let Some(witness) = &self.turn_write {
            witness.finish(result.clone());
        }
        let _ = self.written.send(result);
    }
}

#[derive(Clone)]
pub(super) struct Ingress {
    pub frame: Option<RuntimeFrame>,
    pub sequence: u64,
}

enum WireFrame {
    Event(RuntimeFrame),
    Response { id: RpcId, result: Reply },
}

struct State {
    closed: Option<RuntimeFailure>,
    pending: HashMap<RpcId, Pending>,
    reply_sequence: u64,
}
struct Inner {
    scoped_thread: Mutex<Option<String>>,
    envelope: Option<AgentRuntimeEnvelope>,
    trace_bound: AtomicBool,
    state: Mutex<State>,
    next_id: AtomicI64,
    outgoing: mpsc::Sender<Write>,
    events: broadcast::Sender<Ingress>,
    event_sequence: AtomicU64,
    initial_events: Mutex<Option<broadcast::Receiver<Ingress>>>,
    ended: watch::Sender<Option<RuntimeFailure>>,
    is_stdio: bool,
    reader_done: watch::Sender<Option<bool>>,
    admitted_turn: AtomicBool,
}

#[derive(Clone)]
pub struct Client(Arc<Inner>);

impl Client {
    #[cfg(any(test, feature = "test-support"))]
    pub fn attach<R, W>(reader: R, writer: W) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::attach_with_envelope(reader, writer, None)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn attach_with_envelope<R, W>(
        reader: R,
        writer: W,
        envelope: Option<AgentRuntimeEnvelope>,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::attach_redacted(reader, writer, envelope, String::new())
    }

    pub(super) fn attach_redacted<R, W>(
        reader: R,
        mut writer: W,
        envelope: Option<AgentRuntimeEnvelope>,
        credential: String,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (client, mut messages) = Self::channel_with_transport(envelope, 64, EVENT_BUFFER, true);
        let sender = client.clone();
        let mut ended = client.ended();
        crate::async_runtime::spawn(async move {
            loop {
                let text = tokio::select! {
                    _ = ended.changed() => break,
                    text = messages.recv() => match text {Some(text)=>text,None=>break},
                };
                let _attempt = WriteAttempt(text.turn_write.clone());
                if let Err(reason) = text.begin(&sender) {
                    text.finish(Err(reason));
                    continue;
                }
                let sent = tokio::select! {
                    _ = ended.changed() => break,
                    sent = tokio::time::timeout(Duration::from_secs(15), async {
                        writer.write_all(text.text.as_bytes()).await?;
                        writer.write_all(b"\n").await?;
                        writer.flush().await
                    }) => sent,
                };
                match sent {
                    Ok(Ok(())) => text.finish(Ok(())),
                    Ok(Err(error)) => {
                        let reason = RuntimeFailure::PipeFailure {
                            stream: "stdin".into(),
                            reason: error.to_string(),
                        };
                        text.finish(Err(reason.clone()));
                        sender.close(reason);
                        break;
                    }
                    Err(_) => {
                        text.finish(Err(RuntimeFailure::Deadline));
                        sender.close(RuntimeFailure::Deadline);
                        break;
                    }
                }
            }
        });
        let receiver = client.clone();
        let mut ended = client.ended();
        struct ReaderDoneGuard(Client);
        impl Drop for ReaderDoneGuard {
            fn drop(&mut self) {
                self.0.mark_reader_done(false);
            }
        }
        let done_guard = ReaderDoneGuard(receiver.clone());
        crate::async_runtime::spawn(async move {
            let _done_guard = done_guard;
            let mut reader = BufReader::new(reader);
            loop {
                if ended.borrow().is_some() {
                    break;
                }
                let inbound = tokio::select! { _ = ended.changed() => break, frame = read_frame(&mut reader) => frame };
                let eof = matches!(inbound, Ok(None));
                let frame = match inbound.and_then(|frame| frame.ok_or(RuntimeFailure::PipeEof)) {
                    Ok(Inbound::Text(text)) => {
                        match decode_redacted(&text, &credential) {
                            Ok(frame) => Ok(frame),
                            Err(reason) => {
                                let origin = frame::origin(text.as_bytes());
                                match receiver.skip_malformed(text.len(), origin, reason) {
                                    Ok(()) => continue,
                                    Err(reason) => Err(reason),
                                }
                            }
                        }
                    }
                    Ok(Inbound::Malformed { bytes, origin }) => {
                        let reason = RuntimeFailure::InvalidFrame("Line is not UTF-8".into());
                        match receiver.skip_malformed(bytes, origin, reason) {
                            Ok(()) => continue,
                            Err(reason) => Err(reason),
                        }
                    }
                    Ok(Inbound::Oversized(Some(id))) => Ok(WireFrame::Response {
                        id,
                        result: Err(response_too_large(
                            "stdio_frame",
                            INBOUND_FRAME_LIMIT,
                            "Runtime response exceeded the stdio frame limit. Request a smaller page when supported. If one history item is too large, use the provider's saved history to inspect it.",
                        )),
                    }),
                    Ok(Inbound::Oversized(None)) => {
                        receiver.note_stream_gap();
                        continue;
                    }
                    Err(error) => Err(error),
                };
                match frame {
                    Ok(frame) => {
                        if let Some(resume) = receiver.ingest_with_reply_fence(frame) {
                            tokio::select! {
                                biased;
                                _ = ended.changed() => break,
                                _ = resume => {},
                            }
                            if ended.borrow().is_some() {
                                break;
                            }
                        }
                    }
                    Err(error) => {
                        receiver.mark_reader_done(eof);
                        receiver.close(error);
                        break;
                    }
                }
            }
        });
        client
    }

    fn channel(
        envelope: Option<AgentRuntimeEnvelope>,
        queue: usize,
        capacity: usize,
    ) -> (Self, mpsc::Receiver<Write>) {
        Self::channel_with_transport(envelope, queue, capacity, false)
    }

    fn channel_with_transport(
        envelope: Option<AgentRuntimeEnvelope>,
        queue: usize,
        capacity: usize,
        is_stdio: bool,
    ) -> (Self, mpsc::Receiver<Write>) {
        let (outgoing, messages) = mpsc::channel(queue);
        let (events, initial_events) = broadcast::channel(capacity);
        let (ended, _) = watch::channel(None);
        let (reader_done, _) = watch::channel(None);
        let client = Self(Arc::new(Inner {
            scoped_thread: Mutex::new(None),
            envelope,
            trace_bound: AtomicBool::new(false),
            state: Mutex::new(State {
                closed: None,
                pending: HashMap::new(),
                reply_sequence: 0,
            }),
            next_id: AtomicI64::new(1),
            outgoing,
            event_sequence: AtomicU64::new(0),
            events,
            initial_events: Mutex::new(Some(initial_events)),
            ended,
            is_stdio,
            reader_done,
            admitted_turn: AtomicBool::new(false),
        }));
        (client, messages)
    }

    fn ingest(&self, frame: WireFrame) {
        let _ = self.ingest_with_reply_fence(frame);
    }

    fn ingest_with_reply_fence(&self, frame: WireFrame) -> Option<oneshot::Receiver<()>> {
        match frame {
            WireFrame::Response { id, result } => {
                let entry = {
                    let mut state = self.0.state.lock();
                    state.pending.remove(&id).map(|pending| {
                        state.reply_sequence += 1;
                        let received = state.reply_sequence;
                        if let Some(witness) = &pending.witness {
                            witness.record_reply(received);
                        }
                        let fence = pending
                            .witness
                            .as_ref()
                            .and_then(|witness| witness.reply_fence.lock().take());
                        (pending.reply, received, fence)
                    })
                };
                if let Some((reply, received, fence)) = entry {
                    if reply
                        .send(Ok(TurnReply {
                            result,
                            through: self.0.event_sequence.load(Ordering::Acquire),
                            received,
                        }))
                        .is_ok()
                    {
                        return fence;
                    }
                }
            }
            WireFrame::Event(frame) => {
                if self.0.trace_bound.load(Ordering::Relaxed) {
                    super::model::responsiveness::ingress(&frame);
                }
                let _ = self.0.events.send(Ingress {
                    frame: Some(frame),
                    sequence: self.0.event_sequence.fetch_add(1, Ordering::AcqRel) + 1,
                });
            }
        }
        None
    }

    pub(super) fn hold_turn_reply(&self, witness: &WriteWitness) -> Option<oneshot::Sender<()>> {
        if !self.0.is_stdio {
            return None;
        }
        let (resume, fence) = oneshot::channel();
        *witness.reply_fence.lock() = Some(fence);
        Some(resume)
    }

    /// Drops one unreadable line unless it may be a reply a caller still waits for.
    fn skip_malformed(
        &self,
        bytes: usize,
        origin: Origin,
        reason: RuntimeFailure,
    ) -> Result<(), RuntimeFailure> {
        // An error without an id answers a request this client cannot name.
        let origin = match reason {
            RuntimeFailure::ProtocolError { .. } => Origin::Unclear,
            _ => origin,
        };
        match origin {
            Origin::Reply(id) => {
                self.ingest(WireFrame::Response {
                    id,
                    result: Err(response_unreadable(bytes)),
                });
            }
            Origin::Unclear if !self.0.state.lock().pending.is_empty() => return Err(reason),
            Origin::Event | Origin::Unclear => self.note_stream_gap(),
            Origin::Unrelated => {
                log::debug!("[runtime-rpc] skipped {bytes} bytes outside the protocol");
                return Ok(());
            }
        }
        log::warn!("[runtime-rpc] skipped one malformed line of {bytes} bytes");
        Ok(())
    }

    fn note_stream_gap(&self) {
        let _ = self.0.events.send(Ingress {
            frame: None,
            sequence: self.0.event_sequence.fetch_add(1, Ordering::AcqRel) + 1,
        });
    }

    pub(super) fn trace_binding(&self, context: &codeterm_plugin::agent_runtime::RuntimeContext) {
        self.0.scoped_thread.lock().clone_from(&context.thread_id);
        self.0.trace_bound.store(
            super::model::responsiveness::context(context).is_some(),
            Ordering::Relaxed,
        );
    }

    pub fn ended(&self) -> watch::Receiver<Option<RuntimeFailure>> {
        self.0.ended.subscribe()
    }

    fn mark_reader_done(&self, clean: bool) {
        self.0.reader_done.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(clean);
            true
        });
    }

    /// Wait for the stdio reader to reach clean EOF up to `deadline`; non-stdio transports return `false`.
    pub(super) async fn wait_stdio_eof(&self, deadline: tokio::time::Instant) -> bool {
        if !self.0.is_stdio {
            return false;
        }
        let mut done = self.0.reader_done.subscribe();
        if let Some(clean) = *done.borrow_and_update() {
            return clean;
        }
        let outcome = tokio::time::timeout_at(deadline, async {
            while done.borrow_and_update().is_none() {
                done.changed().await.ok()?;
            }
            *done.borrow()
        })
        .await;
        outcome.ok().flatten().unwrap_or(false)
    }

    pub(in crate::service::agent_runtime) fn stdio_eof_clean(&self) -> bool {
        self.0.is_stdio && *self.0.reader_done.borrow() == Some(true)
    }
    #[cfg(any(test, feature = "test-support"))]
    pub async fn wait_for_subscriber_exit_for_test(&self) {
        self.0.events.closed().await;
    }
    pub(super) fn subscribe(&self) -> broadcast::Receiver<Ingress> {
        self.0
            .initial_events
            .lock()
            .take()
            .unwrap_or_else(|| self.0.events.subscribe())
    }
    pub fn close(&self, reason: RuntimeFailure) {
        let pending = {
            let mut state = self.0.state.lock();
            if state.closed.is_some() {
                return;
            }
            state.closed = Some(reason.clone());
            std::mem::take(&mut state.pending)
        };
        for (_, pending) in pending {
            let _ = pending.reply.send(Err(reason.clone()));
        }
        if self.0.trace_bound.swap(false, Ordering::Relaxed) {
            super::model::responsiveness::dispose();
        }
        self.0.ended.send_replace(Some(reason));
    }

    #[cfg(test)]
    pub(crate) async fn request_guarded(
        &self,
        call: &RpcCall,
        guard: Option<PrewriteGuard>,
    ) -> Result<Reply, RuntimeFailure> {
        self.request_within(call, guard, REPLY_LIMIT).await
    }

    pub(crate) async fn request_with_timeout(
        &self,
        call: &RpcCall,
        timeout: Duration,
    ) -> Result<Reply, RuntimeFailure> {
        self.request_within(call, None, timeout).await
    }

    pub(super) async fn request_within(
        &self,
        call: &RpcCall,
        guard: Option<PrewriteGuard>,
        timeout: Duration,
    ) -> Result<Reply, RuntimeFailure> {
        let (pending, received) = self.start_request(call, guard).await?;
        let result = tokio::time::timeout(timeout, received)
            .await
            .map_err(|_| RuntimeFailure::Deadline)?
            .map_err(|_| RuntimeFailure::PipeEof)?;
        drop(pending);
        readable(result?.result)
    }

    /// A launch is warm once one of its turn requests was admitted; until then the first prompt
    /// may wait on the runtime's own first-session setup.
    pub(super) fn warm(&self) -> bool {
        self.0.admitted_turn.load(Ordering::Acquire)
    }

    pub(super) async fn request_turn(
        &self,
        call: &RpcCall,
        guard: Option<PrewriteGuard>,
        anchor: Arc<WriteWitness>,
    ) -> Result<TurnReply, RuntimeFailure> {
        // The anchor's admission bounds a turn request, not its write receipt.
        let (pending, received, receipt) =
            match self.enqueue_request(call, guard, Some(anchor.clone())) {
                Ok(queued) => queued,
                Err(reason) => {
                    anchor.finish(Err(reason.clone()));
                    return Err(reason);
                }
            };
        let admitted = async {
            tokio::select! {
                result = anchor.wait() => result,
                receipt = receipt => match receipt {
                    Ok(_) => anchor.wait().await,
                    // A closing writer dropped this request unsent.
                    Err(_) => {
                        let reason = self.0.state.lock().closed.clone().unwrap_or(RuntimeFailure::PipeEof);
                        anchor.finish(Err(reason));
                        anchor.wait().await
                    }
                },
            }
        };
        let bound = admission::admission_bound(self.warm());
        match tokio::time::timeout(bound, admitted).await {
            Ok(Ok(())) => self.0.admitted_turn.store(true, Ordering::Release),
            Ok(Err(reason)) => return Err(reason),
            Err(_) => {
                anchor.finish(Err(RuntimeFailure::Deadline));
                if !anchor.written() {
                    return Err(RuntimeFailure::Deadline);
                }
            }
        }
        let result = received.await.map_err(|_| RuntimeFailure::PipeEof)?;
        drop(pending);
        result
    }

    async fn start_request(
        &self,
        call: &RpcCall,
        guard: Option<PrewriteGuard>,
    ) -> Result<(PendingRequest, PendingResponse), RuntimeFailure> {
        let (pending, received, receipt) = self.enqueue_request(call, guard, None)?;
        self.await_receipt(receipt).await?;
        Ok((pending, received))
    }

    fn enqueue_request(
        &self,
        call: &RpcCall,
        guard: Option<PrewriteGuard>,
        turn_write: Option<Arc<WriteWitness>>,
    ) -> Result<(PendingRequest, PendingResponse, WriteReceipt), RuntimeFailure> {
        let id = RpcId::Number(self.0.next_id.fetch_add(1, Ordering::Relaxed));
        let (reply, received) = oneshot::channel();
        {
            let mut state = self.0.state.lock();
            if let Some(reason) = &state.closed {
                return Err(reason.clone());
            }
            state.pending.insert(
                id.clone(),
                Pending {
                    reply,
                    witness: turn_write.clone(),
                },
            );
        }
        let pending = PendingRequest {
            client: self.clone(),
            id: id.clone(),
        };
        let receipt = self.enqueue(
            json!({"id":id,"method":call.method,"params":call.params}),
            guard,
            turn_write,
        )?;
        Ok((pending, received, receipt))
    }

    pub async fn notify(&self, call: &RpcCall) -> Result<(), RuntimeFailure> {
        self.queue(json!({"method":call.method,"params":call.params}))
            .await
    }
    pub(crate) async fn notify_guarded(
        &self,
        call: &RpcCall,
        guard: Option<PrewriteGuard>,
    ) -> Result<(), RuntimeFailure> {
        self.queue_guarded(json!({"method":call.method,"params":call.params}), guard)
            .await
    }
    pub async fn reply(&self, id: &RpcId, result: Reply) -> Result<(), RuntimeFailure> {
        self.queue(match result {
            Ok(result) => json!({"id":id,"result":result}),
            Err(error) => json!({"id":id,"error":error}),
        })
        .await
    }
    async fn queue(&self, frame: Value) -> Result<(), RuntimeFailure> {
        self.queue_guarded(frame, None).await
    }
    async fn queue_guarded(
        &self,
        frame: Value,
        guard: Option<PrewriteGuard>,
    ) -> Result<(), RuntimeFailure> {
        let receipt = self.enqueue(frame, guard, None)?;
        self.await_receipt(receipt).await
    }

    fn enqueue(
        &self,
        mut frame: Value,
        guard: Option<PrewriteGuard>,
        turn_write: Option<Arc<WriteWitness>>,
    ) -> Result<WriteReceipt, RuntimeFailure> {
        if let Some(reason) = self.0.state.lock().closed.clone() {
            return Err(reason);
        }
        if self.0.envelope == Some(AgentRuntimeEnvelope::Jsonrpc2) {
            frame["jsonrpc"] = json!("2.0");
        }
        let text = frame.to_string();
        if text.len() > OUTBOUND_FRAME_LIMIT {
            return Err(RuntimeFailure::InvalidFrame("Frame size limit".into()));
        }
        let (written, receipt) = oneshot::channel();
        self.0
            .outgoing
            .try_send(Write {
                text,
                guard,
                written,
                turn_write,
            })
            .map_err(|error| RuntimeFailure::PipeFailure {
                stream: "stdin".into(),
                reason: error.to_string(),
            })?;
        Ok(receipt)
    }

    async fn await_receipt(&self, receipt: WriteReceipt) -> Result<(), RuntimeFailure> {
        tokio::time::timeout(Duration::from_secs(15), receipt)
            .await
            .map_err(|_| RuntimeFailure::Deadline)?
            .map_err(|_| {
                self.0
                    .state
                    .lock()
                    .closed
                    .clone()
                    .unwrap_or(RuntimeFailure::PipeEof)
            })?
    }
}

struct PendingRequest {
    client: Client,
    id: RpcId,
}
impl Drop for PendingRequest {
    fn drop(&mut self) {
        self.client.0.state.lock().pending.remove(&self.id);
    }
}

const EVENT_BUFFER: usize = 8192;
const OUTBOUND_FRAME_LIMIT: usize = 16 * 1024 * 1024;
const RESPONSE_TOO_LARGE: i64 = -32010;
const RESPONSE_UNREADABLE: i64 = -32015;

fn response_unreadable(bytes: usize) -> RpcFailure {
    RpcFailure {
        code: RESPONSE_UNREADABLE,
        message: "Runtime reply could not be read".into(),
        data: Some(json!({"kind":"response_unreadable","bytes":bytes})),
    }
}

/// This host made the error itself: a reply arrived, but its content is lost.
pub(super) fn unreadable(error: &RpcFailure) -> bool {
    error
        .data
        .as_ref()
        .and_then(|data| data["kind"].as_str())
        .is_some_and(|kind| {
            [
                "response_unreadable",
                "response_too_large",
                "reply_lost_after_evidence",
            ]
            .contains(&kind)
        })
}

fn readable(reply: Reply) -> Result<Reply, RuntimeFailure> {
    match reply {
        Err(error) if error.code == RESPONSE_UNREADABLE && unreadable(&error) => {
            Err(RuntimeFailure::InvalidFrame(error.message))
        }
        reply => Ok(reply),
    }
}

fn response_too_large(boundary: &str, limit: usize, message: &str) -> RpcFailure {
    RpcFailure {
        code: RESPONSE_TOO_LARGE,
        message: message.into(),
        data: Some(json!({"kind":"response_too_large","boundary":boundary,"limitBytes":limit})),
    }
}

fn redact_value(value: &mut Value, credential: &str) {
    if credential.is_empty() {
        return;
    }
    match value {
        Value::String(text) => *text = text.replace(credential, "[redacted]"),
        Value::Array(values) => values
            .iter_mut()
            .for_each(|value| redact_value(value, credential)),
        Value::Object(values) => {
            let old = std::mem::take(values);
            for (key, mut value) in old {
                redact_value(&mut value, credential);
                values.insert(key.replace(credential, "[redacted]"), value);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
fn decode(text: &str) -> Result<WireFrame, RuntimeFailure> {
    decode_redacted(text, "")
}

fn decode_redacted(text: &str, credential: &str) -> Result<WireFrame, RuntimeFailure> {
    let mut parsed: Value = serde_json::from_str(text)
        .map_err(|error| RuntimeFailure::InvalidFrame(error.to_string()))?;
    redact_value(&mut parsed, credential);
    let value = parsed
        .as_object()
        .ok_or_else(|| RuntimeFailure::InvalidFrame("Frame must be an object".into()))?;
    if value.get("id") == Some(&Value::Null)
        && !value.contains_key("method")
        && !value.contains_key("result")
        && value.get("jsonrpc").is_none_or(|version| version == "2.0")
    {
        if let Some(error) = value.get("error") {
            let error: RpcFailure = serde_json::from_value(error.clone())
                .map_err(|error| RuntimeFailure::InvalidFrame(error.to_string()))?;
            return Err(RuntimeFailure::ProtocolError {
                code: error.code,
                message: error.message.chars().take(1024).collect(),
            });
        }
    }
    let id = value
        .get("id")
        .map(|id| serde_json::from_value(id.clone()))
        .transpose()
        .map_err(|error| RuntimeFailure::InvalidFrame(error.to_string()))?;
    if value.get("jsonrpc").is_some_and(|version| version != "2.0")
        || id.as_ref().is_some_and(|id| matches!(id, RpcId::Number(number) if number.unsigned_abs() > 9_007_199_254_740_991))
    {
        return Err(RuntimeFailure::InvalidFrame("Unsupported version or unsafe ID".into()));
    }
    if let Some(method) = value.get("method") {
        if value.contains_key("result") || value.contains_key("error") {
            return Err(RuntimeFailure::InvalidFrame("Ambiguous request".into()));
        }
        let method = method
            .as_str()
            .ok_or_else(|| RuntimeFailure::InvalidFrame("Method must be a string".into()))?
            .to_string();
        let params = value.get("params").cloned().unwrap_or(Value::Null);
        return Ok(match id {
            Some(request_id) => WireFrame::Event(RuntimeFrame::Request {
                request_id,
                method,
                params,
            }),
            None => WireFrame::Event(RuntimeFrame::Notification { method, params }),
        });
    }
    let id = id.ok_or_else(|| RuntimeFailure::InvalidFrame("Response id missing".into()))?;
    let result = match (value.get("result"), value.get("error")) {
        (Some(result), None) => Ok(result.clone()),
        (None, Some(error)) => Err(serde_json::from_value(error.clone())
            .map_err(|error| RuntimeFailure::InvalidFrame(error.to_string()))?),
        _ => return Err(RuntimeFailure::InvalidFrame("Ambiguous response".into())),
    };
    Ok(WireFrame::Response { id, result })
}

#[cfg(test)]
mod tests;
