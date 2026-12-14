use super::*;

fn account(
    label: Option<&str>,
    mode: &str,
    provider: Option<&str>,
    confirmed: Option<&str>,
) -> Value {
    json!({
        "targetInstallationId": "here", "targetAccount": "default", "accountLabel": label,
        "billingMode": mode, "apiProvider": provider, "confirmedBillingMethod": confirmed,
        "cliAuth": "authenticated", "sdkAuth": "authorized", "allowedForInference": true,
    })
}

fn after(first: &Value, next: &Value) -> LoginState {
    let mut login = LoginState::default();
    for authority in [first, next] {
        observe(&mut login, authority);
        login.auth_authority = Some(authority.clone());
    }
    login
}

#[test]
fn every_sign_in_kind_keeps_its_account_until_the_owner_chooses_another() {
    let mine = account(Some("a@example.test"), "subscription", None, None);
    let accounts = [
        mine.clone(),
        account(Some("b@example.test"), "subscription", None, None),
        account(None, "subscription", None, None),
        account(None, "api", None, None),
        account(Some("a@example.test"), "api", None, None),
        account(None, "unknown", Some("bedrock"), None),
        account(None, "unknown", Some("vertex"), None),
    ];
    for (index, first) in accounts.iter().enumerate() {
        for (other, next) in accounts.iter().enumerate() {
            let login = after(first, next);
            assert_eq!(login.initial_auth_authority.as_ref(), Some(first));
            assert_eq!(
                change(&login).is_some(),
                index != other,
                "{first} -> {next}"
            );
        }
    }
    // Only an answer given in this tab moves its conversation to the key.
    let chosen = account(None, "api", None, Some("api"));
    assert!(change(&after(&mine, &chosen)).is_some());
    let mut answered_here = after(&mine, &mine);
    answered_here.chosen_billing = Some("api".into());
    observe(&mut answered_here, &chosen);
    answered_here.auth_authority = Some(chosen);
    assert!(change(&answered_here).is_none());
    assert!(answered_here.chosen_billing.is_none());
    let stranger = account(
        Some("b@example.test"),
        "subscription",
        None,
        Some("subscription"),
    );
    assert!(change(&after(&mine, &stranger)).is_some());
}

#[test]
fn organization_and_key_are_part_of_the_account() {
    let with = |field: &str, value: &str| {
        let mut authority = account(Some("a@example.test"), "api", None, None);
        authority[field] = value.into();
        authority
    };
    for field in ["organization", "credentialFingerprint"] {
        let (first, next) = (with(field, "one"), with(field, "two"));
        let shown = change(&after(&first, &next)).unwrap();
        assert_ne!(shown.from, shown.to, "{field}");
        assert_eq!(shown.id, id(&next));
        assert_ne!(shown.id, id(&first));
        assert!(change(&after(&first, &first)).is_none());
    }
}

#[test]
fn a_lost_sign_in_ends_only_when_the_same_account_is_back() {
    let mine = account(Some("a@example.test"), "subscription", None, None);
    let mut signed_out = mine.clone();
    signed_out["cliAuth"] = "signed_out".into();
    signed_out["allowedForInference"] = false.into();
    let stranger = account(Some("b@example.test"), "subscription", None, None);
    for (now, back) in [(mine.clone(), true), (signed_out, false), (stranger, false)] {
        let mut login = after(&mine, &now);
        login.lost_subscription_scope = Some(json!({}));
        settle_lost(&mut login);
        assert_eq!(login.lost_subscription_scope.is_none(), back);
        assert_eq!(login.initial_auth_authority.as_ref(), Some(&mine));
    }
}
