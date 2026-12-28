use super::*;

pub(in crate::service::agent_runtime) fn completed_history(
    svc: &ServiceContext,
    provider: &str,
) -> String {
    let tab = {
        let mut mux = svc.mux.write();
        let workspace = mux.get_active_workspace().unwrap().id.clone();
        let tab = mux.create_tab(&workspace).unwrap();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some(provider.into());
        target.session_binding_nonce = Some(format!("nonce-{tab}"));
        tab
    };
    let (_donor, donor, _stopping) = tests::pending();
    let mut job = JOBS.lock().remove(&donor).unwrap();
    let (account, nonce, session_id) = tab_identity(svc, &tab).unwrap();
    job.service = controls(svc).active.clone();
    job.provider = provider.into();
    job.account = account;
    job.nonce = nonce;
    job.session_id = session_id;
    job.epoch = 3;
    job.state["startId"] = json!(uuid::Uuid::new_v4().to_string());
    JOBS.lock().insert(tab.clone(), job);
    complete(svc, &tab, "own-login");
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "completed");
    tab
}

pub(in crate::service::agent_runtime) fn complete(svc: &ServiceContext, tab: &str, id: &str) {
    let mut observation = tests::signed_in_observation();
    observation.auth_method = Some("api".into());
    observation.subscription_type = None;
    crate::async_runtime::block_on(finish(svc, tab, id, Ok(observation)));
}

pub(in crate::service::agent_runtime) fn controlled_cli(
    svc: &ServiceContext,
) -> (
    std::sync::mpsc::Receiver<(String, String)>,
    std::sync::mpsc::Sender<()>,
) {
    let (started, ready) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let released = Mutex::new(released);
    assert!(svc
        .set_ext(StartPort(Arc::new(move |svc, tab, id| {
            observe(svc, tab, id, "https://example.test/owned-signin".into());
            started.send((tab.into(), id.into())).unwrap();
            released
                .lock()
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
            Err("Sign-in canceled".into())
        })))
        .is_ok());
    (ready, release)
}

pub(in crate::service::agent_runtime) fn close_history(tab: &str) {
    close(tab);
}
