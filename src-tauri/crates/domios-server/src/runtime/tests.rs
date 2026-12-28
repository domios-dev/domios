use super::*;
use std::cell::Cell;

#[test]
fn server_events_redact_generic_web_payloads() {
    let events = Arc::new(codeterm_events::EventBroadcaster::new());
    let mut web = events.subscribe();
    let ui = ServerEvents {
        events,
        native: Arc::new(parking_lot::RwLock::new(None)),
    };
    ui.emit(
        "config-changed",
        serde_json::json!({ "api": { "token": "secret", "port": 1234 } }),
    );
    match web.try_recv().unwrap().event {
        codeterm_events::SystemEvent::Generic { event_type, data } => {
            assert_eq!(event_type, "config-changed");
            assert_eq!(
                data,
                serde_json::json!({ "api": { "token": null, "port": 1234 } })
            );
        }
        other => panic!("unexpected event: {other:?}"),
    }
    assert!(web.try_recv().is_err());
}

#[test]
fn server_events_keep_native_audiences_off_web() {
    let events = Arc::new(codeterm_events::EventBroadcaster::new());
    let mut web = events.subscribe();
    let ui = ServerEvents {
        events,
        native: Arc::new(parking_lot::RwLock::new(None)),
    };
    ui.emit_native("native-probe", serde_json::json!({ "native": true }));
    ui.emit_to("main", "targeted-probe", serde_json::Value::Null);
    assert!(web.try_recv().is_err());
}

#[test]
fn development_frontend_runtime_identity_is_validated_and_gated() {
    for (debug, development) in [(false, true), (true, false), (false, false)] {
        assert_eq!(
            development_frontend_configuration(debug, development, "invalid", "com.domios.app")
                .unwrap(),
            (None, String::new())
        );
    }
    for (port, identifier) in [
        ("1821", "com.domios.dev.first"),
        ("1822", "com.domios.dev.second"),
    ] {
        let (origin, actual) =
            development_frontend_configuration(true, true, port, identifier).unwrap();
        assert_eq!(
            origin.unwrap().as_str(),
            format!("http://127.0.0.1:{port}/")
        );
        assert_eq!(actual, identifier);
    }
    for port in ["0", "65536", "-1", "1821/path", " 1821"] {
        assert!(
            development_frontend_configuration(true, true, port, "com.domios.dev.first").is_err()
        );
    }
    for identifier in ["", "com.domios.app", "foreign", "com.domios.dev.bad/path"] {
        assert!(development_frontend_configuration(true, true, "1821", identifier).is_err());
    }
}

#[test]
fn development_frontend_requires_a_debug_development_server_and_loopback_origin() {
    let value = "http://127.0.0.1:1420";
    assert!(development_frontend_origin(false, true, value)
        .unwrap()
        .is_none());
    assert!(development_frontend_origin(true, false, value)
        .unwrap()
        .is_none());
    assert!(development_frontend_origin(true, true, "https://foreign.invalid").is_err());
    assert_eq!(
        development_frontend_origin(true, true, value)
            .unwrap()
            .unwrap()
            .origin()
            .ascii_serialization(),
        value
    );
}

#[test]
fn process_split_contract_native_listener_failure_is_distinct_from_inventory_rejection() {
    use crate::native_host::NativeHostBindError;
    for kind in [io::ErrorKind::PermissionDenied, io::ErrorKind::Other] {
        let unavailable = optional_native_listener::<()>(Err(
            NativeHostBindError::ListenerUnavailable(io::Error::from(kind)),
        ));
        assert!(unavailable.unwrap().is_none());
        let rejected = optional_native_listener::<()>(Err(NativeHostBindError::InventoryRejected(
            io::Error::from(kind),
        )));
        assert!(rejected.is_err());
    }
}

#[test]
fn process_split_contract_readiness_ack_failure_still_runs_cleanup_once() {
    let controls = Cell::new(0);
    let cleanups = Cell::new(0);
    let control = continue_after_ack(Err(io::Error::from(io::ErrorKind::InvalidData)), || {
        controls.set(controls.get() + 1);
        Ok(None::<()>)
    });
    let result = finish_server_control(
        control,
        || {
            cleanups.set(cleanups.get() + 1);
            Vec::new()
        },
        |_, _| panic!("No shutdown was admitted"),
    );
    assert!(result.is_err());
    assert_eq!(controls.get(), 0);
    assert_eq!(cleanups.get(), 1);
}

#[test]
fn process_split_contract_launcher_disconnect_keeps_service_control_independent() {
    let controls = Cell::new(0);
    let result = continue_after_ack(Err(io::Error::from(io::ErrorKind::BrokenPipe)), || {
        controls.set(controls.get() + 1);
        Ok(42)
    })
    .unwrap();
    assert_eq!(result, 42);
    assert_eq!(controls.get(), 1);
}

#[test]
fn parallel_pty_reapers_run_concurrently_under_one_shared_deadline() {
    use std::sync::Barrier;
    use std::time::{Duration, Instant};

    let barrier = Arc::new(Barrier::new(6));
    let items: Vec<_> = (0..6)
        .map(|idx| (format!("pty-{idx}"), Arc::clone(&barrier)))
        .collect();
    let deadline = Instant::now() + Duration::from_secs(5);
    let errors = run_parallel_bounded(items, deadline, |gate, timeout| {
        assert!(timeout > Duration::ZERO);
        gate.wait();
        Ok(())
    });
    assert!(errors.is_empty());
}

#[test]
fn parallel_pty_reapers_collect_errors_without_stopping_other_reapers() {
    use std::time::{Duration, Instant};

    let items: Vec<(String, Result<(), &'static str>)> = vec![
        ("fast".into(), Ok(())),
        ("failed".into(), Err("PTY failed reap failed: synthetic")),
    ];
    let deadline = Instant::now() + Duration::from_secs(5);
    let errors = run_parallel_bounded(items, deadline, |outcome, _timeout| {
        outcome.map_err(str::to_string)
    });
    assert_eq!(errors, vec!["PTY failed reap failed: synthetic"]);
}

#[test]
fn parallel_pty_reapers_bound_hanging_reaper_at_shared_deadline() {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let (release_tx, release_rx) = mpsc::channel::<()>();
    let release_rx = Arc::new(parking_lot::Mutex::new(release_rx));
    let rx_for_hang = Arc::clone(&release_rx);
    let items: Vec<(String, ())> = vec![("hung-a".into(), ()), ("hung-b".into(), ())];
    let deadline = Instant::now();
    let errors = run_parallel_bounded(items, deadline, move |(), _timeout| {
        let _ = rx_for_hang.lock().recv_timeout(Duration::from_secs(5));
        Ok(())
    });
    let _ = release_tx.send(());
    assert_eq!(errors.len(), 2);
    assert!(errors
        .iter()
        .any(|error| error.contains("PTY hung-a reap timed out")));
    assert!(errors
        .iter()
        .any(|error| error.contains("PTY hung-b reap timed out")));
}

#[test]
fn cleanup_budget_clamps_steps_to_remaining_teardown_window() {
    use std::time::{Duration, Instant};

    let now = Instant::now();
    let deadline = now + Duration::from_secs(50);

    assert_eq!(
        step_budget_at(now, deadline, Duration::from_secs(15)),
        Duration::from_secs(15)
    );
    let late = now + Duration::from_secs(45);
    assert_eq!(
        step_budget_at(late, deadline, Duration::from_secs(15)),
        Duration::from_secs(5)
    );
    let past = now + Duration::from_secs(55);
    assert_eq!(
        step_budget_at(past, deadline, Duration::from_secs(15)),
        Duration::ZERO
    );
}

#[test]
fn kill_phase_runs_for_every_item_even_when_wait_deadline_is_already_expired() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let killed = Arc::new(AtomicUsize::new(0));
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let release_rx = Arc::new(parking_lot::Mutex::new(release_rx));
    let rx_for_wait = Arc::clone(&release_rx);
    let killed_in_kill = Arc::clone(&killed);
    let items: Vec<(String, usize)> = (0..4).map(|idx| (format!("pty-{idx}"), idx)).collect();
    let (active, kill_errors) = kill_all_items(items, move |idx| {
        killed_in_kill.fetch_add(1, Ordering::SeqCst);
        Ok(idx)
    });
    assert!(kill_errors.is_empty());
    let errors = run_parallel_bounded(active, Instant::now(), move |_idx, _timeout| {
        let _ = rx_for_wait.lock().recv_timeout(Duration::from_secs(5));
        Ok(())
    });
    let _ = release_tx.send(());
    assert_eq!(killed.load(Ordering::SeqCst), 4);
    assert_eq!(errors.len(), 4);
}

#[test]
fn separate_durability_phase_credit_preserves_step5_budget_without_exceeding_total_bound() {
    use codeterm_types::server_bootstrap::shutdown_deadlines;
    use std::time::{Duration, Instant};

    let start = Instant::now();
    let mut budget = CleanupBudget {
        deadline: start + shutdown_deadlines::SERVER_TEARDOWN_BOUND,
    };
    budget.credit_separate_phase(
        Duration::from_secs(20),
        shutdown_deadlines::SERVER_DURABILITY_BOUND,
    );
    assert_eq!(
        budget.deadline.duration_since(start),
        shutdown_deadlines::SERVER_CLEANUP_BOUND
    );
}
