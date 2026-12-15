//! `notify_gate` at the sink: what an agent's `domios notify` call actually
//! reaches, proved against the same fail-closed standard the push channel meets.

use super::*;
use crate::notification::store::NotificationStore;
use codeterm_types::config::schema::{AgentLevelChoice, NotificationConfig};
use parking_lot::Mutex;
use std::sync::Arc;

#[test]
fn local_owner_events_do_not_coalesce_distinct_arrivals_or_spend_push_allowance() {
    let sinks = Sinks::new();
    let mut ids = Vec::new();
    for _ in 0..2 {
        ids.push(create_notification_with_delivery(
            NotificationAdmission::LocalEvent,
            &sinks.store,
            |_, _| panic!("Unexpected native notification"),
            "same short preview".into(),
            None,
            Some("info"),
            Ask::default(),
            None,
            NotificationOrigin::default(),
            |_| None,
            PushDispatch::inert(),
            SurfaceDispatch::silent(),
            |payload| sinks.emitted.lock().push(payload),
        ));
    }
    assert_ne!(ids[0], ids[1]);
    assert_eq!(sinks.records(), 2);
    assert_eq!(sinks.emitted.lock().len(), 2);
    let pushes = Mutex::new(0);
    create_notification_with_delivery(
        NotificationAdmission::Explicit,
        &sinks.store,
        |_, _| panic!("Unexpected native notification"),
        "push preview".into(),
        None,
        Some("info"),
        Ask::default(),
        None,
        NotificationOrigin::default(),
        |_| None,
        PushDispatch {
            intent: PushIntent {
                level: Some(NotifyLevel::Verbose),
                event_key: Some("event".into()),
            },
            per_scope_limit: 1,
            deliver: |_| {
                *pushes.lock() += 1;
                Ok(())
            },
        },
        SurfaceDispatch::silent(),
        |_| {},
    );
    assert_eq!(*pushes.lock(), 1);
}

struct Sinks {
    store: NotifState,
    native: Mutex<Vec<String>>,
    emitted: Mutex<Vec<serde_json::Value>>,
}

impl Sinks {
    fn new() -> Self {
        Self {
            store: Arc::new(Mutex::new(NotificationStore::new(10))),
            native: Mutex::new(Vec::new()),
            emitted: Mutex::new(Vec::new()),
        }
    }

    fn records(&self) -> usize {
        self.store.lock().list(false).len()
    }
}

/// The surface is switched on so the per-level columns are what decide. The
/// shipped master switch is off, and inheriting it would silence every level
/// before its row was read.
fn policy_allowing(levels: &[NotifyLevel]) -> DesktopPolicy {
    DesktopPolicy::from_config(&NotificationConfig {
        desktop: true,
        agent_levels: NotifyLevel::ALL
            .into_iter()
            .map(|level| {
                let mut row = AgentLevelChoice::open(level.as_str(), &[]);
                row.set(
                    codeterm_notification_core::contract::NotifyDestination::Desktop,
                    levels.contains(&level),
                );
                row
            })
            .collect(),
        ..NotificationConfig::default()
    })
}

/// One agent notification through the explicit verb's own code path.
fn notify(sinks: &Sinks, title: &str, desktop: SurfaceDispatch) -> String {
    create_notification_with_delivery(
        NotificationAdmission::Explicit,
        &sinks.store,
        |title, _| sinks.native.lock().push(title.to_string()),
        title.to_string(),
        Some("agent body".into()),
        Some("info"),
        crate::notification::store::Ask::default(),
        None,
        NotificationOrigin::default(),
        |_| None,
        PushDispatch::inert(),
        desktop,
        |payload| sinks.emitted.lock().push(payload),
    )
}

/// The shipped grid routes nothing to the desktop, so the gate is asked of a
/// user who switched the surface on and opened every level's column.
fn opted_in_config() -> NotificationConfig {
    let mut cfg = NotificationConfig {
        desktop: true,
        ..NotificationConfig::default()
    };
    for row in &mut cfg.agent_levels {
        row.set(
            codeterm_notification_core::contract::NotifyDestination::Desktop,
            true,
        );
    }
    cfg
}

fn opted_in(declared: Option<NotifyLevel>) -> SurfaceDispatch {
    let cfg = opted_in_config();
    SurfaceDispatch {
        declared,
        desktop: DesktopPolicy::from_config(&cfg),
    }
}

#[test]
fn notify_gate_allowed_level_reaches_the_desktop_sink() {
    let sinks = Sinks::new();
    for level in NotifyLevel::ALL {
        notify(&sinks, level.as_str(), opted_in(Some(level)));
    }

    assert_eq!(
        sinks.native.lock().len(),
        NotifyLevel::ALL.len(),
        "every level of the closed set reaches the toast once the user opted in"
    );
    assert_eq!(sinks.records(), NotifyLevel::ALL.len());
    assert_eq!(sinks.emitted.lock().len(), NotifyLevel::ALL.len());
}

#[test]
fn notify_gate_unlevelled_notification_never_reaches_the_desktop_sink() {
    let sinks = Sinks::new();
    let id = notify(&sinks, "step 4 of 9", opted_in(None));

    assert!(
        sinks.native.lock().is_empty(),
        "an unlevelled agent notification fails closed at the desktop sink"
    );
    assert_eq!(
        sinks.records(),
        1,
        "the record still exists: the message is not interrupting, not erased"
    );
    assert_eq!(sinks.emitted.lock().len(), 1, "the bell route still fires");
    assert_eq!(sinks.emitted.lock()[0]["id"], id);
}

#[test]
fn notify_gate_user_disabled_level_keeps_the_record_but_not_the_toast() {
    let sinks = Sinks::new();
    let only_failures = |declared| SurfaceDispatch {
        declared: Some(declared),
        desktop: policy_allowing(&[NotifyLevel::Failure]),
    };

    notify(&sinks, "verbose", only_failures(NotifyLevel::Verbose));
    notify(
        &sinks,
        "action needed",
        only_failures(NotifyLevel::ActionNeeded),
    );
    assert!(
        sinks.native.lock().is_empty(),
        "levels the user turned off do not reach the sink"
    );

    notify(&sinks, "failure", only_failures(NotifyLevel::Failure));
    assert_eq!(sinks.native.lock().as_slice(), &["failure"]);
    assert_eq!(sinks.records(), 3, "every message kept its record");
}

#[test]
fn notify_gate_master_desktop_toggle_off_silences_every_level() {
    let sinks = Sinks::new();
    let cfg = NotificationConfig {
        desktop: false,
        ..NotificationConfig::default()
    };

    for level in NotifyLevel::ALL {
        notify(
            &sinks,
            level.as_str(),
            SurfaceDispatch {
                declared: Some(level),
                desktop: DesktopPolicy::from_config(&cfg),
            },
        );
    }

    assert!(sinks.native.lock().is_empty());
    assert_eq!(sinks.records(), NotifyLevel::ALL.len());
}

/// Diagnostic routes bypass the inbox and every user-facing surface.
#[test]
fn notify_gate_leaves_diagnostics_out_of_the_inbox() {
    let sinks = Sinks::new();

    for source in ["service/spawn.rs", "cron/scheduler.rs"] {
        create_notification_with_delivery(
            NotificationAdmission::Diagnostic,
            &sinks.store,
            |title, _| sinks.native.lock().push(title.to_string()),
            format!("Diagnostic from {source}"),
            Some("warning detail".into()),
            Some("warning"),
            crate::notification::store::Ask::default(),
            None,
            NotificationOrigin::default(),
            |_| None,
            PushDispatch::inert(),
            SurfaceDispatch::silent(),
            |payload| sinks.emitted.lock().push(payload),
        );
    }
    assert_eq!(sinks.records(), 0, "diagnostics still bypass the inbox");
    assert!(sinks.native.lock().is_empty());
    assert!(sinks.emitted.lock().is_empty());
}

/// Dedupe answers "is this new?", the gate answers "is this allowed?".
/// Neither answer stands in for the other.
#[test]
fn notify_gate_and_dedupe_are_separate_decisions() {
    let sinks = Sinks::new();

    let first = notify(
        &sinks,
        "approval needed",
        opted_in(Some(NotifyLevel::ActionNeeded)),
    );
    let repeat = notify(
        &sinks,
        "approval needed",
        opted_in(Some(NotifyLevel::ActionNeeded)),
    );
    assert_eq!(repeat, first, "dedupe kept one record for one message");
    assert_eq!(
        sinks.native.lock().len(),
        1,
        "allowed and new toasts once; allowed and repeated does not toast again"
    );

    let quiet = notify(&sinks, "step 4 of 9", opted_in(None));
    assert_ne!(quiet, first, "a different message is a different record");
    assert_eq!(
        sinks.native.lock().len(),
        1,
        "new but not allowed adds a record without a toast"
    );
    assert_eq!(sinks.records(), 2);
}

/// The panel is the complete log, and this event is the ONLY live path into it —
/// the frontend's other ingress is `list_notifications`, which runs at mount.
/// Gating it on a stored `bell` column therefore did not mean "this level does
/// not reach the bell": it meant the record existed while the panel silently
/// lagged until the next mount. Every level reaches the panel, whatever the
/// column that used to gate it still holds.
#[test]
fn notify_gate_a_stored_bell_of_false_still_reaches_the_panel_at_every_level() {
    let sinks = Sinks::new();
    let mut cfg = opted_in_config();
    for row in &mut cfg.agent_levels {
        row.set(
            codeterm_notification_core::contract::NotifyDestination::Bell,
            false,
        );
    }
    assert!(
        cfg.agent_levels
            .iter()
            .all(|row| !row.allows(codeterm_notification_core::contract::NotifyDestination::Bell)),
        "the fixture stores the column closed on every row, so what follows means something"
    );

    let mut ids = Vec::new();
    for level in NotifyLevel::ALL {
        ids.push(notify(
            &sinks,
            level.as_str(),
            SurfaceDispatch {
                declared: Some(level),
                desktop: DesktopPolicy::from_config(&cfg),
            },
        ));
    }

    assert_eq!(
        sinks.records(),
        NotifyLevel::ALL.len(),
        "every level kept its record, as it always did"
    );
    let emitted = sinks.emitted.lock();
    assert_eq!(
        emitted.len(),
        NotifyLevel::ALL.len(),
        "and every one of them reached the panel live rather than waiting for a remount"
    );
    for (index, level) in NotifyLevel::ALL.into_iter().enumerate() {
        assert_eq!(
            emitted[index]["id"],
            ids[index],
            "{} arrived",
            level.as_str()
        );
        assert_eq!(emitted[index]["level"], level.as_str());
    }
}

#[test]
fn only_agent_notify_send_with_a_caller_reaches_the_bell_list() {
    let sinks = Sinks::new();
    for (source, caller) in [
        (NoticeSource::System, false),
        (NoticeSource::System, true),
        (NoticeSource::AgentNotifySend, false),
        (NoticeSource::AgentNotifySend, true),
    ] {
        let admission = match destination(source, caller) {
            NoticeDestination::Bell => NotificationAdmission::Explicit,
            NoticeDestination::Log => NotificationAdmission::Diagnostic,
        };
        create_notification_with_delivery(
            admission,
            &sinks.store,
            |_, _| panic!("desktop disabled"),
            format!("{source:?}-{caller}"),
            None,
            None,
            Ask::default(),
            None,
            NotificationOrigin::local_tab("asking-tab".into()),
            |candidate| {
                Some(NotificationProvenance {
                    tab_id: Some(candidate.into()),
                    ..Default::default()
                })
            },
            PushDispatch::inert(),
            SurfaceDispatch::silent(),
            |payload| sinks.emitted.lock().push(payload),
        );
    }
    assert_eq!(sinks.records(), 1);
    assert_eq!(sinks.emitted.lock().len(), 1);
    assert_eq!(
        sinks.store.lock().list(false)[0].tab_id.as_deref(),
        Some("asking-tab")
    );
}

#[test]
fn notification_created_event_includes_snake_case_tab_condition() {
    use crate::notification::dedupe::TabCondition;
    use crate::notification::deep_link::NotificationTarget;

    let sinks = Sinks::new();
    let question_id = create_notification_with_delivery(
        NotificationAdmission::Explicit,
        &sinks.store,
        |_, _| panic!("desktop disabled"),
        "Agent has a question".into(),
        Some("Which option?".into()),
        Some("info"),
        Ask::about(TabCondition::AgentQuestion, None),
        Some(true),
        NotificationOrigin {
            caller_tab_id: Some("asking-tab".into()),
            target: NotificationTarget {
                tab_id: Some("asking-tab".into()),
                chat_message_id: Some("msg-1".into()),
            },
            ..Default::default()
        },
        |candidate| {
            Some(NotificationProvenance {
                tab_id: Some(candidate.into()),
                tab_title: Some("QaMt".into()),
                ..Default::default()
            })
        },
        PushDispatch::inert(),
        SurfaceDispatch::silent(),
        |payload| sinks.emitted.lock().push(payload),
    );
    create_notification_with_delivery(
        NotificationAdmission::Explicit,
        &sinks.store,
        |_, _| panic!("desktop disabled"),
        "Plain notice".into(),
        None,
        Some("info"),
        Ask::default(),
        None,
        NotificationOrigin::local_tab("asking-tab".into()),
        |candidate| {
            Some(NotificationProvenance {
                tab_id: Some(candidate.into()),
                ..Default::default()
            })
        },
        PushDispatch::inert(),
        SurfaceDispatch::silent(),
        |payload| sinks.emitted.lock().push(payload),
    );
    let stored = sinks
        .store
        .lock()
        .notification(&question_id)
        .cloned()
        .expect("stored notification");
    let emitted = sinks.emitted.lock();
    assert_eq!(emitted.len(), 2);
    assert_eq!(emitted[0], serde_json::to_value(&stored).unwrap());
    assert_eq!(emitted[0]["condition"], "agent_question");
    assert_eq!(emitted[0]["tab_title"], "QaMt");
    assert_eq!(emitted[0]["target_tab_id"], "asking-tab");
    assert_eq!(emitted[0]["chat_message_id"], "msg-1");
    assert!(emitted[1].get("condition").is_none());
}
