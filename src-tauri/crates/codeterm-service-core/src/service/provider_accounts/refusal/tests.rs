use super::*;

fn at_limit(resets_at_ms: Option<u64>) -> RefusalReason {
    RefusalReason::AtLimit { resets_at_ms }
}

#[test]
fn the_decided_reason_is_the_one_with_a_next_step() {
    assert_eq!(decide([]), None);
    assert_eq!(
        decide([("a", RefusalReason::Removing)]),
        Some(("a", RefusalReason::Removing))
    );
    assert_eq!(
        decide([
            ("a", RefusalReason::Removing),
            ("b", at_limit(None)),
            ("c", at_limit(Some(90))),
            ("d", at_limit(Some(40))),
        ]),
        Some(("d", at_limit(Some(40))))
    );
    assert_eq!(
        decide([
            ("a", at_limit(Some(40))),
            ("b", RefusalReason::SignedOut),
            ("c", RefusalReason::SignedOut),
        ]),
        Some(("b", RefusalReason::SignedOut))
    );
}

#[test]
fn each_reason_survives_a_wrapped_string_error_with_its_own_code() {
    for (reason, code) in [
        (RefusalReason::SignedOut, "provider_signed_out"),
        (at_limit(Some(1_700_000_000_000)), "provider_at_limit"),
        (at_limit(None), "provider_at_limit"),
        (RefusalReason::Removing, "provider_account_removing"),
    ] {
        let refusal = AccountRefusal {
            reason,
            provider: "fixture".into(),
            provider_name: "Fixture".into(),
            account_id: "default".into(),
        };
        let wrapped = format!("opaque step ({}). opaque recovery", refusal.error_message());
        let (decoded, text) = AccountRefusal::from_error_message(&wrapped).unwrap();
        assert_eq!(decoded, refusal);
        assert_eq!(
            text,
            format!("opaque step ({}). opaque recovery", refusal.message())
        );
        let data = decoded.data(&text);
        assert_eq!(data["code"], code);
        assert_eq!(data["provider"], "fixture");
        assert_eq!(data["account_id"], "default");
        assert_eq!(data["message"], text);
    }
    assert!(AccountRefusal::from_error_message("opaque daemon fault").is_none());
}
