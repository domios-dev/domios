//! Always-on agent Tabs: automatic restart budget and restart authority.

use super::model::RuntimePhase;
use crate::multiplexer::types::{Tab, TabBacking};
use crate::service::ServiceContext;
use std::time::{Duration, Instant};

const BACKOFF: [Duration; 3] = [
    Duration::ZERO,
    Duration::from_secs(5),
    Duration::from_secs(20),
];
const WINDOW: Duration = Duration::from_secs(600);
pub const ATTEMPT_LIMIT: usize = BACKOFF.len();

/// The General Agent is the only Tab marked always-on today.
pub fn always_on(tab: &Tab) -> bool {
    crate::service::general_agent::is_general_agent(tab)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Attempt {
    pub number: usize,
    pub delay: Duration,
}

/// Attempts are counted over a window, so a restart that succeeds and dies again still exhausts.
#[derive(Default)]
pub struct RestartBudget(Vec<Instant>);

impl RestartBudget {
    pub fn claim(&mut self, now: Instant) -> Option<Attempt> {
        self.0
            .retain(|at| now.saturating_duration_since(*at) < WINDOW);
        let delay = *BACKOFF.get(self.0.len())?;
        self.0.push(now);
        Some(Attempt {
            number: self.0.len(),
            delay,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RestartCaller {
    Owner,
    TargetItself,
    LocalOrchestrator,
    OtherAgent,
    TrustedPeer,
    Untrusted,
}

pub fn may_restart_always_on(caller: RestartCaller) -> bool {
    !matches!(caller, RestartCaller::OtherAgent | RestartCaller::Untrusted)
}

/// A host-initiated stop revokes launch authority; a dead always-on Tab may mint it again.
pub fn may_revive(always_on: bool, saved_thread: bool, runtime_dead: bool) -> bool {
    always_on && saved_thread && runtime_dead
}

pub fn revivable(svc: &ServiceContext, tab_id: &str) -> bool {
    let facts = svc.mux.read().get_tab(tab_id).map(|tab| {
        (
            always_on(tab),
            tab.agent_session_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
                && matches!(&tab.backing, TabBacking::ChatBackend { plugin_id, .. }
                    if Some(plugin_id) == tab.agent_type.as_ref()),
        )
    });
    let Some((marked, saved_thread)) = facts else {
        return false;
    };
    let runtime_dead = super::engine::for_tab(tab_id).is_none_or(|session| {
        matches!(
            session.state.lock().phase,
            RuntimePhase::Unloaded { .. } | RuntimePhase::Degraded { .. }
        )
    });
    may_revive(marked, saved_thread, runtime_dead)
}

#[cfg(test)]
mod tests;
