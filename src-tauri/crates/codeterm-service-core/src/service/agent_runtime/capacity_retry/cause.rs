//! Why an agent stopped, in words for the person who reads the chat.

use codeterm_provider_signals::{ApiErrorKind, RuntimeErrorSignal, RuntimeRetryableErrorKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopCause {
    Payment,
    SignIn,
    Limit,
    Overload,
    NoAnswer,
    OutputLimit,
    /// The provider's own error is in the chat, but names none of the causes above.
    Error,
    Unreported,
}

impl StopCause {
    pub(crate) fn of(kind: Option<ApiErrorKind>, signal: Option<&RuntimeErrorSignal>) -> Self {
        match kind {
            Some(ApiErrorKind::Billing) => return Self::Payment,
            Some(ApiErrorKind::Authentication | ApiErrorKind::AuthExpiry) => return Self::SignIn,
            Some(ApiErrorKind::RateLimit | ApiErrorKind::UsageLimit) => return Self::Limit,
            Some(ApiErrorKind::ServerOverloaded) => return Self::Overload,
            Some(ApiErrorKind::Other) | None => {}
        }
        if signal.is_some_and(|signal| signal.account_limit.is_some()) {
            return Self::Limit;
        }
        match signal.and_then(|signal| signal.retryable_kind.as_ref()) {
            Some(RuntimeRetryableErrorKind::RateLimitedUntil) => Self::Limit,
            Some(RuntimeRetryableErrorKind::OutputLimit) => Self::OutputLimit,
            Some(RuntimeRetryableErrorKind::Transient) => Self::NoAnswer,
            None => Self::Error,
        }
    }

    /// Completes "The agent stopped: …".
    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::Payment => "there is a payment problem with the account",
            // A disabled organization reports the same class as a lost sign-in.
            Self::SignIn => "the model service refused the account",
            Self::Limit => "the account reached its usage limit",
            Self::Overload => "the model service is overloaded",
            Self::NoAnswer => "the model service did not answer",
            Self::OutputLimit => "the reply reached the output limit",
            Self::Error => "the model service reported an error",
            Self::Unreported => "the turn failed without a reason",
        }
    }

    /// What the person does next; every step ends at the one Retry button.
    pub(crate) fn next_step(self) -> &'static str {
        match self {
            Self::Payment => "Check the payment, then press Retry.",
            Self::SignIn => {
                "Sign in again or check that the account still has access, then press Retry."
            }
            Self::Limit => "Press Retry after the limit resets.",
            Self::Overload => "Press Retry in a few minutes.",
            Self::NoAnswer => "Check the internet connection, then press Retry.",
            Self::OutputLimit | Self::Error | Self::Unreported => "Press Retry to continue.",
        }
    }
}

#[cfg(test)]
mod tests;
