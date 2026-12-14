use super::*;

fn check(checks: &Checks, folder: &str) -> Check {
    Check {
        checks: checks.clone(),
        account: "account".into(),
        folder: folder.into(),
    }
}

/// A tab that waits for its turn and then takes it.
async fn enter_as(checks: &Checks, folder: &str) -> Entry {
    let check = check(checks, folder);
    loop {
        if let Some(answer) = check.turn().await {
            return Entry::Shared(answer);
        }
        if let Some(lead) = check.claim() {
            return Entry::Lead(lead);
        }
    }
}

async fn lead(checks: &Checks, folder: &str) -> Lead {
    match enter_as(checks, folder).await {
        Entry::Lead(lead) => lead.begin(),
        Entry::Shared(answer) => panic!("expected to check, got {answer}"),
    }
}

async fn shared(checks: &Checks, folder: &str) -> Value {
    match enter_as(checks, folder).await {
        Entry::Shared(answer) => answer,
        Entry::Lead(_) => panic!("expected another tab's answer"),
    }
}

#[tokio::test]
async fn tabs_that_start_together_share_one_check_and_its_answer() {
    let checks = Checks::default();
    let first = lead(&checks, "folder").await;
    let answer = json!({"cliAuth": "authenticated"});
    let ((), answers) = tokio::join!(
        async {
            tokio::task::yield_now().await;
            first.end(Some(answer.clone()));
        },
        futures_util::future::join_all((0..8).map(|_| shared(&checks, "folder"))),
    );
    assert_eq!(answers, vec![answer; 8]);
    assert!(checks.0.lock().is_empty());
    // A finished check is never reused for a later send.
    lead(&checks, "folder").await;
}

#[tokio::test]
async fn a_check_that_hangs_or_fails_frees_every_waiting_tab_and_the_next_one_checks_again() {
    let checks = Checks::default();
    for hangs in [true, false] {
        let first = lead(&checks, "folder").await;
        let ((), answers) = tokio::join!(
            async {
                tokio::task::yield_now().await;
                if hangs {
                    drop(first);
                } else {
                    first.end(Some(failed()));
                }
            },
            futures_util::future::join_all((0..8).map(|_| shared(&checks, "folder"))),
        );
        assert_eq!(answers, vec![failed(); 8]);
        lead(&checks, "folder")
            .await
            .end(Some(json!({"cliAuth": "authenticated"})));
    }
}

#[tokio::test]
async fn folders_check_a_few_at_a_time_and_a_failure_frees_the_line() {
    let checks = Checks::default();
    let mut leads = Vec::new();
    for folder in ["a", "b", "c"] {
        leads.push(lead(&checks, folder).await);
    }
    let (waiting, ()) = tokio::join!(enter_as(&checks, "d"), async {
        tokio::task::yield_now().await;
        leads
            .pop()
            .unwrap()
            .end(Some(json!({"cliAuth": "authenticated"})));
    },);
    let Entry::Lead(next) = waiting else {
        panic!("a free place starts the next check");
    };
    leads.push(next.begin());
    let (answer, _other) = tokio::join!(shared(&checks, "e"), async {
        tokio::task::yield_now().await;
        drop(leads.pop());
    });
    assert_eq!(answer, failed());
    // Another account never waits for this one.
    let other = Check {
        account: "other".into(),
        ..check(&checks, "a")
    };
    assert!(other.turn().await.is_none() && other.claim().is_some());
}

#[tokio::test]
async fn a_tab_closed_before_it_checks_is_no_failure_for_the_others() {
    let checks = Checks::default();
    let Entry::Lead(closed) = enter_as(&checks, "folder").await else {
        panic!("the first tab checks");
    };
    let (next, ()) = tokio::join!(enter_as(&checks, "folder"), async {
        tokio::task::yield_now().await;
        drop(closed);
    });
    assert!(matches!(next, Entry::Lead(_)));
    drop(next);

    // An agent that has nothing to lend lets the next tab check for itself.
    let silent = lead(&checks, "folder").await;
    let (next, ()) = tokio::join!(enter_as(&checks, "folder"), async {
        tokio::task::yield_now().await;
        silent.end(None);
    });
    assert!(matches!(next, Entry::Lead(_)));
}

#[tokio::test]
async fn two_starts_of_one_tab_take_turns_and_a_waiting_one_holds_up_no_other_tab() {
    let (fixture, tab, _peer, _cleanup) =
        super::super::sync_fixture::sdk_subscription_general_fixture(
            super::super::sync_fixture::RUNTIME_FIXTURE_SOURCE,
        );
    let svc = &fixture.service;
    let session = super::super::for_tab(&tab).unwrap();
    session.process.lock().take();
    let checks = svc.ext_or_init::<Checks>(Default::default).clone();
    let admit = || super::admit(svc, &session, session.recovery.observe());

    let (permit, first) = admit().await.unwrap();
    assert!(matches!(first, Some(Entry::Lead(_))));
    let mut second = Box::pin(admit());
    let early = tokio::time::timeout(Duration::from_millis(50), &mut second).await;
    assert!(early.is_err());
    drop((permit, first));
    let (permit, taken) = second.await.unwrap();
    assert!(matches!(taken, Some(Entry::Lead(_))));
    drop((permit, taken));
    assert!(checks.0.lock().is_empty());

    // The tab is busy with something else: its next start waits without a place or a claim.
    let busy = session.gate.acquire().await.unwrap();
    let mut waiting = Box::pin(admit());
    let early = tokio::time::timeout(Duration::from_millis(50), &mut waiting).await;
    assert!(early.is_err());
    assert!(checks.0.lock().is_empty());
    drop(busy);
    assert!(matches!(waiting.await.unwrap().1, Some(Entry::Lead(_))));
}

#[tokio::test]
async fn stop_ends_a_start_that_waits_for_another_tabs_check() {
    let (fixture, tab, _peer, _cleanup) =
        super::super::sync_fixture::sdk_subscription_general_fixture(
            super::super::sync_fixture::RUNTIME_FIXTURE_SOURCE,
        );
    let svc = &fixture.service;
    let session = super::super::for_tab(&tab).unwrap();
    session.process.lock().take();
    let _other_tab = Check::of(svc, &session).await.unwrap().claim().unwrap();

    // Pressed before the wait began, for example while Node.js was still downloading.
    let stopped = session.recovery.observe();
    super::super::cancel_recovery_for_stop(&tab);
    let Err(reason) = admit(svc, &session, stopped).await else {
        panic!("a stopped start never gets its turn");
    };
    assert!(matches!(
        reason,
        RuntimeFailure::ProcessExited {
            requested: true,
            ..
        }
    ));
    assert!(matches!(
        session.state.lock().phase,
        crate::service::agent_runtime::model::RuntimePhase::Unloaded { reason: None }
    ));
    assert_eq!(session.gate.available_permits(), 1);
    session.adapter.lock().take();
    assert!(super::super::validate_restart_binding(svc, &session).is_ok());
}

#[tokio::test]
async fn failed_host_runtime_prepare_does_not_wait_for_another_tabs_account_check() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

    let (fixture, tab, _peer, _cleanup) =
        super::super::sync_fixture::sdk_subscription_general_fixture(
            super::super::sync_fixture::RUNTIME_FIXTURE_SOURCE,
        );
    let svc = &fixture.service;
    let session = super::super::for_tab(&tab).unwrap();
    session.process.lock().take();
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_runtime_config = Some(json!({ "systemPrompt": "test" }));
    let manifest = json!({
        "id": session.provider,
        "version": "1.0.0",
        "displayName": "SDK Subscription Fixture",
        "capabilities": {
            "agentProvider": true,
            "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": true },
            "agentRuntime": {
                "runtime": "stdio-jsonrpc",
                "storedHistory": false,
                "command": { "binary": "node", "args": [] },
                "sdkRuntime": {
                    "bundleScript": "sdk-host/index.mjs",
                    "sdkPackage": "@fixture/runtime-sdk",
                    "sdkVersion": "0.3.321",
                    "minHostRuntimeVersion": "999.0.0",
                    "executableEnv": "DOMIOS_FIXTURE_EXECUTABLE",
                    "nativeLocalOwnerSubscription": true
                },
                "login": { "methods": ["browser", "device", "apiKey"] },
                "requestMethods": {
                    "control": ["fixture/control"],
                    "initialize": ["fixture/initialize"],
                    "openThread": ["fixture/open"],
                    "resumeThread": ["fixture/resume"],
                    "readHistory": ["fixture/history"],
                    "submitTurn": ["fixture/submit"]
                },
                "notificationMethods": []
            }
        },
        "permissions": { "subprocess": { "allow": ["node"] } }
    });
    let manifest = PluginManifest::from_json_str(&manifest.to_string()).unwrap();
    svc.agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(
                PluginVm::from_source(
                    &session.provider,
                    super::super::sync_fixture::RUNTIME_FIXTURE_SOURCE.into(),
                )
                .unwrap(),
            ),
        )));

    let _other_tab = Check::of(svc, &session).await.unwrap().claim().unwrap();

    let result = tokio::time::timeout(
        Duration::from_secs(2),
        super::super::ensure_with_invocation(svc, &tab, None),
    )
    .await
    .expect("Node.js failure must not wait for another tab's account check");
    let reason = match result {
        Err(RuntimeFailure::SpawnFailed { reason }) => reason,
        Err(other) => panic!("expected Node.js SpawnFailed, got {other:?}"),
        Ok(_) => panic!("expected Node.js SpawnFailed, got Ok(session)"),
    };
    assert!(reason.contains("Node.js"), "{reason}");
    assert!(matches!(
        session.state.lock().phase,
        crate::service::agent_runtime::model::RuntimePhase::Degraded { .. }
    ));
    assert_eq!(session.gate.available_permits(), 1);
}
