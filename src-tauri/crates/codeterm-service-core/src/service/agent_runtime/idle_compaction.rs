//! Compacts a long idle chat while its prompt cache is still warm, so the next message does not
//! read the whole context uncached. It never starts, wakes or interrupts work.

use super::{engine, engine::Session};
use crate::service::ServiceContext;
use codeterm_types::pty::TimelineState;
use std::{
    sync::{Arc, Weak},
    time::Duration,
};

const MINUTE_MS: u64 = 60_000;
/// A shorter cache expires too soon after a reply to tell an idle chat from a pause.
const ELIGIBLE_TTL_MS: u64 = 60 * MINUTE_MS;
const EXPIRY_MARGIN_MS: u64 = 2 * MINUTE_MS;
const DEV_CLOCK_ENV: &str = "CODETERM_DEV_IDLE_COMPACTION_SECS";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PromptCacheClock {
    requested_at_ms: u64,
    ttl_ms: u64,
    context_tokens: u64,
}

#[derive(Clone, Copy, Debug)]
struct Policy {
    min_context_tokens: u64,
    due_after_ms: u64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            min_context_tokens: 200_000,
            due_after_ms: ELIGIBLE_TTL_MS / 10 * 9,
        }
    }
}

impl Policy {
    /// DEV proof shortens the wait and drops the size floor; the reported lifetime still rules.
    fn current() -> Self {
        let shortened = crate::paths::is_dev_instance()
            .then(|| std::env::var(DEV_CLOCK_ENV).ok())
            .flatten()
            .and_then(|secs| secs.parse::<u64>().ok());
        match shortened {
            Some(secs) => Self {
                min_context_tokens: 0,
                due_after_ms: secs.saturating_mul(1_000),
            },
            None => Self::default(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Decision {
    Never,
    WaitUntil(u64),
    Compact,
}

fn decide(clock: &PromptCacheClock, now_ms: u64, policy: &Policy) -> Decision {
    let latest = clock
        .requested_at_ms
        .saturating_add(ELIGIBLE_TTL_MS - EXPIRY_MARGIN_MS);
    let due = clock.requested_at_ms.saturating_add(policy.due_after_ms);
    if clock.ttl_ms != ELIGIBLE_TTL_MS
        || clock.context_tokens < policy.min_context_tokens
        || now_ms < clock.requested_at_ms
        || now_ms >= latest
        || due >= latest
    {
        Decision::Never
    } else if now_ms < due {
        Decision::WaitUntil(due)
    } else {
        Decision::Compact
    }
}

/// What the cached prompt belongs to; a different value means the cache no longer applies.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Identity {
    epoch: u64,
    binding_nonce: String,
    thread_id: Option<String>,
    account: String,
    model: Option<String>,
    effort: Option<String>,
    mode: Option<String>,
}

impl Identity {
    fn of(session: &Session) -> Self {
        let account = session.account.lock().clone();
        let context = session.context.lock();
        Self {
            epoch: context.epoch,
            binding_nonce: context.binding_nonce.clone(),
            thread_id: context.thread_id.clone(),
            account,
            model: context.settings.model.clone(),
            effort: context.settings.effort.clone(),
            mode: context.settings.mode.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct WarmCache {
    clock: PromptCacheClock,
    identity: Identity,
}

#[derive(Default)]
pub(super) struct IdleState {
    cache: Option<WarmCache>,
    timer: Option<crate::async_runtime::JoinHandle<()>>,
}

impl IdleState {
    fn replace(&mut self, cache: Option<WarmCache>) {
        if let Some(timer) = self.timer.take() {
            timer.abort();
        }
        self.cache = cache;
    }

    /// Spends the idle period: only a new provider request can open another one.
    fn claim(&mut self, cache: &WarmCache) -> bool {
        let current = self.cache.as_ref() == Some(cache);
        if current {
            self.cache = None;
            self.timer = None;
        }
        current
    }
}

/// Every provider request restarts the clock and ends the previous idle period.
pub(super) fn observe_request(
    session: &Session,
    at_ms: u64,
    age_ms: u64,
    ttl_ms: Option<u64>,
    context_tokens: u64,
) {
    let identity = Identity::of(session);
    session
        .compaction
        .lock()
        .idle
        .replace(ttl_ms.map(|ttl_ms| WarmCache {
            clock: PromptCacheClock {
                requested_at_ms: at_ms.saturating_sub(age_ms),
                ttl_ms,
                context_tokens,
            },
            identity,
        }));
}

pub(super) fn reset(session: &Session) {
    session.compaction.lock().idle.replace(None);
}

/// Starts the wait after a root turn ended normally.
pub(super) fn arm(svc: &ServiceContext, session: &Arc<Session>) {
    if !reports_cache_lifetime(session) {
        return;
    }
    let mut state = session.compaction.lock();
    let cache = state.idle.cache.clone();
    state.idle.replace(cache.clone());
    let Some(cache) = cache else { return };
    let policy = Policy::current();
    let now = crate::delayed_send::now_ms;
    if decide(&cache.clock, now(), &policy) == Decision::Never {
        return;
    }
    let (svc, session) = (svc.clone(), Arc::downgrade(session));
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            while let Decision::WaitUntil(due) = decide(&cache.clock, now(), &policy) {
                tokio::time::sleep(Duration::from_millis(due.saturating_sub(now()))).await;
            }
            attempt(&svc, &session, &cache, &policy, now).await;
        });
    state.idle.timer = Some(crate::async_runtime::spawn(task));
}

fn reports_cache_lifetime(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .as_ref()
        .and_then(|provider| provider.agent_runtime())
        .and_then(|capability| capability.sdk_runtime)
        .is_some_and(|sdk| sdk.prompt_cache_lifetime)
}

async fn attempt(
    svc: &ServiceContext,
    session: &Weak<Session>,
    cache: &WarmCache,
    policy: &Policy,
    now: impl Fn() -> u64,
) {
    let Some(session) = session.upgrade() else {
        return;
    };
    if decide(&cache.clock, now(), policy) != Decision::Compact
        || !svc.configuration().agent.compact_idle_chats
    {
        return;
    }
    let tab = cache_owner(&session);
    let admitted = {
        let (svc, session, cache) = (svc.clone(), session.clone(), cache.clone());
        tokio::task::spawn_blocking(move || admit(&svc, &session, &cache))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    };
    if let Err(reason) = admitted {
        log::debug!("[idle-compaction] tab={tab} skipped: {reason}");
        return;
    }
    if decide(&cache.clock, now(), policy) != Decision::Compact
        || !session.compaction.lock().idle.claim(cache)
    {
        return;
    }
    match super::compact::operate_current_runtime(svc, &tab, None).await {
        Ok(_) => log::debug!("[idle-compaction] tab={tab} requested"),
        Err(reason) => log::debug!("[idle-compaction] tab={tab} not compacted: {reason}"),
    }
}

fn cache_owner(session: &Session) -> String {
    session.context.lock().tab_id.clone()
}

fn admit(svc: &ServiceContext, session: &Arc<Session>, cache: &WarmCache) -> Result<(), String> {
    let tab = cache_owner(session);
    if !engine::for_tab(&tab).is_some_and(|current| Arc::ptr_eq(&current, session))
        || Identity::of(session) != cache.identity
    {
        return Err("the session, account or model changed".into());
    }
    engine::validate_binding(svc, session).map_err(|reason| reason.to_string())?;
    require_no_open_work(svc, session, &tab)
}

/// A store that cannot be read counts as open work.
fn require_no_open_work(svc: &ServiceContext, session: &Session, tab: &str) -> Result<(), String> {
    crate::service::tab_sleep::require_idle(svc, tab).map_err(|reason| reason.to_string())?;
    let context = session.context.lock().clone();
    if !engine::recovery::idle(svc, session, &context) {
        return Err("a runtime request or delivery is open".into());
    }
    let payloads = &svc.pending_delivery_payloads;
    if !payloads.user_sends.queued(tab)?.is_empty() {
        return Err("a user message is queued".into());
    }
    let undelivered = payloads.agent_deliveries.records(tab)?;
    if undelivered
        .iter()
        .any(|record| record.terminal_failure.is_none())
    {
        return Err("an agent message is undelivered".into());
    }
    use crate::delayed_send::{DelayedMessageState, DelayedSendQueue};
    let delayed = svc.ext::<DelayedSendQueue>().list(Some(tab));
    if delayed
        .iter()
        .any(|message| message.state != DelayedMessageState::Failed)
    {
        return Err("a delayed message is waiting".into());
    }
    if svc.run_watcher.has_runtime_run(tab) {
        return Err("a scheduled run is open".into());
    }
    let children = {
        let mux = svc.mux.read();
        let children = mux.get_children_ids(tab);
        let busy = |id: &String| {
            mux.get_tab(id)
                .and_then(|child| child.agent_state.as_ref())
                .is_some_and(|state| {
                    matches!(
                        state.state,
                        TimelineState::Working | TimelineState::Question
                    )
                })
        };
        if children.iter().any(busy) {
            return Err("a child agent is working".into());
        }
        children
    };
    for id in children.iter().map(String::as_str).chain([tab]) {
        let open = svc
            .in_progress_assignments_for_tab(id)
            .map_err(|error| error.to_string())?;
        if !open.is_empty() {
            return Err("a Worker task is in progress".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
