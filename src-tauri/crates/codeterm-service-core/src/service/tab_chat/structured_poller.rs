//! Per-tab reader for DB-backed providers. Sibling of the JSONL tailer:
//! same lifecycle (started on chat_start, stopped via the shared
//! `TailerHandle`), but it re-reads the provider's `read_structured_chat`
//! when the store changes, and emits already-parsed `ChatMsg`s.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::agent::registry::AgentRegistry;

use super::store_signal;
use super::structured_sink::StructuredSink;
use super::tailer::TailerHandle;

/// Bounds a late or lost notification for a store its writer keeps open.
const WATCHED_STORE_FALLBACK: Duration = Duration::from_secs(5);

pub struct StructuredPollConfig {
    pub tab_id: String,
    pub provider_id: String,
    pub cwd: String,
    pub session_id: String,
    pub start_cursor: Option<String>,
    pub poll_interval: Duration,
}

pub fn spawn_structured_poller(
    cfg: StructuredPollConfig,
    registry: Arc<AgentRegistry>,
    sink: Arc<dyn StructuredSink>,
) -> TailerHandle {
    let stop_flag = Arc::new(AtomicBool::new(false));
    let offset = Arc::new(AtomicU64::new(0));

    let stop = stop_flag.clone();
    let off = offset.clone();
    let (wake, events) = mpsc::sync_channel(1);
    let thread_wake = wake.clone();
    let scope = super::reader_scope::ReaderScope::current();
    let join = thread::Builder::new()
        .name(format!("chat-structured-{}", cfg.tab_id))
        .spawn(move || {
            scope.run(|| {
                let _sqlite_lease =
                    codeterm_plugin::js_runtime::lease_plugin_sqlite(&cfg.provider_id);
                log::info!(
                    "[structured-poller] started tab={} provider={} sid={} cursor={:?}",
                    cfg.tab_id,
                    cfg.provider_id,
                    cfg.session_id,
                    cfg.start_cursor
                );
                let mut cursor = cfg.start_cursor.clone();
                let signal = registry
                    .with_provider(&cfg.provider_id, |p| {
                        p.session_store_signal(&cfg.session_id)
                    })
                    .flatten();
                let mut subscription = None;
                while !stop.load(Ordering::Acquire) {
                    if subscription.is_none() {
                        subscription = signal.as_ref().and_then(|signal| {
                            store_signal::subscribe(signal, thread_wake.clone())
                        });
                    }
                    let from = cursor.clone();
                    let delta = registry
                        .with_provider(&cfg.provider_id, |p| {
                            p.read_structured_chat(&cfg.cwd, &cfg.session_id, from.as_deref())
                        })
                        .unwrap_or_default();
                    sink.observe(&cfg.tab_id, &delta.observations);
                    let publish = !delta.messages.is_empty()
                        || (delta.cursor.is_some() && delta.cursor != from);
                    if publish {
                        log::debug!(
                            "[structured-poller] tab={} emit {} msg(s) cursor={:?}",
                            cfg.tab_id,
                            delta.messages.len(),
                            delta.cursor
                        );
                        sink.emit_from(&cfg.tab_id, delta.messages, from, delta.cursor.clone());
                    }
                    if let Some(c) = delta.cursor {
                        if let Ok(n) = c.parse::<u64>() {
                            off.store(n, Ordering::Release);
                        }
                        cursor = Some(c);
                    } else if publish {
                        cursor = None;
                    }
                    if subscription.is_none() {
                        let _ = events.recv_timeout(cfg.poll_interval);
                    } else if events.recv_timeout(WATCHED_STORE_FALLBACK).is_ok() {
                        // Rate bound: a streaming writer notifies far faster than a read is worth.
                        thread::sleep(cfg.poll_interval);
                        let _ = events.try_recv();
                    }
                }
            })
        })
        .expect("chat worker thread could not start");

    TailerHandle::interruptible(stop_flag, offset, join, wake)
}
