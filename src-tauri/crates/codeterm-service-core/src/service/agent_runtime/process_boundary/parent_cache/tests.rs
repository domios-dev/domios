use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Barrier,
};

fn sample_parents() -> HashMap<u32, u32> {
    HashMap::from([(100, 1), (200, 100), (201, 200), (300, 999)])
}

#[test]
fn single_observe_with_job_members_takes_one_parent_snapshot() {
    let cache = ParentSnapshotCache::new();
    let snapshots = AtomicUsize::new(0);
    let t0 = Instant::now();

    let parents = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Exact,
            || t0,
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(sample_parents())
            },
        )
        .expect("fresh snapshot");

    // Descendant 200 comes from the parent tree; Job member 300 was reparented outside it.
    let descendants = vec![(200, 100, "tree-child")];
    let members = collect_members_with_parents(
        100,
        &parents,
        descendants,
        Some(vec![100, 200, 300, 400]),
        |pid| match pid {
            300 => Some("reparented-job-member"),
            400 => Some("new-job-member"),
            _ => None,
        },
    );

    assert_eq!(snapshots.load(Ordering::SeqCst), 1);
    assert_eq!(members.get(&200), Some(&(100, "tree-child")));
    assert_eq!(members.get(&300), Some(&(999, "reparented-job-member")));
    // A brand-new Job PID absent from the snapshot falls back to root_pid and is still observed.
    assert_eq!(members.get(&400), Some(&(100, "new-job-member")));
    assert!(!members.contains_key(&100));
}

#[test]
fn thirty_four_concurrent_observes_within_ttl_share_at_most_two_snapshots() {
    let cache = Arc::new(ParentSnapshotCache::new());
    let snapshots = Arc::new(AtomicUsize::new(0));
    let barrier = Arc::new(Barrier::new(34));

    std::thread::scope(|scope| {
        for _ in 0..34 {
            let cache = Arc::clone(&cache);
            let snapshots = Arc::clone(&snapshots);
            let barrier = Arc::clone(&barrier);
            scope.spawn(move || {
                barrier.wait();
                let snapshot = cache
                    .get_or_refresh(
                        SHARED_PARENT_SNAPSHOT_TTL,
                        SnapshotFreshness::Shared { min_taken_at: None },
                        || {
                            snapshots.fetch_add(1, Ordering::SeqCst);
                            Ok(sample_parents())
                        },
                    )
                    .expect("shared snapshot");
                assert_eq!(snapshot.parent_of(200), Some(100));
                assert_eq!(snapshot.children_of(100), &[200]);
            });
        }
    });

    let count = snapshots.load(Ordering::SeqCst);
    assert!(
        (1..=2).contains(&count),
        "expected <= 2 shared snapshots across 34 concurrent runtimes, got {count}"
    );
}

#[test]
fn cache_bounds_staleness_by_ttl_and_exact_mode_always_bypasses_cache() {
    let cache = ParentSnapshotCache::new();
    let snapshots = AtomicUsize::new(0);
    let base = Instant::now();
    let now = Mutex::new(base);

    let first = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Shared { min_taken_at: None },
            || *now.lock(),
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(HashMap::from([(200, 100)]))
            },
        )
        .expect("initial snapshot");
    assert_eq!(snapshots.load(Ordering::SeqCst), 1);

    // Within TTL: reuses cached snapshot without fetching again.
    *now.lock() = base + Duration::from_millis(100);
    let second = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Shared { min_taken_at: None },
            || *now.lock(),
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(HashMap::from([(201, 100)]))
            },
        )
        .expect("cached snapshot");
    assert_eq!(snapshots.load(Ordering::SeqCst), 1);
    assert!(Arc::ptr_eq(&first, &second));

    // Exact mode (list/stop/reap) always bypasses the cache, even within TTL.
    let exact = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Exact,
            || *now.lock(),
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(HashMap::from([(202, 100)]))
            },
        )
        .expect("exact snapshot");
    assert_eq!(snapshots.load(Ordering::SeqCst), 2);
    assert_eq!(exact.parent_of(202), Some(100));

    // Past TTL: background refresh takes a fresh snapshot.
    *now.lock() = base + SHARED_PARENT_SNAPSHOT_TTL;
    let refreshed = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Shared { min_taken_at: None },
            || *now.lock(),
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(HashMap::from([(203, 100)]))
            },
        )
        .expect("refreshed snapshot");
    assert_eq!(snapshots.load(Ordering::SeqCst), 3);
    assert_eq!(refreshed.parent_of(203), Some(100));
}

#[test]
fn active_to_idle_refresh_never_reuses_pre_turn_snapshot_and_coalesces_post_turn_peers() {
    let cache = ParentSnapshotCache::new();
    let snapshots = AtomicUsize::new(0);
    let base = Instant::now();
    let now = Mutex::new(base);

    // t=0ms: Tab A populates the shared cache before Tab B finishes its turn.
    let tab_a = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Shared { min_taken_at: None },
            || *now.lock(),
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(HashMap::from([(200, 100)]))
            },
        )
        .expect("tab A snapshot");
    assert_eq!(snapshots.load(Ordering::SeqCst), 1);
    assert_eq!(tab_a.parent_of(305), None);

    // t=50ms: Tab B spawns detached process 305 during its active turn and settles Idle at t=100ms.
    let tab_b_turn_ended = base + Duration::from_millis(100);
    *now.lock() = base + Duration::from_millis(105);
    let tab_b = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Shared {
                min_taken_at: Some(tab_b_turn_ended),
            },
            || *now.lock(),
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(HashMap::from([(200, 100), (305, 100)]))
            },
        )
        .expect("tab B post-turn snapshot");
    assert_eq!(
        snapshots.load(Ordering::SeqCst),
        2,
        "pre-turn snapshot (taken at t=0ms) must not be reused for a turn that ended at t=100ms"
    );
    assert_eq!(tab_b.parent_of(305), Some(100));

    // t=110ms: Tab C also finished its turn at t=102ms (<= Tab B's t=105ms snapshot) and coalesces.
    let tab_c_turn_ended = base + Duration::from_millis(102);
    *now.lock() = base + Duration::from_millis(110);
    let tab_c = cache
        .get_or_refresh_at(
            SHARED_PARENT_SNAPSHOT_TTL,
            SnapshotFreshness::Shared {
                min_taken_at: Some(tab_c_turn_ended),
            },
            || *now.lock(),
            || {
                snapshots.fetch_add(1, Ordering::SeqCst);
                Ok(HashMap::new())
            },
        )
        .expect("tab C coalesced post-turn snapshot");
    assert_eq!(snapshots.load(Ordering::SeqCst), 2);
    assert!(Arc::ptr_eq(&tab_b, &tab_c));
}
