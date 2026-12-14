use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::provider_accounts::test_support;
use crate::service::test_fixture::ServiceFixture;
use std::sync::mpsc;

const DEADLINE: Duration = Duration::from_secs(10);

fn held(svc: &ServiceContext) -> (Observation, mpsc::Sender<()>) {
    let (entered, entry) = mpsc::channel();
    let (release, blocked) = mpsc::channel::<()>();
    let job = start(svc, move || {
        entered.send(()).unwrap();
        let _ = blocked.recv_timeout(DEADLINE);
        Ok(None)
    })
    .unwrap();
    entry.recv_timeout(DEADLINE).unwrap();
    (job, release)
}

fn abandoned(svc: &ServiceContext) -> usize {
    svc.ext_or_init::<State>(State::default)
        .abandoned_provisioning
        .load(Ordering::Acquire)
}

#[test]
fn a_stuck_job_gives_the_next_launch_its_turn_and_is_counted_until_it_returns() {
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let svc = &fixture.service;
    let mut receipt = test_support::work_receipt(svc);
    let (stuck, release) = held(svc);
    assert_eq!(
        stuck.wait_blocking(Duration::ZERO).unwrap_err(),
        UNCONFIRMED
    );
    assert_eq!((retained_count(svc), abandoned(svc)), (0, 1));
    assert!(start(svc, || Ok(None))
        .unwrap()
        .wait_blocking(DEADLINE)
        .unwrap()
        .is_none());
    release.send(()).unwrap();
    crate::async_runtime::block_on(test_support::settled(&mut receipt)).unwrap();
    assert_eq!((retained_count(svc), abandoned(svc)), (0, 0));
    assert_eq!(
        stuck.wait_blocking(Duration::ZERO).unwrap_err(),
        UNCONFIRMED,
        "a late result must not authorize a launch"
    );
}

#[test]
fn a_full_queue_wait_ends_busy_and_names_the_holder() {
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let svc = &fixture.service;
    let (holder, release) = held(svc);
    assert!(svc.set_ext(QueueLimit(Duration::ZERO)).is_ok());
    let waiting = start(svc, || panic!("a job without a turn must not run")).unwrap();
    let reason = waiting.wait_blocking(DEADLINE).unwrap_err();
    assert!(reason.starts_with("account_provisioning_busy:"), "{reason}");
    assert!(reason.contains("tests.rs"), "{reason}");
    assert!(!waiting.observed_completed_refusal());
    assert_eq!(retained_count(svc), 1, "waiting must not evict the holder");
    release.send(()).unwrap();
    assert!(holder.wait_blocking(DEADLINE).unwrap().is_none());
}

#[test]
fn a_cancelled_waiter_leaves_the_queue_without_running() {
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let svc = &fixture.service;
    let (holder, release) = held(svc);
    let waiting = start(svc, || panic!("a cancelled job must not run")).unwrap();
    wait_for_waiters(svc, 1, Instant::now() + DEADLINE);
    drop(waiting);
    wait_for_waiters(svc, 0, Instant::now() + DEADLINE);
    assert_eq!((retained_count(svc), abandoned(svc)), (1, 0));
    release.send(()).unwrap();
    assert!(holder.wait_blocking(DEADLINE).unwrap().is_none());
}
