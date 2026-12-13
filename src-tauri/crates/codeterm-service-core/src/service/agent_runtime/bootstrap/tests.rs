use super::*;

#[tokio::test]
async fn resolved_api_and_sso_general_leave_bootstrap_for_existing_delivery() {
    for mode in ["api", "sso"] {
        let (fixture, tab, _peer, _cleanup) =
            engine::sync_fixture::sdk_subscription_general_fixture(
                engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
            );
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&tab)
            .unwrap()
            .protected = true;
        let session = engine::for_tab(&tab).unwrap();
        session.login.lock().auth_authority.as_mut().unwrap()["billingMode"] =
            serde_json::json!(mode);
        assert!(!retire_owner_only_general(&fixture.service, &session).await);
    }
}

#[tokio::test]
async fn owner_only_general_keeps_attempted_claimed_and_other_pending_input() {
    let reminder = ServiceContext::general_startup_reminder();
    for (payload, attempted, claimed) in [
        (reminder.as_str(), true, false),
        (reminder.as_str(), false, true),
        ("opaque other input", false, false),
    ] {
        let (fixture, tab, _peer, _cleanup) =
            engine::sync_fixture::sdk_subscription_general_fixture(
                engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
            );
        let service = &fixture.service;
        service.mux.write().get_tab_mut(&tab).unwrap().protected = true;
        fixture.install_seeded_storage_desk();
        let session = engine::for_tab(&tab).unwrap();
        let send_id = uuid::Uuid::new_v4().to_string();
        service
            .create_pending_delivery_with_send_id(
                &tab,
                PendingDeliveryChannel::InteractiveInput,
                payload,
                Some(&send_id),
            )
            .unwrap();
        let retained = {
            let mut mux = service.mux.write();
            let record = mux
                .get_tab_mut(&tab)
                .unwrap()
                .pending_delivery
                .as_mut()
                .unwrap();
            if attempted {
                record
                    .begin_attempt(crate::service::launch_delivery::next_attempt())
                    .unwrap();
                record.mark_unconfirmed();
            }
            record.clone()
        };
        if claimed {
            service
                .chat_send_ledger
                .start_runtime_claim(&tab, payload, &send_id)
                .unwrap();
        }
        assert!(retire_owner_only_general(service, &session).await);
        let mux = service.mux.read();
        assert_eq!(
            mux.get_tab(&tab).unwrap().pending_delivery.as_ref(),
            Some(&retained)
        );
        assert_eq!(
            service
                .pending_delivery_payloads
                .resolve(&retained)
                .unwrap(),
            payload
        );
    }
}

#[test]
fn startup_uses_the_existing_claim_and_never_replays_an_attempt_after_resume() {
    let mut record = PendingDeliveryRecord::new(
        "opaque-digest".into(),
        PendingDeliveryChannel::InteractiveInput,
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
