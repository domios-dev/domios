use super::*;
use crate::service::{
    agent_runtime::{subscriber, transport},
    messenger::{AgentInput, HumanInput},
    test_fixture::ServiceFixture,
};
use codeterm_plugin::agent_runtime::{RpcCall, RuntimeAuthState};
use codeterm_usage::contract::BillingMode;
use serde_json::json;
use std::{
    pin::Pin,
    task::{Context, Poll, Waker},
};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader, DuplexStream, ReadBuf};

const OWNER: &str = "owner@example.test";
const INPUT: &str = "opaque turn input";

fn auth_detail(label: &str) -> String {
    json!({
        "kind": "auth_authority",
        "version": 1,
        "targetAccount": "default",
        "accountLabel": label,
        "billingMode": "subscription",
        "cliAuth": "authenticated",
        "sdkAuth": "authorized",
        "entitlement": "not_required",
        "allowedForInference": true,
    })
    .to_string()
}

fn provider_source() -> String {
    engine::sync_fixture::RUNTIME_FIXTURE_SOURCE
        .replace("initialize:'fixture/initialize'", "control:'fixture/control',initialize:'fixture/initialize'")
        .replace(
            "if (op.kind === 'initialize')",
            "if (op.kind === 'control') return {kind:'complete',result:{kind:'done'},events: reply.value.events}; if (op.kind === 'initialize')",
        )
}

async fn prepare(fixture: &ServiceFixture, session: &Arc<Session>) -> std::path::PathBuf {
    let path = fixture.temp.path().join("synthetic-login");
    std::fs::write(&path, "original").unwrap();
    *session.credential_stamp.lock() = Some(CredentialStamp::for_test(path.clone()));
    let epoch = session.context.lock().epoch;
    subscriber::publish_events(
        &fixture.service,
        session,
        epoch,
        vec![AgentRuntimeEvent::Auth {
            state: RuntimeAuthState::SignedIn,
            billing_mode: Some(BillingMode::Subscription),
            detail: Some(auth_detail(OWNER)),
        }],
        1_700_000_000_000,
    )
    .await
    .unwrap();
    std::fs::write(&path, "rotated synthetic login").unwrap();
    path
}

async fn read(peer: &mut BufReader<DuplexStream>) -> Value {
    let mut line = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(2), peer.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

async fn reply(peer: &mut BufReader<DuplexStream>, request: &Value, result: Value) {
    let frame = json!({"jsonrpc":"2.0", "id":request["id"], "result":result});
    peer.get_mut()
        .write_all(format!("{frame}\n").as_bytes())
        .await
        .unwrap();
}

async fn answer_probe(peer: &mut BufReader<DuplexStream>, label: Option<&str>) {
    let probe = read(peer).await;
    assert_eq!(probe["method"], "fixture/control");
    assert_eq!(probe["params"]["threadId"], "own-thread");
    assert_eq!(probe["params"]["action"], "auth");
    assert!(probe["params"].get("input").is_none());
    let events = label
        .map(|label| vec![json!({
            "kind":"auth", "state":"signedIn", "billingMode":"subscription", "detail":auth_detail(label),
        })])
        .unwrap_or_default();
    reply(peer, &probe, json!({"events":events})).await;
}

#[track_caller]
fn assert_no_write(peer: &mut BufReader<DuplexStream>) {
    let mut bytes = [0; 4096];
    let mut buffer = ReadBuf::new(&mut bytes);
    let outcome = Pin::new(peer).poll_read(&mut Context::from_waker(Waker::noop()), &mut buffer);
    assert!(
        matches!(outcome, Poll::Pending),
        "expected no runtime frame; read={outcome:?}, bytes={:?}",
        String::from_utf8_lossy(buffer.filled())
    );
}

#[tokio::test]
async fn digest_head_projection_survives_a_subscriber_event_during_send_auth() {
    use crate::service::messenger::{MessageEnvelope, Messenger};
    use codeterm_types::agent::chat_types::ChatMsg;

    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let svc = &fixture.service;
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    prepare(&fixture, &session).await;
    let context = session.context.lock().clone();
    let thread = context.thread_id.as_deref().unwrap();
    let pending = svc.chat_send_ledger.try_start(&tab, INPUT, None).unwrap();
    session
        .maps
        .lock()
        .stage_digest_head(
            &context,
            &pending.send_id,
            thread,
            ChatMsg {
                id: pending.send_id.clone(),
                kind: "user".into(),
                content: INPUT.into(),
                ..Default::default()
            },
        )
        .unwrap();
    let combined = "opaque turn input\nopaque second input";
    let input = AgentInput::Framed(
        Messenger::from(MessageEnvelope::codeterm_reminder("inbound-digest"))
            .framed_delivery(combined)
            .with_direct_local_owner(true),
    );
    let (outcome, ()) = tokio::join!(
        transport::submit_loaded(svc, &session, &process, &pending.send_id, input),
        async {
            let probe = read(&mut peer).await;
            assert_eq!(probe["method"], "fixture/control");
            subscriber::publish_events(
                svc,
                &session,
                context.epoch,
                vec![AgentRuntimeEvent::Notice {
                    thread_id: thread.into(),
                    message: "opaque notification".into(),
                }],
                1_700_000_000_001,
            )
            .await
            .unwrap();
            reply(
                &mut peer,
                &probe,
                json!({"events":[{
                    "kind":"auth", "state":"signedIn", "billingMode":"subscription",
                    "detail":auth_detail(OWNER),
                }]}),
            )
            .await;
            let request = read(&mut peer).await;
            assert_eq!(request["method"], "fixture/submit");
            assert!(request["params"]["input"]["text"]
                .as_str()
                .unwrap()
                .contains(combined));
            let row =
                session
                    .maps
                    .lock()
                    .written_input_row(&pending.send_id, thread, combined, &[]);
            assert_eq!(row.content, INPUT);
            reply(&mut peer, &request, json!({"turnId":"accepted"})).await;
        },
    );
    assert!(outcome.is_ok(), "{outcome:?}");
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn refreshed_subscription_sends_once_on_the_same_thread() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    prepare(&fixture, &session).await;
    let before = session.context.lock().clone();
    let pending = fixture
        .service
        .chat_send_ledger
        .try_start(&tab, INPUT, None)
        .unwrap();
    let (outcome, ()) = tokio::join!(
        transport::submit_loaded(
            &fixture.service,
            &session,
            &process,
            &pending.send_id,
            AgentInput::Human(HumanInput::local_owner_composer(INPUT)),
        ),
        async {
            answer_probe(&mut peer, Some(OWNER)).await;
            let request = read(&mut peer).await;
            assert_eq!(request["method"], "fixture/submit");
            assert_eq!(request["params"]["threadId"], "own-thread");
            assert_eq!(request["params"]["input"]["text"], INPUT);
            assert_eq!(request["params"]["sendId"], pending.send_id);
            reply(&mut peer, &request, json!({"turnId":"accepted"})).await;
        },
    );
    assert!(outcome.is_ok(), "{outcome:?}");
    assert_no_write(&mut peer);
    let context = session.context.lock().clone();
    assert_eq!(context.thread_id, before.thread_id);
    assert_eq!(context.binding_nonce, before.binding_nonce);
    assert_eq!(context.epoch, before.epoch);
    assert!(session
        .process
        .lock()
        .as_ref()
        .is_some_and(|p| Arc::ptr_eq(p, &process)));
    let guard = verify_send_auth_authority(
        &fixture.service,
        &session,
        &process,
        &context,
        WorkOrigin::Owner,
    )
    .await
    .unwrap()
    .unwrap();
    crate::async_runtime::spawn(async move { guard() })
        .await
        .unwrap()
        .unwrap();
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn changed_or_unproven_subscription_refuses_before_prompt_write() {
    for label in [Some("different@example.test"), None] {
        let (fixture, tab, peer, _cleanup) =
            engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
        let mut peer = BufReader::new(peer);
        let session = engine::for_tab(&tab).unwrap();
        let process = session.process.lock().clone().unwrap();
        let _permit = session.gate.acquire().await.unwrap();
        prepare(&fixture, &session).await;
        let pending = fixture
            .service
            .chat_send_ledger
            .try_start(&tab, INPUT, None)
            .unwrap();
        let (outcome, ()) = tokio::join!(
            transport::submit_loaded(
                &fixture.service,
                &session,
                &process,
                &pending.send_id,
                AgentInput::Human(HumanInput::local_owner_composer(INPUT)),
            ),
            answer_probe(&mut peer, label),
        );
        let error = outcome.unwrap_err();
        assert!(transport::rejected_before_write(&error));
        assert!(!error.bytes_written());
        assert!(!fixture
            .service
            .chat_send_ledger
            .has_rpc_handoff(&pending.send_id));
        assert_no_write(&mut peer);
        if label.is_some() {
            let context = session.context.lock().clone();
            let sync_err =
                verify_send_auth_authority_sync(&fixture.service, &session, WorkOrigin::Owner)
                    .unwrap_err();
            assert_eq!(access_result(&sync_err), "account");
            assert_no_write(&mut peer);
            let (rechecked, ()) = tokio::join!(
                verify_send_auth_authority(
                    &fixture.service,
                    &session,
                    &process,
                    &context,
                    WorkOrigin::Owner,
                ),
                answer_probe(&mut peer, label),
            );
            assert!(matches!(rechecked, Err(ref err) if access_result(err) == "account"));
            assert_no_write(&mut peer);
        }
    }
}

fn access_detail(fields: Value) -> String {
    let mut detail = json!({
        "kind": "auth_authority", "version": 1, "targetAccount": "default",
        "cliAuth": "authenticated", "sdkAuth": "authorized", "allowedForInference": true,
    });
    for (name, value) in fields.as_object().unwrap() {
        detail[name] = value.clone();
    }
    detail.to_string()
}

async fn answer_account(peer: &mut BufReader<DuplexStream>, fields: Value) {
    let probe = read(peer).await;
    assert_eq!(probe["method"], "fixture/control");
    reply(
        peer,
        &probe,
        json!({"events":[{"kind":"auth", "state":"signedIn", "detail":access_detail(fields)}]}),
    )
    .await;
}

async fn sign_in(fixture: &ServiceFixture, session: &Arc<Session>, fields: Value) {
    let epoch = session.context.lock().epoch;
    subscriber::publish_events(
        &fixture.service,
        session,
        epoch,
        vec![AgentRuntimeEvent::Auth {
            state: RuntimeAuthState::SignedIn,
            billing_mode: None,
            detail: Some(access_detail(fields)),
        }],
        1_700_000_000_000,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn every_sign_in_kind_serves_the_owner_and_never_moves_to_another_account_unasked() {
    for (first, next) in [
        (
            json!({"billingMode":"unknown","apiProvider":"bedrock"}),
            json!({"billingMode":"api"}),
        ),
        (
            json!({"billingMode":"api"}),
            json!({"billingMode":"unknown","apiProvider":"vertex"}),
        ),
        (
            json!({"billingMode":"unknown"}),
            json!({"billingMode":"api"}),
        ),
        (
            json!({"billingMode":"subscription","accountLabel":OWNER}),
            json!({"billingMode":"api","accountLabel":OWNER}),
        ),
        (
            json!({"billingMode":"subscription"}),
            json!({"billingMode":"subscription","accountLabel":"other@example.test"}),
        ),
    ] {
        let (fixture, tab, peer, _cleanup) =
            engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
        let mut peer = BufReader::new(peer);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        sign_in(&fixture, &session, first.clone()).await;
        let allowed = |owner: bool| {
            let origin = if owner {
                WorkOrigin::Owner
            } else {
                WorkOrigin::Foreign
            };
            verify_send_auth_authority_sync(svc, &session, origin).is_ok()
        };
        assert!(allowed(true), "{first}");
        assert!(!allowed(false), "{first}");

        sign_in(&fixture, &session, next.clone()).await;
        assert!(!allowed(true), "{first} -> {next}");
        sign_in(&fixture, &session, first.clone()).await;
        assert!(allowed(true), "the same account is back: {first}");

        sign_in(&fixture, &session, next.clone()).await;
        let binding = session_login_binding(svc, &tab, &session);
        let shown = identity::change(&session.login.lock()).unwrap().id;
        let accept = |account: &str| {
            accept_account(
                svc,
                &tab,
                serde_json::from_value(json!({
                    "action": "accept_account", "providerId": binding.provider_id,
                    "binding": binding, "account": account, "ownerConfirmed": true,
                }))
                .unwrap(),
            )
        };
        let (wrong, ()) = tokio::join!(
            accept("an account that was not shown"),
            answer_account(&mut peer, next.clone()),
        );
        assert!(wrong.is_err());
        assert!(!allowed(true));
        let (accepted, ()) = tokio::join!(accept(&shown), answer_account(&mut peer, next.clone()));
        accepted.unwrap();
        assert!(allowed(true), "{next}");
        assert!(!allowed(false), "{next}");
    }
}

#[tokio::test]
async fn the_conversation_remembers_its_account_for_the_next_agent() {
    use crate::service::agent_runtime::login::account_before_restart;
    let (fixture, tab, _peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let mine = json!({"billingMode":"subscription","accountLabel":OWNER});
    sign_in(&fixture, &session, mine).await;
    sign_in(
        &fixture,
        &session,
        json!({"billingMode":"subscription","accountLabel":"other@example.test"}),
    )
    .await;
    // Sleep and a degraded restart drop the state, never the conversation's account.
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_runtime_state = None;
    let remembered = account_before_restart(svc, &tab).unwrap();
    assert_eq!(remembered["accountLabel"], OWNER);
}

#[tokio::test]
async fn a_sign_in_file_written_during_the_check_is_not_a_sign_out() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    let path = prepare(&fixture, &session).await;
    std::fs::write(&path, "half").unwrap();
    let context = session.context.lock().clone();
    let (result, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        async {
            let request = read(&mut peer).await;
            std::fs::write(&path, "the complete synthetic login").unwrap();
            let detail = access_detail(json!({
                "billingMode":"subscription", "cliAuth":"signed_out", "sdkAuth":"missing", "allowedForInference":false,
            }));
            reply(
                &mut peer,
                &request,
                json!({"events":[{"kind":"auth", "state":"signedOut", "detail":detail}]}),
            )
            .await;
        },
    );
    assert!(matches!(result, Err(error) if access_result(&error) == "temporary"));
    assert!(session.login.lock().lost_subscription_scope.is_none());
    let (result, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        answer_probe(&mut peer, Some(OWNER)),
    );
    assert!(result.unwrap().is_some());
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn trying_again_leaves_a_working_account_alone_until_something_points_to_a_change() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let path = prepare(&fixture, &session).await;
    let context = session.context.lock().clone();
    let (result, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        answer_probe(&mut peer, Some(OWNER)),
    );
    assert!(result.unwrap().is_some());

    check_now(&fixture.service, &tab, &session).await.unwrap();
    assert_no_write(&mut peer);
    std::fs::write(&path, "another synthetic login, offline").unwrap();
    let (result, ()) = tokio::join!(
        check_now(&fixture.service, &tab, &session),
        answer_probe(&mut peer, None),
    );
    assert!(result.unwrap_err().contains("access_temporary"));
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn a_failed_check_stays_temporary_and_the_next_one_continues() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    prepare(&fixture, &session).await;
    let context = session.context.lock().clone();
    let unknown = json!({"events":[{
        "kind":"auth", "state":"unknown",
        "detail":access_detail(json!({"cliAuth":"unknown","sdkAuth":"missing","allowedForInference":false})),
    }]});
    let (result, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        async {
            let request = read(&mut peer).await;
            reply(&mut peer, &request, unknown).await;
        },
    );
    assert!(matches!(result, Err(error) if access_result(&error) == "temporary"));
    let (result, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        answer_probe(&mut peer, Some(OWNER)),
    );
    assert!(result.unwrap().is_some());
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn rotation_after_refresh_refuses_at_the_runtime_writer() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    let path = prepare(&fixture, &session).await;
    let context = session.context.lock().clone();
    let (guard, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        answer_probe(&mut peer, Some(OWNER)),
    );
    let guard = guard.unwrap().unwrap();
    std::fs::write(path, "third synthetic credential generation").unwrap();
    let result = process
        .client
        .notify_guarded(
            &RpcCall {
                method: "fixture/submit".into(),
                params: json!({"input":INPUT}),
                target: None,
            },
            Some(guard),
        )
        .await;
    assert!(
        matches!(result, Err(RuntimeFailure::PrewriteRefused(detail)) if detail.starts_with("runtime_auth_refused: access_temporary:"))
    );
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn authoritative_signed_out_probe_requires_login_without_a_prompt() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    prepare(&fixture, &session).await;
    let context = session.context.lock().clone();
    let (result, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        async {
            let request = read(&mut peer).await;
            assert_eq!(request["method"], "fixture/control");
            let detail = json!({
                "kind": "auth_authority", "version": 1, "targetAccount": "default",
                "billingMode": "subscription", "cliAuth": "signed_out", "sdkAuth": "missing",
                "allowedForInference": false,
            });
            reply(&mut peer, &request, json!({"events":[{
                "kind":"auth", "state":"signedOut", "billingMode":"subscription", "detail":detail.to_string(),
            }]})).await;
        },
    );
    assert!(matches!(result, Err(error) if access_result(&error) == "signIn"));
    assert!(session.login.lock().lost_subscription_scope.is_some());
    assert_no_write(&mut peer);

    // Signing in again elsewhere brings the same account back without a second sign-in here.
    let (result, ()) = tokio::join!(
        verify_send_auth_authority(
            &fixture.service,
            &session,
            &process,
            &context,
            WorkOrigin::Owner,
        ),
        answer_probe(&mut peer, Some(OWNER)),
    );
    assert!(result.unwrap().is_some());
    assert!(session.login.lock().lost_subscription_scope.is_none());
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn missing_credentials_require_original_subscription_sign_in_without_sending() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let mut peer = BufReader::new(peer);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let path = prepare(&fixture, &session).await;
    std::fs::remove_file(&path).unwrap();
    let pending = fixture
        .service
        .chat_send_ledger
        .try_start(&tab, INPUT, None)
        .unwrap();
    let permit = session.gate.acquire().await.unwrap();
    let (outcome, ()) = tokio::join!(
        transport::submit_loaded(
            &fixture.service,
            &session,
            &process,
            &pending.send_id,
            AgentInput::Human(HumanInput::local_owner_composer(INPUT)),
        ),
        answer_probe(&mut peer, Some(OWNER)),
    );
    let err = outcome.unwrap_err();
    assert!(
        matches!(err, crate::service::delivery_error::DeliveryError::TabBusyRefused { detail, .. }
        if detail.starts_with("runtime_auth_refused: access_sign_in:"))
    );
    assert_eq!(
        session.login.lock().auth_authority.as_ref().unwrap()["allowedForInference"],
        true
    );
    assert_no_write(&mut peer);
    drop(permit);

    let binding = session_login_binding(&fixture.service, &tab, &session);
    let request = || {
        serde_json::from_value(json!({
            "action": "recheck_send_access", "providerId": binding.provider_id, "binding": binding,
        }))
        .unwrap()
    };
    let (response, ()) = tokio::join!(
        crate::service::agent_runtime::login::operate(&fixture.service, &tab, request()),
        answer_probe(&mut peer, Some(OWNER)),
    );
    assert_eq!(response.unwrap()["access"], "signIn");
    assert_no_write(&mut peer);

    let login_request = serde_json::from_value(json!({
        "action": "recover_send_login", "method": "browser",
        "providerId": binding.provider_id, "binding": binding,
    }))
    .unwrap();
    assert_eq!(
        credential_login_start(&fixture.service, &tab, &login_request).unwrap(),
        binding
    );
    std::fs::write(&path, "restored synthetic login").unwrap();
    let same_account = super::super::super::authority::CliAuthObservation {
        logged_in: true,
        account_label: Some(OWNER.into()),
        auth_method: Some("subscription".into()),
        ..Default::default()
    };
    for (subject, method) in [("different@example.test", "subscription"), (OWNER, "api")] {
        let switched = super::super::super::authority::CliAuthObservation {
            account_label: Some(subject.into()),
            auth_method: Some(method.into()),
            ..same_account.clone()
        };
        assert!(
            finish_credential_login(&fixture.service, &tab, &binding, &switched)
                .await
                .is_err()
        );
        assert_no_write(&mut peer);
    }
    let (reply, ()) = tokio::join!(
        finish_credential_login(&fixture.service, &tab, &binding, &same_account),
        answer_probe(&mut peer, Some(OWNER)),
    );
    reply.unwrap();
    session.context.lock().epoch += 1;
    assert!(commit_credential_login(&fixture.service, &tab, &binding).is_err());
    assert!(session.login.lock().lost_subscription_scope.is_some());
    session.context.lock().epoch = binding.epoch;

    use super::super::super::{completion, Job, JOBS};
    use crate::service::provider_accounts::{confirmed_billing_method, current_scope_generation};
    let svc = &fixture.service;
    let installation = binding.installation_id.as_deref();
    let attempt_generation =
        current_scope_generation(svc, installation, &session.provider, "default", None);
    let (stop, _stopping) = tokio::sync::watch::channel(false);
    JOBS.lock().insert(tab.clone(), Job {
        service: super::super::super::controls(svc).active.clone(),
        job_id: 1, installation_id: binding.installation_id.clone(), provider: session.provider.clone(),
        account: "default".into(), profile: None, owner_profile: None, attempt_generation, session_id: binding.session_id.clone(),
        nonce: Some(binding.nonce.clone()), epoch: binding.epoch, expires_at_ms: None, code_submission: None,
        state: json!({"login": {"loginId": "credential-flow", "status": "pending", "choice": "subscription"}}),
        stop: Some(stop), notification: None, input: None, credential_recovery: Some(binding.clone()),
    });
    tokio::join!(
        completion::finish(svc, &tab, "credential-flow", Ok(same_account)),
        answer_probe(&mut peer, Some(OWNER)),
    );
    let job = JOBS.lock().remove(&tab).unwrap();
    assert_eq!(job.state["login"]["status"], "completed");
    assert!(job.state["authAuthority"]["confirmedBillingMethod"].is_null());
    assert_eq!(
        confirmed_billing_method(svc, installation, &session.provider, "default", None),
        None
    );
    assert!(session.login.lock().lost_subscription_scope.is_none());
    assert_eq!(
        session_login_binding(&fixture.service, &tab, &session),
        binding
    );
    assert!(!fixture
        .service
        .chat_send_ledger
        .has_rpc_handoff(&pending.send_id));
    assert_no_write(&mut peer);
}

#[tokio::test]
async fn work_from_a_limited_peer_first_reads_an_account_nobody_has_read_yet() {
    for (mode, allowed) in [("subscription", true), ("api", false)] {
        let (fixture, tab, peer, _cleanup) =
            engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
        let mut peer = BufReader::new(peer);
        let session = engine::for_tab(&tab).unwrap();
        session.login.lock().auth_authority = None;
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&tab)
            .unwrap()
            .agent_runtime_state = None;
        assert!(session.login.lock().auth_authority.is_none());
        let gate = super::super::refuse_unconfirmed_paid_access(&fixture.service, &tab);
        let (result, ()) = tokio::join!(gate, async {
            let probe = read(&mut peer).await;
            assert_eq!(probe["params"]["action"], "auth");
            let mut detail: Value = serde_json::from_str(&auth_detail(OWNER)).unwrap();
            detail["billingMode"] = mode.into();
            let event = json!({
                "kind": "auth", "state": "signedIn", "billingMode": mode,
                "detail": detail.to_string(),
            });
            reply(&mut peer, &probe, json!({ "events": [event] })).await;
        });
        if allowed {
            result.expect(mode);
        } else {
            let err = result.unwrap_err();
            assert!(
                err.contains(super::super::UNCONFIRMED_PAID),
                "{mode}: {err}"
            );
        }
        assert_no_write(&mut peer);
    }
}

#[tokio::test]
async fn recheck_returns_temporary_while_hanging_check_holds_gate_on_same_binding() {
    let (fixture, tab, _peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let session = engine::for_tab(&tab).unwrap();
    let binding = session_login_binding(&fixture.service, &tab, &session);
    let request = || {
        serde_json::from_value(json!({
            "action": "recheck_send_access",
            "providerId": binding.provider_id,
            "binding": binding,
        }))
        .unwrap()
    };
    let permit = session.gate.acquire().await.unwrap();
    let busy = crate::service::agent_runtime::login::operate(&fixture.service, &tab, request())
        .await
        .unwrap();
    assert_eq!(busy["access"], "temporary");
    session.context.lock().epoch += 1;
    let stale = crate::service::agent_runtime::login::operate(&fixture.service, &tab, request())
        .await
        .unwrap();
    assert_eq!(stale["access"], "stopped");
    drop(permit);
}

#[tokio::test]
async fn typed_authentication_failure_rechecks_once_after_its_turn_without_replaying_the_message() {
    use codeterm_plugin::agent_runtime::{RuntimeTurnDetail, RuntimeTurnState};
    use codeterm_types::agent::chat_types::ChatMsg;
    for (kind, answer) in [
        ("authentication", "signedOut"),
        ("auth_expiry", "signedOut"),
        ("authentication", "signedIn"),
        ("authentication", "missing"),
        ("authentication", "unknown"),
        ("authentication", "error"),
        ("rate_limit", "none"),
        ("billing", "none"),
        ("server_overloaded", "none"),
    ] {
        let (fixture, tab, peer, _cleanup) =
            engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
        let mut peer = BufReader::new(peer);
        let session = engine::for_tab(&tab).unwrap();
        prepare(&fixture, &session).await;
        let known_authority = session.login.lock().auth_authority.clone();
        let epoch = session.context.lock().epoch;
        let turn = |state, detail| AgentRuntimeEvent::TurnState {
            thread_id: "own-thread".into(),
            turn_id: Some("failed-turn".into()),
            state,
            detail,
            status_line: None,
            started_at: None,
            completed_at: None,
            parent_thread_id: None,
        };
        let failure = || {
            vec![
                AgentRuntimeEvent::ChatItem {
                    thread_id: "own-thread".into(),
                    item: ChatMsg {
                        id: "typed-error".into(),
                        kind: "system".into(),
                        content: "opaque provider diagnostic".into(),
                        system_subtype: Some("api_error".into()),
                        tool_flow_id: Some("failed-turn".into()),
                        tool_input: Some(json!({"apiError":kind,"class":kind})),
                        ..Default::default()
                    },
                },
                turn(RuntimeTurnState::Idle, Some(RuntimeTurnDetail::Failed)),
            ]
        };
        subscriber::publish_events(
            &fixture.service,
            &session,
            epoch,
            vec![turn(RuntimeTurnState::Working, None)],
            1_700_000_000_010,
        )
        .await
        .unwrap();
        subscriber::publish_events(
            &fixture.service,
            &session,
            epoch,
            failure(),
            1_700_000_000_020,
        )
        .await
        .unwrap();
        let stopped = session
            .cache
            .lock()
            .snapshot()
            .into_iter()
            .find(|row| row.system_subtype.as_deref() == Some("recovery_stopped"))
            .unwrap();
        assert_eq!(
            stopped.tool_input.as_ref().unwrap()["continuation"],
            "retry"
        );
        if answer != "none" {
            let request = read(&mut peer).await;
            assert_eq!(request["method"], "fixture/control");
            assert_eq!(request["params"]["action"], "auth");
            assert_eq!(request["params"]["threadId"], "own-thread");
            assert!(request["params"].get("input").is_none());
            if answer == "error" {
                let frame = json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":-32603,"message":"opaque failed check"}});
                peer.get_mut()
                    .write_all(format!("{frame}\n").as_bytes())
                    .await
                    .unwrap();
            } else {
                let events = if answer == "missing" {
                    vec![]
                } else {
                    vec![json!({"kind":"auth","state":answer,
                    "billingMode":"subscription","detail":if answer == "signedIn" {auth_detail(OWNER)} else {
                        json!({"kind":"auth_authority","version":1,"targetAccount":"default","billingMode":"subscription",
                            "cliAuth":"signed_out","sdkAuth":"missing","allowedForInference":false}).to_string()
                    }})]
                };
                reply(&mut peer, &request, json!({"events":events})).await;
            }
            let _finished =
                tokio::time::timeout(std::time::Duration::from_secs(2), session.gate.acquire())
                    .await
                    .unwrap()
                    .unwrap();
            assert_eq!(
                *session.auth.lock(),
                if answer == "signedOut" {
                    RuntimeAuthState::SignedOut
                } else {
                    RuntimeAuthState::SignedIn
                }
            );
            if matches!(answer, "missing" | "unknown" | "error") {
                assert_eq!(session.login.lock().auth_authority, known_authority);
            }
        }
        subscriber::publish_events(
            &fixture.service,
            &session,
            epoch,
            failure(),
            1_700_000_000_030,
        )
        .await
        .unwrap();
        assert_no_write(&mut peer);
        assert_eq!(
            session
                .cache
                .lock()
                .snapshot()
                .into_iter()
                .find(|row| row.id == stopped.id)
                .unwrap(),
            stopped
        );
    }
}
