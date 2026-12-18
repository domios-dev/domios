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
            true,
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
                    .get_or_refresh(SHARED_PARENT_SNAPSHOT_TTL, false, || {
                        snapshots.fetch_add(1, Ordering::SeqCst);
                        Ok(sample_parents())
                    })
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
            false,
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
            false,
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
            true,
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
            false,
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
