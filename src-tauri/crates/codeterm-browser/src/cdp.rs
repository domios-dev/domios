use super::cdp_wire::{
    decode_document_incoming, decode_incoming, discard_value, encode_request, response_id,
    CdpEvent, EventFilter, Incoming, ProtocolError, SessionFilter,
};
use super::emulation_gate::{
    batch_access, gate_access, watchdog_verdict, EmulationGate, EmulationHold, GateAccess,
    Watchdog, Wire,
};
use super::launch::validate_loopback_endpoint;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

/// Full-page screenshots and AX trees are large; the cap is explicit so overflow is a logged error.
pub const MAX_MESSAGE_SIZE: usize = 64 * 1024 * 1024;
pub const CONNECT_DEADLINE: Duration = Duration::from_secs(10);
pub const COMMAND_DEADLINE: Duration = Duration::from_secs(30);
const SUBSCRIBER_CAPACITY: usize = 256;
const OUTGOING_CAPACITY: usize = 256;

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

pub fn websocket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_SIZE))
        .max_frame_size(Some(MAX_MESSAGE_SIZE))
}

#[derive(Clone, Debug, PartialEq)]
pub enum CdpError {
    Closed(String),
    Protocol(ProtocolError),
    Deadline(String),
    Malformed(String),
}

impl std::fmt::Display for CdpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Closed(reason) => write!(f, "CDP connection closed: {reason}"),
            Self::Protocol(error) => write!(f, "CDP error {}: {}", error.code, error.message),
            Self::Deadline(method) => write!(f, "CDP {method} got no reply before its deadline"),
            Self::Malformed(detail) => write!(f, "unexpected CDP reply: {detail}"),
        }
    }
}

type Reply = Result<Value, CdpError>;

struct PendingReply {
    sender: oneshot::Sender<Reply>,
    document: bool,
    held: Option<HeldEmulation>,
}

/// Outlives an abandoned caller until Chrome answers, its session detaches or the socket closes.
struct HeldEmulation {
    _hold: EmulationHold,
    session_id: Option<String>,
    wire: Arc<Wire>,
}

/// One writer batch; a held command's batch is skipped if its sender withdrew it first.
struct Outbound {
    messages: Vec<Message>,
    wire: Option<Arc<Wire>>,
}

impl From<Vec<Message>> for Outbound {
    fn from(messages: Vec<Message>) -> Self {
        Self {
            messages,
            wire: None,
        }
    }
}

struct Subscriber {
    id: u64,
    filter: EventFilter,
    sender: mpsc::Sender<Arc<CdpEvent>>,
    dropped: Arc<AtomicU64>,
}

#[derive(Default)]
struct State {
    pending: HashMap<u64, PendingReply>,
    subscribers: Vec<Subscriber>,
    closed: Option<String>,
    /// Sessions with an open JS dialog: their captures wait on the user, they are not wedged.
    dialogs: HashSet<String>,
}

struct Inner {
    endpoint: String,
    next_id: AtomicU64,
    next_subscriber: AtomicU64,
    state: Mutex<State>,
    outgoing: mpsc::Sender<Outbound>,
    closed: watch::Sender<Option<String>>,
    dialogs_changed: Arc<Notify>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.dialogs_changed.notify_waiters();
    }
}

struct PendingRequests {
    client: Weak<Inner>,
    ids: Vec<u64>,
}

impl Drop for PendingRequests {
    fn drop(&mut self) {
        if let Some(client) = self.client.upgrade() {
            let mut state = client.state.lock();
            for id in &self.ids {
                // A held command stays held once on the wire; still queued, it is withdrawn.
                if state.pending.get(id).is_some_and(|reply| {
                    reply.held.as_ref().is_none_or(|held| held.wire.withdraw())
                }) {
                    state.pending.remove(id);
                }
            }
        }
    }
}

impl Inner {
    async fn route(&self, incoming: Incoming) {
        match incoming {
            Incoming::Response { id, result } => {
                let reply = self.state.lock().pending.remove(&id);
                if let Some(reply) = reply {
                    if let Err(Ok(value)) = reply.sender.send(result.map_err(CdpError::Protocol)) {
                        discard_value(value);
                    }
                } else if let Ok(value) = result {
                    discard_value(value);
                }
            }
            Incoming::Event(event) => {
                self.track_dialogs(&event);
                if let Some(session_id) = detached_session(&event) {
                    self.release_session(session_id, "page session detached");
                }
                let event = Arc::new(event);
                self.fan_out(event.clone());
            }
        }
    }

    fn track_dialogs(&self, event: &CdpEvent) {
        let opened = match event.method.as_str() {
            "Page.javascriptDialogOpening" => true,
            "Page.javascriptDialogClosed" => false,
            _ if detached_session(event).is_some() => false,
            _ => return,
        };
        let Some(session_id) = detached_session(event).or(event.session_id.as_deref()) else {
            return;
        };
        let mut state = self.state.lock();
        if opened {
            state.dialogs.insert(session_id.to_string());
        } else if state.dialogs.remove(session_id) {
            drop(state);
            self.dialogs_changed.notify_waiters();
        }
    }

    /// Named profiles share one socket, so a detached session releases only its own holds.
    fn release_session(&self, session_id: &str, reason: &str) {
        let released: Vec<PendingReply> = {
            let mut state = self.state.lock();
            let ids: Vec<u64> = state
                .pending
                .iter()
                .filter(|(_, reply)| {
                    reply
                        .held
                        .as_ref()
                        .is_some_and(|held| held.session_id.as_deref() == Some(session_id))
                })
                .map(|(id, _)| *id)
                .collect();
            ids.iter()
                .filter_map(|id| state.pending.remove(id))
                .collect()
        };
        for reply in released {
            let _ = reply.sender.send(Err(CdpError::Closed(reason.to_string())));
        }
    }

    fn fan_out(&self, event: Arc<CdpEvent>) {
        let mut state = self.state.lock();
        state.subscribers.retain_mut(|subscriber| {
            if !subscriber.filter.matches(&event) {
                return true;
            }
            match subscriber.sender.try_send(event.clone()) {
                Ok(()) => true,
                Err(TrySendError::Full(_)) => {
                    let dropped = subscriber.dropped.fetch_add(1, Ordering::Relaxed) + 1;
                    if dropped.is_power_of_two() {
                        log::warn!(
                            "[browser-cdp] subscriber {} is behind; dropped {} events (latest {})",
                            subscriber.id,
                            dropped,
                            event.method
                        );
                    }
                    true
                }
                Err(TrySendError::Closed(_)) => false,
            }
        });
    }

    fn close(&self, reason: &str) {
        let pending = {
            let mut state = self.state.lock();
            if state.closed.is_some() {
                return;
            }
            state.closed = Some(reason.to_string());
            state.subscribers.clear();
            state.dialogs.clear();
            std::mem::take(&mut state.pending)
        };
        for (_, reply) in pending {
            let _ = reply.sender.send(Err(CdpError::Closed(reason.to_string())));
        }
        self.closed.send_replace(Some(reason.to_string()));
        self.dialogs_changed.notify_waiters();
    }
}

fn detached_session(event: &CdpEvent) -> Option<&str> {
    match event.method.as_str() {
        "Target.detachedFromTarget" => event.params.get("sessionId").and_then(Value::as_str),
        "Inspector.detached" => event.session_id.as_deref(),
        _ => None,
    }
}

/// A capture Chrome never answers would hold the gate forever. Detaching the session drops
/// Chrome's emulation handler with it; failing that, the socket closes. Never a silent release.
/// A capture behind an open JS dialog waits for the user, so the bound re-arms when it closes.
async fn abandon_wedged(
    inner: Weak<Inner>,
    dialogs_changed: Arc<Notify>,
    id: u64,
    session_id: Option<String>,
    mut at: Instant,
) {
    let owner = loop {
        tokio::time::sleep_until(at).await;
        let changed = dialogs_changed.notified();
        let Some(owner) = inner.upgrade() else {
            return;
        };
        let verdict = {
            let state = owner.state.lock();
            let Some(held) = state.pending.get(&id).and_then(|reply| reply.held.as_ref()) else {
                return;
            };
            let dialog_open = session_id
                .as_ref()
                .is_some_and(|session| state.dialogs.contains(session));
            watchdog_verdict(held.wire.on_wire(), dialog_open)
        };
        match verdict {
            Watchdog::Detach => break owner,
            Watchdog::AwaitDialog => {
                drop(owner);
                changed.await;
                at = Instant::now() + COMMAND_DEADLINE;
            }
            Watchdog::Withdraw => {
                let mut state = owner.state.lock();
                let withdrawn = state
                    .pending
                    .get(&id)
                    .and_then(|reply| reply.held.as_ref())
                    .is_some_and(|held| held.wire.withdraw());
                if withdrawn {
                    let unsent = state.pending.remove(&id);
                    drop(state);
                    drop(unsent);
                    return;
                }
                // The writer took it meanwhile: Chrome only now has it, so give it a full bound.
                at = Instant::now() + COMMAND_DEADLINE;
            }
        }
    };
    let Some(session_id) = session_id else {
        owner.close("an emulation-exclusive browser command never completed");
        return;
    };
    log::warn!("[browser-cdp] emulation-exclusive command {id} wedged; detaching {session_id}");
    let detach = encode_request(
        owner.next_id.fetch_add(1, Ordering::Relaxed),
        "Target.detachFromTarget",
        json!({ "sessionId": session_id }),
        None,
    );
    // Queued ahead of anything the release admits, so Chrome refuses that work on a dead session.
    match owner.outgoing.try_send(vec![Message::text(detach)].into()) {
        Ok(()) => {
            owner.release_session(&session_id, "page session detached after a wedged capture")
        }
        Err(_) => owner.close("could not detach a session wedged in a capture"),
    }
}

/// Browser-level CDP connection with flattened target sessions; owned by Rust, never the webview.
#[derive(Clone)]
struct SocketConnection(Arc<Inner>);

impl SocketConnection {
    pub async fn connect(endpoint: &str) -> Result<Self, String> {
        validate_loopback_endpoint(endpoint, &["ws"])?;
        let request = endpoint
            .into_client_request()
            .map_err(|error| format!("invalid CDP endpoint {endpoint}: {error}"))?;
        let (socket, _) = tokio::time::timeout(
            CONNECT_DEADLINE,
            tokio_tungstenite::connect_async_with_config(request, Some(websocket_config()), true),
        )
        .await
        .map_err(|_| format!("CDP connect to {endpoint} hit its deadline"))?
        .map_err(|error| format!("CDP connect to {endpoint} failed: {error}"))?;
        let (writer, reader) = socket.split();
        let (outgoing, messages) = mpsc::channel(OUTGOING_CAPACITY);
        let (closed, _) = watch::channel(None);
        let inner = Arc::new(Inner {
            endpoint: endpoint.to_string(),
            next_id: AtomicU64::new(1),
            next_subscriber: AtomicU64::new(1),
            state: Mutex::new(State::default()),
            outgoing,
            closed,
            dialogs_changed: Arc::default(),
        });
        tokio::spawn(write_loop(writer, messages, Arc::downgrade(&inner)));
        tokio::spawn(read_loop(reader, Arc::downgrade(&inner)));
        Ok(Self(inner))
    }

    pub fn endpoint(&self) -> &str {
        &self.0.endpoint
    }

    pub fn close_reason(&self) -> Option<String> {
        self.0.state.lock().closed.clone()
    }

    pub fn closed(&self) -> watch::Receiver<Option<String>> {
        self.0.closed.subscribe()
    }

    pub fn close(&self, reason: &str) {
        self.0.close(reason);
    }

    pub async fn send_to(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Reply {
        self.send_batch_to(session_id, vec![(method.to_string(), params)], deadline)
            .await
            .map(|mut replies| replies.remove(0))
    }

    async fn send_batch_to(
        &self,
        session_id: Option<&str>,
        commands: Vec<(String, Value)>,
        deadline: Duration,
    ) -> Result<Vec<Value>, CdpError> {
        self.dispatch(session_id, commands, deadline, None).await
    }

    async fn dispatch(
        &self,
        session_id: Option<&str>,
        commands: Vec<(String, Value)>,
        deadline: Duration,
        hold: Option<EmulationHold>,
    ) -> Result<Vec<Value>, CdpError> {
        let start = Instant::now();
        let until = start + deadline;
        let mut held = hold.map(|hold| HeldEmulation {
            _hold: hold,
            session_id: session_id.map(str::to_string),
            wire: Arc::default(),
        });
        let wire = held.as_ref().map(|held| held.wire.clone());
        let mut held_id = None;
        let mut ids = Vec::with_capacity(commands.len());
        let mut responses = Vec::with_capacity(commands.len());
        let mut messages = Vec::with_capacity(commands.len());
        {
            let mut state = self.0.state.lock();
            if let Some(reason) = &state.closed {
                return Err(CdpError::Closed(reason.clone()));
            }
            for (method, params) in commands {
                let id = self.0.next_id.fetch_add(1, Ordering::Relaxed);
                let (reply, response) = oneshot::channel();
                let entry_hold = held.take();
                if entry_hold.is_some() {
                    held_id = Some(id);
                }
                state.pending.insert(
                    id,
                    PendingReply {
                        sender: reply,
                        document: method == "DOM.getDocument",
                        held: entry_hold,
                    },
                );
                ids.push(id);
                responses.push((method.clone(), response));
                messages.push(Message::text(encode_request(
                    id, &method, params, session_id,
                )));
            }
        }
        let _pending = PendingRequests {
            client: Arc::downgrade(&self.0),
            ids,
        };
        async {
            let outbound = Outbound { messages, wire };
            let queued = tokio::time::timeout_at(until, self.0.outgoing.send(outbound))
                .await
                .map_err(|_| CdpError::Deadline("input batch queue".into()))
                .and_then(|sent| {
                    sent.map_err(|_| {
                        CdpError::Closed(
                            self.close_reason()
                                .unwrap_or_else(|| "writer stopped".into()),
                        )
                    })
                });
            if let Err(error) = queued {
                // Chrome never saw the command, so its emulation is untouched.
                if let Some(id) = held_id {
                    let unsent = self.0.state.lock().pending.remove(&id);
                    drop(unsent);
                }
                return Err(error);
            }
            if let Some(id) = held_id {
                tokio::spawn(abandon_wedged(
                    Arc::downgrade(&self.0),
                    self.0.dialogs_changed.clone(),
                    id,
                    session_id.map(str::to_string),
                    start + deadline.max(COMMAND_DEADLINE),
                ));
            }
            futures_util::future::try_join_all(responses.into_iter().map(
                |(method, response)| async move {
                    tokio::time::timeout_at(until, response)
                        .await
                        .map_err(|_| CdpError::Deadline(method))?
                        .map_err(|_| {
                            CdpError::Closed(
                                self.close_reason()
                                    .unwrap_or_else(|| "reply dropped".into()),
                            )
                        })?
                },
            ))
            .await
        }
        .await
    }

    pub fn subscribe(&self, filter: EventFilter) -> EventStream {
        let id = self.0.next_subscriber.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel(SUBSCRIBER_CAPACITY);
        let dropped = Arc::new(AtomicU64::new(0));
        let mut state = self.0.state.lock();
        if state.closed.is_none() {
            state.subscribers.push(Subscriber {
                id,
                filter,
                sender,
                dropped: dropped.clone(),
            });
        }
        EventStream {
            dropped,
            receiver,
            id,
            client: Arc::downgrade(&self.0),
        }
    }
}

#[async_trait::async_trait]
pub trait CdpConnection: Send + Sync {
    fn endpoint(&self) -> &str;
    fn closed(&self) -> watch::Receiver<Option<String>>;
    fn close(&self, reason: &str);
    fn subscribe(&self, filter: EventFilter) -> EventStream;
    async fn send_to(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Reply;
    async fn send_batch_to(
        &self,
        session_id: Option<&str>,
        commands: Vec<(String, Value)>,
        deadline: Duration,
    ) -> Result<Vec<Value>, CdpError> {
        futures_util::future::try_join_all(
            commands.into_iter().map(|(method, params)| async move {
                self.send_to(session_id, &method, params, deadline).await
            }),
        )
        .await
    }
    /// One emulation-exclusive command; `hold` must outlive Chrome's work, not the caller's wait.
    async fn send_holding(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        deadline: Duration,
        hold: EmulationHold,
    ) -> Reply {
        let _hold = hold;
        self.send_to(session_id, method, params, deadline).await
    }
}

#[async_trait::async_trait]
impl CdpConnection for SocketConnection {
    fn endpoint(&self) -> &str {
        self.endpoint()
    }
    fn closed(&self) -> watch::Receiver<Option<String>> {
        self.closed()
    }
    fn close(&self, reason: &str) {
        self.close(reason);
    }
    fn subscribe(&self, filter: EventFilter) -> EventStream {
        self.subscribe(filter)
    }
    async fn send_to(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Reply {
        self.send_to(session_id, method, params, deadline).await
    }
    async fn send_batch_to(
        &self,
        session_id: Option<&str>,
        commands: Vec<(String, Value)>,
        deadline: Duration,
    ) -> Result<Vec<Value>, CdpError> {
        SocketConnection::send_batch_to(self, session_id, commands, deadline).await
    }
    async fn send_holding(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        deadline: Duration,
        hold: EmulationHold,
    ) -> Reply {
        self.dispatch(
            session_id,
            vec![(method.to_string(), params)],
            deadline,
            Some(hold),
        )
        .await
        .map(|mut replies| replies.remove(0))
    }
}

#[derive(Clone)]
pub struct CdpClient(Arc<dyn CdpConnection>);

impl CdpClient {
    pub(crate) fn same_connection(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
    pub async fn connect(endpoint: &str) -> Result<Self, String> {
        Ok(Self::from_connection(Arc::new(
            SocketConnection::connect(endpoint).await?,
        )))
    }

    pub fn from_connection(connection: Arc<dyn CdpConnection>) -> Self {
        Self(connection)
    }
    pub fn endpoint(&self) -> &str {
        self.0.endpoint()
    }
    pub fn closed(&self) -> watch::Receiver<Option<String>> {
        self.0.closed()
    }
    pub fn close_reason(&self) -> Option<String> {
        self.closed().borrow().clone()
    }
    pub fn close(&self, reason: &str) {
        self.0.close(reason);
    }
    pub fn subscribe(&self, filter: EventFilter) -> EventStream {
        self.0.subscribe(filter)
    }
    pub async fn send(&self, method: &str, params: Value) -> Reply {
        self.send_to(None, method, params, COMMAND_DEADLINE).await
    }
    pub async fn send_to(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Reply {
        self.0.send_to(session_id, method, params, deadline).await
    }
    /// Flattened session: page commands share this socket and carry `sessionId`.
    pub async fn attach_page(&self, target_id: &str) -> Result<PageChannel, CdpError> {
        let result = self
            .send(
                "Target.attachToTarget",
                json!({ "targetId": target_id, "flatten": true }),
            )
            .await?;
        let session_id = result
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| CdpError::Malformed("attachToTarget returned no sessionId".into()))?;
        Ok(PageChannel::new(
            self.clone(),
            session_id.to_string(),
            target_id.to_string(),
        ))
    }
}

async fn write_loop(
    mut writer: futures_util::stream::SplitSink<Socket, Message>,
    mut messages: mpsc::Receiver<Outbound>,
    inner: Weak<Inner>,
) {
    let Some(mut closed) = inner.upgrade().map(|inner| inner.closed.subscribe()) else {
        return;
    };
    loop {
        let message = tokio::select! {
            _ = closed.wait_for(Option::is_some) => break,
            message = messages.recv() => match message {
                Some(message) => message,
                None => break,
            },
        };
        if message
            .wire
            .as_ref()
            .is_some_and(|wire| !wire.claim_for_write())
        {
            continue;
        }
        let written = async {
            for part in message.messages {
                writer.feed(part).await?;
            }
            writer.flush().await
        }
        .await;
        if let Err(error) = written {
            log::warn!("[browser-cdp] write error (domios -> chrome): {error}");
            if let Some(inner) = inner.upgrade() {
                inner.close(&format!("CDP write error (domios -> chrome): {error}"));
            }
            break;
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), writer.close()).await;
}

async fn read_loop(mut reader: futures_util::stream::SplitStream<Socket>, inner: Weak<Inner>) {
    let Some(mut closed) = inner.upgrade().map(|inner| inner.closed.subscribe()) else {
        return;
    };
    let reason = loop {
        let message = tokio::select! {
            _ = closed.wait_for(Option::is_some) => break None,
            message = reader.next() => message,
        };
        let Some(owner) = inner.upgrade() else {
            break None;
        };
        match message {
            Some(Ok(Message::Text(text))) => {
                let document = response_id(&text).ok().flatten().is_some_and(|id| {
                    owner
                        .state
                        .lock()
                        .pending
                        .get(&id)
                        .is_some_and(|reply| reply.document)
                });
                let decoded = if document {
                    decode_document_incoming(text.to_string()).await
                } else {
                    decode_incoming(&text)
                };
                match decoded {
                    Ok(incoming) => owner.route(incoming).await,
                    Err(error) => {
                        log::warn!("[browser-cdp] undecodable message (chrome -> domios): {error}");
                        match response_id(&text) {
                            Ok(Some(id)) => {
                                let reply = owner.state.lock().pending.remove(&id);
                                if let Some(reply) = reply {
                                    let _ = reply.sender.send(Err(CdpError::Malformed(format!(
                                        "response {id} could not be decoded: {error}"
                                    ))));
                                }
                            }
                            Ok(None) => {}
                            Err(envelope_error) => break Some(envelope_error),
                        }
                    }
                }
            }
            Some(Ok(Message::Ping(payload))) => {
                let _ = owner.outgoing.try_send(vec![Message::Pong(payload)].into());
            }
            Some(Ok(Message::Close(frame))) => {
                break Some(format!("chrome closed the CDP socket ({frame:?})"));
            }
            Some(Ok(_)) => {}
            Some(Err(error)) => {
                if matches!(error, WsError::Capacity(_)) {
                    log::error!("[browser-cdp] message over {MAX_MESSAGE_SIZE} bytes (chrome -> domios): {error}");
                } else {
                    log::warn!("[browser-cdp] read error (chrome -> domios): {error}");
                }
                break Some(format!("CDP read error (chrome -> domios): {error}"));
            }
            None => break Some("CDP socket ended (chrome -> domios)".to_string()),
        }
    };
    if let (Some(reason), Some(inner)) = (reason, inner.upgrade()) {
        inner.close(&reason);
    }
}

/// Dropping the stream unsubscribes it.
pub struct EventStream {
    dropped: Arc<AtomicU64>,
    receiver: mpsc::Receiver<Arc<CdpEvent>>,
    id: u64,
    client: Weak<Inner>,
}

impl EventStream {
    pub fn has_lost_events(&self) -> bool {
        self.dropped.load(Ordering::Relaxed) != 0
    }
    pub fn try_recv(&mut self) -> Result<Arc<CdpEvent>, mpsc::error::TryRecvError> {
        self.receiver.try_recv()
    }

    pub fn is_closed(&self) -> bool {
        self.receiver.is_closed()
    }
    pub fn from_receiver(receiver: mpsc::Receiver<Arc<CdpEvent>>) -> Self {
        Self {
            dropped: Arc::new(AtomicU64::new(0)),
            receiver,
            id: 0,
            client: Weak::new(),
        }
    }

    /// `None` once the connection closed.
    pub async fn recv(&mut self) -> Option<Arc<CdpEvent>> {
        self.receiver.recv().await
    }
}

impl Drop for EventStream {
    fn drop(&mut self) {
        if let Some(inner) = self.client.upgrade() {
            inner
                .state
                .lock()
                .subscribers
                .retain(|subscriber| subscriber.id != self.id);
        }
    }
}

async fn wait_gate<T>(
    entry: impl std::future::Future<Output = T>,
    until: Instant,
    method: &str,
) -> Result<T, CdpError> {
    tokio::time::timeout_at(until, entry)
        .await
        .map_err(|_| CdpError::Deadline(method.to_string()))
}

fn remaining(until: Instant) -> Duration {
    until.saturating_duration_since(Instant::now())
}

/// A CDP handle bound to one page session: the only surface a plugin is granted.
#[derive(Clone)]
pub struct PageChannel {
    client: CdpClient,
    session_id: String,
    target_id: String,
    emulation_gate: EmulationGate,
}

impl PageChannel {
    fn new(client: CdpClient, session_id: String, target_id: String) -> Self {
        Self {
            client,
            session_id,
            target_id,
            emulation_gate: EmulationGate::default(),
        }
    }

    /// Every capture, metrics change and input on this session passes the emulation gate; the
    /// wait and the reply share one deadline.
    async fn send_gated(
        &self,
        access: GateAccess,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Reply {
        let until = Instant::now() + deadline;
        let session = Some(self.session_id.as_str());
        match access {
            GateAccess::Shared => {
                let _input = wait_gate(self.emulation_gate.shared(), until, method).await?;
                self.client
                    .send_to(session, method, params, remaining(until))
                    .await
            }
            GateAccess::Exclusive => {
                let hold = wait_gate(self.emulation_gate.exclusive(), until, method).await?;
                self.client
                    .0
                    .send_holding(session, method, params, remaining(until), hold)
                    .await
            }
        }
    }

    pub fn same_page(&self, other: &Self) -> bool {
        self.client.same_connection(&other.client)
            && self.session_id == other.session_id
            && self.target_id == other.target_id
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn target_id(&self) -> &str {
        &self.target_id
    }

    pub fn client(&self) -> &CdpClient {
        &self.client
    }

    pub async fn send(&self, method: &str, params: Value) -> Reply {
        self.send_with_deadline(method, params, COMMAND_DEADLINE)
            .await
    }

    /// Pipelined in order. Captures and metrics changes never pipeline: they go through `send`.
    pub async fn send_batch(&self, commands: Vec<(&str, Value)>) -> Result<Vec<Value>, CdpError> {
        let access = batch_access(commands.iter().map(|(method, _)| *method));
        if access == Some(GateAccess::Exclusive) {
            return Err(CdpError::Malformed(
                "captures and device-metrics changes cannot be batched".into(),
            ));
        }
        let commands = commands
            .into_iter()
            .map(|(method, params)| (method.to_string(), params))
            .collect();
        let session = Some(self.session_id.as_str());
        let Some(GateAccess::Shared) = access else {
            return self
                .client
                .0
                .send_batch_to(session, commands, COMMAND_DEADLINE)
                .await;
        };
        let until = Instant::now() + COMMAND_DEADLINE;
        let _input = wait_gate(self.emulation_gate.shared(), until, "Input batch").await?;
        self.client
            .0
            .send_batch_to(session, commands, remaining(until))
            .await
    }

    pub async fn send_with_deadline(
        &self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Reply {
        match gate_access(method) {
            None => {
                self.client
                    .send_to(Some(&self.session_id), method, params, deadline)
                    .await
            }
            Some(access) => self.send_gated(access, method, params, deadline).await,
        }
    }

    pub async fn send_browser(&self, method: &str, params: Value) -> Reply {
        self.client.send(method, params).await
    }

    /// Page-session events plus browser-level events (Target.*), like the POC page channel.
    pub fn subscribe(&self, methods: &[&str]) -> EventStream {
        self.client.subscribe(
            EventFilter {
                session: SessionFilter::SessionOrBrowser(self.session_id.clone()),
                methods: Vec::new(),
            }
            .with_methods(methods),
        )
    }

    pub fn subscribe_session(&self, methods: &[&str]) -> EventStream {
        self.client.subscribe(
            EventFilter {
                session: SessionFilter::Session(self.session_id.clone()),
                methods: Vec::new(),
            }
            .with_methods(methods),
        )
    }
}

#[cfg(test)]
mod tests;
