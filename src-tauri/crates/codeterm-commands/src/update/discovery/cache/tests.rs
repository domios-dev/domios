use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[tokio::test]
async fn stale_concurrent_checks_share_success_and_failure() {
    for result in [Ok(42), Err("offline".into())] {
        let flight = SingleFlight::new();
        let calls = AtomicUsize::new(0);
        let (entered, entered_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = tokio::sync::oneshot::channel();
        let first = flight.run(0, false, || async {
            calls.fetch_add(1, Ordering::SeqCst);
            entered.send(()).unwrap();
            release_rx.await.unwrap();
            result.clone()
        });
        let second = async {
            entered_rx.await.unwrap();
            let pending = flight.run(0, false, || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(99)
            });
            tokio::pin!(pending);
            assert!(
                std::future::poll_fn(|cx| std::task::Poll::Ready(
                    pending.as_mut().poll(cx).is_pending()
                ))
                .await
            );
            release.send(()).unwrap();
            pending.await
        };
        let (one, two) = tokio::join!(first, second);
        assert_eq!(one, result);
        assert_eq!(two, result);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn an_explicit_check_does_not_inherit_an_automatic_result() {
    let flight = SingleFlight::new();
    let arrived = flight.generation();
    let automatic = flight.run(arrived, false, || async { Ok("cached") });
    assert_eq!(automatic.await, Ok("cached"));
    let explicit = flight.run(arrived, true, || async { Ok("served") });
    assert_eq!(explicit.await, Ok("served"));
    for waiter in [false, true] {
        let joined = flight.run(arrived, waiter, || async { Ok("again") });
        assert_eq!(joined.await, Ok("served"));
    }
}

#[test]
fn cache_age_bounds_success_and_failure_attempts() {
    assert!(!fresh(None, 100_000));
    assert!(fresh(Some(40_001), 100_000));
    assert!(!fresh(Some(40_000), 100_000));
    assert!(!fresh(Some(100_001), 100_000));
}
