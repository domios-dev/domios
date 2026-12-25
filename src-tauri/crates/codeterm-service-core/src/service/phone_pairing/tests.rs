use super::*;
use std::net::Ipv4Addr;

#[test]
fn create_and_exchange_succeeds_once_and_mints_revocable_token() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("paired_phones.json");
    let store = Arc::new(PhonePairingStore::open(path.clone()));
    let now = Instant::now();
    let created = store.create_code_at(now);

    assert_eq!(created.code.len(), 22);
    assert_eq!(created.expires_in_secs, 300);
    assert!(!format!("{created:?}").contains(&created.code));

    let client_ip = IpAddr::V4(Ipv4Addr::new(100, 64, 0, 5));
    let exchanged = store
        .exchange_code_at(
            client_ip,
            &created.code,
            Some("  Samsung\tA53\n "),
            now,
            1_000,
        )
        .unwrap();
    assert_eq!(exchanged.code_id, created.code_id);
    assert_eq!(exchanged.device_name, "Samsung A53");
    assert!(is_phone_token_shape(&exchanged.token));
    assert!(!format!("{exchanged:?}").contains(&exchanged.token));

    let second = store.exchange_code_at(client_ip, &created.code, Some("Samsung A53"), now, 1_001);
    assert_eq!(second.unwrap_err(), ExchangeError::Used);

    assert_eq!(
        store.authenticate_token_at(&exchanged.token, 2_000),
        Some(exchanged.phone_id.clone())
    );
    assert_eq!(store.authenticate_token_at("wrong", 2_000), None);

    let on_disk = std::fs::read_to_string(&path).unwrap();
    assert!(!on_disk.contains(&exchanged.token));
    assert!(!on_disk.contains(&created.code));
    assert!(on_disk.contains("Samsung A53"));

    let reloaded = PhonePairingStore::open(path);
    assert_eq!(
        reloaded.authenticate_token_at(&exchanged.token, 3_000),
        Some(exchanged.phone_id.clone())
    );
    let phones = reloaded.list_phones();
    assert_eq!(phones.len(), 1);
    assert_eq!(phones[0].name, "Samsung A53");
    assert!(!phones[0].connected);

    assert!(reloaded.revoke_phone(&exchanged.phone_id).unwrap());
    assert_eq!(
        reloaded.authenticate_token_at(&exchanged.token, 4_000),
        None
    );
    assert!(reloaded.list_phones().is_empty());
}

#[test]
fn expired_and_cancelled_codes_are_refused() {
    let store = PhonePairingStore::in_memory();
    let now = Instant::now();
    let client_ip = IpAddr::V4(Ipv4Addr::new(100, 64, 0, 9));

    let expired = store.create_code_at(now);
    let after_ttl = now + CODE_TTL + Duration::from_secs(1);
    assert_eq!(
        store
            .exchange_code_at(client_ip, &expired.code, None, after_ttl, 5_000)
            .unwrap_err(),
        ExchangeError::Expired
    );

    let cancelled = store.create_code_at(after_ttl);
    assert!(store.cancel_code_at(&cancelled.code_id, after_ttl));
    assert!(!store.cancel_code_at(&cancelled.code_id, after_ttl));
    assert_eq!(
        store
            .exchange_code_at(client_ip, &cancelled.code, None, after_ttl, 6_000)
            .unwrap_err(),
        ExchangeError::Expired
    );
}

#[test]
fn active_code_pool_is_bounded_and_evicts_oldest() {
    let store = PhonePairingStore::in_memory();
    let now = Instant::now();
    let client_ip = IpAddr::V4(Ipv4Addr::new(100, 64, 1, 1));

    let mut codes = Vec::new();
    for _ in 0..=MAX_ACTIVE_CODES {
        codes.push(store.create_code_at(now));
    }

    assert_eq!(
        store
            .exchange_code_at(client_ip, &codes[0].code, Some("Old"), now, 1_000)
            .unwrap_err(),
        ExchangeError::Expired
    );
    assert!(store
        .exchange_code_at(
            client_ip,
            &codes[MAX_ACTIVE_CODES].code,
            Some("New"),
            now,
            1_000
        )
        .is_ok());
}

#[test]
fn wrong_attempts_rate_limit_per_ip_without_blocking_valid_code_or_other_sources() {
    let store = PhonePairingStore::in_memory();
    let now = Instant::now();
    let noisy_ip = IpAddr::V4(Ipv4Addr::new(100, 64, 2, 2));
    let other_ip = IpAddr::V4(Ipv4Addr::new(100, 64, 2, 3));

    let valid = store.create_code_at(now);

    for _ in 0..RATE_LIMIT_MAX_PER_IP {
        assert_eq!(
            store
                .exchange_code_at(noisy_ip, "invalid_code_00000000", None, now, 1_000)
                .unwrap_err(),
            ExchangeError::Invalid
        );
    }

    assert!(matches!(
        store.exchange_code_at(noisy_ip, "invalid_code_00000000", None, now, 1_000),
        Err(ExchangeError::RateLimited { retry_after_secs }) if retry_after_secs >= 1
    ));

    // Another source IP is unaffected by noisy_ip's wrong-attempt budget.
    assert_eq!(
        store
            .exchange_code_at(other_ip, "invalid_code_00000000", None, now, 1_000)
            .unwrap_err(),
        ExchangeError::Invalid
    );

    // A valid single-use code succeeds even from the IP whose wrong-attempt budget is full.
    assert!(store
        .exchange_code_at(noisy_ip, &valid.code, Some("Samsung A53"), now, 1_000)
        .is_ok());

    let after_window = now + RATE_LIMIT_WINDOW + Duration::from_secs(1);
    assert_eq!(
        store
            .exchange_code_at(
                noisy_ip,
                "invalid_code_00000000",
                None,
                after_window,
                70_000
            )
            .unwrap_err(),
        ExchangeError::Invalid
    );
}

#[test]
fn revoke_during_concurrent_authentication_never_resurrects_phone_on_reload() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("paired_phones.json");
    let store = Arc::new(PhonePairingStore::open(path.clone()));
    let now = Instant::now();
    let created = store.create_code_at(now);
    let exchanged = store
        .exchange_code_at(
            IpAddr::V4(Ipv4Addr::new(100, 64, 4, 4)),
            &created.code,
            Some("Samsung A53"),
            now,
            1_000,
        )
        .unwrap();

    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let started = Arc::new(std::sync::Barrier::new(5));
    let mut workers = Vec::new();
    for worker_id in 0..4u64 {
        let store = store.clone();
        let token = exchanged.token.clone();
        let stop = stop.clone();
        let started = started.clone();
        workers.push(std::thread::spawn(move || {
            let mut tick = 2_000 + worker_id * 100_000;
            let _ = store.authenticate_token_at(&token, tick);
            started.wait();
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                tick += 100_000;
                let _ = store.authenticate_token_at(&token, tick);
            }
        }));
    }

    started.wait();
    assert!(store.revoke_phone(&exchanged.phone_id).unwrap());
    assert_eq!(
        store.authenticate_token_at(&exchanged.token, 9_999_999),
        None
    );
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    for worker in workers {
        worker.join().unwrap();
    }

    let reloaded = PhonePairingStore::open(path);
    assert_eq!(
        reloaded.authenticate_token_at(&exchanged.token, 10_000_000),
        None
    );
    assert!(reloaded.list_phones().is_empty());
}

#[test]
fn failed_revocation_write_keeps_phone_pending_fails_closed_via_marker_and_clears_on_retry() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("paired_phones.json");
    let marker_path = revocation_marker_path(&path);
    let store = Arc::new(PhonePairingStore::open(path.clone()));
    let now = Instant::now();
    let created = store.create_code_at(now);
    let exchanged = store
        .exchange_code_at(
            IpAddr::V4(Ipv4Addr::new(100, 64, 5, 5)),
            &created.code,
            Some("Pixel 9"),
            now,
            1_000,
        )
        .unwrap();
    let original_json = std::fs::read(&path).unwrap();

    // Replace target file with a directory so writing paired_phones.json fails deterministically
    // while writing the sibling revocation marker still succeeds.
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();

    assert!(store.revoke_phone(&exchanged.phone_id).is_err());
    assert_eq!(store.authenticate_token_at(&exchanged.token, 2_000), None);
    let listed = store.list_phones();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, exchanged.phone_id);
    assert!(listed[0].pending_removal);
    assert!(!listed[0].connected);
    assert!(marker_path.exists());

    // Reloading with the original paired_phones.json + revocation marker fails closed.
    let restart_temp = tempfile::tempdir().unwrap();
    let restart_path = restart_temp.path().join("paired_phones.json");
    std::fs::write(&restart_path, &original_json).unwrap();
    std::fs::copy(&marker_path, revocation_marker_path(&restart_path)).unwrap();
    let reloaded_with_marker = PhonePairingStore::open(restart_path);
    assert_eq!(
        reloaded_with_marker.authenticate_token_at(&exchanged.token, 2_500),
        None
    );
    assert!(reloaded_with_marker.list_phones().is_empty());

    // Retrying while still failing still errors and keeps the phone listed as pending.
    assert!(store.revoke_phone(&exchanged.phone_id).is_err());
    assert_eq!(store.list_phones().len(), 1);
    assert!(store.list_phones()[0].pending_removal);

    // Once paired_phones.json is writable again, retry succeeds and removes both record and marker.
    std::fs::remove_dir(&path).unwrap();
    assert_eq!(store.revoke_phone(&exchanged.phone_id).unwrap(), true);
    assert!(store.list_phones().is_empty());
    assert!(!marker_path.exists());

    let reloaded = PhonePairingStore::open(path);
    assert_eq!(
        reloaded.authenticate_token_at(&exchanged.token, 3_000),
        None
    );
    assert!(reloaded.list_phones().is_empty());
}

#[test]
fn connection_guard_tracks_liveness_and_revoke_signals_watchers() {
    let store = Arc::new(PhonePairingStore::in_memory());
    let now = Instant::now();
    let created = store.create_code_at(now);
    let exchanged = store
        .exchange_code_at(
            IpAddr::V4(Ipv4Addr::new(100, 64, 3, 3)),
            &created.code,
            Some("Pixel 9"),
            now,
            1_000,
        )
        .unwrap();

    let (guard, revoked_rx) = store.connect_phone(&exchanged.phone_id, None).unwrap();
    assert!(!*revoked_rx.borrow());
    assert!(store.list_phones()[0].connected);

    assert!(store.revoke_phone(&exchanged.phone_id).unwrap());
    assert!(*revoked_rx.borrow());
    drop(guard);
}
