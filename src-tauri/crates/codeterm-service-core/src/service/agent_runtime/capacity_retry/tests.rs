use super::*;
use serde_json::json;

fn failure(state: &mut RetryState, turn: &str, signal: serde_json::Value, now: u64) -> Decision {
    state.error = Some((turn.into(), serde_json::from_value(signal).unwrap()));
    state.finish(turn, Some(&RuntimeTurnDetail::Failed), now)
}

fn transient() -> serde_json::Value {
    json!({"retryableKind":"transient","retryable":false})
}

#[test]
fn capacity_delay_uses_injected_clock_and_consumes_error_once() {
    let mut state = RetryState::default();
    assert_eq!(
        failure(&mut state, "turn", transient(), 123),
        Decision::Schedule {
            attempt: 1,
            at: 10_123
        }
    );
    assert_eq!(
        state.finish("turn", Some(&RuntimeTurnDetail::Failed), 123),
        Decision::Ignore
    );
}

#[test]
fn rate_limit_uses_reset_time_on_every_attempt() {
    let mut state = RetryState::default();
    for attempt in 1..=2 {
        assert_eq!(
            failure(
                &mut state,
                "turn",
                json!({"retryableKind":"rate_limited_until","retryAtMs":900000,"retryable":false}),
                123
            ),
            Decision::Schedule {
                attempt,
                at: 900_000
            }
        );
    }
}

#[test]
fn only_a_known_reset_within_seven_days_can_arm_the_chat_hold() {
    let now = 123;
    let week = 7 * 24 * 60 * 60 * 1000;
    for at in [
        None,
        Some(now),
        Some(now + 1),
        Some(now + week),
        Some(now + week + 1),
    ] {
        let mut state = RetryState::default();
        let decision = failure(
            &mut state,
            "turn",
            json!({"retryableKind":"rate_limited_until","retryAtMs":at,"retryable":false}),
            now,
        );
        assert_eq!(
            state.limit_until,
            at.filter(|at| *at > now && *at <= now + week)
        );
        if at.is_some_and(|at| at > now) {
            assert!(
                matches!(decision, Decision::Schedule { at: scheduled, .. } if Some(scheduled) == at)
            );
        } else {
            assert_eq!(decision, Decision::Stopped);
        }
    }
}

#[test]
fn repeat_failures_increment_and_success_resets() {
    let mut state = RetryState::default();
    failure(&mut state, "first", transient(), 1);
    assert_eq!(
        failure(&mut state, "second", transient(), 2),
        Decision::Schedule {
            attempt: 2,
            at: 10_002
        }
    );
    assert_eq!(state.finish("success", None, 3), Decision::Reset);
    assert_eq!(
        failure(&mut state, "next", transient(), 4),
        Decision::Schedule {
            attempt: 1,
            at: 10_004
        }
    );
}

#[test]
fn tenth_failure_stops_once_for_both_error_kinds() {
    for signal in [
        transient(),
        json!({"retryableKind":"rate_limited_until","retryAtMs":900000,"retryable":false}),
    ] {
        let mut state = RetryState::default();
        for attempt in 1..10 {
            assert!(matches!(failure(&mut state, "turn", signal.clone(), 1),
                Decision::Schedule { attempt: actual, .. } if actual == attempt));
        }
        assert_eq!(
            failure(&mut state, "turn", signal.clone(), 1),
            Decision::Stopped
        );
        assert_eq!(failure(&mut state, "turn", signal, 1), Decision::Ignore);
    }
}

#[test]
fn interrupt_does_not_count_as_success_or_retry() {
    let mut state = RetryState::default();
    failure(&mut state, "first", transient(), 1);
    assert_eq!(
        state.finish("interrupted", Some(&RuntimeTurnDetail::Interrupted), 2),
        Decision::Ignore
    );
    assert_eq!(state.attempts, 1);
}

#[test]
fn output_limit_continues_immediately_once_then_stops_once() {
    let mut state = RetryState::default();
    let signal = json!({"retryableKind":"output_limit","retryable":false});
    assert_eq!(
        failure(&mut state, "a", signal.clone(), 123),
        Decision::Schedule {
            attempt: 1,
            at: 123
        }
    );
    assert_eq!(
        failure(&mut state, "b", signal.clone(), 124),
        Decision::Stopped
    );
    assert_eq!(
        failure(&mut state, "c", signal.clone(), 125),
        Decision::Ignore
    );
    assert_eq!(state.finish("success", None, 126), Decision::Reset);
    assert_eq!(
        failure(&mut state, "d", signal, 127),
        Decision::Schedule {
            attempt: 1,
            at: 127
        }
    );
}

#[test]
fn non_retryable_failure_stops_once_with_or_without_signal() {
    for signal in [None, Some(json!({"retryable":false}))] {
        let mut state = RetryState::default();
        if let Some(signal) = signal {
            state.error = Some(("a".into(), serde_json::from_value(signal).unwrap()));
        }
        assert_eq!(
            state.finish("a", Some(&RuntimeTurnDetail::Failed), 1),
            Decision::Stopped
        );
        assert_eq!(
            state.finish("a", Some(&RuntimeTurnDetail::Failed), 2),
            Decision::Ignore
        );
    }
}

#[test]
fn model_unavailable_completes_without_retry_or_continue() {
    let refusal = RuntimeFailure::ModelUnavailable {
        model: "fixture".into(),
        message: "opaque refusal".into(),
    };
    let mut state = RetryState {
        unavailable_turn: Some(("refused".into(), refusal.clone())),
        ..Default::default()
    };
    assert_eq!(
        failure(&mut state, "refused", transient(), 100),
        Decision::ModelUnavailable(refusal)
    );
    assert_eq!(
        state.finish("refused", Some(&RuntimeTurnDetail::Failed), 100),
        Decision::Ignore
    );
}

#[test]
fn stopped_recovery_is_a_typed_retry_continuation_without_cli_text() {
    let cause = StopCause::Payment;
    let line = RecoveryLine::Stopped { cause };
    let item = line.chat_item("turn", 123);
    assert_eq!(
        item.system_subtype.as_deref(),
        Some(RECOVERY_STOPPED_SUBTYPE)
    );
    assert_eq!(
        item.tool_input,
        Some(json!({"continuation":"retry","nextStep":cause.next_step()}))
    );
    assert!(item.content.contains(cause.reason()));
    assert!(!item.content.contains("domios"));
    assert_eq!(
        item.timestamp.as_deref(),
        Some("1970-01-01T00:00:00.123+00:00")
    );
    assert_eq!(item.id, line.chat_item("turn", 456).id);
    let retrying = RecoveryLine::Retrying {
        attempt: 2,
        retry_at_ms: 10_123,
    }
    .chat_item("turn", 123);
    assert!(retrying.timestamp.is_some());
    assert_eq!(retrying.system_subtype.as_deref(), Some("automatic_retry"));
    assert_eq!(
        retrying.tool_input,
        Some(json!({"retryAtMs":10_123,"attempt":2,"limit":10}))
    );
    assert!(retrying
        .content
        .contains("scheduled for 1970-01-01T00:00:10.123+00:00"));
    assert!(!retrying.content.starts_with("Automatic retry: attempt"));
}
