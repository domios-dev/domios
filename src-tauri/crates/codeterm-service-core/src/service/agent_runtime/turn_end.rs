//! Decides whether the end of a task Worker's turn is worth telling its parent.

/// A stop reported by the provider itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ProviderStop {
    Quota { resets_at_ms: Option<u64> },
}

#[derive(Debug, Clone, Copy)]
pub(super) struct TurnEndFacts {
    pub provider_alive: bool,
    pub ended_normally: bool,
    pub background_work: bool,
    pub declared_wait: bool,
    pub messaged_parent: bool,
    pub question_pending: bool,
    pub stop: Option<ProviderStop>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TurnEndNotice {
    Silent,
    IdleWithoutReport,
    Stopped(ProviderStop),
}

/// A lost provider stays silent here: the worker-lost owner reports it once with its cause.
pub(super) fn decide(facts: TurnEndFacts) -> TurnEndNotice {
    if let Some(stop) = facts.stop {
        return TurnEndNotice::Stopped(stop);
    }
    let truly_idle = facts.provider_alive
        && facts.ended_normally
        && !facts.background_work
        && !facts.declared_wait
        && !facts.messaged_parent
        && !facts.question_pending;
    if truly_idle {
        TurnEndNotice::IdleWithoutReport
    } else {
        TurnEndNotice::Silent
    }
}

#[cfg(test)]
mod tests;
