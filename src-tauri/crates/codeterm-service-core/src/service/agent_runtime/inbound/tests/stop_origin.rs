use super::*;
use crate::service::stop_execution::StopOrigin;

#[test]
fn a_released_agent_group_precedes_owner_text_and_commands_even_when_the_digest_must_split() {
    for (next, split) in [
        ("opaque-correction", false),
        ("/compact", false),
        ("/model", true),
    ] {
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
        let svc = &fixture.service;
        let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
        let first_text = format!(
            "<domios from=\"tab\" tab=\"peer\">opaque-first {}</domios>",
            "a".repeat(300)
        );
        let second_text = format!(
            "<domios from=\"tab\" tab=\"peer\">opaque-second {}</domios>",
            "b".repeat(300)
        );
        let first = admit_with_token(svc, &tab, &first_text, Some("runtime-envelope:first"));
        let second = admit_with_token(svc, &tab, &second_text, Some("runtime-envelope:second"));
        let store = &svc.pending_delivery_payloads.user_sends;
        store.record_stop_origin(&tab, StopOrigin::Agent).unwrap();
        assert_eq!(
            store
                .hold_queued_envelopes_on_stop_from(&tab, StopOrigin::Agent)
                .unwrap()
                .len(),
            2
        );
        if split {
            let single = user_delivery::restore_input(&first, &first_text).unwrap();
            let limit = serde_json::to_vec(
                &super::super::super::transport::runtime_input(&single).unwrap(),
            )
            .unwrap()
            .len()
                + 128;
            svc.ext_or_init(|| super::super::super::transport::TestSerializedInputLimit(limit));
        }
        let correction = admit(svc, &tab, next);
        mock.end_busy();
        let first_request = mock.next();
        assert_eq!(first_request["params"]["sendId"], first.send_id);
        let wire = first_request["params"]["text"].as_str().unwrap();
        assert_eq!(wire.matches("opaque-first").count(), 1);
        if split {
            assert!(!wire.contains("opaque-second"));
            assert!(!wire.contains(next));
            mock.accept(&first_request);
            let second_request = mock.next();
            assert_eq!(second_request["params"]["sendId"], second.send_id);
            assert_eq!(second_request["params"]["text"], second_text);
            mock.accept(&second_request);
        } else {
            assert!(wire.find("opaque-first").unwrap() < wire.find("opaque-second").unwrap());
            assert_eq!(wire.matches("opaque-second").count(), 1);
            if next.starts_with('/') {
                assert!(!wire.contains(next));
            } else {
                assert!(wire.find("opaque-second").unwrap() < wire.find(next).unwrap());
            }
            mock.accept(&first_request);
        }
        if next.starts_with('/') {
            let command = mock.next();
            assert_eq!(command["params"]["sendId"], correction.send_id);
            assert_eq!(command["params"]["text"], next);
            mock.accept(&command);
        }
        mock.finish(&fixture, &tab, &session);
        for record in [&first, &second, &correction] {
            assert!(svc
                .chat_send_ledger
                .user_payload_may_have_been_written(&record.send_id));
        }
    }
}
