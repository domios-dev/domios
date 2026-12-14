use super::*;

#[tokio::test]
async fn account_refusal_keeps_the_brief_and_a_later_start_sends_it_once() {
    use serde_json::{json, Value};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    const BRIEF: &str = "opaque launch brief";
    let (fixture, tab, peer, _cleanup) = engine::sync_fixture::sdk_subscription_general_fixture(
        engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
    );
    let service = &fixture.service;
    fixture.install_seeded_storage_desk();
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    let send_id = uuid::Uuid::new_v4().to_string();
    service
        .create_pending_delivery_with_send_id(
            &tab,
            crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
            BRIEF,
            Some(&send_id),
        )
        .unwrap();
    let pending = || {
        service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .pending_delivery
            .clone()
            .unwrap()
    };

    let allowed = session.login.lock().auth_authority.clone().unwrap();
    let mut blocked = allowed.clone();
    blocked["allowedForInference"] = json!(false);
    session.login.lock().auth_authority = Some(blocked);
    assert!(matches!(
        submit(service, &session, &process).await,
        Err(RuntimeFailure::Refused(reason)) if reason.contains("runtime_auth_refused:")
    ));
    assert!(claimable(&pending()));

    session.login.lock().auth_authority = Some(allowed);
    let mut peer = BufReader::new(peer);
    let (sent, request) = tokio::join!(submit(service, &session, &process), async {
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        let reply = json!({"jsonrpc":"2.0","id":request["id"],"result":{"turnId":"brief-turn"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        request
    });
    sent.unwrap();
    assert_eq!(request["method"], "fixture/submit");
    assert_eq!(request["params"]["sendId"], send_id);
    assert_eq!(request["params"]["input"]["text"], BRIEF);
    assert_eq!(request["params"]["hostTurnOrigin"], "owner");
    assert!(!claimable(&pending()));
}

#[test]
fn startup_uses_the_existing_claim_and_never_replays_an_attempt_after_resume() {
    let mut record = PendingDeliveryRecord::new(
        "opaque-digest".into(),
        crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
    )
    .with_send_id("own-send".into());
    assert!(claimable(&record));
    record
        .begin_attempt(crate::service::launch_delivery::next_attempt())
        .unwrap();
    assert!(!claimable(&record));
    record.mark_unconfirmed();
    let restored: PendingDeliveryRecord =
        serde_json::from_value(serde_json::to_value(&record).unwrap()).unwrap();
    assert!(!claimable(&restored));
    assert_eq!(restored.send_id(), Some("own-send"));
    let mut accepted = restored;
    accepted.confirm_strong().unwrap();
    assert!(!claimable(&accepted));
}
#[test]
fn preclaimed_runtime_id_cannot_admit_a_second_payload() {
    let ledger = crate::service::chat_send_transaction::ChatSendLedger::default();
    let id = uuid::Uuid::new_v4().to_string();
    let first = ledger.start_runtime_claim("tab", "opaque", &id).unwrap();
    assert_eq!(first.send_id, id);
    assert!(ledger.start_runtime_claim("tab", "opaque", &id).is_err());
    assert!(ledger
        .start_runtime_claim("other", "different", &id)
        .is_err());
}

#[test]
fn readiness_preserves_pending_submission_but_rejects_a_prewrite_failure() {
    use crate::service::delivery_error::DeliveryError;
    assert!(readiness_after_submit(Ok(())).is_ok());
    assert!(
        readiness_after_submit(Err(DeliveryError::SubmitUnconfirmed {
            tab: "own-tab".into(),
            detail: "opaque pending evidence".into(),
        }))
        .is_ok()
    );
    assert!(matches!(
        readiness_after_submit(Err(DeliveryError::TabBusyRefused {
            tab:"own-tab".into(),detail:"opaque refusal before write".into(),
        })),
        Err(RuntimeFailure::Refused(message)) if message.starts_with("tab_busy_refused:")
    ));
}
