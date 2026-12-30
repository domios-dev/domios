//! Bounded watcher for agent sessions whose provider store is not available yet.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::agent::registry::AgentRegistry;

use super::store_signal;
use super::{ChatRegistry, DeltaSink, TailConfig, TailerHandle};

/// First delay of the backoff used only while no store directory can be watched.
pub const PENDING_STORE_WATCH_POLL_INTERVAL: Duration = Duration::from_millis(250);
/// Bounds a lost file notification.
const PENDING_STORE_FALLBACK: Duration = Duration::from_secs(30);

/// The next timed check, advancing the unwatched backoff.
fn next_check(watched: bool, backoff: &mut Duration) -> Duration {
    if watched {
        return PENDING_STORE_FALLBACK;
    }
    let delay = (*backoff).min(PENDING_STORE_FALLBACK);
    *backoff = delay.saturating_mul(2);
    delay
}

pub struct StoreWatchConfig {
    pub tab_id: String,
    pub provider_id: String,
    pub cwd: String,
    pub session_id: String,
    pub session_binding_nonce: Option<String>,
    pub poll_interval: Duration,
}

/// A pending watcher can only promote after this registration succeeds.
pub struct PendingStoreWatch {
    handle: TailerHandle,
    tab_id: String,
    session_id: String,
    session_binding_nonce: Option<String>,
    promotion_authority: Arc<AtomicBool>,
    wake: SyncSender<()>,
}

impl PendingStoreWatch {
    pub(crate) fn register_current(
        self,
        svc: &crate::service::ServiceContext,
        expected: &crate::multiplexer::types::Tab,
        subscription_id: String,
    ) -> bool {
        let Self {
            handle,
            session_id,
            session_binding_nonce,
            promotion_authority,
            wake,
            ..
        } = self;
        let registered = svc.chat_registry.insert_current(
            svc,
            expected,
            session_id,
            session_binding_nonce,
            subscription_id,
            handle,
        );
        if registered {
            promotion_authority.store(true, Ordering::Release);
            let _ = wake.try_send(());
        }
        registered
    }

    pub fn register(self, chat_registry: &ChatRegistry, subscription_id: String) -> bool {
        let Self {
            handle,
            tab_id,
            session_id,
            session_binding_nonce,
            promotion_authority,
            wake,
        } = self;
        let registered = chat_registry.insert(
            tab_id,
            session_id,
            session_binding_nonce,
            subscription_id,
            handle,
        );
        if registered {
            promotion_authority.store(true, Ordering::Release);
            let _ = wake.try_send(());
        }
        registered
    }
}

/// Promote this watch to a tailer once the provider store materializes.
/// The tailer starts at zero, so its first emission is the initial batch.
pub fn spawn_store_watch(
    cfg: StoreWatchConfig,
    agent_registry: Arc<AgentRegistry>,
    chat_registry: Arc<ChatRegistry>,
    sink: Arc<dyn DeltaSink>,
) -> PendingStoreWatch {
    spawn_store_watch_inner(cfg, agent_registry, chat_registry, sink, None)
}

fn spawn_store_watch_inner(
    cfg: StoreWatchConfig,
    agent_registry: Arc<AgentRegistry>,
    chat_registry: Arc<ChatRegistry>,
    sink: Arc<dyn DeltaSink>,
    #[cfg(test)] test_hook: Option<StoreWatchTestHook>,
    #[cfg(not(test))] _: Option<()>,
) -> PendingStoreWatch {
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop = stop_flag.clone();
    let promotion_authority = Arc::new(AtomicBool::new(false));
    let watcher_authority = promotion_authority.clone();
    let tab_id = cfg.tab_id.clone();
    let session_id = cfg.session_id.clone();
    let session_binding_nonce = cfg.session_binding_nonce.clone();
    let (wake, events) = mpsc::sync_channel(1);
    let thread_wake = wake.clone();
    let scope = super::reader_scope::ReaderScope::current();
    let join = thread::Builder::new()
        .name(format!("chat-store-{}", cfg.tab_id))
        .spawn(move || {
            scope.run(|| {
                #[cfg(test)]
                let mut test_hook = test_hook;
                let signal = agent_registry
                    .with_provider(&cfg.provider_id, |provider| {
                        provider.session_store_signal(&cfg.session_id)
                    })
                    .flatten();
                let mut subscription = None;
                let mut backoff = cfg.poll_interval;
                while !stop.load(Ordering::Acquire) {
                    // Subscribe before looking, so a store created in between still wakes us.
                    if subscription.is_none() {
                        subscription = signal.as_ref().and_then(|signal| {
                            store_signal::subscribe(signal, thread_wake.clone())
                        });
                    }
                    #[cfg(test)]
                    if let Some((steps, _)) =
                        test_hook.as_ref().and_then(|hook| hook.poll_steps.as_ref())
                    {
                        if steps.recv_timeout(Duration::from_secs(2)).is_err() {
                            return;
                        }
                    }
                    let path = agent_registry
                        .with_provider(&cfg.provider_id, |provider| {
                            provider.session_jsonl_path(&cfg.cwd, &cfg.session_id)
                        })
                        .flatten()
                        .filter(|path| path.exists());
                    #[cfg(test)]
                    if let Some((_, observed)) =
                        test_hook.as_ref().and_then(|hook| hook.poll_steps.as_ref())
                    {
                        let _ = observed.send(());
                    }
                    if path.is_some() {
                        #[cfg(test)]
                        let first_store_seen = test_hook.take();
                        #[cfg(test)]
                        if let Some(hook) = first_store_seen.as_ref() {
                            let _ = hook.store_seen.send(());
                            hook.resume_after_store_seen.wait();
                        }
                        if !watcher_authority.load(Ordering::Acquire) {
                            #[cfg(test)]
                            if let Some(hook) = first_store_seen {
                                let _ = hook.authority_rejected.send(());
                            }
                            let _ = events
                                .recv_timeout(next_check(subscription.is_some(), &mut backoff));
                            continue;
                        }
                        let tailer = super::tailer::spawn_sourced_tailer(
                            TailConfig {
                                tab_id: cfg.tab_id.clone(),
                                provider_id: cfg.provider_id.clone(),
                                cwd: cfg.cwd.clone(),
                                session_id: cfg.session_id.clone(),
                                start_offset: 0,
                            },
                            Some(chat_registry.jsonl_source(&cfg.tab_id)),
                            agent_registry.clone(),
                            sink.clone(),
                        );
                        chat_registry.replace_if_current(
                            &cfg.tab_id,
                            &cfg.session_id,
                            cfg.session_binding_nonce.as_deref(),
                            tailer,
                        );
                        return;
                    }
                    #[cfg(test)]
                    if let Some(polls) = test_hook
                        .as_ref()
                        .and_then(|hook| hook.absent_polls.as_ref())
                    {
                        let _ = polls.send(());
                    }
                    #[cfg(test)]
                    if test_hook
                        .as_ref()
                        .is_some_and(|hook| hook.poll_steps.is_some())
                    {
                        continue;
                    }
                    let _ = events.recv_timeout(next_check(subscription.is_some(), &mut backoff));
                }
            })
        })
        .expect("chat worker thread could not start");

    PendingStoreWatch {
        handle: TailerHandle::interruptible(
            stop_flag,
            Arc::new(AtomicU64::new(0)),
            join,
            wake.clone(),
        ),
        wake,
        tab_id,
        session_id,
        session_binding_nonce,
        promotion_authority,
    }
}

#[cfg(test)]
pub(crate) struct StoreWatchTestHook {
    pub store_seen: std::sync::mpsc::SyncSender<()>,
    pub resume_after_store_seen: Arc<std::sync::Barrier>,
    pub authority_rejected: std::sync::mpsc::SyncSender<()>,
    pub absent_polls: Option<std::sync::mpsc::Sender<()>>,
    pub poll_steps: Option<(std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>)>,
}

#[cfg(test)]
pub(crate) fn spawn_store_watch_with_test_hook(
    cfg: StoreWatchConfig,
    agent_registry: Arc<AgentRegistry>,
    chat_registry: Arc<ChatRegistry>,
    sink: Arc<dyn DeltaSink>,
    test_hook: StoreWatchTestHook,
) -> PendingStoreWatch {
    spawn_store_watch_inner(cfg, agent_registry, chat_registry, sink, Some(test_hook))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_unwatched_store_is_checked_before_the_fallback() {
        let mut backoff = PENDING_STORE_WATCH_POLL_INTERVAL;
        assert_eq!(next_check(true, &mut backoff), PENDING_STORE_FALLBACK);
        assert_eq!(
            next_check(false, &mut backoff),
            PENDING_STORE_WATCH_POLL_INTERVAL
        );
        assert_eq!(
            next_check(false, &mut backoff),
            PENDING_STORE_WATCH_POLL_INTERVAL * 2
        );
        for _ in 0..16 {
            next_check(false, &mut backoff);
        }
        assert_eq!(next_check(false, &mut backoff), PENDING_STORE_FALLBACK);
    }
}
