use super::*;
use url::Url;

const CAUSES: [TransientStart; 5] = [
    TransientStart::HelperMissing,
    TransientStart::ConnectionRefused,
    TransientStart::ServerRestarting,
    TransientStart::ServerUpdating,
    TransientStart::Deadline,
];

#[test]
fn server_side_causes_are_transient_and_stated_refusals_stay_permanent() {
    for cause in CAUSES {
        for code in [
            FailureCode::ClientRetryRefused,
            FailureCode::ClientRetryFailed,
            FailureCode::NativeDisconnect,
            FailureCode::ServerAttachmentFailed,
        ] {
            assert_eq!(classify(code, Some(cause)), FailureClass::Transient(cause));
        }
        for refusal in [
            FailureCode::StartupRefused,
            FailureCode::ServerAttachmentRefused,
        ] {
            assert_eq!(classify(refusal, Some(cause)), FailureClass::Permanent);
        }
    }
    assert_eq!(
        classify(FailureCode::ClientRetryRefused, None),
        FailureClass::Permanent
    );
    let failure = FrontendFailure::new(FailureCode::ClientRetryRefused, "opaque-cause-3")
        .with_transient(Some(TransientStart::HelperMissing));
    assert_eq!(
        classify_failure(&failure),
        FailureClass::Transient(TransientStart::HelperMissing)
    );
}

#[test]
fn a_transient_failure_waits_and_a_permanent_one_shows_the_reason() {
    assert_eq!(
        Phase::after_failure(FailureClass::Transient(TransientStart::ServerUpdating)),
        (
            Phase::Waiting(TransientStart::ServerUpdating),
            Effect::ShowWaiting(TransientStart::ServerUpdating)
        )
    );
    assert_eq!(
        Phase::after_failure(FailureClass::Permanent),
        (Phase::Failed, Effect::ShowFailure)
    );
}

#[test]
fn retry_starts_a_visible_attempt_from_every_phase() {
    for phase in [
        Phase::Waiting(TransientStart::ConnectionRefused),
        Phase::Attempting {
            signal_pending: false,
        },
        Phase::Attempting {
            signal_pending: true,
        },
        Phase::Recovered,
        Phase::Failed,
    ] {
        assert_eq!(
            phase.step(Event::Retry),
            (
                Phase::Attempting {
                    signal_pending: false
                },
                Effect::StartAttempt { progress: true }
            ),
            "{phase:?}"
        );
    }
}

#[test]
fn a_server_event_ends_the_wait_and_success_recovers() {
    let (phase, effect) = Phase::Waiting(TransientStart::HelperMissing).step(Event::ServerSignal);
    assert_eq!(effect, Effect::StartAttempt { progress: false });
    assert_eq!(
        phase.step(Event::AttemptSucceeded),
        (Phase::Recovered, Effect::Nothing)
    );
}

#[test]
fn a_still_transient_attempt_waits_again_for_the_next_event() {
    let attempting = Phase::Attempting {
        signal_pending: false,
    };
    let failed = Event::AttemptFailed(FailureClass::Transient(TransientStart::ServerUpdating));
    assert_eq!(
        attempting.step(failed),
        (
            Phase::Waiting(TransientStart::ServerUpdating),
            Effect::ShowWaiting(TransientStart::ServerUpdating)
        )
    );
    assert_eq!(
        attempting.step(Event::AttemptFailed(FailureClass::Permanent)),
        (Phase::Failed, Effect::ShowFailure)
    );
}

#[test]
fn an_event_during_an_attempt_is_not_lost() {
    let (phase, effect) = Phase::Attempting {
        signal_pending: false,
    }
    .step(Event::ServerSignal);
    assert_eq!(effect, Effect::Nothing);
    let (phase, effect) = phase.step(Event::AttemptFailed(FailureClass::Transient(
        TransientStart::ConnectionRefused,
    )));
    assert_eq!(effect, Effect::StartAttempt { progress: false });
    assert_eq!(
        phase,
        Phase::Attempting {
            signal_pending: false
        }
    );
}

#[test]
fn the_failure_bound_ends_waiting_and_attempting_and_stale_results_are_ignored() {
    for phase in [
        Phase::Waiting(TransientStart::Deadline),
        Phase::Attempting {
            signal_pending: true,
        },
    ] {
        assert_eq!(
            phase.step(Event::Deadline),
            (Phase::Failed, Effect::ShowFailure)
        );
    }
    let waiting = Phase::Waiting(TransientStart::ServerRestarting);
    assert_eq!(
        waiting.step(Event::AttemptSucceeded),
        (waiting, Effect::Nothing)
    );
    for settled in [Phase::Recovered, Phase::Failed] {
        for event in [
            Event::ServerSignal,
            Event::Deadline,
            Event::AttemptSucceeded,
        ] {
            assert_eq!(settled.step(event), (settled, Effect::Nothing));
        }
    }
}

#[test]
fn the_retry_button_dispatches_the_retry_action() {
    let retry = Url::parse("domios-shell://retry").unwrap();
    assert_eq!(ShellAction::from_url(&retry), Some(ShellAction::Retry));
    let (_, effect) = Phase::Failed.step(Event::Retry);
    assert_eq!(effect, Effect::StartAttempt { progress: true });
    assert_eq!(
        ShellAction::from_url(&Url::parse("domios-shell://quit").unwrap()),
        Some(ShellAction::Quit)
    );
    for refused in ["domios-shell://unknown", "https://retry/"] {
        assert_eq!(ShellAction::from_url(&Url::parse(refused).unwrap()), None);
    }
}
