use super::*;

#[test]
fn push_scope_capacity_refuses_new_budgets_without_resetting_live_tab_counts() {
    let mut store = NotificationStore::new(1);
    assert!(store.admit_push_budget("tab:bound".into(), 1, 0));
    for index in 1..MAX_PUSH_SCOPES {
        assert!(store.admit_push_budget(format!("peer:{index}"), 1, 0));
    }
    assert!(!store.admit_push_budget("peer:new".into(), 1, 0));
    store.expire_retained(NOTIFICATION_AGE_MS);
    assert!(!store.admit_push_budget("tab:bound".into(), 1, NOTIFICATION_AGE_MS));
    assert!(store.admit_push_budget("peer:new".into(), 1, NOTIFICATION_AGE_MS));
}

#[test]
fn expiring_the_record_removes_its_answer_claim_and_channel_placements() {
    let mut store = NotificationStore::new(10);
    let id = store.add_ext(
        "opaque".into(),
        None,
        NotificationSeverity::Info,
        NotificationProvenance {
            tab_id: Some("tab".into()),
            ..Default::default()
        },
        Ask::offering(Some(vec![NotificationAction::Answer {
            label: "yes".into(),
        }])),
        Some(true),
        Some(NotifyLevel::ActionNeeded),
    );
    store.notifications[0].timestamp = 1;
    store.remember_channel_placement(&id, "telegram", "1:2");
    store.record_answer(&id, "yes");
    assert!(store.claim_answer_delivery(&id).is_some());
    store.mark_answer_unconfirmed(&id);
    assert!(store.expire_retained(NOTIFICATION_AGE_MS).is_empty());
    let expired = store.expire_retained(NOTIFICATION_AGE_MS + 1);
    assert_eq!(expired.len(), 1);
    assert_eq!(expired[0].0, id);
    assert_eq!(expired[0].1.as_ref().unwrap().placements.len(), 1);
    assert!(store.notification(&id).is_none());
    assert!(store.answer_claims.is_empty());
}

#[test]
fn coalesced_navigation_always_opens_the_latest_event_target() {
    let mut store = NotificationStore::new(10);
    let request = |event: &str, target: &str| PushRequest {
        scope: "opaque-scope".into(),
        level: NotifyLevel::Verbose,
        event_key: event.into(),
        title: "opaque-title".into(),
        body: None,
        severity: NotificationSeverity::Info,
        provenance: NotificationProvenance::default(),
        per_scope_limit: 0,
        sticky: None,
        ask: Ask::offering(Some(vec![NotificationAction::Url {
            label: "Open".into(),
            value: target.into(),
        }])),
    };
    let first = store.add_push(request("event-one", "first-target"));
    let next = store.add_push(request("event-two", "second-target"));
    assert_eq!(first.id(), next.id());
    assert_eq!(
        store.list(false)[0].actions,
        Some(vec![NotificationAction::Url {
            label: "Open".into(),
            value: "second-target".into()
        }])
    );
}

#[test]
fn test_notification_defaults_unread() {
    let mut store = NotificationStore::new(100);
    store.add("Test".into(), None, NotificationSeverity::Info, None, None);
    assert_eq!(store.unread_count(), 1);
    assert_eq!(store.list(true).len(), 1);
}

#[test]
fn test_mark_read() {
    let mut store = NotificationStore::new(100);
    let id = store.add("Test".into(), None, NotificationSeverity::Info, None, None);
    assert!(store.mark_read(&id));
    assert_eq!(store.unread_count(), 0);
    assert_eq!(store.list(true).len(), 0);
    assert_eq!(store.list(false).len(), 1);
}

#[test]
fn test_mark_read_nonexistent() {
    let mut store = NotificationStore::new(100);
    assert!(!store.mark_read("nonexistent"));
}

#[test]
fn resolving_a_stored_prompt_record_disables_its_choices_and_spends_channel_posts() {
    use crate::contract::NotificationAction;
    use codeterm_types::pty::{PendingPrompt, PromptIdentity, PromptKind, PromptOption};

    let prompt = PendingPrompt {
        request_id: None,
        question: "opaque prompt".into(),
        options: vec![
            PromptOption {
                label: "Choice one".into(),
                value: "1".into(),
            },
            PromptOption {
                label: "Choice two".into(),
                value: "2".into(),
            },
        ],
        sections: None,
        multi_select: None,
        submit_available: None,
        selected_values: None,
    };
    let identity = PromptIdentity::new(PromptKind::Provider, &prompt);
    let actions = prompt
        .options
        .iter()
        .map(|option| NotificationAction::RespondPromptOption {
            label: option.label.clone(),
            value: option.value.clone(),
            identity: identity.clone(),
        })
        .collect();
    let mut store = NotificationStore::new(10);
    let id = store.add_ext(
        "opaque title".into(),
        Some("opaque prompt".into()),
        NotificationSeverity::Warning,
        NotificationProvenance {
            tab_id: Some("asking-tab".into()),
            ..Default::default()
        },
        Ask::offering(Some(actions)),
        Some(true),
        Some(crate::push::NotifyLevel::ActionNeeded),
    );
    store.remember_channel_placement(&id, "telegram", "message-1");

    assert_eq!(
        store.resolve_prompt_notifications("asking-tab", &identity),
        vec![id.clone()]
    );
    let notification = store.notification(&id).expect("resolved notification");
    assert!(notification.resolved);
    assert!(notification.read);
    assert!(notification.actions.is_none());
    let spent = store
        .spent_question(&id)
        .expect("channel message to update");
    let rewritten = spent.message_for(crate::push::PushBounds::for_ceiling(4096));
    assert!(!rewritten.offers_choices());
    assert!(store
        .resolve_prompt_notifications("asking-tab", &identity)
        .is_empty());
}

#[test]
fn channel_placement_arriving_after_resolution_is_spent_immediately() {
    use crate::contract::NotificationAction;
    use codeterm_types::pty::{PendingPrompt, PromptIdentity, PromptKind, PromptOption};

    let prompt = PendingPrompt {
        request_id: None,
        question: "opaque prompt".into(),
        options: vec![PromptOption {
            label: "Choice one".into(),
            value: "1".into(),
        }],
        sections: None,
        multi_select: None,
        submit_available: None,
        selected_values: None,
    };
    let identity = PromptIdentity::new(PromptKind::Provider, &prompt);
    let action = NotificationAction::RespondPromptOption {
        label: prompt.options[0].label.clone(),
        value: prompt.options[0].value.clone(),
        identity: identity.clone(),
    };
    let mut store = NotificationStore::new(10);
    let id = store.add_ext(
        "opaque title".into(),
        Some(prompt.question),
        NotificationSeverity::Warning,
        NotificationProvenance {
            tab_id: Some("asking-tab".into()),
            ..Default::default()
        },
        Ask::offering(Some(vec![action])),
        Some(true),
        Some(crate::push::NotifyLevel::ActionNeeded),
    );

    assert_eq!(
        store.resolve_prompt_notifications("asking-tab", &identity),
        vec![id.clone()]
    );
    assert!(store.spent_question(&id).is_none());
    let spent = store
        .remember_channel_placement_and_spent_question(&id, "telegram", "late-message")
        .expect("receipt for the resolved record returns its spent form");
    assert!(store.notification(&id).unwrap().resolved);
    assert!(!spent
        .message_for(crate::push::PushBounds::for_ceiling(4096))
        .offers_choices());
}

#[test]
fn test_clear_specific() {
    let mut store = NotificationStore::new(100);
    let id1 = store.add("A".into(), None, NotificationSeverity::Info, None, None);
    let _id2 = store.add("B".into(), None, NotificationSeverity::Info, None, None);
    store.clear(Some(&id1));
    assert_eq!(store.list(false).len(), 1);
    assert_eq!(store.list(false)[0].title, "B");
}

#[test]
fn test_clear_all() {
    let mut store = NotificationStore::new(100);
    store.add("A".into(), None, NotificationSeverity::Info, None, None);
    store.add("B".into(), None, NotificationSeverity::Info, None, None);
    store.clear(None);
    assert_eq!(store.list(false).len(), 0);
}

#[test]
fn test_eviction() {
    let mut store = NotificationStore::new(3);
    store.add("A".into(), None, NotificationSeverity::Info, None, None);
    store.add("B".into(), None, NotificationSeverity::Info, None, None);
    store.add("C".into(), None, NotificationSeverity::Info, None, None);
    store.add("D".into(), None, NotificationSeverity::Info, None, None);
    assert_eq!(store.list(false).len(), 3);
    let titles: Vec<&str> = store.list(false).iter().map(|n| n.title.as_str()).collect();
    assert_eq!(titles, vec!["B", "C", "D"]);
}

#[test]
fn test_notification_severities() {
    let mut store = NotificationStore::new(100);
    store.add("Info".into(), None, NotificationSeverity::Info, None, None);
    store.add(
        "Warn".into(),
        None,
        NotificationSeverity::Warning,
        None,
        None,
    );
    store.add("Err".into(), None, NotificationSeverity::Error, None, None);
    let severities: Vec<&NotificationSeverity> =
        store.list(false).iter().map(|n| &n.severity).collect();
    assert_eq!(
        severities,
        vec![
            &NotificationSeverity::Info,
            &NotificationSeverity::Warning,
            &NotificationSeverity::Error
        ]
    );
}

#[test]
fn test_notification_with_body_and_tab() {
    let mut store = NotificationStore::new(100);
    store.add(
        "Title".into(),
        Some("Body text".into()),
        NotificationSeverity::Info,
        Some("tab-1".into()),
        Some("ws-1".into()),
    );
    let n = &store.list(false)[0];
    assert_eq!(n.title, "Title");
    assert_eq!(n.body.as_deref(), Some("Body text"));
    assert_eq!(n.tab_id.as_deref(), Some("tab-1"));
    assert_eq!(n.workspace_id.as_deref(), Some("ws-1"));
}

/// Every test here is synchronous and clock-free by construction: needing a
/// runtime or a time advance would prove a timer, not the mechanism.
mod notification_admission {
    use super::*;
    use crate::push;
    use std::collections::HashSet;

    const GENEROUS_LIMIT: u32 = 50;

    fn provenance_for(tab_id: &str) -> NotificationProvenance {
        NotificationProvenance {
            tab_id: Some(tab_id.to_string()),
            tab_title: Some("Worker lane".into()),
            workspace_id: Some("ws_lanes".into()),
            peer_name: None,
        }
    }

    fn request(
        tab_id: &str,
        level: NotifyLevel,
        supplied_key: Option<&str>,
        title: &str,
        body: &str,
        per_scope_limit: u32,
    ) -> PushRequest {
        let provenance = provenance_for(tab_id);
        PushRequest {
            scope: push::scope_key(&provenance),
            level,
            event_key: push::event_key(supplied_key, title),
            title: title.to_string(),
            body: Some(body.to_string()),
            severity: NotificationSeverity::Info,
            provenance,
            per_scope_limit,
            sticky: None,
            ask: Ask::default(),
        }
    }

    #[test]
    fn same_event_key_resend_retires_read_question() {
        for read in [false, true] {
            let question = |tab_id: &str, key: &str| {
                let mut request = request(
                    tab_id,
                    NotifyLevel::ActionNeeded,
                    Some(key),
                    "opaque-title",
                    "opaque-body",
                    GENEROUS_LIMIT,
                );
                request.ask = Ask::offering(Some(vec![NotificationAction::Answer {
                    label: "opaque-choice".into(),
                }]));
                request
            };
            let mut store = NotificationStore::new(10);
            let first = store.add_push(question("asker", "event")).id().to_string();
            let other_scope = store.add_push(question("other", "event")).id().to_string();
            let other_key = store
                .add_push(question("asker", "other-event"))
                .id()
                .to_string();
            if read {
                assert!(store.mark_read(&first));
            }
            let next = store.add_push(question("asker", "event"));
            assert!(matches!(next, PushAdmission::Deliver(_)));
            assert_ne!(first, next.id());
            let retired = store.notification(&first).unwrap();
            assert!(retired.resolved);
            assert!(retired.read);
            assert!(retired.actions.is_none());
            assert_eq!(retired.body.as_deref(), Some("opaque-body"));
            assert_eq!(
                store.record_answer(&first, "opaque-choice"),
                AnswerAdmission::NotOffered
            );
            assert!(store.offers_choice(next.id()));
            let fresh = store.answer_slot(next.id()).unwrap();
            assert_eq!(fresh.asked_from_tab.as_deref(), Some("asker"));
            assert!(fresh.answered.is_none());
            assert!(!fresh.delivered);
            assert!(!store.notification(&other_scope).unwrap().resolved);
            assert!(!store.notification(&other_key).unwrap().resolved);
            assert_eq!(store.list(false).len(), 4);
            assert_eq!(store.take_superseded(), vec![first]);
            assert!(store.take_superseded().is_empty());
        }
    }

    #[test]
    fn same_event_key_while_unread_is_a_duplicate() {
        const KEY: &str = "release-build";
        const FIRST_TITLE: &str = "Build started";
        const SECOND_TITLE: &str = "Build finished";
        const FIRST_BODY: &str = "compiling the workspace";
        const SECOND_BODY: &str = "artifacts are on disk";
        assert_ne!(
            FIRST_TITLE, SECOND_TITLE,
            "the two calls must differ in text so a text-hash dedup cannot pass this"
        );
        assert_ne!(FIRST_BODY, SECOND_BODY);

        let mut store = NotificationStore::new(10);
        let first = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some(KEY),
            FIRST_TITLE,
            FIRST_BODY,
            GENEROUS_LIMIT,
        ));
        let second = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some(KEY),
            SECOND_TITLE,
            SECOND_BODY,
            GENEROUS_LIMIT,
        ));

        assert!(matches!(first, PushAdmission::Deliver(_)));
        assert_eq!(second, PushAdmission::Duplicate(first.id().to_string()));
        assert!(!second.should_push());
        assert!(!second.opened_or_changed_record());
        assert_eq!(store.list(false).len(), 1, "no second record is created");
        assert_eq!(
            store.list(false)[0].title,
            FIRST_TITLE,
            "a duplicate leaves the open record untouched"
        );
    }

    #[test]
    fn reading_the_record_closes_the_boundary_for_the_same_key() {
        const KEY: &str = "release-build";
        let mut store = NotificationStore::new(10);
        let first = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some(KEY),
            "Build started",
            "one",
            GENEROUS_LIMIT,
        ));
        assert!(store.mark_read(first.id()));

        let after_read = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some(KEY),
            "Build started again",
            "two",
            GENEROUS_LIMIT,
        ));
        assert!(
            matches!(after_read, PushAdmission::Deliver(_)),
            "read closes the coalescing boundary — no timer does"
        );
        assert_ne!(after_read.id(), first.id());
        assert_eq!(store.list(false).len(), 2);
    }

    #[test]
    fn different_event_key_supersedes_in_place() {
        let mut store = NotificationStore::new(10);
        let first = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some("step-1"),
            "Step one done",
            "first body",
            GENEROUS_LIMIT,
        ));
        let second = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some("step-2"),
            "Step two done",
            "second body",
            GENEROUS_LIMIT,
        ));

        assert!(matches!(second, PushAdmission::Supersede(_)));
        assert!(second.should_push());
        assert_eq!(
            second.id(),
            first.id(),
            "in place means the same record id, not a new one"
        );
        let listed = store.list(false);
        assert_eq!(listed.len(), 1, "the inbox does not grow");
        assert_eq!(listed[0].title, "Step two done");
        assert_eq!(listed[0].body.as_deref(), Some("second body"));
        assert!(!listed[0].read);
    }

    #[test]
    fn per_tab_ceiling_suppresses_novel_event_keys() {
        const LIMIT: u32 = 3;
        let mut store = NotificationStore::new(10);
        let mut keys: Vec<String> = Vec::new();
        let mut outcomes: Vec<PushAdmission> = Vec::new();

        for step in 0..(LIMIT + 2) {
            let key = format!("novel-event-{step}");
            keys.push(key.clone());
            outcomes.push(store.add_push(request(
                "tab_a",
                NotifyLevel::Verbose,
                Some(&key),
                &format!("Progress {step}"),
                "body",
                LIMIT,
            )));
        }

        let unique: HashSet<&String> = keys.iter().collect();
        assert_eq!(
            unique.len(),
            keys.len(),
            "every key is novel, so the dedup branch cannot absorb any of them"
        );
        assert!(
            !outcomes
                .iter()
                .any(|o| matches!(o, PushAdmission::Duplicate(_))),
            "no admission may take the dedup branch in this fixture"
        );
        assert!(
            outcomes[..LIMIT as usize].iter().all(|o| o.should_push()),
            "everything under the ceiling still pushes"
        );
        assert!(
            outcomes[LIMIT as usize..]
                .iter()
                .all(|o| matches!(o, PushAdmission::Suppressed(_)) && !o.should_push()),
            "novel keys past the ceiling are suppressed"
        );
        assert_eq!(
            store.list(false).len(),
            1,
            "the durable record still lands and stays coalesced"
        );
    }

    #[test]
    fn clearing_the_inbox_does_not_reset_the_lifetime_ceiling() {
        const LIMIT: u32 = 1;
        let mut store = NotificationStore::new(10);
        let first = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some("event-1"),
            "One",
            "body",
            LIMIT,
        ));
        assert!(first.should_push());
        store.clear(None);

        let after_clear = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some("event-2"),
            "Two",
            "body",
            LIMIT,
        ));
        assert!(
            matches!(after_clear, PushAdmission::Suppressed(_)),
            "the ceiling is a lifetime count, so clearing cannot buy more pushes"
        );
    }

    #[test]
    fn closing_the_tab_scope_releases_its_slot_and_counter() {
        const LIMIT: u32 = 1;
        let mut store = NotificationStore::new(10);
        let scope = push::scope_key(&provenance_for("tab_a"));
        store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some("event-1"),
            "One",
            "body",
            LIMIT,
        ));
        store.close_push_scope(&scope);

        let reopened = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some("event-2"),
            "Two",
            "body",
            LIMIT,
        ));
        assert!(matches!(reopened, PushAdmission::Deliver(_)));
        assert_eq!(store.list(false).len(), 2);
    }

    #[test]
    fn missing_event_key_still_dedups_by_derived_identity() {
        let mut store = NotificationStore::new(10);
        let first = store.add_push(request(
            "tab_a",
            NotifyLevel::ActionNeeded,
            None,
            "Approval required",
            "first body",
            GENEROUS_LIMIT,
        ));
        let second = store.add_push(request(
            "tab_a",
            NotifyLevel::ActionNeeded,
            None,
            "Approval required",
            "second body",
            GENEROUS_LIMIT,
        ));

        assert_eq!(
            second,
            PushAdmission::Duplicate(first.id().to_string()),
            "omitting the key derives one, so dedup is never opt-in"
        );
        assert_eq!(store.list(false).len(), 1);
    }

    #[test]
    fn levels_and_scopes_do_not_share_a_slot() {
        let mut store = NotificationStore::new(10);
        let verbose = store.add_push(request(
            "tab_a",
            NotifyLevel::Verbose,
            Some("shared"),
            "A",
            "body",
            GENEROUS_LIMIT,
        ));
        let action_needed = store.add_push(request(
            "tab_a",
            NotifyLevel::ActionNeeded,
            Some("shared"),
            "B",
            "body",
            GENEROUS_LIMIT,
        ));
        let other_tab = store.add_push(request(
            "tab_b",
            NotifyLevel::Verbose,
            Some("shared"),
            "C",
            "body",
            GENEROUS_LIMIT,
        ));

        assert!(matches!(verbose, PushAdmission::Deliver(_)));
        assert!(matches!(action_needed, PushAdmission::Deliver(_)));
        assert!(matches!(other_tab, PushAdmission::Deliver(_)));
        assert_eq!(store.list(false).len(), 3);
    }

    #[test]
    fn a_failed_push_marks_the_record_without_removing_it() {
        let mut store = NotificationStore::new(10);
        let admitted = store.add_push(request(
            "tab_a",
            NotifyLevel::Failure,
            Some("event-1"),
            "Terminal failure",
            "body",
            GENEROUS_LIMIT,
        ));
        assert!(store.mark_push_failed(admitted.id()));
        assert!(!store.mark_push_failed("never-existed"));

        let listed = store.list(false);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, admitted.id());
        assert_eq!(listed[0].push_failed, Some(true));
    }
}

/// Every construction path that can carry a level writes it onto the
/// record. Payload assembly is covered in `service::notification`.
mod notification_level_field {
    use super::*;
    use crate::push;

    #[test]
    fn add_ext_stores_the_level_independent_of_severity() {
        let mut store = NotificationStore::new(10);
        let id = store.add_ext(
            "Which branch?".into(),
            None,
            NotificationSeverity::Info,
            NotificationProvenance::default(),
            Ask::default(),
            None,
            Some(NotifyLevel::ActionNeeded),
        );
        let listed = store.list(false);
        assert_eq!(listed[0].id, id);
        assert_eq!(listed[0].severity, NotificationSeverity::Info);
        assert_eq!(listed[0].level, Some(NotifyLevel::ActionNeeded));
    }

    #[test]
    fn add_ext_with_no_level_leaves_it_absent() {
        let mut store = NotificationStore::new(10);
        store.add_ext(
            "Still working".into(),
            None,
            NotificationSeverity::Info,
            NotificationProvenance::default(),
            Ask::default(),
            None,
            None,
        );
        assert_eq!(store.list(false)[0].level, None);
    }

    #[test]
    fn add_deduped_carries_a_declared_level_onto_the_record() {
        let mut store = NotificationStore::new(10);
        let admission = store.add_deduped(
            "Which branch?".into(),
            None,
            NotificationSeverity::Info,
            NotificationProvenance::default(),
            Ask::default(),
            None,
            Some(NotifyLevel::ActionNeeded),
        );
        let id = match admission {
            DeliveryAdmission::Deliver(id) => id,
            DeliveryAdmission::Duplicate(_) => panic!("first call must not dedupe"),
        };
        assert_eq!(store.level(&id), Some(NotifyLevel::ActionNeeded));
    }

    #[test]
    fn add_push_writes_the_request_level_on_both_fresh_and_superseded_records() {
        let mut store = NotificationStore::new(10);
        let provenance = NotificationProvenance {
            tab_id: Some("tab_a".into()),
            ..Default::default()
        };
        let fresh = store.add_push(PushRequest {
            scope: push::scope_key(&provenance),
            level: NotifyLevel::Failure,
            event_key: push::event_key(Some("step-1"), "Step one"),
            title: "Step one".into(),
            body: None,
            severity: NotificationSeverity::Info,
            provenance: provenance.clone(),
            per_scope_limit: 50,
            sticky: None,
            ask: Ask::default(),
        });
        assert_eq!(store.level(fresh.id()), Some(NotifyLevel::Failure));

        let superseded = store.add_push(PushRequest {
            scope: push::scope_key(&provenance),
            level: NotifyLevel::Failure,
            event_key: push::event_key(Some("step-2"), "Step two"),
            title: "Step two".into(),
            body: None,
            severity: NotificationSeverity::Info,
            provenance,
            per_scope_limit: 50,
            sticky: None,
            ask: Ask::default(),
        });
        assert_eq!(superseded.id(), fresh.id(), "supersede reuses the record");
        assert_eq!(store.level(superseded.id()), Some(NotifyLevel::Failure));
    }

    #[test]
    fn add_deduped_escalates_quiet_notice_to_interrupting_level_once() {
        let mut store = NotificationStore::new(10);
        let provenance = NotificationProvenance {
            tab_id: Some("tab_a".into()),
            ..Default::default()
        };
        let quiet = store.add_deduped(
            "Agent has a question".into(),
            Some("Which?".into()),
            NotificationSeverity::Warning,
            provenance.clone(),
            Ask::about(TabCondition::AgentQuestion, None),
            Some(true),
            None,
        );
        let DeliveryAdmission::Deliver(quiet_id) = quiet else {
            panic!("first quiet notice must deliver");
        };
        assert_eq!(store.level(&quiet_id), None);

        let escalated = store.add_deduped(
            "Agent has a question".into(),
            Some("Which?".into()),
            NotificationSeverity::Warning,
            provenance.clone(),
            Ask::about(TabCondition::AgentQuestion, None),
            Some(true),
            Some(NotifyLevel::ActionNeeded),
        );
        let DeliveryAdmission::Deliver(escalated_id) = escalated else {
            panic!("quiet notice must escalate to ActionNeeded");
        };
        assert_ne!(escalated_id, quiet_id);
        assert!(store.notification(&quiet_id).unwrap().resolved);
        assert_eq!(store.take_superseded(), vec![quiet_id]);
        assert_eq!(store.level(&escalated_id), Some(NotifyLevel::ActionNeeded));

        let repeated = store.add_deduped(
            "Agent has a question".into(),
            Some("Which?".into()),
            NotificationSeverity::Warning,
            provenance,
            Ask::about(TabCondition::AgentQuestion, None),
            Some(true),
            Some(NotifyLevel::ActionNeeded),
        );
        assert_eq!(repeated, DeliveryAdmission::Duplicate(escalated_id));
    }
}

mod notification_deep_link {
    use super::super::*;

    #[test]
    fn notification_deep_link_target_persists_and_serializes() {
        let mut store = NotificationStore::new(10);
        let id = store.add(
            "Approve?".into(),
            None,
            NotificationSeverity::Info,
            None,
            None,
        );
        assert!(store.set_target(
            &id,
            NotificationTarget::from_hints(Some("tab-target"), Some("needs-you-message-1")),
        ));

        let record = store.notification(&id).expect("record stays in the store");
        assert_eq!(record.target_tab_id.as_deref(), Some("tab-target"));
        assert_eq!(
            record.chat_message_id.as_deref(),
            Some("needs-you-message-1")
        );
        let listed = serde_json::to_value(store.list(false)).unwrap();
        assert_eq!(listed[0]["target_tab_id"], "tab-target");
        assert_eq!(listed[0]["chat_message_id"], "needs-you-message-1");
    }

    #[test]
    fn notification_deep_link_old_record_serializes_without_target_keys() {
        let mut store = NotificationStore::new(10);
        let id = store.add(
            "Legacy".into(),
            None,
            NotificationSeverity::Info,
            None,
            None,
        );
        let record = serde_json::to_value(store.notification(&id).unwrap()).unwrap();
        assert!(record.get("target_tab_id").is_none());
        assert!(record.get("chat_message_id").is_none());
        assert_eq!(record["title"], "Legacy", "the old shape stays readable");
    }

    #[test]
    fn notification_deep_link_set_target_refuses_a_missing_record() {
        let mut store = NotificationStore::new(10);
        assert!(!store.set_target(
            "never-stored",
            NotificationTarget::from_hints(Some("tab-target"), Some("m-1")),
        ));
    }

    #[test]
    fn notification_deep_link_hints_drop_blank_and_orphan_ids() {
        assert_eq!(
            NotificationTarget::from_hints(Some("  "), Some("m-1")),
            NotificationTarget::default(),
            "a message id without its tab names nothing"
        );
        let trimmed = NotificationTarget::from_hints(Some(" tab-target "), Some(" "));
        assert_eq!(trimmed.tab_id.as_deref(), Some("tab-target"));
        assert_eq!(trimmed.chat_message_id, None);
    }
}

#[test]
fn provider_update_summary_mutates_one_record_without_reopening_read_state() {
    let mut store = NotificationStore::new(10);
    let id = store.add(
        "initial".into(),
        Some("pending".into()),
        NotificationSeverity::Info,
        None,
        None,
    );
    store.mark_read(&id);
    assert!(store
        .update_summary(&id, "complete".into(), "new counts".into())
        .is_some());
    assert!(store
        .update_summary(&id, "complete".into(), "new counts".into())
        .is_none());
    let record = store.notification(&id).unwrap();
    assert!(record.read);
    assert_eq!(record.body.as_deref(), Some("new counts"));
    assert_eq!(store.list(false).len(), 1);
}
