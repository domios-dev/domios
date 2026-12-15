use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::provider_accounts::{home_writer::write_home, test_support};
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

#[test]
fn an_abandoned_writer_keeps_its_account_home_while_other_accounts_proceed() {
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let svc = &fixture.service;
    let mut receipt = test_support::work_receipt(svc);
    let root = fixture.temp.path();
    let write = |name: &str, text: &'static str| {
        let (owner, file) = (svc.clone(), root.join(name));
        start(svc, move || {
            write_home(&owner, file.clone(), || {
                std::fs::write(&file, text).map_err(|error| error.to_string())?;
                Ok(None)
            })
        })
        .unwrap()
    };
    let (entered, entry) = mpsc::channel();
    let (release, blocked) = mpsc::channel::<()>();
    let (owner, file) = (svc.clone(), root.join("same"));
    let stuck = start(svc, move || {
        write_home(&owner, file.clone(), || {
            entered.send(()).unwrap();
            let _ = blocked.recv_timeout(DEADLINE);
            std::fs::write(&file, "old").map_err(|error| error.to_string())?;
            Ok(None)
        })
    })
    .unwrap();
    entry.recv_timeout(DEADLINE).unwrap();
    assert!(stuck.wait_blocking(Duration::ZERO).is_err());

    assert!(write("other", "new").wait_blocking(DEADLINE).is_ok());
    let refused = write("same", "new");
    let reason = refused.wait_blocking(DEADLINE).unwrap_err();
    assert!(reason.starts_with("account_provisioning_busy:"), "{reason}");
    assert!(!refused.observed_completed_refusal());
    assert!(!root.join("same").exists());

    release.send(()).unwrap();
    crate::async_runtime::block_on(test_support::settled(&mut receipt)).unwrap();
    assert!(write("same", "new").wait_blocking(DEADLINE).is_ok());
    assert_eq!(std::fs::read_to_string(root.join("same")).unwrap(), "new");
}

#[test]
fn a_job_abandoned_before_writing_never_overwrites_the_newer_one() {
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let svc = &fixture.service;
    let mut receipt = test_support::work_receipt(svc);
    let file = fixture.temp.path().join("home");
    let (entered, entry) = mpsc::channel();
    let (release, blocked) = mpsc::channel::<()>();
    let (owner, target) = (svc.clone(), file.clone());
    let stale = start(svc, move || {
        entered.send(()).unwrap();
        let _ = blocked.recv_timeout(DEADLINE);
        write_home(&owner, target.clone(), || {
            std::fs::write(&target, "old").map_err(|error| error.to_string())?;
            Ok(None)
        })
    })
    .unwrap();
    entry.recv_timeout(DEADLINE).unwrap();
    drop(stale);
    let (owner, target) = (svc.clone(), file.clone());
    assert!(start(svc, move || {
        write_home(&owner, target.clone(), || {
            std::fs::write(&target, "new").map_err(|error| error.to_string())?;
            Ok(None)
        })
    })
    .unwrap()
    .wait_blocking(DEADLINE)
    .is_ok());
    release.send(()).unwrap();
    crate::async_runtime::block_on(test_support::settled(&mut receipt)).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "new");
}
