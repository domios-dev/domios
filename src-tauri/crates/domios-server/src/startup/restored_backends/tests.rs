use super::{ordered_ids, run_transport_waves, run_wave, RestoreBudgets, RestoreTransport};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

#[test]
fn bounded_transports_progress_independently_without_starving_queued_tabs() {
    let (entered, observed) = mpsc::channel();
    let (release_pty, pty_tokens) = mpsc::channel();
    let (release_chat, chat_tokens) = mpsc::channel();
    let pty_tokens = Mutex::new(pty_tokens);
    let chat_tokens = Mutex::new(chat_tokens);
    let worker = std::thread::spawn(move || {
        let items = [RestoreTransport::Chat; 6]
            .into_iter()
            .chain([RestoreTransport::Pty; 7])
            .collect::<Vec<_>>();
        run_transport_waves(
            &items,
            RestoreBudgets {
                foreground: 1,
                background: 4,
                chat_foreground: 1,
                chat_background: 2,
            },
            |kind| *kind,
            || vec![super::Priority::Background; 13],
            |_| Ok(()),
            |kind, _, ()| {
                entered.send(*kind).unwrap();
                match kind {
                    RestoreTransport::Pty => pty_tokens.lock().unwrap().recv().unwrap(),
                    RestoreTransport::Chat => chat_tokens.lock().unwrap().recv().unwrap(),
                }
                Ok(())
            },
        )
    });
    let first = (0..6)
        .map(|_| observed.recv_timeout(Duration::from_secs(2)).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        first
            .iter()
            .filter(|kind| **kind == RestoreTransport::Pty)
            .count(),
        4
    );
    assert_eq!(
        first
            .iter()
            .filter(|kind| **kind == RestoreTransport::Chat)
            .count(),
        2
    );
    assert!(matches!(
        observed.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    for _ in 0..7 {
        release_pty.send(()).unwrap();
    }
    for _ in 0..3 {
        assert_eq!(
            observed.recv_timeout(Duration::from_secs(2)).unwrap(),
            RestoreTransport::Pty
        );
    }
    for _ in 0..6 {
        release_chat.send(()).unwrap();
    }
    for _ in 0..4 {
        assert_eq!(
            observed.recv_timeout(Duration::from_secs(2)).unwrap(),
            RestoreTransport::Chat
        );
    }
    assert_eq!(worker.join().unwrap(), vec![Ok(()); 13]);
}

#[test]
fn general_tabs_precede_projects_then_recent_activity_wins() {
    let ids = ordered_ids(vec![
        ("project-old".into(), false, Some(1)),
        ("general-old".into(), true, Some(1)),
        ("project-new".into(), false, Some(9)),
        ("general-new".into(), true, Some(2)),
        ("unknown".into(), false, None),
    ]);
    assert_eq!(
        ids,
        [
            "general-new",
            "general-old",
            "project-new",
            "project-old",
            "unknown"
        ]
    );
}

#[test]
fn wave_reads_current_focus_when_each_slot_becomes_free() {
    let focused = AtomicUsize::new(0);
    let launched = Mutex::new(Vec::new());
    let results = run_wave(
        &[0, 1, 2, 3, 4],
        1,
        || Some(focused.load(Ordering::Relaxed)),
        |_| Ok(()),
        |item| {
            launched.lock().unwrap().push(*item);
            focused.store(if *item == 0 { 4 } else { 3 }, Ordering::Relaxed);
            Ok(())
        },
    );
    assert_eq!(launched.into_inner().unwrap(), [0, 4, 3, 1, 2]);
    assert_eq!(results, vec![Ok(()); 5]);
}

#[test]
fn each_cwd_is_validated_before_its_slot_starts_and_failures_are_isolated() {
    let events = Mutex::new(Vec::new());
    let results = run_wave(
        &[0, 1, 2, 3],
        4,
        || None,
        |item| {
            events.lock().unwrap().push(("validate", *item));
            if *item == 0 {
                Err("missing-cwd".into())
            } else {
                Ok(())
            }
        },
        |item| {
            let mut events = events.lock().unwrap();
            assert!(events.contains(&("validate", *item)));
            events.push(("materialize", *item));
            if *item == 2 {
                Err("spawn-refused".into())
            } else {
                Ok(())
            }
        },
    );
    assert_eq!(
        results,
        [
            Err("missing-cwd".into()),
            Ok(()),
            Err("spawn-refused".into()),
            Ok(())
        ]
    );
    let events = events.into_inner().unwrap();
    assert!(!events.contains(&("materialize", 0)));
    assert_eq!(events.len(), 7);
}

#[test]
fn saved_and_touched_foreground_materialize_while_background_stages_are_held() {
    use super::{AdmissionPermit, Priority};
    const DEADLINE: Duration = Duration::from_secs(5);
    for kind in [RestoreTransport::Pty, RestoreTransport::Chat] {
        for saved in [true, false] {
            let (entered, observed) = mpsc::channel();
            let (release_check, check) = mpsc::channel();
            let (release_backend, backend) = mpsc::channel();
            let check = Mutex::new(check);
            let backend = Mutex::new(backend);
            let foreground = Arc::new(AtomicUsize::new(if saved { 2 } else { usize::MAX }));
            let current = foreground.clone();
            let worker = std::thread::spawn(move || {
                run_transport_waves(
                    &[0, 1, 2],
                    RestoreBudgets {
                        foreground: 1,
                        background: 2,
                        chat_foreground: 1,
                        chat_background: 2,
                    },
                    |_| kind,
                    || {
                        (0..3)
                            .map(|index| {
                                if index == current.load(Ordering::SeqCst) {
                                    Priority::Focused
                                } else {
                                    Priority::Background
                                }
                            })
                            .collect()
                    },
                    |item| {
                        if *item == 0 {
                            entered.send("background cwd held").unwrap();
                            check.lock().unwrap().recv_timeout(DEADLINE).unwrap();
                        }
                        Ok(())
                    },
                    |item, admission, ()| {
                        match item {
                            1 => {
                                entered.send("background backend held").unwrap();
                                backend.lock().unwrap().recv_timeout(DEADLINE).unwrap();
                            }
                            2 => {
                                assert_eq!(admission.priority, Priority::Focused);
                                assert_eq!(admission.permit, AdmissionPermit::Reserved);
                                entered.send("foreground usable").unwrap();
                            }
                            _ => {}
                        }
                        Ok(())
                    },
                )
            });
            if !saved {
                let mut held = [
                    observed.recv_timeout(DEADLINE).unwrap(),
                    observed.recv_timeout(DEADLINE).unwrap(),
                ];
                held.sort_unstable();
                assert_eq!(held, ["background backend held", "background cwd held"]);
                foreground.store(2, Ordering::SeqCst);
                super::changes().notify();
                assert_eq!(
                    observed.recv_timeout(DEADLINE).unwrap(),
                    "foreground usable"
                );
            } else {
                let mut events = (0..3)
                    .map(|_| observed.recv_timeout(DEADLINE).unwrap())
                    .collect::<Vec<_>>();
                events.sort_unstable();
                assert_eq!(
                    events,
                    [
                        "background backend held",
                        "background cwd held",
                        "foreground usable"
                    ]
                );
            }
            release_check.send(()).unwrap();
            release_backend.send(()).unwrap();
            assert_eq!(worker.join().unwrap(), vec![Ok(()); 3]);
        }
    }
}

#[test]
fn four_tabs_can_start_independently_and_the_fifth_waits_for_a_slot() {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release = Arc::new(Mutex::new(release_rx));
    let worker = std::thread::spawn(move || {
        run_wave(
            &[0, 1, 2, 3, 4],
            4,
            || None,
            |_| Ok(()),
            |item| {
                entered_tx.send(*item).unwrap();
                release.lock().unwrap().recv().unwrap();
                Ok(())
            },
        )
    });
    let mut first = (0..4)
        .map(|_| entered_rx.recv_timeout(Duration::from_secs(5)).unwrap())
        .collect::<Vec<_>>();
    first.sort();
    assert_eq!(first, [0, 1, 2, 3]);
    assert!(matches!(
        entered_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    for _ in 0..5 {
        release_tx.send(()).unwrap();
    }
    assert_eq!(worker.join().unwrap(), vec![Ok(()); 5]);
    assert_eq!(entered_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 4);
}

#[test]
fn reserved_worker_never_takes_background_and_focus_changes_reprioritize_pending() {
    use super::{take_prioritized, Pending, Priority};
    let mut pending = Pending {
        indices: vec![0, 1, 2, 3],
        idle_reserved: 0,
    };
    let mut priorities = vec![Priority::Background; 4];
    assert_eq!(take_prioritized(&mut pending, &priorities, true), None);
    assert_eq!(pending.indices, [0, 1, 2, 3]);
    priorities[3] = Priority::Focused;
    priorities[2] = Priority::Visible;
    assert_eq!(take_prioritized(&mut pending, &priorities, true), Some(3));
    assert_eq!(take_prioritized(&mut pending, &priorities, false), Some(2));
    assert_eq!(take_prioritized(&mut pending, &priorities, true), None);
    assert_eq!(take_prioritized(&mut pending, &priorities, false), Some(0));
}

#[test]
fn visibility_classification_preserves_focused_hidden_and_workspace_rules() {
    use super::Priority;
    assert_eq!(
        Priority::from_visibility(true, false, false, true),
        Priority::Focused
    );
    assert_eq!(
        Priority::from_visibility(false, true, true, false),
        Priority::Visible
    );
    for flags in [
        (false, true, true),
        (true, false, false),
        (true, true, true),
    ] {
        assert_eq!(
            Priority::from_visibility(false, flags.0, flags.1, flags.2),
            Priority::Background
        );
    }
}

#[test]
fn five_workers_serve_visible_burst_before_any_completion() {
    let (entered, observed) = mpsc::channel();
    let (release, tokens) = mpsc::channel();
    let tokens = Mutex::new(tokens);
    let worker = std::thread::spawn(move || {
        run_transport_waves(
            &[0, 1, 2, 3, 4],
            super::RESTORE_BUDGETS,
            |_| RestoreTransport::Pty,
            || vec![super::Priority::Visible; 5],
            |_| Ok(()),
            |item, admission, ()| {
                entered.send((*item, admission)).unwrap();
                tokens.lock().unwrap().recv().unwrap();
                Ok(())
            },
        )
    });
    let admitted = (0..5)
        .map(|_| observed.recv_timeout(Duration::from_secs(2)).unwrap())
        .collect::<Vec<_>>();
    assert!(admitted
        .iter()
        .all(|(_, admission)| admission.priority == super::Priority::Visible));
    assert_eq!(
        admitted
            .iter()
            .filter(|(_, admission)| admission.permit == super::AdmissionPermit::Reserved)
            .count(),
        1
    );
    assert_eq!(
        admitted
            .iter()
            .filter(|(_, admission)| admission.permit == super::AdmissionPermit::Shared)
            .count(),
        4
    );
    let mut ids = admitted.into_iter().map(|(id, _)| id).collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, [0, 1, 2, 3, 4]);
    for _ in 0..5 {
        release.send(()).unwrap();
    }
    assert_eq!(worker.join().unwrap(), vec![Ok(()); 5]);
}

#[test]
fn focus_event_uses_reserved_worker_while_all_shared_workers_are_busy() {
    let focused = Arc::new(AtomicUsize::new(usize::MAX));
    let current_focus = focused.clone();
    let (entered, observed) = mpsc::channel();
    let (release, tokens) = mpsc::channel();
    let tokens = Mutex::new(tokens);
    let worker = std::thread::spawn(move || {
        run_transport_waves(
            &[0, 1, 2, 3, 4, 5],
            super::RESTORE_BUDGETS,
            |_| RestoreTransport::Pty,
            || {
                (0..6)
                    .map(|index| {
                        if index == current_focus.load(Ordering::SeqCst) {
                            super::Priority::Focused
                        } else {
                            super::Priority::Background
                        }
                    })
                    .collect()
            },
            |_| Ok(()),
            |item, admission, ()| {
                entered.send((*item, admission)).unwrap();
                tokens.lock().unwrap().recv().unwrap();
                Ok(())
            },
        )
    });
    let background = (0..4)
        .map(|_| observed.recv_timeout(Duration::from_secs(2)).unwrap())
        .collect::<Vec<_>>();
    assert!(background.iter().all(|(_, admission)| admission.priority
        == super::Priority::Background
        && admission.permit == super::AdmissionPermit::Shared));
    let mut ids = background.into_iter().map(|(id, _)| id).collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, [0, 1, 2, 3]);
    focused.store(4, Ordering::SeqCst);
    super::changes().notify();
    let (id, admission) = observed.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(id, 4);
    assert_eq!(admission.priority, super::Priority::Focused);
    assert_eq!(admission.permit, super::AdmissionPermit::Reserved);
    for _ in 0..6 {
        release.send(()).unwrap();
    }
    assert_eq!(worker.join().unwrap(), vec![Ok(()); 6]);
}

#[test]
fn change_between_observation_and_wait_cannot_be_lost() {
    let changes = codeterm_service_core::service::restore_admission::Changes::default();
    let observed = changes.revision();
    changes.notify();
    changes.wait(observed);
    assert_ne!(changes.revision(), observed);
}

#[test]
fn reserved_chat_worker_never_takes_background_chat_tabs() {
    let (entered, observed) = mpsc::channel();
    let (release, tokens) = mpsc::channel();
    let tokens = Mutex::new(tokens);
    let budgets = super::RESTORE_BUDGETS;
    let worker = std::thread::spawn(move || {
        run_transport_waves(
            &[0, 1, 2, 3, 4],
            budgets,
            |_| RestoreTransport::Chat,
            || vec![super::Priority::Background; 5],
            |_| Ok(()),
            |item, admission, ()| {
                entered.send((*item, admission)).unwrap();
                tokens.lock().unwrap().recv().unwrap();
                Ok(())
            },
        )
    });
    let first = (0..budgets.chat_background)
        .map(|_| observed.recv_timeout(Duration::from_secs(2)).unwrap())
        .collect::<Vec<_>>();
    assert!(matches!(
        observed.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    for _ in 0..5 {
        release.send(()).unwrap();
    }
    assert_eq!(worker.join().unwrap(), vec![Ok(()); 5]);
    let admitted = first
        .into_iter()
        .chain(observed.try_iter())
        .collect::<Vec<_>>();
    assert_eq!(admitted.len(), 5);
    assert!(admitted.iter().all(|(_, admission)| admission.priority
        == super::Priority::Background
        && admission.permit == super::AdmissionPermit::Shared));
}

#[test]
fn visible_chat_tab_jumps_queued_background_chat_while_shared_workers_are_busy() {
    let visible = Arc::new(AtomicUsize::new(usize::MAX));
    let current = visible.clone();
    let (entered, observed) = mpsc::channel();
    let (release, tokens) = mpsc::channel();
    let tokens = Mutex::new(tokens);
    let budgets = super::RESTORE_BUDGETS;
    let worker = std::thread::spawn(move || {
        run_transport_waves(
            &[0, 1, 2, 3, 4, 5, 6],
            budgets,
            |item| {
                if *item == 6 {
                    RestoreTransport::Pty
                } else {
                    RestoreTransport::Chat
                }
            },
            || {
                (0..7)
                    .map(|index| {
                        if index == current.load(Ordering::SeqCst) {
                            super::Priority::Visible
                        } else {
                            super::Priority::Background
                        }
                    })
                    .collect()
            },
            |_| Ok(()),
            |item, admission, ()| {
                entered.send((*item, admission)).unwrap();
                if *item != 6 {
                    tokens.lock().unwrap().recv().unwrap();
                }
                Ok(())
            },
        )
    });
    let mut busy = (0..budgets.chat_background + 1)
        .map(|_| observed.recv_timeout(Duration::from_secs(2)).unwrap())
        .filter(|(id, _)| *id != 6)
        .map(|(id, admission)| {
            assert_eq!(admission.priority, super::Priority::Background);
            assert_eq!(admission.permit, super::AdmissionPermit::Shared);
            id
        })
        .collect::<Vec<_>>();
    busy.sort();
    assert_eq!(busy, [0, 1, 2]);
    assert!(matches!(
        observed.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    visible.store(5, Ordering::SeqCst);
    super::changes().notify();
    let (id, admission) = observed.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(id, 5);
    assert_eq!(admission.priority, super::Priority::Visible);
    assert_eq!(admission.permit, super::AdmissionPermit::Reserved);
    for _ in 0..6 {
        release.send(()).unwrap();
    }
    assert_eq!(worker.join().unwrap(), vec![Ok(()); 7]);
}

#[test]
fn sixty_tabs_all_settle_within_the_budget_when_some_fail() {
    let tabs = (0..60).collect::<Vec<usize>>();
    let running = AtomicUsize::new(0);
    let peak = AtomicUsize::new(0);
    let results = run_wave(
        &tabs,
        4,
        || None,
        |_| Ok(()),
        |tab| {
            peak.fetch_max(running.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            std::thread::yield_now();
            running.fetch_sub(1, Ordering::SeqCst);
            if tab % 7 == 0 {
                Err(format!("tab {tab} refused"))
            } else {
                Ok(())
            }
        },
    );
    assert!(peak.load(Ordering::SeqCst) <= 4);
    for (tab, result) in tabs.iter().zip(&results) {
        assert_eq!(result.is_err(), tab % 7 == 0, "{tab}");
    }
    assert_eq!(results.len(), 60);
}
