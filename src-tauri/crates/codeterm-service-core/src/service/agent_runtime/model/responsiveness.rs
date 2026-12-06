use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeFrame};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    OnceLock,
};
use std::time::Instant;

const LIMIT: u64 = 2048;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Selection {
    pub trace: String,
    pub tab: String,
    pub session: String,
    #[serde(default)]
    pub nonce: String,
    #[serde(default)]
    pub epoch: u64,
    #[serde(default)]
    pub turn: String,
    #[serde(default)]
    pub item: String,
    #[serde(default)]
    pub item_type: Option<String>,
}

impl Selection {
    pub(crate) fn valid(&self) -> bool {
        let valid_id =
            |id: &str| id.len() <= 128 && !id.bytes().any(|byte| byte.is_ascii_control());
        [&self.trace, &self.tab, &self.session]
            .iter()
            .all(|id| !id.is_empty() && valid_id(id))
            && [&self.nonce, &self.turn, &self.item]
                .iter()
                .all(|id| valid_id(id))
            && self.item_type.as_deref().is_none_or(valid_id)
            && self
                .trace
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    }
    pub(crate) fn frame_metrics(&self, frame: &RuntimeFrame) -> Option<Value> {
        let (method, params) = match frame {
            RuntimeFrame::Notification { method, params }
            | RuntimeFrame::Request { method, params, .. } => (method, params),
        };
        if params.get("threadId").and_then(Value::as_str) != Some(self.session.as_str()) {
            return None;
        }
        let turn = params
            .get("turnId")
            .and_then(Value::as_str)
            .or_else(|| params.pointer("/turn/id").and_then(Value::as_str));
        let item = params
            .get("itemId")
            .and_then(Value::as_str)
            .or_else(|| params.pointer("/item/id").and_then(Value::as_str));
        if (!self.turn.is_empty() && turn != Some(self.turn.as_str()))
            || (!self.item.is_empty() && item != Some(self.item.as_str()))
        {
            return None;
        }
        Some(json!({"method_hash":fingerprint(&[method]),
            "delta_bytes":params.get("delta").and_then(Value::as_str).map(str::len),
            "content_bytes":params.pointer("/item/text").and_then(Value::as_str).map(str::len),
            "result_bytes":params.pointer("/item/aggregatedOutput").and_then(Value::as_str).map(str::len)}))
    }

    pub(crate) fn matches(&self, context: &RuntimeContext) -> bool {
        self.tab == context.tab_id
            && Some(self.session.as_str()) == context.thread_id.as_deref()
            && (self.nonce.is_empty() || self.nonce == context.binding_nonce)
            && (self.epoch == 0 || self.epoch == context.epoch)
    }
}

pub(crate) struct Trace {
    selection: Selection,
    started: Instant,
    sequence: AtomicU64,
    dropped: AtomicU64,
    suppressed_observers: AtomicU64,
    overhead_ns: AtomicU64,
    mark_ns: AtomicU64,
    disposed: AtomicBool,
    bound: AtomicBool,
    generation: Mutex<Option<(String, u64)>>,
    target: Mutex<Option<(String, String)>>,
    histogram: Mutex<[u64; 12]>,
}

static TRACE: OnceLock<Option<Trace>> = OnceLock::new();

fn selected() -> Option<&'static Trace> {
    TRACE
        .get_or_init(|| {
            if !cfg!(debug_assertions) || !crate::paths::is_dev_instance() {
                return None;
            }
            let raw = std::env::var("DOMIOS_CHAT_TRACE").ok()?;
            if raw.len() > 2048 {
                return None;
            }
            let selection: Selection = serde_json::from_str(&raw).ok()?;
            if !selection.valid() {
                return None;
            }
            Some(Trace::new(selection))
        })
        .as_ref()
        .filter(|trace| !trace.disposed.load(Ordering::Relaxed))
}

pub(crate) fn context(context: &RuntimeContext) -> Option<&'static Trace> {
    let trace = selected()?;
    if trace.bind(context) {
        Some(trace)
    } else {
        if trace.bound.load(Ordering::Relaxed) && trace.selection.tab == context.tab_id {
            trace.dispose();
        }
        None
    }
}

pub(crate) fn binding(
    tab: &str,
    session: Option<&str>,
    nonce: Option<&str>,
) -> Option<&'static Trace> {
    selected().filter(|trace| {
        trace.bound.load(Ordering::Relaxed)
            && trace.selection.tab == tab
            && session == Some(trace.selection.session.as_str())
            && trace
                .generation
                .lock()
                .as_ref()
                .is_some_and(|generation| nonce == Some(generation.0.as_str()))
    })
}

pub(crate) fn ingress(frame: &RuntimeFrame) {
    if let Some(trace) = selected() {
        trace.frame(frame);
    }
}

pub(crate) fn dispose() {
    if let Some(trace) = selected() {
        trace.dispose();
    }
}

pub(crate) struct Span {
    trace: &'static Trace,
    end: &'static str,
    started: Instant,
    outcome: &'static str,
}

impl Span {
    pub(crate) fn finish(&mut self, ok: bool) {
        self.outcome = if ok { "ok" } else { "error" };
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        self.trace.mark(
            self.end,
            None,
            json!({"outcome":self.outcome,"duration_us":self.started.elapsed().as_micros()}),
        );
    }
}

pub(crate) fn span(
    context: &RuntimeContext,
    start: &'static str,
    end: &'static str,
) -> Option<Span> {
    let trace = self::context(context)?;
    trace.mark(start, None, json!({}));
    Some(Span {
        trace,
        end,
        started: Instant::now(),
        outcome: "cancelled_or_unwound",
    })
}

fn fingerprint(parts: &[&str]) -> String {
    let mut hash = 2166136261_u32;
    for part in parts {
        for byte in part.as_bytes().iter().copied().chain(std::iter::once(0)) {
            hash = (hash ^ u32::from(byte)).wrapping_mul(16777619);
        }
    }
    format!("{hash:08x}")
}

struct Observer<'a> {
    trace: &'a Trace,
    started: Instant,
}

impl Drop for Observer<'_> {
    fn drop(&mut self) {
        self.trace.overhead_ns.fetch_add(
            self.started.elapsed().as_nanos().min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
    }
}

impl Trace {
    pub(crate) fn new(selection: Selection) -> Self {
        Self {
            selection,
            started: Instant::now(),
            sequence: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            suppressed_observers: AtomicU64::new(0),
            overhead_ns: AtomicU64::new(0),
            mark_ns: AtomicU64::new(0),
            disposed: AtomicBool::new(false),
            bound: AtomicBool::new(false),
            generation: Mutex::new(None),
            target: Mutex::new(None),
            histogram: Mutex::new([0; 12]),
        }
    }

    pub(crate) fn bind(&self, context: &RuntimeContext) -> bool {
        if context.epoch == 0
            || context.binding_nonce.is_empty()
            || !self.selection.matches(context)
        {
            return false;
        }
        let mut generation = self.generation.lock();
        if let Some((nonce, epoch)) = generation.as_ref() {
            if nonce != &context.binding_nonce || *epoch != context.epoch {
                return false;
            }
        } else {
            *generation = Some((context.binding_nonce.clone(), context.epoch));
        }
        self.bound.store(true, Ordering::Relaxed);
        true
    }

    #[cfg(test)]
    pub(crate) fn counts(&self) -> (u64, u64, bool) {
        (
            self.sequence.load(Ordering::Relaxed),
            self.dropped.load(Ordering::Relaxed),
            self.disposed.load(Ordering::Relaxed),
        )
    }
    fn room(&self) -> bool {
        if self.disposed.load(Ordering::Relaxed) {
            return false;
        }
        if self.sequence.load(Ordering::Relaxed) >= LIMIT {
            self.suppressed_observers.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        true
    }
    pub(crate) fn mark(&self, stage: &'static str, item: Option<&str>, fields: Value) {
        if self.disposed.load(Ordering::Relaxed) && stage != "dispose" {
            return;
        }
        let start = Instant::now();
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
        if sequence >= LIMIT && stage != "dispose" {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        }
        let selection = &self.selection;
        let generation = self.generation.lock().clone();
        let target = self.target.lock().clone();
        let nonce = generation
            .as_ref()
            .map(|entry| entry.0.as_str())
            .unwrap_or(&selection.nonce);
        let epoch = generation
            .as_ref()
            .map(|entry| entry.1)
            .unwrap_or(selection.epoch);
        log::debug!(target: "chat_responsiveness", "[chat-responsiveness] {}", json!({
            "trace":selection.trace,"stage":stage,"sequence":sequence,
            "clock":"native-instant-us","at_us":self.started.elapsed().as_micros(),
            "unix_ms":chrono::Utc::now().timestamp_millis(),"epoch":epoch,
            "binding":fingerprint(&[&selection.tab,&selection.session,nonce]),
            "turn":target.as_ref().map(|entry| fingerprint(&[&entry.0])),"item":item.map(|id| fingerprint(&[id])),
            "fields":fields,"dropped":self.dropped.load(Ordering::Relaxed),"suppressed_observers":self.suppressed_observers.load(Ordering::Relaxed),
            "observer_ns_before":self.overhead_ns.load(Ordering::Relaxed),"mark_ns_before":self.mark_ns.load(Ordering::Relaxed)
        }));
        self.mark_ns.fetch_add(
            start.elapsed().as_nanos().min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
    }

    fn selected_frame(&self, frame: &RuntimeFrame) -> Option<Value> {
        let fields = self.selection.frame_metrics(frame)?;
        let (method, params) = match frame {
            RuntimeFrame::Notification { method, params }
            | RuntimeFrame::Request { method, params, .. } => (method, params),
        };
        let turn = params.get("turnId").and_then(Value::as_str)?;
        let item = params
            .get("itemId")
            .and_then(Value::as_str)
            .or_else(|| params.pointer("/item/id").and_then(Value::as_str))?;
        if turn.is_empty() || item.is_empty() || turn.len() > 128 || item.len() > 128 {
            return None;
        }
        let mut target = self.target.lock();
        if let Some((selected_turn, selected_item)) = target.as_ref() {
            if selected_turn != turn || selected_item != item {
                return None;
            }
        } else {
            if (self.selection.turn.is_empty() || self.selection.item.is_empty())
                && (method != "item/started"
                    || params.pointer("/item/type").and_then(Value::as_str)
                        == Some("userMessage"))
            {
                return None;
            }
            if self.selection.item_type.as_deref().is_some_and(|kind| {
                params.pointer("/item/type").and_then(Value::as_str) != Some(kind)
            }) {
                return None;
            }
            *target = Some((turn.into(), item.into()));
        }
        Some(fields)
    }

    pub(crate) fn frame(&self, frame: &RuntimeFrame) {
        if !self.room() {
            return;
        }
        let _observer = Observer {
            trace: self,
            started: Instant::now(),
        };
        if let Some(fields) = self.selected_frame(frame) {
            let target = self.target.lock().clone();
            if let Some((turn, item)) = target {
                self.mark(
                    "rpc_ingress",
                    Some(&item),
                    json!({"frame":fields,"turn_id":turn,"item_id":item}),
                );
            }
        }
    }

    pub(crate) fn batch(&self, frames: &[RuntimeFrame], state: &Value) {
        if !self.room() {
            return;
        }
        let _observer = Observer {
            trace: self,
            started: Instant::now(),
        };
        let count = frames.len();
        let bucket = if count == 0 {
            0
        } else {
            (usize::BITS - count.leading_zeros()) as usize
        }
        .min(11);
        let histogram = {
            let mut histogram = self.histogram.lock();
            histogram[bucket] += 1;
            *histogram
        };
        self.mark("reducer_begin", None, json!({"frames":count,"batch_histogram_log2":histogram,
            "parents":state.get("parents").and_then(Value::as_object).map(|map| map.len()),
            "agents":state.pointer("/agents/rows").and_then(Value::as_object).map(|map| map.len())}));
        for frame in frames {
            if let Some(fields) = self.selected_frame(frame) {
                let item = self.target.lock().as_ref().map(|entry| entry.1.clone());
                self.mark("reducer_frame", item.as_deref(), fields);
            }
        }
    }

    pub(crate) fn epoch(&self) -> Option<u64> {
        self.generation
            .lock()
            .as_ref()
            .map(|generation| generation.1)
    }
    pub(crate) fn row(
        &self,
        stage: &'static str,
        row: &codeterm_types::agent::chat_types::ChatMsg,
    ) {
        if !self.room() {
            return;
        }
        let _observer = Observer {
            trace: self,
            started: Instant::now(),
        };
        let target = self.target.lock().clone();
        let Some((turn, item)) = target else {
            return;
        };
        if row.id != item || row.tool_flow_id.as_deref() != Some(turn.as_str()) {
            return;
        }
        self.mark(stage, Some(&row.id), json!({"content_bytes":row.content.len(),
            "result_bytes":row.tool_result.as_ref().map(String::len),
            "detail_bytes":row.tool_detail.as_ref().map(String::len),"seq":row.seq,
            "status":row.tool_status.as_deref().filter(|status| ["running","completed","failed","interrupted","abandoned"].contains(status))}));
    }

    pub(crate) fn dispose(&self) {
        if self.disposed.swap(true, Ordering::Relaxed) {
            return;
        }
        self.mark("dispose", None, json!({"total_records":self.sequence.load(Ordering::Relaxed),
            "dropped":self.dropped.load(Ordering::Relaxed),"suppressed_observers":self.suppressed_observers.load(Ordering::Relaxed),"observer_ns":self.overhead_ns.load(Ordering::Relaxed),"mark_ns":self.mark_ns.load(Ordering::Relaxed)}));
    }
}
