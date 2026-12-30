use super::*;

#[test]
fn a_reader_worker_carries_its_captured_account_and_store_then_restores_thread_context() {
    let invocation = InvocationContext::new(
        "opaque-provider".into(),
        "account-a".into(),
        BTreeMap::new(),
        Vec::new(),
        Vec::new(),
    )
    .unwrap();
    let environment = Arc::new(BTreeMap::from([(
        "OPAQUE_STORE".into(),
        Some("own-store".into()),
    )]));
    let captured = provider_account::with_context(Some(invocation), || {
        provider_account::with_store_environment(Some(environment.clone()), ReaderScope::current)
    });
    let observed = std::thread::spawn(move || {
        let observed = captured.run(|| {
            (
                provider_account::current().unwrap().account().to_owned(),
                provider_account::current_store_environment().unwrap(),
            )
        });
        assert!(provider_account::current().is_none());
        assert!(provider_account::current_store_environment().is_none());
        observed
    })
    .join()
    .unwrap();
    assert_eq!(observed.0, "account-a");
    assert_eq!(observed.1, environment);
}
