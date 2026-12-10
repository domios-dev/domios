use super::*;

#[test]
fn install_allows_own_registration_reads_and_resumes_after_failure() {
    let id = "bundle-access-reentrant";
    let access = BundleAccess::for_plugin(id);
    let error = access
        .install(|| {
            read_plugin_files(id, || assert!(access.read().is_none()));
            Err::<(), _>("refused".into())
        })
        .unwrap_err();
    assert_eq!(error, "refused");
    assert!(access.read().is_some());
    assert!(access.gate.try_write().is_some());
}

#[test]
fn independent_plugins_do_not_share_the_install_barrier() {
    let first = BundleAccess::for_plugin("bundle-access-first");
    let second = BundleAccess::for_plugin("bundle-access-second");
    let _reader = first.read();
    second.install(|| Ok(())).unwrap();
}

#[test]
fn suspended_reader_waits_out_an_install_and_refuses_only_at_its_deadline() {
    let access = BundleAccess::for_plugin("bundle-access-suspended");
    let (started, waiting) = std::sync::mpsc::channel();
    let mut waiter = None;
    access
        .install(|| {
            let expired = access.clone();
            std::thread::spawn(move || assert!(expired.read_until(Instant::now()).is_err()))
                .join()
                .unwrap();
            let reader = access.clone();
            waiter = Some(std::thread::spawn(move || {
                started.send(()).unwrap();
                reader
                    .read_until(Instant::now() + Duration::from_secs(60))
                    .map(|guard| guard.is_some())
            }));
            waiting.recv().unwrap();
            Ok(())
        })
        .unwrap();
    assert_eq!(waiter.unwrap().join().unwrap(), Ok(true));
}

#[test]
fn bounded_reader_refuses_an_installation_that_holds_the_bundle() {
    let access = super::BundleAccess::for_plugin("close-bundle-deadline");
    access
        .install(|| {
            let reader = access.clone();
            std::thread::spawn(move || {
                assert!(reader.try_read().is_err());
            })
            .join()
            .unwrap();
            Ok(())
        })
        .unwrap();
}
