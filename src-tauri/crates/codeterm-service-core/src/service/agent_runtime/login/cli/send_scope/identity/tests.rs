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
    let chosen = account(None, "api", None, Some("api"));
    assert!(change(&after(&mine, &chosen)).is_none());
    let stranger = account(
        Some("b@example.test"),
        "subscription",
        None,
        Some("subscription"),
    );
    assert!(change(&after(&mine, &stranger)).is_some());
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
