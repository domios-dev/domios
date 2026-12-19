//! Which inbound messages can open new work for an Orchestrator/Main tab.
//! Pure over host authority facts: hierarchy relation, kind and system source.

use crate::MessageKind;

/// Context tags the host stamps on its own system envelopes.
pub mod system_context {
    pub const CURATOR: &str = "curator";
    pub const HEARTBEAT: &str = "heartbeat";
    pub const PLAN: &str = "plan";
    pub const PLAN_NUDGE: &str = "system";
}

/// Whether the receiver owns work units (Orchestrator/Main without a plan task).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalReceiver {
    UnitHolder,
    Worker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemSource {
    Heartbeat,
    PlanReminder,
    Curator,
    /// Gate/build results, notification answers and other host notices.
    Continuation,
}

impl SystemSource {
    pub fn from_context(context: Option<&str>) -> Self {
        let context = context.unwrap_or_default();
        let head = context.split(':').next().unwrap_or_default();
        match head {
            system_context::CURATOR => Self::Curator,
            system_context::HEARTBEAT => Self::Heartbeat,
            system_context::PLAN | system_context::PLAN_NUDGE => Self::PlanReminder,
            _ => Self::Continuation,
        }
    }
}

/// The sender's relation to the receiver, resolved by the host from hierarchy facts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalSender {
    Owner,
    OwnWorker,
    OwnUtilityShell,
    Above,
    Sideways,
    System(SystemSource),
}

pub fn is_work_signal(receiver: SignalReceiver, sender: SignalSender, kind: MessageKind) -> bool {
    if receiver != SignalReceiver::UnitHolder {
        return false;
    }
    match sender {
        SignalSender::Owner | SignalSender::Above | SignalSender::Sideways => {
            kind != MessageKind::Report
        }
        SignalSender::OwnWorker | SignalSender::OwnUtilityShell => false,
        SignalSender::System(source) => matches!(
            source,
            SystemSource::Heartbeat | SystemSource::PlanReminder | SystemSource::Curator
        ),
    }
}

#[cfg(test)]
mod tests;
