use super::*;

use MessageKind::{Mesh, Message, Pebble, Reminder, Report, Telegram};
use SignalReceiver::{UnitHolder, Worker};
use SignalSender::{Above, OwnUtilityShell, OwnWorker, Owner, Sideways, System};

#[test]
fn signal_table() {
    let cases = [
        (UnitHolder, Owner, Message, true),
        (UnitHolder, Owner, Telegram, true),
        (UnitHolder, Owner, Pebble, true),
        (UnitHolder, Owner, Mesh, true),
        (UnitHolder, Above, Message, true),
        (UnitHolder, Sideways, Message, true),
        (UnitHolder, Owner, Reminder, true),
        (UnitHolder, Above, Report, false),
        (UnitHolder, OwnWorker, Report, false),
        (UnitHolder, OwnWorker, Message, false),
        (UnitHolder, OwnUtilityShell, Message, false),
        (
            UnitHolder,
            System(SystemSource::Curator),
            MessageKind::System,
            true,
        ),
        (
            UnitHolder,
            System(SystemSource::Heartbeat),
            MessageKind::System,
            true,
        ),
        (
            UnitHolder,
            System(SystemSource::PlanReminder),
            MessageKind::System,
            true,
        ),
        (
            UnitHolder,
            System(SystemSource::Continuation),
            MessageKind::System,
            false,
        ),
        (Worker, Owner, Message, false),
        (Worker, Above, Message, false),
        (
            Worker,
            System(SystemSource::Curator),
            MessageKind::System,
            false,
        ),
    ];
    for (receiver, sender, kind, expected) in cases {
        assert_eq!(
            is_work_signal(receiver, sender, kind),
            expected,
            "{receiver:?} {sender:?} {kind:?}"
        );
    }
}

#[test]
fn system_source_follows_context_tag_head() {
    assert_eq!(
        SystemSource::from_context(Some("curator:round_started:3")),
        SystemSource::Curator
    );
    assert_eq!(
        SystemSource::from_context(Some("system")),
        SystemSource::PlanReminder
    );
    assert_eq!(
        SystemSource::from_context(Some("notification-answer")),
        SystemSource::Continuation
    );
    assert_eq!(SystemSource::from_context(None), SystemSource::Continuation);
}
