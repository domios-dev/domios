use super::super::tests::{pending, pending_with_code_channel, register_cli_login_provider};
use super::*;

fn sibling(svc: &ServiceContext) -> String {
    let mut mux = svc.mux.write();
    let workspace = mux.get_active_workspace().unwrap().id.clone();
    let tab = mux.create_tab(&workspace).unwrap();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.agent_type = Some("fixture".into());
    target.session_binding_nonce = Some(format!("nonce-{tab}"));
    tab
}

#[test]
fn account_projection_recovers_the_same_attempt_and_versions_completion_and_replacement() {
    let (fixture, tab, _codes) = pending_with_code_channel(7, now_ms() + 60_000);
    let other = sibling(&fixture.service);
    let first = show(&fixture.service, &other).unwrap();
    assert_eq!(first["login"]["loginId"], "flow-current");
    assert_eq!(first["loginBinding"]["tabId"], other);
    assert_eq!(
        first["loginIdentity"],
        show(&fixture.service, &other).unwrap()["loginIdentity"]
    );
    let old = first["loginIdentity"]["revision"].as_u64().unwrap();
    for status in ["completed", "canceled", "failed"] {
        JOBS.lock().get_mut(&tab).unwrap().state["login"]["status"] = json!(status);
        assert!(show(&fixture.service, &other).unwrap()["login"].is_null());
        assert!(show(&fixture.service, &tab).unwrap()["login"].is_null());
        assert!(owner(&fixture.service, &other, None).is_none());
    }
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.state["login"]["status"] = json!("pending");
        job.expires_at_ms = Some(now_ms().saturating_sub(1));
    }
    assert!(show(&fixture.service, &other).unwrap()["login"].is_null());
    assert!(owner(&fixture.service, &other, None).is_none());
    let completed = show(&fixture.service, &other).unwrap();
    assert!(completed["login"].is_null());
    assert!(completed["state"]["startId"].is_null());
    assert_eq!(completed["loginBinding"]["epoch"], 0);
    assert!(completed["loginIdentity"]["revision"].as_u64().unwrap() > old);
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.job_id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
        job.expires_at_ms = Some(now_ms() + 60_000);
        job.state["login"]["status"] = json!("pending");
        job.state["login"]["loginId"] = json!("replacement");
    }
    let replacement = show(&fixture.service, &other).unwrap();
    assert_eq!(replacement["login"]["loginId"], "replacement");
    assert!(
        replacement["loginIdentity"]["revision"].as_u64().unwrap()
            > completed["loginIdentity"]["revision"].as_u64().unwrap()
    );
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&other)
        .unwrap()
        .restorable_launch
        .account_id = Some("other-account".into());
    assert!(owner(&fixture.service, &other, None).is_none());
    close(&tab);
}

#[tokio::test]
async fn another_device_joins_and_submits_only_to_its_exact_account_attempt() {
    let (fixture, tab, mut codes) = pending_with_code_channel(7, now_ms() + 60_000);
    let other = sibling(&fixture.service);
    let joined = operate(
        &fixture.service,
        &other,
        serde_json::from_value(json!({"method":"browser"})).unwrap(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(joined["login"]["loginId"], "flow-current");
    let request = serde_json::from_value(json!({"action":"code","loginId":"flow-current",
        "binding":joined["loginBinding"],"code":"opaque-fixture-code"}))
    .unwrap();
    let receiver = tokio::spawn(async move {
        let (code, receipt) = codes.recv().await.unwrap();
        assert_eq!(code.as_str(), "opaque-fixture-code");
        receipt.send(process::CodeWriteOutcome::Written).unwrap();
        assert!(codes.try_recv().is_err());
    });
    let reply = operate(&fixture.service, &other, request, None)
        .await
        .unwrap();
    assert_eq!(reply["outcome"], "accepted");
    receiver.await.unwrap();
    close(&tab);
}

#[test]
fn real_tab_close_hands_cli_login_to_a_matching_tab_and_last_close_ends_it() {
    let (fixture, tab, stopping) = pending();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_type = Some("fixture".into());
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_runtime_config = Some(json!({"launchProfile":"original-scope"}));
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.profile = Some("original-scope".into());
        job.owner_profile = job.profile.clone();
    }
    let other = sibling(&fixture.service);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&other)
        .unwrap()
        .agent_runtime_config = Some(json!({"launchProfile":"other-view"}));
    let original = show(&fixture.service, &other).unwrap();
    fixture.service.close_tab(&tab).unwrap();
    assert!(!*stopping.borrow());
    assert!(!JOBS.lock().contains_key(&tab));
    assert_eq!(
        JOBS.lock().get(&other).unwrap().profile.as_deref(),
        Some("original-scope")
    );
    assert_eq!(
        JOBS.lock().get(&other).unwrap().owner_profile.as_deref(),
        Some("other-view")
    );
    assert_eq!(
        show(&fixture.service, &other).unwrap()["login"]["loginId"],
        original["login"]["loginId"]
    );
    set_code_submission(
        &fixture.service,
        &tab,
        "own-login",
        CodeSubmissionStatus::Accepted,
        None,
    );
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&other)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .unwrap()["codeSubmission"]["status"],
        "accepted"
    );
    fixture.service.close_tab(&other).unwrap();
    assert!(*stopping.borrow());
    assert!(!JOBS.lock().contains_key(&other));
}

#[test]
fn producer_retirement_releases_only_its_generation_and_never_replays_a_submitted_code() {
    let (fixture, tab, _stopping) = pending();
    let job_id = {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.code_submission = Some(CodeSubmissionRecord {
            status: CodeSubmissionStatus::Submitted,
            login_id: "own-login".into(),
            reason: None,
        });
        job.job_id
    };
    let active = controls(&fixture.service).active.clone();
    let key = ("fixture".into(), "default".into());
    active.lock().insert(key.clone(), job_id + 1);
    let permit = Permit(active.clone(), key.clone(), job_id);
    let (completed, finished) = watch::channel(false);
    drop(retirement::Retirement {
        svc: Some(fixture.service.clone()),
        id: "own-login".into(),
        job_id,
        completed,
    });
    drop(permit);
    assert!(*finished.borrow());
    assert_eq!(active.lock().get(&key), Some(&(job_id + 1)));
    let shown = show(&fixture.service, &tab).unwrap();
    assert!(shown["login"].is_null());
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "failed");
    assert_eq!(
        JOBS.lock()[&tab].code_submission.as_ref().unwrap().status,
        CodeSubmissionStatus::Uncertain
    );
    set_code_submission(
        &fixture.service,
        &tab,
        "own-login",
        CodeSubmissionStatus::Accepted,
        None,
    );
    assert_eq!(
        JOBS.lock()[&tab].code_submission.as_ref().unwrap().status,
        CodeSubmissionStatus::Uncertain
    );
    assert!(JOBS.lock().get(&tab).unwrap().input.is_none());
    close(&tab);
}

#[test]
fn explicit_replace_and_cancel_then_start_leave_no_account_lock_or_old_code_target() {
    let (fixture, tab, _codes) = pending_with_code_channel(7, now_ms() + 60_000);
    let (started, release) = super::super::test_support::controlled_cli(&fixture.service);
    let old = show(&fixture.service, &tab).unwrap();
    let replaced = crate::async_runtime::block_on(operate(
        &fixture.service,
        &tab,
        serde_json::from_value(
            json!({"action":"replace","ownerConfirmed":true,"method":"browser"}),
        )
        .unwrap(),
        None,
    ))
    .unwrap();
    assert_ne!(replaced["login"]["loginId"], old["login"]["loginId"]);
    assert_eq!(
        started.recv_timeout(Duration::from_secs(5)).unwrap().1,
        replaced["login"]["loginId"].as_str().unwrap()
    );
    let stale = crate::async_runtime::block_on(operate(
        &fixture.service,
        &tab,
        serde_json::from_value(json!({"action":"code","loginId":old["login"]["loginId"],
        "binding":old["loginBinding"],"code":"opaque-old-code"}))
        .unwrap(),
        None,
    ))
    .unwrap_err();
    assert!(stale.contains("ended") || stale.contains("different runtime"));
    let current = show(&fixture.service, &tab).unwrap();
    let cancelled = crate::async_runtime::block_on(operate(
        &fixture.service,
        &tab,
        serde_json::from_value(json!({"action":"cancel","loginId":current["login"]["loginId"]}))
            .unwrap(),
        None,
    ));
    assert!(cancelled.is_ok(), "{cancelled:?}");
    release.send(()).unwrap();
    fixture
        .service
        .ready_user_send_tasks
        .wait(&tab, Duration::from_secs(5));
    let again = crate::async_runtime::block_on(operate(
        &fixture.service,
        &tab,
        serde_json::from_value(
            json!({"action":"replace","ownerConfirmed":true,"method":"browser"}),
        )
        .unwrap(),
        None,
    ))
    .unwrap();
    assert_ne!(again["login"]["loginId"], old["login"]["loginId"]);
    assert_eq!(
        started.recv_timeout(Duration::from_secs(5)).unwrap().1,
        again["login"]["loginId"].as_str().unwrap()
    );
    release.send(()).unwrap();
    fixture
        .service
        .ready_user_send_tasks
        .wait(&tab, Duration::from_secs(5));
    close(&tab);
}

#[test]
fn same_method_joins_but_a_different_method_requires_explicit_replacement() {
    let (fixture, tab, _stopping) = pending();
    register_cli_login_provider(&fixture);
    JOBS.lock().get_mut(&tab).unwrap().state["login"]["choice"] = json!("subscription");
    let same = serde_json::from_value(json!({"methodId":"subscription"})).unwrap();
    assert_eq!(
        join_at_gate(&fixture.service, &tab, &same)
            .unwrap()
            .unwrap()["login"]["loginId"],
        "own-login"
    );
    let other = serde_json::from_value(json!({"methodId":"other"})).unwrap();
    assert!(join_at_gate(&fixture.service, &tab, &other)
        .unwrap_err()
        .contains("Replace"));
    close(&tab);
}

#[test]
fn a_slow_old_account_check_cannot_publish_after_start_again() {
    let (fixture, tab, _codes) = pending_with_code_channel(7, now_ms() + 60_000);
    let previous = show(&fixture.service, &tab).unwrap();
    let old = super::super::super::account_pending::account_gate(
        &fixture.service,
        "fixture",
        "default",
        false,
    );
    let _hung = old.try_acquire().unwrap();
    let _replacement = super::super::super::account_pending::account_gate(
        &fixture.service,
        "fixture",
        "default",
        true,
    );
    let provider = fixture
        .service
        .agent_registry
        .provider_arc("fixture")
        .unwrap();
    let cap = provider.cli_login().unwrap();
    let refused = store_idle_job(
        &fixture.service,
        &tab,
        provider.as_ref(),
        &cap,
        None,
        "default".into(),
        None,
        Some("own-session".into()),
        Some("own-nonce".into()),
        &CliAuthObservation::default(),
        None,
        Some(&old),
    )
    .unwrap_err();
    assert!(refused.contains("ended"));
    assert_eq!(
        show(&fixture.service, &tab).unwrap()["loginIdentity"],
        previous["loginIdentity"]
    );
    close(&tab);
}

#[test]
fn successful_account_signin_releases_the_existing_waiting_messages_once_in_order() {
    use crate::service::delivery_error::DeliveryError;
    use crate::service::parked_user_delivery::{
        test_support::{
            attach_fixture_pty, await_owner_idle, note_dispatched_for_test, queue_fixture,
            UserSubmitBoundary,
        },
        tests::mark_ready,
    };
    let (fixture, tab) = queue_fixture(true, None);
    let generation = attach_fixture_pty(&fixture, &tab);
    note_dispatched_for_test(&fixture.service, &tab);
    mark_ready(&fixture, &tab);
    let ready = fixture.service.user_send_authority(&tab).unwrap();
    assert_eq!(ready.pty_session_generation, Some(generation));
    assert!(fixture.service.user_authority_is_ready(&ready));
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    for (sequence, body) in [(1, "opaque-held-first"), (2, "opaque-held-second")] {
        let reservation = store
            .reserve(
                fixture.service.user_send_authority(&tab).unwrap(),
                None,
                || (uuid::Uuid::new_v4().to_string(), sequence),
            )
            .unwrap();
        store.admit(&reservation, body, body, None).unwrap();
    }
    let writes = Arc::new(Mutex::new(Vec::new()));
    let captured = writes.clone();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            captured.lock().push(text.to_owned());
            Err(DeliveryError::SubmitUnconfirmed {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-fixture-awaits-evidence".into(),
            })
        }),
    );
    let (_donor, donor_tab, _stopping) = pending();
    let mut job = JOBS.lock().remove(&donor_tab).unwrap();
    let (account, nonce, session_id) = tab_identity(&fixture.service, &tab).unwrap();
    job.service = controls(&fixture.service).active.clone();
    job.provider = "opaque-provider".into();
    job.account = account;
    job.nonce = nonce;
    job.session_id = session_id;
    JOBS.lock().insert(tab.clone(), job);
    crate::async_runtime::block_on(finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(super::super::tests::signed_in_observation()),
    ));
    await_owner_idle(&fixture, &tab);
    assert_eq!(
        &*writes.lock(),
        &["opaque-held-first", "\n\nopaque-held-second"]
    );
    assert!(store.queued(&tab).unwrap().is_empty());
    fixture.service.drain_user_owner(&tab).unwrap();
    await_owner_idle(&fixture, &tab);
    assert_eq!(writes.lock().len(), 2);
    close(&tab);
}

#[test]
fn shared_cli_completion_never_promotes_another_live_sdks_auth_or_billing_authority() {
    let (fixture, tab, _peer, _cleanup) =
        super::super::super::engine::test_support::runtime_fixture_for_login(
            super::super::super::engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
            true,
        );
    let session = super::super::super::engine::for_tab(&tab).unwrap();
    *session.auth.lock() = codeterm_plugin::agent_runtime::RuntimeAuthState::SignedOut;
    session.login.lock().auth_authority = Some(json!({"sdkAuth":"unauthorized"}));
    let epoch = session.context.lock().epoch;
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_runtime_state = Some(json!({
        "state":"loaded","epoch":epoch,"auth":"signedOut","authAuthority":{"sdkAuth":"unauthorized"}}));
    let (_donor, donor_tab, _stopping) = pending();
    let mut job = JOBS.lock().remove(&donor_tab).unwrap();
    let (account, nonce, session_id) = tab_identity(&fixture.service, &tab).unwrap();
    job.service = controls(&fixture.service).active.clone();
    job.provider = session.provider.clone();
    job.account = account;
    job.nonce = nonce;
    job.session_id = session_id;
    job.stop = None;
    job.state["auth"] = json!("signedIn");
    job.state["login"]["status"] = json!("completed");
    JOBS.lock().insert(tab.clone(), job);
    let shown = show(&fixture.service, &tab).unwrap();
    assert!(shown["state"]["login"].is_null());
    assert!(shown["state"]["startId"].is_null());
    assert_eq!(shown["loginBinding"]["epoch"], epoch);
    assert_eq!(shown["state"]["auth"], "signedOut");
    assert_eq!(shown["state"]["authAuthority"]["sdkAuth"], "unauthorized");
    close(&tab);
}
