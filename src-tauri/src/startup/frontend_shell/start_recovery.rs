//! Pure start-failure recovery: which failures heal on their own, and what each event does next.
use super::failure::{FailureCode, FrontendFailure};
use crate::host_ports::native_client::TransientStart;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FailureClass {
    /// The server side is missing, restarting or being replaced; a server event can end it.
    Transient(TransientStart),
    /// A stated refusal or an unclassified failure; only the owner's Retry tries again.
    Permanent,
}

pub(super) fn classify(code: FailureCode, transient: Option<TransientStart>) -> FailureClass {
    match transient {
        Some(cause) if !code.stated_refusal() => FailureClass::Transient(cause),
        _ => FailureClass::Permanent,
    }
}

pub(super) fn classify_failure(failure: &FrontendFailure) -> FailureClass {
    classify(failure.code, failure.transient)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    /// Showing "Reconnecting… (the server is being updated)" until a server event arrives.
    Waiting(TransientStart),
    /// One attempt is in flight; a server event seen meanwhile earns one more attempt.
    Attempting {
        signal_pending: bool,
    },
    Recovered,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Event {
    /// The owner pressed Retry.
    Retry,
    /// The helper, its manifest or the swap marker changed.
    ServerSignal,
    AttemptSucceeded,
    AttemptFailed(FailureClass),
    /// The failure bound of the whole wait elapsed.
    Deadline,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Effect {
    Nothing,
    /// Start a new attempt; `progress` puts the visible progress state up first.
    StartAttempt {
        progress: bool,
    },
    ShowWaiting(TransientStart),
    ShowFailure,
}

impl Phase {
    /// A failure that just happened decides where recovery starts.
    pub(super) fn after_failure(class: FailureClass) -> (Self, Effect) {
        match class {
            FailureClass::Transient(cause) => (Self::Waiting(cause), Effect::ShowWaiting(cause)),
            FailureClass::Permanent => (Self::Failed, Effect::ShowFailure),
        }
    }

    pub(super) fn step(self, event: Event) -> (Self, Effect) {
        use Effect::*;
        match (self, event) {
            // Retry always begins a new, visible attempt, whatever the page shows.
            (_, Event::Retry) => (
                Self::Attempting {
                    signal_pending: false,
                },
                StartAttempt { progress: true },
            ),
            (Self::Recovered | Self::Failed, _) => (self, Nothing),
            (Self::Waiting(_), Event::ServerSignal) => (
                Self::Attempting {
                    signal_pending: false,
                },
                StartAttempt { progress: false },
            ),
            (Self::Waiting(_) | Self::Attempting { .. }, Event::Deadline) => {
                (Self::Failed, ShowFailure)
            }
            (Self::Waiting(_), Event::AttemptSucceeded | Event::AttemptFailed(_)) => {
                (self, Nothing)
            }
            (Self::Attempting { .. }, Event::ServerSignal) => (
                Self::Attempting {
                    signal_pending: true,
                },
                Nothing,
            ),
            (Self::Attempting { .. }, Event::AttemptSucceeded) => (Self::Recovered, Nothing),
            (
                Self::Attempting {
                    signal_pending: true,
                },
                Event::AttemptFailed(FailureClass::Transient(_)),
            ) => (
                Self::Attempting {
                    signal_pending: false,
                },
                StartAttempt { progress: false },
            ),
            (
                Self::Attempting {
                    signal_pending: false,
                },
                Event::AttemptFailed(FailureClass::Transient(cause)),
            ) => (Self::Waiting(cause), ShowWaiting(cause)),
            (Self::Attempting { .. }, Event::AttemptFailed(FailureClass::Permanent)) => {
                (Self::Failed, ShowFailure)
            }
        }
    }
}

/// The recovery page's titlebar and buttons navigate to `domios-shell://<action>`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ShellAction {
    Drag,
    Minimize,
    Maximize,
    Close,
    Retry,
    Quit,
}

impl ShellAction {
    pub(super) fn from_url(url: &url::Url) -> Option<Self> {
        if url.scheme() != super::SHELL_ACTION_SCHEME {
            return None;
        }
        Some(match url.host_str()? {
            "drag" => Self::Drag,
            "minimize" => Self::Minimize,
            "maximize" => Self::Maximize,
            "close" => Self::Close,
            "retry" => Self::Retry,
            "quit" => Self::Quit,
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests;
