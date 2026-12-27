use super::*;

fn idle() -> TurnEndFacts {
    TurnEndFacts {
        provider_alive: true,
        ended_normally: true,
        background_work: false,
        declared_wait: false,
        messaged_parent: false,
        question_pending: false,
        stop: None,
    }
}

#[test]
fn truly_idle_turn_end_is_the_only_idle_notice() {
    assert_eq!(decide(idle()), TurnEndNotice::IdleWithoutReport);
}

#[test]
fn alive_worker_with_a_reason_to_be_quiet_is_silent() {
    for facts in [
        TurnEndFacts {
            background_work: true,
            ..idle()
        },
        TurnEndFacts {
            declared_wait: true,
            ..idle()
        },
        TurnEndFacts {
            messaged_parent: true,
            ..idle()
        },
        TurnEndFacts {
            question_pending: true,
            ..idle()
        },
        TurnEndFacts {
            ended_normally: false,
            ..idle()
        },
    ] {
        assert_eq!(decide(facts), TurnEndNotice::Silent, "{facts:?}");
    }
}

#[test]
fn lost_provider_leaves_the_report_to_the_loss_owner() {
    let facts = TurnEndFacts {
        provider_alive: false,
        ..idle()
    };
    assert_eq!(decide(facts), TurnEndNotice::Silent);
}

#[test]
fn quota_stop_is_reported_with_reset_even_after_a_parent_message() {
    let stop = ProviderStop::Quota {
        resets_at_ms: Some(7),
    };
    let facts = TurnEndFacts {
        messaged_parent: true,
        background_work: true,
        ended_normally: false,
        stop: Some(stop),
        ..idle()
    };
    assert_eq!(decide(facts), TurnEndNotice::Stopped(stop));
}
