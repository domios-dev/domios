use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

static L12: &LocalModel = &crate::embedder::local::MODELS[0];

#[test]
fn embedding_cpu_pool_is_bounded_and_runs_below_interactive_priority() {
    for (lane, expected_threads) in [(Lane::Interactive, 2), (Lane::Bulk, 1)] {
        cpu_pool_for(lane)
            .build_scoped(
                |thread| thread.run(),
                |pool| {
                    let threads = pool.broadcast(|_| {
                        #[cfg(windows)]
                        assert!(unsafe {
                            windows_sys::Win32::System::Threading::GetThreadPriority(
                                windows_sys::Win32::System::Threading::GetCurrentThread(),
                            ) <= windows_sys::Win32::System::Threading::THREAD_PRIORITY_BELOW_NORMAL
                        });
                        #[cfg(target_os = "linux")]
                        assert!(unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) } >= 10);
                    });
                    assert_eq!(threads.len(), expected_threads);
                },
            )
            .unwrap();
    }
}

#[test]
fn recall_priority_queries_preempt_a_full_bulk_lane_at_the_next_boundary() {
    let (worker, receivers) = channels();
    for _ in 0..QUEUE_CAPACITY {
        let (reply, _) = mpsc::sync_channel(1);
        worker
            .bulk
            .try_send(Request {
                caller: "fixture".into(),
                model: L12,
                text: "bulk".into(),
                reply,
            })
            .unwrap();
    }
    assert_eq!(receivers.next().unwrap().text, "bulk");
    let (reply, _) = mpsc::sync_channel(1);
    worker
        .query
        .try_send(Request {
            caller: "fixture".into(),
            model: L12,
            text: "recall".into(),
            reply,
        })
        .unwrap();
    assert_eq!(receivers.next().unwrap().text, "recall");
    assert_eq!(receivers.next().unwrap().text, "bulk");
}

#[test]
fn cold_query_waits_for_model_readiness_and_returns_the_vector() {
    let (worker, receivers) = channels();
    let (load_started, started) = mpsc::channel();
    let (release, readiness) = mpsc::channel();
    let thread = std::thread::spawn(move || {
        run(
            receivers,
            cpu_pool_for,
            |_| {
                load_started.send(()).unwrap();
                readiness.recv().unwrap();
                Ok(())
            },
            |_, _| Ok(vec![0.5, 0.5]),
        )
    });
    let (reply, result) = mpsc::channel();
    let query = std::thread::spawn(move || {
        reply.send(worker.embed(L12, "cold query", true)).unwrap();
    });
    started.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));
    release.send(()).unwrap();
    assert_eq!(
        result
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap(),
        vec![0.5, 0.5]
    );
    query.join().unwrap();
    thread.join().unwrap();
}

#[test]
fn queries_run_before_queued_bulk_work() {
    let (worker, receivers) = channels();
    let (reply, _) = mpsc::sync_channel(1);
    worker
        .bulk
        .try_send(Request {
            caller: "fixture".into(),
            model: L12,
            text: "bulk".into(),
            reply: reply.clone(),
        })
        .unwrap();
    worker
        .query
        .try_send(Request {
            caller: "fixture".into(),
            model: L12,
            text: "query".into(),
            reply,
        })
        .unwrap();
    let first = receivers.next().unwrap().text;
    let second = receivers.next().unwrap().text;
    assert_eq!((first.as_str(), second.as_str()), ("query", "bulk"));
}

#[test]
fn full_bulk_queue_refuses_without_waiting_for_the_model() {
    let (worker, _receivers) = channels();
    for _ in 0..QUEUE_CAPACITY {
        let (reply, _) = mpsc::sync_channel(1);
        worker
            .bulk
            .try_send(Request {
                caller: "fixture".into(),
                model: L12,
                text: String::new(),
                reply,
            })
            .unwrap();
    }
    assert!(worker
        .embed(L12, "overflow", false)
        .unwrap_err()
        .starts_with("embedding busy:"));
}

#[test]
fn failed_load_answers_the_waiter_and_allows_explicit_retry() {
    let (worker, receivers) = channels();
    let thread = std::thread::spawn(move || {
        run(
            receivers,
            cpu_pool_for,
            |_| Err::<(), _>("offline".into()),
            |_, _| unreachable!(),
        )
    });
    assert_eq!(worker.embed(L12, "one", false).unwrap_err(), "offline");
    assert_eq!(worker.embed(L12, "two", false).unwrap_err(), "offline");
    drop(worker);
    thread.join().unwrap();
}

#[test]
fn idle_worker_joins_cpu_pool_and_retains_model_until_descriptor_changes() {
    let (worker, mut receivers) = channels();
    let (waiting, idle) = mpsc::channel();
    receivers.waiting = Some(waiting);
    let pools = Arc::new(AtomicUsize::new(0));
    let started = Arc::new(AtomicUsize::new(0));
    let exited = Arc::new(AtomicUsize::new(0));
    let forwards = Arc::new(AtomicUsize::new(0));
    let loads = Arc::new(AtomicUsize::new(0));
    let thread = {
        let pools = pools.clone();
        let started = started.clone();
        let exited = exited.clone();
        let forwards = forwards.clone();
        let loads = loads.clone();
        std::thread::spawn(move || {
            run(
                receivers,
                |lane| {
                    pools.fetch_add(1, Ordering::SeqCst);
                    let started = started.clone();
                    let exited = exited.clone();
                    cpu_pool_for(lane)
                        .start_handler(move |_| {
                            started.fetch_add(1, Ordering::SeqCst);
                        })
                        .exit_handler(move |_| {
                            exited.fetch_add(1, Ordering::SeqCst);
                        })
                },
                |_| {
                    loads.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                |_, _| {
                    assert!(rayon::current_thread_index().is_some());
                    forwards.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![1.0])
                },
            )
        })
    };

    idle.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(pools.load(Ordering::SeqCst), 0);
    assert_eq!(started.load(Ordering::SeqCst), 0);
    assert_eq!(loads.load(Ordering::SeqCst), 0);
    assert_eq!(forwards.load(Ordering::SeqCst), 0);

    let e5 = &crate::embedder::local::MODELS[1];
    for (index, descriptor) in [L12, L12, e5, e5, L12].into_iter().enumerate() {
        assert_eq!(worker.embed(descriptor, "job", true).unwrap(), vec![1.0]);
        idle.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(pools.load(Ordering::SeqCst), index + 1);
        assert_eq!(started.load(Ordering::SeqCst), (index + 1) * 2);
        assert_eq!(exited.load(Ordering::SeqCst), (index + 1) * 2);
        assert_eq!(forwards.load(Ordering::SeqCst), index + 1);
        assert_eq!(loads.load(Ordering::SeqCst), [1, 1, 2, 2, 3][index]);
        assert!(matches!(idle.try_recv(), Err(mpsc::TryRecvError::Empty)));
    }
    drop(worker);
    thread.join().unwrap();
}

#[test]
fn request_arriving_during_pool_join_runs_without_a_second_wake() {
    let (worker, mut receivers) = channels();
    let (waiting, idle) = mpsc::channel();
    receivers.waiting = Some(waiting);
    let (retiring, retired) = mpsc::channel();
    let (release, exit) = mpsc::channel();
    let exit = Arc::new(parking_lot::Mutex::new(exit));
    let loads = Arc::new(AtomicUsize::new(0));
    let thread = {
        let loads = loads.clone();
        std::thread::spawn(move || {
            run(
                receivers,
                |lane| {
                    let retiring = retiring.clone();
                    let exit = exit.clone();
                    cpu_pool_for(lane).exit_handler(move |index| {
                        if index == 0 {
                            retiring.send(()).unwrap();
                            exit.lock().recv_timeout(Duration::from_secs(1)).unwrap();
                        }
                    })
                },
                |_| {
                    loads.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                |_, _| Ok(vec![1.0]),
            )
        })
    };
    idle.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(worker.embed(L12, "first", true).unwrap(), vec![1.0]);
    retired.recv_timeout(Duration::from_secs(1)).unwrap();
    worker.wake.try_send(()).unwrap();
    let (reply, result) = mpsc::sync_channel(1);
    worker
        .query
        .send(Request {
            caller: "fixture".into(),
            model: L12,
            text: "during join".into(),
            reply,
        })
        .unwrap();
    // Coalescing a wake during teardown must not hide the queued request.
    assert!(matches!(
        worker.wake.try_send(()),
        Err(mpsc::TrySendError::Full(()))
    ));
    release.send(()).unwrap();
    assert_eq!(
        result
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap(),
        vec![1.0]
    );
    retired.recv_timeout(Duration::from_secs(1)).unwrap();
    release.send(()).unwrap();
    idle.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    drop(worker);
    thread.join().unwrap();
}

#[test]
fn queued_requests_share_one_cpu_pool() {
    let (worker, mut receivers) = channels();
    let (waiting, idle) = mpsc::channel();
    receivers.waiting = Some(waiting);
    let (reply, result) = mpsc::sync_channel(2);
    for text in ["first", "second"] {
        worker
            .bulk
            .send(Request {
                caller: "fixture".into(),
                model: L12,
                text: text.into(),
                reply: reply.clone(),
            })
            .unwrap();
    }
    let pools = Arc::new(AtomicUsize::new(0));
    let thread = {
        let pools = pools.clone();
        std::thread::spawn(move || {
            run(
                receivers,
                |lane| {
                    pools.fetch_add(1, Ordering::SeqCst);
                    cpu_pool_for(lane)
                },
                |_| Ok(()),
                |_, _| Ok(vec![1.0]),
            )
        })
    };
    for _ in 0..2 {
        assert_eq!(
            result
                .recv_timeout(Duration::from_secs(1))
                .unwrap()
                .unwrap(),
            vec![1.0]
        );
    }
    idle.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(pools.load(Ordering::SeqCst), 1);
    drop(worker);
    thread.join().unwrap();
}

#[test]
fn recall_reembed_1k_requests_load_one_model() {
    let loads = AtomicUsize::new(0);
    let mut model = ModelCache {
        entries: Vec::new(),
    };
    let residency = Mutex::new(None);
    for _ in 0..1000 {
        let (reply, response) = mpsc::sync_channel(1);
        process(
            &mut model,
            &residency,
            Request {
                caller: "fixture".into(),
                model: L12,
                text: "ordinary memory fixture".into(),
                reply,
            },
            &|_| {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
            |_, _| Ok(vec![1.0]),
        );
        assert_eq!(response.recv().unwrap().unwrap(), vec![1.0]);
    }
    assert_eq!(loads.load(Ordering::SeqCst), 1);
}

#[test]
fn shadow_residency_alternating_requests_load_twice_and_never_trip_watchdog() {
    use std::cell::Cell;
    let target = &crate::embedder::local::MODELS[1];
    let residency = Mutex::new(None);
    let mut cache = ModelCache {
        entries: Vec::new(),
    };
    let loads = Cell::new(0);
    let now = Cell::new(0u64);
    let load = |_: &'static LocalModel| {
        loads.set(loads.get() + 1);
        now.set(now.get() + 90);
        Ok(())
    };
    let mut request = |descriptor| {
        let (reply, response) = mpsc::sync_channel(1);
        process(
            &mut cache,
            &residency,
            Request {
                model: descriptor,
                text: "fixture".into(),
                reply,
                caller: "fixture".into(),
            },
            &load,
            |_, _| {
                now.set(now.get() + 1);
                Ok(vec![1.0])
            },
        );
        assert_eq!(response.recv().unwrap().unwrap(), vec![1.0]);
    };
    request(L12);
    *residency.lock() = Some(vec![L12.model.into(), target.model.into()]);
    let mut previous = now.get();
    let mut gaps = Vec::new();
    for _ in 0..1000 {
        request(target);
        for _ in 0..20 {
            request(L12);
        }
        gaps.push(Duration::from_secs(now.get() - previous));
        previous = now.get();
    }
    assert_eq!(loads.get(), 2);
    let remaining = Cell::new(gaps.len());
    let mut gaps = gaps.into_iter();
    crate::embedder::shadow::watch_progress(
        |timeout| {
            let gap = gaps.next().unwrap();
            if gap >= timeout {
                return Err("virtual deadline expired".into());
            }
            remaining.set(remaining.get() - 1);
            Ok(())
        },
        || remaining.get() > 0,
        |error| panic!("{error}"),
    );
    assert_eq!(remaining.get(), 0);
}

#[test]
fn shadow_residency_releases_retired_models_and_rejects_late_requests() {
    let target = &crate::embedder::local::MODELS[1];
    for retained in [L12, target] {
        let residency = Mutex::new(Some(vec![retained.model.into()]));
        let mut cache = ModelCache {
            entries: vec![(L12, ()), (target, ())],
        };
        cache.retain(&residency.lock());
        assert_eq!(cache.entries.len(), 1);
        assert_eq!(cache.entries[0].0.model, retained.model);
        let retired = if retained == L12 { target } else { L12 };
        let (reply, response) = mpsc::sync_channel(1);
        process(
            &mut cache,
            &residency,
            Request {
                model: retired,
                text: "late".into(),
                reply,
                caller: "fixture".into(),
            },
            &|_| panic!("retired model loaded"),
            |_, _| panic!("retired model ran"),
        );
        assert_eq!(
            response.recv().unwrap().unwrap_err(),
            "embedding model retired"
        );
        assert_eq!(cache.entries.len(), 1);
    }
}

#[test]
fn shadow_residency_bulk_progresses_under_continuous_queries() {
    let (worker, receivers) = channels();
    for _ in 0..QUERY_BURST + 1 {
        let (reply, _) = mpsc::sync_channel(1);
        worker
            .query
            .try_send(Request {
                model: L12,
                text: "query".into(),
                reply,
                caller: "fixture".into(),
            })
            .unwrap();
    }
    let (reply, _) = mpsc::sync_channel(1);
    worker
        .bulk
        .try_send(Request {
            model: L12,
            text: "shadow".into(),
            reply,
            caller: "fixture".into(),
        })
        .unwrap();
    for _ in 0..QUERY_BURST {
        assert_eq!(receivers.try_next().unwrap().request.text, "query");
    }
    assert_eq!(receivers.try_next().unwrap().request.text, "shadow");
    assert_eq!(receivers.try_next().unwrap().request.text, "query");
}

#[test]
fn shadow_retirement_keeps_published_recall_after_rejecting_a_late_target() {
    let target = &crate::embedder::local::MODELS[1];
    let residency = Mutex::new(Some(vec![L12.model.into()]));
    let mut cache = ModelCache {
        entries: vec![(L12, vec![1.0]), (target, vec![2.0])],
    };
    for descriptor in [target, L12, L12] {
        let (reply, response) = mpsc::sync_channel(1);
        process(
            &mut cache,
            &residency,
            Request {
                model: descriptor,
                text: "query after shadow retirement".into(),
                reply,
                caller: "fixture".into(),
            },
            &|_| panic!("published model was evicted"),
            |vector, _| Ok(vector.clone()),
        );
        let result = response.recv().unwrap();
        if descriptor == target {
            assert_eq!(result.unwrap_err(), "embedding model retired");
        } else {
            assert_eq!(result.unwrap(), vec![1.0]);
        }
    }
    assert_eq!(cache.entries.len(), 1);
    assert_eq!(cache.entries[0].0.model, L12.model);
}

#[test]
fn docs_build_query_preempts_small_inferences_within_recall_budget() {
    let (worker, receivers) = channels();
    let worker = Arc::new(worker);
    let (entered, started) = mpsc::channel();
    let (release, resume) = mpsc::channel();
    let resume = Mutex::new(resume);
    let passages = AtomicUsize::new(0);
    let thread = std::thread::spawn(move || {
        run(
            receivers,
            cpu_pool_for,
            |_| Ok(()),
            |_, text| {
                if text == "recall" {
                    return Ok(vec![passages.load(Ordering::SeqCst) as f32, 1.0]);
                }
                assert!(text.chars().count() <= 256);
                if passages.fetch_add(1, Ordering::SeqCst) == 0 {
                    entered.send(()).unwrap();
                    resume.lock().recv_timeout(Duration::from_secs(1)).unwrap();
                }
                Ok(vec![1.0, 0.0])
            },
        );
    });
    let docs = {
        let worker = worker.clone();
        std::thread::spawn(move || {
            crate::docs_source::embed_section(&"d".repeat(4000), 2, &|text| {
                worker.embed(L12, text, false)
            })
            .unwrap()
        })
    };
    started.recv_timeout(Duration::from_secs(1)).unwrap();
    let (reply, response) = mpsc::sync_channel(1);
    worker
        .query
        .try_send(Request {
            model: L12,
            text: "recall".into(),
            reply,
            caller: "fixture:query".into(),
        })
        .unwrap();
    let _ = worker.wake.try_send(());
    let started = std::time::Instant::now();
    release.send(()).unwrap();
    assert_eq!(
        response
            .recv_timeout(crate::embedder::recall_priority::QUERY_BUDGET)
            .unwrap()
            .unwrap(),
        vec![1.0, 1.0]
    );
    assert!(started.elapsed() < crate::embedder::recall_priority::QUERY_BUDGET);
    assert_eq!(docs.join().unwrap(), vec![1.0, 0.0]);
    drop(worker);
    thread.join().unwrap();
}

struct DropTrackedModel {
    drops: Arc<AtomicUsize>,
    dropped_tx: Mutex<mpsc::Sender<()>>,
}

impl Drop for DropTrackedModel {
    fn drop(&mut self) {
        self.drops.fetch_add(1, Ordering::SeqCst);
        let _ = self.dropped_tx.lock().send(());
    }
}

#[test]
fn idle_worker_unloads_model_after_timeout_and_reloads_on_next_query() {
    let (worker, mut receivers) = channels();
    let (waiting, idle) = mpsc::channel();
    receivers.waiting = Some(waiting);
    let (dropped_tx, dropped_rx) = mpsc::channel();
    let loads = Arc::new(AtomicUsize::new(0));
    let drops = Arc::new(AtomicUsize::new(0));
    let thread = {
        let loads = loads.clone();
        let drops = drops.clone();
        std::thread::spawn(move || {
            run_with_idle_timeout(
                receivers,
                Duration::from_millis(25),
                cpu_pool_for,
                |_| {
                    loads.fetch_add(1, Ordering::SeqCst);
                    Ok(DropTrackedModel {
                        drops: drops.clone(),
                        dropped_tx: Mutex::new(dropped_tx.clone()),
                    })
                },
                |_, _| Ok(vec![0.25, 0.75]),
            )
        })
    };

    idle.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(
        worker.embed(L12, "first search", true).unwrap(),
        vec![0.25, 0.75]
    );
    assert_eq!(loads.load(Ordering::SeqCst), 1);

    // Wait for the idle timeout to drop the resident model and return to indefinite sleep.
    dropped_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(drops.load(Ordering::SeqCst), 1);
    assert_eq!(loads.load(Ordering::SeqCst), 1);

    // Next search transparently reloads the model.
    assert_eq!(
        worker.embed(L12, "second search", true).unwrap(),
        vec![0.25, 0.75]
    );
    assert_eq!(loads.load(Ordering::SeqCst), 2);
    assert_eq!(drops.load(Ordering::SeqCst), 1);

    drop(worker);
    thread.join().unwrap();
    assert_eq!(drops.load(Ordering::SeqCst), 2);
}

#[test]
fn spurious_wake_without_request_does_not_postpone_idle_unload() {
    let (worker, receivers) = channels();
    let (dropped_tx, dropped_rx) = mpsc::channel();
    let loads = Arc::new(AtomicUsize::new(0));
    let drops = Arc::new(AtomicUsize::new(0));
    let thread = {
        let loads = loads.clone();
        let drops = drops.clone();
        std::thread::spawn(move || {
            run_with_idle_timeout(
                receivers,
                Duration::from_millis(30),
                cpu_pool_for,
                |_| {
                    loads.fetch_add(1, Ordering::SeqCst);
                    Ok(DropTrackedModel {
                        drops: drops.clone(),
                        dropped_tx: Mutex::new(dropped_tx.clone()),
                    })
                },
                |_, _| Ok(vec![1.0]),
            )
        })
    };

    assert_eq!(worker.embed(L12, "query", true).unwrap(), vec![1.0]);
    let _ = worker.wake.try_send(());
    dropped_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert_eq!(drops.load(Ordering::SeqCst), 1);

    drop(worker);
    thread.join().unwrap();
}

#[test]
fn bulk_uses_one_thread_interactive_preempts_on_two_threads_and_idle_unloads_after_drain() {
    let (worker, receivers) = channels();
    let (entered_bulk, bulk_started) = mpsc::channel();
    let (release_bulk, bulk_gate) = mpsc::channel();
    let bulk_gate = Mutex::new(bulk_gate);
    let (dropped_tx, dropped_rx) = mpsc::channel();
    let drops = Arc::new(AtomicUsize::new(0));
    let observed = Arc::new(Mutex::new(Vec::<(String, usize)>::new()));

    let thread = {
        let drops = drops.clone();
        let observed = observed.clone();
        std::thread::spawn(move || {
            run_with_idle_timeout(
                receivers,
                Duration::from_millis(25),
                cpu_pool_for,
                |_| {
                    Ok(DropTrackedModel {
                        drops: drops.clone(),
                        dropped_tx: Mutex::new(dropped_tx.clone()),
                    })
                },
                |_, text| {
                    let threads = rayon::current_num_threads();
                    observed.lock().push((text.to_string(), threads));
                    if text == "bulk-0" {
                        entered_bulk.send(()).unwrap();
                        bulk_gate
                            .lock()
                            .recv_timeout(Duration::from_secs(2))
                            .unwrap();
                    }
                    Ok(vec![threads as f32])
                },
            )
        })
    };

    let (b0_tx, b0_rx) = mpsc::sync_channel(1);
    let (b1_tx, b1_rx) = mpsc::sync_channel(1);
    for (text, reply) in [("bulk-0", b0_tx), ("bulk-1", b1_tx)] {
        worker
            .bulk
            .try_send(Request {
                model: L12,
                text: text.into(),
                reply,
                caller: "fixture:passage".into(),
            })
            .unwrap();
    }
    let _ = worker.wake.try_send(());

    // Wait until bulk-0 is mid-forward on the 1-thread bulk pool, then queue an interactive query.
    bulk_started.recv_timeout(Duration::from_secs(2)).unwrap();
    let (q_tx, q_rx) = mpsc::sync_channel(1);
    worker
        .query
        .try_send(Request {
            model: L12,
            text: "urgent-query".into(),
            reply: q_tx,
            caller: "fixture:query".into(),
        })
        .unwrap();
    let _ = worker.wake.try_send(());
    release_bulk.send(()).unwrap();

    assert_eq!(
        b0_rx.recv_timeout(Duration::from_secs(2)).unwrap().unwrap(),
        vec![1.0]
    );
    assert_eq!(
        q_rx.recv_timeout(Duration::from_secs(2)).unwrap().unwrap(),
        vec![2.0]
    );
    assert_eq!(
        b1_rx.recv_timeout(Duration::from_secs(2)).unwrap().unwrap(),
        vec![1.0]
    );
    assert_eq!(
        *observed.lock(),
        vec![
            ("bulk-0".to_string(), 1),
            ("urgent-query".to_string(), 2),
            ("bulk-1".to_string(), 1),
        ]
    );

    // After the mixed burst drains, the idle timeout still unloads the resident model.
    dropped_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(drops.load(Ordering::SeqCst), 1);

    drop(worker);
    thread.join().unwrap();
}
