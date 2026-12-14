use super::*;

fn signal(kind: Option<RuntimeRetryableErrorKind>) -> RuntimeErrorSignal {
    RuntimeErrorSignal {
        retryable: false,
        retryable_kind: kind,
        retry_at_ms: None,
        account_limit: None,
    }
}

#[test]
fn a_named_error_decides_the_cause_before_the_retry_kind() {
    let transient = signal(Some(RuntimeRetryableErrorKind::Transient));
    for (kind, expected) in [
        (Some(ApiErrorKind::Billing), StopCause::Payment),
        (Some(ApiErrorKind::Authentication), StopCause::SignIn),
        (Some(ApiErrorKind::AuthExpiry), StopCause::SignIn),
        (Some(ApiErrorKind::RateLimit), StopCause::Limit),
        (Some(ApiErrorKind::UsageLimit), StopCause::Limit),
        (Some(ApiErrorKind::ServerOverloaded), StopCause::Overload),
        (Some(ApiErrorKind::Other), StopCause::NoAnswer),
        (None, StopCause::NoAnswer),
    ] {
        assert_eq!(StopCause::of(kind, Some(&transient)), expected);
    }
}

#[test]
fn an_unnamed_error_falls_back_to_its_retry_kind() {
    for (kind, expected) in [
        (
            Some(RuntimeRetryableErrorKind::RateLimitedUntil),
            StopCause::Limit,
        ),
        (
            Some(RuntimeRetryableErrorKind::OutputLimit),
            StopCause::OutputLimit,
        ),
        (None, StopCause::Error),
    ] {
        assert_eq!(StopCause::of(None, Some(&signal(kind))), expected);
    }
    let mut quota = signal(None);
    quota.account_limit =
        Some(codeterm_provider_signals::RuntimeAccountLimit { resets_at_ms: None });
    assert_eq!(StopCause::of(None, Some(&quota)), StopCause::Limit);
    assert_eq!(StopCause::of(None, None), StopCause::Error);
}
